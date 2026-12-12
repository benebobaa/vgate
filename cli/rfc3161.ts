/**
 * RFC 3161 time-stamp requests and responses, read and checked here with a small DER reader (docs/trust.md). A time
 * stamp from an authority outside the server's operators proves that an audit-log anchor existed by a given time.
 *
 * What is checked, and where it comes from:
 * - the response's PKIStatus is granted (0) or grantedWithMods (1)       RFC 3161 section 2.4.2
 * - TSTInfo.messageImprint is the SHA-256 of the anchor file             RFC 3161 section 2.4.2, 2.4.1
 * - TSTInfo.nonce is the nonce this client sent                          RFC 3161 section 2.4.2 (a replayed response)
 * - the CMS SignedData signature of the token verifies with the TSA's    RFC 5652 section 5.4 (signed attributes are
 *   certificate, and its messageDigest attribute is the hash of TSTInfo   re-encoded as a SET OF before hashing)
 * - the TSA certificate carries the critical id-kp-timeStamping usage    RFC 3161 section 2.3
 * - the certificate chain reaches a CA the operator trusts (--tsa-ca), with every certificate valid at genTime, using
 *   Node's X509Certificate. Without a CA file the chain is reported "not verifiable", never as verified.
 *
 * Not checked: revocation (no CRL or OCSP call is made), and the TSA's accuracy. The reader accepts DER only (definite
 * lengths); a response in BER with indefinite lengths is reported as unreadable, never guessed at.
 */
import { createHash, randomBytes, verify, X509Certificate } from 'node:crypto';

export type CheckStatus = 'verified' | 'failed' | 'not verifiable';

export interface TimestampCheck {
  id: 'response' | 'status' | 'imprint' | 'nonce' | 'signature' | 'usage' | 'chain';
  status: CheckStatus;
  detail: string;
}

export interface TimestampResult {
  /** No check failed. A time stamp whose chain could not be checked is ok but not `trusted`. */
  ok: boolean;
  /** The certificate chain reaches a CA the operator gave. */
  trusted: boolean;
  checks: TimestampCheck[];
  /** When the authority says it stamped the data (its clock). */
  genTime?: string;
  /** The TSA certificate's subject. */
  tsa?: string;
  serial?: string;
  policy?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// DER

interface Tlv {
  tag: number;
  /** Offset of the tag byte. */
  start: number;
  /** Offset of the first content byte. */
  body: number;
  /** Offset after the last content byte. */
  end: number;
}

class DerError extends Error {}

function readTlv(buf: Buffer, offset: number, limit = buf.length): Tlv {
  if (offset + 2 > limit) throw new DerError('truncated: no room for a tag and a length');
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) throw new DerError('a multi-byte tag is not used by RFC 3161');
  let length = buf[offset + 1];
  let body = offset + 2;
  if (length === 0x80) throw new DerError('BER indefinite length is not supported (DER only)');
  if (length > 0x80) {
    const n = length & 0x7f;
    if (n > 4 || body + n > limit) throw new DerError('a length that does not fit');
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[body + i];
    body += n;
  }
  const end = body + length;
  if (end > limit) throw new DerError('a value runs past the end of its container');
  return { tag, start: offset, body, end };
}

/** The children of a constructed value. */
function children(buf: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let at = parent.body; at < parent.end;) {
    const child = readTlv(buf, at, parent.end);
    out.push(child);
    at = child.end;
  }
  return out;
}

const content = (buf: Buffer, t: Tlv) => buf.subarray(t.body, t.end);
const raw = (buf: Buffer, t: Tlv) => buf.subarray(t.start, t.end);

function expect(t: Tlv | undefined, tag: number, what: string): Tlv {
  if (!t) throw new DerError(`${what} is missing`);
  if (t.tag !== tag) throw new DerError(`${what} has tag 0x${t.tag.toString(16)}, expected 0x${tag.toString(16)}`);
  return t;
}

function oid(buf: Buffer, t: Tlv): string {
  const bytes = content(buf, expect(t, 0x06, 'an object identifier'));
  if (bytes.length === 0) throw new DerError('an empty object identifier');
  const parts: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i++) {
    value = value * 128 + (bytes[i] & 0x7f);
    if ((bytes[i] & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

/** An INTEGER as lower-case hex without leading zero bytes. */
function integerHex(buf: Buffer, t: Tlv): string {
  const bytes = content(buf, expect(t, 0x02, 'an integer'));
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  return bytes.subarray(i).toString('hex');
}

function generalizedTime(buf: Buffer, t: Tlv): string {
  const text = content(buf, expect(t, 0x18, 'genTime')).toString('ascii');
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\.\d+)?Z$/.exec(text);
  if (!m) throw new DerError(`genTime ${JSON.stringify(text)} is not a GeneralizedTime in UTC`);
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ''}Z`;
  if (Number.isNaN(Date.parse(iso))) throw new DerError(`genTime ${JSON.stringify(text)} is not a date`);
  return new Date(iso).toISOString();
}

// Encoding, for the request only.
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length =
    n < 0x80
      ? Buffer.from([n])
      : n < 0x100
        ? Buffer.from([0x81, n])
        : n < 0x10000
          ? Buffer.from([0x82, n >> 8, n & 0xff])
          : (() => {
              throw new Error('too long');
            })();
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const derInteger = (bytes: Buffer) => {
  let b = bytes;
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  return der(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const derOid = (dotted: string) => {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let v = part >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return der(0x06, Buffer.from(out));
};

// ---------------------------------------------------------------------------------------------------------------
// Object identifiers

const OID = {
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  timeStamping: '1.3.6.1.5.5.7.3.8',
  extKeyUsage: '2.5.29.37',
  rsaEncryption: '1.2.840.113549.1.1.1',
  sha256WithRsa: '1.2.840.113549.1.1.11',
  sha384WithRsa: '1.2.840.113549.1.1.12',
  sha512WithRsa: '1.2.840.113549.1.1.13',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  ecdsaSha384: '1.2.840.10045.4.3.3',
  ecdsaSha512: '1.2.840.10045.4.3.4',
} as const;

const HASH_OF_OID: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  [OID.sha256]: 'sha256',
  [OID.sha384]: 'sha384',
  [OID.sha512]: 'sha512',
};
/** Signature algorithms that name their own hash. */
const SIGNATURE_HASH: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  [OID.sha256WithRsa]: 'sha256',
  [OID.sha384WithRsa]: 'sha384',
  [OID.sha512WithRsa]: 'sha512',
  [OID.ecdsaSha256]: 'sha256',
  [OID.ecdsaSha384]: 'sha384',
  [OID.ecdsaSha512]: 'sha512',
};

// ---------------------------------------------------------------------------------------------------------------
// Request (RFC 3161 section 2.4.1)

export const NONCE_BYTES = 8;

/** A TimeStampReq for a SHA-256 digest: version 1, the imprint, a nonce, certReq TRUE (the certificates come back). */
export function buildTimestampRequest(sha256: Buffer, nonce: Buffer): Buffer {
  if (sha256.length !== 32) throw new Error('the imprint must be a SHA-256 digest (32 bytes)');
  return der(
    0x30,
    derInteger(Buffer.from([1])),
    der(0x30, der(0x30, derOid(OID.sha256), Buffer.from([0x05, 0x00])), der(0x04, sha256)),
    derInteger(nonce),
    Buffer.from([0x01, 0x01, 0xff]),
  );
}

export const newNonce = (): Buffer => {
  const bytes = randomBytes(NONCE_BYTES);
  bytes[0] &= 0x7f; // positive
  return bytes;
};

/** The imprint and nonce of a TimeStampReq (kept beside the response, so a later check can tell which request it answered). */
export function parseTimestampRequest(buf: Buffer): { imprint: Buffer; nonce?: Buffer } {
  const top = expect(readTlv(buf, 0), 0x30, 'the TimeStampReq');
  if (top.end !== buf.length) throw new DerError('bytes follow the TimeStampReq');
  const f = children(buf, top);
  const imprint = children(buf, expect(f[1], 0x30, 'messageImprint'));
  const out: { imprint: Buffer; nonce?: Buffer } = {
    imprint: Buffer.from(content(buf, expect(imprint[1], 0x04, 'hashedMessage'))),
  };
  for (const part of f.slice(2))
    if (part.tag === 0x02) {
      let bytes = content(buf, part);
      while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
      out.nonce = Buffer.from(bytes);
    }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Response (RFC 3161 sections 2.4.2 and Appendix A)

const PKI_STATUS = [
  'granted',
  'grantedWithMods',
  'rejection',
  'waiting',
  'revocationWarning',
  'revocationNotification',
];
const FAIL_INFO = [
  'badAlg (unrecognized or unsupported algorithm)',
  '',
  'badRequest (transaction not permitted or supported)',
  'badDataFormat (the data submitted has the wrong format)',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  'timeNotAvailable (the TSA cannot read a trusted time source)',
  'unacceptedPolicy (the requested policy is not supported)',
  'unacceptedExtension',
  'addInfoNotAvailable',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  'systemFailure',
];

interface Parsed {
  status: number;
  statusString?: string;
  failInfo?: string;
  token?: { signedData: Tlv; buf: Buffer };
}

function parseResponse(buf: Buffer): Parsed {
  const top = expect(readTlv(buf, 0), 0x30, 'the TimeStampResp');
  if (top.end !== buf.length) throw new DerError('bytes follow the TimeStampResp');
  const [statusInfo, token] = children(buf, top);
  const si = children(buf, expect(statusInfo, 0x30, 'PKIStatusInfo'));
  const status = Number.parseInt(integerHex(buf, si[0]) || '0', 16);
  const out: Parsed = { status };
  for (const part of si.slice(1)) {
    if (part.tag === 0x30) {
      // PKIFreeText: SEQUENCE OF UTF8String
      out.statusString = children(buf, part)
        .map((s) => content(buf, s).toString('utf8'))
        .join('; ');
    } else if (part.tag === 0x03) {
      const bits = content(buf, part);
      const names: string[] = [];
      for (let i = 0; i < (bits.length - 1) * 8 - bits[0]; i++)
        if (bits[1 + (i >> 3)] & (0x80 >> (i & 7))) names.push(FAIL_INFO[i] || `bit ${i}`);
      out.failInfo = names.join(', ');
    }
  }
  if (token) {
    const info = children(buf, expect(token, 0x30, 'the timeStampToken (ContentInfo)'));
    if (oid(buf, info[0]) !== OID.signedData) throw new DerError('the token is not CMS SignedData');
    const wrapped = expect(info[1], 0xa0, 'the token content');
    out.token = { signedData: expect(children(buf, wrapped)[0], 0x30, 'SignedData'), buf };
  }
  return out;
}

interface TstInfo {
  policy: string;
  hashAlgorithm: string;
  hashedMessage: Buffer;
  serial: string;
  genTime: string;
  nonce?: string;
}

function parseTstInfo(buf: Buffer): TstInfo {
  const top = expect(readTlv(buf, 0), 0x30, 'TSTInfo');
  const f = children(buf, top);
  if (integerHex(buf, f[0]) !== '01') throw new DerError('TSTInfo version is not 1');
  const imprint = children(buf, expect(f[2], 0x30, 'messageImprint'));
  const alg = children(buf, expect(imprint[0], 0x30, 'hashAlgorithm'));
  const out: TstInfo = {
    policy: oid(buf, f[1]),
    hashAlgorithm: oid(buf, alg[0]),
    hashedMessage: Buffer.from(content(buf, expect(imprint[1], 0x04, 'hashedMessage'))),
    serial: integerHex(buf, f[3]),
    genTime: generalizedTime(buf, f[4]),
  };
  for (const part of f.slice(5)) if (part.tag === 0x02) out.nonce = integerHex(buf, part);
  return out;
}

interface SignerInfo {
  serialHex?: string;
  digestOid: string;
  signedAttrs?: Tlv;
  signatureOid: string;
  signature: Buffer;
}

function parseSignerInfo(buf: Buffer, t: Tlv): SignerInfo {
  const f = children(buf, expect(t, 0x30, 'SignerInfo'));
  let i = 1; // version
  const sid = f[i++];
  const out: Partial<SignerInfo> = {};
  if (sid.tag === 0x30) out.serialHex = integerHex(buf, children(buf, sid)[1]);
  out.digestOid = oid(buf, children(buf, expect(f[i++], 0x30, 'digestAlgorithm'))[0]);
  if (f[i]?.tag === 0xa0) out.signedAttrs = f[i++];
  out.signatureOid = oid(buf, children(buf, expect(f[i++], 0x30, 'signatureAlgorithm'))[0]);
  out.signature = Buffer.from(content(buf, expect(f[i], 0x04, 'signature')));
  return out as SignerInfo;
}

const strip = (hex: string) => hex.replace(/^0+(?=.)/, '').toLowerCase();

// ---------------------------------------------------------------------------------------------------------------
// Verification

export interface VerifyTimestampOptions {
  /** The bytes that were stamped (the anchor file): their SHA-256 is the imprint. */
  data: Buffer;
  /** The nonce sent in the request (big-endian bytes). Without it the nonce is reported "not verifiable". */
  nonce?: Buffer;
  /** PEM text of the CA certificates the operator trusts (`--tsa-ca`). */
  caPem?: string;
}

const pemCerts = (pem: string): X509Certificate[] =>
  (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []).map((c) => new X509Certificate(c));

/** Whether `cert` was issued by `issuer` (name and signature) and is valid at `at`. */
function issuedBy(cert: X509Certificate, issuer: X509Certificate, at: Date): boolean {
  return cert.checkIssued(issuer) && cert.verify(issuer.publicKey) && validAt(cert, at) && validAt(issuer, at);
}
const validAt = (cert: X509Certificate, at: Date) => cert.validFromDate <= at && at <= cert.validToDate;

/** Whether the certificate's extended key usage extension (2.5.29.37) is marked critical. */
function ekuCritical(cert: X509Certificate): boolean {
  try {
    const buf = Buffer.from(cert.raw);
    const tbs = expect(children(buf, readTlv(buf, 0))[0], 0x30, 'tbsCertificate');
    const wrapped = children(buf, tbs).find((t) => t.tag === 0xa3);
    if (!wrapped) return false;
    for (const ext of children(buf, expect(children(buf, wrapped)[0], 0x30, 'extensions'))) {
      const f = children(buf, ext);
      if (oid(buf, f[0]) !== OID.extKeyUsage) continue;
      return f.length === 3 && f[1].tag === 0x01 && content(buf, f[1])[0] !== 0;
    }
  } catch {
    /* an unreadable certificate is not critical */
  }
  return false;
}

/** Why `cert` may not sign time stamps (RFC 3161 section 2.3: a critical extension, id-kp-timeStamping only). */
export function tsaUsageProblem(cert: X509Certificate): string | undefined {
  const usage = cert.keyUsage ?? [];
  if (!usage.includes(OID.timeStamping))
    return 'the TSA certificate does not carry the id-kp-timeStamping extended key usage';
  if (usage.length !== 1)
    return `the TSA certificate may also be used for ${usage.filter((u) => u !== OID.timeStamping).join(', ')}; RFC 3161 allows id-kp-timeStamping only`;
  if (!ekuCritical(cert))
    return "the TSA certificate's extended key usage is not marked critical, as RFC 3161 requires";
  return undefined;
}

export function verifyTimestamp(response: Buffer, options: VerifyTimestampOptions): TimestampResult {
  const checks: TimestampCheck[] = [];
  const result: TimestampResult = { ok: false, trusted: false, checks };
  const add = (id: TimestampCheck['id'], status: CheckStatus, detail: string) => checks.push({ id, status, detail });
  // Valid only when nothing failed AND the signature itself verified: a check that could not be made never counts.
  const done = () => {
    result.ok =
      !checks.some((c) => c.status === 'failed') && checks.some((c) => c.id === 'signature' && c.status === 'verified');
    return result;
  };

  let parsed: Parsed;
  try {
    parsed = parseResponse(response);
  } catch (error) {
    add('response', 'failed', `not a readable RFC 3161 TimeStampResp: ${(error as Error).message}`);
    return done();
  }
  add('response', 'verified', 'a TimeStampResp');
  const named = PKI_STATUS[parsed.status] ?? `status ${parsed.status}`;
  if (parsed.status > 1 || !parsed.token) {
    const why = [parsed.statusString, parsed.failInfo].filter(Boolean).join(': ');
    add(
      'status',
      'failed',
      parsed.status <= 1
        ? 'the response is granted but carries no token'
        : `the time-stamp authority answered ${named}${why ? ` (${why})` : ''}`,
    );
    return done();
  }
  add('status', 'verified', named);

  try {
    const { signedData, buf } = parsed.token;
    const sd = children(buf, signedData);
    const encap = children(buf, expect(sd[2], 0x30, 'encapContentInfo'));
    if (oid(buf, encap[0]) !== OID.tstInfo) throw new DerError('the signed content is not a TSTInfo');
    const eContent = Buffer.from(
      content(buf, expect(children(buf, expect(encap[1], 0xa0, 'eContent'))[0], 0x04, 'eContent octets')),
    );
    const tst = parseTstInfo(eContent);
    result.genTime = tst.genTime;
    result.serial = tst.serial;
    result.policy = tst.policy;

    // Imprint (RFC 3161 section 2.4.2): the hash of what was sent.
    const imprintAlg = HASH_OF_OID[tst.hashAlgorithm];
    if (imprintAlg !== 'sha256')
      add('imprint', 'failed', `the message imprint uses ${tst.hashAlgorithm}, not the SHA-256 that was sent`);
    else {
      const expected = createHash('sha256').update(options.data).digest();
      if (expected.equals(tst.hashedMessage)) add('imprint', 'verified', `SHA-256 ${expected.toString('hex')}`);
      else
        add(
          'imprint',
          'failed',
          `the time stamp covers ${tst.hashedMessage.toString('hex')}, not this anchor (${expected.toString('hex')}): it was issued for other data`,
        );
    }

    // Nonce (section 2.4.2): the same value the request carried, so the response cannot be an older one replayed.
    if (options.nonce === undefined)
      add(
        'nonce',
        'not verifiable',
        'no nonce was kept for this response; it cannot be shown to answer a fresh request',
      );
    else if (tst.nonce === undefined) add('nonce', 'failed', 'the request carried a nonce but the response has none');
    else if (strip(tst.nonce) === strip(options.nonce.toString('hex')))
      add('nonce', 'verified', `0x${strip(tst.nonce)}`);
    else
      add(
        'nonce',
        'failed',
        `the response has nonce 0x${strip(tst.nonce)}, the request sent 0x${strip(options.nonce.toString('hex'))}`,
      );

    // Signature (RFC 5652 section 5.4), by a certificate carried in the token.
    const certs = children(buf, sd.find((t) => t.tag === 0xa0) ?? { tag: 0xa0, start: 0, body: 0, end: 0 }).map(
      (t) => new X509Certificate(raw(buf, t)),
    );
    const signers = children(buf, expect(sd[sd.length - 1], 0x31, 'signerInfos'));
    if (signers.length !== 1) throw new DerError(`the token has ${signers.length} signatures; RFC 3161 allows one`);
    const si = parseSignerInfo(buf, signers[0]);
    const digestName = HASH_OF_OID[si.digestOid];
    if (!digestName) throw new DerError(`the digest algorithm ${si.digestOid} is not SHA-2`);
    if (!si.signedAttrs) throw new DerError('the signer has no signed attributes');
    const attrs = children(buf, si.signedAttrs).map((a) => {
      const f = children(buf, a);
      return { oid: oid(buf, f[0]), value: children(buf, f[1])[0] };
    });
    const type = attrs.find((a) => a.oid === OID.contentType);
    if (!type || oid(buf, type.value) !== OID.tstInfo) throw new DerError('the content-type attribute is not TSTInfo');
    const md = attrs.find((a) => a.oid === OID.messageDigest);
    if (!md) throw new DerError('the message-digest attribute is missing');
    const wantDigest = createHash(digestName).update(eContent).digest();
    const gotDigest = content(buf, expect(md.value, 0x04, 'message digest'));
    if (!wantDigest.equals(gotDigest)) {
      add('signature', 'failed', 'the signed message digest is not the hash of the TSTInfo: the token was altered');
      return done();
    }
    const hash = SIGNATURE_HASH[si.signatureOid] ?? (si.signatureOid === OID.rsaEncryption ? digestName : undefined);
    if (!hash) {
      // The signature algorithm is not itself signed: "unknown" must fail, or anyone could rewrite the TSTInfo, name an
      // algorithm the verifier skips, and have the token pass.
      add(
        'signature',
        'failed',
        `the signature algorithm ${si.signatureOid} is not supported here, so the token cannot be shown to come from the TSA`,
      );
      return done();
    }
    // The signed attributes are signed as a SET OF, not as the [0] they travel in.
    const signedBytes = Buffer.from(raw(buf, si.signedAttrs));
    signedBytes[0] = 0x31;
    const candidates = certs.filter((c) => si.serialHex === undefined || strip(c.serialNumber) === strip(si.serialHex));
    const signer = candidates.find((c) => {
      try {
        return verify(hash, signedBytes, c.publicKey, si.signature);
      } catch {
        return false;
      }
    });
    if (!signer) {
      add(
        'signature',
        'failed',
        certs.length === 0
          ? 'the token carries no certificate to check its signature with (the request must ask for certificates)'
          : 'the signature does not verify with the TSA certificate in the token',
      );
      return done();
    }
    result.tsa = signer.subject.split('\n').join(', ');
    add('signature', 'verified', `signed by ${result.tsa}`);

    // The certificate may be used for time stamping only (RFC 3161 section 2.3).
    const usageProblem = tsaUsageProblem(signer);
    if (usageProblem) add('usage', 'failed', usageProblem);
    else add('usage', 'verified', 'extended key usage id-kp-timeStamping only, critical');

    // Chain to a CA the operator trusts, every certificate valid when the TSA stamped.
    const at = new Date(tst.genTime);
    if (!validAt(signer, at)) {
      add('chain', 'failed', `the TSA certificate was not valid at ${tst.genTime}`);
      return done();
    }
    if (options.caPem === undefined) {
      add(
        'chain',
        'not verifiable',
        'no --tsa-ca: the TSA certificate was not checked against a CA you trust, so this proves only that some key signed it',
      );
      return done();
    }
    const trusted = pemCerts(options.caPem);
    if (trusted.length === 0) {
      add('chain', 'failed', '--tsa-ca holds no certificate');
      return done();
    }
    const pool = [...certs, ...trusted];
    let current = signer;
    for (let depth = 0; depth < 6; depth++) {
      const anchor = trusted.find((ca) => issuedBy(current, ca, at) || ca.fingerprint256 === current.fingerprint256);
      if (anchor) {
        result.trusted = true;
        add('chain', 'verified', `reaches the trusted CA ${anchor.subject.split('\n').join(', ')}`);
        return done();
      }
      const next = pool.find((c) => c !== current && issuedBy(current, c, at) && c.ca);
      if (!next) break;
      current = next;
    }
    add('chain', 'failed', 'the TSA certificate does not chain to any CA in --tsa-ca (or a certificate expired)');
    return done();
  } catch (error) {
    add('signature', 'failed', `the token could not be checked: ${(error as Error).message}`);
    return done();
  }
}
