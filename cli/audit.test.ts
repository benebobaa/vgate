/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { advanceChain, chainStart } from '../packages/verification/audit-chain.ts';
import { ANCHOR_SCHEMA, auditAnchor, auditVerify, parseAnchor } from './audit.ts';
import { AUDIT_TOKEN, startTrustServer, type TrustServer } from './fake-trust-server.ts';
import { EXIT, UsageError, type Result } from './output.ts';

const FAST = { attempts: 2, baseMs: 1, maxMs: 2 };
const FIXTURES = join(import.meta.dirname, 'fixtures', 'rfc3161');
const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let server: TrustServer;
beforeEach(async () => {
  server = await startTrustServer(12);
});
afterEach(() => server.close());

const common = () => ({ server: server.url, token: AUDIT_TOKEN, env: {}, retry: FAST });
const anchor = (out: string, extra: Record<string, unknown> = {}) => auditAnchor({ ...common(), out, ...extra });
const verify = (anchors: string, extra: Record<string, unknown> = {}) =>
  auditVerify({ ...common(), anchors, ...extra });
/** A DER fixture, kept base64 (`<name>.b64`) because the release runtime carries its files as UTF-8 text. */
const fixtureDer = (name: string) => Buffer.from(readFileSync(join(FIXTURES, `${name}.b64`), 'utf8'), 'base64');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const text = (r: Result) => `${r.summary}\n${(r.text ?? []).join('\n')}`;
const anchorFile = (dir: string, seq: number) => join(dir, `audit-anchor-${String(seq).padStart(12, '0')}.json`);

describe('audit anchor', () => {
  it('writes vgate.audit-anchor/1 with the server, the head and the date, after checking the chain from the genesis', async () => {
    const out = tmp('anchors-');
    const result = await anchor(out, { now: new Date('2026-12-10T08:00:00.000Z') });
    assert.equal(result.exitCode, EXIT.ok, text(result));
    const head = server.chain.at(-1)!;
    assert.deepEqual(read(anchorFile(out, head.seq)), {
      schema: ANCHOR_SCHEMA,
      server: server.url,
      seq: head.seq,
      hash: head.hash,
      at: '2026-12-10T08:00:00.000Z',
    });
    assert.match(result.summary, new RegExp(`ANCHORED entry ${head.seq}`));
    assert.deepEqual((result.data as any).checked, { entries: 12, mode: 'from the genesis' });
    assert.equal(
      server.requests.some((r) => r.startsWith('POST')),
      false,
      'nothing is sent to the server by default',
    );
  });

  it('a second run with nothing new writes nothing; a later one checks only what came after the last anchor', async () => {
    const out = tmp('anchors-');
    await anchor(out);
    const again = await anchor(out);
    assert.equal(again.exitCode, EXIT.ok);
    assert.match(again.summary, /Already anchored/);
    assert.equal(readdirSync(out).length, 1);
    server.append('user.updated', { n: 99 });
    server.append('user.updated', { n: 100 });
    server.requests.length = 0;
    const next = await anchor(out);
    assert.equal(next.exitCode, EXIT.ok, text(next));
    assert.equal(readdirSync(out).length, 2);
    assert.equal((next.data as any).checked.entries, 2);
    assert.match((next.data as any).checked.mode, /since the anchor at entry 12/);
    assert.ok(
      server.requests.some((r) => r.includes('/audit/entries?after=12')),
      server.requests.join('\n'),
    );
    assert.equal(
      server.requests.some((r) => r.includes('after=0')),
      false,
      'it did not walk the whole chain again',
    );
  });

  it('refuses to anchor a chain that does not verify, and writes nothing', async () => {
    const out = join(tmp('anchors-'), 'new');
    server.chain[5] = { ...server.chain[5], details: { n: 'edited' } };
    const result = await anchor(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /NOT ANCHORED.*entry 6 was edited/);
    assert.equal(existsSync(out), false);
  });

  it('refuses a head below, or different from, the anchor it already holds', async () => {
    const out = tmp('anchors-');
    await anchor(out);
    server.chain.length = 8;
    const rolledBack = await anchor(out);
    assert.equal(rolledBack.exitCode, EXIT.failed);
    assert.match(rolledBack.summary, /ends at entry 8, below the anchor at entry 12.*rolled back/);
    const fork = await startTrustServer(12);
    try {
      // Another history under the same address: same seq, different hash.
      server.chain = fork.chain.map((e) => ({ ...e, details: { other: true } }));
      server.rehash();
      const rewritten = await anchor(out);
      assert.equal(rewritten.exitCode, EXIT.failed);
      assert.match(rewritten.summary, /entry 12 has the hash .* the chain was rewritten/);
    } finally {
      await fork.close();
    }
    assert.equal(readdirSync(out).length, 1, 'the anchor kept is never overwritten');
  });

  it('a head the entries do not reach is refused', async () => {
    server.headOverride = { seq: 99, hash: 'a'.repeat(64) };
    const result = await anchor(tmp('anchors-'));
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /end at 12.*not at the head it reports \(99/);
  });

  it('reports the anchor back with --report (location included), and says so when the server refuses', async () => {
    const out = tmp('anchors-');
    const ok = await anchor(out, { report: true, location: 'git: acme/vgate-anchors' });
    assert.equal(ok.exitCode, EXIT.ok, text(ok));
    assert.equal(server.reported.length, 1);
    assert.deepEqual(Object.keys(server.reported[0]).sort(), ['at', 'hash', 'location', 'seq']);
    assert.equal(server.reported[0].location, 'git: acme/vgate-anchors');
    server.append('user.updated');
    server.reportStatus = 403;
    const refused = await anchor(out, { report: true });
    assert.equal(refused.exitCode, EXIT.failed);
    assert.match(refused.summary, /written to .* but the server refused the report \(HTTP 403\)/);
    assert.equal(refused.summary.includes(AUDIT_TOKEN), false, 'the token never reaches a message');
    assert.equal(readdirSync(out).length, 2, 'the anchor stays written');
  });

  it('is not ready without a token, with a token of the wrong kind, a refused token, or no server', async () => {
    const out = join(tmp('anchors-'), 'new');
    const none = await auditAnchor({ server: server.url, env: {}, out, retry: FAST });
    assert.equal(none.exitCode, EXIT.notReady);
    assert.match(none.summary, /no audit token.*VGATE_AUDIT_TOKEN/);
    const wrong = await auditAnchor({ server: server.url, token: `vgr_${'A'.repeat(43)}`, env: {}, out, retry: FAST });
    assert.equal(wrong.exitCode, EXIT.notReady);
    const refused = await auditAnchor({
      server: server.url,
      token: `vga_${'B'.repeat(43)}`,
      env: {},
      out,
      retry: FAST,
    });
    assert.equal(refused.exitCode, EXIT.notReady);
    assert.match(refused.summary, /HTTP 401/);
    assert.equal(refused.summary.includes('vga_BBBB'), false);
    const gone = await auditAnchor({ ...common(), server: 'http://127.0.0.1:1', out });
    assert.equal(gone.exitCode, EXIT.notReady);
    assert.match(gone.summary, /cannot be reached/);
    assert.equal(existsSync(out), false);
    const viaEnv = await auditAnchor({ server: server.url, env: { VGATE_AUDIT_TOKEN: AUDIT_TOKEN }, out, retry: FAST });
    assert.equal(viaEnv.exitCode, EXIT.ok, 'the token can come from VGATE_AUDIT_TOKEN');
  });

  it('refuses a call that is wrong before it reaches the server', async () => {
    await assert.rejects(auditAnchor({ ...common() }), UsageError);
    await assert.rejects(anchor(tmp('a-'), { tsaCa: '/x.pem' }), /--tsa-ca belongs to --tsa/);
    await assert.rejects(anchor(tmp('a-'), { tsa: 'ftp://tsa.example.test' }), /http\(s\)/);
    await assert.rejects(anchor(tmp('a-'), { tsa: 'http://tsa.example.test/tsr' }), /plain http/);
    await assert.rejects(anchor(tmp('a-'), { tsa: 'not a url' }), UsageError);
    await assert.rejects(auditAnchor({ env: {}, token: AUDIT_TOKEN, out: tmp('a-') }), /--server/);
    assert.equal(server.requests.length, 0);
  });
});

describe('audit verify', () => {
  let out: string;
  beforeEach(async () => {
    out = tmp('anchors-');
    await anchor(out);
    for (let i = 0; i < 5; i++) server.append('user.updated', { later: i });
    await anchor(out);
  });

  it('passes: the chain recomputes from the genesis and every anchor is part of it', async () => {
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.match(result.summary, /AUDIT LOG VERIFIED: 17 entries.*2 of 2 anchors.*newest: entry 17/);
    assert.deepEqual(
      (result.data as any).anchors.map((a: any) => [a.seq, a.status]),
      [
        [12, 'verified'],
        [17, 'verified'],
      ],
    );
  });

  it('what the CLI recomputes is what the server would write: the same entryHash from both sides', () => {
    const state = chainStart();
    assert.equal(advanceChain(state, server.chain), null);
    assert.equal(state.prevHash, server.chain.at(-1)!.hash);
  });

  it('an entry edited: fails at that entry with what changed', async () => {
    server.chain[3] = { ...server.chain[3], details: { n: 'rewritten' } };
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /NOT VERIFIED/);
    assert.match(text(result), /entry 4 was edited/);
  });

  it('an entry removed: the chain no longer links, and the entry is named', async () => {
    server.chain.splice(6, 1);
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(text(result), /entry 8 does not follow the entry before it.*an entry was removed or inserted/);
  });

  it('a chain truncated below an anchor: fails with the anchor it no longer reaches', async () => {
    server.chain.length = 14;
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(text(result), /anchor 17 .*ends at entry 14, below this anchor.*removed or the log was rolled back/);
    assert.equal((result.data as any).anchors[0].status, 'verified', 'the older anchor is still part of the chain');
    assert.equal((result.data as any).anchors[1].status, 'failed');
  });

  it('a whole chain rewritten consistently from some entry on: the anchor shows the hash changed', async () => {
    server.chain[10] = { ...server.chain[10], details: { forged: true } };
    server.rehash();
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(
      text(result),
      /anchor 12 .*the chain's entry 12 has the hash [0-9a-f]{64}, the anchor says [0-9a-f]{64}: it was rewritten/,
    );
  });

  it('an anchored entry dropped from a relinked chain: no entry at that number', async () => {
    server.chain = server.chain.filter((e) => e.seq !== 12);
    server.rehash();
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(text(result), /anchor 12 .*the chain has no entry 12 \(it was removed\)/);
  });

  it('an anchor of another server fails: the wrong server', async () => {
    const file = anchorFile(out, 12);
    writeFileSync(file, `${JSON.stringify({ ...read(file), server: 'https://elsewhere.example.test' }, null, 2)}\n`);
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(
      text(result),
      /anchor 12 .*it is an anchor of https:\/\/elsewhere\.example\.test, not of http:\/\/127\.0\.0\.1/,
    );
  });

  it('a head that disagrees with the entries fails, and so does an anchor file that is not an anchor', async () => {
    server.headOverride = { seq: 17, hash: 'f'.repeat(64) };
    const lying = await verify(out);
    assert.equal(lying.exitCode, EXIT.failed);
    assert.match(text(lying), /server reports the head 17/);
    server.headOverride = undefined;
    writeFileSync(anchorFile(out, 99), '{"schema":"something else"}');
    const odd = await verify(out);
    assert.equal(odd.exitCode, EXIT.failed);
    assert.match(text(odd), /audit-anchor-000000000099\.json is not a vgate\.audit-anchor\/1/);
  });

  it('needs an anchor directory with anchors in it, and a token', async () => {
    await assert.rejects(auditVerify({ ...common() }), /Pass --anchors/);
    const empty = await verify(tmp('empty-'));
    assert.equal(empty.exitCode, EXIT.notReady);
    assert.match(empty.summary, /holds no audit-anchor/);
    const none = await auditVerify({ server: server.url, env: {}, anchors: out, retry: FAST });
    assert.equal(none.exitCode, EXIT.notReady);
    await assert.rejects(verify(join(out, 'missing')), /cannot be read/);
  });

  it('parseAnchor refuses what is not an anchor, whatever it is', () => {
    for (const bytes of ['', 'x', '[]', '{}', '{"schema":"vgate.audit-anchor/1"}', 'a'.repeat(20_000)])
      assert.ok('problem' in parseAnchor(Buffer.from(bytes)), bytes.slice(0, 20));
  });
});

describe('time stamps beside the anchors (RFC 3161)', () => {
  it('a rejected response next to an anchor fails verify with the authority’s reason', async () => {
    const out = tmp('anchors-');
    await anchor(out);
    writeFileSync(`${anchorFile(out, 12)}.tsr`, fixtureDer('rejected.tsr'));
    const result = await verify(out);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(text(result), /its time stamp is not valid: .*rejection/);
  });

  it('a time stamp issued for other data fails (the anchor was swapped after it was stamped)', async () => {
    const out = tmp('anchors-');
    await anchor(out);
    writeFileSync(`${anchorFile(out, 12)}.tsr`, fixtureDer('good.tsr'));
    const result = await verify(out, { tsaCa: join(FIXTURES, 'ca.crt') });
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(text(result), /issued for other data/);
  });

  it('a token rewritten for other data and time, naming a signature algorithm vgate does not check, fails', async () => {
    // The SignerInfo's algorithm is not covered by the signature: naming one the verifier skips must not skip the check.
    const out = tmp('anchors-');
    await anchor(out);
    const file = anchorFile(out, 12);
    const at = read(file).at as string;
    const later = new Date(Date.parse(at) + 60_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
    writeFileSync(`${file}.tsr`, forgeToken(readFileSync(file), later));
    const result = await verify(out, { tsaCa: join(FIXTURES, 'ca.crt') });
    assert.equal(result.exitCode, EXIT.failed, text(result));
    assert.match(text(result), /signature algorithm 1\.2\.840\.113549\.1\.1\.10 is not supported/);
    assert.doesNotMatch(result.summary, /with an RFC 3161 time stamp/);
    const noCa = await verify(out);
    assert.equal(noCa.exitCode, EXIT.failed, 'without --tsa-ca a forged token still fails');
  });

  const hasOpenSsl = spawnSync('openssl', ['ts', '-help'], { encoding: 'utf8' }).status !== null;

  /** A local RFC 3161 authority made of the openssl on this machine: no network, a throwaway CA, a throwaway key. */
  async function localTsa() {
    const dir = tmp('tsa-');
    const run = (args: string[]) => spawnSync('openssl', args, { cwd: dir, encoding: 'utf8', input: '' });
    writeFileSync(join(dir, 'serial'), '01\n');
    writeFileSync(
      join(dir, 'ext.cnf'),
      '[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n' +
        '[v3_tsa]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,timeStamping\nsubjectKeyIdentifier=hash\n',
    );
    writeFileSync(
      join(dir, 'ca.cnf'),
      '[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Local Test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n',
    );
    writeFileSync(
      join(dir, 'tsa.cnf'),
      'oid_section=o\n[o]\np=1.2.3.4.1\n[tsa]\ndefault_tsa=t\n[t]\ndir=.\nserial=$dir/serial\ncrypto_device=builtin\n' +
        'signer_cert=$dir/tsa.crt\ncerts=$dir/ca.crt\nsigner_key=$dir/tsa.key\nsigner_digest=sha256\ndefault_policy=p\n' +
        'other_policies=p\ndigests=sha256\naccuracy=secs:1\nordering=no\ntsa_name=yes\ness_cert_id_alg=sha256\n',
    );
    const steps = [
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-keyout',
        'ca.key',
        '-out',
        'ca.crt',
        '-days',
        '30',
        '-config',
        'ca.cnf',
      ],
      ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'tsa.key', '-out', 'tsa.csr', '-subj', '/CN=Local Test TSA'],
      [
        'x509',
        '-req',
        '-in',
        'tsa.csr',
        '-CA',
        'ca.crt',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-out',
        'tsa.crt',
        '-days',
        '30',
        '-extfile',
        'ext.cnf',
        '-extensions',
        'v3_tsa',
      ],
    ];
    for (const step of steps) if (run(step).status !== 0) return undefined;
    const http: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        writeFileSync(join(dir, 'q.tsq'), Buffer.concat(chunks));
        const made = run([
          'ts',
          '-reply',
          '-queryfile',
          'q.tsq',
          '-config',
          'tsa.cnf',
          '-section',
          't',
          '-out',
          'r.tsr',
        ]);
        if (made.status !== 0) {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/timestamp-reply' }).end(readFileSync(join(dir, 'r.tsr')));
      });
    });
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    return {
      url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/tsr`,
      ca: join(dir, 'ca.crt'),
      close: () => new Promise<void>((done) => (http.closeAllConnections(), http.close(() => done()))),
    };
  }

  it(
    '--tsa stores the response and the request beside the anchor; verify checks them against --tsa-ca',
    { skip: !hasOpenSsl },
    async (t) => {
      const tsa = await localTsa();
      if (!tsa) return t.skip('this openssl cannot make a time-stamp authority');
      try {
        const out = tmp('anchors-');
        const result = await anchor(out, { tsa: tsa.url, tsaCa: tsa.ca });
        assert.equal(result.exitCode, EXIT.ok, text(result));
        const file = anchorFile(out, 12);
        assert.ok(existsSync(`${file}.tsr`) && existsSync(`${file}.tsq`));
        assert.equal((result.data as any).timestamp.trusted, true);

        const good = await verify(out, { tsaCa: tsa.ca });
        assert.equal(good.exitCode, EXIT.ok, text(good));
        assert.match(good.summary, /1 with an RFC 3161 time stamp/);
        assert.equal((good.data as any).anchors[0].timestamp.status, 'verified');

        // Without the CA the stamp cannot be trusted, and verify says so instead of calling it verified.
        const noCa = await verify(out);
        assert.equal(noCa.exitCode, EXIT.ok);
        assert.equal((noCa.data as any).anchors[0].timestamp.status, 'not verifiable');
        assert.match(text(noCa), /time stamp not verifiable/);

        // The anchor edited after it was stamped (its date moved) no longer matches the stamp.
        writeFileSync(file, readFileSync(file, 'utf8').replace(/"at": "[^"]+"/, '"at": "2026-12-11T00:00:00.000Z"'));
        const edited = await verify(out, { tsaCa: tsa.ca });
        assert.equal(edited.exitCode, EXIT.failed);
        assert.match(text(edited), /issued for other data/);
      } finally {
        await tsa.close();
      }
    },
  );

  it(
    '--tsa that cannot be reached keeps the anchor and exits 3; one that is wrongly signed exits 1',
    { skip: !hasOpenSsl },
    async () => {
      const out = tmp('anchors-');
      const down = await anchor(out, { tsa: 'http://127.0.0.1:1/tsr' });
      assert.equal(down.exitCode, EXIT.notReady);
      assert.match(down.summary, /anchor was written to .* but the time stamp authority could not be used/);
      assert.ok(existsSync(anchorFile(out, 12)));
      // An authority that answers with a response for other data (a replayed one) is not trusted.
      const replay = createServer((req, res) => {
        req.resume();
        req.on('end', () =>
          res.writeHead(200, { 'content-type': 'application/timestamp-reply' }).end(fixtureDer('good.tsr')),
        );
      });
      await new Promise<void>((done) => replay.listen(0, '127.0.0.1', done));
      try {
        const out2 = tmp('anchors-');
        const bad = await anchor(out2, {
          tsa: `http://127.0.0.1:${(replay.address() as AddressInfo).port}/`,
          tsaCa: join(FIXTURES, 'ca.crt'),
        });
        assert.equal(bad.exitCode, EXIT.failed);
        assert.match(bad.summary, /time stamp is not valid: .*imprint/);
      } finally {
        replay.closeAllConnections();
        replay.close();
      }
    },
  );

  it(
    'an anchor whose time stamp failed is stamped on the next run, not left as "already anchored"',
    { skip: !hasOpenSsl },
    async (t) => {
      const out = tmp('anchors-');
      const down = await anchor(out, { tsa: 'http://127.0.0.1:1/tsr' });
      assert.equal(down.exitCode, EXIT.notReady);
      const again = await anchor(out, { tsa: 'http://127.0.0.1:1/tsr' });
      assert.equal(again.exitCode, EXIT.notReady, 'still no stamp: not "nothing new to write"');
      assert.match(again.summary, /anchor kept in .* but the time stamp authority could not be used/);
      const tsa = await localTsa();
      if (!tsa) return t.skip('this openssl cannot make a time-stamp authority');
      try {
        const stamped = await anchor(out, { tsa: tsa.url, tsaCa: tsa.ca });
        assert.equal(stamped.exitCode, EXIT.ok, text(stamped));
        assert.match(stamped.summary, /written earlier .* is now time-stamped/);
        assert.ok(existsSync(`${anchorFile(out, 12)}.tsr`));
        assert.equal(readdirSync(out).filter((n) => n.endsWith('.json')).length, 1);
        const done = await anchor(out, { tsa: tsa.url, tsaCa: tsa.ca });
        assert.match(done.summary, /Already anchored/);
        assert.equal((await verify(out, { tsaCa: tsa.ca })).exitCode, EXIT.ok);
      } finally {
        await tsa.close();
      }
    },
  );
});

describe('audit on a busy server', () => {
  it('entries appended after the head was read are not taken for tampering', async () => {
    const fake = await startTrustServer(12);
    let appendOnHead = false;
    const forward = async (req: IncomingMessage, res: ServerResponse) => {
      const upstream = await fetch(fake.url + req.url, { headers: { authorization: req.headers.authorization ?? '' } });
      const body = Buffer.from(await upstream.arrayBuffer());
      // A sign-in lands between GET /audit/head and the walk over /audit/entries.
      if (appendOnHead && req.url?.startsWith('/api/v1/audit/head')) fake.append('user.signed_in');
      res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(body);
    };
    const proxy = createServer((req, res) => void forward(req, res).catch(() => res.writeHead(502).end()));
    await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
    try {
      const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const busy = { server: url, token: AUDIT_TOKEN, env: {}, retry: FAST };
      const out = tmp('anchors-');
      appendOnHead = true;
      const first = await auditAnchor({ ...busy, out });
      assert.equal(first.exitCode, EXIT.ok, first.summary);
      assert.equal((first.data as any).seq, 12);
      const second = await auditAnchor({ ...busy, out });
      assert.equal(second.exitCode, EXIT.ok, second.summary);
      assert.equal((second.data as any).seq, 13, 'the next run anchors the entry that arrived meanwhile');
      const checked = await auditVerify({ ...busy, anchors: out });
      assert.equal(checked.exitCode, EXIT.ok, checked.summary);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
      await fake.close();
    }
  });
});

/**
 * The fixture token rewritten for `data` at `genTime` (YYYYMMDDhhmmss) without the TSA's key: the imprint, the time
 * and the message-digest attribute are recomputed, and the SignerInfo names RSASSA-PSS so a lax verifier skips it.
 */
function forgeToken(data: Buffer, genTime: string): Buffer {
  const out = Buffer.from(fixtureDer('good.tsr'));
  const len = (at: number) => {
    let n = out[at + 1];
    let body = at + 2;
    if (n > 0x80) {
      const k = n & 0x7f;
      n = 0;
      for (let i = 0; i < k; i++) n = n * 256 + out[body + i];
      body += k;
    }
    return { body, end: body + n };
  };
  const tstOid = Buffer.from('060b2a864886f70d0109100104', 'hex');
  const wrap = len(out.indexOf(tstOid) + tstOid.length);
  const octets = len(wrap.body);
  const tst = out.subarray(octets.body, octets.end);
  const imprintAt =
    tst.indexOf(Buffer.from([0x04, 0x20]), tst.indexOf(Buffer.from('0609608648016503040201', 'hex'))) + 2;
  createHash('sha256').update(data).digest().copy(tst, imprintAt);
  Buffer.from(genTime, 'ascii').copy(tst, tst.indexOf(Buffer.from('20', 'ascii'), tst.indexOf(0x18)));
  const mdOid = Buffer.from('06092a864886f70d010904', 'hex');
  const mdAt = out.indexOf(mdOid) + mdOid.length;
  createHash('sha256')
    .update(tst)
    .digest()
    .copy(out, mdAt + 4);
  for (const last of ['01', '0b']) {
    const i = out.lastIndexOf(Buffer.from(`06092a864886f70d0101${last}`, 'hex'));
    if (i > mdAt) {
      out[i + 10] = 0x0a;
      return out;
    }
  }
  throw new Error('the fixture has no signer algorithm to rewrite');
}
