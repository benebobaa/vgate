import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { FileRefused } from '../batch/file.ts';
import { FILES } from '../batch/testkit.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseLegacyDependency, type SftpDependency } from './legacy-config.ts';
import { SftpFiles, filesCoverage, fingerprint, isLoopback, plainNameProblem } from './sftp.ts';
import { startMemorySftp, type MemorySftp } from './sftp-memory-server.ts';
import type { StubRecord } from './stubs.ts';

const GOOD = [
  'H20261207',
  'DTR-0001             000000012500050IDRrent      ',
  'DTR-0002             000000000000010USD          ',
  'T00000002000000000012500060',
];
const settlementText = (lines = GOOD) => lines.join('\r\n') + '\r\n';
const reconText = readCsv();
function readCsv(): string {
  return (
    [
      'transfer_id,clearing_ref,amount,currency,status,settled_on,reason',
      'TR-0001,CH884201,125000.50,IDR,SETTLED,2026-12-07,',
    ].join('\r\n') + '\r\n'
  );
}
const records = [
  { type: 'header', fileDate: '20261207' },
  { type: 'detail', transferId: 'TR-0001', amount: '125000.50', currency: 'IDR', memo: 'rent' },
  { type: 'detail', transferId: 'TR-0002', amount: '0.10', currency: 'USD' },
  { type: 'trailer', count: '2', total: '125000.60' },
];

let server: MemorySftp;
before(async () => {
  server = await startMemorySftp({ folders: ['outbound', 'inbound', 'notices'] });
});
after(async () => {
  await server.close();
});
beforeEach(() => {
  server.files.clear();
  server.events.length = 0;
});

const dependency = (url = server.url): SftpDependency => ({
  kind: 'sftp',
  url,
  folders: {
    outbound: { format: `${FILES}/settlement.format.yaml` },
    inbound: { format: `${FILES}/recon.format.yaml` },
    notices: { format: `${FILES}/notice.format.yaml` },
  },
});

async function connect(options: { guard?: (operation: string) => void; url?: string } = {}) {
  const seen: StubRecord[] = [];
  const files = await SftpFiles.connect('drop', dependency(options.url), options.guard ?? (() => undefined), (r) =>
    seen.push(r),
  );
  return { files, seen };
}

async function using<T>(
  run: (files: SftpFiles, seen: StubRecord[]) => Promise<T>,
  guard?: (operation: string) => void,
): Promise<T> {
  const { files, seen } = await connect({ guard });
  try {
    return await run(files, seen);
  } finally {
    await files.close();
  }
}

const refused = (error: unknown, expected: RegExp): boolean => {
  assert.ok(error instanceof FileRefused, String(error));
  assert.match(error.message, expected);
  return true;
};

void test('connect: a bad password, a bad url and a folder without a loadable format all fail before any test runs', async () => {
  await assert.rejects(
    connect({ url: `sftp://vgate:wrong@127.0.0.1:${server.port}` }),
    /cannot reach vgate@127\.0\.0\.1/,
  );
  await assert.rejects(connect({ url: server.url + '/sub' }), /has a path/);
  await assert.rejects(connect({ url: 'http://x' }), /must start with sftp:\/\//);
  await assert.rejects(connect({ url: 'nonsense' }), /not a URL/);
  const before = server.logins;
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { kind: 'sftp', url: server.url, folders: { out: { format: `${FILES}/missing.yaml` } } },
      () => undefined,
      () => undefined,
    ),
    /folder out: file format .* does not exist/,
  );
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { kind: 'sftp', url: server.url, folders: { '../x': { format: `${FILES}/recon.format.yaml` } } },
      () => undefined,
      () => undefined,
    ),
    /folder "\.\.\/x" has the segment/,
  );
  assert.equal(server.logins, before, 'no connection is made for a dependency that cannot be used');
});

void test('drop: records are rendered by the format and written under a hidden name, then renamed', async () => {
  await using(async (files, seen) => {
    const dropped = await files.drop('outbound', 'settlement-1.txt', records);
    assert.equal(dropped.records.length, 4);
    assert.equal(server.files.get('outbound/settlement-1.txt')?.data.toString('latin1'), settlementText());
    const opens = server.events.filter((e) => e.startsWith('OPEN'));
    assert.equal(opens.length, 1);
    assert.match(opens[0], /^OPEN outbound\/\.vgate-[0-9a-f-]+\.part write$/);
    const temporary = opens[0].split(' ')[1];
    assert.ok(server.events.filter((e) => e.startsWith('WRITE')).every((e) => e.split(' ')[1] === temporary));
    assert.ok(
      !server.events.some((e) => e.startsWith('WRITE outbound/settlement-1.txt')),
      'the final name is never written to',
    );
    assert.equal(server.events.at(-1), `RENAME ${temporary} outbound/settlement-1.txt`);
    assert.deepEqual([...server.files.keys()], ['outbound/settlement-1.txt'], 'no temporary file is left');
    assert.deepEqual(
      seen.map((r) => [r.dependency, r.operation, r.status]),
      [
        ['drop', 'outbound', 'header'],
        ['drop', 'outbound', 'detail'],
        ['drop', 'outbound', 'trailer'],
      ],
    );
  });
});

void test('drop: text and bytes are checked by the format too, and a CSV or XML folder records a file', async () => {
  await using(async (files, seen) => {
    await files.drop('outbound', 'a.txt', settlementText());
    await files.drop('outbound', 'b.txt', Buffer.from(settlementText(), 'latin1'));
    await files.drop('inbound', 'r.csv', reconText);
    await files.drop('notices', 'n.xml', '<Notice xmlns="urn:example:notice"><id>N</id><amount>1.00</amount></Notice>');
    assert.deepEqual([...server.files.keys()].sort(), [
      'inbound/r.csv',
      'notices/n.xml',
      'outbound/a.txt',
      'outbound/b.txt',
    ]);
    assert.deepEqual(
      seen.filter((r) => r.operation !== 'outbound').map((r) => [r.operation, r.status]),
      [
        ['inbound', 'file'],
        ['notices', 'file'],
      ],
    );
  });
});

void test('drop refuses a file its format rejects, with every reason, and sends nothing', async () => {
  await using(async (files, seen) => {
    const wrongTotal = GOOD.slice(0, 3).concat('T00000002000000000012500061');
    await assert.rejects(files.drop('outbound', 'bad.txt', settlementText(wrongTotal)), (e) =>
      refused(
        e,
        /not dropped[\s\S]*trailer\.total is 125000\.61 but the sum of detail\.amount over 2 records is 125000\.60/,
      ),
    );
    const twoProblems = [GOOD[0], 'X' + GOOD[1].slice(1), GOOD[2], GOOD[3]];
    await assert.rejects(files.drop('outbound', 'bad.txt', settlementText(twoProblems)), (e) =>
      refused(e, /matches no record type/),
    );
    await assert.rejects(files.drop('outbound', 'bad.txt', Buffer.from(GOOD.join('\n') + '\n')), (e) =>
      refused(e, /line feed alone, but the format says crlf/),
    );
    await assert.rejects(files.drop('outbound', 'bad.txt', settlementText(GOOD.slice(0, 3))), (e) =>
      refused(e, /the trailer record is missing/),
    );
    await assert.rejects(files.drop('outbound', 'bad.txt', records.slice(0, 3)), (e) =>
      refused(e, /the trailer record is missing/),
    );
    await assert.rejects(
      files.drop('outbound', 'bad.txt', [...records.slice(0, 3), { type: 'trailer', count: '2', total: '1.00' }]),
      (e) => refused(e, /trailer\.total is 1\.00 but the sum/),
    );
    await assert.rejects(
      files.drop('outbound', 'bad.txt', [{ type: 'detail', transferId: 'TR-1', amount: '1.5', currency: 'IDR' }]),
      (e) =>
        refused(e, /the records for outbound\/bad\.txt \(not dropped\)[\s\S]*record 1: amount must have exactly 2/),
    );
    await assert.rejects(files.drop('outbound', 'bad.txt', 'H20261207é\r\n'), (e) => refused(e, /cannot hold/));
    await assert.rejects(files.drop('inbound', 'bad.csv', reconText.replace('125000.50', '125000.5')), (e) =>
      refused(e, /amount .*exactly 2 decimal digits/),
    );
    await assert.rejects(files.drop('notices', 'bad.xml', '<Notice/>'), FileRefused);
    await assert.rejects(files.drop('notices', 'bad.xml', [{ id: 'x' }]), (e) =>
      refused(e, /an XML file has no records/),
    );
    assert.equal(server.files.size, 0);
    assert.equal(server.events.length, 0, 'not even a temporary file was opened');
    assert.deepEqual(seen, []);
  });
});

void test('drop never overwrites, and parallel drops of one name let exactly one win', async () => {
  await using(async (files) => {
    await files.drop('outbound', 'one.txt', records);
    await assert.rejects(
      files.drop('outbound', 'one.txt', records),
      /outbound\/one\.txt already exists; drop never overwrites/,
    );
    assert.deepEqual([...server.files.keys()], ['outbound/one.txt'], 'the refused upload left no temporary file');
    const other = await connect();
    try {
      const results = await Promise.allSettled([
        files.drop('outbound', 'race.txt', records),
        other.files.drop('outbound', 'race.txt', records),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      assert.deepEqual([...server.files.keys()].sort(), ['outbound/one.txt', 'outbound/race.txt']);
    } finally {
      await other.files.close();
    }
  });
});

void test('names are plain: no path, no .., nothing hidden, for every operation', async () => {
  await using(async (files) => {
    for (const bad of [
      '../x.txt',
      'a/b.txt',
      '/etc/passwd',
      '..',
      '.',
      '.hidden',
      '',
      'a\\b',
      'a\u0000b',
      'x'.repeat(300),
    ]) {
      await assert.rejects(
        files.drop('outbound', bad, records),
        /file name .* (must|is longer)/,
        `drop ${JSON.stringify(bad)}`,
      );
      await assert.rejects(files.read('outbound', bad), /file name/);
      await assert.rejects(files.remove('outbound', bad), /file name/);
    }
    assert.equal(server.events.length, 0);
    assert.equal(plainNameProblem('settlement-2026.txt'), undefined);
    assert.match(String(plainNameProblem('.x')), /must not start with/);
  });
});

void test('folders must be declared: a folder that is not in the dependency is refused everywhere', async () => {
  await using(async (files) => {
    await assert.rejects(
      files.drop('elsewhere', 'a.txt', records),
      /has no folder "elsewhere" \(folders: outbound, inbound, notices\)/,
    );
    await assert.rejects(files.drop('../outbound', 'a.txt', records), /has no folder/);
    await assert.rejects(files.list('elsewhere'), /has no folder/);
    await assert.rejects(files.read('elsewhere', 'a.txt'), /has no folder/);
    await assert.rejects(files.remove('elsewhere', 'a.txt'), /has no folder/);
    await assert.rejects(files.expectFile('elsewhere', '*'), /has no folder/);
    assert.equal(server.events.length, 0);
  });
});

void test('the write guard stops drop and remove before anything is sent', async () => {
  const strict = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'drop');
  await using(async (files) => {
    await assert.rejects(files.drop('outbound', 'a.txt', records), WriteRefused);
    await assert.rejects(files.remove('outbound', 'a.txt'), WriteRefused);
    assert.equal(server.events.length, 0);
    // Reading stays possible.
    server.files.set('outbound/x.txt', { data: Buffer.from(settlementText(), 'latin1'), mtime: 1 });
    assert.deepEqual(await files.list('outbound'), ['x.txt']);
    assert.equal((await files.read('outbound', 'x.txt')).records.length, 4);
  }, strict);
  // drop allowed, remove not: the file stays after close, nothing throws.
  const partly = guardDependency({ name: 'staging', disposable: false, allowWrites: ['drop:drop'] }, 'drop');
  await using(async (files) => {
    await files.drop('outbound', 'kept.txt', records);
    await assert.rejects(files.remove('outbound', 'kept.txt'), WriteRefused);
  }, partly);
  assert.ok(server.files.has('outbound/kept.txt'));
});

void test('expectFile waits until the service has finished writing, then checks the file', async () => {
  await using(async (files, seen) => {
    const full = Buffer.from(settlementText(), 'latin1');
    const waiting = files.expectFile('outbound', 'settlement-*.txt', { timeoutMs: 5000, pollMs: 40 });
    // The service writes in pieces; the file is not accepted while it grows.
    server.files.set('outbound/settlement-20261207.txt', { data: full.subarray(0, 10), mtime: 1 });
    for (let at = 20; at < full.length; at += 10) {
      await new Promise((resolve) => setTimeout(resolve, 12));
      server.files.get('outbound/settlement-20261207.txt')!.data = full.subarray(0, at);
    }
    await new Promise((resolve) => setTimeout(resolve, 12));
    server.files.get('outbound/settlement-20261207.txt')!.data = full;
    const file = await waiting;
    assert.equal(file.name, 'settlement-20261207.txt');
    assert.deepEqual(file.bytes, full);
    assert.deepEqual(
      file.records.map((r) => r.type),
      ['header', 'detail', 'detail', 'trailer'],
    );
    assert.equal(file.records[3].fields.total, '125000.60');
    assert.deepEqual(
      seen.map((r) => r.status),
      ['header', 'detail', 'trailer'],
    );
  });
});

void test('expectFile: a file that breaks its format is an error with every reason, not a quiet return', async () => {
  await using(async (files, seen) => {
    const bad = settlementText([GOOD[0], GOOD[1], GOOD[2], 'T00000003000000000012500061']);
    server.files.set('outbound/bad.txt', { data: Buffer.from(bad, 'latin1'), mtime: 1 });
    const started = Date.now();
    await assert.rejects(files.expectFile('outbound', 'bad.txt', { timeoutMs: 5000, pollMs: 20 }), (error) => {
      assert.ok(error instanceof FileRefused);
      assert.equal(error.errors.length, 2);
      assert.match(error.message, /file outbound\/bad\.txt breaks its format \(2 problems\)/);
      assert.match(error.message, /trailer\.count is 3 but the file has 2 detail records/);
      assert.match(
        error.message,
        /trailer\.total is 125000\.61 but the sum of detail\.amount over 2 records is 125000\.60/,
      );
      return true;
    });
    assert.ok(Date.now() - started < 2000, 'a complete bad file fails at once, it is not waited out');
    assert.deepEqual(seen, [], 'nothing is recorded for a file that failed');
    server.files.set('outbound/empty.txt', { data: Buffer.alloc(0), mtime: 1 });
    await assert.rejects(files.expectFile('outbound', 'empty.txt', { pollMs: 20 }), (e) =>
      refused(e, /the file is empty/),
    );
  });
});

void test('expectFile: patterns, hidden files, several matches and timeouts', async () => {
  await using(async (files) => {
    const csv = Buffer.from(reconText);
    server.files.set('inbound/recon-1.csv', { data: csv, mtime: 1 });
    server.files.set('inbound/.recon-2.csv', { data: Buffer.from('junk'), mtime: 1 });
    server.files.set('inbound/other.txt', { data: Buffer.from('junk'), mtime: 1 });
    assert.equal((await files.expectFile('inbound', 'recon-?.csv', { pollMs: 10 })).name, 'recon-1.csv');
    assert.equal((await files.expectFile('inbound', /^recon-\d\.csv$/g, { pollMs: 10 })).name, 'recon-1.csv');
    assert.equal(
      (await files.expectFile('inbound', /recon/y, { pollMs: 10 })).name,
      'recon-1.csv',
      'a /g or /y flag does not make the match flaky',
    );
    assert.equal((await files.expectFile('inbound', 'recon-1.csv', { pollMs: 10 })).records.length, 1);
    // The dot in a name is a dot, not a wildcard.
    await assert.rejects(
      files.expectFile('inbound', 'recon-1xcsv', { timeoutMs: 80, pollMs: 10 }),
      /no file matching recon-1xcsv appeared in inbound\/ within 80 ms \(it holds: other\.txt, recon-1\.csv\)/,
    );
    server.files.set('inbound/recon-2.csv', { data: csv, mtime: 1 });
    await assert.rejects(
      files.expectFile('inbound', 'recon-*.csv', { pollMs: 10 }),
      /2 files in inbound match recon-\*\.csv \(recon-1\.csv, recon-2\.csv\)/,
    );
    // A file that keeps changing never counts as finished.
    const growing = setInterval(() => {
      const file = server.files.get('inbound/live.csv') ?? { data: Buffer.alloc(0), mtime: 1 };
      file.data = Buffer.concat([file.data, Buffer.from('x')]);
      server.files.set('inbound/live.csv', file);
    }, 5);
    try {
      await assert.rejects(
        files.expectFile('inbound', 'live.csv', { timeoutMs: 200, pollMs: 20 }),
        /was still changing/,
      );
    } finally {
      clearInterval(growing);
    }
  });
});

void test('list, read and remove', async () => {
  await using(async (files) => {
    server.files.set('outbound/b.txt', { data: Buffer.from(settlementText(), 'latin1'), mtime: 1 });
    server.files.set('outbound/a.txt', { data: Buffer.from(settlementText(), 'latin1'), mtime: 1 });
    server.files.set('outbound/.hidden', { data: Buffer.from('x'), mtime: 1 });
    server.files.set('inbound/c.csv', { data: Buffer.from(reconText), mtime: 1 });
    assert.deepEqual(await files.list('outbound'), ['a.txt', 'b.txt']);
    assert.deepEqual(await files.list('inbound'), ['c.csv']);
    const read = await files.read('outbound', 'a.txt');
    assert.equal(read.records[1].fields.amount, '125000.50');
    await assert.rejects(files.read('outbound', 'missing.txt'), /outbound\/missing\.txt does not exist/);
    server.files.set('outbound/broken.txt', { data: Buffer.from('nonsense\r\n'), mtime: 1 });
    await assert.rejects(files.read('outbound', 'broken.txt'), (e) => refused(e, /matches no record type/));
    assert.equal(await files.remove('outbound', 'a.txt'), true);
    assert.equal(await files.remove('outbound', 'a.txt'), false);
    assert.deepEqual(await files.list('outbound'), ['b.txt', 'broken.txt']);
  });
});

void test('what a test dropped and the service did not take is removed when the fixture closes; the rest is left alone', async () => {
  const { files } = await connect();
  await files.drop('outbound', 'mine.txt', records);
  await files.drop('outbound', 'taken.txt', records);
  server.files.set('outbound/theirs.txt', { data: Buffer.from('x'), mtime: 1 });
  server.files.delete('outbound/taken.txt'); // the service picked it up
  await files.close();
  assert.deepEqual([...server.files.keys()], ['outbound/theirs.txt']);
  await assert.rejects(files.list('outbound'), /connection is closed/);
});

void test('a dropped connection is re-established for the next request', async () => {
  await using(async (files) => {
    const logins = server.logins;
    server.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await files.list('outbound'), []);
    assert.equal(server.logins, logins + 1);
  });
});

void test('provider coverage: one row per record type of a fixed-width folder, one per CSV or XML folder', () => {
  const dep = dependency();
  const rows = filesCoverage('drop', dep, [
    { dependency: 'drop', operation: 'outbound', status: 'header' },
    { dependency: 'drop', operation: 'outbound', status: 'detail' },
    { dependency: 'drop', operation: 'inbound', status: 'file' },
    { dependency: 'other', operation: 'outbound', status: 'trailer' },
    { dependency: 'drop', operation: 'notices', status: 'header' },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.operation, r.status, r.stubbed]),
    [
      ['outbound', 'header', true],
      ['outbound', 'detail', true],
      ['outbound', 'trailer', false],
      ['inbound', 'file', true],
      ['notices', 'file', false],
    ],
  );
  assert.ok(rows.every((r) => r.dependency === 'drop'));
  assert.throws(
    () => filesCoverage('drop', { ...dep, folders: { x: { format: `${FILES}/nope.yaml` } } }, []),
    /does not exist/,
  );
});

const secret = (text: string) =>
  assert.doesNotMatch(text, /SUPER_SECRET_PW|p@ss:w\/rd|p%40ss%3Aw%2Frd/, 'the password is printed');

void test('credentials never reach an error, its cause, or what inspecting the fixture prints', async () => {
  const malformed = await connect({ url: 'sftp://alice:SUPER_SECRET_PW@host:badport' }).then(
    () => undefined,
    (error: Error) => error,
  );
  assert.ok(malformed instanceof Error);
  assert.match(malformed.message, /is not a URL/);
  assert.equal(malformed.cause, undefined, 'the URL TypeError carries the whole url as input');
  secret(inspect(malformed, { depth: 10 }));
  const wrong = await connect({ url: `sftp://vgate:SUPER_SECRET_PW@127.0.0.1:${server.port}` }).then(
    () => undefined,
    (error: Error) => error,
  );
  assert.ok(wrong instanceof Error);
  assert.match(wrong.message, /cannot reach vgate@127\.0\.0\.1/);
  secret(inspect(wrong, { depth: 10 }));
  const { files } = await connect();
  try {
    const printed = inspect(files, { depth: 10, showHidden: true });
    assert.equal(printed, 'SftpFiles { name: "drop" }');
    secret(printed);
    secret(JSON.stringify(files));
    secret(`${inspect({ files }, { depth: 10 })}`);
    // The instance really does hold the url; only its printing is closed.
    assert.ok(files.dependency.url.includes('p%40ss'));
  } finally {
    await files.close();
  }
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { ...dependency(), url: 'http://alice:SUPER_SECRET_PW@x' },
      () => undefined,
      () => undefined,
    ),
    (error: Error) => {
      secret(inspect(error, { depth: 10 }));
      return /must start with sftp/.test(error.message);
    },
  );
});

void test('remove forgets a file the service already took, and cleanup never removes a file that is no longer the one dropped', async () => {
  const { files } = await connect();
  await files.drop('outbound', 'taken.txt', records);
  await files.drop('outbound', 'changed.txt', records);
  await files.drop('outbound', 'mine.txt', records);
  server.files.delete('outbound/taken.txt'); // the service picked it up ...
  assert.equal(await files.remove('outbound', 'taken.txt'), false);
  const theirs = Buffer.from('the service wrote this later');
  server.files.set('outbound/taken.txt', { data: theirs, mtime: 5 }); // ... and wrote a new one under the same name
  server.files.get('outbound/changed.txt')!.data = theirs; // or rewrote ours in place
  await files.close();
  assert.deepEqual([...server.files.keys()].sort(), ['outbound/changed.txt', 'outbound/taken.txt']);
  assert.deepEqual(server.files.get('outbound/taken.txt')!.data, theirs);
  assert.deepEqual(server.files.get('outbound/changed.txt')!.data, theirs);
});

void test('a drop whose write fails half way leaves no temporary file behind', async () => {
  await using(async (files, seen) => {
    server.failWrites = true;
    try {
      await assert.rejects(files.drop('outbound', 'a.txt', records), /disk full/);
    } finally {
      server.failWrites = false;
    }
    assert.deepEqual([...server.files.keys()], [], 'the temporary file was created and then removed');
    assert.ok(server.events.some((e) => /^REMOVE outbound\/\.vgate-/.test(e)));
    assert.deepEqual(seen, []);
    await files.drop('outbound', 'a.txt', records); // and the fixture still works
  });
});

void test('host key: pinned when given, and required for any host that is not loopback', async () => {
  assert.ok(/^SHA256:[A-Za-z0-9+/]{43}$/.test(server.hostKey), server.hostKey);
  const pinned = { ...dependency(), hostKey: server.hostKey };
  const files = await SftpFiles.connect(
    'drop',
    pinned,
    () => undefined,
    () => undefined,
  );
  assert.deepEqual(await files.list('outbound'), []);
  await files.close();
  const other = fingerprint(Buffer.from('some other key'));
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { ...dependency(), hostKey: other },
      () => undefined,
      () => undefined,
    ),
    (error: Error) => {
      // A substring, not a RegExp: a base64 fingerprint holds `+` and `/`.
      assert.ok(
        error.message.includes(`the server presented host key ${server.hostKey} but hostKey says ${other}`),
        error.message,
      );
      return true;
    },
  );
  const logins = server.logins;
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { ...dependency('sftp://u:p@sftp.example.test:22') },
      () => undefined,
      () => undefined,
    ),
    /sftp\.example\.test is not a loopback address[\s\S]*pin the server's host key with hostKey/,
  );
  await assert.rejects(
    SftpFiles.connect(
      'drop',
      { ...dependency('sftp://u:p@10.0.0.5') },
      () => undefined,
      () => undefined,
    ),
    /pin the server's host key with hostKey/,
  );
  assert.equal(server.logins, logins, 'nothing was connected to');
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1']) assert.equal(isLoopback(host), true, host);
  for (const host of ['10.0.0.1', '128.0.0.1', 'localhost.example', '127.0.0.1.example.com', '1270.0.0.1', '::2'])
    assert.equal(isLoopback(host), false, host);
});

void test('connect fails for a folder whose XML schema does not compile, before any connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-sftp-'));
  try {
    writeFileSync(
      join(dir, 'bad.xsd'),
      '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="A" type="xs:nope"/></xs:schema>',
    );
    writeFileSync(join(dir, 'bad.format.yaml'), 'format: xml\nencoding: utf-8\nschema: bad.xsd\n');
    const logins = server.logins;
    await assert.rejects(
      SftpFiles.connect(
        'drop',
        { kind: 'sftp', url: server.url, folders: { notices: { format: join(dir, 'bad.format.yaml') } } },
        () => undefined,
        () => undefined,
      ),
      /folder notices:[\s\S]*does not compile/,
    );
    assert.equal(server.logins, logins);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('direction: a test may not drop into an out folder nor wait for a file in an in folder', async () => {
  const directed: SftpDependency = {
    ...dependency(),
    folders: {
      outbound: { format: `${FILES}/settlement.format.yaml`, direction: 'out' },
      inbound: { format: `${FILES}/recon.format.yaml`, direction: 'in' },
    },
  };
  const files = await SftpFiles.connect(
    'drop',
    directed,
    () => undefined,
    () => undefined,
  );
  try {
    await assert.rejects(
      files.drop('outbound', 'a.txt', settlementText()),
      /refused drop into outbound: it is an out folder \(the service writes it\)/,
    );
    assert.equal(server.files.size, 0, 'nothing was written');
    await assert.rejects(
      files.expectFile('inbound', 'r.csv', { timeoutMs: 50 }),
      /refused expectFile in inbound: it is an in folder \(the service reads it\)/,
    );
  } finally {
    await files.close();
  }
});

void test('direction: parsed on folders; an unknown direction or field is refused', () => {
  const raw = (folders: unknown) => ({ kind: 'sftp', url: 'sftp://u:p@127.0.0.1:2222', folders });
  const parsed = parseLegacyDependency(
    'sftp',
    raw({ outbound: { format: 'a.yaml', direction: 'out' }, inbound: { format: 'b.yaml' } }),
    'deps.drop',
    '/svc',
  ) as SftpDependency;
  assert.deepEqual(parsed.folders, {
    outbound: { format: '/svc/a.yaml', direction: 'out' },
    inbound: { format: '/svc/b.yaml' },
  });
  assert.throws(
    () => parseLegacyDependency('sftp', raw({ outbound: { format: 'a.yaml', direction: 'up' } }), 'deps.drop', '/svc'),
    /deps\.drop\.folders\.outbound\.direction must be out \(the service writes\) or in \(the service reads\)/,
  );
  assert.throws(
    () => parseLegacyDependency('sftp', raw({ outbound: { format: 'a.yaml', dir: 'in' } }), 'deps.drop', '/svc'),
    /deps\.drop\.folders\.outbound has unknown field\(s\): dir/,
  );
});
