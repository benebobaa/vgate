/**
 * The test side of the legacy and third-party kinds (docs/legacy.md), as written under environments.<env>.dependencies
 * in service.yaml. Pure parsing; deps/config.ts calls it for the kinds it lists. Contract paths resolve against the
 * service directory, like an http-stub's `contract`. `sandbox:`/`redact:` belong to drift and record (cli/drift.ts),
 * which read them from service.yaml themselves, so a missing sandbox secret never stops the gate.
 *
 *   kyc:       { kind: soap-stub, adminUrl: '{kyc.adminUrl}', contract: deps/kyc/screening.wsdl, service: Screening, proxy: kyc }
 *   corebank:  { kind: iso8583-stub, adminUrl: '{corebank.adminUrl}', spec: deps/corebank.iso8583.yaml, proxy: corebank }
 *   clearing:  { kind: ibmmq, restUrl: '{clearing.restUrl}', queueManager: QM1, user: '{clearing.appUser}',
 *                password: '{clearing.appPassword}', queues: { CLEARING.OUT: { schema: deps/clearing/pacs008.xsd } } }
 *   drop:      { kind: sftp, url: '{drop.url}', folders: { outbound: { format: deps/files/settlement.format.yaml } } }
 */
import { resolve } from 'node:path';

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

export type MqDirection = 'out' | 'in';

export interface MqQueue {
  schema: string;
  direction?: MqDirection;
}

/** An SFTP server; files in each listed folder are held to that folder's format (`*.format.yaml`). */
export interface SftpDependency {
  kind: 'sftp';
  /** `sftp://user:password@host:port`. */
  url: string;
  /** Folder (relative to the user's home) -> absolute path of its file format. */
  folders: Record<string, { format: string }>;
  /**
   * The server's host key as `SHA256:<base64>`, the way OpenSSH prints it (`ssh-keygen -lf`). When set, the connection
   * is refused unless the server presents that key. Required for any host that is not loopback; a sealed
   * environment's server is reached on 127.0.0.1 and needs none.
   */
  hostKey?: string;
}

export type LegacyDependency = SoapStubDependency | Iso8583StubDependency | IbmMqDependency | SftpDependency;

export const LEGACY_DEPENDENCY_KINDS = ['soap-stub', 'iso8583-stub', 'ibmmq', 'sftp'] as const;

/** Kinds that replace a real provider: only allowed on a disposable environment (like http-stub). */
export const STUB_KINDS: readonly string[] = ['soap-stub', 'iso8583-stub'];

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

/** `queues:` of an ibmmq dependency: each queue's schema and optional direction. */
function mqQueues(raw: Raw, at: string, dir: string): Record<string, MqQueue> {
  const schemas = pathMap(raw, 'queues', 'schema', at, dir);
  const queues: Record<string, MqQueue> = {};
  for (const [name, { schema }] of Object.entries(schemas)) {
    const spec = (raw.queues as Record<string, Raw>)[name];
    const extra = Object.keys(spec).filter((key) => key !== 'schema' && key !== 'direction');
    if (extra.length > 0) throw new Error(`${at}.queues.${name} has unknown field(s): ${extra.join(', ')}`);
    const direction = spec.direction;
    if (direction !== undefined && direction !== 'out' && direction !== 'in')
      throw new Error(`${at}.queues.${name}.direction must be out (the service puts) or in (the service reads)`);
    queues[name] = direction === undefined ? { schema } : { schema, direction };
  }
  return queues;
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
        queues: mqQueues(raw, at, dir),
      };
    case 'sftp':
      return {
        kind,
        url: url(raw, 'url', at, ['sftp']),
        folders: pathMap(raw, 'folders', 'format', at, dir) as Record<string, { format: string }>,
        hostKey: hostKey(raw, at),
      };
    default:
      return undefined;
  }
}
