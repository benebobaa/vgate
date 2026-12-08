/**
 * The FTP transport under the shared batch-file rules (batch-files.ts), against an FTP server in this process
 * (ftp-memory-server.ts). The rules themselves (formats, names, folders, guard) are exercised through SFTP in
 * sftp.test.ts; here is what FTP adds: the transport's behaviour (atomic drop with a server that replaces on rename,
 * passive ports through a proxy, reconnecting, one command at a time), explicit FTPS with a pinned certificate, and
 * that the password stays out of every message.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { FileRefused } from '../batch/file.ts';
import { FILES } from '../batch/testkit.ts';
import { selfSignedCertificate } from '../env/catalog/ftp-cert.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { filesCoverage } from './batch-files.ts';
import { FtpFiles } from './ftp.ts';
import { startMemoryFtp, type MemoryFtp } from './ftp-memory-server.ts';
import { parseLegacyDependency, type FtpDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';

const GOOD = [
  'H20261207',
  'DTR-0001             000000012500050IDRrent      ',
  'DTR-0002             000000000000010USD          ',
  'T00000002000000000012500060',
];
const settlementText = (lines = GOOD) => lines.join('\r\n') + '\r\n';
const records = [
  { type: 'header', fileDate: '20261207' },
  { type: 'detail', transferId: 'TR-0001', amount: '125000.50', currency: 'IDR', memo: 'rent' },
  { type: 'detail', transferId: 'TR-0002', amount: '0.10', currency: 'USD' },
  { type: 'trailer', count: '2', total: '125000.60' },
];
const SECRET = 'SUPER_SECRET_PW';

let server: MemoryFtp;
before(async () => {
  server = await startMemoryFtp({ folders: ['outbound', 'inbound'] });
});
after(async () => {
  await server.close();
});
beforeEach(() => {
  server.files.clear();
  server.events.length = 0;
  server.commands.length = 0;
  server.failWrites = false;
  server.denied.clear();
});

const dependency = (extra: Partial<FtpDependency> = {}, from: MemoryFtp = server): FtpDependency => ({
  kind: 'ftp',
  url: from.url,
  passivePorts: from.passivePorts,
  folders: {
    outbound: { format: `${FILES}/settlement.format.yaml` },
    inbound: { format: `${FILES}/recon.format.yaml` },
  },
  ...extra,
});

async function connect(
  extra: Partial<FtpDependency> = {},
  options: { guard?: (operation: string) => void; from?: MemoryFtp } = {},
) {
  const seen: StubRecord[] = [];
  const files = await FtpFiles.connect(
    'legacy',
    dependency(extra, options.from),
    options.guard ?? (() => undefined),
    (r) => seen.push(r),
  );
  return { files, seen };
}

async function using<T>(run: (files: FtpFiles, seen: StubRecord[]) => Promise<T>, extra: Partial<FtpDependency> = {}) {
  const { files, seen } = await connect(extra);
  try {
    return await run(files, seen);
  } finally {
    await files.close();
  }
}

/** The text of every error and message a value can print. */
const printed = (value: unknown): string =>
  value instanceof Error
    ? `${value.name} ${value.message} ${value.stack ?? ''} ${inspect(value, { depth: 10 })} ${printed(value.cause)}`
    : String(value);

void test('connect: a wrong password, a bad url and a dependency that cannot be used fail before any test, without the password', async () => {
  const wrong = await connect({ url: `ftp://vgate:${SECRET}@127.0.0.1:${server.port}` }).then(
    () => assert.fail('connected with a wrong password'),
    (error: unknown) => error as Error,
  );
  assert.match(wrong.message, /cannot reach vgate@127\.0\.0\.1:\d+ over FTP: 530 Login incorrect/);
  assert.ok(!printed(wrong).includes(SECRET));
  await assert.rejects(connect({ url: server.url + '/sub' }), /has a path/);
  await assert.rejects(connect({ url: 'http://x' }), /must start with ftp:\/\/ or ftps:\/\/ \(got http:\/\/\)/);
  await assert.rejects(connect({ url: 'sftp://u:p@127.0.0.1:2222' }), /must start with ftp:\/\/ or ftps:\/\//);
  await assert.rejects(connect({ url: 'nonsense' }), /not a URL/);
  await assert.rejects(connect({ url: `ftp://127.0.0.1:${server.port}` }), /has no user/);
  const before = server.logins;
  const unusable = (extra: Partial<FtpDependency>) =>
    FtpFiles.connect(
      'legacy',
      { ...dependency(), ...extra },
      () => undefined,
      () => undefined,
    );
  await assert.rejects(
    unusable({ folders: { out: { format: `${FILES}/missing.yaml` } } }),
    /file format .* does not exist/,
  );
  await assert.rejects(unusable({ folders: {} }), /lists no folders/);
  await assert.rejects(unusable({ passivePorts: '2122' }), /passivePorts must be announced=reachable/);
  await assert.rejects(unusable({ ca: 'x' }), /ca needs an ftps:\/\/ url/);
  // Plain FTP sends the password in the clear: only to loopback.
  await assert.rejects(
    unusable({ url: 'ftp://vgate:pw@ftp.example.test:21' }),
    /ftp\.example\.test is not a loopback address and ftp:\/\/ sends the password in the clear: use ftps:\/\//,
  );
  assert.equal(server.logins, before, 'no connection is made for a dependency that cannot be used');
});

void test('drop: written under a hidden name, then renamed; the final name is never written to', async () => {
  await using(async (files, seen) => {
    const dropped = await files.drop('outbound', 'settlement-1.txt', records);
    assert.equal(dropped.records.length, 4);
    assert.equal(server.files.get('outbound/settlement-1.txt')?.data.toString('latin1'), settlementText());
    const stores = server.events.filter((e) => e.startsWith('STOR'));
    assert.equal(stores.length, 1);
    assert.match(stores[0], /^STOR outbound\/\.vgate-[0-9a-f-]+\.part$/);
    const temporary = stores[0].split(' ')[1];
    assert.equal(server.events.at(-1), `RENAME ${temporary} outbound/settlement-1.txt`);
    assert.deepEqual([...server.files.keys()], ['outbound/settlement-1.txt'], 'no temporary file is left');
    assert.deepEqual(
      seen.map((r) => [r.dependency, r.operation, r.status]),
      [
        ['legacy', 'outbound', 'header'],
        ['legacy', 'outbound', 'detail'],
        ['legacy', 'outbound', 'trailer'],
      ],
    );
  });
});

void test('drop refuses a file its format rejects before anything is sent', async () => {
  await using(async (files, seen) => {
    const wrongTotal = GOOD.slice(0, 3).concat('T00000002000000000012500061');
    await assert.rejects(files.drop('outbound', 'bad.txt', settlementText(wrongTotal)), FileRefused);
    await assert.rejects(files.drop('outbound', '../bad.txt', records), /file name/);
    assert.equal(server.events.length, 0, 'not even a temporary file was stored');
    assert.deepEqual(seen, []);
  });
});

void test('drop never overwrites, although this server replaces a file on rename', async () => {
  await using(async (files) => {
    await files.drop('outbound', 'one.txt', records);
    const first = server.files.get('outbound/one.txt')!.data;
    server.events.length = 0;
    await assert.rejects(
      files.drop(
        'outbound',
        'one.txt',
        records.slice(0, 3).concat({ type: 'trailer', count: '2', total: '125000.60' }),
      ),
      /outbound\/one\.txt already exists; drop never overwrites/,
    );
    assert.deepEqual([...server.files.keys()], ['outbound/one.txt'], 'the refused upload left no temporary file');
    assert.equal(server.files.get('outbound/one.txt')!.data, first, 'the file in place is the one it was');
    assert.ok(!server.events.some((e) => e.startsWith('RENAME')), 'the server was never asked to replace it');
  });
});

void test('a failed transfer leaves no temporary file behind', async () => {
  await using(async (files) => {
    server.failWrites = true;
    await assert.rejects(files.drop('outbound', 'one.txt', records), /451/);
    assert.deepEqual([...server.files.keys()], []);
    assert.ok(server.events.some((e) => /^REMOVE outbound\/\.vgate-/.test(e)));
  });
});

void test('expectFile waits for the service to finish a file, validates it, and records its record types', async () => {
  await using(async (files, seen) => {
    const full = Buffer.from(settlementText(), 'latin1');
    const waiting = files.expectFile('outbound', 'settlement-*.txt', { timeoutMs: 8000, pollMs: 40 });
    // The service writes in pieces; the file is not accepted while it grows.
    const path = 'outbound/settlement-20261207.txt';
    server.files.set(path, { data: full.subarray(0, 10), mtime: new Date() });
    for (let at = 20; at < full.length; at += 10) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      server.files.set(path, { data: full.subarray(0, at), mtime: new Date() });
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    server.files.set(path, { data: full, mtime: new Date() });
    const file = await waiting;
    assert.deepEqual(file.bytes, full);
    assert.deepEqual(
      file.records.map((r) => r.type),
      ['header', 'detail', 'detail', 'trailer'],
    );
    assert.deepEqual(
      seen.map((r) => r.status),
      ['header', 'detail', 'trailer'],
    );
    // A file that breaks its format is an error, not a quiet return.
    const bad = settlementText([GOOD[0], GOOD[1], GOOD[2], 'T00000003000000000012500061']);
    server.files.set('outbound/bad.txt', { data: Buffer.from(bad, 'latin1'), mtime: new Date() });
    await assert.rejects(files.expectFile('outbound', 'bad.txt', { timeoutMs: 5000, pollMs: 20 }), FileRefused);
    // Two matches, and none.
    server.files.set('outbound/settlement-b.txt', { data: full, mtime: new Date() });
    await assert.rejects(
      files.expectFile('outbound', 'settlement-*.txt', { timeoutMs: 3000, pollMs: 20 }),
      /2 files in outbound match settlement-\*\.txt/,
    );
    await assert.rejects(
      files.expectFile('outbound', 'nothing-*.txt', { timeoutMs: 200, pollMs: 20 }),
      /no file matching nothing-\*\.txt appeared in outbound\/ within 200 ms \(it holds: bad\.txt, settlement-20261207\.txt, settlement-b\.txt\)/,
    );
  });
});

void test('direction: a test may not drop into an out folder nor wait for a file in an in folder', async () => {
  const { files } = await connect({
    folders: {
      outbound: { format: `${FILES}/settlement.format.yaml`, direction: 'out' },
      inbound: { format: `${FILES}/recon.format.yaml`, direction: 'in' },
    },
  });
  try {
    await assert.rejects(files.drop('outbound', 'a.txt', records), /refused drop into outbound: it is an out folder/);
    await assert.rejects(
      files.expectFile('inbound', 'r.csv', { timeoutMs: 50 }),
      /refused expectFile in inbound: it is an in folder/,
    );
    assert.equal(server.events.length, 0);
  } finally {
    await files.close();
  }
});

void test('cleanup removes what the test dropped and the service did not take; close does it too', async () => {
  const { files } = await connect();
  await files.drop('outbound', 'mine.txt', records);
  await files.drop('outbound', 'taken.txt', records);
  await files.drop('outbound', 'replaced.txt', records);
  server.files.delete('outbound/taken.txt');
  server.files.set('outbound/replaced.txt', { data: Buffer.from('the service wrote this'), mtime: new Date() });
  await files.cleanup();
  assert.deepEqual([...server.files.keys()], ['outbound/replaced.txt'], 'a file the service replaced is left alone');
  await files.drop('outbound', 'left-behind.txt', records);
  await files.close();
  assert.deepEqual([...server.files.keys()], ['outbound/replaced.txt'], 'close removed the leftover');
  await assert.rejects(files.list('outbound'), /connection is closed/);
});

void test('list, read and remove work; the write guard stops drop and remove before anything is sent', async () => {
  await using(async (files) => {
    server.files.set('outbound/x.txt', { data: Buffer.from(settlementText(), 'latin1'), mtime: new Date() });
    server.files.set('outbound/.hidden', { data: Buffer.from('x'), mtime: new Date() });
    assert.deepEqual(await files.list('outbound'), ['x.txt'], 'hidden names are left out');
    assert.equal((await files.read('outbound', 'x.txt')).records.length, 4);
    await assert.rejects(files.read('outbound', 'nope.txt'), /outbound\/nope\.txt does not exist/);
    assert.equal(await files.remove('outbound', 'x.txt'), true);
    assert.equal(await files.remove('outbound', 'x.txt'), false);
    await assert.rejects(files.list('ghost'), /has no folder/);
  });
  const strict = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'legacy');
  const { files } = await connect({}, { guard: strict });
  try {
    server.events.length = 0;
    await assert.rejects(files.drop('outbound', 'a.txt', records), WriteRefused);
    await assert.rejects(files.remove('outbound', 'a.txt'), WriteRefused);
    assert.equal(server.events.length, 0);
  } finally {
    await files.close();
  }
});

void test('coverage rows are the same as SFTP: one per folder and record type, stubbed once a test dropped or checked one', async () => {
  await using(async (files, seen) => {
    await files.drop('outbound', 'a.txt', records);
    const rows = filesCoverage(
      'legacy',
      dependency(),
      seen.map((r) => ({ ...r })),
    );
    assert.deepEqual(
      rows.map((r) => [r.operation, r.status, r.stubbed]),
      [
        ['outbound', 'header', true],
        ['outbound', 'detail', true],
        ['outbound', 'trailer', true],
        ['inbound', 'file', false],
      ],
    );
  });
});

void test('passive mode: the announced port is mapped to the one that reaches the server, and the address in PASV is never used', async () => {
  // Without the map the data connection goes to the announced port, where nothing listens.
  const lost = await connect({ passivePorts: undefined }).then(
    async ({ files }) => {
      try {
        return await files.list('outbound').then(
          () => assert.fail('listed through an unmapped passive port'),
          (error: unknown) => error as Error,
        );
      } finally {
        await files.close();
      }
    },
    (error: unknown) => error as Error,
  );
  assert.match(lost.message, /ECONNREFUSED/);
  assert.match(
    lost.message,
    /the server announced passive port 4000\d: .* set passivePorts: '\{<name>\.passivePorts\}'/,
  );
  // Mapped, EPSV and PASV alike (PASV names 10.9.8.7, which is not the server).
  const noEpsv = await startMemoryFtp({ folders: ['outbound'], noEpsv: true });
  try {
    for (const from of [server, noEpsv]) {
      const { files } = await connect({}, { from });
      try {
        await files.drop('outbound', 'p.txt', records);
        assert.deepEqual(await files.list('outbound'), ['p.txt']);
        await files.remove('outbound', 'p.txt');
      } finally {
        await files.close();
      }
    }
    assert.ok(noEpsv.commands.includes('PASV'), 'the server without EPSV was reached with PASV');
    assert.ok(server.commands.some((c) => c === 'EPSV'));
    assert.ok(!server.commands.includes('PASV'), 'EPSV was enough where it works');
  } finally {
    await noEpsv.close();
  }
});

void test('a server without MLSD is listed with LIST', async () => {
  const plain = await startMemoryFtp({ folders: ['outbound'], noMlsd: true });
  try {
    const { files } = await connect({}, { from: plain });
    try {
      plain.files.set('outbound/x.txt', { data: Buffer.from(settlementText(), 'latin1'), mtime: new Date() });
      assert.deepEqual(await files.list('outbound'), ['x.txt']);
      assert.equal((await files.expectFile('outbound', 'x.txt', { timeoutMs: 3000, pollMs: 30 })).records.length, 4);
      assert.ok(plain.commands.some((c) => c.startsWith('LIST')) && !plain.commands.some((c) => c.startsWith('MLSD')));
    } finally {
      await files.close();
    }
  } finally {
    await plain.close();
  }
});

void test('the connection is opened again after the server closed it, and concurrent calls are served one at a time', async () => {
  await using(async (files) => {
    await files.drop('outbound', 'before.txt', records);
    const logins = server.logins;
    server.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(await files.list('outbound'), ['before.txt']);
    assert.equal(server.logins, logins + 1);
    const names = ['a', 'b', 'c', 'd', 'e'].map((n) => `${n}.txt`);
    const results = await Promise.all([
      ...names.map((name) => files.drop('outbound', name, records)),
      files.list('outbound'),
      files.list('inbound'),
    ]);
    assert.equal(results.length, 7);
    assert.deepEqual(await files.list('outbound'), ['a.txt', 'b.txt', 'before.txt', 'c.txt', 'd.txt', 'e.txt']);
    assert.equal(server.logins, logins + 1, 'one control connection served all of them');
  });
});

void test('the password never appears in what is printed, thrown or recorded, even when the server echoes it', async () => {
  const echo = await startMemoryFtp({ password: SECRET, folders: ['outbound'], echoPassword: true });
  try {
    const url = `ftp://vgate:${encodeURIComponent(SECRET)}@127.0.0.1:${echo.port}`;
    const { files } = await connect({ url, passivePorts: echo.passivePorts }, { from: echo });
    try {
      const shown = [
        inspect(files, { depth: 10, showHidden: true }),
        JSON.stringify(files),
        inspect({ files }, { depth: 9 }),
      ];
      assert.equal(shown[0], 'FtpFiles { name: "legacy" }');
      for (const text of shown) assert.ok(!text.includes(SECRET) && !text.includes(encodeURIComponent(SECRET)), text);
      // The instance really does hold the url; only its printing is closed.
      assert.ok(files.dependency.url.includes(SECRET));
      for (const attempt of [
        () => files.read('outbound', 'nope.txt'),
        () => files.drop('ghost', 'x.txt', records),
        () => files.drop('outbound', '../x', records),
      ])
        await attempt().then(
          () => assert.fail('expected a failure'),
          (error: unknown) => assert.ok(!printed(error).includes(SECRET), printed(error)),
        );
    } finally {
      await files.close();
    }
    // A wrong password, and a server whose answer quotes what it was sent.
    for (const guess of [SECRET + 'x', 'p@ss:w/rd']) {
      const failed = await connect(
        { url: `ftp://vgate:${encodeURIComponent(guess)}@127.0.0.1:${echo.port}` },
        { from: echo },
      ).then(
        () => assert.fail('connected'),
        (error: unknown) => error as Error,
      );
      assert.ok(!printed(failed).includes(guess), printed(failed));
    }
    assert.ok(!echo.commands.some((c) => c.includes(SECRET)), 'the fake masks PASS in its own log');
  } finally {
    await echo.close();
  }
});

void test('explicit FTPS: the pinned certificate is accepted, any other is refused, and the data channel is encrypted', async () => {
  const pinned = selfSignedCertificate('pinned', ['localhost', '127.0.0.1']);
  const other = selfSignedCertificate('other', ['localhost', '127.0.0.1']);
  const secure = await startMemoryFtp({
    folders: ['outbound'],
    tls: { certificate: pinned.certificate, privateKey: pinned.privateKey },
    requireTls: true,
  });
  try {
    const { files } = await connect({ ca: pinned.certificate }, { from: secure });
    try {
      assert.ok(secure.url.startsWith('ftps://'));
      await files.drop('outbound', 'tls.txt', records);
      assert.equal((await files.expectFile('outbound', 'tls.txt', { timeoutMs: 3000, pollMs: 30 })).records.length, 4);
      assert.deepEqual(
        secure.commands.filter((c) => /^(AUTH|PBSZ|PROT|USER)/.test(c)).slice(0, 4),
        ['AUTH TLS', 'USER vgate', 'PBSZ 0', 'PROT P'],
        'TLS first, then the user, then the protected data channel',
      );
    } finally {
      await files.close();
    }
    // The certificate of another server is not the pinned one; the failure names the reason, not the password.
    const wrong = await connect({ ca: other.certificate }, { from: secure }).then(
      () => assert.fail('accepted a certificate that is not the pinned one'),
      (error: unknown) => error as Error,
    );
    assert.match(wrong.message, /cannot reach vgate@127\.0\.0\.1:\d+ over FTPS: .*(self[- ]signed|unable to verify)/i);
    assert.ok(!printed(wrong).includes('p%40ss') && !printed(wrong).includes('p@ss:w/rd'));
    // Without ca the platform's roots are used, and a self-signed certificate is not among them.
    await assert.rejects(
      connect({ ca: undefined }, { from: secure }),
      /over FTPS: .*(self[- ]signed|unable to verify)/i,
    );
    // A plain connection to a server that requires TLS is refused by the server, not downgraded.
    await assert.rejects(
      connect({ url: secure.url.replace('ftps://', 'ftp://') }, { from: secure }),
      /cannot reach vgate@127\.0\.0\.1:\d+ over FTP: 534/,
    );
  } finally {
    await secure.close();
  }
  // ftps:// against a server that has no TLS fails instead of continuing in the clear.
  await assert.rejects(connect({ url: server.url.replace('ftp://', 'ftps://'), ca: pinned.certificate }), /over FTPS:/);
});

void test('ftp test-side config: schemes, direction, ca only with ftps, passivePorts as a string or a map', () => {
  const at = 'environments.local.dependencies.legacy';
  const raw = (extra: Record<string, unknown> = {}) => ({
    kind: 'ftp',
    url: 'ftp://u:p@127.0.0.1:2121',
    folders: {
      outbound: { format: 'deps/a.format.yaml', direction: 'out' },
      inbound: { format: 'deps/b.format.yaml' },
    },
    ...extra,
  });
  const parse = (extra?: Record<string, unknown>) =>
    parseLegacyDependency('ftp', raw(extra), at, '/svc') as FtpDependency;
  assert.deepEqual(parse().folders, {
    outbound: { format: '/svc/deps/a.format.yaml', direction: 'out' },
    inbound: { format: '/svc/deps/b.format.yaml' },
  });
  assert.equal(parse({ url: 'ftps://u:p@127.0.0.1:2121' }).url, 'ftps://u:p@127.0.0.1:2121');
  assert.throws(() => parse({ url: 'sftp://u:p@h' }), /must be a ftp or ftps URL/);
  const pem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
  assert.equal(parse({ url: 'ftps://u:p@h', ca: pem }).ca, pem);
  assert.throws(() => parse({ ca: pem }), /ca needs an ftps:\/\/ url/);
  assert.throws(() => parse({ url: 'ftps://u:p@h', ca: 'not a certificate' }), /ca must be a PEM certificate/);
  assert.equal(parse({ passivePorts: '2122=54001,2123=54002' }).passivePorts, '2122=54001,2123=54002');
  assert.equal(parse({ passivePorts: { 2122: 54001, 2123: 54002 } }).passivePorts, '2122=54001,2123=54002');
  for (const bad of ['2122', '2122=', 'a=b', '0=1', '2122=70000', '2122=1,2122=2', 7])
    assert.throws(() => parse({ passivePorts: bad }), /passivePorts/, String(bad));
  // Placeholders stay until the environment is up, whatever they stand for.
  const early = parse({ url: '{legacy.url}', ca: '{legacy.certificate}', passivePorts: '{legacy.passivePorts}' });
  assert.deepEqual(
    [early.url, early.ca, early.passivePorts],
    ['{legacy.url}', '{legacy.certificate}', '{legacy.passivePorts}'],
  );
});

void test('passive mode: a port the server announces that is not in passivePorts is refused, and nothing is connected to', async () => {
  // Something unrelated listens on the control host at the port the server will announce.
  let connections = 0;
  const bystander = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => bystander.listen(0, '127.0.0.1', resolve));
  const unmapped = (bystander.address() as { port: number }).port;
  const odd = await startMemoryFtp({ folders: ['inbound'], announceFrom: unmapped });
  try {
    const map = odd.passivePorts
      .split(',')
      .filter((pair) => !pair.startsWith(`${unmapped}=`))
      .join(',');
    const { files } = await connect({ passivePorts: map }, { from: odd });
    try {
      await assert.rejects(
        files.list('inbound'),
        new RegExp(`announced passive port ${unmapped}, which is not in passivePorts \\(.*\\): not connecting to it`),
      );
      await assert.rejects(
        files.drop('inbound', 'a.csv', 'x'),
        FileRefused,
        'the format refuses the text before any port is used',
      );
    } finally {
      await files.close();
    }
    assert.equal(connections, 0, 'the helper never connected to the unrelated listener');
  } finally {
    await odd.close();
    bystander.close();
  }
});

void test('drop never overwrites on a case-insensitive server: A.csv is the file a.csv would replace', async () => {
  const iis = await startMemoryFtp({ folders: ['inbound'], caseInsensitive: true });
  const recon = (id: string) =>
    [
      'transfer_id,clearing_ref,amount,currency,status,settled_on,reason',
      `${id},CH884201,125000.50,IDR,SETTLED,2026-12-07,`,
    ].join('\r\n') + '\r\n';
  try {
    const { files } = await connect({}, { from: iis });
    try {
      await files.drop('inbound', 'A.csv', recon('TR-0001'));
      await assert.rejects(
        files.drop('inbound', 'a.csv', recon('TR-0002')),
        /inbound\/a\.csv already exists; drop never overwrites/,
      );
      assert.deepEqual(
        [...iis.files.keys()],
        ['inbound/A.csv'],
        'the file in place is untouched and nothing else was written',
      );
      assert.match(iis.files.get('inbound/A.csv')!.data.toString(), /TR-0001/);
      assert.deepEqual(await files.list('inbound'), ['A.csv']);
    } finally {
      await files.close();
    }
  } finally {
    await iis.close();
  }
});

void test('a 550 that means "denied" is an error, never "missing": read and remove throw, cleanup keeps the file', async () => {
  await using(async (files) => {
    const text = settlementText();
    await files.drop('outbound', 'locked.txt', text);
    server.denied.add('outbound/locked.txt');
    await assert.rejects(files.read('outbound', 'locked.txt'), /550 Permission denied/);
    await assert.rejects(files.remove('outbound', 'locked.txt'), /550 Permission denied/);
    // The same code for a file that is not there is the honest "missing".
    await assert.rejects(files.read('outbound', 'nope.txt'), /outbound\/nope\.txt does not exist/);
    assert.equal(await files.remove('outbound', 'nope.txt'), false);
    await files.cleanup();
    assert.ok(server.files.has('outbound/locked.txt'), 'cleanup could not remove it and left it, without failing');
  });
  server.denied.clear();
});

void test('FTPS: the certificate is checked for the host name on the control connection and on every data connection', async () => {
  const control = selfSignedCertificate('control', ['localhost', '127.0.0.1']);
  const elsewhere = selfSignedCertificate('elsewhere', ['other.example']);
  // A certificate for other names, pinned: refused, whichever way the host is written.
  const wrongNames = await startMemoryFtp({
    folders: ['outbound'],
    tls: { certificate: elsewhere.certificate, privateKey: elsewhere.privateKey },
  });
  try {
    await assert.rejects(
      connect({ ca: elsewhere.certificate }, { from: wrongNames }),
      /over FTPS: Hostname\/IP does not match certificate's altnames: IP: 127\.0\.0\.1 is not in the cert's list/,
    );
    await assert.rejects(
      connect(
        { url: wrongNames.url.replace('127.0.0.1', 'localhost'), ca: elsewhere.certificate },
        { from: wrongNames },
      ),
      /Host: localhost\. is not in the cert's altnames: DNS:other\.example/,
    );
  } finally {
    await wrongNames.close();
  }
  // The control connection presents the pinned certificate; the data connections present another one that is trusted
  // too (both are in the pin) but is for other names: the data connection must be refused on the name alone.
  const split = await startMemoryFtp({
    folders: ['outbound'],
    tls: { certificate: control.certificate, privateKey: control.privateKey },
    dataTls: { certificate: elsewhere.certificate, privateKey: elsewhere.privateKey },
  });
  try {
    const { files } = await connect({ ca: control.certificate + elsewhere.certificate }, { from: split });
    try {
      // The client refuses the certificate and drops the socket; which of the two the caller sees first is a race.
      await assert.rejects(
        files.list('outbound'),
        /Hostname\/IP does not match certificate's altnames|disconnected before secure TLS connection/,
      );
    } finally {
      await files.close();
    }
  } finally {
    await split.close();
  }
  // The control: the same arrangement with a data certificate for the right names works, so it was the name.
  const sameNames = await startMemoryFtp({
    folders: ['outbound'],
    tls: { certificate: control.certificate, privateKey: control.privateKey },
    dataTls: { certificate: control.certificate, privateKey: control.privateKey },
  });
  // A listing with something in it: the fake closes the data connection of an empty one before the handshake ends.
  sameNames.files.set('outbound/settlement.txt', { data: Buffer.from('x'), mtime: new Date() });
  try {
    const { files } = await connect({ ca: control.certificate }, { from: sameNames });
    try {
      assert.deepEqual(await files.list('outbound'), ['settlement.txt']);
    } finally {
      await files.close();
    }
  } finally {
    await sameNames.close();
  }
});
