/**
 * What an invariant's query may say, decided on the statement's TOKENS (docs/invariants.md, "What enforces what").
 *
 * The database is the real read-only enforcement (a read-only transaction, the extended protocol that refuses a second
 * command); this is the first, early layer: it refuses at load time what could never be a plain violation query, with
 * a message that names the cause. It lexes the text the way each server does, because "outside a string" is a
 * dialect's own fact:
 *
 *   - PostgreSQL: `'...'` has no backslash escape (standard_conforming_strings), `E'...'` does, `$tag$...$tag$` is a
 *     string, `"..."` a name, `--` and nested `/* *\/` are comments, and `#` is an operator;
 *   - MySQL: `'...'` and `"..."` are strings with backslash escapes, `` `...` `` a name, `#` and `-- ` are comments,
 *     `/* *\/` does not nest and `/*! ... *\/` runs its body.
 *
 * The dependency's kind is not known where invariants.yaml is read, so a query must be clean under BOTH readings: a `;`
 * that either server would see between statements, or a string that one reads as open and the other as closed, is
 * refused. That is what the payloads `SELECT '\') AS a; COMMIT; BEGIN READ WRITE; DELETE ...` (a quote after a
 * backslash) and `SELECT 1 # ...; DELETE ...` (a hash comment) need to hide a statement from one reading only.
 */

export type Dialect = 'postgres' | 'mysql';

export interface Token {
  kind: 'word' | 'name' | 'string' | 'number' | 'symbol';
  /** A word as written; a name without its quotes; a symbol's character; a string's raw text is not kept. */
  text: string;
  start: number;
  end: number;
}

export type Lexed = { tokens: Token[] } | { problem: string };

const isWordStart = (c: string) => /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
const isWordPart = (c: string) => /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 127;
const isDigit = (c: string) => c >= '0' && c <= '9';

/** Splits `sql` into tokens as `dialect`'s server would; strings and comments never reach the tokens' text. */
export function lexSql(sql: string, dialect: Dialect): Lexed {
  const tokens: Token[] = [];
  const n = sql.length;
  const pg = dialect === 'postgres';
  const push = (kind: Token['kind'], text: string, start: number, end: number) =>
    tokens.push({ kind, text, start, end });
  let i = 0;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    // Comments.
    if (c === '-' && sql[i + 1] === '-' && (pg || i + 2 >= n || sql.charCodeAt(i + 2) <= 32)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (!pg && c === '#') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      if (!pg && (sql[i + 2] === '!' || (sql[i + 2] === 'M' && sql[i + 3] === '!')))
        return { problem: 'a /*! ... */ comment (MySQL runs its body)' };
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (pg && sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      if (depth > 0) return { problem: 'an unterminated /* comment' };
      i = j;
      continue;
    }
    // Strings and names.
    if (c === "'" || (!pg && c === '"')) {
      const escapes = !pg; // MySQL: a backslash escapes. PostgreSQL: only in E'...' (handled with the word E).
      const end = quoted(sql, i, c, escapes);
      if (end < 0)
        return {
          problem: pg
            ? "an unterminated string (in PostgreSQL a backslash is an ordinary character inside '...': write '' for a quote)"
            : 'an unterminated string (in MySQL a backslash escapes the next character: write a doubled quote)',
        };
      push('string', '', i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === '`') {
      if (c === '`' && pg) {
        push('symbol', c, i, i + 1);
        i += 1;
        continue;
      }
      const end = quoted(sql, i, c, false);
      if (end < 0) return { problem: 'an unterminated quoted name' };
      push(
        'name',
        sql
          .slice(i + 1, end - 1)
          .split(c + c)
          .join(c),
        i,
        end,
      );
      i = end;
      continue;
    }
    if (pg && c === '$') {
      const tag = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(sql.slice(i, i + 80));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close < 0) return { problem: `an unterminated dollar-quoted string (${tag[0]})` };
        push('string', '', i, close + tag[0].length);
        i = close + tag[0].length;
        continue;
      }
    }
    // Words, numbers, symbols.
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < n && isWordPart(sql[j])) j += 1;
      const word = sql.slice(i, j);
      if (pg && /^[eE]$/.test(word) && sql[j] === "'") {
        const end = quoted(sql, j, "'", true);
        if (end < 0) return { problem: "an unterminated E'...' string" };
        push('string', '', i, end);
        i = end;
        continue;
      }
      push('word', word, i, j);
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j])) j += 1;
      push('number', sql.slice(i, j), i, j);
      i = j;
      continue;
    }
    push('symbol', c, i, i + 1);
    i += 1;
  }
  return { tokens };
}

/** The index just after the string or name that opens at `from` (its quote `q`), or -1 when it never closes. */
function quoted(sql: string, from: number, q: string, backslash: boolean): number {
  let j = from + 1;
  while (j < sql.length) {
    if (backslash && sql[j] === '\\') j += 2;
    else if (sql[j] === q) {
      if (sql[j + 1] === q) j += 2;
      else return j + 1;
    } else j += 1;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * Function names an invariant may not call, in either dialect: they take locks, wait, signal or end other sessions,
 * change the session's own limits, or read the server's files. A read-only transaction lets most of them run.
 */
const EXACT = new Set([
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_notify',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'pg_switch_wal',
  'pg_promote',
  'pg_stat_file',
  'set_config',
  'get_lock',
  'release_lock',
  'release_all_locks',
  'is_free_lock',
  'is_used_lock',
  'sleep',
  'benchmark',
  'load_file',
  'master_pos_wait',
  'source_pos_wait',
  'wait_for_executed_gtid_set',
  'sys_exec',
  'sys_eval',
]);
const PREFIXES = [
  'pg_advisory_',
  'pg_try_advisory_',
  'pg_read_',
  'pg_ls_',
  'pg_sleep',
  'pg_logical_',
  'pg_replication_',
  'pg_create_',
  'pg_drop_',
  'pg_wal_replay_',
  'pg_backup_',
  'lo_',
  'dblink',
];

/** Why the tokens cannot be a violation query, or undefined. `dialect` only labels the reading in the message. */
export function tokenProblem(tokens: readonly Token[], dialect: Dialect): string | undefined {
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'symbol') {
      if (t.text === ';' && k !== tokens.length - 1)
        return `has a \`;\` between statements (as ${dialect === 'postgres' ? 'PostgreSQL' : 'MySQL'} reads it): one statement only`;
      if (t.text === '(') depth += 1;
      if (t.text === ')') {
        depth -= 1;
        if (depth < 0) return 'has a `)` with no `(`';
      }
      continue;
    }
    if (t.kind !== 'word' && t.kind !== 'name') continue;
    const word = t.text.toLowerCase();
    const next = tokens[k + 1];
    if (t.kind === 'word') {
      if (word === 'into') return 'has INTO (it would write a table or a file)';
      const follows = (...words: string[]) => words.every((w, j) => tokens[k + 1 + j]?.text.toLowerCase() === w);
      if (
        word === 'for' &&
        (follows('update') || follows('share') || follows('no', 'key', 'update') || follows('key', 'share'))
      )
        return 'has a FOR UPDATE / FOR SHARE locking clause: it would lock the rows it reads';
      if (word === 'lock' && follows('in', 'share', 'mode'))
        return 'has LOCK IN SHARE MODE: it would lock the rows it reads';
    }
    if (next?.kind === 'symbol' && next.text === '(') {
      if (EXACT.has(word) || PREFIXES.some((p) => word.startsWith(p)))
        return `calls ${t.text}(), which an invariant may not: it can lock, wait, signal another session, change its own limits or read the server's files`;
    }
  }
  if (depth !== 0) return 'has a `(` with no `)`';
  return undefined;
}

/** Why `sql` fails either dialect's reading, or undefined: the load-time check of one invariant's query. */
export function sqlProblem(sql: string): string | undefined {
  for (const dialect of ['postgres', 'mysql'] as const) {
    const lexed = lexSql(sql, dialect);
    if ('problem' in lexed) return `has ${lexed.problem}`;
    const problem = tokenProblem(lexed.tokens, dialect);
    if (problem) return problem;
  }
  return undefined;
}

/**
 * The query as it is run: a trailing `;` removed (the wrapper adds its own closing), trailing whitespace dropped.
 * Called on a query `sqlProblem` accepted, so a `;` can only be the last token.
 */
export function stripTrailingSemicolon(sql: string): string {
  const lexed = lexSql(sql, 'postgres');
  let text = sql;
  if ('tokens' in lexed) {
    const last = lexed.tokens[lexed.tokens.length - 1];
    if (last?.kind === 'symbol' && last.text === ';') text = `${sql.slice(0, last.start)} ${sql.slice(last.end)}`;
  }
  return text.replace(/\s+$/, '');
}
