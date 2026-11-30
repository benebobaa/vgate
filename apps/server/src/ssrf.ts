/**
 * Outgoing-request guard for notification targets: only http(s) URLs whose host resolves exclusively to public
 * addresses, unless the instance sets VGATE_ALLOW_PRIVATE_WEBHOOKS=1. Checked when a rule is created and again on every
 * delivery, inside the connection's own DNS lookup, so a name that later rebinds to a private address is refused.
 */
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';

// Two lists: a BlockList holding an IPv4-mapped IPv6 subnet (::ffff:0:0/96) would match every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  blocked4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible (::a.b.c.d, deprecated; e.g. ::7f00:1 is 127.0.0.1)
  ['::ffff:0:0', 96], // IPv4-mapped: never needed for a webhook, and hides an IPv4 address
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID, ...)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: embeds an IPv4 address
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const)
  blocked6.addSubnet(net, prefix, 'ipv6');

/** Whether an IP address is loopback, link-local, private, unique-local, multicast or otherwise not public. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return family === 4 ? blocked4.check(address, 'ipv4') : blocked6.check(address, 'ipv6');
}

export class UnsafeTargetError extends Error {}

/** Parses and checks a target URL's form (scheme, no credentials). Does not resolve it. */
export function checkUrlForm(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeTargetError('The target is not a valid URL.');
  }
  const schemes = allowPrivate ? ['https:', 'http:'] : ['https:'];
  if (!schemes.includes(url.protocol))
    throw new UnsafeTargetError(
      allowPrivate ? 'The target must be an http(s) URL.' : 'The target must be an https URL.',
    );
  if (url.username || url.password) throw new UnsafeTargetError('The target URL must not contain credentials.');
  if (!url.hostname) throw new UnsafeTargetError('The target URL has no host.');
  return url;
}

function bareHost(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

/** Resolves a target's host and refuses it if any address is not public (unless private targets are allowed). */
export async function assertSafeTarget(raw: string, allowPrivate: boolean): Promise<URL> {
  const url = checkUrlForm(raw, allowPrivate);
  if (allowPrivate) return url;
  const host = bareHost(url);
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (
        await new Promise<LookupAddress[]>((resolve, reject) =>
          dnsLookup(host, { all: true }, (err, result) => (err ? reject(err) : resolve(result))),
        )
      ).map((a) => a.address);
    } catch {
      throw new UnsafeTargetError(`The host ${host} does not resolve.`);
    }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress))
    throw new UnsafeTargetError(`The host ${host} resolves to a private, loopback or link-local address.`);
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for http(s).request that refuses private addresses at connection time (DNS-rebinding safe).
 * IP-literal hosts never reach a lookup function, so callers check those with assertSafeTarget first.
 */
export function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: { all?: boolean; family?: number }, callback: LookupCallback): void => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (err, addresses) => {
      if (err) return callback(err, '');
      const bad = !allowPrivate && (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address)));
      if (bad) {
        const error: NodeJS.ErrnoException = new UnsafeTargetError(
          `The host ${hostname} resolves to a private, loopback or link-local address.`,
        );
        error.code = 'EVGATEPRIVATE';
        return callback(error, '');
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}
