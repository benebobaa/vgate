/**
 * A SOAP provider replaced by WireMock, held to its WSDL and XSDs in both directions (docs/legacy.md, "SOAP"):
 * - `stub()` refuses an unknown operation, an empty or invalid match, a response body whose root is not the
 *   operation's output element or that breaks the XSD, missing/undeclared/invalid output headers, an undocumented
 *   fault, an invalid fault code, or a fault detail that is not the fault's element or breaks the XSD.
 * - `calls()` requires a non-empty `match`, fetches the endpoint's recorded requests from WireMock, filters them
 *   locally with `xmlMatches` (never WireMock's journal search, avoiding its body-hash collision), and validates every
 *   matching request against the operation's SOAP version, Content-Type, SOAPAction, declared input headers, input
 *   element QName and XSD.
 * - `cleanup()` removes every WireMock mapping this instance created and then verifies every created stub's matching
 *   requests against the contract, so a test that only stubs still fails if the service sent an invalid request.
 */
import type { Element } from '@xmldom/xmldom';
import type { ProviderRow } from '../deps/coverage.ts';
import type { SoapStubDependency } from '../deps/legacy-config.ts';
import { loadRecording } from '../deps/recordings.ts';
import { StubViolation, type StubRecord } from '../deps/stubs.ts';
import { frameworkFetch } from '../http/write-guard.ts';
import { parseLocalPath, parseXml, validateXsd, xmlBodyPatterns, xmlMatches, xpathLiteral } from '../xml/xml.ts';
import {
  buildEnvelope,
  buildFaultEnvelope,
  defaultFaultCode,
  isValidFaultCode,
  parseRequestEnvelope,
  parseSoap11ActionHeader,
  parseSoap12ContentType,
  soapEnvelopeNamespace,
  soapResponseHeaders,
  soapResponseStatus,
  validFaultCodes,
  type ParsedSoapHeader,
} from './envelope.ts';
import { formatQName, qnameEquals, WsdlContract, type QName, type WsdlOperation } from './wsdl.ts';

export { StubViolation };

/** Local-name path -> exact non-empty value the request must carry there, e.g. `{ 'ScreenCustomerRequest/customerId': id }`. */
export type SoapMatch = Record<string, string | number | boolean>;

export interface SoapFaultSpec {
  /** Fault name as declared on the WSDL operation. */
  name: string;
  /** Well-formed XML of the documented fault detail element. */
  detail: string;
  /** Optional faultcode (SOAP 1.1) or Code/Value (SOAP 1.2), validated per SOAP version. */
  code?: string;
  /** Optional faultstring (SOAP 1.1) or Reason/Text (SOAP 1.2); defaults to `name`. */
  reason?: string;
}

export interface SoapBodyStubSpec {
  operation: string;
  match: SoapMatch;
  body: string;
  /** Required when the operation declares literal output `<soap:header>`s; each must match a declared header and XSD. */
  headers?: string[];
  fault?: never;
  recording?: never;
  delayMs?: number;
}

export interface SoapFaultStubSpec {
  operation: string;
  match: SoapMatch;
  fault: SoapFaultSpec;
  body?: never;
  headers?: never;
  recording?: never;
  delayMs?: number;
}

export interface SoapRecordingStubSpec {
  operation: string;
  match: SoapMatch;
  /** Name of a recorded SOAP sandbox exchange in `<service>/deps/recordings/<dep>/<name>.json`. */
  recording: string;
  body?: never;
  headers?: never;
  fault?: never;
  delayMs?: number;
}

export type SoapStubSpec = SoapBodyStubSpec | SoapFaultStubSpec | SoapRecordingStubSpec;

export interface SoapCallsQuery {
  operation: string;
  /** Required and non-empty so parallel workers never see or validate each other's requests. */
  match: SoapMatch;
}

export interface RecordedSoapCall {
  operation: string;
  url: string;
  headers: Record<string, string>;
  /** Parsed SOAP `<Header>` elements, if any. */
  soapHeaders: ParsedSoapHeader[];
  /** The parsed payload root element inside `<soap:Body>`. */
  payload: Element;
  /** Standalone XML of the payload element (with in-scope namespace declarations). */
  payloadXml: string;
  /** Raw SOAP envelope XML received by WireMock. */
  rawBody: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function elementQName(element: Element): QName {
  return { namespace: element.namespaceURI ?? '', localName: element.localName ?? element.tagName };
}

function matchViolations(match: unknown): string[] {
  if (!isRecord(match)) return ['match must be an object mapping local-name paths to non-empty values'];
  const entries = Object.entries(match);
  if (entries.length === 0) {
    return ['match is empty: a stub or calls() query must match on a value this test made unique'];
  }
  const violations: string[] = [];
  for (const [path, value] of entries) {
    try {
      parseLocalPath(path);
    } catch (error) {
      violations.push((error as Error).message);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      violations.push(`match value for "${path}" must be a string, number or boolean`);
    } else if (String(value) === '') {
      violations.push(`match value for "${path}" must not be empty`);
    }
  }
  return violations;
}

async function safeValidateXsd(xml: string, contract: WsdlContract): Promise<string[]> {
  try {
    return await validateXsd(xml, contract.schemas);
  } catch (error) {
    return [`schema validation failed: ${(error as Error).message}`];
  }
}

async function validateOutputHeaders(
  contract: WsdlContract,
  op: WsdlOperation,
  headers: string[] | undefined,
): Promise<string[]> {
  if (headers !== undefined && !Array.isArray(headers)) {
    return ['headers must be an array of XML strings'];
  }
  const supplied = headers ?? [];
  if (op.outputHeaders.length === 0) {
    if (supplied.length > 0) {
      return [`${op.name} declares no output SOAP headers, but stub supplied ${supplied.length}`];
    }
    return [];
  }
  if (supplied.length === 0) {
    const names = op.outputHeaders.map(formatQName).join(', ');
    return [`${op.name} requires output SOAP header(s) (${names}); supply them in headers: [...]`];
  }

  const violations: string[] = [];
  const declaredKeys = new Set(op.outputHeaders.map(formatQName));
  const suppliedKeys = new Set<string>();

  for (let i = 0; i < supplied.length; i += 1) {
    const raw = supplied[i];
    if (typeof raw !== 'string' || raw.trim() === '') {
      violations.push(`headers[${i}] must be a non-empty XML string`);
      continue;
    }
    let root: Element;
    try {
      root = parseXml(raw, `${op.name} output header[${i}]`).documentElement!;
    } catch (error) {
      violations.push((error as Error).message);
      continue;
    }
    const qname = elementQName(root);
    const key = formatQName(qname);
    if (!declaredKeys.has(key)) {
      violations.push(
        `output SOAP header ${key} is not declared for ${op.name} (declared: ${op.outputHeaders.map(formatQName).join(', ')})`,
      );
      continue;
    }
    suppliedKeys.add(key);
    const xsdErrors = await safeValidateXsd(raw, contract);
    for (const err of xsdErrors) violations.push(`output SOAP header ${key}: ${err}`);
  }

  for (const required of op.outputHeaders) {
    const key = formatQName(required);
    if (!suppliedKeys.has(key)) {
      violations.push(`missing required output SOAP header ${key} for ${op.name}`);
    }
  }
  return violations;
}

/**
 * Why a SOAP stub may not be created, or [] when the WSDL and its XSDs allow it. Pure: the core of the rule that a
 * stub may not lie about the provider.
 */
export async function soapStubViolations(contract: WsdlContract, spec: SoapStubSpec): Promise<string[]> {
  const op = contract.operation(spec.operation);
  if (!op) {
    const documented = [...contract.operations.keys()].join(', ');
    return [
      `"${spec.operation}" is not an operation of WSDL service "${contract.service}" (documented: ${documented})`,
    ];
  }

  const badMatch = matchViolations(spec.match);
  if (badMatch.length > 0) return badMatch;

  if (spec.delayMs !== undefined && (!Number.isFinite(spec.delayMs) || spec.delayMs < 0)) {
    return [`delayMs must be a non-negative finite number (got ${String(spec.delayMs)})`];
  }

  const hasBody = spec.body !== undefined;
  const hasFault = spec.fault !== undefined;
  if (hasBody === hasFault) {
    return [hasBody ? 'specify either body or fault, not both' : 'specify either body or fault'];
  }

  if (spec.body !== undefined) {
    if (typeof spec.body !== 'string' || spec.body.trim() === '') {
      return ['body must be a non-empty XML string'];
    }
    let root: Element;
    try {
      root = parseXml(spec.body, `${op.name} response body`).documentElement!;
    } catch (error) {
      return [(error as Error).message];
    }
    const actual = elementQName(root);
    if (!qnameEquals(actual, op.output)) {
      return [
        `response root element ${formatQName(actual)} does not match ${op.name} output element ${formatQName(op.output)}`,
      ];
    }
    const bodyErrors = await safeValidateXsd(spec.body, contract);
    const headerErrors = await validateOutputHeaders(contract, op, spec.headers);
    return [...bodyErrors, ...headerErrors];
  }

  const faultSpec = spec.fault!;
  if (faultSpec.code !== undefined && !isValidFaultCode(op.soapVersion, faultSpec.code)) {
    return [
      `fault code "${faultSpec.code}" is not valid for SOAP ${op.soapVersion} (expected one of: ${validFaultCodes(op.soapVersion).join(', ')})`,
    ];
  }
  const documentedFault = op.faults.get(faultSpec.name);
  if (!documentedFault) {
    const documented = [...op.faults.keys()].join(', ') || 'none';
    return [`fault "${faultSpec.name}" is not documented for ${op.name} (documented: ${documented})`];
  }
  if (typeof faultSpec.detail !== 'string' || faultSpec.detail.trim() === '') {
    return [`fault "${faultSpec.name}" detail must be a non-empty XML string`];
  }
  let detailRoot: Element;
  try {
    detailRoot = parseXml(faultSpec.detail, `${op.name} fault "${faultSpec.name}" detail`).documentElement!;
  } catch (error) {
    return [(error as Error).message];
  }
  const actualDetail = elementQName(detailRoot);
  if (!qnameEquals(actualDetail, documentedFault.detail)) {
    return [
      `fault "${faultSpec.name}" detail element ${formatQName(actualDetail)} does not match documented detail element ${formatQName(documentedFault.detail)}`,
    ];
  }
  return safeValidateXsd(faultSpec.detail, contract);
}

/** Builds the WireMock `request` matcher for a SOAP operation and local-name match values. */
export function soapWireMockRequest(op: WsdlOperation, match: SoapMatch): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  if (op.soapVersion === '1.1') {
    headers['Content-Type'] = { matches: '(?i:^text/xml)(?:\\s*;.*|\\s*)$' };
    if (op.soapAction !== '') {
      const escaped = escapeRegex(op.soapAction);
      headers.SOAPAction = { matches: `^(?:${escaped}|"${escaped}")$` };
    } else {
      headers.SOAPAction = { matches: '^\\s*(?:""|)\\s*$' };
    }
  } else {
    if (op.soapAction !== '') {
      const escaped = escapeRegex(op.soapAction);
      headers['Content-Type'] = {
        matches: `(?i:^application/soap\\+xml(?:\\s*;.*)?;\\s*action=)(?:${escaped}|"${escaped}")(?:\\s*;.*|\\s*)$`,
      };
    } else {
      headers['Content-Type'] = { matches: '(?i:^application/soap\\+xml)(?:\\s*;.*|\\s*)$' };
    }
  }

  const envNs = soapEnvelopeNamespace(op.soapVersion);
  const envStep = `/*[local-name()='Envelope' and namespace-uri()=${xpathLiteral(envNs)}]`;
  const inputXPath =
    `${envStep}` +
    `/*[local-name()='Body' and namespace-uri()=${xpathLiteral(envNs)}]` +
    `/*[local-name()=${xpathLiteral(op.input.localName)} and namespace-uri()=${xpathLiteral(op.input.namespace)}]`;
  // Non-empty xPathNamespaces enables namespace-aware XML parsing in WireMock so namespace-uri() is populated.
  const xPathNamespaces = { s: envNs };

  const headerXPaths = op.inputHeaders.map((h) => ({
    matchesXPath:
      `${envStep}` +
      `/*[local-name()='Header' and namespace-uri()=${xpathLiteral(envNs)}]` +
      `/*[local-name()=${xpathLiteral(h.localName)} and namespace-uri()=${xpathLiteral(h.namespace)}]`,
    xPathNamespaces,
  }));

  return {
    method: 'POST',
    urlPath: op.path,
    headers,
    bodyPatterns: [{ matchesXPath: inputXPath, xPathNamespaces }, ...headerXPaths, ...xmlBodyPatterns(match)],
  };
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
    else if (Array.isArray(value)) out[key] = value.map(String).join(', ');
  }
  return out;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function checkRequestHeaders(
  op: WsdlOperation,
  headers: Record<string, string>,
): { matches: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const ct = parseSoap12ContentType(headerValue(headers, 'Content-Type'));

  if (op.soapVersion === '1.1') {
    if (!ct || ct.mediaType !== 'text/xml') {
      reasons.push(
        `Content-Type header ${ct ? `"${ct.mediaType}"` : '(missing)'} must be text/xml for SOAP 1.1 operation ${op.name}`,
      );
    }
    const action = parseSoap11ActionHeader(headerValue(headers, 'SOAPAction'));
    if (action === undefined) {
      reasons.push(`SOAPAction header is missing for SOAP 1.1 operation ${op.name}`);
    } else if (action !== op.soapAction) {
      reasons.push(`SOAPAction header "${action}" does not match ${op.name} soapAction "${op.soapAction}"`);
    }
    return { matches: reasons.length === 0, reasons };
  }

  if (!ct || ct.mediaType !== 'application/soap+xml') {
    reasons.push(
      `Content-Type header ${ct ? `"${ct.mediaType}"` : '(missing)'} must be application/soap+xml for SOAP 1.2 operation ${op.name}`,
    );
  } else if (op.soapAction === '') {
    if (ct.action !== undefined && ct.action !== '') {
      reasons.push(`Content-Type action "${ct.action}" does not match empty soapAction of ${op.name}`);
    }
  } else if (ct.action !== op.soapAction) {
    reasons.push(
      `Content-Type action ${ct.action === undefined ? '(missing)' : `"${ct.action}"`} does not match ${op.name} soapAction "${op.soapAction}"`,
    );
  }
  return { matches: reasons.length === 0, reasons };
}

function matchKey(operation: string, match: SoapMatch): string {
  const sorted = Object.entries(match).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([operation, sorted]);
}

export class SoapStub {
  private readonly created: string[] = [];
  private readonly createdSpecs: Array<{ operation: string; match: SoapMatch }> = [];

  constructor(
    readonly name: string,
    readonly dependency: SoapStubDependency,
    readonly contract: WsdlContract,
    private readonly onStub: (record: StubRecord) => void = () => {},
    private readonly fetchFn: typeof fetch = frameworkFetch,
  ) {}

  /** Loads the WSDL (and its XSDs) once; `onStub` receives `{ dependency, operation, status: 'response' | 'fault:<name>' }`. */
  static forDependency(
    name: string,
    dependency: SoapStubDependency,
    onStub: (record: StubRecord) => void = () => {},
  ): SoapStub {
    return new SoapStub(
      name,
      dependency,
      WsdlContract.load(dependency.contract, dependency.service, dependency.port),
      onStub,
    );
  }

  private async admin(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.fetchFn(`${this.dependency.adminUrl}/__admin${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`WireMock ${this.name}: ${init.method ?? 'GET'} ${path} -> ${response.status} ${text}`);
    }
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  /** Answers matching SOAP requests with `spec`; refuses anything the WSDL or its XSDs do not document. */
  async stub(spec: SoapStubSpec, delayMs?: number): Promise<SoapStubHandle> {
    const effectiveDelay = delayMs ?? spec.delayMs;
    let resolved: SoapBodyStubSpec | SoapFaultStubSpec;
    let recordingName: string | undefined;

    if ('recording' in spec && spec.recording !== undefined) {
      const raw = spec as { body?: unknown; fault?: unknown; headers?: unknown };
      if (raw.body !== undefined || raw.fault !== undefined || raw.headers !== undefined) {
        throw new Error(
          `SOAP stub of ${this.name} ${spec.operation}: cannot specify body, fault or headers together with recording "${spec.recording}"`,
        );
      }
      recordingName = spec.recording;
      const recorded = loadRecording(this.dependency.recordings, this.name, 'soap-stub', recordingName);
      if (recorded.request.operation !== spec.operation) {
        throw new StubViolation(
          `Recording "${recordingName}" for ${this.name} is for operation "${recorded.request.operation}", not "${spec.operation}"; re-record with \`vgate record\``,
        );
      }
      resolved =
        recorded.answer.kind === 'fault'
          ? {
              operation: spec.operation,
              match: spec.match,
              fault: {
                name: recorded.answer.name!,
                detail: recorded.answer.body,
                ...(recorded.answer.code !== undefined ? { code: recorded.answer.code } : {}),
                ...(recorded.answer.reason !== undefined ? { reason: recorded.answer.reason } : {}),
              },
              ...(effectiveDelay !== undefined ? { delayMs: effectiveDelay } : {}),
            }
          : {
              operation: spec.operation,
              match: spec.match,
              body: recorded.answer.body,
              ...(recorded.answer.headers !== undefined ? { headers: recorded.answer.headers } : {}),
              ...(effectiveDelay !== undefined ? { delayMs: effectiveDelay } : {}),
            };
    } else {
      resolved = effectiveDelay !== undefined ? { ...spec, delayMs: effectiveDelay } : spec;
    }

    const violations = await soapStubViolations(this.contract, resolved);
    const label = resolved.fault ? `fault:${resolved.fault.name}` : 'response';
    if (violations.length > 0) {
      throw new StubViolation(
        recordingName !== undefined
          ? `Recording "${recordingName}" for ${this.name} ${resolved.operation} -> ${label} no longer matches ` +
              `the provider's contract (${this.dependency.contract}); re-record with \`vgate record\`:\n  ${violations.join('\n  ')}`
          : `SOAP stub of ${this.name} ${resolved.operation} -> ${label} refused: the provider's contract ` +
              `(${this.dependency.contract}) does not allow it:\n  ${violations.join('\n  ')}`,
      );
    }

    const op = this.contract.operation(resolved.operation)!;
    const isFault = resolved.fault !== undefined;
    const faultCode =
      resolved.fault !== undefined ? (resolved.fault.code ?? defaultFaultCode(op.soapVersion)) : undefined;
    const envelopeXml =
      resolved.fault !== undefined
        ? buildFaultEnvelope(op.soapVersion, {
            detailXml: resolved.fault.detail,
            code: faultCode,
            reason: resolved.fault.reason ?? resolved.fault.name,
          })
        : buildEnvelope(op.soapVersion, resolved.body, resolved.headers);

    const response: Record<string, unknown> = {
      status: soapResponseStatus(isFault, op.soapVersion, faultCode),
      headers: soapResponseHeaders(op.soapVersion),
      body: envelopeXml,
    };
    if (effectiveDelay) response.fixedDelayMilliseconds = effectiveDelay;

    const mapping = (await this.admin('/mappings', {
      method: 'POST',
      body: JSON.stringify({
        request: soapWireMockRequest(op, resolved.match),
        response,
        priority: 1,
        metadata: { vgate: { dependency: this.name, operation: op.name } },
      }),
    })) as { id: string };

    this.created.push(mapping.id);
    this.createdSpecs.push({ operation: op.name, match: { ...resolved.match } });
    this.onStub({ dependency: this.name, operation: op.name, status: label });
    return new SoapStubHandle(this, mapping.id, op.name, resolved.match);
  }

  /**
   * The SOAP requests the service sent to `operation` carrying `match` (required, evaluated locally), each held to the
   * operation's SOAP version, Content-Type, SOAPAction, declared input headers, input element QName and XSD.
   */
  async calls(query: SoapCallsQuery): Promise<RecordedSoapCall[]> {
    const op = this.contract.operation(query.operation);
    if (!op) {
      const documented = [...this.contract.operations.keys()].join(', ');
      throw new Error(
        `"${query.operation}" is not an operation of WSDL service "${this.contract.service}" (documented: ${documented})`,
      );
    }
    const bad = matchViolations(query.match);
    if (bad.length > 0) throw new Error(`Invalid calls() match: ${bad.join('; ')}`);

    // Never send body patterns to WireMock's journal search (body-hash collision; docs/dependencies.md).
    const found = (await this.admin('/requests/find', {
      method: 'POST',
      body: JSON.stringify({ method: 'POST', urlPath: op.path }),
    })) as { requests: Array<{ method?: string; url: string; headers?: unknown; body?: string }> };

    const matchValues = Object.values(query.match).map(String);
    const results: RecordedSoapCall[] = [];
    for (const recorded of found.requests) {
      const headers = normalizeHeaders(recorded.headers);
      const rawBody = recorded.body ?? '';
      const headerCheck = checkRequestHeaders(op, headers);

      let rawDoc;
      try {
        rawDoc = parseXml(rawBody, `${this.name} ${op.name} request`);
      } catch (error) {
        if (matchValues.some((v) => rawBody.includes(v))) {
          throw new StubViolation(
            `The service sent ${this.name} a request its contract does not allow: ${op.name}\n  ` +
              `${(error as Error).message}\n  body: ${rawBody}`,
          );
        }
        continue;
      }

      let parsed;
      try {
        parsed = parseRequestEnvelope(rawBody, op.soapVersion);
      } catch (error) {
        if (xmlMatches(rawDoc, query.match)) {
          throw new StubViolation(
            `The service sent ${this.name} a request its contract does not allow: ${op.name}\n  ` +
              `${(error as Error).message}\n  body: ${rawBody}`,
          );
        }
        continue;
      }

      const actual = elementQName(parsed.payload);
      if (actual.localName !== op.input.localName) {
        if (op.soapAction !== '' && headerCheck.matches && xmlMatches(parsed.document, query.match)) {
          throw new StubViolation(
            `The service sent ${this.name} a request its contract does not allow: ${op.name}\n  ` +
              `request root element ${formatQName(actual)} does not match ${op.name} input element ${formatQName(op.input)}\n  ` +
              `body: ${parsed.payloadXml}`,
          );
        }
        continue;
      }

      if (!xmlMatches(parsed.document, query.match)) continue;

      const violations: string[] = [];
      if (!qnameEquals(actual, op.input)) {
        violations.push(
          `request root element ${formatQName(actual)} does not match ${op.name} input element ${formatQName(op.input)}`,
        );
      }
      violations.push(...headerCheck.reasons);

      for (const requiredHeader of op.inputHeaders) {
        const matchingHeaders = parsed.headers.filter((h) => qnameEquals(elementQName(h.element), requiredHeader));
        if (matchingHeaders.length === 0) {
          violations.push(`missing required SOAP header ${formatQName(requiredHeader)} for ${op.name}`);
        } else {
          for (const h of matchingHeaders) {
            const xsdErrors = await safeValidateXsd(h.xml, this.contract);
            for (const err of xsdErrors) violations.push(`SOAP header ${formatQName(requiredHeader)}: ${err}`);
          }
        }
      }

      if (qnameEquals(actual, op.input)) {
        violations.push(...(await safeValidateXsd(parsed.payloadXml, this.contract)));
      }

      if (violations.length > 0) {
        throw new StubViolation(
          `The service sent ${this.name} a request its contract does not allow: ${op.name}\n  ` +
            `${violations.join('\n  ')}\n  body: ${parsed.payloadXml}`,
        );
      }

      results.push({
        operation: op.name,
        url: recorded.url,
        headers,
        soapHeaders: parsed.headers,
        payload: parsed.payload,
        payloadXml: parsed.payloadXml,
        rawBody,
      });
    }
    return results;
  }

  /** Removes one stub this instance created. */
  async remove(id: string): Promise<void> {
    const index = this.created.indexOf(id);
    if (index === -1) throw new Error(`Stub ${id} was not created by this test's ${this.name} SOAP stubs`);
    await this.admin(`/mappings/${id}`, { method: 'DELETE' });
    this.created.splice(index, 1);
  }

  /**
   * Removes every stub this instance created, then checks every request matching those stubs against the contract so
   * tests that only stub still fail if the service sent an invalid request.
   */
  async cleanup(): Promise<void> {
    const ids = this.created.splice(0);
    const specs = this.createdSpecs.splice(0);
    await Promise.all(ids.map((id) => this.admin(`/mappings/${id}`, { method: 'DELETE' }).catch(() => undefined)));

    const seen = new Set<string>();
    const failures: StubViolation[] = [];
    for (const spec of specs) {
      const key = matchKey(spec.operation, spec.match);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await this.calls(spec);
      } catch (error) {
        if (error instanceof StubViolation) failures.push(error);
        else throw error;
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new StubViolation(failures.map((f) => f.message).join('\n'));
    }
  }
}

/** A created SOAP stub: `calls()` returns the requests matching it, and `remove()` stops it from answering. */
export class SoapStubHandle {
  constructor(
    private readonly stub: SoapStub,
    readonly id: string,
    readonly operation: string,
    readonly match: SoapMatch,
  ) {}

  calls(): Promise<RecordedSoapCall[]> {
    return this.stub.calls({ operation: this.operation, match: this.match });
  }

  remove(): Promise<void> {
    return this.stub.remove(this.id);
  }
}

/** One row per documented (operation, answer): `response` and `fault:<name>` for each documented fault. */
export function soapCoverage(name: string, dependency: SoapStubDependency, records: StubRecord[]): ProviderRow[] {
  const contract = WsdlContract.load(dependency.contract, dependency.service, dependency.port);
  const rows: ProviderRow[] = [];
  for (const op of contract.operations.values()) {
    const has = (status: string) =>
      records.some((r) => r.dependency === name && r.operation === op.name && String(r.status) === status);
    rows.push({ dependency: name, operation: op.name, status: 'response', stubbed: has('response') });
    for (const fault of op.faults.values()) {
      const status = `fault:${fault.name}`;
      rows.push({ dependency: name, operation: op.name, status, stubbed: has(status) });
    }
  }
  return rows;
}
