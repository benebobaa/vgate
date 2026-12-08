/**
 * SOAP 1.1 and 1.2 envelopes, headers, faults, request parsing and HTTP header helpers.
 */
import type { Document, Element, Node } from '@xmldom/xmldom';
import { childElements, parseXml, serializeXml, textOf } from '../xml/xml.ts';
import type { SoapVersion } from './wsdl.ts';

export const SOAP_1_1_ENVELOPE_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
export const SOAP_1_2_ENVELOPE_NS = 'http://www.w3.org/2003/05/soap-envelope';
export const SOAP_1_1_CONTENT_TYPE = 'text/xml; charset=utf-8';
export const SOAP_1_2_CONTENT_TYPE = 'application/soap+xml; charset=utf-8';

export const SOAP_1_1_FAULT_CODES = [
  'soap:Client',
  'soap:Server',
  'soap:VersionMismatch',
  'soap:MustUnderstand',
] as const;

export const SOAP_1_2_FAULT_CODES = [
  'soap:Sender',
  'soap:Receiver',
  'soap:VersionMismatch',
  'soap:MustUnderstand',
  'soap:DataEncodingUnknown',
] as const;

export interface BuildFaultOptions {
  /** Well-formed XML of the documented fault detail element. */
  detailXml: string;
  /** SOAP 1.1 `faultcode` (default `soap:Server`) or SOAP 1.2 `Code/Value` (default `soap:Receiver`). */
  code?: string;
  /** SOAP 1.1 `faultstring` or SOAP 1.2 `Reason/Text` (default `SOAP Fault`). */
  reason?: string;
}

export interface ParsedSoapHeader {
  element: Element;
  xml: string;
}

export interface ParsedSoapFault {
  code: string;
  reason: string;
  detail?: Element;
  detailXml?: string;
  /** Every element child of `<detail>` / `<soap:Detail>`, in document order (empty when detail is absent or empty). */
  detailElements: Element[];
}

export type ParsedSoapEnvelope =
  | {
      version: SoapVersion;
      kind: 'payload';
      document: Document;
      headers: ParsedSoapHeader[];
      payload: Element;
      payloadXml: string;
    }
  | {
      version: SoapVersion;
      kind: 'fault';
      document: Document;
      headers: ParsedSoapHeader[];
      fault: ParsedSoapFault;
    };

export interface ParsedSoapRequest {
  version: SoapVersion;
  document: Document;
  headers: ParsedSoapHeader[];
  payload: Element;
  payloadXml: string;
}

export function soapEnvelopeNamespace(version: SoapVersion): string {
  return version === '1.2' ? SOAP_1_2_ENVELOPE_NS : SOAP_1_1_ENVELOPE_NS;
}

export function validFaultCodes(version: SoapVersion): readonly string[] {
  return version === '1.2' ? SOAP_1_2_FAULT_CODES : SOAP_1_1_FAULT_CODES;
}

export function defaultFaultCode(version: SoapVersion): string {
  return version === '1.2' ? 'soap:Receiver' : 'soap:Server';
}

export function isValidFaultCode(version: SoapVersion, code: string): boolean {
  return validFaultCodes(version).includes(code);
}

export function soapContentType(version: SoapVersion, action?: string): string {
  if (version === '1.1') return SOAP_1_1_CONTENT_TYPE;
  return action ? `${SOAP_1_2_CONTENT_TYPE}; action="${action}"` : SOAP_1_2_CONTENT_TYPE;
}

export function soapRequestHeaders(version: SoapVersion, soapAction: string): Record<string, string> {
  if (version === '1.1') {
    return {
      'Content-Type': SOAP_1_1_CONTENT_TYPE,
      SOAPAction: `"${soapAction}"`,
    };
  }
  return { 'Content-Type': soapContentType('1.2', soapAction) };
}

export function soapResponseHeaders(version: SoapVersion): Record<string, string> {
  return { 'Content-Type': soapContentType(version) };
}

/** HTTP status for a SOAP response: 200 for normal payload, 400 for SOAP 1.2 Sender fault, 500 for all other faults. */
export function soapResponseStatus(isFault: boolean, version?: SoapVersion, faultCode?: string): number {
  if (!isFault) return 200;
  if (version === '1.2' && faultCode === 'soap:Sender') return 400;
  return 500;
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

/** Clones an element and copies all in-scope ancestor namespace declarations (including default xmlns) so it validates standalone. */
export function extractStandaloneElement(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  let ancestorDefaultNs: string | undefined;
  let current: Node | null = element.parentNode;
  while (current && current.nodeType === 1) {
    const el = current as Element;
    for (let i = 0; i < el.attributes.length; i += 1) {
      const attr = el.attributes.item(i);
      if (!attr) continue;
      if (attr.name.startsWith('xmlns:') && !clone.hasAttribute(attr.name)) {
        clone.setAttributeNS(XMLNS_NS, attr.name, attr.value);
      } else if (attr.name === 'xmlns' && ancestorDefaultNs === undefined) {
        ancestorDefaultNs = attr.value;
      }
    }
    current = el.parentNode;
  }
  if (!clone.hasAttribute('xmlns') && ancestorDefaultNs) {
    clone.setAttributeNS(XMLNS_NS, 'xmlns', ancestorDefaultNs);
  }
  return serializeXml(clone);
}

/** Builds a SOAP 1.1 or 1.2 envelope wrapping optional Header elements and a single Body payload element. */
export function buildEnvelope(version: SoapVersion, payloadXml: string, headerXmls: string[] = []): string {
  const payloadDoc = parseXml(payloadXml, 'SOAP payload');
  const body = serializeXml(payloadDoc.documentElement!);
  const ns = soapEnvelopeNamespace(version);
  const headerBlock =
    headerXmls.length > 0
      ? `<soap:Header>${headerXmls.map((h, i) => serializeXml(parseXml(h, `SOAP header[${i}]`).documentElement!)).join('')}</soap:Header>`
      : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${ns}">${headerBlock}<soap:Body>${body}</soap:Body></soap:Envelope>`
  );
}

/** Builds a SOAP 1.1 or 1.2 Fault envelope whose detail holds the documented fault element. */
export function buildFaultEnvelope(version: SoapVersion, options: BuildFaultOptions): string {
  const rawCode = options.code ?? defaultFaultCode(version);
  if (!isValidFaultCode(version, rawCode)) {
    throw new Error(
      `Invalid SOAP ${version} fault code "${rawCode}" (expected one of: ${validFaultCodes(version).join(', ')})`,
    );
  }
  const detailDoc = parseXml(options.detailXml, 'SOAP fault detail');
  const detail = serializeXml(detailDoc.documentElement!);
  const ns = soapEnvelopeNamespace(version);
  const reason = escapeXmlText(options.reason ?? 'SOAP Fault');
  const code = escapeXmlText(rawCode);

  if (version === '1.1') {
    return (
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<soap:Envelope xmlns:soap="${ns}"><soap:Body>` +
      `<soap:Fault><faultcode>${code}</faultcode><faultstring>${reason}</faultstring><detail>${detail}</detail></soap:Fault>` +
      `</soap:Body></soap:Envelope>`
    );
  }

  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${ns}"><soap:Body>` +
    `<soap:Fault>` +
    `<soap:Code><soap:Value>${code}</soap:Value></soap:Code>` +
    `<soap:Reason><soap:Text xml:lang="en">${reason}</soap:Text></soap:Reason>` +
    `<soap:Detail>${detail}</soap:Detail>` +
    `</soap:Fault>` +
    `</soap:Body></soap:Envelope>`
  );
}

function findChild(parent: Element, namespace: string, localName: string): Element | undefined {
  return childElements(parent).find((el) => (el.namespaceURI ?? '') === namespace && el.localName === localName);
}

function parseFaultElement(version: SoapVersion, faultEl: Element): ParsedSoapFault {
  if (version === '1.1') {
    const codeEl = findChild(faultEl, '', 'faultcode');
    const reasonEl = findChild(faultEl, '', 'faultstring');
    if (!codeEl || !reasonEl) {
      throw new Error('SOAP 1.1 Fault is missing required <faultcode> or <faultstring>');
    }
    const detailContainer = findChild(faultEl, '', 'detail');
    const detailChildren = detailContainer ? childElements(detailContainer) : [];
    const detail = detailChildren[0];
    return {
      code: textOf(codeEl).trim(),
      reason: textOf(reasonEl),
      detail,
      detailXml: detail ? extractStandaloneElement(detail) : undefined,
      detailElements: detailChildren,
    };
  }

  const codeEl = findChild(faultEl, SOAP_1_2_ENVELOPE_NS, 'Code');
  const valueEl = codeEl ? findChild(codeEl, SOAP_1_2_ENVELOPE_NS, 'Value') : undefined;
  const reasonEl = findChild(faultEl, SOAP_1_2_ENVELOPE_NS, 'Reason');
  const textEl = reasonEl ? findChild(reasonEl, SOAP_1_2_ENVELOPE_NS, 'Text') : undefined;
  if (!valueEl || !textEl) {
    throw new Error('SOAP 1.2 Fault is missing required <Code><Value> or <Reason><Text>');
  }
  const detailContainer = findChild(faultEl, SOAP_1_2_ENVELOPE_NS, 'Detail');
  const detailChildren = detailContainer ? childElements(detailContainer) : [];
  const detail = detailChildren[0];
  return {
    code: textOf(valueEl).trim(),
    reason: textOf(textEl),
    detail,
    detailXml: detail ? extractStandaloneElement(detail) : undefined,
    detailElements: detailChildren,
  };
}

/**
 * Parses a SOAP 1.1 or 1.2 envelope (payload or Fault), enforcing strict Envelope structure: optional Header (at most
 * one, first) followed by exactly one Body and nothing after.
 */
export function parseEnvelope(xml: string, expectedVersion?: SoapVersion): ParsedSoapEnvelope {
  const doc = parseXml(xml, 'SOAP envelope');
  const root = doc.documentElement!;
  let version: SoapVersion;
  if (root.localName === 'Envelope' && root.namespaceURI === SOAP_1_1_ENVELOPE_NS) {
    version = '1.1';
  } else if (root.localName === 'Envelope' && root.namespaceURI === SOAP_1_2_ENVELOPE_NS) {
    version = '1.2';
  } else {
    throw new Error(
      `Expected SOAP 1.1 or 1.2 Envelope root element, got {${root.namespaceURI ?? ''}}${root.localName}`,
    );
  }
  if (expectedVersion && version !== expectedVersion) {
    throw new Error(`Expected SOAP ${expectedVersion} envelope, got SOAP ${version}`);
  }
  const soapNs = soapEnvelopeNamespace(version);
  const envChildren = childElements(root);
  const isSoapEl = (el: Element, localName: string) => el.namespaceURI === soapNs && el.localName === localName;

  let headerEl: Element | undefined;
  let bodyEl: Element;
  if (envChildren.length === 1 && isSoapEl(envChildren[0], 'Body')) {
    bodyEl = envChildren[0];
  } else if (envChildren.length === 2 && isSoapEl(envChildren[0], 'Header') && isSoapEl(envChildren[1], 'Body')) {
    headerEl = envChildren[0];
    bodyEl = envChildren[1];
  } else {
    const found =
      envChildren.map((el) => `{${el.namespaceURI ?? ''}}${el.localName ?? el.tagName}`).join(', ') || 'none';
    throw new Error(
      `SOAP ${version} Envelope must contain an optional Header followed by exactly one Body (found: ${found})`,
    );
  }

  const headers: ParsedSoapHeader[] = headerEl
    ? childElements(headerEl).map((element) => ({ element, xml: extractStandaloneElement(element) }))
    : [];

  const children = childElements(bodyEl);
  if (children.length !== 1) {
    throw new Error(`SOAP ${version} Body must contain exactly one payload element (found ${children.length})`);
  }
  const [payload] = children;
  if (payload.namespaceURI === soapNs && payload.localName === 'Fault') {
    return { version, kind: 'fault', document: doc, headers, fault: parseFaultElement(version, payload) };
  }
  return {
    version,
    kind: 'payload',
    document: doc,
    headers,
    payload,
    payloadXml: extractStandaloneElement(payload),
  };
}

/** Parses an incoming SOAP request envelope and returns its headers, payload element and standalone XML. */
export function parseRequestEnvelope(xml: string, expectedVersion?: SoapVersion): ParsedSoapRequest {
  const parsed = parseEnvelope(xml, expectedVersion);
  if (parsed.kind === 'fault') {
    throw new Error(
      `SOAP request contains a Fault (${parsed.fault.code}: ${parsed.fault.reason}) instead of a request payload`,
    );
  }
  return {
    version: parsed.version,
    document: parsed.document,
    headers: parsed.headers,
    payload: parsed.payload,
    payloadXml: parsed.payloadXml,
  };
}

/** Extracts the unquoted SOAPAction header value for SOAP 1.1 (tolerates quoted or unquoted values). */
export function parseSoap11ActionHeader(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Extracts the media type and optional `action` parameter from a Content-Type header. */
export function parseSoap12ContentType(value: string | undefined): { mediaType: string; action?: string } | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(';').map((part) => part.trim());
  const mediaType = (parts[0] ?? '').toLowerCase();
  if (!mediaType) return undefined;
  let action: string | undefined;
  for (const param of parts.slice(1)) {
    const eq = param.indexOf('=');
    if (eq === -1) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key !== 'action') continue;
    let rawVal = param.slice(eq + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1);
    }
    action = rawVal;
  }
  return { mediaType, action };
}
