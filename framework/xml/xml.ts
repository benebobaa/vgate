/**
 * XML for provider contracts (docs/legacy.md): parsing, local-name paths and XSD validation. Shared by SOAP stubs, MQ
 * queue schemas, XML file formats and ISO 20022 messages on any transport.
 *
 * - Parsing: `@xmldom/xmldom` (pure JavaScript, namespace-aware DOM). A document that is not well-formed throws.
 * - Validation: libxml2 compiled to WebAssembly (`xmllint-wasm`), the engine `xmllint --schema` uses, so the answer is
 *   the same on every platform and no native addon is installed. Schemas that import or include other schemas are
 *   resolved from disk relative to the importing file and handed to libxml2 in memory; nothing is fetched.
 * - Local-name paths (`ScreenCustomerRequest/customerId`): how tests name a value of an XML message, ignoring
 *   namespaces. The first step matches an element anywhere; every later step a child element. They compile to the
 *   XPath WireMock evaluates and are evaluated here with the same meaning, so a stub's match and `calls()` agree.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DOMParser, XMLSerializer, type Document, type Element, type Node } from '@xmldom/xmldom';
import { xmllint } from './xmllint.ts';

const ELEMENT_NODE = 1;

const ENTITY_OR_CHAR_REF = /^&(?:#[0-9]+|#x[0-9a-fA-F]+|[\p{L}_:][\p{L}\p{N}.:_-]*);/u;

/** Rejects bare `&` outside comments, CDATA sections and PIs (xmldom silently accepts `A & B`). */
function checkUnescapedAmpersands(text: string, where: string): void {
  const stripped = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '');
  let idx = stripped.indexOf('&');
  while (idx !== -1) {
    if (!ENTITY_OR_CHAR_REF.test(stripped.slice(idx))) {
      throw new Error(`${where} is not well-formed XML: unescaped "&"`);
    }
    idx = stripped.indexOf('&', idx + 1);
  }
}

/** Parses well-formed XML or throws with the parser's reason. */
export function parseXml(text: string, where = 'XML'): Document {
  checkUnescapedAmpersands(text, where);
  const errors: string[] = [];
  const parser = new DOMParser({
    onError: (level, message) => {
      if (level !== 'warning') errors.push(message);
    },
  });
  let doc: Document;
  try {
    doc = parser.parseFromString(text, 'text/xml');
  } catch (error) {
    throw new Error(`${where} is not well-formed XML: ${(error as Error).message}`, { cause: error });
  }
  if (errors.length > 0) throw new Error(`${where} is not well-formed XML: ${errors.join('; ')}`);
  if (!doc.documentElement) throw new Error(`${where} has no root element`);
  return doc;
}

/** The XML text of an element (with the namespace declarations it needs), e.g. a SOAP body's payload. */
export function serializeXml(node: Node): string {
  return new XMLSerializer().serializeToString(node);
}

/** The element children of `node`, in order. */
export function childElements(node: Node): Element[] {
  const out: Element[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.nodeType === ELEMENT_NODE) out.push(child as Element);
  return out;
}

/** The XPath 1.0 string-value of an element: all descendant text (and CDATA) in document order, comments ignored. */
export function textOf(element: Element): string {
  return element.textContent ?? '';
}

const NAME = /^[A-Za-z_][\w.-]*$/;

/** The steps of a local-name path, or throws: `A/b/c`, element local names only, no prefixes, no predicates. */
export function parseLocalPath(path: string): string[] {
  const steps = path.split('/');
  if (steps.length === 0 || !steps.every((step) => NAME.test(step)))
    throw new Error(
      `"${path}" is not a local-name path: write element names separated by "/", e.g. ScreenCustomerRequest/customerId`,
    );
  return steps;
}

function descendants(node: Node, name: string, out: Element[] = []): Element[] {
  for (const child of childElements(node)) {
    if (child.localName === name) out.push(child);
    descendants(child, name, out);
  }
  return out;
}

/** Every element a local-name path selects, in document order. */
export function selectLocal(doc: Document | Element, path: string): Element[] {
  const [first, ...rest] = parseLocalPath(path);
  let current = descendants(doc, first);
  for (const step of rest) current = current.flatMap((el) => childElements(el).filter((c) => c.localName === step));
  return current;
}

/** The text of the first element a local-name path selects, or undefined when it selects none. */
export function localValue(doc: Document | Element, path: string): string | undefined {
  const [element] = selectLocal(doc, path);
  return element ? textOf(element) : undefined;
}

/** Whether the document carries every value of `match` (local-name path -> exact text), as WireMock's XPath does. */
export function xmlMatches(doc: Document | Element, match: Record<string, string | number | boolean>): boolean {
  return Object.entries(match).every(([path, expected]) =>
    selectLocal(doc, path).some((element) => textOf(element) === String(expected)),
  );
}

/** An XPath 1.0 string literal for `value`, safe for single quotes, double quotes, or both. */
export function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  const parts: string[] = [];
  const pieces = value.split("'");
  pieces.forEach((piece, i) => {
    if (piece.length > 0) parts.push(`'${piece}'`);
    if (i < pieces.length - 1) parts.push(`"'"`);
  });
  return `concat(${parts.join(',')})`;
}

/** The XPath 1.0 selecting the elements of a local-name path: `//*[local-name()='A']/*[local-name()='b']`. */
export function localPathXPath(path: string): string {
  const [first, ...rest] = parseLocalPath(path);
  return `//*[local-name()='${first}']${rest.map((step) => `/*[local-name()='${step}']`).join('')}`;
}

/** WireMock body patterns for a match: one `matchesXPath` predicate comparing each element's XPath string-value. */
export function xmlBodyPatterns(match: Record<string, string | number | boolean>): unknown[] {
  return Object.entries(match).map(([path, value]) => ({
    matchesXPath: `${localPathXPath(path)}[.=${xpathLiteral(String(value))}]`,
  }));
}

/** An XSD and every schema it imports or includes, transitively, keyed by the name libxml2 will ask for. */
export interface SchemaSet {
  /** Absolute path of the root schema. */
  root: string;
  files: { fileName: string; contents: string }[];
}

const XSD_NS = 'http://www.w3.org/2001/XMLSchema';

/**
 * Loads an XSD and the schemas it pulls in through `xs:import`/`xs:include`/`xs:redefine` `schemaLocation`s, which
 * must be relative paths inside the same directory tree (a URL would mean a fetch: refused). Every file is placed in
 * libxml2's in-memory file system under its path relative to the root schema's directory.
 */
export function loadSchemaSet(path: string): SchemaSet {
  const root = resolve(path);
  const base = dirname(root);
  const files = new Map<string, string>();
  const visit = (file: string) => {
    const rel = file === root ? basename(root) : file.slice(base.length + 1);
    if (files.has(rel)) return;
    if (!file.startsWith(`${base}/`) && file !== root)
      throw new Error(`${path}: schema ${file} is outside ${base}; vendor every schema next to the one that uses it`);
    const contents = readFileSync(file, 'utf8');
    files.set(rel, contents);
    const doc = parseXml(contents, file);
    for (const tag of ['import', 'include', 'redefine'])
      for (const el of Array.from(doc.getElementsByTagNameNS(XSD_NS, tag))) {
        const location = el.getAttribute('schemaLocation');
        if (!location) continue;
        if (/^[a-z][a-z0-9+.-]*:/i.test(location))
          throw new Error(`${file}: schemaLocation ${location} is a URL; vendor the schema and point to the file`);
        visit(resolve(dirname(file), location));
      }
  };
  visit(root);
  return { root, files: [...files].map(([fileName, contents]) => ({ fileName, contents })) };
}

const cache = new Map<string, SchemaSet>();

/** Why `xml` breaks the schema at `schemaPath` (with its imports), or [] when it is valid. Never throws on bad XML. */
export async function validateXsd(xml: string, schemaPath: string | SchemaSet): Promise<string[]> {
  let set: SchemaSet;
  if (typeof schemaPath === 'string') {
    const key = resolve(schemaPath);
    set = cache.get(key) ?? loadSchemaSet(key);
    cache.set(key, set);
  } else set = schemaPath;
  try {
    parseXml(xml);
  } catch (error) {
    return [(error as Error).message];
  }
  const rootName = basename(set.root);
  const validateXML = await xmllint();
  const result = await validateXML({
    xml: { fileName: 'message.xml', contents: xml },
    schema: set.files.find((f) => f.fileName === rootName)!,
    preload: set.files.filter((f) => f.fileName !== rootName),
  });
  if (result.valid) return [];
  const errors = result.errors.map((e) => (e.loc ? `line ${e.loc.lineNumber}: ${e.message}` : e.message).trim());
  return errors.length > 0 ? errors : [result.rawOutput.trim() || 'invalid against the schema'];
}
