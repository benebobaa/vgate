/**
 * HashiCorp Vault in dev mode (in-memory storage, KV v2 mounted at `secret/`). Licence: BUSL-1.1 (no container
 * acceptance step). Options: `token` (default `vgate-dev-root-token`: a fixed non-secret sealed-environment default),
 * `secrets` (`{ path: { key: value } }`, written to KV v2 under `secret/` once healthy). Exports: `url`, `host`,
 * `port`, `token`.
 */
import { join } from 'node:path';
import { hasControl } from '../../batch/values.ts';
import type { DependencyKind, KindContext } from './types.ts';

const ALLOWED_OPTIONS = new Set(['token', 'secrets']);
export const VAULT_DEFAULT_TOKEN = 'vgate-dev-root-token';

const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

export type SecretData = Record<string, string | number | boolean>;

export interface VaultOptions {
  token: string;
  secrets: Record<string, SecretData>;
}

/** Validates a KV v2 relative path (no leading/trailing slash, no `..`, no query/fragment or control chars). */
export function validateSecretPath(path: string, where: string): string {
  if (typeof path !== 'string' || path === '' || hasControl(path))
    throw new Error(`${where}: secret path must be a non-empty relative path`);
  const segments = path.split('/');
  for (const segment of segments) {
    if (!PATH_SEGMENT.test(segment) || segment === '.' || segment === '..')
      throw new Error(
        `${where}: secret path ${JSON.stringify(path)} has invalid segment ${JSON.stringify(segment)} (use letters, digits, . _ -)`,
      );
  }
  return path;
}

/** Shared option validation for both `vault` and `openbao`. */
export function vaultOptions(ctx: KindContext): VaultOptions {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown option(s): ${unknown.join(', ')}`);

  const rawToken = ctx.options.token;
  const token = rawToken === undefined ? VAULT_DEFAULT_TOKEN : rawToken;
  if (typeof token !== 'string' || token === '' || hasControl(token))
    throw new Error(`${ctx.name}.token must be a non-empty single-line string without control characters`);

  const rawSecrets = ctx.options.secrets;
  const secrets: Record<string, SecretData> = {};
  if (rawSecrets !== undefined) {
    if (!rawSecrets || typeof rawSecrets !== 'object' || Array.isArray(rawSecrets))
      throw new Error(`${ctx.name}.secrets must be a map of path -> { key: value }`);
    for (const [path, value] of Object.entries(rawSecrets as Record<string, unknown>)) {
      validateSecretPath(path, `${ctx.name}.secrets`);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error(`${ctx.name}.secrets.${path} must be a map of key -> primitive value`);
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) throw new Error(`${ctx.name}.secrets.${path} must contain at least one key`);
      const data: SecretData = {};
      for (const [k, v] of entries) {
        if (k === '' || hasControl(k))
          throw new Error(`${ctx.name}.secrets.${path}: key ${JSON.stringify(k)} must be a non-empty printable string`);
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
          throw new Error(`${ctx.name}.secrets.${path}.${k} must be a string, number, or boolean (got ${typeof v})`);
        data[k] = v;
      }
      secrets[path] = data;
    }
  }
  return { token, secrets };
}

/** The seed secrets as files the server's CLI reads (`kv put <path> @file`): values never travel in a command line. */
export function vaultSeedFiles(ctx: KindContext): Record<string, string> {
  const files: Record<string, string> = {};
  Object.values(vaultOptions(ctx).secrets).forEach((data, index) => {
    files[`seed-${index}.json`] = JSON.stringify(data);
  });
  return files;
}

export function vaultSeedMounts(ctx: KindContext): Record<string, string> {
  const count = Object.keys(vaultOptions(ctx).secrets).length;
  if (count === 0) return {};
  if (!ctx.envDir) throw new Error(`${ctx.name}: envDir is required to mount the seed secret files`);
  const mounts: Record<string, string> = {};
  for (let index = 0; index < count; index += 1)
    mounts[join(ctx.envDir, ctx.name, `seed-${index}.json`)] = `/vgate-seed/${index}.json`;
  return mounts;
}

/** `<cli> kv put secret/<path> @/vgate-seed/<n>.json` for each seed secret; only the path is in the command. */
export function vaultSeedCommands(
  ctx: KindContext,
  cli: 'vault' | 'bao',
  addrEnv: string,
  tokenEnv: string,
  rootEnv: string,
): string[][] {
  return Object.keys(vaultOptions(ctx).secrets).map((path, index) => [
    'sh',
    '-c',
    `${addrEnv}=http://127.0.0.1:8200 ${tokenEnv}="$${rootEnv}" ${cli} kv put "secret/$1" "@/vgate-seed/$2.json" >/dev/null`,
    'sh',
    path,
    String(index),
  ]);
}

/**
 * Healthy only when the server is unsealed AND `secret/` is mounted as KV v2: `status` alone is true a moment before a
 * dev server has finished mounting and upgrading it, and a seed or a test would fail on a 404.
 */
export function vaultHealth(cli: 'vault' | 'bao', addrEnv: string, tokenEnv: string, rootEnv: string): string[] {
  const env = `${addrEnv}=http://127.0.0.1:8200 ${tokenEnv}="$${rootEnv}"`;
  return [
    'sh',
    '-c',
    `${env} ${cli} status >/dev/null && out=$(${env} ${cli} read -format=json sys/internal/ui/mounts/secret) && ` +
      `echo "$out" | grep -Eq '"type": *"kv"' && echo "$out" | grep -Eq '"version": *"2"'`,
  ];
}

export const vault: DependencyKind = {
  kind: 'vault',
  defaultImage: 'hashicorp/vault:1.21.4',
  ports: { main: 8200 },
  environment: (ctx) => {
    const { token } = vaultOptions(ctx);
    return {
      VAULT_DEV_ROOT_TOKEN_ID: token,
      VAULT_DEV_LISTEN_ADDRESS: '0.0.0.0:8200',
      VAULT_ADDR: 'http://127.0.0.1:8200',
      // Soft Go heap limit keeps Vault's RSS small on a 7 GB CI runner running several dependencies.
      GOMEMLIMIT: '256MiB',
    };
  },
  command: (ctx) => {
    vaultOptions(ctx);
    return ['server', '-dev', '-dev-no-store-token'];
  },
  health: { exec: vaultHealth('vault', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_DEV_ROOT_TOKEN_ID') },
  healthTimeout: 60,
  files: vaultSeedFiles,
  mounts: vaultSeedMounts,
  setup: (ctx) => vaultSeedCommands(ctx, 'vault', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_DEV_ROOT_TOKEN_ID'),
  exports: (endpoint, ctx) => {
    const { token } = vaultOptions(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `http://${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      token,
    };
  },
};
