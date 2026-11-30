/** The Maestro flows of a mobile service: the `*.yaml` files directly in its flows directory. */
import { existsSync, readdirSync, statSync } from 'node:fs';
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

/** Flows in name order. Throws on a name that cannot be a report path, or two files with one name. */
export function listFlows(dir: string): Flow[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const flows = readdirSync(dir)
    .filter(
      (file) => /\.ya?ml$/i.test(file) && !NOT_FLOWS.has(file.toLowerCase()) && statSync(join(dir, file)).isFile(),
    )
    .sort()
    .map((file) => ({ name: file.replace(/\.ya?ml$/i, ''), file: join(dir, file) }));
  const seen = new Set<string>();
  for (const flow of flows) {
    if (!FLOW_NAME.test(flow.name))
      throw new Error(`flow file "${flow.name}": a flow's name must match ${FLOW_NAME.source}`);
    if (seen.has(flow.name)) throw new Error(`two flow files are named "${flow.name}" (.yaml and .yml)`);
    seen.add(flow.name);
  }
  return flows;
}
