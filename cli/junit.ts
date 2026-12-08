/** Reads the JUnit XML Playwright writes, down to what a caller needs to act on a failure. */
import { ANNOTATION, parseAnnotation } from '../framework/known-failures.ts';

export interface TestFailure {
  /** The scenario id in the title, e.g. `CRT-201`; ties the failure to the inventory. */
  id?: string;
  title: string;
  file: string;
  line?: number;
  /** First line of the failure, e.g. `Contract violations: POST /x -> 200 [X-Request-Id ...]`. */
  message: string;
}

/** A test the known-failures registry names, which failed as expected and so left the gate green. */
export interface KnownFailureHit {
  id: string;
  ticket: string;
  title: string;
  file: string;
}

export interface TestSummary {
  total: number;
  /** Tests that turn the gate red, including registered tests that passed (their entry must go). */
  failed: number;
  skipped: number;
  failures: TestFailure[];
  /** Failures the registry tolerated. Not counted in `failed`. */
  knownFailures: KnownFailureHit[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return ENTITIES[entity] ?? match;
  });
}

interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

/**
 * Minimal, linear-time XML tree parser for JUnit reports.
 * Treats `<![CDATA[...]]>` strictly as text (never parsed as markup), skips comments,
 * processing instructions and DOCTYPE declarations without entity expansion, and handles
 * attribute quotes containing `>`.
 */
function parseXml(xml: string): XmlElement {
  const root: XmlElement = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlElement[] = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      stack[stack.length - 1].text += decode(xml.slice(i));
      break;
    }
    if (lt > i) {
      stack[stack.length - 1].text += decode(xml.slice(i, lt));
    }

    // CDATA section: raw text, never markup.
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) {
        stack[stack.length - 1].text += xml.slice(lt + 9);
        break;
      }
      stack[stack.length - 1].text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }

    // Comment.
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Processing instruction.
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Declaration (DOCTYPE, etc.).
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // End tag.
    if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt + 2);
      if (end === -1) break;
      const name = xml.slice(lt + 2, end).trim();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === name) {
          stack.length = s;
          break;
        }
      }
      i = end + 1;
      continue;
    }

    // Start or self-closing tag.
    let pos = lt + 1;
    while (pos < len && /[\w:.-]/.test(xml[pos])) pos++;
    const tag = xml.slice(lt + 1, pos);
    if (!tag) {
      // Stray `<` in text.
      stack[stack.length - 1].text += '<';
      i = lt + 1;
      continue;
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos])) pos++;
      if (pos >= len) break;
      if (xml[pos] === '>') {
        pos++;
        break;
      }
      if (xml[pos] === '/' && xml[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrStart = pos;
      while (pos < len && /[\w:.-]/.test(xml[pos])) pos++;
      const attrName = xml.slice(attrStart, pos);
      if (!attrName) {
        pos++;
        continue;
      }
      while (pos < len && /\s/.test(xml[pos])) pos++;
      if (xml[pos] !== '=') {
        attrs[attrName] = '';
        continue;
      }
      pos++;
      while (pos < len && /\s/.test(xml[pos])) pos++;
      const quote = xml[pos];
      if (quote === '"' || quote === "'") {
        pos++;
        const valStart = pos;
        const valEnd = xml.indexOf(quote, pos);
        if (valEnd === -1) {
          attrs[attrName] = decode(xml.slice(valStart));
          pos = len;
          break;
        }
        attrs[attrName] = decode(xml.slice(valStart, valEnd));
        pos = valEnd + 1;
      } else {
        const valStart = pos;
        while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
        attrs[attrName] = decode(xml.slice(valStart, pos));
      }
    }

    const el: XmlElement = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
    i = pos;
  }

  return root;
}

const SKIP_DESCENT = new Set(['testcase', 'system-out', 'system-err', 'failure', 'error', 'skipped']);

function collectTestcases(node: XmlElement, out: XmlElement[]): void {
  for (const child of node.children) {
    if (child.tag === 'testcase') {
      out.push(child);
      continue;
    }
    if (!SKIP_DESCENT.has(child.tag)) collectTestcases(child, out);
  }
}

export interface ParsedTestcase {
  file: string;
  title: string;
  result: 'pass' | 'fail' | 'skipped';
}

/** Every test case of a report with its result, ignoring `<system-out>`, `<system-err>`, and CDATA payloads. */
export function parseTestcases(xml: string): ParsedTestcase[] {
  const nodes: XmlElement[] = [];
  collectTestcases(parseXml(xml), nodes);
  return nodes.map((el) => {
    const hasFailure = el.children.some((c) => c.tag === 'failure' || c.tag === 'error');
    const hasSkipped = el.children.some((c) => c.tag === 'skipped');
    const props = el.children
      .filter((c) => c.tag === 'properties')
      .flatMap((p) => p.children.filter((c) => c.tag === 'property'));
    // Playwright emits no <failure> when a test marked test.fail() or registered in known-failures.yaml fails as
    // expected; it marks the testcase with a `fail` or `known-failure` property instead. Such a test did not pass.
    const expectedFail = props.some((p) => p.attrs.name === 'fail' || p.attrs.name === ANNOTATION);
    const isFixme = props.some((p) => p.attrs.name === 'fixme');
    return {
      file: el.attrs.classname ?? '',
      title: el.attrs.name ?? '',
      // Pessimistic if both appear: failure/error/expected-fail beats skipped.
      result: hasFailure || expectedFail ? 'fail' : hasSkipped || isFixme ? 'skipped' : 'pass',
    };
  });
}

/** Every test case of a report: its file (relative to the test directory) and full title. */
export function testcases(xml: string): Array<{ file: string; title: string }> {
  return parseTestcases(xml).map(({ file, title }) => ({ file, title }));
}

export function testcaseNames(xml: string): string[] {
  return parseTestcases(xml).map((t) => t.title);
}

export function parseJunit(xml: string): TestSummary {
  const summary: TestSummary = { total: 0, failed: 0, skipped: 0, failures: [], knownFailures: [] };
  const nodes: XmlElement[] = [];
  collectTestcases(parseXml(xml), nodes);
  for (const el of nodes) {
    summary.total++;
    const file = el.attrs.classname ?? '';
    const title = el.attrs.name ?? '';
    const tag = /\[([A-Z][A-Z0-9-]*)\]/.exec(title)?.[1];
    // A data invariant's case is `[INV] <ID> <description>` (framework/invariants/runner.ts): its id is `INV:<ID>`.
    const invariant = tag === 'INV' ? /\[INV\]\s+([A-Z][A-Z0-9-]{2,63})(?:\s|$)/.exec(title)?.[1] : undefined;
    const id = invariant === undefined ? tag : `INV:${invariant}`;
    // Playwright embeds each annotation as a <property> under <properties>; the registry's carries `<id> <ticket> ...`.
    const known = el.children
      .filter((c) => c.tag === 'properties')
      .flatMap((p) => p.children.filter((c) => c.tag === 'property'))
      .filter((property) => property.attrs.name === ANNOTATION)
      .map((property) => parseAnnotation(property.attrs.value ?? ''))
      .find((hit) => hit !== undefined);

    const problem = el.children.find((c) => c.tag === 'failure' || c.tag === 'error');
    const skipped = el.children.some((c) => c.tag === 'skipped');
    if (skipped && !problem) {
      summary.skipped++;
      continue;
    }
    if (!problem) {
      if (known) summary.knownFailures.push({ ...known, title, file });
      continue;
    }
    summary.failed++;
    // Playwright's failure text starts with `[project] › file:line:col › title`.
    const line = file
      ? new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+):\\d+`).exec(problem.text)
      : null;
    summary.failures.push({
      id,
      title,
      file,
      line: line ? Number(line[1]) : undefined,
      // A registered test only fails the run by passing: Playwright's own message for that names no cause.
      message: known
        ? `Expected to fail (known failure ${known.id}, ${known.ticket}) but passed: the fix landed, remove the entry from known-failures.yaml`
        : (problem.attrs.message ?? '').split('\n')[0].slice(0, 400),
    });
  }
  return summary;
}

export function mergeSummaries(parts: TestSummary[]): TestSummary {
  return {
    total: parts.reduce((sum, part) => sum + part.total, 0),
    failed: parts.reduce((sum, part) => sum + part.failed, 0),
    skipped: parts.reduce((sum, part) => sum + part.skipped, 0),
    failures: parts.flatMap((part) => part.failures),
    knownFailures: parts.flatMap((part) => part.knownFailures),
  };
}
