/**
 * WSDL 1.1 contract model for SOAP 1.1 and 1.2 services (document/literal style only).
 *
 * Reads a vendored WSDL, resolves its services, ports, bindings, operations, faults and inline/imported XSDs, and
 * compiles a `framework/xml` `SchemaSet` that libxml2 (`xmllint-wasm`) can validate against for any target namespace
 * referenced by the service. Never fetches remote schemas or WSDLs: any URL `schemaLocation` or `wsdl:import`
 * location, or any path escaping the WSDL's directory, is refused.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Element, Node } from '@xmldom/xmldom';
import { childElements, parseXml, serializeXml, type SchemaSet } from '../xml/xml.ts';

export const WSDL_NS = 'http://schemas.xmlsoap.org/wsdl/';
export const SOAP_1_1_WSDL_NS = 'http://schemas.xmlsoap.org/wsdl/soap/';
export const SOAP_1_2_WSDL_NS = 'http://schemas.xmlsoap.org/wsdl/soap12/';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema';

export type SoapVersion = '1.1' | '1.2';

export interface QName {
  namespace: string;
  localName: string;
}

export interface WsdlFault {
  name: string;
  detail: QName;
}

export interface WsdlOperation {
  name: string;
  soapAction: string;
  /** Endpoint path from the port's `soap:address` / `soap12:address` location. */
  path: string;
  soapVersion: SoapVersion;
  input: QName;
  output: QName;
  /** Declared literal SOAP headers required on requests (`<soap:header>` inside binding `<wsdl:input>`). */
  inputHeaders: QName[];
  /** Declared literal SOAP headers required on responses (`<soap:header>` inside binding `<wsdl:output>`). */
  outputHeaders: QName[];
  faults: Map<string, WsdlFault>;
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export function formatQName(qname: QName): string {
  return qname.namespace ? `{${qname.namespace}}${qname.localName}` : qname.localName;
}

export function qnameEquals(a: QName, b: QName): boolean {
  return a.namespace === b.namespace && a.localName === b.localName;
}

function directChildrenNS(parent: Element, namespace: string, localName: string): Element[] {
  return childElements(parent).filter((el) => el.namespaceURI === namespace && el.localName === localName);
}

function lookupNamespace(element: Element, prefix: string | null): string | undefined {
  const attrName = prefix === null ? 'xmlns' : `xmlns:${prefix}`;
  let current: Node | null = element;
  while (current && current.nodeType === 1) {
    const el = current as Element;
    if (el.hasAttribute(attrName)) return el.getAttribute(attrName) ?? '';
    current = el.parentNode;
  }
  return undefined;
}

function resolveQName(element: Element, raw: string, where: string, fallbackNamespace?: string): QName {
  const value = raw.trim();
  if (!value) throw new Error(`${where}: empty QName`);
  const colon = value.indexOf(':');
  if (colon === -1) {
    const defaultNs = lookupNamespace(element, null);
    return { namespace: defaultNs ?? fallbackNamespace ?? '', localName: value };
  }
  const prefix = value.slice(0, colon);
  const localName = value.slice(colon + 1);
  if (!prefix || !localName || localName.includes(':')) throw new Error(`${where}: invalid QName "${value}"`);
  const namespace = lookupNamespace(element, prefix);
  if (namespace === undefined) throw new Error(`${where}: unbound namespace prefix "${prefix}" in "${value}"`);
  return { namespace, localName };
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function ensureInsideBase(base: string, target: string, origin: string): string {
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${origin}: referenced file ${target} is outside ${base}; vendor every file next to the WSDL`);
  }
  return toPosix(rel);
}

function extractEndpointPath(location: string, where: string): string {
  const trimmed = location.trim();
  if (!trimmed) throw new Error(`${where}: soap address location is empty`);
  if (trimmed.startsWith('/')) {
    const q = trimmed.search(/[?#]/);
    return q === -1 ? trimmed : trimmed.slice(0, q);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new Error(`${where}: soap address location "${trimmed}" is not a valid URL or path`, { cause: error });
  }
  return parsed.pathname || '/';
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

/** Clones an inline `<xs:schema>` and copies any in-scope ancestor `xmlns:*` declarations onto it so it stands alone. */
function cloneStandaloneSchema(schemaEl: Element): Element {
  const clone = schemaEl.cloneNode(true) as Element;
  let current: Node | null = schemaEl.parentNode;
  while (current && current.nodeType === 1) {
    const el = current as Element;
    for (let i = 0; i < el.attributes.length; i += 1) {
      const attr = el.attributes.item(i);
      if (!attr) continue;
      if (attr.name.startsWith('xmlns:') && !clone.hasAttribute(attr.name)) {
        clone.setAttributeNS(XMLNS_NS, attr.name, attr.value);
      }
    }
    current = el.parentNode;
  }
  if (!clone.hasAttribute('xmlns')) {
    const defaultNs = lookupNamespace(schemaEl, null);
    if (defaultNs && defaultNs !== WSDL_NS) clone.setAttributeNS(XMLNS_NS, 'xmlns', defaultNs);
  }
  return clone;
}

interface OwnedElement {
  element: Element;
  targetNamespace: string;
  file: string;
}

interface SchemaCollector {
  base: string;
  files: Map<string, string>;
  /** Top-level schema files (inline, wsdl:import-ed, or xs:import-ed) grouped by targetNamespace ('' for none). */
  topLevelByNamespace: Map<string, Set<string>>;
  /** Inline schemas deferred until all targetNamespaces are known so schemalocation-less xs:imports can be wired. */
  pendingInlines: Array<{ fileName: string; element: Element }>;
  /** All global `<xs:element>` declarations across every loaded schema, keyed by `formatQName`. */
  declaredElements: Set<string>;
  inlineCounter: number;
}

function recordGlobalElements(schemaEl: Element, effectiveTargetNs: string, declared: Set<string>): void {
  for (const child of directChildrenNS(schemaEl, XSD_NS, 'element')) {
    const name = child.getAttribute('name')?.trim();
    if (name) declared.add(formatQName({ namespace: effectiveTargetNs, localName: name }));
  }
}

function addTopLevel(collector: SchemaCollector, targetNamespace: string, fileName: string): void {
  let set = collector.topLevelByNamespace.get(targetNamespace);
  if (!set) {
    set = new Set();
    collector.topLevelByNamespace.set(targetNamespace, set);
  }
  set.add(fileName);
}

function loadExternalSchema(
  collector: SchemaCollector,
  absFile: string,
  origin: string,
  asTopLevel: boolean,
  chameleonNamespace?: string,
): void {
  const rel = ensureInsideBase(collector.base, absFile, origin);
  const alreadyLoaded = collector.files.has(rel);
  const contents = alreadyLoaded ? collector.files.get(rel)! : readFileSync(absFile, 'utf8');
  const doc = parseXml(contents, absFile);
  const root = doc.documentElement!;
  if (root.namespaceURI !== XSD_NS || root.localName !== 'schema') {
    throw new Error(`${absFile}: expected <xs:schema> root element, got ${root.tagName}`);
  }
  const declaredTargetNs = root.getAttribute('targetNamespace') ?? '';
  const effectiveTargetNs = declaredTargetNs || chameleonNamespace || '';
  if (!alreadyLoaded) collector.files.set(rel, contents);
  if (asTopLevel) addTopLevel(collector, declaredTargetNs, rel);
  recordGlobalElements(root, effectiveTargetNs, collector.declaredElements);
  if (alreadyLoaded) return;
  scanSchemaReferences(collector, root, dirname(absFile), absFile, effectiveTargetNs);
}

function scanSchemaReferences(
  collector: SchemaCollector,
  schemaEl: Element,
  currentDir: string,
  origin: string,
  currentTargetNs: string,
): void {
  for (const tag of ['import', 'include', 'redefine'] as const) {
    for (const ref of directChildrenNS(schemaEl, XSD_NS, tag)) {
      const location = ref.getAttribute('schemaLocation')?.trim();
      if (!location) continue;
      if (URL_SCHEME.test(location)) {
        throw new Error(`${origin}: schemaLocation ${location} is a URL; vendor the schema and point to the file`);
      }
      const nextFile = resolve(currentDir, location);
      if (tag === 'import') {
        loadExternalSchema(collector, nextFile, origin, true);
      } else {
        loadExternalSchema(collector, nextFile, origin, false, currentTargetNs);
      }
    }
  }
}

function finalizeSchemaSet(collector: SchemaCollector): SchemaSet {
  // Resolve each targetNamespace to a single entry schema file (an aggregator when multiple files share a namespace).
  const nsEntry = new Map<string, string>();
  let nsAggIndex = 0;
  for (const [ns, files] of collector.topLevelByNamespace.entries()) {
    if (!ns) continue;
    const list = [...files];
    if (list.length === 1) {
      nsEntry.set(ns, list[0]);
    } else {
      const aggName = `__wsdl_ns_${nsAggIndex++}.xsd`;
      const includes = list.map((file) => `  <xs:include schemaLocation="${escapeXmlAttr(file)}"/>`).join('\n');
      const aggXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<xs:schema xmlns:xs="${XSD_NS}" targetNamespace="${escapeXmlAttr(ns)}">\n${includes}\n</xs:schema>\n`;
      collector.files.set(aggName, aggXml);
      nsEntry.set(ns, aggName);
    }
  }

  // Finalize inline schemas, wiring any schemalocation-less <xs:import namespace="..."/> to the sibling schema file.
  for (const { fileName, element } of collector.pendingInlines) {
    const fileDir = dirname(fileName);
    for (const imp of directChildrenNS(element, XSD_NS, 'import')) {
      if (imp.getAttribute('schemaLocation')?.trim()) continue;
      const ns = imp.getAttribute('namespace')?.trim();
      if (!ns) continue;
      const target = nsEntry.get(ns);
      if (target && target !== fileName) {
        const relTarget = fileDir === '.' ? target : toPosix(relative(fileDir, target));
        imp.setAttribute('schemaLocation', relTarget);
      }
    }
    collector.files.set(fileName, serializeXml(element));
  }

  // Build root wrapper schema (no targetNamespace) that imports every namespaced schema and includes no-namespace ones.
  const directives: string[] = [];
  for (const [ns, entry] of nsEntry.entries()) {
    directives.push(`  <xs:import namespace="${escapeXmlAttr(ns)}" schemaLocation="${escapeXmlAttr(entry)}"/>`);
  }
  const noNsFiles = collector.topLevelByNamespace.get('');
  if (noNsFiles) {
    for (const file of noNsFiles) {
      directives.push(`  <xs:include schemaLocation="${escapeXmlAttr(file)}"/>`);
    }
  }
  const rootName = '__wsdl_root.xsd';
  const wrapperXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<xs:schema xmlns:xs="${XSD_NS}">\n${directives.join('\n')}\n</xs:schema>\n`;
  collector.files.set(rootName, wrapperXml);

  return {
    root: join(collector.base, rootName),
    files: [...collector.files].map(([fileName, contents]) => ({ fileName, contents })),
  };
}

interface CollectedWsdl {
  targetNamespace: string;
  messages: Map<string, OwnedElement>;
  portTypes: Map<string, OwnedElement>;
  bindings: Map<string, OwnedElement>;
  services: Array<OwnedElement & { name: string }>;
  schemas: SchemaCollector;
}

function collectWsdl(absFile: string, state: CollectedWsdl, visited: Set<string>, origin: string): void {
  if (visited.has(absFile)) return;
  visited.add(absFile);
  if (absFile !== origin) ensureInsideBase(state.schemas.base, absFile, origin);

  const contents = readFileSync(absFile, 'utf8');
  const doc = parseXml(contents, absFile);
  const root = doc.documentElement!;
  if (root.namespaceURI !== WSDL_NS || root.localName !== 'definitions') {
    throw new Error(`${absFile}: expected <wsdl:definitions> root element, got ${root.tagName}`);
  }
  const targetNamespace = root.getAttribute('targetNamespace') ?? '';
  if (!state.targetNamespace) state.targetNamespace = targetNamespace;
  const dir = dirname(absFile);

  // Follow wsdl:import (may point to another WSDL or directly to an XSD file).
  for (const imp of directChildrenNS(root, WSDL_NS, 'import')) {
    const location = imp.getAttribute('location')?.trim();
    if (!location) throw new Error(`${absFile}: wsdl:import is missing location attribute`);
    if (URL_SCHEME.test(location)) {
      throw new Error(`${absFile}: wsdl:import location ${location} is a URL; vendor the file next to the WSDL`);
    }
    const nextFile = resolve(dir, location);
    ensureInsideBase(state.schemas.base, nextFile, absFile);
    const nextContents = readFileSync(nextFile, 'utf8');
    const nextRoot = parseXml(nextContents, nextFile).documentElement!;
    if (nextRoot.namespaceURI === XSD_NS && nextRoot.localName === 'schema') {
      loadExternalSchema(state.schemas, nextFile, absFile, true);
    } else if (nextRoot.namespaceURI === WSDL_NS && nextRoot.localName === 'definitions') {
      const expectedNs = imp.getAttribute('namespace')?.trim();
      const actualNs = nextRoot.getAttribute('targetNamespace')?.trim();
      if (expectedNs && actualNs && expectedNs !== actualNs) {
        throw new Error(
          `${absFile}: wsdl:import namespace "${expectedNs}" does not match ${nextFile} targetNamespace "${actualNs}"`,
        );
      }
      collectWsdl(nextFile, state, visited, absFile);
    } else {
      throw new Error(`${absFile}: wsdl:import ${nextFile} has unsupported root <${nextRoot.tagName}>`);
    }
  }

  // Collect inline <wsdl:types><xs:schema> blocks.
  for (const types of directChildrenNS(root, WSDL_NS, 'types')) {
    for (const schemaEl of directChildrenNS(types, XSD_NS, 'schema')) {
      const clone = cloneStandaloneSchema(schemaEl);
      const relDir = toPosix(relative(state.schemas.base, dir));
      const fileName = relDir
        ? `${relDir}/__wsdl_inline_${state.schemas.inlineCounter++}.xsd`
        : `__wsdl_inline_${state.schemas.inlineCounter++}.xsd`;
      const schemaTargetNs = clone.getAttribute('targetNamespace') ?? '';
      addTopLevel(state.schemas, schemaTargetNs, fileName);
      recordGlobalElements(clone, schemaTargetNs, state.schemas.declaredElements);
      state.schemas.pendingInlines.push({ fileName, element: clone });
      scanSchemaReferences(state.schemas, clone, dir, absFile, schemaTargetNs);
    }
  }

  const register = (tag: 'message' | 'portType' | 'binding', map: Map<string, OwnedElement>) => {
    for (const el of directChildrenNS(root, WSDL_NS, tag)) {
      const name = el.getAttribute('name')?.trim();
      if (!name) throw new Error(`${absFile}: <wsdl:${tag}> is missing name attribute`);
      map.set(formatQName({ namespace: targetNamespace, localName: name }), {
        element: el,
        targetNamespace,
        file: absFile,
      });
    }
  };
  register('message', state.messages);
  register('portType', state.portTypes);
  register('binding', state.bindings);

  for (const el of directChildrenNS(root, WSDL_NS, 'service')) {
    const name = el.getAttribute('name')?.trim();
    if (!name) throw new Error(`${absFile}: <wsdl:service> is missing name attribute`);
    state.services.push({ name, element: el, targetNamespace, file: absFile });
  }
}

function extractPartElement(part: Element, messageRef: QName, where: string): QName {
  const partName = part.getAttribute('name') ?? '(unnamed)';
  if (part.getAttribute('type')?.trim()) {
    throw new Error(
      `${where}: message ${formatQName(messageRef)} part "${partName}" uses type=; document/literal requires element=`,
    );
  }
  const elementAttr = part.getAttribute('element')?.trim();
  if (!elementAttr) {
    throw new Error(
      `${where}: message ${formatQName(messageRef)} part "${partName}" is missing element=; document/literal requires element=`,
    );
  }
  return resolveQName(part, elementAttr, `${where} part "${partName}"`);
}

function extractMessageElement(messageRef: QName, messages: Map<string, OwnedElement>, where: string): QName {
  const owned = messages.get(formatQName(messageRef));
  if (!owned) throw new Error(`${where}: references unknown wsdl:message ${formatQName(messageRef)}`);
  const parts = directChildrenNS(owned.element, WSDL_NS, 'part');
  if (parts.length !== 1) {
    throw new Error(
      `${where}: message ${formatQName(messageRef)} has ${parts.length} parts; document/literal requires exactly one part with element=`,
    );
  }
  return extractPartElement(parts[0], messageRef, where);
}

function checkLiteralBody(parent: Element, soapNs: string, tag: 'body' | 'fault', where: string): void {
  const elements = directChildrenNS(parent, soapNs, tag);
  if (elements.length === 0) {
    throw new Error(`${where}: missing <soap:${tag}> element in binding`);
  }
  for (const el of elements) {
    const use = el.getAttribute('use')?.trim();
    if (use !== 'literal') {
      throw new Error(
        `${where}: <soap:${tag}> has use="${use ?? ''}"; only document/literal (use="literal") is supported`,
      );
    }
  }
}

function extractHeaderElements(
  parent: Element,
  soapNs: string,
  messages: Map<string, OwnedElement>,
  fallbackNamespace: string,
  where: string,
): QName[] {
  const result: QName[] = [];
  for (const header of directChildrenNS(parent, soapNs, 'header')) {
    const use = header.getAttribute('use')?.trim();
    if (use !== 'literal') {
      throw new Error(
        `${where}: <soap:header> has use="${use ?? ''}"; only document/literal (use="literal") is supported`,
      );
    }
    const msgAttr = header.getAttribute('message')?.trim();
    const partName = header.getAttribute('part')?.trim();
    if (!msgAttr || !partName) {
      throw new Error(`${where}: <soap:header> must declare both message and part attributes`);
    }
    const msgRef = resolveQName(header, msgAttr, `${where} <soap:header>`, fallbackNamespace);
    const owned = messages.get(formatQName(msgRef));
    if (!owned) throw new Error(`${where}: <soap:header> references unknown wsdl:message ${formatQName(msgRef)}`);
    const part = directChildrenNS(owned.element, WSDL_NS, 'part').find(
      (p) => p.getAttribute('name')?.trim() === partName,
    );
    if (!part) {
      throw new Error(
        `${where}: <soap:header> references unknown part "${partName}" in message ${formatQName(msgRef)}`,
      );
    }
    for (const hf of directChildrenNS(header, soapNs, 'headerfault')) {
      const hfUse = hf.getAttribute('use')?.trim();
      if (hfUse !== 'literal') {
        throw new Error(`${where}: <soap:headerfault> has use="${hfUse ?? ''}"; only literal is supported`);
      }
    }
    result.push(extractPartElement(part, msgRef, `${where} header`));
  }
  return result;
}

/** A parsed, validated WSDL 1.1 contract for one service and SOAP port. */
export class WsdlContract {
  readonly operations: Map<string, WsdlOperation>;

  constructor(
    readonly path: string,
    readonly targetNamespace: string,
    readonly service: string,
    readonly port: string,
    operations: WsdlOperation[],
    readonly schemas: SchemaSet,
  ) {
    this.operations = new Map(operations.map((op) => [op.name, op]));
  }

  operation(name: string): WsdlOperation | undefined {
    return this.operations.get(name);
  }

  /** Loads a vendored WSDL 1.1 file and validates every operation, message, header, binding and schema reference. */
  static load(wsdlPath: string, service?: string, port?: string): WsdlContract {
    const absPath = resolve(wsdlPath);
    const state: CollectedWsdl = {
      targetNamespace: '',
      messages: new Map(),
      portTypes: new Map(),
      bindings: new Map(),
      services: [],
      schemas: {
        base: dirname(absPath),
        files: new Map(),
        topLevelByNamespace: new Map(),
        pendingInlines: [],
        declaredElements: new Set(),
        inlineCounter: 0,
      },
    };
    collectWsdl(absPath, state, new Set(), absPath);

    if (state.services.length === 0) {
      throw new Error(`WSDL ${wsdlPath} declares no wsdl:service`);
    }
    let chosen: OwnedElement & { name: string };
    if (service !== undefined) {
      const found = state.services.find((s) => s.name === service);
      if (!found) {
        const available = state.services.map((s) => s.name).join(', ');
        throw new Error(`WSDL ${wsdlPath} has no service "${service}" (declared: ${available})`);
      }
      chosen = found;
    } else if (state.services.length === 1) {
      chosen = state.services[0];
    } else {
      const available = state.services.map((s) => s.name).join(', ');
      throw new Error(
        `WSDL ${wsdlPath} declares multiple services (${available}); set service: in the dependency config`,
      );
    }

    const soapPorts: Array<{
      name: string;
      element: Element;
      addrVersion: SoapVersion;
      endpointPath: string;
    }> = [];
    for (const portEl of directChildrenNS(chosen.element, WSDL_NS, 'port')) {
      const portName = portEl.getAttribute('name')?.trim() || '(unnamed)';
      const addr11 = directChildrenNS(portEl, SOAP_1_1_WSDL_NS, 'address');
      const addr12 = directChildrenNS(portEl, SOAP_1_2_WSDL_NS, 'address');
      if (addr11.length + addr12.length === 0) continue; // non-SOAP port
      if (addr11.length + addr12.length > 1) {
        throw new Error(`WSDL service "${chosen.name}" port "${portName}" declares multiple SOAP addresses`);
      }
      const addrVersion: SoapVersion = addr12.length === 1 ? '1.2' : '1.1';
      const addrEl = addr12[0] ?? addr11[0];
      const endpointPath = extractEndpointPath(
        addrEl.getAttribute('location') ?? '',
        `WSDL service "${chosen.name}" port "${portName}"`,
      );
      soapPorts.push({ name: portName, element: portEl, addrVersion, endpointPath });
    }

    if (soapPorts.length === 0) {
      throw new Error(`WSDL service "${chosen.name}" declares no SOAP 1.1 or 1.2 port`);
    }
    const describePorts = () => soapPorts.map((p) => `${p.name} (SOAP ${p.addrVersion})`).join(', ');
    let chosenPort: (typeof soapPorts)[number];
    if (port !== undefined) {
      const found = soapPorts.find((p) => p.name === port);
      if (!found) {
        throw new Error(`WSDL service "${chosen.name}" has no SOAP port "${port}" (declared: ${describePorts()})`);
      }
      chosenPort = found;
    } else if (soapPorts.length === 1) {
      chosenPort = soapPorts[0];
    } else {
      throw new Error(
        `WSDL service "${chosen.name}" declares multiple SOAP ports (${describePorts()}); set port: in the dependency config`,
      );
    }

    const operations: WsdlOperation[] = [];
    const seenOperations = new Set<string>();
    const { name: portName, element: portEl, addrVersion, endpointPath } = chosenPort;

    const bindingAttr = portEl.getAttribute('binding')?.trim();
    if (!bindingAttr) {
      throw new Error(`WSDL service "${chosen.name}" port "${portName}" is missing binding attribute`);
    }
    const bindingQName = resolveQName(
      portEl,
      bindingAttr,
      `WSDL service "${chosen.name}" port "${portName}"`,
      chosen.targetNamespace,
    );
    const bindingOwned = state.bindings.get(formatQName(bindingQName));
    if (!bindingOwned) {
      throw new Error(
        `WSDL service "${chosen.name}" port "${portName}" references unknown binding ${formatQName(bindingQName)}`,
      );
    }

    const b11 = directChildrenNS(bindingOwned.element, SOAP_1_1_WSDL_NS, 'binding');
    const b12 = directChildrenNS(bindingOwned.element, SOAP_1_2_WSDL_NS, 'binding');
    if (b11.length + b12.length !== 1) {
      throw new Error(
        `WSDL binding ${formatQName(bindingQName)} must declare exactly one soap:binding or soap12:binding`,
      );
    }
    const soapVersion: SoapVersion = b12.length === 1 ? '1.2' : '1.1';
    if (soapVersion !== addrVersion) {
      throw new Error(
        `WSDL port "${portName}" uses SOAP ${addrVersion} address with a SOAP ${soapVersion} binding ${formatQName(bindingQName)}`,
      );
    }
    const soapNs = soapVersion === '1.2' ? SOAP_1_2_WSDL_NS : SOAP_1_1_WSDL_NS;
    const soapBindingEl = b12[0] ?? b11[0];
    const bindingStyle = soapBindingEl.getAttribute('style')?.trim() || 'document';

    const portTypeAttr = bindingOwned.element.getAttribute('type')?.trim();
    if (!portTypeAttr) {
      throw new Error(`WSDL binding ${formatQName(bindingQName)} is missing type attribute`);
    }
    const portTypeQName = resolveQName(
      bindingOwned.element,
      portTypeAttr,
      `WSDL binding ${formatQName(bindingQName)}`,
      bindingOwned.targetNamespace,
    );
    const portTypeOwned = state.portTypes.get(formatQName(portTypeQName));
    if (!portTypeOwned) {
      throw new Error(
        `WSDL binding ${formatQName(bindingQName)} references unknown portType ${formatQName(portTypeQName)}`,
      );
    }

    const portTypeOps = new Map<string, Element>();
    for (const ptOp of directChildrenNS(portTypeOwned.element, WSDL_NS, 'operation')) {
      const name = ptOp.getAttribute('name')?.trim();
      if (name) portTypeOps.set(name, ptOp);
    }

    const bindingOps = directChildrenNS(bindingOwned.element, WSDL_NS, 'operation');
    if (bindingOps.length === 0 && bindingStyle !== 'document') {
      throw new Error(
        `WSDL binding ${formatQName(bindingQName)} uses style="${bindingStyle}"; only document/literal is supported`,
      );
    }

    for (const bOp of bindingOps) {
      const opName = bOp.getAttribute('name')?.trim();
      if (!opName) {
        throw new Error(`WSDL binding ${formatQName(bindingQName)} has an operation without a name`);
      }
      const ptOp = portTypeOps.get(opName);
      if (!ptOp) {
        throw new Error(
          `WSDL binding ${formatQName(bindingQName)} operation "${opName}" does not exist in portType ${formatQName(portTypeQName)}`,
        );
      }

      const soapOps = directChildrenNS(bOp, soapNs, 'operation');
      const opStyle = soapOps[0]?.getAttribute('style')?.trim() || bindingStyle;
      if (opStyle !== 'document') {
        throw new Error(`WSDL operation "${opName}" uses style="${opStyle}"; only document/literal is supported`);
      }
      const soapAction = soapOps[0]?.getAttribute('soapAction') ?? '';

      const bInputs = directChildrenNS(bOp, WSDL_NS, 'input');
      const bOutputs = directChildrenNS(bOp, WSDL_NS, 'output');
      if (bInputs.length !== 1 || bOutputs.length !== 1) {
        throw new Error(`WSDL operation "${opName}" in binding must have exactly one input and one output`);
      }
      checkLiteralBody(bInputs[0], soapNs, 'body', `WSDL operation "${opName}" input`);
      checkLiteralBody(bOutputs[0], soapNs, 'body', `WSDL operation "${opName}" output`);
      const inputHeaders = extractHeaderElements(
        bInputs[0],
        soapNs,
        state.messages,
        bindingOwned.targetNamespace,
        `WSDL operation "${opName}" input`,
      );
      const outputHeaders = extractHeaderElements(
        bOutputs[0],
        soapNs,
        state.messages,
        bindingOwned.targetNamespace,
        `WSDL operation "${opName}" output`,
      );

      const ptInputs = directChildrenNS(ptOp, WSDL_NS, 'input');
      const ptOutputs = directChildrenNS(ptOp, WSDL_NS, 'output');
      if (ptInputs.length !== 1 || ptOutputs.length !== 1) {
        throw new Error(`WSDL operation "${opName}" in portType must have exactly one input and one output`);
      }
      const inMsgAttr = ptInputs[0].getAttribute('message')?.trim();
      const outMsgAttr = ptOutputs[0].getAttribute('message')?.trim();
      if (!inMsgAttr || !outMsgAttr) {
        throw new Error(`WSDL operation "${opName}" input/output is missing message attribute`);
      }
      const input = extractMessageElement(
        resolveQName(ptInputs[0], inMsgAttr, `WSDL operation "${opName}" input`, portTypeOwned.targetNamespace),
        state.messages,
        `WSDL operation "${opName}" input`,
      );
      const output = extractMessageElement(
        resolveQName(ptOutputs[0], outMsgAttr, `WSDL operation "${opName}" output`, portTypeOwned.targetNamespace),
        state.messages,
        `WSDL operation "${opName}" output`,
      );

      const bFaults = new Map<string, Element>();
      for (const bf of directChildrenNS(bOp, WSDL_NS, 'fault')) {
        const fname = bf.getAttribute('name')?.trim();
        if (!fname) throw new Error(`WSDL operation "${opName}" has a binding fault without a name`);
        checkLiteralBody(bf, soapNs, 'fault', `WSDL operation "${opName}" fault "${fname}"`);
        bFaults.set(fname, bf);
      }

      const faults = new Map<string, WsdlFault>();
      for (const ptf of directChildrenNS(ptOp, WSDL_NS, 'fault')) {
        const fname = ptf.getAttribute('name')?.trim();
        const fMsgAttr = ptf.getAttribute('message')?.trim();
        if (!fname || !fMsgAttr) {
          throw new Error(`WSDL operation "${opName}" portType fault is missing name or message attribute`);
        }
        if (!bFaults.has(fname)) {
          throw new Error(
            `WSDL operation "${opName}" fault "${fname}" is declared in portType but missing from binding`,
          );
        }
        const detail = extractMessageElement(
          resolveQName(ptf, fMsgAttr, `WSDL operation "${opName}" fault "${fname}"`, portTypeOwned.targetNamespace),
          state.messages,
          `WSDL operation "${opName}" fault "${fname}"`,
        );
        faults.set(fname, { name: fname, detail });
      }

      for (const fname of bFaults.keys()) {
        if (!faults.has(fname)) {
          throw new Error(
            `WSDL operation "${opName}" fault "${fname}" is declared in binding but missing from portType`,
          );
        }
      }

      if (seenOperations.has(opName)) {
        throw new Error(`WSDL binding ${formatQName(bindingQName)} defines duplicate operation "${opName}"`);
      }
      seenOperations.add(opName);

      // Fail closed at load time if any referenced element is absent from the vendored schemas.
      const referenced: Array<readonly [string, QName]> = [
        ['input', input],
        ['output', output],
        ...inputHeaders.map((h): readonly [string, QName] => ['input header', h]),
        ...outputHeaders.map((h): readonly [string, QName] => ['output header', h]),
        ...[...faults.values()].map((f): readonly [string, QName] => [`fault "${f.name}"`, f.detail]),
      ];
      for (const [role, qname] of referenced) {
        if (!state.schemas.declaredElements.has(formatQName(qname))) {
          throw new Error(
            `WSDL operation "${opName}" ${role} element ${formatQName(qname)} is not declared in the WSDL's schemas`,
          );
        }
      }

      operations.push({
        name: opName,
        soapAction,
        path: endpointPath,
        soapVersion,
        input,
        output,
        inputHeaders,
        outputHeaders,
        faults,
      });
    }

    if (operations.length === 0) {
      throw new Error(`WSDL service "${chosen.name}" port "${portName}" declares no bound SOAP operations`);
    }

    const schemas = finalizeSchemaSet(state.schemas);
    return new WsdlContract(absPath, state.targetNamespace, chosen.name, portName, operations, schemas);
  }
}

export function loadWsdl(wsdlPath: string, service?: string, port?: string): WsdlContract {
  return WsdlContract.load(wsdlPath, service, port);
}
