/**
 * The test side of the legacy and third-party kinds (docs/legacy.md), as written under environments.<env>.dependencies
 * in service.yaml. Pure parsing; deps/config.ts calls it for the kinds it lists. Contract paths resolve against the
 * service directory, like an http-stub's `contract`. `sandbox:`/`redact:` belong to drift and record (cli/drift.ts),
 * which read them from service.yaml themselves, so a missing sandbox secret never stops the gate.
 *
 *   kyc:       { kind: soap-stub, adminUrl: '{kyc.adminUrl}', contract: deps/kyc/screening.wsdl, service: Screening, proxy: kyc }
 *   ledger:    { kind: grpc-stub, adminUrl: '{ledger.adminUrl}', contract: deps/ledger/ledger.proto, proxy: ledger }
 *   corebank:  { kind: iso8583-stub, adminUrl: '{corebank.adminUrl}', spec: deps/corebank.iso8583.yaml, proxy: corebank }
 *   clearing:  { kind: ibmmq, restUrl: '{clearing.restUrl}', queueManager: QM1, user: '{clearing.appUser}',
 *                password: '{clearing.appPassword}', queues: { CLEARING.OUT: { schema: deps/clearing/pacs008.xsd } } }
 *   drop:      { kind: sftp, url: '{drop.url}', folders: { outbound: { format: deps/files/settlement.format.yaml } } }
 *   legacy:    { kind: ftp, url: '{legacy.url}', ca: '{legacy.certificate}', passivePorts: '{legacy.passivePorts}',
 *                folders: { outbound: { format: deps/files/settlement.format.yaml } } }
 */
import { isAbsolute, relative, resolve } from 'node:path';

/** A SOAP provider replaced by WireMock; every stub and call is held to its WSDL and the XSDs it imports. */
export interface SoapStubDependency {
  kind: 'soap-stub';
  /** WireMock's base URL; its admin API lives under /__admin. */
  adminUrl: string;
  /** Absolute path of the provider's vendored WSDL 1.1. */
  contract: string;
  /** The wsdl:service to use; required when the WSDL declares more than one. */
  service?: string;
  /** The wsdl:port to use; required when the chosen service declares more than one SOAP port. */
  port?: string;
  /** The toxiproxy proxy between the service and the stub. */
  proxy?: string;
  /** Absolute directory holding recorded sandbox answers (`<serviceDir>/deps/recordings/<dependency>`). */
  recordings?: string;
}

/** An ISO 8583 host replaced by vgate's simulator; every answer and request is held to the host's specification. */
export interface Iso8583StubDependency {
  kind: 'iso8583-stub';
  /** The simulator's admin API base URL (`{name.adminUrl}`). */
  adminUrl: string;
  /** Absolute path of the host's vendored ISO 8583 specification (`*.iso8583.yaml`). */
  spec: string;
  proxy?: string;
  /** Absolute directory holding recorded sandbox answers (`<serviceDir>/deps/recordings/<dependency>`). */
  recordings?: string;
}

/**
 * A gRPC provider replaced by vgate's gRPC simulator (the `grpc-sim` container kind); every expectation, reply and
 * request is held to the provider's `.proto` and the files it imports.
 */
export interface GrpcStubDependency {
  kind: 'grpc-stub';
  /** The simulator's admin API base URL (`{name.adminUrl}`). */
  adminUrl: string;
  /** Absolute path of the provider's vendored `.proto` contract (under `<serviceDir>/deps/`). */
  contract: string;
  /** Absolute path of `<serviceDir>/deps`: the .proto's imports may not leave this directory. */
  depsDir: string;
  /** Restricts the contract to one proto service (`acme.ledger.v1.Ledger`) when the file declares several. */
  service?: string;
  /** The toxiproxy proxy between the service and the simulator. */
  proxy?: string;
}

/** An IBM MQ queue manager; messages on each listed queue are held to that queue's schema (XSD or JSON Schema). */
export interface IbmMqDependency {
  kind: 'ibmmq';
  /** The messaging REST API's base URL, up to and excluding `/ibmmq/rest/...`. */
  restUrl: string;
  queueManager: string;
  user: string;
  password: string;
  /**
   * Queue name -> absolute path of its message schema (`.xsd` for XML messages, `.json` for JSON Schema) and, optionally,
   * its direction seen from the service: `out` (the service puts, tests only check what it put), `in` (the service
   * reads, tests only put). Left out, a queue is both.
   */
  queues: Record<string, MqQueue>;
}

/** Which way messages or files flow, seen from the service: `out` it produces them, `in` it consumes them. */
export type Direction = 'out' | 'in';
export type MqDirection = Direction;

export interface MqQueue {
  schema: string;
  direction?: Direction;
}

export interface FileFolder {
  format: string;
  direction?: Direction;
}
export type SftpFolder = FileFolder;

/** An SFTP server; files in each listed folder are held to that folder's format (`*.format.yaml`). */
export interface SftpDependency {
  kind: 'sftp';
  /** `sftp://user:password@host:port`. */
  url: string;
  /**
   * Folder (relative to the user's home) -> absolute path of its file format and, optionally, its direction seen from
   * the service: `out` (the service writes, tests only check what it wrote), `in` (the service reads, tests only drop).
   * Left out, a folder is both.
   */
  folders: Record<string, SftpFolder>;
  /**
   * The server's host key as `SHA256:<base64>`, the way OpenSSH prints it (`ssh-keygen -lf`). When set, the connection
   * is refused unless the server presents that key. Required for any host that is not loopback; a sealed
   * environment's server is reached on 127.0.0.1 and needs none.
   */
  hostKey?: string;
}

/**
 * An FTP server (docs/legacy.md): the same folders, formats and directions as `sftp`. `ftps://` is explicit FTPS (the
 * connection starts in the clear and `AUTH TLS` upgrades it before the password is sent), never implicit.
 */
export interface FtpDependency {
  kind: 'ftp';
  /** `ftp://user:password@host:port` or `ftps://user:password@host:port`. */
  url: string;
  folders: Record<string, FileFolder>;
  /**
   * PEM certificate(s) the server's certificate must chain to, for `ftps://`: with it only that certificate is trusted
   * (a pinned self-signed one, such as the `ftp` catalog kind's `{name.certificate}`); without it the platform's
   * trusted roots. Certificates are always checked, never skipped. Refused with a plain `ftp://` url.
   */
  ca?: string;
  /**
   * Passive data ports as `announced=reachable` pairs (`2122=54001,2123=54002`): a server inside the environment
   * announces its own port numbers, which the edge publishes on other ports on the host (`{name.passivePorts}`).
   */
  passivePorts?: string;
}

export type LegacyDependency =
  SoapStubDependency | GrpcStubDependency | Iso8583StubDependency | IbmMqDependency | SftpDependency | FtpDependency;

export const LEGACY_DEPENDENCY_KINDS = ['soap-stub', 'grpc-stub', 'iso8583-stub', 'ibmmq', 'sftp', 'ftp'] as const;

/** Kinds that replace a real provider: only allowed on a disposable environment (like http-stub). */
export const STUB_KINDS: readonly string[] = ['soap-stub', 'grpc-stub', 'iso8583-stub'];

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

const PLACEHOLDER = /\{[a-z][\w-]*\.[\w-]+\}/i;

function text(raw: Raw, field: string, at: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || value === '') throw new Error(`${at}.${field} is required`);
  return value;
}

function optional(raw: Raw, field: string, at: string): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new Error(`${at}.${field} must be a non-empty string`);
  return value;
}

function url(raw: Raw, field: string, at: string, schemes: string[]): string {
  const value = text(raw, field, at);
  // `{name.export}` is filled in once this run's environment is up; until then it stays as written.
  if (PLACEHOLDER.test(value)) return value.replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new Error(`${at}.${field} must be a URL (got ${JSON.stringify(value)})`, { cause: error });
  }
  if (!schemes.includes(parsed.protocol.replace(/:$/, '')))
    throw new Error(`${at}.${field} must be a ${schemes.join(' or ')} URL (got ${parsed.protocol})`);
  return value.replace(/\/$/, '');
}

/** `name -> { <field>: path }`, every path resolved against the service directory; at least one entry. */
function pathMap(
  raw: Raw,
  field: string,
  inner: string,
  at: string,
  dir: string,
): Record<string, { [k: string]: string }> {
  const value = raw[field];
  if (!isRecord(value) || Object.keys(value).length === 0)
    throw new Error(`${at}.${field} must name at least one entry with its ${inner}`);
  const out: Record<string, { [k: string]: string }> = {};
  for (const [name, spec] of Object.entries(value)) {
    if (!isRecord(spec)) throw new Error(`${at}.${field}.${name} must be { ${inner}: <path> }`);
    // A queue or folder without a contract would let anything through: every message and file is held to one.
    out[name] = { [inner]: resolve(dir, text(spec, inner, `${at}.${field}.${name}`)) };
  }
  return out;
}

/** `SHA256:` and the 43 base64 characters of a SHA-256 digest (no padding), or undefined when left out. */
function hostKey(raw: Raw, at: string): string | undefined {
  const value = optional(raw, 'hostKey', at);
  if (value !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(value))
    throw new Error(`${at}.hostKey must be SHA256:<base64> as OpenSSH prints it (ssh-keygen -lf <key.pub>)`);
  return value;
}

/** `announced=reachable` pairs of passive data ports, comma separated; a map of numbers is accepted and written as such. */
export function parsePassivePorts(value: string): Map<number, number> {
  const out = new Map<number, number>();
  if (value.trim() === '') return out;
  for (const pair of value.split(',')) {
    const match = /^\s*(\d{1,5})\s*=\s*(\d{1,5})\s*$/.exec(pair);
    const announced = match ? Number(match[1]) : 0;
    const reachable = match ? Number(match[2]) : 0;
    if (!match || announced < 1 || announced > 65535 || reachable < 1 || reachable > 65535)
      throw new Error('passivePorts must be announced=reachable port pairs, comma separated (2122=54001,2123=54002)');
    if (out.has(announced)) throw new Error(`passivePorts lists port ${announced} twice`);
    out.set(announced, reachable);
  }
  return out;
}

function passivePorts(raw: Raw, at: string): string | undefined {
  const value = raw.passivePorts;
  if (value === undefined) return undefined;
  let written: string;
  if (typeof value === 'string') written = value;
  else if (isRecord(value))
    written = Object.entries(value)
      .map(([announced, reachable]) => `${announced}=${String(reachable)}`)
      .join(',');
  else throw new Error(`${at}.passivePorts must be a string of announced=reachable pairs or a map of port numbers`);
  if (!PLACEHOLDER.test(written)) {
    try {
      parsePassivePorts(written);
    } catch (error) {
      throw new Error(`${at}.${(error as Error).message}`, { cause: error });
    }
  }
  return written;
}

/** A PEM certificate bundle; a placeholder stays as written until the environment is up. */
function certificates(raw: Raw, at: string): string | undefined {
  const value = optional(raw, 'ca', at);
  if (
    value !== undefined &&
    !PLACEHOLDER.test(value) &&
    !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(value)
  )
    throw new Error(`${at}.ca must be a PEM certificate (-----BEGIN CERTIFICATE-----)`);
  return value;
}

/** `queues:` or `folders:`: each entry's contract path (`inner`) and optional direction; nothing else. */
function directedMap<K extends 'schema' | 'format'>(
  raw: Raw,
  field: 'queues' | 'folders',
  inner: K,
  at: string,
  dir: string,
): Record<string, { [P in K]: string } & { direction?: Direction }> {
  const paths = pathMap(raw, field, inner, at, dir);
  const out: Record<string, { [P in K]: string } & { direction?: Direction }> = {};
  const writes = field === 'queues' ? 'puts' : 'writes';
  for (const [name, entry] of Object.entries(paths)) {
    const spec = (raw[field] as Record<string, Raw>)[name];
    const extra = Object.keys(spec).filter((key) => key !== inner && key !== 'direction');
    if (extra.length > 0) throw new Error(`${at}.${field}.${name} has unknown field(s): ${extra.join(', ')}`);
    const direction = spec.direction;
    if (direction !== undefined && direction !== 'out' && direction !== 'in')
      throw new Error(`${at}.${field}.${name}.direction must be out (the service ${writes}) or in (the service reads)`);
    const path = { [inner]: entry[inner] } as { [P in K]: string };
    out[name] = direction === undefined ? path : { ...path, direction };
  }
  return out;
}

/** The parsed dependency when `kind` is a legacy kind; undefined for any other kind. */
export function parseLegacyDependency(
  kind: unknown,
  raw: Raw,
  at: string,
  dir: string,
  name?: string,
): LegacyDependency | undefined {
  const depName = name ?? at.split('.').at(-1)!;
  switch (kind) {
    case 'soap-stub':
      return {
        kind,
        adminUrl: url(raw, 'adminUrl', at, ['http', 'https']),
        contract: resolve(dir, text(raw, 'contract', at)),
        service: optional(raw, 'service', at),
        port: optional(raw, 'port', at),
        proxy: optional(raw, 'proxy', at),
        recordings: resolve(dir, 'deps/recordings', depName),
      };
    case 'grpc-stub': {
      const allowed = ['kind', 'adminUrl', 'contract', 'service', 'proxy'];
      const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
      if (unknown.length > 0)
        throw new Error(`${at}: unknown field(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
      const rawContract = text(raw, 'contract', at);
      const depsDir = resolve(dir, 'deps');
      const contract = resolve(dir, rawContract);
      const inside = relative(depsDir, contract);
      if (!/\.proto$/i.test(contract) || inside === '' || inside.startsWith('..') || isAbsolute(inside))
        throw new Error(`${at}.contract must be a .proto file inside deps/ (got ${JSON.stringify(rawContract)})`);
      return {
        kind,
        adminUrl: url(raw, 'adminUrl', at, ['http', 'https']),
        contract,
        depsDir,
        service: optional(raw, 'service', at),
        proxy: optional(raw, 'proxy', at),
      };
    }
    case 'iso8583-stub':
      return {
        kind,
        adminUrl: url(raw, 'adminUrl', at, ['http', 'https']),
        spec: resolve(dir, text(raw, 'spec', at)),
        proxy: optional(raw, 'proxy', at),
        recordings: resolve(dir, 'deps/recordings', depName),
      };
    case 'ibmmq':
      return {
        kind,
        restUrl: url(raw, 'restUrl', at, ['http', 'https']),
        queueManager: text(raw, 'queueManager', at),
        user: text(raw, 'user', at),
        password: text(raw, 'password', at),
        queues: directedMap(raw, 'queues', 'schema', at, dir),
      };
    case 'sftp':
      return {
        kind,
        url: url(raw, 'url', at, ['sftp']),
        folders: directedMap(raw, 'folders', 'format', at, dir),
        hostKey: hostKey(raw, at),
      };
    case 'ftp': {
      const link = url(raw, 'url', at, ['ftp', 'ftps']);
      const ca = certificates(raw, at);
      if (ca !== undefined && !PLACEHOLDER.test(link) && !link.startsWith('ftps:'))
        throw new Error(`${at}.ca needs an ftps:// url: a certificate is not checked on a plain ftp:// connection`);
      return {
        kind,
        url: link,
        folders: directedMap(raw, 'folders', 'format', at, dir),
        ...(ca !== undefined ? { ca } : {}),
        ...(raw.passivePorts !== undefined ? { passivePorts: passivePorts(raw, at) } : {}),
      };
    }
    default:
      return undefined;
  }
}
