/**
 * The runtime checkout that holds vgate's own sources and the `node_modules` they bundle from, for the kinds that write
 * vgate's code into their container (grpc-sim, iso8583-sim): `VGATE_RUNTIME` when something set it (cli/runtime.ts does,
 * in the CLI process and for every step it starts), else the checkout this file is in. In the standalone binary this
 * file's own directory is Bun's virtual file system, which holds no sources: the runtime is the extracted copy.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** `needs`: paths relative to the runtime root that must exist for a candidate to be usable. */
export function findRuntimeRoot(kind: string, needs: readonly string[]): string {
  const candidates = [process.env.VGATE_RUNTIME, resolve(import.meta.dirname, '../../..')].filter(
    (dir): dir is string => typeof dir === 'string' && dir !== '',
  );
  const usable = candidates.find((dir) => needs.every((need) => existsSync(join(dir, need))));
  if (!usable) {
    throw new Error(
      `${kind}: no runtime with ${needs.join(' and ')} in ${candidates.join(' or ')} ` +
        '(run `vgate doctor --fix` to extract and install the runtime)',
    );
  }
  return usable;
}
