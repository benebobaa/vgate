/**
 * `drift`: the blind spot of contract-checked stubs. The tests' stubs may only answer what a provider's vendored
 * contract documents; if the real provider changes while that contract stays old, the stubs and the tests keep
 * agreeing with each other and nobody notices. `drift` asks the provider's own sandbox and holds every answer to the
 * vendored contract, strictly (an undocumented field, a missing required one, an undocumented status, SOAP element or
 * fault, ISO 8583 field or response code, or batch file error all count).
 *
 * Supported dependency kinds: `http-stub`, `soap-stub`, `iso8583-stub`, and `sftp`.
 *
 * `${VAR}`s of `sandbox` are read only here (and by `vgate record`), so a missing sandbox secret never breaks the
 * gate, and their values are masked in everything drift prints. A call is compared only when it did what it asks;
 * a refusal (e.g. HTTP 401/402/503 when 2xx was asked, an unrequested SOAP fault, an ISO 8583 host-refusal response
 * code such as 91/96, or an SFTP folder with no matching file) checks nothing and exits 3 (never a pass).
 * Exit 0: every sandbox answer matches the contract; 1: drift (a sure finding wins over an unreachable/refused call);
 * 3: a call could not be compared.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Element } from '@xmldom/xmldom';
import { parse } from 'yaml';
import { loadFormat, loadFormatChecked, validateFile } from '../framework/batch/file.ts';
import { hasControl } from '../framework/batch/values.ts';
import { maskSensitiveText, RECORDING_NAME } from '../framework/deps/recordings.ts';
import { fingerprint } from '../framework/deps/sftp.ts';
import { Client, type FileEntryWithStats, type SFTPWrapper } from '../framework/deps/sftp-ssh2.ts';
import { OpenApiContract } from '../framework/http/openapi.ts';
import { Iso8583Client } from '../framework/iso8583/client.ts';
import { answerViolations, padFixedNumericFields, requestViolations } from '../framework/iso8583/rules.ts';
import { FIELD_KEY_PATTERN, type Iso8583Message } from '../framework/iso8583/spec.ts';
import { loadSpec } from '../framework/iso8583/spec-yaml.ts';
import type { ProjectConfig } from '../framework/project.ts';
import {
  buildEnvelope,
  isValidFaultCode,
  parseEnvelope,
  parseSoap12ContentType,
  soapRequestHeaders,
  soapResponseStatus,
} from '../framework/soap/envelope.ts';
import { formatQName, qnameEquals, WsdlContract, type QName } from '../framework/soap/wsdl.ts';
import { parseXml, validateXsd } from '../framework/xml/xml.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { listServices } from './project.ts';

export const DRIFT_FILE = 'drift.json';

/** ISO 8583 response codes that indicate host/system/format refusal rather than a business answer. */
export const ISO8583_REFUSAL_CODES = new Set([
  '30', // Format error
  '90', // Cutoff in progress
  '91', // Issuer or switch inoperative
  '92', // Routing error
  '94', // Duplicate transmission
  '96', // System malfunction
  '904', // ISO 8583:1993 format error
  '907', // ISO 8583:1993 card issuer or switch inoperative
  '908', // ISO 8583:1993 routing error
  '909', // ISO 8583:1993 system malfunction
  '911', // ISO 8583:1993 issuer timed out
  '913', // ISO 8583:1993 duplicate transmission
]);

const HOST_KEY_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const MAX_SFTP_FILE_BYTES = 64 * 1024 * 1024;
const HTTP_GATEWAY_REFUSAL_STATUSES = new Set([401, 403, 407, 429, 502, 503, 504]);

export interface SandboxRequest {
  /** Recording name (`[a-z0-9][a-z0-9-]{0,62}`); optional for drift, required for `vgate record`. */
  name?: string;
  /** `METHOD /template` as in the vendored contract. */
  operation: string;
  /** The concrete path; default: the template, which must then have no parameters. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
  /** The status the call is meant to get; default: any 2xx. */
  status?: number;
}

export interface SoapSandboxRequest {
  name?: string;
  operation: string;
  /** Well-formed payload XML (the operation's WSDL input element). */
  body: string;
  /** Optional SOAP `<Header>` XML elements when the WSDL operation declares input headers. */
  soapHeaders?: string[];
  /** Optional per-request HTTP headers. */
  headers?: Record<string, string>;
  /** Documented WSDL fault name the call expects; omit to expect a normal response. */
  fault?: string;
}

export interface Iso8583SandboxMessage {
  name?: string;
  mti: string;
  fields: Record<number, string>;
  pad?: boolean;
  /** Optional expected field 39 response code; when omitted, host-refusal codes (e.g. 91, 96) count as refused. */
  responseCode?: string;
}

export interface HttpSandbox {
  kind: 'http-stub';
  service: string;
  dependency: string;
  contract: string;
  url: string;
  headers: Record<string, string>;
  requests: SandboxRequest[];
  redact: string[];
  /** The values of the `${VAR}`s the sandbox names: masked in every path and message drift reports. */
  secrets: string[];
}

export interface SoapSandbox {
  kind: 'soap-stub';
  service: string;
  dependency: string;
  contract: string;
  serviceName?: string;
  portName?: string;
  url: string;
  headers: Record<string, string>;
  requests: SoapSandboxRequest[];
  redact: string[];
  secrets: string[];
}

export interface Iso8583Sandbox {
  kind: 'iso8583-stub';
  service: string;
  dependency: string;
  /** Absolute path of the host's ISO 8583 YAML specification. */
  contract: string;
  host: string;
  port: number;
  timeoutMs?: number;
  messages: Iso8583SandboxMessage[];
  redact: string[];
  secrets: string[];
}

export interface SftpSandbox {
  kind: 'sftp';
  service: string;
  dependency: string;
  /** Absolute path of the chosen folder's file format contract. */
  contract: string;
  name?: string;
  url: string;
  hostKey: string;
  folder: string;
  files: string;
  redact: string[];
  secrets: string[];
}

export type Sandbox = HttpSandbox | SoapSandbox | Iso8583Sandbox | SftpSandbox;

export interface DriftCheck {
  service: string;
  dependency: string;
  kind?: Sandbox['kind'];
  operation: string;
  path: string;
  status: number | string | null;
  /** unreachable: no answer; refused: an answer that is not what the call asks for, so nothing was compared. */
  state: 'ok' | 'drift' | 'unreachable' | 'refused';
  problems: string[];
}

/** One sandbox probe result, carrying the DriftCheck plus the validated answer data for `vgate record`. */
export interface CapturedExchange {
  kind: Sandbox['kind'];
  name?: string;
  check: DriftCheck;
  http?: {
    request: SandboxRequest;
    status: number;
    headers: Record<string, string>;
    body: unknown;
  };
  soap?: {
    request: SoapSandboxRequest;
    answerKind: 'response' | 'fault';
    faultName?: string;
    faultCode?: string;
    faultReason?: string;
    headers?: string[];
    body: string;
  };
  iso8583?: {
    request: Iso8583Message;
    answer: Iso8583Message;
  };
  sftp?: {
    folder: string;
    file: string;
    bytes: Buffer;
  };
}

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);
const VAR = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

/** `${VAR}` and `${VAR:-default}` in every string; a missing variable is named, never left in. */
export function interpolate(value: unknown, where: string, env: NodeJS.ProcessEnv = process.env): unknown {
  if (typeof value === 'string')
    return value.replace(VAR, (_m, name: string, fallback: string | undefined) => {
      const found = env[name] ?? fallback;
      if (found === undefined) throw new Error(`${where}: environment variable ${name} is required`);
      return found;
    });
  if (Array.isArray(value)) return value.map((item) => interpolate(item, where, env));
  if (isRecord(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, where, env)]));
  return value;
}

/** The values of the `${VAR}`s in `value` that the environment sets (the defaults after `:-` are not secrets). */
function secretsIn(value: unknown, env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  const walk = (item: unknown): void => {
    if (typeof item === 'string') {
      // Shorter values are not credentials, and masking them would garble statuses and numbers.
      for (const [, name] of item.matchAll(VAR)) if ((env[name] ?? '').length >= 4) out.add(env[name] as string);
    } else if (Array.isArray(item)) item.forEach(walk);
    else if (isRecord(item)) Object.values(item).forEach(walk);
  };
  walk(value);
  return [...out];
}

/**
 * Masks the sandbox's secrets (`***`), credential shapes (`<redacted>`), and unmasked 13–19 digit Luhn-valid PANs
 * (`first6 + *** + last4`) in every line drift or record prints or writes, and keeps it one line so a provider's
 * field name or message cannot inject lines into a report or issue.
 */
export function redact(text: string, secrets: readonly string[]): string {
  const withoutSecrets = [...secrets]
    .sort((a, b) => b.length - a.length)
    .reduce((out, secret) => (secret === '' ? out : out.split(secret).join('***')), text);
  const masked = maskSensitiveText(withoutSecrets);
  // eslint-disable-next-line no-control-regex
  return masked.replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const strings = (value: unknown, where: string): Record<string, string> => {
  if (value === undefined) return {};
  if (!isRecord(value) || !Object.values(value).every((v) => typeof v === 'string' || typeof v === 'number'))
    throw new UsageError(`${where} must be a map of name -> text`);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)]));
};

function optionalName(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !RECORDING_NAME.test(value)) {
    throw new UsageError(`${where}.name must match ${RECORDING_NAME.source} (got ${JSON.stringify(value)})`);
  }
  return value;
}

function redactList(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new UsageError(`${where}.redact must be a list of paths or field names`);
  return value.map((item, i) => {
    if (typeof item === 'string' && item.trim() !== '') return item.trim();
    if (typeof item === 'number' && Number.isInteger(item)) return String(item);
    throw new UsageError(`${where}.redact[${i}] must be a non-empty string or integer field number`);
  });
}

function elementQName(element: Element): QName {
  return { namespace: element.namespaceURI ?? '', localName: element.localName ?? element.tagName };
}

function parseSftpUrl(
  rawUrl: string,
  where: string,
): { host: string; port: number; username: string; password: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UsageError(`${where}.url must be a valid sftp://user:password@host:port URL`);
  }
  if (parsed.protocol !== 'sftp:') throw new UsageError(`${where}.url must start with sftp://`);
  if (parsed.pathname !== '' && parsed.pathname !== '/')
    throw new UsageError(`${where}.url must not contain a path; set folder: on the sandbox`);
  if (!parsed.username) throw new UsageError(`${where}.url must include a user (sftp://user:password@host:port)`);
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port ? Number(parsed.port) : 22,
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

function globMatcher(pattern: string): (name: string) => boolean {
  const source = pattern
    .split(/([*?])/)
    .map((part) => (part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const regex = new RegExp(`^${source}$`);
  return (name) => regex.test(name);
}

function parseHttpSandbox(
  raw: Raw,
  sandbox: Raw,
  service: string,
  name: string,
  dir: string,
  at: string,
  secrets: string[],
): HttpSandbox {
  if (typeof raw.contract !== 'string' || raw.contract === '')
    throw new UsageError(`${at}: a sandbox needs the provider's vendored contract (contract: <path>)`);
  if (typeof sandbox.url !== 'string' || !/^https?:\/\//.test(sandbox.url))
    throw new UsageError(`${at}.sandbox.url must be the provider sandbox's http(s) URL`);
  const contract = resolve(dir, raw.contract);
  if (!existsSync(contract)) throw new UsageError(`${at}.contract: ${contract} does not exist`);
  const spec = OpenApiContract.load(contract);
  let requests: SandboxRequest[];
  if (sandbox.requests === undefined) {
    requests = spec.operations
      .filter((op) => op.method === 'GET' && !op.path.includes('{'))
      .map((op) => ({ operation: op.key, path: op.path }));
  } else {
    if (!Array.isArray(sandbox.requests)) throw new UsageError(`${at}.sandbox.requests must be a list`);
    requests = sandbox.requests.map((item: unknown, i: number) => {
      const where = `${at}.sandbox.requests[${i}]`;
      if (!isRecord(item) || typeof item.operation !== 'string')
        throw new UsageError(`${where} needs operation: 'METHOD /path' from the contract`);
      const [method = '', template = ''] = item.operation.trim().split(/\s+/);
      const op = spec.operation(method, template);
      if (!op) throw new UsageError(`${where}: ${item.operation} is not in ${raw.contract as string}`);
      const path = typeof item.path === 'string' ? item.path : template;
      if (path.includes('{')) throw new UsageError(`${where}: give the concrete path (path: /...) for ${op.key}`);
      const status = item.status === undefined ? undefined : Number(item.status);
      if (status !== undefined && !(Number.isInteger(status) && status >= 100 && status <= 599))
        throw new UsageError(`${where}.status must be an HTTP status, the answer the call is meant to get`);
      if (item.body !== undefined) {
        const wrong = spec.validateRequest(op.method, op.path, item.body);
        if (wrong.length > 0)
          throw new UsageError(`${where}: the body breaks the provider's request schema: ${wrong.join('; ')}`);
      }
      return {
        name: optionalName(item.name, where),
        operation: op.key,
        path,
        query: strings(item.query, `${where}.query`),
        body: item.body,
        headers: strings(item.headers, `${where}.headers`),
        status,
      };
    });
  }
  if (requests.length === 0)
    throw new UsageError(`${at}.sandbox: nothing to ask (the contract has no GET without parameters; list requests:)`);
  return {
    kind: 'http-stub',
    service,
    dependency: name,
    contract,
    url: sandbox.url.replace(/\/$/, ''),
    headers: strings(sandbox.headers, `${at}.sandbox.headers`),
    requests,
    redact: redactList(sandbox.redact, `${at}.sandbox`),
    secrets,
  };
}

function parseSoapSandbox(
  raw: Raw,
  sandbox: Raw,
  service: string,
  name: string,
  dir: string,
  at: string,
  secrets: string[],
): SoapSandbox {
  if (typeof raw.contract !== 'string' || raw.contract === '')
    throw new UsageError(`${at}: a soap-stub sandbox needs contract: <path to WSDL>`);
  if (typeof sandbox.url !== 'string' || !/^https?:\/\//.test(sandbox.url))
    throw new UsageError(`${at}.sandbox.url must be the SOAP sandbox's http(s) URL`);
  const contract = resolve(dir, raw.contract);
  if (!existsSync(contract)) throw new UsageError(`${at}.contract: ${contract} does not exist`);
  const serviceName = typeof raw.service === 'string' && raw.service !== '' ? raw.service : undefined;
  const portName = typeof raw.port === 'string' && raw.port !== '' ? raw.port : undefined;
  let wsdl: WsdlContract;
  try {
    wsdl = WsdlContract.load(contract, serviceName, portName);
  } catch (error) {
    throw new UsageError(`${at}.contract: ${(error as Error).message}`);
  }
  if (!Array.isArray(sandbox.requests) || sandbox.requests.length === 0)
    throw new UsageError(`${at}.sandbox.requests must be a non-empty list of { operation, body }`);

  const requests: SoapSandboxRequest[] = sandbox.requests.map((item: unknown, i: number) => {
    const where = `${at}.sandbox.requests[${i}]`;
    if (!isRecord(item) || typeof item.operation !== 'string')
      throw new UsageError(`${where} needs operation: '<WSDL operation>'`);
    const op = wsdl.operation(item.operation);
    if (!op) {
      const documented = [...wsdl.operations.keys()].join(', ');
      throw new UsageError(
        `${where}: operation "${item.operation}" is not in ${raw.contract as string} (documented: ${documented})`,
      );
    }
    if (typeof item.body !== 'string' || item.body.trim() === '')
      throw new UsageError(`${where}.body must be a non-empty XML string`);
    let root: Element;
    try {
      root = parseXml(item.body, `${where}.body`).documentElement!;
    } catch (error) {
      throw new UsageError(`${where}.body: ${(error as Error).message}`);
    }
    const actual = elementQName(root);
    if (!qnameEquals(actual, op.input)) {
      throw new UsageError(
        `${where}.body root element ${formatQName(actual)} does not match ${op.name} input element ${formatQName(op.input)}`,
      );
    }
    let fault: string | undefined;
    if (item.fault !== undefined) {
      if (typeof item.fault !== 'string' || !op.faults.has(item.fault)) {
        const documented = [...op.faults.keys()].join(', ') || 'none';
        throw new UsageError(
          `${where}.fault ${JSON.stringify(item.fault)} is not documented for ${op.name} (documented: ${documented})`,
        );
      }
      fault = item.fault;
    }
    let soapHeaders: string[] | undefined;
    let httpHeaders: Record<string, string> | undefined;
    if (Array.isArray(item.soapHeaders)) {
      if (!item.soapHeaders.every((h) => typeof h === 'string' && h.trim() !== ''))
        throw new UsageError(`${where}.soapHeaders must be a list of non-empty XML strings`);
      soapHeaders = item.soapHeaders as string[];
    } else if (item.soapHeaders !== undefined) {
      throw new UsageError(`${where}.soapHeaders must be a list of XML strings`);
    }
    if (Array.isArray(item.headers)) {
      if (!item.headers.every((h) => typeof h === 'string' && h.trim() !== ''))
        throw new UsageError(`${where}.headers must be a list of non-empty XML strings or a header map`);
      soapHeaders = [...(soapHeaders ?? []), ...(item.headers as string[])];
    } else if (item.headers !== undefined) {
      httpHeaders = strings(item.headers, `${where}.headers`);
    }
    return {
      name: optionalName(item.name, where),
      operation: op.name,
      body: item.body,
      ...(soapHeaders ? { soapHeaders } : {}),
      ...(httpHeaders ? { headers: httpHeaders } : {}),
      ...(fault !== undefined ? { fault } : {}),
    };
  });

  return {
    kind: 'soap-stub',
    service,
    dependency: name,
    contract,
    serviceName,
    portName,
    url: sandbox.url,
    headers: strings(sandbox.headers, `${at}.sandbox.headers`),
    requests,
    redact: redactList(sandbox.redact, `${at}.sandbox`),
    secrets,
  };
}

function parseIso8583Sandbox(
  raw: Raw,
  sandbox: Raw,
  service: string,
  name: string,
  dir: string,
  at: string,
  secrets: string[],
): Iso8583Sandbox {
  if (typeof raw.spec !== 'string' || raw.spec === '')
    throw new UsageError(`${at}: an iso8583-stub sandbox needs spec: <path to *.iso8583.yaml>`);
  const specPath = resolve(dir, raw.spec);
  if (!existsSync(specPath)) throw new UsageError(`${at}.spec: ${specPath} does not exist`);
  let spec;
  try {
    spec = loadSpec(specPath);
  } catch (error) {
    throw new UsageError(`${at}.spec: ${(error as Error).message}`);
  }
  if (typeof sandbox.host !== 'string' || sandbox.host.trim() === '')
    throw new UsageError(`${at}.sandbox.host is required`);
  const port = Number(sandbox.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UsageError(`${at}.sandbox.port must be a TCP port integer (1..65535)`);
  let timeoutMs: number | undefined;
  if (sandbox.timeoutMs !== undefined) {
    const parsed = Number(sandbox.timeoutMs);
    if (!Number.isInteger(parsed) || parsed <= 0)
      throw new UsageError(`${at}.sandbox.timeoutMs must be a positive integer`);
    timeoutMs = parsed;
  }
  if (!Array.isArray(sandbox.messages) || sandbox.messages.length === 0)
    throw new UsageError(`${at}.sandbox.messages must be a non-empty list of { mti, fields }`);

  const messages: Iso8583SandboxMessage[] = sandbox.messages.map((item: unknown, i: number) => {
    const where = `${at}.sandbox.messages[${i}]`;
    if (!isRecord(item) || typeof item.mti !== 'string') throw new UsageError(`${where} needs mti: '<4-digit MTI>'`);
    const def = spec.messages[item.mti];
    if (!def || !def.answer)
      throw new UsageError(`${where}: MTI "${item.mti}" is not a request MTI with an answer in ${raw.spec as string}`);
    if (!isRecord(item.fields)) throw new UsageError(`${where}.fields must be a map of field number -> string`);
    const fields: Record<number, string> = {};
    for (const [key, val] of Object.entries(item.fields)) {
      if (!FIELD_KEY_PATTERN.test(key)) throw new UsageError(`${where}.fields: invalid field number "${key}"`);
      if (typeof val !== 'string')
        throw new UsageError(`${where}.fields.${key} must be a string (quote numeric values so leading zeros stay)`);
      fields[Number(key)] = val;
    }
    if (item.pad !== undefined && typeof item.pad !== 'boolean')
      throw new UsageError(`${where}.pad must be true or false`);
    const pad = item.pad === true;
    let responseCode: string | undefined;
    if (item.responseCode !== undefined) {
      const ansDef = spec.messages[def.answer];
      const documented = ansDef?.responseCodes ?? [];
      if (typeof item.responseCode !== 'string' || !documented.includes(item.responseCode)) {
        throw new UsageError(
          `${where}.responseCode ${JSON.stringify(item.responseCode)} is not documented for ${def.answer} (documented: ${documented.join(', ') || 'none'})`,
        );
      }
      responseCode = item.responseCode;
    }
    const normalized: Iso8583Message = pad
      ? { mti: item.mti, fields: padFixedNumericFields(spec, fields) }
      : { mti: item.mti, fields };
    const violations = requestViolations(spec, normalized);
    if (violations.length > 0)
      throw new UsageError(`${where}: message breaks ${raw.spec as string}: ${violations.join('; ')}`);

    return {
      name: optionalName(item.name, where),
      mti: item.mti,
      fields,
      ...(item.pad !== undefined ? { pad } : {}),
      ...(responseCode !== undefined ? { responseCode } : {}),
    };
  });

  return {
    kind: 'iso8583-stub',
    service,
    dependency: name,
    contract: specPath,
    host: sandbox.host.trim(),
    port,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    messages,
    redact: redactList(sandbox.redact, `${at}.sandbox`),
    secrets,
  };
}

function parseSftpSandbox(
  raw: Raw,
  sandbox: Raw,
  service: string,
  name: string,
  dir: string,
  at: string,
  secrets: string[],
): SftpSandbox {
  if (!isRecord(raw.folders) || Object.keys(raw.folders).length === 0)
    throw new UsageError(`${at}: an sftp dependency must declare folders with formats`);
  if (typeof sandbox.url !== 'string' || sandbox.url === '')
    throw new UsageError(`${at}.sandbox.url must be an sftp://user:password@host:port URL`);
  const parsedUrl = parseSftpUrl(sandbox.url, `${at}.sandbox`);
  // Always require hostKey pinning for drift/record, even on loopback, to prevent unverified connections.
  if (typeof sandbox.hostKey !== 'string' || !HOST_KEY_RE.test(sandbox.hostKey)) {
    throw new UsageError(
      `${at}.sandbox.hostKey is required for SFTP drift/record and must be SHA256:<base64> (ssh-keygen -lf <key.pub>)`,
    );
  }
  if (typeof sandbox.folder !== 'string' || sandbox.folder === '')
    throw new UsageError(`${at}.sandbox.folder is required (one of the dependency's folders)`);
  const folderSpec = raw.folders[sandbox.folder];
  if (!isRecord(folderSpec) || typeof folderSpec.format !== 'string' || folderSpec.format === '') {
    throw new UsageError(
      `${at}.sandbox.folder "${sandbox.folder}" is not declared under ${at}.folders (have: ${Object.keys(raw.folders).join(', ')})`,
    );
  }
  const formatPath = resolve(dir, folderSpec.format);
  if (!existsSync(formatPath))
    throw new UsageError(`${at}.folders.${sandbox.folder}.format: ${formatPath} does not exist`);
  try {
    loadFormat(formatPath);
  } catch (error) {
    throw new UsageError(`${at}.folders.${sandbox.folder}.format: ${(error as Error).message}`);
  }
  if (
    typeof sandbox.files !== 'string' ||
    sandbox.files === '' ||
    sandbox.files.includes('/') ||
    sandbox.files.includes('\\') ||
    hasControl(sandbox.files)
  ) {
    throw new UsageError(`${at}.sandbox.files must be a plain file name glob (e.g. "recon-*.csv")`);
  }

  const allSecrets = new Set(secrets);
  if (parsedUrl.password.length >= 4) allSecrets.add(parsedUrl.password);
  const rawPass = new URL(sandbox.url).password;
  if (rawPass.length >= 4) allSecrets.add(rawPass);

  return {
    kind: 'sftp',
    service,
    dependency: name,
    contract: formatPath,
    name: optionalName(sandbox.name, `${at}.sandbox`),
    url: sandbox.url,
    hostKey: sandbox.hostKey,
    folder: sandbox.folder,
    files: sandbox.files,
    redact: redactList(sandbox.redact, `${at}.sandbox`),
    secrets: [...allSecrets],
  };
}

/**
 * The sandboxes of a service.yaml environment. Pure over the parsed file: `dir` resolves contracts, `env` supplies
 * the `${VAR}`s. Supports `http-stub`, `soap-stub`, `iso8583-stub`, and `sftp`.
 */
export function sandboxesOf(
  serviceYaml: unknown,
  service: string,
  envName: string,
  dir: string,
  only?: string,
  env: NodeJS.ProcessEnv = process.env,
): Sandbox[] {
  const environments = isRecord(serviceYaml) ? serviceYaml.environments : undefined;
  const environment = isRecord(environments) ? environments[envName] : undefined;
  if (!isRecord(environment)) throw new UsageError(`${service}: service.yaml has no environment "${envName}"`);
  const deps = isRecord(environment.dependencies) ? environment.dependencies : {};
  if (only !== undefined && !isRecord(deps[only]))
    throw new UsageError(`${service}: environments.${envName}.dependencies has no "${only}"`);
  const out: Sandbox[] = [];
  for (const [name, raw] of Object.entries(deps)) {
    if (only !== undefined && name !== only) continue;
    if (!isRecord(raw) || raw.sandbox === undefined) continue;
    const at = `${service} environments.${envName}.dependencies.${name}`;
    const sandbox = interpolate(raw.sandbox, `${at}.sandbox`, env);
    if (!isRecord(sandbox)) throw new UsageError(`${at}.sandbox must be a map`);
    const secrets = secretsIn(raw.sandbox, env);
    const kind = raw.kind ?? 'http-stub';
    switch (kind) {
      case 'http-stub':
        out.push(parseHttpSandbox(raw, sandbox, service, name, dir, at, secrets));
        break;
      case 'soap-stub':
        out.push(parseSoapSandbox(raw, sandbox, service, name, dir, at, secrets));
        break;
      case 'iso8583-stub':
        out.push(parseIso8583Sandbox(raw, sandbox, service, name, dir, at, secrets));
        break;
      case 'sftp':
        out.push(parseSftpSandbox(raw, sandbox, service, name, dir, at, secrets));
        break;
      default:
        throw new UsageError(
          `${at}.sandbox: kind ${JSON.stringify(kind)} does not support sandbox drift/record (supported: http-stub, soap-stub, iso8583-stub, sftp)`,
        );
    }
  }
  return out;
}

/** What changed, in words: the validator's findings plus the renamed-field reading of a missing + an unknown property. */
export function describe(problems: string[]): string[] {
  const missing = problems.flatMap((p) => /must have required property '([^']+)'/.exec(p)?.[1] ?? []);
  const unknown = problems.flatMap(
    (p) => /must NOT have (?:additional|unevaluated) properties "([^"]+)"/.exec(p)?.[1] ?? [],
  );
  const hint =
    missing.length > 0 && unknown.length > 0
      ? [
          `looks renamed: ${missing.map((m) => `"${m}"`).join(', ')} missing, ${unknown.map((u) => `"${u}"`).join(', ')} new`,
        ]
      : [];
  return [...problems, ...hint];
}

async function probeHttp(sandbox: HttpSandbox, timeoutMs: number): Promise<CapturedExchange[]> {
  const contract = OpenApiContract.load(sandbox.contract, { strictResponseProperties: true });
  const hide = (text: string) => redact(text, sandbox.secrets);
  const out: CapturedExchange[] = [];
  for (const request of sandbox.requests) {
    const [method, template] = request.operation.split(' ') as [string, string];
    const url = new URL(sandbox.url + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) url.searchParams.set(key, value);
    const base = {
      service: sandbox.service,
      dependency: sandbox.dependency,
      kind: 'http-stub' as const,
      operation: request.operation,
      path: hide(request.path),
    };
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...sandbox.headers,
          ...request.headers,
        },
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
    } catch (error) {
      out.push({
        kind: 'http-stub',
        name: request.name,
        check: { ...base, status: null, state: 'unreachable', problems: [hide((error as Error).message)] },
      });
      continue;
    }
    const type = response.headers.get('content-type') ?? undefined;
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    const text = await response.text();
    let body: unknown = text;
    if (text !== '' && (type ?? '').includes('json')) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        out.push({
          kind: 'http-stub',
          name: request.name,
          check: {
            ...base,
            status: response.status,
            state: 'drift',
            problems: ['the answer is not valid JSON though it says so'],
          },
        });
        continue;
      }
    }
    const problems = contract.validateResponse(method, template, response.status, body, type);
    const asked =
      request.status === undefined
        ? response.status >= 200 && response.status < 300
        : response.status === request.status;
    const state = problems.length > 0 ? 'drift' : asked ? 'ok' : 'refused';
    const check: DriftCheck = {
      ...base,
      status: response.status,
      state,
      problems:
        problems.length > 0
          ? describe(problems).map(hide)
          : asked
            ? []
            : [
                `answered ${response.status}, not the ${request.status ?? '2xx'} the call asks for: nothing was compared (check the sandbox's credentials and data, or name the status: on the request)`,
              ],
    };
    out.push({
      kind: 'http-stub',
      name: request.name,
      check,
      ...(state === 'ok'
        ? {
            http: {
              request,
              status: response.status,
              headers: responseHeaders,
              body: text === '' ? undefined : body,
            },
          }
        : {}),
    });
  }
  return out;
}

function normalizeFaultCodeForReplay(version: '1.1' | '1.2', rawCode: string): string | undefined {
  const local = rawCode.includes(':') ? rawCode.slice(rawCode.indexOf(':') + 1) : rawCode;
  const canonical = `soap:${local}`;
  return isValidFaultCode(version, canonical) ? canonical : undefined;
}

async function probeSoap(sandbox: SoapSandbox, timeoutMs: number): Promise<CapturedExchange[]> {
  const contract = WsdlContract.load(sandbox.contract, sandbox.serviceName, sandbox.portName);
  const hide = (text: string) => redact(text, sandbox.secrets);

  // Validate every sandbox request payload & required SOAP input headers against the WSDL XSD BEFORE sending anything.
  for (let i = 0; i < sandbox.requests.length; i++) {
    const req = sandbox.requests[i];
    const op = contract.operation(req.operation)!;
    const bodyErrors = await validateXsd(req.body, contract.schemas);
    if (bodyErrors.length > 0) {
      throw new UsageError(
        `${sandbox.service} ${sandbox.dependency} sandbox.requests[${i}] (${op.name}): request body breaks WSDL schema: ${bodyErrors.join('; ')}`,
      );
    }
    if (op.inputHeaders.length > 0) {
      const supplied = req.soapHeaders ?? [];
      const suppliedKeys = new Set<string>();
      for (const h of supplied) {
        const el = parseXml(h, `${op.name} soapHeader`).documentElement!;
        suppliedKeys.add(formatQName(elementQName(el)));
        const hErrors = await validateXsd(h, contract.schemas);
        if (hErrors.length > 0) {
          throw new UsageError(
            `${sandbox.service} ${sandbox.dependency} sandbox.requests[${i}] (${op.name}): soapHeader breaks WSDL schema: ${hErrors.join('; ')}`,
          );
        }
      }
      for (const required of op.inputHeaders) {
        const key = formatQName(required);
        if (!suppliedKeys.has(key)) {
          throw new UsageError(
            `${sandbox.service} ${sandbox.dependency} sandbox.requests[${i}] (${op.name}): missing required SOAP input header ${key}`,
          );
        }
      }
    }
  }

  const out: CapturedExchange[] = [];
  for (const request of sandbox.requests) {
    const op = contract.operation(request.operation)!;
    const base = {
      service: sandbox.service,
      dependency: sandbox.dependency,
      kind: 'soap-stub' as const,
      operation: op.name,
      path: hide(sandbox.url),
    };
    const envelope = buildEnvelope(op.soapVersion, request.body, request.soapHeaders);
    let response: Response;
    try {
      response = await fetch(sandbox.url, {
        method: 'POST',
        headers: {
          ...soapRequestHeaders(op.soapVersion, op.soapAction),
          ...sandbox.headers,
          ...request.headers,
        },
        body: envelope,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
    } catch (error) {
      out.push({
        kind: 'soap-stub',
        name: request.name,
        check: { ...base, status: null, state: 'unreachable', problems: [hide((error as Error).message)] },
      });
      continue;
    }

    const ct = parseSoap12ContentType(response.headers.get('content-type') ?? undefined);
    const text = await response.text();
    let parsed;
    try {
      parsed = parseEnvelope(text, op.soapVersion);
    } catch (error) {
      if (HTTP_GATEWAY_REFUSAL_STATUSES.has(response.status)) {
        out.push({
          kind: 'soap-stub',
          name: request.name,
          check: {
            ...base,
            status: response.status,
            state: 'refused',
            problems: [
              hide(`answered HTTP ${response.status} without a SOAP ${op.soapVersion} envelope: nothing was compared`),
            ],
          },
        });
      } else {
        out.push({
          kind: 'soap-stub',
          name: request.name,
          check: {
            ...base,
            status: response.status,
            state: 'drift',
            problems: [hide((error as Error).message)],
          },
        });
      }
      continue;
    }

    const expectedMediaType = op.soapVersion === '1.2' ? 'application/soap+xml' : 'text/xml';

    if (parsed.kind === 'payload') {
      const problems: string[] = [];
      if (response.status < 200 || response.status >= 300) {
        problems.push(`SOAP response payload returned HTTP ${response.status} (expected 2xx)`);
      }
      if (!ct || ct.mediaType !== expectedMediaType) {
        problems.push(
          `Content-Type ${ct ? `"${ct.mediaType}"` : '(missing)'} does not match SOAP ${op.soapVersion} (${expectedMediaType})`,
        );
      }
      const actual = elementQName(parsed.payload);
      if (!qnameEquals(actual, op.output)) {
        problems.push(
          `response root element ${formatQName(actual)} does not match ${op.name} output element ${formatQName(op.output)}`,
        );
      } else {
        problems.push(...(await validateXsd(parsed.payloadXml, contract.schemas)));
      }
      const declaredOutputHeaders = new Set(op.outputHeaders.map(formatQName));
      for (const h of parsed.headers) {
        const key = formatQName(elementQName(h.element));
        if (!declaredOutputHeaders.has(key)) {
          const declared = op.outputHeaders.map(formatQName).join(', ') || 'none';
          problems.push(`undocumented output SOAP header ${key} for ${op.name} (declared: ${declared})`);
        }
      }
      for (const requiredHeader of op.outputHeaders) {
        const matching = parsed.headers.filter((h) => qnameEquals(elementQName(h.element), requiredHeader));
        if (matching.length === 0) {
          problems.push(`missing required output SOAP header ${formatQName(requiredHeader)} for ${op.name}`);
        } else {
          for (const h of matching) {
            const errs = await validateXsd(h.xml, contract.schemas);
            for (const err of errs) problems.push(`output SOAP header ${formatQName(requiredHeader)}: ${err}`);
          }
        }
      }
      if (problems.length > 0) {
        out.push({
          kind: 'soap-stub',
          name: request.name,
          check: { ...base, status: response.status, state: 'drift', problems: problems.map(hide) },
        });
        continue;
      }
      if (request.fault !== undefined) {
        out.push({
          kind: 'soap-stub',
          name: request.name,
          check: {
            ...base,
            status: response.status,
            state: 'refused',
            problems: [
              `answered a normal SOAP response, not fault "${request.fault}" the call asks for: nothing was compared`,
            ],
          },
        });
        continue;
      }
      out.push({
        kind: 'soap-stub',
        name: request.name,
        check: { ...base, status: response.status, state: 'ok', problems: [] },
        soap: {
          request,
          answerKind: 'response',
          ...(parsed.headers.length > 0 ? { headers: parsed.headers.map((h) => h.xml) } : {}),
          body: parsed.payloadXml,
        },
      });
      continue;
    }

    // parsed.kind === 'fault'
    const fault = parsed.fault;
    if (fault.detailElements.length === 0 || !fault.detail || !fault.detailXml) {
      out.push({
        kind: 'soap-stub',
        name: request.name,
        check: {
          ...base,
          status: response.status,
          state: 'refused',
          problems: [
            hide(
              `answered SOAP fault (${fault.code}: ${fault.reason}) without a documented detail element: nothing was compared`,
            ),
          ],
        },
      });
      continue;
    }

    const faultProblems: string[] = [];
    const normalizedCode = normalizeFaultCodeForReplay(op.soapVersion, fault.code);
    const expectedFaultStatus = soapResponseStatus(true, op.soapVersion, normalizedCode);
    if (response.status !== expectedFaultStatus) {
      faultProblems.push(
        `SOAP ${op.soapVersion} fault returned HTTP ${response.status} (expected ${expectedFaultStatus})`,
      );
    }
    if (!ct || ct.mediaType !== expectedMediaType) {
      faultProblems.push(
        `Content-Type ${ct ? `"${ct.mediaType}"` : '(missing)'} does not match SOAP ${op.soapVersion} (${expectedMediaType})`,
      );
    }
    if (fault.detailElements.length > 1) {
      const extras = fault.detailElements
        .slice(1)
        .map((el) => formatQName(elementQName(el)))
        .join(', ');
      faultProblems.push(
        `SOAP fault detail must contain only the documented detail element (found ${fault.detailElements.length}; extra: ${extras})`,
      );
    }

    const actualDetail = elementQName(fault.detail);
    const docFault = [...op.faults.values()].find((f) => qnameEquals(actualDetail, f.detail));
    if (!docFault) {
      const documented =
        [...op.faults.values()].map((f) => `${f.name} (${formatQName(f.detail)})`).join(', ') || 'none';
      faultProblems.push(
        `undocumented SOAP fault detail ${formatQName(actualDetail)} for ${op.name} (documented: ${documented})`,
      );
    } else {
      faultProblems.push(...(await validateXsd(fault.detailXml, contract.schemas)));
    }

    if (faultProblems.length > 0) {
      out.push({
        kind: 'soap-stub',
        name: request.name,
        check: { ...base, status: response.status, state: 'drift', problems: faultProblems.map(hide) },
      });
      continue;
    }

    if (request.fault !== docFault!.name) {
      out.push({
        kind: 'soap-stub',
        name: request.name,
        check: {
          ...base,
          status: response.status,
          state: 'refused',
          problems: [
            hide(
              `answered SOAP fault "${docFault!.name}", not ${request.fault ? `fault "${request.fault}"` : 'a normal response'} the call asks for: nothing was compared`,
            ),
          ],
        },
      });
      continue;
    }

    out.push({
      kind: 'soap-stub',
      name: request.name,
      check: { ...base, status: response.status, state: 'ok', problems: [] },
      soap: {
        request,
        answerKind: 'fault',
        faultName: docFault!.name,
        ...(normalizedCode ? { faultCode: normalizedCode } : {}),
        faultReason: fault.reason,
        body: fault.detailXml,
      },
    });
  }
  return out;
}

function classifyIso8583Error(error: Error): { state: 'drift' | 'unreachable'; problems: string[] } {
  const msg = error.message;
  if (msg.includes('answer violated the specification:')) {
    const lines = msg
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('answer: '));
    return { state: 'drift', problems: lines.length > 0 ? lines : [msg] };
  }
  if (/sent an undecodable answer|framing error|sent answer .* (?:without STAN|with unknown STAN)/.test(msg)) {
    return { state: 'drift', problems: [msg] };
  }
  return { state: 'unreachable', problems: [msg] };
}

async function probeIso8583(sandbox: Iso8583Sandbox, timeoutMs: number): Promise<CapturedExchange[]> {
  const spec = loadSpec(sandbox.contract);
  const hide = (text: string) => redact(text, sandbox.secrets);
  const client = new Iso8583Client(sandbox.host, sandbox.port, spec);
  const effectiveTimeout = sandbox.timeoutMs ?? timeoutMs;
  const out: CapturedExchange[] = [];

  try {
    for (const message of sandbox.messages) {
      const normalized: Iso8583Message =
        message.pad === true
          ? { mti: message.mti, fields: padFixedNumericFields(spec, message.fields) }
          : { mti: message.mti, fields: message.fields };
      const base = {
        service: sandbox.service,
        dependency: sandbox.dependency,
        kind: 'iso8583-stub' as const,
        operation: message.mti,
        path: hide(`${sandbox.host}:${sandbox.port}`),
      };

      let answer: Iso8583Message;
      try {
        answer = await client.send(normalized, { timeoutMs: effectiveTimeout });
      } catch (error) {
        const classified = classifyIso8583Error(error as Error);
        out.push({
          kind: 'iso8583-stub',
          name: message.name,
          check: {
            ...base,
            status: null,
            state: classified.state,
            problems: classified.problems.map(hide),
          },
        });
        continue;
      }

      const violations = answerViolations(spec, normalized, answer);
      const code = answer.fields[39];
      if (violations.length > 0) {
        out.push({
          kind: 'iso8583-stub',
          name: message.name,
          check: {
            ...base,
            status: code ?? answer.mti,
            state: 'drift',
            problems: violations.map(hide),
          },
        });
        continue;
      }

      if (message.responseCode !== undefined) {
        if (code !== message.responseCode) {
          out.push({
            kind: 'iso8583-stub',
            name: message.name,
            check: {
              ...base,
              status: code ?? answer.mti,
              state: 'refused',
              problems: [
                `answered response code "${code ?? '(none)'}", not "${message.responseCode}" the message asks for: nothing was compared`,
              ],
            },
          });
          continue;
        }
      } else if (code !== undefined && ISO8583_REFUSAL_CODES.has(code)) {
        out.push({
          kind: 'iso8583-stub',
          name: message.name,
          check: {
            ...base,
            status: code,
            state: 'refused',
            problems: [
              `answered refusal response code "${code}" (not named on the message): nothing was compared (check the sandbox host or name responseCode: "${code}")`,
            ],
          },
        });
        continue;
      }

      out.push({
        kind: 'iso8583-stub',
        name: message.name,
        check: { ...base, status: code ?? answer.mti, state: 'ok', problems: [] },
        iso8583: { request: normalized, answer },
      });
    }
  } finally {
    await client.close().catch(() => undefined);
  }
  return out;
}

async function connectPinnedSftp(
  url: string,
  hostKey: string,
  timeoutMs: number,
): Promise<{ client: Client; sftp: SFTPWrapper }> {
  const { host, port, username, password } = parseSftpUrl(url, 'sftp sandbox');
  return new Promise((resolveConn, rejectConn) => {
    const client = new Client();
    let presented: string | undefined;
    client.on('error', (error: Error) => {
      const reason =
        presented !== undefined && presented !== hostKey
          ? `the server presented host key ${presented} but hostKey says ${hostKey}`
          : error.message;
      rejectConn(new Error(`cannot reach ${username}@${host}:${port} over SFTP: ${reason}`));
    });
    client.on('ready', () => {
      client.sftp((error, sftp) => {
        if (error) {
          client.end();
          rejectConn(new Error(`the SFTP session did not start: ${error.message}`));
          return;
        }
        resolveConn({ client, sftp });
      });
    });
    client.connect({
      host,
      port,
      username,
      password,
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => {
        presented = fingerprint(key);
        return presented === hostKey;
      },
    });
  });
}

function sftpCall<T>(
  sftp: SFTPWrapper,
  run: (sftp: SFTPWrapper, done: (error: Error | null | undefined, value?: T) => void) => void,
): Promise<T> {
  return new Promise<T>((res, rej) => {
    run(sftp, (error, value) => (error ? rej(error) : res(value as T)));
  });
}

async function probeSftp(sandbox: SftpSandbox, timeoutMs: number): Promise<CapturedExchange[]> {
  const format = await loadFormatChecked(sandbox.contract);
  const hide = (text: string) => redact(text, sandbox.secrets);
  const base = {
    service: sandbox.service,
    dependency: sandbox.dependency,
    kind: 'sftp' as const,
    operation: sandbox.folder,
    path: hide(`${sandbox.folder}/${sandbox.files}`),
  };

  let conn: { client: Client; sftp: SFTPWrapper };
  try {
    conn = await connectPinnedSftp(sandbox.url, sandbox.hostKey, timeoutMs);
  } catch (error) {
    return [
      {
        kind: 'sftp',
        name: sandbox.name,
        check: { ...base, status: null, state: 'unreachable', problems: [hide((error as Error).message)] },
      },
    ];
  }

  try {
    const entries = await sftpCall<FileEntryWithStats[]>(conn.sftp, (s, done) => s.readdir(sandbox.folder, done));
    const matches = globMatcher(sandbox.files);
    const candidates = entries
      .filter((entry) => entry.attrs.isFile() && !entry.filename.startsWith('.') && matches(entry.filename))
      .sort((a, b) => b.attrs.mtime - a.attrs.mtime || b.filename.localeCompare(a.filename));

    if (candidates.length === 0) {
      return [
        {
          kind: 'sftp',
          name: sandbox.name,
          check: {
            ...base,
            status: null,
            state: 'refused',
            problems: [hide(`no file matching "${sandbox.files}" in folder "${sandbox.folder}": nothing was compared`)],
          },
        },
      ];
    }

    const newest = candidates[0];
    const remotePath = `${sandbox.folder}/${newest.filename}`;
    if (newest.attrs.size > MAX_SFTP_FILE_BYTES) {
      return [
        {
          kind: 'sftp',
          name: sandbox.name,
          check: {
            ...base,
            path: hide(remotePath),
            status: null,
            state: 'unreachable',
            problems: [hide(`${remotePath} is ${newest.attrs.size} bytes (exceeds ${MAX_SFTP_FILE_BYTES} byte limit)`)],
          },
        },
      ];
    }
    const bytes = await sftpCall<Buffer>(conn.sftp, (s, done) => s.readFile(remotePath, done));
    const errors = await validateFile(format, bytes);
    if (errors.length > 0) {
      return [
        {
          kind: 'sftp',
          name: sandbox.name,
          check: {
            ...base,
            path: hide(remotePath),
            status: null,
            state: 'drift',
            problems: errors.map((e) => hide(e.line > 0 ? `line ${e.line}: ${e.reason}` : e.reason)),
          },
        },
      ];
    }

    return [
      {
        kind: 'sftp',
        name: sandbox.name,
        check: { ...base, path: hide(remotePath), status: null, state: 'ok', problems: [] },
        sftp: { folder: sandbox.folder, file: newest.filename, bytes },
      },
    ];
  } catch (error) {
    return [
      {
        kind: 'sftp',
        name: sandbox.name,
        check: { ...base, status: null, state: 'unreachable', problems: [hide((error as Error).message)] },
      },
    ];
  } finally {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 2000);
      conn.client.once('close', () => {
        clearTimeout(timer);
        done();
      });
      conn.client.end();
    });
  }
}

/** Runs every request/message/file probe of a sandbox, returning checks plus captured valid exchanges for `record`. */
export async function probeSandbox(sandbox: Sandbox, timeoutMs = 15_000): Promise<CapturedExchange[]> {
  switch (sandbox.kind) {
    case 'http-stub':
      return probeHttp(sandbox, timeoutMs);
    case 'soap-stub':
      return probeSoap(sandbox, timeoutMs);
    case 'iso8583-stub':
      return probeIso8583(sandbox, timeoutMs);
    case 'sftp':
      return probeSftp(sandbox, timeoutMs);
  }
}

export async function checkSandbox(sandbox: Sandbox, timeoutMs = 15_000): Promise<DriftCheck[]> {
  return (await probeSandbox(sandbox, timeoutMs)).map((entry) => entry.check);
}

export interface DriftOptions {
  service?: string;
  env: string;
  dependency?: string;
  timeoutMs?: number;
}

export async function drift(project: ProjectConfig, options: DriftOptions): Promise<Result> {
  const out = join(project.reportsDir, DRIFT_FILE);
  rmSync(out, { force: true });
  const services = options.service ? [options.service] : listServices(project.root);
  const sandboxes: Sandbox[] = [];
  try {
    for (const service of services) {
      const dir = join(project.servicesDir, service);
      const file = join(dir, 'service.yaml');
      if (!existsSync(file)) throw new UsageError(`Unknown service "${service}": no ${file}`);
      const yaml: unknown = parse(readFileSync(file, 'utf8'));
      // Across all services, one without this environment simply has nothing to compare; a named one must have it.
      const environments = isRecord(yaml) ? yaml.environments : undefined;
      if (!options.service && !(isRecord(environments) && isRecord(environments[options.env]))) continue;
      sandboxes.push(...sandboxesOf(yaml, service, options.env, dir, options.dependency));
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    // A sandbox secret that is not set: nothing can be asked, which is never a pass.
    return { command: 'drift', ok: false, exitCode: EXIT.notReady, summary: (error as Error).message, next: [] };
  }
  if (sandboxes.length === 0)
    throw new UsageError(
      `No dependency of environment "${options.env}" declares a sandbox (dependencies.<name>.sandbox), so nothing can be compared`,
    );

  const allSecrets = [...new Set(sandboxes.flatMap((s) => s.secrets))];
  const hideAll = (text: string) => redact(text, allSecrets);
  const checks = (await Promise.all(sandboxes.map((s) => checkSandbox(s, options.timeoutMs)))).flat().map((c) => ({
    ...c,
    path: hideAll(c.path),
    status: typeof c.status === 'string' ? hideAll(c.status) : c.status,
    problems: c.problems.map(hideAll),
  }));
  const drifted = checks.filter((c) => c.state === 'drift');
  const unreachable = checks.filter((c) => c.state === 'unreachable' || c.state === 'refused');
  const exitCode = drifted.length > 0 ? EXIT.failed : unreachable.length > 0 ? EXIT.notReady : EXIT.ok;
  const report = {
    schema: 'vgate.drift/1',
    environment: options.env,
    checkedAt: new Date().toISOString(),
    result: drifted.length > 0 ? 'drift' : unreachable.length > 0 ? 'unreachable' : 'ok',
    checks,
  };
  mkdirSync(project.reportsDir, { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  const label = (c: DriftCheck) =>
    `${c.service}/${c.dependency} ${c.operation} (${c.path})${c.status === null ? '' : ` -> ${c.status}`}`;
  const rawSummary =
    drifted.length > 0
      ? `DRIFT: ${drifted.length} of ${checks.length} sandbox answers no longer match the vendored contract (${drifted.map((c) => `${c.dependency} ${c.operation}`).join(', ')})`
      : unreachable.length > 0
        ? `NOT CHECKED: ${unreachable.length} of ${checks.length} sandbox calls got no usable answer (${unreachable.map((c) => `${c.dependency} ${c.operation}${c.status === null ? '' : ` -> ${c.status}`}`).join(', ')}); nothing drifted among the rest`
        : `No drift: ${checks.length} sandbox answer${checks.length === 1 ? '' : 's'} match the vendored contracts`;
  return {
    command: 'drift',
    ok: exitCode === EXIT.ok,
    exitCode,
    summary: hideAll(rawSummary),
    data: report,
    next:
      drifted.length > 0
        ? [
            `update the vendored contract from the provider's (then ${CLI} gate: stubs and tests follow it), or ask the provider why it changed`,
          ]
        : unreachable.length > 0
          ? ['check the sandbox URL and credentials (service.yaml sandbox, the ${VAR}s it names)']
          : [],
    text: [
      ...checks.flatMap((c) => [
        hideAll(`${c.state.padEnd(11)} ${label(c)}`),
        ...c.problems.map((p) => `            ${hideAll(p)}`),
      ]),
      `Report: ${join(project.reportsDir, DRIFT_FILE)}`,
    ],
  };
}
