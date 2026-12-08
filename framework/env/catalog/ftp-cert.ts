/**
 * A self-signed TLS certificate for the `ftp` kind's explicit FTPS, made with node:crypto alone (no openssl binary, no
 * package): an ECDSA P-256 key and an X.509 v3 certificate written in DER. The test side pins this very certificate
 * (`{name.certificate}` as the `ca` of the dependency), so nothing about certificate checking is ever switched off.
 *
 * The certificate is for a disposable environment: valid for 30 days, for the dependency's names and 127.0.0.1, usable
 * only to authenticate a TLS server. The private key sits next to it in the run's environment directory, which the
 * run owns and removes.
 */
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isIPv4 } from 'node:net';

const len = (n: number): Buffer =>
  n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
const octets = (bytes: Buffer) => tlv(0x04, bytes);
const bits = (bytes: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), bytes);
const bool = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, 'utf8'));
const integer = (bytes: Buffer): Buffer => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  return tlv(0x02, trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
};

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes: number[] = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let rest = part >> 7; rest > 0; rest >>= 7) chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** UTCTime, which X.509 uses for dates up to 2049. */
function utcTime(date: Date): Buffer {
  const iso = date.toISOString(); // 2026-12-08T10:00:00.000Z
  return tlv(
    0x17,
    Buffer.from(`${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 19).replace(/:/g, '')}Z`),
  );
}

const ECDSA_SHA256 = '1.2.840.10045.4.3.2';

const extension = (id: string, value: Buffer, critical: boolean): Buffer =>
  seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

const pem = (label: string, der: Buffer): string =>
  `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;

export interface SelfSigned {
  /** The certificate, PEM. */
  certificate: string;
  /** Its private key, PKCS#8 PEM. */
  privateKey: string;
}

/** A certificate for `names` (host names and IPv4 addresses). */
export function selfSignedCertificate(commonName: string, names: string[], now = new Date()): SelfSigned {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const subject = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const alternativeNames = names.flatMap((name) =>
    isIPv4(name)
      ? [tlv(0x87, Buffer.from(name.split('.').map(Number)))]
      : /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(name)
        ? [tlv(0x82, Buffer.from(name, 'ascii'))]
        : [],
  );
  const notBefore = new Date(Math.floor(now.getTime() / 1000) * 1000 - 24 * 3600 * 1000);
  const notAfter = new Date(notBefore.getTime() + 31 * 24 * 3600 * 1000);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const signatureAlgorithm = seq(oid(ECDSA_SHA256));
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    signatureAlgorithm,
    subject,
    seq(utcTime(notBefore), utcTime(notAfter)),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(
      0xa3,
      seq(
        extension('2.5.29.19', seq(), true), // basicConstraints: not a CA
        extension('2.5.29.15', bits(Buffer.from([0x80]), 7), true), // keyUsage: digitalSignature
        extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1')), false), // extKeyUsage: serverAuth
        extension('2.5.29.17', seq(...alternativeNames), false), // subjectAltName
      ),
    ),
  );
  const signature = sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  return {
    certificate: pem('CERTIFICATE', seq(tbs, signatureAlgorithm, bits(signature))),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
