/**
 * `guard`: the gate checks the code against the expectations; the guard checks the expectations themselves. It
 * compares a base git ref with the working tree and decides whether a merge request may merge on a green gate alone
 * (`auto`) or changes what the gate verifies in a way that needs a human (`needs-human`): a breaking contract, a
 * removed scenario or assertion, a loosened rule, a new known failure, or an edit to the machinery that judges.
 *
 * Each rule is a pure function over base and head text, so it is tested without git; `guard` only gathers the files.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { parse } from 'yaml';
import { OpenApiContract, type DocumentedPair } from '../framework/http/openapi.ts';
import { effectiveBudgets, LOAD_FILE, parseLoadConfig, statusOk, type LoadConfig } from '../framework/load/config.ts';
import { readProject } from '../framework/project.ts';
import { budgetsLoosened } from '../framework/resources/budgets.ts';
import { BROWSERS, impactLoosening, parseUi } from '../framework/ui/config.ts';
import {
  GUARDRAILS_FILE,
  RATCHET_FILE,
  guardrailsConfigRule,
  ratchetBaselineRule,
} from '../packages/guardrails/index.ts';
import { QUARANTINE_FILE, quarantineGuardRule } from '../packages/verification/flake.ts';
import { formalGuardRule, formalModelRule, type FormalSpecConfig } from '../packages/verification/formal.ts';
import { writeSignedOrPlainJson } from '../packages/verification/signing.ts';
import { treeState, type TreeState } from './commit.ts';
import { dastRule } from '../framework/dast/guard.ts';
import { criteriaRule } from './criteria-guard.ts';
import { invariantsRule } from './invariants-guard.ts';
import { providerContractFiles, providerContractsRule } from './provider-contracts.ts';
import { terminalContractsRule } from './terminal-contracts.ts';
import { withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';

export { criteriaRule, dastRule, invariantsRule, providerContractFiles, providerContractsRule, terminalContractsRule };

export const GUARD_FILE = 'reports/guard.json';

export type Rule =
  | 'contract-breaking'
  | 'plan-weakened'
  | 'config-loosened'
  | 'known-failure-added'
  | 'tests-weakened'
  | 'incident-dropped'
  | 'criteria-changed'
  | 'journey-changed'
  | 'provider-contract-changed'
  | 'terminal-contract-changed'
  | 'invariants-changed'
  | 'load-budget-loosened'
  | 'dast-acceptance-changed'
  | 'visual-changed'
  | 'guardrails-loosened'
  | 'quarantine-added'
  | 'formal-weakened'
  | 'machinery-changed';

export interface Finding {
  rule: Rule;
  /** Project-relative path. */
  file: string;
  detail: string;
}

/** What a rule returns: weakenings need a human; `info` lists the changes it judged harmless (additive). */
export interface RuleOutcome {
  findings: Finding[];
  info: Finding[];
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A YAML or JSON value as text: strings as they are, a YAML date as YYYY-MM-DD, anything else as JSON. */
function scalar(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function yaml(text: string | undefined): unknown {
  return text === undefined ? undefined : (parse(text) as unknown);
}

function yamlSafe(text: string | undefined): unknown {
  try {
    return yaml(text);
  } catch {
    return undefined;
  }
}

function outcome(): RuleOutcome {
  return { findings: [], info: [] };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. contract-breaking

/** Code pattern and success code of a service.yaml's envelope: they decide which (status, code) pairs exist. */
function envelopeOf(serviceYaml: string | undefined): { codePattern?: string; successCode?: string } {
  const envelope = at(yamlSafe(serviceYaml), 'rules', 'envelope');
  if (!isObject(envelope)) return {};
  return {
    codePattern: typeof envelope.codePattern === 'string' ? envelope.codePattern : undefined,
    successCode: typeof envelope.successCode === 'string' ? envelope.successCode : undefined,
  };
}

/** A schema node's type, as compared between base and head. */
function typeOf(node: Json): string {
  if (Array.isArray(node.type)) return list(node.type).map(scalar).sort().join('|');
  if (typeof node.type === 'string') return node.format ? `${node.type}(${scalar(node.format)})` : node.type;
  if (isObject(node.properties)) return 'object';
  if (node.items !== undefined) return 'array';
  return 'any';
}

interface Field {
  type: string;
  /** Listed in its parent object's `required` (always true for the root). */
  required: boolean;
}

function resolveRef(spec: Json, node: unknown, seen: Set<string>): { node: unknown; cycle: boolean } {
  let current = node;
  for (let hops = 0; isObject(current) && typeof current.$ref === 'string' && hops < 20; hops++) {
    const ref = current.$ref;
    if (seen.has(ref)) return { node: current, cycle: true };
    seen.add(ref);
    if (!ref.startsWith('#/')) return { node: {}, cycle: false };
    current = ref
      .slice(2)
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce<unknown>((at, part) => (isObject(at) ? at[part] : undefined), spec);
  }
  return { node: current, cycle: false };
}

/**
 * Every property of a schema, flattened to a path (`data.items[].name`), with `$ref`s, `allOf` and the branches of
 * `oneOf`/`anyOf` merged. A recursive schema stops at its first repetition.
 */
export function flattenSchema(spec: Json, schema: unknown): Map<string, Field> {
  const out = new Map<string, Field>();
  const walk = (raw: unknown, path: string, required: boolean, seen: Set<string>, depth: number) => {
    if (depth > 12) return;
    const { node, cycle } = resolveRef(spec, raw, new Set(seen));
    if (!isObject(node)) return;
    const refs = new Set(seen);
    if (isObject(raw) && typeof raw.$ref === 'string') refs.add(raw.$ref);
    if (cycle) {
      out.set(path, { type: 'recursive', required });
      return;
    }
    const branches = [node.allOf, node.oneOf, node.anyOf].flatMap(list);
    const own = typeOf(node);
    if (!out.has(path) || own !== 'any') out.set(path, { type: own, required });
    for (const branch of branches) walk(branch, path, required, refs, depth + 1);
    const requiredNames = new Set(Array.isArray(node.required) ? node.required.map(String) : []);
    if (isObject(node.properties)) {
      for (const [name, property] of Object.entries(node.properties)) {
        walk(property, path === '' ? name : `${path}.${name}`, requiredNames.has(name), refs, depth + 1);
      }
    }
    if (node.items !== undefined) walk(node.items, `${path}[]`, true, refs, depth + 1);
  };
  walk(schema, '', true, new Set(), 0);
  return out;
}

function mediaSchema(spec: Json, content: unknown): unknown {
  const { node } = resolveRef(spec, content, new Set());
  if (!isObject(node)) return undefined;
  const media = node['application/json'] ?? node['*/*'] ?? Object.values(node)[0];
  return isObject(media) ? media.schema : undefined;
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

interface RawOperation {
  key: string;
  op: Json;
  pathItem: Json;
}

function rawOperations(spec: Json): Map<string, RawOperation> {
  const out = new Map<string, RawOperation>();
  for (const [path, item] of Object.entries(isObject(spec.paths) ? spec.paths : {})) {
    if (!isObject(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (isObject(op))
        out.set(`${method.toUpperCase()} ${path}`, { key: `${method.toUpperCase()} ${path}`, op, pathItem: item });
    }
  }
  return out;
}

function responseSchema(spec: Json, op: Json, status: string): unknown {
  const responses = isObject(op.responses) ? op.responses : {};
  const { node } = resolveRef(spec, responses[status], new Set());
  return isObject(node) ? mediaSchema(spec, node.content) : undefined;
}

/** `in:name` -> required, for an operation's parameters and its path item's. */
function parameters(spec: Json, raw: RawOperation): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const all = [raw.pathItem.parameters, raw.op.parameters].flatMap(list);
  for (const entry of all) {
    const { node } = resolveRef(spec, entry, new Set());
    if (isObject(node) && typeof node.name === 'string')
      out.set(`${scalar(node.in)}:${node.name}`, node.required === true || node.in === 'path');
  }
  return out;
}

function attempt<T>(run: () => T): T | string {
  try {
    return run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function pairKey(pair: { status: string; code: string | null }): string {
  return pair.code === null ? pair.status : `${pair.status} ${pair.code}`;
}

/**
 * Breaking contract changes: an operation or a documented (status, code) removed, a response property removed or
 * retyped, a request property or parameter newly required. Additions are info.
 */
export function contractRule(
  file: string,
  base: string | undefined,
  head: string | undefined,
  baseServiceYaml?: string,
  headServiceYaml?: string,
): RuleOutcome {
  const result = outcome();
  const find = (detail: string) => result.findings.push({ rule: 'contract-breaking', file, detail });
  const note = (detail: string) => result.info.push({ rule: 'contract-breaking', file, detail });
  if (base === undefined && head === undefined) return result;
  if (base === undefined) {
    note('new contract (no base version)');
    return result;
  }
  if (head === undefined) {
    find('the contract was deleted');
    return result;
  }
  const baseSpec = yaml(base);
  const headSpec = yaml(head);
  if (!isObject(baseSpec) || !isObject(headSpec)) {
    find('the contract does not parse as an object');
    return result;
  }
  const baseOps = rawOperations(baseSpec);
  const headOps = rawOperations(headSpec);

  for (const key of baseOps.keys()) if (!headOps.has(key)) find(`operation ${key} removed`);
  for (const key of headOps.keys()) if (!baseOps.has(key)) note(`operation ${key} added`);

  // The same (operation, status, code) pairs the coverage gate demands, from the same loader.
  const pairs = (spec: Json, serviceYaml: string | undefined): DocumentedPair[] | string =>
    attempt(() => new OpenApiContract(spec, envelopeOf(serviceYaml)).documentedPairs());
  const basePairList = pairs(baseSpec, baseServiceYaml);
  const headPairList = pairs(headSpec, headServiceYaml);
  if (typeof headPairList === 'string') find(`the contract does not load: ${headPairList}`);
  if (typeof basePairList === 'string') note(`the base contract did not load: ${basePairList}`);
  if (typeof basePairList !== 'string' && typeof headPairList !== 'string') {
    const label = (p: DocumentedPair) => `${p.operation} ${pairKey(p)}`;
    const headPairs = new Set(headPairList.map(label));
    const basePairs = new Set(basePairList.map(label));
    for (const pair of basePairList) {
      if (headOps.has(pair.operation) && !headPairs.has(label(pair)))
        find(`documented response ${pair.operation} -> ${pairKey(pair)} removed`);
    }
    for (const pair of headPairList) {
      if (baseOps.has(pair.operation) && !basePairs.has(label(pair)))
        note(`documented response ${pair.operation} -> ${pairKey(pair)} added`);
    }
  }

  for (const [key, baseOp] of baseOps) {
    const headOp = headOps.get(key);
    if (!headOp) continue;

    const baseResponses = isObject(baseOp.op.responses) ? Object.keys(baseOp.op.responses) : [];
    const headResponses = isObject(headOp.op.responses) ? headOp.op.responses : {};
    for (const status of baseResponses) {
      // A removed status is already a removed documented response.
      if (!(status in headResponses)) continue;
      const before = flattenSchema(baseSpec, responseSchema(baseSpec, baseOp.op, status));
      const after = flattenSchema(headSpec, responseSchema(headSpec, headOp.op, status));
      if (before.size > 0 && after.size === 0) {
        find(`${key} -> ${status}: response schema removed`);
        continue;
      }
      for (const [path, field] of before) {
        const now = after.get(path);
        const where = path === '' ? 'the body' : `property ${path}`;
        if (!now) find(`${key} -> ${status}: response ${where} removed`);
        else if (now.type !== field.type && field.type !== 'any')
          find(`${key} -> ${status}: response ${where} changed type ${field.type} -> ${now.type}`);
      }
      for (const path of after.keys()) {
        if (!before.has(path)) note(`${key} -> ${status}: response property ${path} added`);
      }
    }

    const baseBody = resolveRef(baseSpec, baseOp.op.requestBody, new Set()).node;
    const headBody = resolveRef(headSpec, headOp.op.requestBody, new Set()).node;
    const bodyRequired = (body: unknown) => isObject(body) && body.required === true;
    if (bodyRequired(headBody) && !bodyRequired(baseBody)) find(`${key}: request body newly required`);
    const beforeReq = flattenSchema(baseSpec, isObject(baseBody) ? mediaSchema(baseSpec, baseBody.content) : undefined);
    const afterReq = flattenSchema(headSpec, isObject(headBody) ? mediaSchema(headSpec, headBody.content) : undefined);
    for (const [path, field] of afterReq) {
      if (path === '' || !field.required) continue;
      const was = beforeReq.get(path);
      if (!was) find(`${key}: new required request property ${path}`);
      else if (!was.required) find(`${key}: request property ${path} newly required`);
    }

    const beforeParams = parameters(baseSpec, baseOp);
    for (const [name, required] of parameters(headSpec, headOp)) {
      if (!required) continue;
      const was = beforeParams.get(name);
      if (was === undefined) find(`${key}: new required parameter ${name}`);
      else if (!was) find(`${key}: parameter ${name} newly required`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. plan-weakened

/** Every scenario id anywhere in the plan (per operation and cross-cutting sections such as `auth`). */
function scenarioIds(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((item) => scenarioIds(item, out));
  else if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'scenarios' && Array.isArray(value)) {
        for (const scenario of value) if (isObject(scenario) && typeof scenario.id === 'string') out.add(scenario.id);
      }
      scenarioIds(value, out);
    }
  }
  return out;
}

/** Every `excluded` entry, keyed with the operation it sits under. */
function exclusions(node: unknown, operation = '*', out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(node)) node.forEach((item) => exclusions(item, operation, out));
  else if (isObject(node)) {
    const here = typeof node.operation === 'string' ? node.operation : operation;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'excluded' && Array.isArray(value)) {
        for (const entry of value) {
          const status = isObject(entry) && entry.status !== undefined ? scalar(entry.status) : '*';
          const code = isObject(entry) && entry.code !== undefined ? scalar(entry.code) : '';
          out.set(`${here}|${status}|${code}`, `${here} ${status} ${code}`.trim());
        }
      } else exclusions(value, here, out);
    }
  }
  return out;
}

/** A scenario removed from the plan, or a documented response newly excluded from it. */
export function planRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  if (base === undefined) {
    if (head !== undefined) result.info.push({ rule: 'plan-weakened', file, detail: 'new plan (no base version)' });
    return result;
  }
  if (head === undefined) {
    result.findings.push({ rule: 'plan-weakened', file, detail: 'the plan was deleted' });
    return result;
  }
  const before = scenarioIds(yaml(base));
  const after = scenarioIds(yaml(head));
  for (const id of before)
    if (!after.has(id)) result.findings.push({ rule: 'plan-weakened', file, detail: `scenario ${id} removed` });
  for (const id of after)
    if (!before.has(id)) result.info.push({ rule: 'plan-weakened', file, detail: `scenario ${id} added` });
  const baseExcluded = exclusions(yaml(base));
  for (const [key, label] of exclusions(yaml(head))) {
    if (!baseExcluded.has(key)) result.findings.push({ rule: 'plan-weakened', file, detail: `new exclusion ${label}` });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 3. config-loosened

function at(node: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((current, key) => (isObject(current) ? current[key] : undefined), node);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}:${stable(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** `group header` -> expected value, header names lower-cased (they are case-insensitive). */
function headerRules(headers: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const add = (group: string, rules: unknown) => {
    if (!isObject(rules)) return;
    for (const [name, value] of Object.entries(rules)) out.set(`${group} ${name.toLowerCase()}`, scalar(value));
  };
  add('always', at(headers, 'always'));
  add('withBody', at(headers, 'withBody'));
  add('cors', at(headers, 'cors'));
  const onStatus = at(headers, 'onStatus');
  if (isObject(onStatus)) for (const [status, rules] of Object.entries(onStatus)) add(`onStatus.${status}`, rules);
  return out;
}

/** service.yaml rules and exclusions that let the gate accept more than before. */
export function configRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const find = (detail: string) => result.findings.push({ rule: 'config-loosened', file, detail });
  if (base === undefined) {
    if (head !== undefined)
      result.info.push({ rule: 'config-loosened', file, detail: 'new service.yaml (no base version)' });
    return result;
  }
  if (head === undefined) {
    find('service.yaml was deleted');
    return result;
  }
  let before: unknown;
  let after: unknown;
  try {
    before = yaml(base);
  } catch (error) {
    find(`base service.yaml failed to parse: ${(error as Error).message}`);
    return result;
  }
  try {
    after = yaml(head);
  } catch (error) {
    find(`service.yaml failed to parse: ${(error as Error).message}`);
    return result;
  }

  const baseExcludes = new Set(list(at(before, 'coverage', 'exclude')).map(stable));
  for (const entry of list(at(after, 'coverage', 'exclude'))) {
    if (!baseExcludes.has(stable(entry))) find(`coverage.exclude added: ${stable(entry)}`);
  }
  if (
    at(before, 'rules', 'strictResponseProperties') === true &&
    at(after, 'rules', 'strictResponseProperties') !== true
  )
    find(`rules.strictResponseProperties turned off (${scalar(at(after, 'rules', 'strictResponseProperties'))})`);
  if (
    at(before, 'rules', 'optionalPropertiesNullable') !== true &&
    at(after, 'rules', 'optionalPropertiesNullable') === true
  )
    find('rules.optionalPropertiesNullable turned on');
  const offsetBefore = at(before, 'rules', 'datetimeOffset');
  const offsetAfter = at(after, 'rules', 'datetimeOffset');
  if (offsetBefore !== undefined && offsetAfter === undefined)
    find(`rules.datetimeOffset removed (was ${scalar(offsetBefore)})`);
  else if (offsetBefore !== undefined && offsetAfter !== offsetBefore)
    result.info.push({
      rule: 'config-loosened',
      file,
      detail: `rules.datetimeOffset ${scalar(offsetBefore)} -> ${scalar(offsetAfter)}`,
    });
  if (at(before, 'rules', 'envelope') !== undefined && at(after, 'rules', 'envelope') === undefined)
    find('rules.envelope removed');
  else {
    // Without successCode a success is held to its status only; without dataField expectSuccess returns the whole body.
    // Null counts as removed: YAML's `successCode: ~` leaves the same hole.
    for (const key of ['successCode', 'dataField']) {
      const was = at(before, 'rules', 'envelope', key);
      if (was != null && at(after, 'rules', 'envelope', key) == null)
        find(`rules.envelope.${key} removed (was ${scalar(was)})`);
    }
    // A changed field or pattern moves which codes the gate sees: shown to the reviewer, not a loosening in itself.
    for (const key of ['codeField', 'dataField', 'successCode', 'codePattern']) {
      const was = at(before, 'rules', 'envelope', key);
      const now = at(after, 'rules', 'envelope', key);
      if (was != null && now != null && now !== was)
        result.info.push({
          rule: 'config-loosened',
          file,
          detail: `rules.envelope.${key} ${scalar(was)} -> ${scalar(now)}`,
        });
    }
  }

  const baseHeaders = headerRules(at(before, 'rules', 'headers'));
  const headHeaders = headerRules(at(after, 'rules', 'headers'));
  for (const [key, value] of baseHeaders) {
    const now = headHeaders.get(key);
    // The guard cannot tell whether a changed expectation (a regex, a template) is looser: a human decides.
    if (now === undefined) find(`header rule ${key} removed (was ${value})`);
    else if (now !== value) find(`header rule ${key} changed ${value} -> ${now}`);
  }

  // `paths:` decides which pull requests gate the service at all (vgate affected): a lost glob, or a list where there
  // was none (none means every change), may let a later change skip this service's gate.
  const pathsBefore = at(before, 'paths');
  const pathsAfter = at(after, 'paths');
  if (Array.isArray(pathsAfter)) {
    const now = new Set(pathsAfter.map(scalar));
    if (!Array.isArray(pathsBefore)) find(`paths narrowed from every change to ${stable(pathsAfter)}`);
    for (const glob of list(pathsBefore).map(scalar)) if (!now.has(glob)) find(`paths lost ${glob}`);
  }

  // `config.required` is what `vgate config-check` holds every deploy environment to: a key dropped from it is a
  // setting whose absence nothing reports any more, while the code may still need it.
  const requiredAfter = new Set(list(at(after, 'config', 'required')).map(scalar));
  for (const key of list(at(before, 'config', 'required')).map(scalar))
    if (!requiredAfter.has(key)) find(`config.required lost ${key}`);

  const shown = (value: unknown) => (value === undefined ? 'unset' : stable(value));
  // `environment:` decides whether the run is sealed (an outbound call fails the gate) and how `vgate migrations`
  // checks the schema: turning either off, or changing how migrations are found, applied or smoke-tested, goes to a
  // human. The guard cannot tell a better migrate command from one that applies nothing.
  const envBefore = at(before, 'environment');
  const envAfter = at(after, 'environment');
  if (isObject(envBefore)) {
    if (!isObject(envAfter)) find('environment removed: the service no longer runs sealed');
    else if (at(envBefore, 'sealed') !== false && at(envAfter, 'sealed') === false)
      find('environment.sealed turned off: outbound calls no longer fail the gate');
    const depsBefore = at(envBefore, 'dependencies');
    for (const [name, dep] of isObject(depsBefore) ? Object.entries(depsBefore) : []) {
      const was = at(dep, 'migrate');
      if (was === undefined) continue;
      const now = at(envAfter, 'dependencies', name, 'migrate');
      if (now === undefined) find(`environment.dependencies.${name}.migrate removed (was ${stable(was)})`);
      else
        for (const key of new Set([...Object.keys(isObject(was) ? was : {}), ...Object.keys(isObject(now) ? now : {})]))
          if (stable(at(was, key)) !== stable(at(now, key)))
            find(
              `environment.dependencies.${name}.migrate.${key} changed ${shown(at(was, key))} -> ${shown(at(now, key))}`,
            );
    }
  }

  const baseChecks = new Set(list(at(before, 'schemathesis', 'excludeChecks')).map((c) => scalar(at(c, 'check'))));
  for (const check of list(at(after, 'schemathesis', 'excludeChecks'))) {
    const name = scalar(at(check, 'check'));
    if (!baseChecks.has(name)) find(`schemathesis.excludeChecks added: ${name}`);
  }
  // Left out, maxExamples is framework/cli/schemathesis.ts's default: removing a higher value lowers it too.
  const examples = (doc: unknown) => {
    const value = at(doc, 'schemathesis', 'maxExamples');
    return typeof value === 'number' ? value : 25;
  };
  if (examples(after) < examples(before))
    find(`schemathesis.maxExamples lowered ${examples(before)} -> ${examples(after)}`);

  // The contract step runs once per listed identity over the read-only operations: a lost identity, or a filter that
  // may select fewer operations, checks less. Like a header rule, a changed filter goes to a human.
  const usersBefore = at(before, 'schemathesis', 'users');
  const usersAfter = at(after, 'schemathesis', 'users');
  if (Array.isArray(usersAfter)) {
    const now = new Set(usersAfter.map(scalar));
    if (!Array.isArray(usersBefore)) find(`schemathesis.users narrowed from every user to ${stable(usersAfter)}`);
    for (const user of list(usersBefore).map(scalar)) if (!now.has(user)) find(`schemathesis.users lost ${user}`);
  }
  for (const key of ['readOnlyPaths', 'readOnlyMethods']) {
    const was = at(before, 'schemathesis', key);
    const now = at(after, 'schemathesis', key);
    if (shown(now) !== shown(was)) find(`schemathesis.${key} changed ${shown(was)} -> ${shown(now)}`);
  }
  // A terminal marker removed lets a cut-off stream pass as complete; the guard cannot rank other changes either.
  const streamingBefore = at(before, 'rules', 'streaming');
  const streamingAfter = at(after, 'rules', 'streaming');
  if (streamingBefore !== undefined && shown(streamingAfter) !== shown(streamingBefore))
    find(`rules.streaming changed ${shown(streamingBefore)} -> ${shown(streamingAfter)}`);
  // `budgets:` (docs/resources.md): `vgate resources` already judges by the stricter of the base's and the change's
  // budgets, so a looser one only bites after it merges: a raised or removed ceiling, a laxer tolerance or percentage,
  // fewer rounds or another workload goes to a person first. Removing the whole block loosens; adding one does not.
  // `budgets: ~` is no block at all: the defaults. Without a block on either side nothing about them changed.
  const budgetsOf = (doc: unknown) => at(doc, 'budgets') ?? undefined;
  const [budgetsBefore, budgetsAfter] = [budgetsOf(before), budgetsOf(after)];
  if (budgetsBefore !== undefined || budgetsAfter !== undefined)
    for (const detail of budgetsLoosened(budgetsBefore, budgetsAfter)) find(detail);
  return result;
}

/**
 * Cross-service `journey.yaml` changes (docs/journeys.md): any change to `members`, `wiring` or `shared` (compared by
 * parsed values, not text), a deleted `journey.yaml`, or a head file that fails to parse needs a human. A new
 * `journey.yaml`, or a `title` or `environments`-only change, is info.
 */
export function journeyRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const find = (detail: string) => result.findings.push({ rule: 'journey-changed', file, detail });
  const note = (detail: string) => result.info.push({ rule: 'journey-changed', file, detail });
  if (base === undefined && head === undefined) return result;
  if (head === undefined) {
    find('journey.yaml was deleted');
    return result;
  }
  let after: unknown;
  try {
    after = yaml(head);
  } catch (error) {
    find(`journey.yaml failed to parse: ${(error as Error).message}`);
    return result;
  }
  if (!isObject(after)) {
    find('journey.yaml must parse as a YAML map');
    return result;
  }
  if (base === undefined) {
    note('new journey.yaml (no base version)');
    return result;
  }
  let before: unknown;
  try {
    before = yaml(base);
  } catch (error) {
    find(`base journey.yaml failed to parse: ${(error as Error).message}`);
    return result;
  }
  if (!isObject(before)) {
    find('base journey.yaml did not parse as a YAML map');
    return result;
  }

  if (stable(before.name) !== stable(after.name)) find('name changed');
  if (stable(before.members ?? {}) !== stable(after.members ?? {})) find('members changed');
  if (stable(before.wiring ?? {}) !== stable(after.wiring ?? {})) find('wiring changed');
  if (stable(before.shared ?? []) !== stable(after.shared ?? [])) find('shared changed');

  if (stable(before.title) !== stable(after.title)) note('title changed');
  // Where a shared environment's members are reached, and where their release digest is read, decides what a stage
  // gate counts: pointing either somewhere else needs a human. Other environment settings (users) are info.
  const sharedEnvs = (doc: Json) =>
    Object.fromEntries(
      Object.entries(isObject(doc.environments) ? doc.environments : {})
        .filter(([name]) => name !== 'local')
        .map(([name, env]) => [
          name,
          Object.fromEntries(
            Object.entries(isObject(env) && isObject(env.members) ? env.members : {}).map(([member, m]) => [
              member,
              isObject(m) ? { baseUrl: m.baseUrl, versionPath: m.versionPath } : m,
            ]),
          ),
        ]),
    );
  const [beforeShared, afterShared] = [sharedEnvs(before), sharedEnvs(after)];
  for (const name of [...new Set([...Object.keys(beforeShared), ...Object.keys(afterShared)])].sort()) {
    if (afterShared[name] === undefined) continue;
    if (beforeShared[name] === undefined) {
      find(`environment ${name} added: where its members are reached and their digests read needs a human`);
      continue;
    }
    if (stable(beforeShared[name]) !== stable(afterShared[name]))
      find(`environment ${name}: a member's baseUrl or versionPath changed`);
  }
  if (stable(before.environments ?? {}) !== stable(after.environments ?? {})) note('environments changed');
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// load.yaml (docs/load.md): the scenarios `vgate load` drives and the budgets they must hold

/**
 * Where the k6 scripts of a load.yaml live, as paths relative to the service directory: the script's directory, or the
 * script itself when it sits in the service root (a directory there would be the whole service). The whole directory
 * counts: a script imports its helpers from it, and a helper decides what is measured as much as the script does.
 */
export function loadScriptPaths(config: LoadConfig | undefined): Array<{ path: string; file: boolean }> {
  if (!config) return [];
  const places = new Map<string, boolean>();
  for (const s of config.scenarios) {
    const dir = posix.dirname(s.script);
    if (dir === '.') places.set(s.script, true);
    else places.set(dir, false);
  }
  return [...places].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, file]) => ({ path, file }));
}

/**
 * `load.yaml` loosened (needs a human): a scenario removed, a raised `p95Ms`, `p99Ms` or `errorRate` (or one removed:
 * the declared budget is gone), a lowered `rate`, a shorter `duration`, a changed `script` path or `user`, a deleted
 * load.yaml, or a head file that no longer loads. A script file (or anything in its directory) that was there at the
 * base and is changed or deleted needs a human too: it decides what is measured. Tightening, adding a scenario and
 * adding a new script file are info. `scripts`: path -> text of the files under each script location, at the base and
 * at the head (read with the BASE's locations, so the same set of files is compared).
 */
export function loadRule(
  file: string,
  base: string | undefined,
  head: string | undefined,
  scripts: { base: ReadonlyMap<string, string>; head: ReadonlyMap<string, string> } = {
    base: new Map(),
    head: new Map(),
  },
): RuleOutcome {
  const result = outcome();
  const find = (detail: string) => result.findings.push({ rule: 'load-budget-loosened', file, detail });
  const note = (detail: string) => result.info.push({ rule: 'load-budget-loosened', file, detail });
  if (base === undefined && head === undefined) return result;
  if (head === undefined) {
    find(`${LOAD_FILE} was deleted: no load budget applies any more`);
    return result;
  }
  let after: LoadConfig;
  try {
    after = parseLoadConfig(head, LOAD_FILE);
  } catch (error) {
    find(`${LOAD_FILE} no longer loads: ${(error as Error).message}`);
    return result;
  }
  if (base === undefined) {
    note(`new ${LOAD_FILE} (no base version)`);
    return result;
  }
  let before: LoadConfig;
  try {
    before = parseLoadConfig(base, LOAD_FILE);
  } catch (error) {
    find(`the base ${LOAD_FILE} did not load (${(error as Error).message}): nothing to compare with`);
    return result;
  }

  const now = new Map(after.scenarios.map((s) => [s.name, s]));
  for (const was of before.scenarios) {
    const is = now.get(was.name);
    if (!is) {
      find(`scenario ${was.name} removed`);
      continue;
    }
    if (is.script !== was.script) find(`scenario ${was.name}: script ${was.script} -> ${is.script}`);
    if ((is.user ?? null) !== (was.user ?? null))
      find(`scenario ${was.name}: user ${was.user ?? 'none'} -> ${is.user ?? 'none'}`);
    if (is.rate < was.rate) find(`scenario ${was.name}: rate lowered ${was.rate} -> ${is.rate}`);
    else if (is.rate > was.rate) note(`scenario ${was.name}: rate raised ${was.rate} -> ${is.rate}`);
    if (is.durationS < was.durationS)
      find(`scenario ${was.name}: duration shortened ${was.duration} -> ${is.duration}`);
    else if (is.durationS > was.durationS) note(`scenario ${was.name}: duration lengthened`);
    // The budgets the run judges by, not the ones written down: an error rate left out is the implicit ceiling, so
    // `errorRate: 1` added over nothing is a loosening and `errorRate: 0.005` over nothing is a tightening.
    const [effectiveWas, effectiveIs] = [effectiveBudgets(was.budgets), effectiveBudgets(is.budgets)];
    for (const key of ['p95Ms', 'p99Ms', 'errorRate'] as const) {
      const [b, h] = [effectiveWas[key], effectiveIs[key]];
      const implicit = key === 'errorRate' && (was.budgets[key] === undefined || is.budgets[key] === undefined);
      const said = (n: number | undefined, declared: number | undefined) =>
        implicit && declared === undefined ? `${n} (the implicit ceiling)` : `${n}`;
      if (b === undefined) {
        if (h !== undefined) note(`scenario ${was.name}: budget ${key} added`);
      } else if (h === undefined) find(`scenario ${was.name}: budget ${key} removed (was ${b})`);
      else if (h > b)
        find(`scenario ${was.name}: budget ${key} raised ${said(b, was.budgets[key])} -> ${said(h, is.budgets[key])}`);
      else if (h < b)
        note(
          `scenario ${was.name}: budget ${key} tightened ${said(b, was.budgets[key])} -> ${said(h, is.budgets[key])}`,
        );
    }
    // What counts as a success: a status accepted that was not before turns a failing answer into a passing one.
    const widened: number[] = [];
    for (let status = 100; status <= 599; status++)
      if (statusOk(status, is.expectStatus) && !statusOk(status, was.expectStatus)) widened.push(status);
    if (widened.length > 0)
      find(
        `scenario ${was.name}: expectStatus accepts ${widened.length > 6 ? `${widened.length} more statuses` : widened.join(', ')} that were errors`,
      );
  }
  for (const name of now.keys()) if (!before.scenarios.some((s) => s.name === name)) note(`scenario ${name} added`);

  for (const [path, text] of [...scripts.base].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const changed = scripts.head.get(path);
    if (changed === undefined) find(`k6 script ${path} was deleted: it decides what is measured`);
    else if (changed !== text) find(`k6 script ${path} changed: it decides what is measured`);
  }
  for (const path of [...scripts.head.keys()].sort()) if (!scripts.base.has(path)) note(`k6 script file ${path} added`);
  return result;
}

/** The users the scenarios of a load.yaml run as (every scenario of the text; none when it does not load). */
function loadUsers(text: string | undefined): Set<string> {
  try {
    return new Set(
      text === undefined
        ? []
        : parseLoadConfig(text, LOAD_FILE).scenarios.flatMap((s) => (s.user === undefined ? [] : [s.user])),
    );
  } catch {
    return new Set();
  }
}

/**
 * The users a load scenario runs as live in service.yaml (`environments.<env>.users.<user>`), outside load.yaml, so
 * changing one changes what is measured without touching the budget file: a cheaper role, a token that is refused, a
 * user with no data. A scenario user's entry that is changed or removed needs a human (the values are never printed);
 * a new entry is info. Only when the service has a load.yaml, at the base or the head. The `environment:` block is not
 * guarded here: it is the change under test (docs/load.md), reviewed like any change to the service.
 */
export function loadUsersRule(
  file: string,
  baseService: string | undefined,
  headService: string | undefined,
  baseLoad: string | undefined,
  headLoad: string | undefined,
): RuleOutcome {
  const result = outcome();
  if (baseLoad === undefined && headLoad === undefined) return result;
  const users = new Set([...loadUsers(baseLoad), ...loadUsers(headLoad)]);
  const [before, after] = [yamlSafe(baseService), yamlSafe(headService)];
  const entries = (doc: unknown) => (isObject(at(doc, 'environments')) ? (at(doc, 'environments') as Json) : {});
  const [beforeEnvs, afterEnvs] = [entries(before), entries(after)];
  for (const env of [...new Set([...Object.keys(beforeEnvs), ...Object.keys(afterEnvs)])].sort())
    for (const user of [...users].sort()) {
      const [was, is] = [at(beforeEnvs[env], 'users', user), at(afterEnvs[env], 'users', user)];
      const find = (detail: string) => result.findings.push({ rule: 'load-budget-loosened', file, detail });
      if (was === undefined && is === undefined) continue;
      if (was === undefined)
        result.info.push({
          rule: 'load-budget-loosened',
          file,
          detail: `environments.${env}.users.${user}: added (a user a load scenario runs as)`,
        });
      else if (is === undefined)
        find(`environments.${env}.users.${user} was removed: a load scenario runs as this user`);
      else if (stable(was) !== stable(is)) {
        const [a, b] = [isObject(was) ? was : {}, isObject(is) ? is : {}];
        const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])]
          .filter((key) => stable(a[key]) !== stable(b[key]))
          .sort();
        find(
          `environments.${env}.users.${user} changed (${fields.join(', ') || 'its value'}): a load scenario runs as this user, so what it measures changed`,
        );
      }
    }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 4. known-failure-added

interface KnownFailure {
  id: string;
  match?: string;
  expires?: string;
}

function knownFailures(text: string | undefined): Map<string, KnownFailure> {
  const failures = at(yaml(text), 'failures');
  const out = new Map<string, KnownFailure>();
  for (const entry of list(failures)) {
    if (!isObject(entry) || entry.id === undefined) continue;
    const failure: KnownFailure = {
      id: scalar(entry.id),
      match: entry.match === undefined ? undefined : scalar(entry.match),
      // YAML reads an unquoted date as a Date; scalar() writes it back as YYYY-MM-DD.
      expires: entry.expires === undefined ? undefined : scalar(entry.expires),
    };
    out.set(`${failure.id}|${failure.match ?? ''}`, failure);
  }
  return out;
}

/** A failure accepted as known, or one whose acceptance now lasts longer. Removing an entry is info. */
export function knownFailuresRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const before = knownFailures(base);
  const after = knownFailures(head);
  const label = (f: KnownFailure) => (f.match ? `${f.id} (match ${f.match})` : f.id);
  for (const [key, failure] of after) {
    const was = before.get(key);
    if (!was)
      result.findings.push({
        rule: 'known-failure-added',
        file,
        detail: `known failure ${label(failure)} added, expires ${failure.expires ?? 'never'}`,
      });
    else if ((failure.expires ?? '9999') > (was.expires ?? '9999'))
      result.findings.push({
        rule: 'known-failure-added',
        file,
        detail: `known failure ${label(failure)} expiry moved ${was.expires ?? 'never'} -> ${failure.expires ?? 'never'}`,
      });
  }
  for (const [key, failure] of before) {
    if (!after.has(key))
      result.info.push({ rule: 'known-failure-added', file, detail: `known failure ${label(failure)} removed` });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 4b. incident-dropped

/**
 * Incident files of base and head (path -> text): every escaped bug the gate learned from must stay guarded. Deleting
 * an incident, re-pointing its scenario, or newly calling it not testable (which exempts it from the coverage gate)
 * needs a human; a new incident is info. Removing its scenario or its test is caught by plan-weakened and
 * tests-weakened.
 */
export function incidentsRule(base: Map<string, string>, head: Map<string, string>): RuleOutcome {
  const result = outcome();
  const field = (text: string | undefined, name: string) => {
    const value = at(yaml(text), name);
    return value === undefined || value === null ? undefined : scalar(value);
  };
  for (const [file, before] of base) {
    const after = head.get(file);
    if (after === undefined) {
      result.findings.push({ rule: 'incident-dropped', file, detail: 'incident deleted' });
      continue;
    }
    if (field(after, 'scenario') !== field(before, 'scenario'))
      result.findings.push({
        rule: 'incident-dropped',
        file,
        detail: `scenario ${field(before, 'scenario') ?? 'none'} -> ${field(after, 'scenario') ?? 'none'}`,
      });
    if (field(after, 'missedBy') === 'not-testable' && field(before, 'missedBy') !== 'not-testable')
      result.findings.push({
        rule: 'incident-dropped',
        file,
        detail: 'now marked not-testable, which exempts it from the coverage gate',
      });
  }
  for (const file of head.keys())
    if (!base.has(file)) result.info.push({ rule: 'incident-dropped', file, detail: 'incident recorded' });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 5. tests-weakened

/** Source without comments, so a commented-out assertion does not count as one. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** `expect(...)`, `expect.soft(...)`, `expectRows(...)`: every assertion call. */
export function countExpects(source: string): number {
  return (code(source).match(/\bexpect\w*(?:\.\w+)*\s*\(/g) ?? []).length;
}

function markers(source: string): Record<'fail' | 'fixme' | 'skip', number> {
  const counts = { fail: 0, fixme: 0, skip: 0 };
  for (const [, kind] of code(source).matchAll(/\.(fail|fixme|skip)\s*\(/g)) counts[kind as keyof typeof counts]++;
  return counts;
}

/**
 * Settings that pick or change the engine a test runs in: `browserName`, `defaultBrowserType`, `channel`,
 * `launchOptions`, `connectOptions` set as a property (`browserName: 'chromium'`) or assigned. Reading the fixture
 * (`async ({ browserName }) =>`) is not setting it.
 */
const ENGINE_SETTING =
  /\b(?:browserName|defaultBrowserType|channel|launchOptions|connectOptions)\b\s*:|\.(?:browserName|defaultBrowserType|channel|launchOptions|connectOptions)\s*=[^=]/g;

function engineSettings(source: string): number {
  return (code(source).match(ENGINE_SETTING) ?? []).length;
}

const SCENARIO_ID = /\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\]/g;

/**
 * Screenshot options that let a visual comparison accept more (`toHaveScreenshot(name, { ... })`, `expect.configure`):
 * a tolerance, a mask, a clip, an injected style, a smaller page. Each `name: value` as written, spaces collapsed.
 */
const VISUAL_OPTION = /\b(maxDiffPixels|maxDiffPixelRatio|threshold|mask|stylePath|clip|fullPage)\s*:\s*([^,}\n]*)/g;

function visualOptions(source: string): string[] {
  return [...code(source).matchAll(VISUAL_OPTION)].map(
    ([, name, value]) => `${name}: ${value.replace(/\s+/g, ' ').trim()}`,
  );
}

/** What `after` has that `before` has not, counting repeats. */
function added(before: string[], after: string[]): string[] {
  const left = [...before];
  return after.filter((item) => {
    const at = left.indexOf(item);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

function ids(sources: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [file, source] of sources)
    for (const [, id] of code(source).matchAll(SCENARIO_ID)) if (!out.has(id)) out.set(id, file);
  return out;
}

/**
 * Test sources (path -> text) of base and head: a file deleted, fewer assertions in a file, a scenario id no longer
 * in any source, a new `.fail(`, `.fixme(` or `.skip(`, or a screenshot comparison that accepts more (a new or changed
 * tolerance, mask, clip or style, or `fullPage: true` removed).
 */
export function testsRule(base: Map<string, string>, head: Map<string, string>): RuleOutcome {
  const result = outcome();
  const find = (file: string, detail: string) => result.findings.push({ rule: 'tests-weakened', file, detail });
  for (const [file, before] of base) {
    const after = head.get(file);
    if (after === undefined) {
      find(file, `test source deleted (${countExpects(before)} assertions)`);
      continue;
    }
    const was = countExpects(before);
    const now = countExpects(after);
    if (now < was) find(file, `assertions ${was} -> ${now}`);
  }
  for (const [file, source] of head) {
    const was = markers(base.get(file) ?? '');
    const now = markers(source);
    for (const kind of ['fail', 'fixme', 'skip'] as const) {
      if (now[kind] > was[kind]) find(file, `.${kind}( ${was[kind]} -> ${now[kind]}`);
    }
    // The engine is the service.yaml's `ui.browsers`, not a test's: a test or fixture that now sets it can run one
    // browser's tests in another and pass for it.
    if (engineSettings(source) > engineSettings(base.get(file) ?? ''))
      find(file, 'a test or support file now sets the browser engine (browserName, channel, launchOptions, ...)');
    // A screenshot that tolerates a difference, masks or clips part of the page, or no longer covers the full page.
    const optionsBefore = visualOptions(base.get(file) ?? '');
    const optionsAfter = visualOptions(source);
    for (const option of added(optionsBefore, optionsAfter).filter((o) => o !== 'fullPage: true'))
      find(file, `a screenshot comparison now accepts more: ${option}`);
    if (added(optionsAfter, optionsBefore).includes('fullPage: true'))
      find(file, 'a screenshot comparison no longer covers the full page (fullPage: true removed)');
    if (!base.has(file))
      result.info.push({
        rule: 'tests-weakened',
        file,
        detail: `test source added (${countExpects(source)} assertions)`,
      });
  }
  const after = ids(head);
  for (const [id, file] of ids(base)) if (!after.has(id)) find(file, `scenario ${id} no longer in any test source`);
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// 6. machinery-changed

/** The judge: what decides the verdict. An MR that edits it cannot be judged by it. */
export const MACHINERY = [
  // The project's pin to a judge: moving it to another vgate version changes what verifies the MR.
  'vgate.yaml',
  'guardrails.yaml',
  '.vgate-ratchet.json',
  '.vgate-quarantine.yaml',
  // The workflow `vgate init --ci github` installs: a pull request runs its own copy of it.
  '.github/workflows/vgate.yml',
  // A GitLab merge request runs its own pipeline definition too, and either CODEOWNERS file names who approves the
  // judge: an edit to any of them can drop or re-route the very jobs that judge it.
  '.gitlab-ci.yml',
  '.gitlab/CODEOWNERS',
  '.github/CODEOWNERS',
  '.prettierignore',
  'framework/',
  'cli/',
  'packages/',
  'skills/',
  '.claude/skills/',
  '.agents/skills/',
  '.cursor/skills/',
  'Taskfile.yml',
  'playwright.config.ts',
  'eslint.config.js',
  'tsconfig.json',
  'package.json',
  'pnpm-lock.yaml',
  '.prettierrc.json',
];

/**
 * `servicesDir`: the project's services directory (vgate.yaml). A file directly inside it (not in a service) is
 * configuration shared by every service's tests, so it counts as machinery too.
 */
export function isMachinery(path: string, servicesDir?: string): boolean {
  if (MACHINERY.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry))) return true;
  if (!servicesDir) return false;
  const prefix = `${servicesDir}/`;
  return path.startsWith(prefix) && !path.slice(prefix.length).includes('/');
}

export function machineryRule(changed: string[], servicesDir?: string): RuleOutcome {
  const result = outcome();
  for (const file of [...new Set(changed)].filter((path) => isMachinery(path, servicesDir)).sort())
    result.findings.push({ rule: 'machinery-changed', file, detail: 'the gate machinery changed' });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// UI services (framework/ui): visual baselines and the browser rules are expectations

/**
 * Committed screenshots of a service: `<tests>/__screenshots__/<platform>/<browser>/<spec>/<name>.png`
 * (playwright.config.ts): every browser's, so a firefox or webkit baseline is an expectation like a chromium one.
 */
export const isBaseline = (path: string) => /\/__screenshots__\/.+\.png$/.test(path);

/**
 * A baseline image is what the page must look like: changing or deleting one changes the expectation, which a human
 * looks at (the diff is in the run's evidence). A new baseline is additive. Inputs: path -> git blob id.
 */
export function visualRule(base: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): RuleOutcome {
  const result = outcome();
  for (const [file, blob] of base) {
    if (!head.has(file)) {
      // A baseline of the layout from before browsers were declared, moved into <platform>/chromium/: say whether the
      // image came through the move unchanged. The move itself still needs a human (a deletion is an expectation
      // change); what a human must look at is an image that changed on the way.
      const moved = movedTo(file);
      const there = moved === undefined ? undefined : head.get(moved);
      if (moved !== undefined && there !== undefined)
        result.findings.push({
          rule: 'visual-changed',
          file,
          detail:
            there === blob
              ? `a visual baseline was deleted: moved unchanged to ${moved} (the move into the per-browser layout needs a human)`
              : `a visual baseline CHANGED while it was moved to ${moved}: the image there is not the one that was moved, check the image diff`,
        });
      else result.findings.push({ rule: 'visual-changed', file, detail: 'a visual baseline was deleted' });
    } else if (head.get(file) !== blob)
      result.findings.push({ rule: 'visual-changed', file, detail: 'a visual baseline changed: check the image diff' });
  }
  for (const file of head.keys())
    if (!base.has(file)) result.info.push({ rule: 'visual-changed', file, detail: 'a new visual baseline' });
  return result;
}

/** Where the per-browser layout keeps a baseline of the old layout: `<...>/__screenshots__/<platform>/<rest>`. */
function movedTo(file: string): string | undefined {
  const hit = /^(.*\/__screenshots__\/[^/]+\/)(.+)$/.exec(file);
  if (!hit || (BROWSERS as readonly string[]).includes(hit[2].split('/')[0])) return undefined;
  return `${hit[1]}chromium/${hit[2]}`;
}

/** The browser rules of `ui:` loosened: a lower accessibility bar, disabled axe rules, more origins, laxer budgets. */
export function uiConfigRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const read = (text: string | undefined) => {
    try {
      return parseUi(at(yaml(text), 'ui'));
    } catch {
      return undefined;
    }
  };
  const before = read(base);
  const after = read(head);
  if (!before) return result;
  const find = (detail: string) => result.findings.push({ rule: 'config-loosened', file, detail });
  if (!after) {
    find('ui: removed: the browser rules (sealed page, accessibility, budgets) no longer apply');
    return result;
  }
  if (impactLoosening(before.a11y.minImpact, after.a11y.minImpact) > 0)
    find(`ui.a11y.minImpact lowered the bar: ${before.a11y.minImpact} -> ${after.a11y.minImpact}`);
  for (const rule of after.a11y.disable.filter((r) => !before.a11y.disable.includes(r)))
    find(`ui.a11y.disable now skips the axe rule ${rule}`);
  for (const origin of after.allowedOrigins.filter((o) => !before.allowedOrigins.includes(o)))
    find(`ui.allowedOrigins now lets the page reach ${origin}`);
  for (const name of Object.keys(before.viewports).filter((v) => !(v in after.viewports)))
    find(`ui.viewports: ${name} is no longer checked`);
  for (const browser of before.browsers.filter((b) => !after.browsers.includes(b)))
    find(`ui.browsers: ${browser} is no longer checked`);
  for (const key of ['lcpMs', 'cls'] as const) {
    const was = before.budgets?.[key];
    if (was === undefined) continue;
    const now = after.budgets?.[key];
    if (now === undefined) find(`ui.budgets.${key} removed (was ${was})`);
    else if (now > was) find(`ui.budgets.${key} raised: ${was} -> ${now}`);
  }
  return result;
}

const listOfStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
const display = (value: unknown): string =>
  value === undefined ? '(none)' : typeof value === 'string' ? value : JSON.stringify(value);

/** The `logs:` block read raw (docs/logs.md): enough to compare, even when the rest of the file does not validate. */
function rawLogs(text: string | undefined): Record<string, unknown> | undefined {
  const logs = at(yamlSafe(text), 'logs');
  return isObject(logs) ? logs : undefined;
}

/**
 * What the app may write to its logs, loosened: the log check removed, a detector switched off, an `allow` added, a
 * pattern dropped or changed, fewer required fields, more allowed levels, `format` moved away from json, or the start-up
 * made lenient. Each is a person's call, because it lets something through that the gate stopped before.
 */
export function logsConfigRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const before = rawLogs(base);
  if (!before) {
    // A service that had no `logs:` is held to the defaults: a head that switches one off or allows a form loosens them.
    const after = rawLogs(head);
    if (!after) return result;
    const sensitive = isObject(after.sensitive) ? after.sensitive : {};
    for (const detector of listOfStrings(sensitive.disable))
      result.findings.push({
        rule: 'config-loosened',
        file,
        detail: `logs.sensitive.disable switches off the ${detector} detector (it was on by default)`,
      });
    for (const allow of listOfStrings(sensitive.allow))
      result.findings.push({ rule: 'config-loosened', file, detail: `logs.sensitive.allow now lets ${allow} through` });
    return result;
  }
  const find = (detail: string) => result.findings.push({ rule: 'config-loosened', file, detail });
  const after = rawLogs(head);
  if (!after) {
    find('logs: removed: what the app writes to its logs is no longer held to the contract and the extra detectors');
    return result;
  }
  if (before.format === 'json' && after.format !== 'json')
    find(`logs.format moved away from json: ${display(before.format)} -> ${display(after.format)}`);
  const requiredBefore = listOfStrings(before.required);
  const requiredAfter = listOfStrings(after.required);
  for (const name of requiredBefore.filter((n) => !requiredAfter.includes(n)))
    find(`logs.required no longer demands the field ${name}`);
  if (Array.isArray(before.levels)) {
    if (!Array.isArray(after.levels)) find('logs.levels removed: any level value is accepted now');
    else
      for (const level of listOfStrings(after.levels).filter((l) => !listOfStrings(before.levels).includes(l)))
        find(`logs.levels now accepts ${level}`);
  }
  if (before.startup !== 'lenient' && after.startup === 'lenient')
    find('logs.startup is lenient now: lines before the app is ready are not held to the contract');
  const sensitiveBefore = isObject(before.sensitive) ? before.sensitive : {};
  const sensitiveAfter = isObject(after.sensitive) ? after.sensitive : {};
  const disabledBefore = listOfStrings(sensitiveBefore.disable);
  for (const detector of listOfStrings(sensitiveAfter.disable).filter((d) => !disabledBefore.includes(d)))
    find(`logs.sensitive.disable switches off the ${detector} detector`);
  const allowBefore = listOfStrings(sensitiveBefore.allow);
  for (const allow of listOfStrings(sensitiveAfter.allow).filter((a) => !allowBefore.includes(a)))
    find(`logs.sensitive.allow now lets ${allow} through`);
  const patternsBefore = isObject(sensitiveBefore.patterns) ? sensitiveBefore.patterns : {};
  const patternsAfter = isObject(sensitiveAfter.patterns) ? sensitiveAfter.patterns : {};
  for (const [name, source] of Object.entries(patternsBefore)) {
    if (!(name in patternsAfter)) find(`logs.sensitive.patterns.${name} removed: it is no longer looked for`);
    else if (patternsAfter[name] !== source)
      find(`logs.sensitive.patterns.${name} changed: ${display(source)} -> ${display(patternsAfter[name])}`);
  }
  return result;
}

/** The `mobile:` block read raw (docs/mobile.md): enough to compare, even when the rest of the file does not validate. */
function rawMobile(text: string | undefined): Record<string, unknown> | undefined {
  const mobile = at(yamlSafe(text), 'mobile');
  return isObject(mobile) ? mobile : undefined;
}

const MOBILE_FAIL_ON_DEFAULT = ['crash', 'anr'];

/**
 * The device rules of `mobile:` changed or loosened: a crash kind no longer failing, an accessibility rule off or
 * skipped, a platform or a device no longer run, the flows moved, or any edit to appId, app, build, locale, timezone
 * or per-device api/profile/type/runtime.
 */
export function mobileConfigRule(file: string, base: string | undefined, head: string | undefined): RuleOutcome {
  const result = outcome();
  const before = rawMobile(base);
  if (!before) return result;
  const find = (detail: string) => result.findings.push({ rule: 'config-loosened', file, detail });
  const after = rawMobile(head);
  if (!after) {
    find('mobile: removed: the device rules (flows on devices, crashes, accessibility) no longer apply');
    return result;
  }
  const strings = (value: unknown, fallback: string[]): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : fallback;
  const failBefore = strings(before.failOn, MOBILE_FAIL_ON_DEFAULT);
  const failAfter = strings(after.failOn, MOBILE_FAIL_ON_DEFAULT);
  for (const kind of failBefore.filter((k) => !failAfter.includes(k)))
    find(`mobile.failOn no longer fails the gate on ${kind}`);
  const a11yBefore = isObject(before.a11y) ? before.a11y : {};
  const a11yAfter = isObject(after.a11y) ? after.a11y : {};
  for (const rule of ['labels', 'touchTargets'] as const)
    if (a11yBefore[rule] !== false && a11yAfter[rule] === false) find(`mobile.a11y.${rule} switched off`);
  const disabledBefore = strings(a11yBefore.disable, []);
  for (const rule of strings(a11yAfter.disable, []).filter((r) => !disabledBefore.includes(r)))
    find(`mobile.a11y.disable now skips the rule ${rule}`);
  const flowsOf = (m: Record<string, unknown>) => (typeof m.flows === 'string' ? m.flows : 'flows');
  if (flowsOf(before) !== flowsOf(after)) find(`mobile.flows moved: ${flowsOf(before)} -> ${flowsOf(after)}`);
  const withDefault = (value: unknown, fallback: string) => (value === undefined ? fallback : value);
  const shown = (value: unknown) =>
    value === undefined
      ? '(none)'
      : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : JSON.stringify(value);
  const localeBefore = withDefault(before.locale, 'en_US');
  const localeAfter = withDefault(after.locale, 'en_US');
  if (localeBefore !== localeAfter) find(`mobile.locale changed: ${shown(localeBefore)} -> ${shown(localeAfter)}`);
  const tzBefore = withDefault(before.timezone, 'UTC');
  const tzAfter = withDefault(after.timezone, 'UTC');
  if (tzBefore !== tzAfter) find(`mobile.timezone changed: ${shown(tzBefore)} -> ${shown(tzAfter)}`);
  for (const platform of ['android', 'ios'] as const) {
    const p0 = before[platform];
    if (!isObject(p0)) continue;
    const p1 = after[platform];
    if (!isObject(p1)) {
      find(`mobile.${platform} removed: its devices no longer run the flows`);
      continue;
    }
    for (const key of ['appId', 'app', 'build'] as const) {
      if (p0[key] !== p1[key]) find(`mobile.${platform}.${key} changed: ${shown(p0[key])} -> ${shown(p1[key])}`);
    }
    const devicesOf = (p: Record<string, unknown>) =>
      Array.isArray(p.devices)
        ? p.devices.filter((d): d is Record<string, unknown> => isObject(d) && typeof d.name === 'string')
        : [];
    const nowByName = new Map(devicesOf(p1).map((d) => [d.name as string, d]));
    for (const d0 of devicesOf(p0)) {
      const name = d0.name as string;
      const d1 = nowByName.get(name);
      if (!d1) {
        find(`mobile.${platform}.devices: ${name} no longer runs the flows`);
        continue;
      }
      if (platform === 'android') {
        if (d0.api !== d1.api) find(`mobile.android.devices.${name}.api changed: ${shown(d0.api)} -> ${shown(d1.api)}`);
        const prof0 = withDefault(d0.profile, 'pixel_7');
        const prof1 = withDefault(d1.profile, 'pixel_7');
        if (prof0 !== prof1) find(`mobile.android.devices.${name}.profile changed: ${shown(prof0)} -> ${shown(prof1)}`);
      } else {
        if (d0.type !== d1.type)
          find(`mobile.ios.devices.${name}.type changed: ${shown(d0.type)} -> ${shown(d1.type)}`);
        if (d0.runtime !== d1.runtime)
          find(`mobile.ios.devices.${name}.runtime changed: ${shown(d0.runtime)} -> ${shown(d1.runtime)}`);
      }
    }
    if (platform === 'android') {
      // Real devices (docs/mobile.md): dropping an entry, or changing which phone it matches, weakens the stage gate.
      const hardwareOf = (p: Record<string, unknown>) =>
        Array.isArray(p.hardware)
          ? p.hardware.filter((h): h is Record<string, unknown> => isObject(h) && typeof h.name === 'string')
          : [];
      const hardwareNow = new Map(hardwareOf(p1).map((h) => [h.name as string, h]));
      for (const h0 of hardwareOf(p0)) {
        const name = h0.name as string;
        const h1 = hardwareNow.get(name);
        if (!h1) {
          find(`mobile.android.hardware: ${name} no longer runs the flows`);
          continue;
        }
        const m0 = isObject(h0.match) ? h0.match : {};
        const m1 = isObject(h1.match) ? h1.match : {};
        for (const key of ['model', 'manufacturer', 'minOs'] as const)
          if (m0[key] !== m1[key])
            find(`mobile.android.hardware.${name}.match.${key} changed: ${shown(m0[key])} -> ${shown(m1[key])}`);
      }
    }
  }
  return result;
}

/**
 * Maestro flows are expectations like visual baselines: modifying or deleting any existing flow file (including
 * subflows and config.yaml/config.yml) goes to a human. Adding a new flow file is additive (`info`).
 */
export function mobileFlowsRule(base: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): RuleOutcome {
  const result = outcome();
  for (const [file, before] of base) {
    const after = head.get(file);
    if (after === undefined)
      result.findings.push({ rule: 'tests-weakened', file, detail: 'Maestro flow file deleted' });
    else if (after !== before)
      result.findings.push({ rule: 'tests-weakened', file, detail: 'Maestro flow file modified' });
  }
  for (const file of head.keys())
    if (!base.has(file)) result.info.push({ rule: 'tests-weakened', file, detail: 'Maestro flow file added' });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Gathering the files

export function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { code: number | null; out: string; err: string } {
  // Paths as they are: git would otherwise print `apps/ü.go` as `"apps/\303\274.go"`, which no glob or prefix matches.
  // Never run repository hooks, fsmonitor, or ext:: helpers, and strip judge secrets from git's environment.
  const run = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=',
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'core.quotePath=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...withoutJudgeSecrets(env), GIT_TERMINAL_PROMPT: '0' },
    },
  );
  return { code: run.status, out: run.stdout ?? '', err: run.stderr ?? '' };
}

class Repo {
  /** Project root relative to the git top level, with a trailing slash ('' when they are the same). */
  readonly prefix: string;

  constructor(
    readonly top: string,
    readonly root: string,
    readonly base: string,
  ) {
    const rel = relative(top, root).split('\\').join('/');
    this.prefix = rel === '' ? '' : `${rel}/`;
  }

  baseFile(path: string): string | undefined {
    const run = git(this.top, ['show', `${this.base}:${this.prefix}${path}`]);
    return run.code === 0 ? run.out : undefined;
  }

  /** path -> git blob id of the files under `dir` at the base that `keep` accepts (binary-safe: images). */
  baseBlobs(dir: string, keep: (path: string) => boolean): Map<string, string> {
    const run = git(this.top, ['ls-tree', '-r', this.base, '--', `${this.prefix}${dir}`]);
    const blobs = new Map<string, string>();
    for (const line of run.code === 0 ? run.out.split('\n') : []) {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!match) continue;
      const path = match[2].slice(this.prefix.length);
      if (keep(path)) blobs.set(path, match[1]);
    }
    return blobs;
  }

  /** The same for the working tree: what `git hash-object` gives each file on disk. */
  headBlobs(dir: string, keep: (path: string) => boolean): Map<string, string> {
    const files = this.headFiles(dir).filter(keep);
    const blobs = new Map<string, string>();
    if (files.length === 0) return blobs;
    const run = git(this.root, ['hash-object', '--', ...files]);
    const ids = run.code === 0 ? run.out.trim().split('\n') : [];
    files.forEach((file, index) => {
      if (ids[index]) blobs.set(file, ids[index]);
    });
    return blobs;
  }

  headFile(path: string): string | undefined {
    const file = join(this.root, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  /** Project-relative files under `dir` at the base ref. */
  baseFiles(dir: string): string[] {
    const run = git(this.top, ['ls-tree', '-r', '--name-only', this.base, '--', `${this.prefix}${dir}`]);
    return run.out
      .split('\n')
      .filter(Boolean)
      .map((path) => path.slice(this.prefix.length));
  }

  headFiles(dir: string): string[] {
    const walk = (rel: string): string[] => {
      const abs = join(this.root, rel);
      if (!existsSync(abs)) return [];
      return readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
        const path = `${rel}/${entry.name}`;
        if (entry.isDirectory()) return walk(path);
        return entry.isFile() ? [path] : [];
      });
    };
    return walk(dir);
  }

  /** Project-relative paths that differ between the base ref and the working tree, untracked files included. */
  changed(): string[] {
    const scope = this.prefix === '' ? '.' : this.prefix;
    const diff = git(this.top, ['diff', '--name-only', this.base, '--', scope]);
    const untracked = git(this.top, ['ls-files', '--others', '--exclude-standard', '--', scope]);
    return [...diff.out.split('\n'), ...untracked.out.split('\n')]
      .filter((path) => path !== '' && path.startsWith(this.prefix))
      .map((path) => path.slice(this.prefix.length));
  }
}

/** Test sources and their support code: an assertion moved into a helper still counts. */
const TEST_DIRS = (svc: string) => [`${svc}/tests`, `${svc}/support`];
const SOURCE = /\.(ts|js|mts|mjs)$/;
/** Incident records (framework/incidents.ts). */
const INCIDENT_FILE = /\/INC-\d+\.ya?ml$/;
/** Acceptance criteria files (framework/criteria.ts). */
const CRITERIA_FILE = /\/criteria\/[^/.][^/]*\.ya?ml$/;

export interface GuardReport {
  schema: 'vgate.guard/1';
  service: string;
  base: string;
  /** The commit and uncommitted state the expectations were read from (the head side of the comparison). */
  head?: TreeState;
  decision: 'auto' | 'needs-human';
  findings: Finding[];
  info: Finding[];
  /** When the guard ran (optional: absent from reports written before 0.2): what `vgate push` dates the evidence by. */
  startedAt?: string;
  durationMs?: number;
}

export const REPO_GUARD_SERVICE = '_repo';

export function guard(root: string, options: { service?: string; base: string | undefined }): Result {
  if (!options.base)
    throw new UsageError(
      `Pass --base <git ref>, e.g. ${CLI} guard ${options.service ? `--service ${options.service} ` : ''}--base origin/main`,
    );
  const startedAt = new Date();
  const realRoot = realpathSync(root);
  // An earlier report (or one committed with the change) must not outlive a guard that stops before judging: CI would
  // otherwise carry it to vgate decide as this run's answer.
  rmSync(join(readProject(realRoot).reportsDir, 'guard.json'), { force: true });
  const top = git(realRoot, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    return {
      command: 'guard',
      ok: false,
      exitCode: EXIT.notReady,
      summary: `Not a git repository: ${realRoot}. The guard compares a base ref with the working tree.`,
      next: [],
    };
  }
  const topDir = realpathSync(top.out.trim());
  if (git(topDir, ['rev-parse', '--verify', '--quiet', `${options.base}^{commit}`]).code !== 0)
    throw new UsageError(`Unknown base ref "${options.base}" (fetch it first, e.g. git fetch origin <branch>)`);

  // Judge what this change did, not what the base gained since it branched: compare with the merge base, as
  // `affected` does. Otherwise an expectation added to main after the branch point reads as removed by the change.
  const mb = git(topDir, ['merge-base', options.base, 'HEAD']);
  const repo = new Repo(topDir, realRoot, mb.code === 0 ? mb.out.trim() : options.base);
  const project = readProject(realRoot);
  const servicesDir = project.servicesDirName;
  const both = (path: string) => [repo.baseFile(path), repo.headFile(path)] as const;
  const serviceName = options.service ?? REPO_GUARD_SERVICE;
  const outcomes: RuleOutcome[] = [];
  /** The k6 script files of a service's load.yaml at the base and at the head, by the BASE's script locations. */
  const loadScripts = (svc: string) => {
    let config: LoadConfig | undefined;
    try {
      const text = repo.baseFile(`${svc}/load.yaml`);
      config = text === undefined ? undefined : parseLoadConfig(text, LOAD_FILE);
    } catch {
      config = undefined;
    }
    const baseScripts = new Map<string, string>();
    const headScripts = new Map<string, string>();
    for (const place of loadScriptPaths(config)) {
      const path = `${svc}/${place.path}`;
      const [baseList, headList] = place.file ? [[path], [path]] : [repo.baseFiles(path), repo.headFiles(path)];
      for (const file of baseList) {
        const text = repo.baseFile(file);
        if (text !== undefined) baseScripts.set(file, text);
      }
      for (const file of headList) {
        const text = repo.headFile(file);
        if (text !== undefined) headScripts.set(file, text);
      }
    }
    return { base: baseScripts, head: headScripts };
  };
  const sources = (files: string[], read: (path: string) => string | undefined, only = SOURCE) =>
    new Map(
      files
        .filter((path) => only.test(path))
        .flatMap((path) => {
          const text = read(path);
          return text === undefined ? [] : [[path, text] as const];
        }),
    );
  const journeyFileRe = new RegExp(`^${servicesDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/journey\\.yaml$`);

  if (serviceName !== REPO_GUARD_SERVICE) {
    const svc = `${servicesDir}/${serviceName}`;
    const [baseService, headService] = both(`${svc}/service.yaml`);
    const [baseJourney, headJourney] = both(`${svc}/journey.yaml`);
    // A service or journey the change deletes is judged against its base (every expectation of it removed). One that
    // exists in neither is a wrong call: guarding nothing must never read as `auto`.
    if (
      baseService === undefined &&
      headService === undefined &&
      baseJourney === undefined &&
      headJourney === undefined
    )
      throw new UsageError(
        `Unknown service "${serviceName}": no ${svc}/service.yaml or ${svc}/journey.yaml at ${options.base} or here`,
      );

    const baseTests = sources(
      TEST_DIRS(svc).flatMap((dir) => repo.baseFiles(dir)),
      (path) => repo.baseFile(path),
    );
    const headTests = sources(
      TEST_DIRS(svc).flatMap((dir) => repo.headFiles(dir)),
      (path) => repo.headFile(path),
    );

    if (baseService !== undefined || headService !== undefined) {
      const contractPath = (text: string | undefined) => {
        const spec = at(yamlSafe(text), 'spec');
        return `${svc}/${typeof spec === 'string' ? spec : 'openapi.yaml'}`;
      };
      const baseContractPath = contractPath(baseService);
      const headContractPath = contractPath(headService);
      // Every YAML file under mobile.flows recursively (case-insensitive *.yaml/*.yml, including config.yaml/config.yml and subflows).
      const flowSources = (
        serviceText: string | undefined,
        list: (dir: string) => string[],
        read: (path: string) => string | undefined,
      ): Map<string, string> => {
        const mobile = rawMobile(serviceText);
        if (!mobile) return new Map();
        const dir = `${svc}/${(typeof mobile.flows === 'string' ? mobile.flows : 'flows').replace(/\/+$/, '')}`;
        const files = list(dir).filter((path) => /\.ya?ml$/i.test(path));
        return new Map(
          files.flatMap((path) => {
            const text = read(path);
            return text === undefined ? [] : [[path, text] as const];
          }),
        );
      };

      outcomes.push(
        contractRule(
          headContractPath,
          repo.baseFile(baseContractPath),
          repo.headFile(headContractPath),
          baseService,
          headService,
        ),
        planRule(`${svc}/inventory.yaml`, ...both(`${svc}/inventory.yaml`)),
        configRule(`${svc}/service.yaml`, baseService, headService),
        knownFailuresRule(`${svc}/known-failures.yaml`, ...both(`${svc}/known-failures.yaml`)),
        invariantsRule(`${svc}/invariants.yaml`, ...both(`${svc}/invariants.yaml`), baseService, headService),
        dastRule(`${svc}/dast.yaml`, ...both(`${svc}/dast.yaml`), baseService, headService),
        incidentsRule(
          sources(repo.baseFiles(`${svc}/incidents`), (path) => repo.baseFile(path), INCIDENT_FILE),
          sources(repo.headFiles(`${svc}/incidents`), (path) => repo.headFile(path), INCIDENT_FILE),
        ),
        uiConfigRule(`${svc}/service.yaml`, baseService, headService),
        logsConfigRule(`${svc}/service.yaml`, baseService, headService),
        mobileConfigRule(`${svc}/service.yaml`, baseService, headService),
        mobileFlowsRule(
          flowSources(
            baseService,
            (dir) => repo.baseFiles(dir),
            (path) => repo.baseFile(path),
          ),
          flowSources(
            headService,
            (dir) => repo.headFiles(dir),
            (path) => repo.headFile(path),
          ),
        ),
        loadRule(`${svc}/load.yaml`, ...both(`${svc}/load.yaml`), loadScripts(svc)),
        loadUsersRule(`${svc}/service.yaml`, baseService, headService, ...both(`${svc}/load.yaml`)),
        providerContractsRule({
          serviceDir: svc,
          baseServiceYaml: baseService,
          headServiceYaml: headService,
          readBase: (path) => repo.baseFile(path),
          readHead: (path) => repo.headFile(path),
          baseRecordings: sources(repo.baseFiles(`${svc}/deps/recordings`), (path) => repo.baseFile(path), /.*/),
          headRecordings: sources(repo.headFiles(`${svc}/deps/recordings`), (path) => repo.headFile(path), /.*/),
        }),
        terminalContractsRule({
          serviceDir: svc,
          baseServiceYaml: baseService,
          headServiceYaml: headService,
          readBase: (path) => repo.baseFile(path),
          readHead: (path) => repo.headFile(path),
        }),
      );
    }

    outcomes.push(
      criteriaRule(
        sources(repo.baseFiles(`${svc}/criteria`), (path) => repo.baseFile(path), CRITERIA_FILE),
        sources(repo.headFiles(`${svc}/criteria`), (path) => repo.headFile(path), CRITERIA_FILE),
      ),
      testsRule(baseTests, headTests),
      visualRule(repo.baseBlobs(`${svc}/tests`, isBaseline), repo.headBlobs(`${svc}/tests`, isBaseline)),
    );
  } else {
    // Repo-level guard also scans every journey's tests and criteria so a weakened journey test cannot slip past.
    const journeyDirs = new Set<string>();
    for (const file of [...repo.baseFiles(servicesDir), ...repo.headFiles(servicesDir)]) {
      if (journeyFileRe.test(file)) journeyDirs.add(file.slice(0, -'/journey.yaml'.length));
    }
    for (const dir of [...journeyDirs].sort()) {
      const baseTests = sources(
        TEST_DIRS(dir).flatMap((d) => repo.baseFiles(d)),
        (path) => repo.baseFile(path),
      );
      const headTests = sources(
        TEST_DIRS(dir).flatMap((d) => repo.headFiles(d)),
        (path) => repo.headFile(path),
      );
      outcomes.push(
        criteriaRule(
          sources(repo.baseFiles(`${dir}/criteria`), (path) => repo.baseFile(path), CRITERIA_FILE),
          sources(repo.headFiles(`${dir}/criteria`), (path) => repo.headFile(path), CRITERIA_FILE),
        ),
        testsRule(baseTests, headTests),
        visualRule(repo.baseBlobs(`${dir}/tests`, isBaseline), repo.headBlobs(`${dir}/tests`, isBaseline)),
      );
    }
  }

  const changed = repo.changed();
  // A service guard judges only its own directory; the repository guard judges every journey.
  const journeyFiles =
    serviceName === REPO_GUARD_SERVICE
      ? [...new Set([...repo.baseFiles(servicesDir), ...repo.headFiles(servicesDir)])].filter((p) =>
          journeyFileRe.test(p),
        )
      : [`${servicesDir}/${serviceName}/journey.yaml`];
  for (const path of journeyFiles.sort()) {
    const texts = both(path);
    if (texts[0] === undefined && texts[1] === undefined) continue;
    if (changed.includes(path)) outcomes.push(journeyRule(path, ...texts));
    // An external member's contract lives in the journey directory: loosening that copy would hide a breaking wiring
    // edge, so an edit to it is read by a person like the members themselves.
    const dir = path.slice(0, -'/journey.yaml'.length);
    const specs = new Set(
      texts.flatMap((text) => {
        let parsed: unknown;
        try {
          parsed = yaml(text);
        } catch {
          return [];
        }
        const members = isObject(parsed) && isObject(parsed.members) ? Object.values(parsed.members) : [];
        return members.flatMap((m) =>
          isObject(m) && typeof m.spec === 'string' ? [posix.normalize(`${dir}/${m.spec}`)] : [],
        );
      }),
    );
    const specOutcome = outcome();
    for (const spec of [...specs].sort())
      if (changed.includes(spec))
        specOutcome.findings.push({
          rule: 'journey-changed',
          file: spec,
          detail: 'an external member contract changed',
        });
    outcomes.push(specOutcome);
  }

  const parseFormalSpecs = (vgateText: string | undefined): FormalSpecConfig[] => {
    const raw = yaml(vgateText);
    return isObject(raw) && Array.isArray(raw.formal) ? (raw.formal as FormalSpecConfig[]) : [];
  };
  const [baseVgate, headVgate] = both('vgate.yaml');
  const [baseFormal, headFormal] = [parseFormalSpecs(baseVgate), parseFormalSpecs(headVgate)];
  const formalOutcome = formalGuardRule('vgate.yaml', baseFormal, headFormal);
  // The models themselves are judge files too: an edit to one is read by a person, like vgate.yaml.
  const formalModels = formalModelRule(changed, baseFormal, headFormal);

  outcomes.push(
    guardrailsConfigRule(GUARDRAILS_FILE, ...both(GUARDRAILS_FILE)),
    ratchetBaselineRule(RATCHET_FILE, ...both(RATCHET_FILE)),
    quarantineGuardRule(QUARANTINE_FILE, ...both(QUARANTINE_FILE)),
    formalOutcome,
    formalModels,
    machineryRule(changed, servicesDir),
  );
  const findings = outcomes.flatMap((o) => o.findings);
  const info = outcomes.flatMap((o) => o.info);
  const decision = findings.length === 0 ? 'auto' : 'needs-human';
  const report: GuardReport = {
    schema: 'vgate.guard/1',
    service: serviceName,
    base: options.base,
    head: treeState(project),
    decision,
    findings,
    info,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
  };

  const out = join(project.reportsDir, 'guard.json');
  writeSignedOrPlainJson(out, report);

  const rules = [...new Set(findings.map((f) => f.rule))];
  const files = [...new Set(findings.map((f) => f.file))];
  return {
    command: 'guard',
    ok: decision === 'auto',
    exitCode: decision === 'auto' ? EXIT.ok : EXIT.failed,
    summary:
      decision === 'auto'
        ? `GUARD auto ${serviceName} vs ${options.base}: no expectation weakened (${info.length} additive change${info.length === 1 ? '' : 's'}); a green gate may merge`
        : `GUARD needs-human ${serviceName} vs ${options.base}: ${findings.length} finding${findings.length === 1 ? '' : 's'} (${rules.join(', ')})`,
    data: report,
    next:
      decision === 'auto'
        ? []
        : files.map(
            (file) =>
              `human review of ${file}: ${findings
                .filter((f) => f.file === file)
                .map((f) => f.rule)
                .filter((r, i, all) => all.indexOf(r) === i)
                .join(', ')}`,
          ),
    text: [
      ...findings.map((f) => `NEEDS-HUMAN  ${f.rule.padEnd(19)}  ${f.file}  ${f.detail}`),
      ...info.map((f) => `info         ${f.rule.padEnd(19)}  ${f.file}  ${f.detail}`),
      `Report: ${GUARD_FILE}`,
    ],
  };
}
