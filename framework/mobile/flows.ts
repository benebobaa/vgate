/** The Maestro flows of a mobile service: the `*.yaml` files directly in its flows directory. */
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { FLOW_NAME } from './types.ts';

export interface Flow {
  /** The file name without `.yaml` / `.yml`. */
  name: string;
  /** Absolute path. */
  file: string;
}

/** Maestro's workspace configuration is not a flow. */
const NOT_FLOWS = new Set(['config.yaml', 'config.yml']);

/** Flows in name order. Throws on symlinks, a name that cannot be a report path, or two files with one name. */
export function listFlows(dir: string): Flow[] {
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (dirStat.isSymbolicLink()) throw new Error(`flows directory "${dir}" is a link; links are refused`);
  if (!dirStat.isDirectory()) return [];
  const flows: Flow[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/i.test(file) || NOT_FLOWS.has(file.toLowerCase())) continue;
    const full = join(dir, file);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`flow file "${file}" is a link; links are refused`);
    if (!stat.isFile()) continue;
    flows.push({ name: file.replace(/\.ya?ml$/i, ''), file: full });
  }
  const seen = new Set<string>();
  for (const flow of flows) {
    if (!FLOW_NAME.test(flow.name))
      throw new Error(`flow file "${flow.name}": a flow's name must match ${FLOW_NAME.source}`);
    if (seen.has(flow.name)) throw new Error(`two flow files are named "${flow.name}" (.yaml and .yml)`);
    seen.add(flow.name);
  }
  return flows;
}
