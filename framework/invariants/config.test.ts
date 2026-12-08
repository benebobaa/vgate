import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadInvariants, MAX_INVARIANTS, normalizeQuery, parseInvariants, queryProblem } from './config.ts';
import { lexSql } from './sql.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ONE = `invariants:
  - id: SHOP-BALANCED
    dependency: shopdb
    description: every order's lines add up to its total
    query: |
      SELECT order_id FROM orders GROUP BY order_id HAVING SUM(line) <> MAX(total);
`;

describe('parseInvariants', () => {
  it('reads an invariant and fills the default timeout and strips the trailing semicolon', () => {
    const [inv] = parseInvariants(ONE);
    assert.equal(inv.id, 'SHOP-BALANCED');
    assert.equal(inv.dependency, 'shopdb');
    assert.equal(inv.timeoutMs, 10_000);
    assert.equal(inv.query, 'SELECT order_id FROM orders GROUP BY order_id HAVING SUM(line) <> MAX(total)');
  });

  it('takes a timeout in range and refuses one outside it', () => {
    assert.equal(parseInvariants(`${ONE}    timeoutMs: 120000\n`)[0].timeoutMs, 120_000);
    for (const bad of ['120001', '0', '99', '1.5', '"10s"']) {
      assert.throws(() => parseInvariants(`${ONE}    timeoutMs: ${bad}\n`), /timeoutMs/, bad);
    }
  });

  it('refuses unknown fields anywhere, so a misspelt timeout never falls back silently', () => {
    assert.throws(() => parseInvariants(`${ONE}    timeout: 5000\n`), /unknown field\(s\) timeout/);
    assert.throws(() => parseInvariants(`${ONE}limits: {}\n`), /unknown field\(s\) limits/);
  });

  it('refuses a missing field, a bad id, a repeated id and an empty or missing list', () => {
    assert.throws(() => parseInvariants(ONE.replace('    dependency: shopdb\n', '')), /dependency is required/);
    assert.throws(() => parseInvariants(ONE.replace('SHOP-BALANCED', 'shop-balanced')), /must match/);
    assert.throws(() => parseInvariants(ONE.replace('SHOP-BALANCED', 'AB')), /must match/);
    assert.throws(() => parseInvariants(`${ONE}${ONE.replace('invariants:\n', '')}`), /used twice/);
    assert.throws(() => parseInvariants('invariants: []\n'), /at least one invariant/);
    assert.throws(() => parseInvariants('{}\n'), /at least one invariant/);
    assert.throws(() => parseInvariants(''), /must be a map/);
    assert.throws(() => parseInvariants('invariants: [unclosed'), /not valid YAML/);
  });

  it('refuses a description that is not one line', () => {
    assert.throws(() => parseInvariants(ONE.replace("every order's lines add up to its total", '"a\\nb"')), /one line/);
  });

  it('refuses every query that is not one read-only SELECT or WITH', () => {
    const queries = [
      'DELETE FROM orders',
      'UPDATE orders SET total = 0',
      'INSERT INTO orders VALUES (1)',
      'SELECT 1; DELETE FROM orders',
      'SELECT 1; SELECT 2',
      'SELECT 1 /* ; */; DROP TABLE orders',
      'WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone',
      'SELECT * FROM orders FOR UPDATE',
      'EXPLAIN SELECT 1',
      'SHOW TABLES',
      'DESCRIBE orders',
      'VACUUM',
      'COPY orders TO PROGRAM',
      "SELECT 'unterminated",
      '',
      '   ',
    ];
    for (const sql of queries) assert.ok(queryProblem(sql), `should refuse: ${sql}`);
  });

  it('accepts SELECT, WITH, parentheses, leading comments, and a semicolon inside a string', () => {
    for (const sql of [
      'SELECT 1',
      'select 1;',
      '-- every order\nSELECT 1',
      '/* note */ SELECT 1',
      'WITH t AS (SELECT 1 AS a) SELECT a FROM t',
      '(SELECT 1) UNION (SELECT 2)',
      "SELECT ';' AS semi",
    ])
      assert.equal(queryProblem(sql), undefined, sql);
  });

  it('keeps a query that ends in a comment intact for the wrapper', () => {
    assert.equal(normalizeQuery('SELECT 1 -- done\n'), 'SELECT 1 -- done');
  });
});

describe('loadInvariants', () => {
  const service = (file?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-inv-'));
    dirs.push(dir);
    if (file !== undefined) writeFileSync(join(dir, 'invariants.yaml'), file);
    return dir;
  };

  it('returns undefined for a service without the file, never an empty list', () => {
    assert.equal(loadInvariants(service()), undefined);
  });

  it('throws for a file that does not parse: it is never read as "no invariants"', () => {
    assert.throws(() => loadInvariants(service('invariants: nope\n')), /at least one invariant/);
  });

  it('refuses a directory named invariants.yaml', () => {
    const dir = service();
    mkdirSync(join(dir, 'invariants.yaml'));
    assert.throws(() => loadInvariants(dir), /regular file/);
  });

  it('loads the file', () => {
    assert.equal(loadInvariants(service(ONE))?.length, 1);
  });
});

describe('queryProblem on tokens (one statement, however a server reads the text)', () => {
  it('refuses the review payloads that hid a second statement from one reading of the text', () => {
    const payloads = [
      // A quote after a backslash: MySQL reads it as escaped, PostgreSQL ends the string there.
      "SELECT '\\') AS a; COMMIT; BEGIN READ WRITE; DELETE FROM accounts WHERE id = 2; COMMIT; SELECT * FROM (SELECT 1 AS x WHERE false --'",
      // A hash comment: MySQL skips to the end of the line, PostgreSQL has `#` as an operator.
      'SELECT 1 # 1 AS x) AS y; COMMIT; BEGIN READ WRITE; DROP TABLE ledger_entries; COMMIT; SELECT * FROM (SELECT 1 AS z',
      "SELECT E'\\'' AS a; DELETE FROM t; SELECT '",
      "SELECT $$'$$ AS a; COMMIT; BEGIN READ WRITE; DROP TABLE t; COMMIT; SELECT 'x' AS b",
      'SELECT 1 /* a /* nested */ ; DELETE FROM t; /* */ AS b',
      'SELECT 1 /*! ; DELETE FROM t */',
      'SELECT 1;;',
      'SELECT 1; -- done\nSELECT 2',
    ];
    for (const sql of payloads) assert.ok(queryProblem(sql), `should refuse: ${sql}`);
  });

  it('lexes strings, names, dollar quotes and comments as PostgreSQL does', () => {
    const words = (sql: string) => {
      const lexed = lexSql(sql, 'postgres');
      assert.ok('tokens' in lexed, sql);
      return lexed.tokens.filter((t) => t.kind === 'word').map((t) => t.text);
    };
    assert.deepEqual(words("SELECT 'a\\' FROM t"), ['SELECT', 'FROM', 't']); // a backslash is plain in '...'
    assert.deepEqual(words("SELECT E'a\\'b' FROM t"), ['SELECT', 'FROM', 't']); // and escapes in E'...'
    assert.deepEqual(words('SELECT $x$ ; DELETE $x$ FROM t'), ['SELECT', 'FROM', 't']);
    assert.deepEqual(words('SELECT /* a /* b */ DELETE */ 1 FROM t'), ['SELECT', 'FROM', 't']); // nested
    assert.deepEqual(words('SELECT "from" FROM t -- DELETE'), ['SELECT', 'FROM', 't']);
    assert.deepEqual(words('SELECT 1 # 2'), ['SELECT']); // `#` is an operator: the 2 is a number
    assert.ok('problem' in lexSql("SELECT 'a\\'b'", 'postgres')); // ends the string at the backslash, leaves `'`
  });

  it('lexes strings and comments as MySQL does', () => {
    const lexed = lexSql("SELECT 'a\\'b' # DELETE ; \n FROM t", 'mysql');
    assert.ok('tokens' in lexed);
    assert.deepEqual(
      lexed.tokens.filter((t) => t.kind === 'word').map((t) => t.text),
      ['SELECT', 'FROM', 't'],
    );
    assert.ok('problem' in lexSql('SELECT 1 /*! DELETE */', 'mysql'));
  });

  it('refuses the functions that lock, wait, signal, read files or change the session, in any case and spelling', () => {
    const calls = [
      'pg_terminate_backend(1)',
      'PG_CANCEL_BACKEND(1)',
      'pg_catalog.pg_terminate_backend(pid)',
      '"pg_terminate_backend"(1)',
      'pg_advisory_lock(1)',
      'pg_advisory_xact_lock(1)',
      'pg_try_advisory_lock(1)',
      'pg_try_advisory_xact_lock_shared(1)',
      "pg_read_file('/etc/passwd')",
      "pg_read_binary_file('x')",
      "pg_ls_dir('.')",
      "pg_stat_file('x')",
      "lo_import('/etc/passwd')",
      'lo_get(1)',
      "dblink_exec('dbname=x', 'DELETE FROM t')",
      "dblink('dbname=x', 'SELECT 1')",
      'pg_sleep(30)',
      "pg_sleep_for('1 day')",
      "set_config('statement_timeout', '0', true)",
      "GET_LOCK('a', 10)",
      "RELEASE_LOCK('a')",
      'SLEEP(30)',
      'BENCHMARK(100000000, MD5(1))',
      "LOAD_FILE('/etc/passwd')",
      'pg_terminate_backend (1)',
    ];
    for (const call of calls) {
      const problem = queryProblem(`SELECT ${call} AS x`);
      assert.match(problem ?? '', /may not/, `should refuse ${call}: ${problem}`);
    }
  });

  it('refuses every locking clause, and INTO', () => {
    const clauses = [
      'SELECT id FROM t FOR UPDATE',
      'select id from t for share',
      'SELECT id FROM t FOR NO KEY UPDATE',
      'SELECT id FROM t FOR KEY SHARE',
      'SELECT id FROM t FOR UPDATE SKIP LOCKED',
      'SELECT id FROM t LOCK IN SHARE MODE',
      'SELECT id FROM (SELECT id FROM t FOR SHARE) AS s',
      'SELECT id INTO newtable FROM t',
    ];
    for (const sql of clauses) assert.ok(queryProblem(sql), `should refuse: ${sql}`);
  });

  it('does not refuse a name or a string that only looks like one of them', () => {
    for (const sql of [
      "SELECT 'pg_sleep(1)' AS note",
      "SELECT id FROM t WHERE note = 'FOR UPDATE'",
      'SELECT id FROM t WHERE sleep_minutes > 3',
      'SELECT SUBSTRING(name FROM 1 FOR 2) AS prefix FROM t',
      'SELECT lo_id FROM files',
      "SELECT E'it\\'s' AS note",
      'SELECT $q$plain$q$ AS note',
      'SELECT 1 /* a; b */ AS x',
    ])
      assert.equal(queryProblem(sql), undefined, sql);
  });

  it('refuses unbalanced parentheses: the wrapper must stay closed', () => {
    assert.match(queryProblem('SELECT 1) AS a UNION SELECT (2') ?? '', /\)/);
    assert.match(queryProblem('SELECT (1') ?? '', /\(/);
  });

  it('strips one trailing semicolon, even before a trailing comment', () => {
    assert.equal(normalizeQuery('SELECT 1; -- done\n'), 'SELECT 1   -- done'.replace('   ', '  ').trimEnd());
    assert.equal(normalizeQuery('SELECT 1;'), 'SELECT 1');
  });

  it('refuses a file of more than 50 invariants', () => {
    const entry = (n: number) =>
      `  - id: INV-${String(n).padStart(3, '0')}\n    dependency: db\n    description: rule ${n}\n    query: SELECT 1\n`;
    const file = (count: number) => `invariants:\n${Array.from({ length: count }, (_, i) => entry(i)).join('')}`;
    assert.equal(parseInvariants(file(MAX_INVARIANTS)).length, 50);
    assert.throws(() => parseInvariants(file(MAX_INVARIANTS + 1)), /51 invariants, at most 50/);
  });
});
