/**
 * The measuring proxy's container (docs/load.md, "Where the numbers come from"): vgate's own server.ts and stats.ts
 * run in a pinned Node image, the way the ISO 8583 simulator does (framework/env/catalog/iso8583-sim.ts). The files are
 * copied into the run's directory first, so the container sees these two files and nothing else of vgate.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HOST_ALIAS, PROXY_ALIAS } from './k6.ts';

/**
 * Node 24.23.0 on Alpine 3.24 (the image the environment catalogue pins too), by the digest of its multi-architecture
 * index (`docker buildx imagetools inspect node:24.23.0-alpine3.24`, 2026-12-08).
 */
export const PROXY_DIGEST = 'sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c';
export const PROXY_IMAGE = `node:24.23.0-alpine3.24@${PROXY_DIGEST}`;

/** The proxy source files copied to the run directory, and where they sit in the container. */
export const PROXY_SOURCE_FILES = ['server.ts', 'stats.ts'] as const;
export const PROXY_DIR = '/opt/vgate-proxy';
export const OUT_DIR = '/out';
export const RESULT_FILE = 'result.json';
/** How long after the window ends a request may still be answered before it counts as unanswered (k6's graceful stop). */
export const GRACE_MS = 10_000;
/** What the app is called on the proxy's own side: the app's alias on the upstream network. */
export const UPSTREAM_ALIAS = 'vgate-upstream';

/** The files to write: `package.json` (ES modules) and the proxy's two sources. */
export function proxyFiles(): Record<string, string> {
  const dir = resolve(import.meta.dirname, 'proxy');
  const out: Record<string, string> = { 'package.json': '{"type":"module"}\n' };
  for (const file of PROXY_SOURCE_FILES) out[file] = readFileSync(resolve(dir, file), 'utf8');
  return out;
}

export interface ProxyContainer {
  name: string;
  /** The host directory holding the copied sources (mounted read-only) and the one the result is written to. */
  sourceDir: string;
  outDir: string;
  /** Where the app answers, as the proxy reaches it. */
  upstream: string;
  /** The network the app is on (sealed), or none for Docker's default bridge (a shared or host-run app). */
  upstreamNetwork?: string;
  addHost: boolean;
  windowMs: number;
  /** The statuses that count as success; none means "below 400". */
  expectStatus?: number[];
  labels: Record<string, string>;
  /** The host user, so the proxy can write the result into the directory vgate made. */
  user: string;
}

/** `docker run -d` for the proxy: unprivileged, read-only but for its result directory, bounded, nothing published. */
export function proxyArgs(c: ProxyContainer): string[] {
  return [
    'run',
    '-d',
    '--name',
    c.name,
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '512m',
    '--memory-swap',
    '512m',
    '--pids-limit',
    '256',
    '--user',
    c.user,
    ...Object.entries(c.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    ...(c.upstreamNetwork ? ['--network', c.upstreamNetwork] : []),
    ...(c.addHost ? ['--add-host', `${HOST_ALIAS}:host-gateway`] : []),
    '-v',
    `${c.sourceDir}:${PROXY_DIR}:ro`,
    '-v',
    `${c.outDir}:${OUT_DIR}`,
    PROXY_IMAGE,
    'node',
    `${PROXY_DIR}/server.ts`,
    '--upstream',
    c.upstream,
    '--window-ms',
    String(c.windowMs),
    '--grace-ms',
    String(GRACE_MS),
    '--out',
    `${OUT_DIR}/${RESULT_FILE}`,
    ...(c.expectStatus ? ['--ok-status', c.expectStatus.join(',')] : []),
  ];
}

export { PROXY_ALIAS };
