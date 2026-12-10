/**
 * Right-sizing (docs/resources.md): what a container asks its cluster for, against what the test workload used.
 *
 * ADVISORY ONLY. Every finding here is a `context` note: it never blocks and never needs a person, because the test
 * workload is not production traffic. Peak memory and CPU of a handful of API tests say nothing about a service under
 * real load, so the report calls them a lead for a person, not a sizing decision. A manifest or a values file that is
 * missing, unreadable or unparseable is one note saying so, never an error that fails the run.
 *
 * The quantities are Kubernetes quantities (framework/resources/quantity.ts), read from a Deployment, StatefulSet or
 * DaemonSet manifest (`containers[].resources.requests|limits`), or from a Helm values file at dotted paths given
 * explicitly (`resources.requests.cpu`), never guessed.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { parseAllDocuments, parse } from 'yaml';
import { median } from './analyze.ts';
import { cpuMillicores, memoryBytes } from './quantity.ts';
import type { ResourceFinding, RoundResult, SideRun, SizingSettings } from './types.ts';

/** What one container asks for, in exact integers: bytes of memory and millicores of CPU. */
export interface ContainerSizing {
  /** Where it was read from (a path relative to the project root), for the notes. */
  source: string;
  cpuRequestMilli?: number;
  cpuLimitMilli?: number;
  memoryRequestBytes?: number;
  memoryLimitBytes?: number;
}

export interface SizingRead {
  sizing?: ContainerSizing;
  /** Why nothing was read: one sentence. */
  problem?: string;
}

const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A quantity as YAML wrote it: text, or a bare number (`cpu: 1`). */
function quantityText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function pick(
  block: unknown,
  key: string,
  convert: (text: string) => number,
  where: string,
): { value?: number; problem?: string } {
  if (!isRecord(block) || block[key] === undefined || block[key] === null) return {};
  const text = quantityText(block[key]);
  if (text === undefined) return { problem: `${where}.${key} is not a quantity` };
  try {
    return { value: convert(text) };
  } catch (error) {
    return { problem: `${where}.${key}: ${(error as Error).message}` };
  }
}

/** The container's `resources` block as a ContainerSizing, or the first problem found in it. */
function fromResources(resources: unknown, source: string, where: string): SizingRead {
  const requests = isRecord(resources) ? resources.requests : undefined;
  const limits = isRecord(resources) ? resources.limits : undefined;
  const found = [
    pick(requests, 'cpu', cpuMillicores, `${where}.requests`),
    pick(limits, 'cpu', cpuMillicores, `${where}.limits`),
    pick(requests, 'memory', memoryBytes, `${where}.requests`),
    pick(limits, 'memory', memoryBytes, `${where}.limits`),
  ];
  const problem = found.find((f) => f.problem)?.problem;
  if (problem) return { problem: `${source}: ${problem}` };
  const [cpuRequestMilli, cpuLimitMilli, memoryRequestBytes, memoryLimitBytes] = found.map((f) => f.value);
  return {
    sizing: {
      source,
      ...(cpuRequestMilli !== undefined ? { cpuRequestMilli } : {}),
      ...(cpuLimitMilli !== undefined ? { cpuLimitMilli } : {}),
      ...(memoryRequestBytes !== undefined ? { memoryRequestBytes } : {}),
      ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
    },
  };
}

/**
 * The container's sizing from the text of Kubernetes manifests (a file may hold several YAML documents). `container`
 * names the container; without it the pods must hold exactly one. Pure.
 */
export function sizingFromManifests(files: Array<{ file: string; text: string }>, container?: string): SizingRead {
  const matches: Array<{ source: string; resources: unknown; name: string }> = [];
  for (const { file, text } of files) {
    let docs: unknown[];
    try {
      docs = parseAllDocuments(text).map((d) => {
        if (d.errors.length > 0) throw new Error(d.errors[0].message.split('\n')[0]);
        return d.toJS() as unknown;
      });
    } catch (error) {
      return { problem: `${file} is not valid YAML (${(error as Error).message})` };
    }
    for (const doc of docs) {
      if (!isRecord(doc) || typeof doc.kind !== 'string' || !WORKLOADS.has(doc.kind)) continue;
      const spec = isRecord(doc.spec) ? doc.spec : undefined;
      const template = isRecord(spec?.template) ? spec.template : undefined;
      const podSpec = isRecord(template?.spec) ? template.spec : undefined;
      const containers = Array.isArray(podSpec?.containers) ? (podSpec.containers as unknown[]) : [];
      for (const c of containers) {
        if (isRecord(c) && typeof c.name === 'string' && (container === undefined || c.name === container))
          matches.push({ source: file, resources: c.resources, name: c.name });
      }
    }
  }
  if (matches.length === 0)
    return {
      problem:
        container === undefined
          ? `${files.map((f) => f.file).join(', ')} holds no Deployment, StatefulSet or DaemonSet with a container`
          : `${files.map((f) => f.file).join(', ')} holds no Deployment, StatefulSet or DaemonSet with a container named ${container}`,
    };
  if (matches.length > 1)
    return {
      problem: `${matches.length} containers match${container === undefined ? ' (name one with budgets.sizing.container)' : ` ${container}`}: ${matches.map((m) => `${m.name} in ${m.source}`).join(', ')}`,
    };
  const [{ source, resources, name }] = matches;
  return fromResources(resources, source, `container ${name} resources`);
}

/** The value at a dotted path of a parsed document, or undefined. */
function at(doc: unknown, dotted: string): unknown {
  let value = doc;
  for (const part of dotted.split('.')) {
    if (!isRecord(value)) return undefined;
    value = value[part];
  }
  return value;
}

/** The sizing from the text of a Helm values file and the dotted path of each quantity. Pure. */
export function sizingFromValues(text: string, spec: NonNullable<SizingSettings['values']>): SizingRead {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return { problem: `${spec.file} is not valid YAML (${(error as Error).message.split('\n')[0]})` };
  }
  const paths = {
    cpuRequest: spec.cpuRequest,
    cpuLimit: spec.cpuLimit,
    memoryRequest: spec.memoryRequest,
    memoryLimit: spec.memoryLimit,
  };
  const read = (dotted: string | undefined, convert: (text: string) => number) => {
    if (dotted === undefined) return {};
    const value = at(doc, dotted);
    if (value === undefined || value === null) return {};
    const quantity = quantityText(value);
    if (quantity === undefined) return { problem: `${dotted} is not a quantity` };
    try {
      return { value: convert(quantity) };
    } catch (error) {
      return { problem: `${dotted}: ${(error as Error).message}` };
    }
  };
  const found = [
    read(paths.cpuRequest, cpuMillicores),
    read(paths.cpuLimit, cpuMillicores),
    read(paths.memoryRequest, memoryBytes),
    read(paths.memoryLimit, memoryBytes),
  ];
  const problem = found.find((f) => f.problem)?.problem;
  if (problem) return { problem: `${spec.file}: ${problem}` };
  const [cpuRequestMilli, cpuLimitMilli, memoryRequestBytes, memoryLimitBytes] = found.map((f) => f.value);
  if ([cpuRequestMilli, cpuLimitMilli, memoryRequestBytes, memoryLimitBytes].every((v) => v === undefined))
    return { problem: `${spec.file} holds none of the quantities budgets.sizing.values points at` };
  return {
    sizing: {
      source: spec.file,
      ...(cpuRequestMilli !== undefined ? { cpuRequestMilli } : {}),
      ...(cpuLimitMilli !== undefined ? { cpuLimitMilli } : {}),
      ...(memoryRequestBytes !== undefined ? { memoryRequestBytes } : {}),
      ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
    },
  };
}

/**
 * Reads what `settings` points at below `root`. A file that is missing, outside the root (a symbolic link out of the
 * repository included) or unreadable is a problem, never an exception.
 */
export function readSizing(settings: SizingSettings, root: string): SizingRead {
  let base: string;
  try {
    base = realpathSync(root);
  } catch {
    return { problem: 'the project root cannot be read' };
  }
  const read = (rel: string): { text?: string; problem?: string } => {
    const path = join(base, rel);
    if (!existsSync(path)) return { problem: `${rel} does not exist` };
    try {
      const real = realpathSync(path);
      const inside = relative(base, real);
      if (inside.startsWith('..') || isAbsolute(inside)) return { problem: `${rel} resolves outside the repository` };
      return { text: readFileSync(real, 'utf8') };
    } catch (error) {
      return { problem: `${rel} cannot be read (${(error as Error).message.split('\n')[0]})` };
    }
  };
  if (settings.values) {
    const file = read(settings.values.file);
    return file.text === undefined ? { problem: file.problem } : sizingFromValues(file.text, settings.values);
  }
  const files: Array<{ file: string; text: string }> = [];
  for (const rel of settings.manifests ?? []) {
    const file = read(rel);
    if (file.text === undefined) return { problem: file.problem };
    files.push({ file: rel, text: file.text });
  }
  return sizingFromManifests(files, settings.container);
}

// ---------------------------------------------------------------------------------------------------------------
// The notes.
// ---------------------------------------------------------------------------------------------------------------

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;

const trim = (value: number, digits: number) => String(Number(value.toFixed(digits)));

/** `2 GiB`, `210 MiB`, `64 KiB`, `512 B`: bytes in the unit a person reads. */
export function bytesWords(bytes: number): string {
  if (bytes >= GIB) return `${trim(bytes / GIB, 2)} GiB`;
  if (bytes >= MIB) return `${trim(bytes / MIB, bytes >= 100 * MIB ? 0 : 1)} MiB`;
  if (bytes >= KIB) return `${trim(bytes / KIB, 0)} KiB`;
  return `${bytes} B`;
}

/** `500m` below one core, `2 CPU` (or `1.5 CPU`) from one up. */
export function cpuWords(milli: number): string {
  return milli < 1000 ? `${milli}m CPU` : `${trim(milli / 1000, 2)} CPU`;
}

/** Below this share of the request the note says the request looks large. */
export const LOW_USE_SHARE = 0.25;
/** From this share of the limit up the note says the peak is close to it. */
export const NEAR_LIMIT_SHARE = 0.8;

const NOT_PRODUCTION =
  'the test workload is not production traffic: these figures are a lead for a person, not a sizing decision';

function note(detail: string, numbers: Partial<ResourceFinding> = {}): ResourceFinding {
  return { signal: 'sizing', kind: 'context', severity: 'note', detail, ...numbers };
}

/** What the test workload used on one side: the median peak RSS, and CPU cores averaged over a round. */
export function workloadUse(side: SideRun | null | undefined): { peakBytes: number | null; cpuCores: number | null } {
  const rounds: RoundResult[] = side ? side.rounds.filter((r) => r.round >= 1) : [];
  const peak = median(rounds.flatMap((r) => (r.peakRssBytes === null ? [] : [r.peakRssBytes])));
  const cores = median(
    rounds.flatMap((r) => (r.cpuSeconds === null || r.durationMs <= 0 ? [] : [r.cpuSeconds / (r.durationMs / 1000)])),
  );
  return { peakBytes: peak, cpuCores: cores };
}

/**
 * The right-sizing notes: the request and limit of the container against the change's peak memory and CPU in the
 * test workload. Always `context`, never a block, never a person. `read.problem` is one note and nothing else. Pure.
 */
export function sizingFindings(
  read: SizingRead,
  use: { peakBytes: number | null; cpuCores: number | null },
): ResourceFinding[] {
  if (!read.sizing) {
    return [note(`right-sizing was not compared: ${read.problem ?? 'no sizing could be read'}`)];
  }
  const { sizing } = read;
  const found: ResourceFinding[] = [];
  const where = `(${sizing.source})`;
  if (sizing.memoryRequestBytes === undefined && sizing.memoryLimitBytes === undefined)
    found.push(note(`${sizing.source} sets no memory request or limit for the container`));
  else if (use.peakBytes === null)
    found.push(
      note(`peak memory was not measured in the test workload, so the memory sizing ${where} was not compared`),
    );
  else {
    const peak = use.peakBytes;
    if (sizing.memoryRequestBytes !== undefined) {
      const share = peak / sizing.memoryRequestBytes;
      found.push(
        note(
          `memory: requests ${bytesWords(sizing.memoryRequestBytes)}, peak ${bytesWords(peak)} in the test workload: ${Math.round(share * 100)} % used` +
            (share < LOW_USE_SHARE ? ' (the request looks large)' : ''),
          { head: Math.round(peak), limit: sizing.memoryRequestBytes },
        ),
      );
    }
    if (sizing.memoryLimitBytes !== undefined) {
      const limit = sizing.memoryLimitBytes;
      if (peak > limit)
        found.push(
          note(`memory: peak RSS ${bytesWords(peak)} is above the ${bytesWords(limit)} limit`, {
            head: Math.round(peak),
            limit,
          }),
        );
      else if (peak / limit >= NEAR_LIMIT_SHARE)
        found.push(
          note(
            `memory: peak RSS ${bytesWords(peak)} is within ${Math.round(((limit - peak) / limit) * 100)} % of the ${bytesWords(limit)} limit`,
            { head: Math.round(peak), limit },
          ),
        );
    }
  }
  if (sizing.cpuRequestMilli === undefined && sizing.cpuLimitMilli === undefined)
    found.push(note(`${sizing.source} sets no CPU request or limit for the container`));
  else if (sizing.cpuRequestMilli !== undefined) {
    if (use.cpuCores === null)
      found.push(note(`CPU was not measured in the test workload, so the CPU request ${where} was not compared`));
    else {
      const used = use.cpuCores;
      const share = used / (sizing.cpuRequestMilli / 1000);
      found.push(
        note(
          `cpu: requests ${cpuWords(sizing.cpuRequestMilli)}, the app used ${trim(used, 2)} CPU on average over a round of the test workload: ${Math.round(share * 100)} % used` +
            (share < LOW_USE_SHARE ? ' (the request looks large)' : ''),
          { head: Number(used.toFixed(3)), limit: sizing.cpuRequestMilli / 1000 },
        ),
      );
    }
  }
  found.push(note(`${NOT_PRODUCTION} ${where}`));
  return found;
}
