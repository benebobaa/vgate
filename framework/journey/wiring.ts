/**
 * Cross-service journey wiring check (docs/journeys.md, step "wiring"): before any container starts, verify that each
 * consumer's vendored copy of a provider's contract still agrees with the provider's own contract (using `cli/guard.ts`
 * `contractRule` with the consumer's copy as base and the provider's spec as head), and that every shared broker topic
 * has compatible event schemas across all members that declare one.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { contractRule, flattenSchema } from '../../cli/guard.ts';
import type { ContractState } from '../../packages/schema/journey.ts';
import type { JourneyConfig } from './config.ts';

export interface EdgeWiringResult {
  from: string;
  dependency: string;
  to: string;
  contract: ContractState;
  findings: string[];
}

export interface TopicWiringResult {
  topic: string;
  members: string[];
  state: ContractState;
  findings: string[];
}

export interface WiringResult {
  edges: EdgeWiringResult[];
  topics: TopicWiringResult[];
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Flattens a JSON Schema into `path -> { type, required }` using `cli/guard.ts` `flattenSchema`, and also records any
 * property listed in `required` that has no entry under `properties` (as `type: 'any'`).
 */
function flattenTopicSchema(schema: Json): Map<string, { type: string; required: boolean }> {
  const fields = flattenSchema(schema, schema);
  const addUnlistedRequired = (node: unknown, prefix: string, depth: number): void => {
    if (depth > 12 || !isRecord(node)) return;
    const props = isRecord(node.properties) ? node.properties : {};
    if (Array.isArray(node.required)) {
      for (const rawName of node.required) {
        if (typeof rawName !== 'string') continue;
        const path = prefix === '' ? rawName : `${prefix}.${rawName}`;
        if (!fields.has(path)) fields.set(path, { type: 'any', required: true });
      }
    }
    for (const [name, child] of Object.entries(props)) {
      addUnlistedRequired(child, prefix === '' ? name : `${prefix}.${name}`, depth + 1);
    }
  };
  addUnlistedRequired(schema, '', 0);
  return fields;
}

/**
 * Checks every wiring edge's HTTP contract compatibility and every shared group's topic schema compatibility.
 *
 * - Edge: consumer's vendored copy (`edge.consumerContract`) as BASE vs provider's `specPath` as HEAD via
 *   `contractRule`. Missing consumer copy or missing provider spec yields `unknown`; any breaking finding yields
 *   `breaking`; otherwise `compatible`.
 * - Topic: every member's `environments.local.dependencies.<dep>.topics.<topic>.schema` in a shared group is compared.
 *   A property required by any copy must be required, with the same type, in every other copy, else `breaking` naming
 *   topic, property and members. A topic only one member declares a valid schema for is `compatible`.
 */
export function checkWiring(journey: JourneyConfig): WiringResult {
  const byName = new Map(journey.members.map((m) => [m.name, m]));

  // ---- HTTP wiring edges
  const edges: EdgeWiringResult[] = [];
  for (const edge of journey.wiring) {
    const provider = byName.get(edge.to);
    const consumerContract = edge.consumerContract;
    const providerSpec = provider?.specPath ?? null;

    if (!consumerContract || !existsSync(consumerContract)) {
      edges.push({
        from: edge.from,
        dependency: edge.dependency,
        to: edge.to,
        contract: 'unknown',
        findings: [
          consumerContract
            ? `consumer ${edge.from} contract file is missing: ${consumerContract}`
            : `consumer ${edge.from} has no vendored contract for dependency ${edge.dependency}`,
        ],
      });
      continue;
    }
    if (!providerSpec || !existsSync(providerSpec)) {
      edges.push({
        from: edge.from,
        dependency: edge.dependency,
        to: edge.to,
        contract: 'unknown',
        findings: [
          providerSpec
            ? `provider ${edge.to} contract file is missing: ${providerSpec}`
            : `provider ${edge.to} has no contract (spec)`,
        ],
      });
      continue;
    }

    const providerServiceFile = provider?.config ? join(provider.config.dir, 'service.yaml') : undefined;
    const providerServiceYaml =
      providerServiceFile && existsSync(providerServiceFile) ? readFileSync(providerServiceFile, 'utf8') : undefined;

    try {
      const baseText = readFileSync(consumerContract, 'utf8');
      const headText = readFileSync(providerSpec, 'utf8');
      const outcome = contractRule(
        `${edge.from}.${edge.dependency} -> ${edge.to}`,
        baseText,
        headText,
        providerServiceYaml,
        providerServiceYaml,
      );
      // A consumer copy that does not load hides removed responses (contractRule only notes it): not compatible.
      const unloaded = outcome.info.filter((i) => i.detail.startsWith('the base contract did not load'));
      if (outcome.findings.length === 0 && unloaded.length > 0) {
        edges.push({
          from: edge.from,
          dependency: edge.dependency,
          to: edge.to,
          contract: 'unknown',
          findings: unloaded.map(
            (i) => `consumer ${edge.from}'s copy: ${i.detail.replace(/^the base contract/, 'it')}`,
          ),
        });
      } else if (outcome.findings.length > 0) {
        edges.push({
          from: edge.from,
          dependency: edge.dependency,
          to: edge.to,
          contract: 'breaking',
          findings: outcome.findings.map((f) => f.detail),
        });
      } else {
        edges.push({
          from: edge.from,
          dependency: edge.dependency,
          to: edge.to,
          contract: 'compatible',
          findings: [],
        });
      }
    } catch (error) {
      edges.push({
        from: edge.from,
        dependency: edge.dependency,
        to: edge.to,
        contract: 'breaking',
        findings: [`contract failed to parse: ${(error as Error).message}`],
      });
    }
  }

  // ---- Shared broker topics
  const topics: TopicWiringResult[] = [];
  for (const group of journey.shared) {
    const byTopic = new Map<string, Array<{ member: string; schemaPath: string }>>();
    for (const entry of group.entries) {
      const member = byName.get(entry.member);
      const dep = member?.config?.env.dependencies?.[entry.dependency];
      if (!dep || !('topics' in dep) || !isRecord(dep.topics)) continue;
      for (const [topicName, rawSpec] of Object.entries(dep.topics)) {
        if (!isRecord(rawSpec) || typeof rawSpec.schema !== 'string') continue;
        const list = byTopic.get(topicName) ?? [];
        list.push({ member: entry.member, schemaPath: rawSpec.schema });
        byTopic.set(topicName, list);
      }
    }

    for (const [topic, copies] of [...byTopic.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const members = copies.map((c) => c.member);
      const findings: string[] = [];
      const parsed: Array<{ member: string; fields: Map<string, { type: string; required: boolean }> }> = [];

      for (const copy of copies) {
        if (!existsSync(copy.schemaPath)) {
          findings.push(`topic ${topic}: schema file missing for ${copy.member} (${copy.schemaPath})`);
          continue;
        }
        try {
          const raw = parse(readFileSync(copy.schemaPath, 'utf8')) as unknown;
          if (!isRecord(raw)) {
            findings.push(`topic ${topic}: schema for ${copy.member} must be a JSON Schema object`);
            continue;
          }
          parsed.push({ member: copy.member, fields: flattenTopicSchema(raw) });
        } catch (error) {
          findings.push(`topic ${topic}: schema for ${copy.member} failed to parse: ${(error as Error).message}`);
        }
      }

      if (parsed.length >= 2) {
        const requiredProps = new Set<string>();
        for (const copy of parsed) {
          for (const [prop, field] of copy.fields) {
            if (prop !== '' && field.required) requiredProps.add(prop);
          }
        }
        for (const prop of [...requiredProps].sort()) {
          const requirers = parsed.filter((c) => c.fields.get(prop)?.required === true).map((c) => c.member);
          for (const copy of parsed) {
            if (!copy.fields.has(prop)) {
              findings.push(
                `topic ${topic}: property ${prop} required by ${requirers.join(', ')} is missing in ${copy.member}`,
              );
            } else if (copy.fields.get(prop)?.required !== true) {
              // A copy that lets the field go missing lets its producer drop it: the copies must agree.
              findings.push(
                `topic ${topic}: property ${prop} required by ${requirers.join(', ')} is optional in ${copy.member}`,
              );
            }
          }
          const present = parsed
            .filter((c) => c.fields.has(prop))
            .map((c) => ({ member: c.member, type: c.fields.get(prop)!.type }));
          const types = new Set(present.map((p) => p.type));
          if (types.size > 1) {
            findings.push(
              `topic ${topic}: property ${prop} has incompatible types (${present.map((p) => `${p.member}: ${p.type}`).join(', ')})`,
            );
          }
        }
      }

      topics.push({
        topic,
        members,
        state: findings.length > 0 ? 'breaking' : 'compatible',
        findings,
      });
    }
  }

  return { edges, topics };
}

/** Whether any wiring edge or shared topic failed strict compatibility (`breaking` or `unknown`). */
export function wiringFailed(result: WiringResult): boolean {
  return result.edges.some((e) => e.contract !== 'compatible') || result.topics.some((t) => t.state !== 'compatible');
}

/** Terminal lines for non-compatible edges and topics. */
export function wiringLines(result: WiringResult): string[] {
  const lines: string[] = [];
  for (const edge of result.edges) {
    if (edge.contract === 'compatible') continue;
    const label = `${edge.from}.${edge.dependency} -> ${edge.to}`;
    const details = edge.findings.length > 0 ? edge.findings : ['incompatible'];
    for (const finding of details) lines.push(`WIRING  ${label} ${edge.contract}: ${finding}`);
  }
  for (const topic of result.topics) {
    if (topic.state === 'compatible') continue;
    const details = topic.findings.length > 0 ? topic.findings : ['incompatible'];
    for (const finding of details) lines.push(`WIRING  topic ${topic.topic} ${topic.state}: ${finding}`);
  }
  return lines;
}
