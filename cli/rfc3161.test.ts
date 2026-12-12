import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildTimestampRequest, newNonce, tsaUsageProblem, verifyTimestamp } from './rfc3161.ts';

/** Real RFC 3161 DER recorded offline with OpenSSL (cli/fixtures/rfc3161/README.md). */
const dir = join(import.meta.dirname, 'fixtures', 'rfc3161');
// DER fixtures are kept base64 (`<name>.b64`): the release runtime carries its files as UTF-8 text (cli/runtime.ts).
const file = (name: string) =>
  name.endsWith('.tsr') || name.endsWith('.tsq')
    ? Buffer.from(readFileSync(join(dir, `${name}.b64`), 'utf8'), 'base64')
    : readFileSync(join(dir, name));
const data = file('anchor.json');
const nonce = Buffer.from(file('nonce.hex').toString('utf8'), 'hex');
const good = file('good.tsr');
const ca = file('ca.crt').toString('utf8');
const byId = (r: ReturnType<typeof verifyTimestamp>) => Object.fromEntries(r.checks.map((c) => [c.id, c]));

describe('RFC 3161 request (section 2.4.1)', () => {
  it('is byte for byte what openssl ts -query sends for the same data and nonce', () => {
    const digest = createHash('sha256').update(data).digest();
    assert.equal(buildTimestampRequest(digest, nonce).toString('hex'), file('q.tsq').toString('hex'));
  });

  it('refuses an imprint that is not a SHA-256 digest, and makes positive nonces', () => {
    assert.throws(() => buildTimestampRequest(Buffer.alloc(20), nonce), /SHA-256/);
    for (let i = 0; i < 50; i++) assert.ok(newNonce()[0] < 0x80);
  });
});

describe('RFC 3161 response (section 2.4.2)', () => {
  it('a granted response verifies: status, imprint, nonce, signature, usage and the chain to the operator CA', () => {
    const r = verifyTimestamp(good, { data, nonce, caPem: ca });
    assert.equal(r.ok, true);
    assert.equal(r.trusted, true);
    assert.deepEqual(
      r.checks.map((c) => `${c.id}:${c.status}`),
      [
        'response:verified',
        'status:verified',
        'imprint:verified',
        'nonce:verified',
        'signature:verified',
        'usage:verified',
        'chain:verified',
      ],
    );
    assert.equal(r.genTime, '2026-12-10T17:37:14.000Z');
    assert.equal(r.serial, '02');
    assert.equal(r.policy, '1.2.3.4.1');
    assert.match(r.tsa ?? '', /Test Timestamp Authority/);
  });

  it('without a CA file the chain is "not verifiable", never verified: ok, but not trusted', () => {
    const r = verifyTimestamp(good, { data, nonce });
    assert.equal(r.ok, true);
    assert.equal(r.trusted, false);
    assert.equal(byId(r).chain.status, 'not verifiable');
    assert.match(byId(r).chain.detail, /--tsa-ca/);
  });

  it('a CA that did not issue the TSA certificate fails the chain', () => {
    const r = verifyTimestamp(good, { data, nonce, caPem: file('other-ca.crt').toString('utf8') });
    assert.equal(r.ok, false);
    assert.equal(r.trusted, false);
    assert.equal(byId(r).chain.status, 'failed');
    assert.equal(byId(verifyTimestamp(good, { data, nonce, caPem: 'not a certificate' })).chain.status, 'failed');
  });

  it('a wrong imprint: the stamp was issued for other data', () => {
    const r = verifyTimestamp(good, { data: Buffer.from(`${data.toString('utf8')} `), nonce, caPem: ca });
    assert.equal(r.ok, false);
    assert.equal(byId(r).imprint.status, 'failed');
    assert.match(byId(r).imprint.detail, /issued for other data/);
  });

  it('a wrong nonce: a response that answers another request', () => {
    const r = verifyTimestamp(good, { data, nonce: Buffer.from('0102030405060708', 'hex'), caPem: ca });
    assert.equal(r.ok, false);
    assert.equal(byId(r).nonce.status, 'failed');
    assert.match(byId(r).nonce.detail, /0x57e849113b411d27.*0x102030405060708/);
  });

  it('no nonce kept: reported as not verifiable, not as verified', () => {
    const r = verifyTimestamp(good, { data, caPem: ca });
    assert.equal(byId(r).nonce.status, 'not verifiable');
    assert.equal(r.ok, true);
  });

  it('a failure status: the authority refused, with its reason', () => {
    const r = verifyTimestamp(file('rejected.tsr'), { data, nonce });
    assert.equal(r.ok, false);
    assert.equal(byId(r).status.status, 'failed');
    assert.match(byId(r).status.detail, /rejection.*Requested policy is not supported.*unacceptedPolicy/);
    assert.equal(r.genTime, undefined);
  });

  it('a token altered after signing fails (the TSTInfo no longer hashes to the signed digest)', () => {
    const altered = Buffer.from(good);
    // The serial number of the TSTInfo: find the policy OID (1.2.3.4.1) and flip a byte after it.
    const at = altered.indexOf(Buffer.from([0x06, 0x04, 0x2a, 0x03, 0x04, 0x01]));
    assert.ok(at > 0);
    altered[at + 5] ^= 0x01; // 1.2.3.4.1 -> 1.2.3.4.0;
    const r = verifyTimestamp(altered, { data, nonce, caPem: ca });
    assert.equal(r.ok, false);
    assert.equal(byId(r).signature.status, 'failed');
    assert.match(byId(r).signature.detail, /altered/);
  });

  it('bytes that are not a TimeStampResp fail with a reason, whatever they are', () => {
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from('not der'),
      Buffer.from([0x30, 0x80, 0x00, 0x00]),
      Buffer.from([0x30, 0x05, 0x30]),
      good.subarray(0, good.length - 10),
      Buffer.concat([good, Buffer.from([0])]),
    ]) {
      const r = verifyTimestamp(bytes, { data, nonce, caPem: ca });
      assert.equal(r.ok, false);
      assert.ok(r.checks.some((c) => c.status === 'failed'));
    }
  });
});

describe('the TSA certificate may sign time stamps only (section 2.3)', () => {
  /** A self-signed certificate with the given extendedKeyUsage line, made by the openssl on this machine. */
  function certWith(eku: string): X509Certificate | undefined {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-eku-'));
    try {
      writeFileSync(join(dir, 'ext.cnf'), `[x]\nbasicConstraints=CA:FALSE\nextendedKeyUsage=${eku}\n`);
      const made = spawnSync(
        'openssl',
        ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'k.pem'].concat([
          '-out',
          'c.pem',
          '-days',
          '1',
          '-subj',
          '/CN=eku test',
          '-extensions',
          'x',
          '-config',
          'ext.cnf',
        ]),
        { cwd: dir, encoding: 'utf8', input: '' },
      );
      if (made.status !== 0) return undefined;
      return new X509Certificate(readFileSync(join(dir, 'c.pem')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('the fixture TSA certificate passes; a CA certificate without the usage does not', () => {
    assert.equal(tsaUsageProblem(new X509Certificate(file('tsa.crt'))), undefined);
    assert.match(tsaUsageProblem(new X509Certificate(file('ca.crt')))!, /does not carry/);
  });

  for (const [eku, why] of [
    ['timeStamping', /not marked critical/],
    ['critical,timeStamping,serverAuth', /may also be used for 1\.3\.6\.1\.5\.5\.7\.3\.1; RFC 3161 allows/],
    ['critical,timeStamping', undefined],
  ] as const)
    it(`extendedKeyUsage=${eku}: ${why ? 'refused' : 'accepted'}`, (t) => {
      const cert = certWith(eku);
      if (!cert) return t.skip('openssl cannot make a certificate here');
      if (why) assert.match(tsaUsageProblem(cert)!, why);
      else assert.equal(tsaUsageProblem(cert), undefined);
    });
});
