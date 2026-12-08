/**
 * OpenBao (MPL-2.0 fork of Vault) in dev mode (in-memory storage, KV v2 mounted at `secret/`). Same options, exports,
 * and `Secrets` HTTP helper as `vault`; uses the `bao` CLI and `BAO_*` environment variables.
 */
import type { DependencyKind } from './types.ts';
import { vaultHealth, vaultOptions, vaultSeedCommands, vaultSeedFiles, vaultSeedMounts } from './vault.ts';

export const openbao: DependencyKind = {
  kind: 'openbao',
  defaultImage: 'openbao/openbao:2.6.6',
  ports: { main: 8200 },
  environment: (ctx) => {
    const { token } = vaultOptions(ctx);
    return {
      BAO_DEV_ROOT_TOKEN_ID: token,
      BAO_DEV_LISTEN_ADDRESS: '0.0.0.0:8200',
      BAO_ADDR: 'http://127.0.0.1:8200',
      // Soft Go heap limit keeps OpenBao's RSS small on a 7 GB CI runner running several dependencies.
      GOMEMLIMIT: '256MiB',
    };
  },
  command: (ctx) => {
    vaultOptions(ctx);
    return ['server', '-dev', '-dev-no-store-token'];
  },
  health: { exec: vaultHealth('bao', 'BAO_ADDR', 'BAO_TOKEN', 'BAO_DEV_ROOT_TOKEN_ID') },
  healthTimeout: 60,
  files: vaultSeedFiles,
  mounts: vaultSeedMounts,
  setup: (ctx) => vaultSeedCommands(ctx, 'bao', 'BAO_ADDR', 'BAO_TOKEN', 'BAO_DEV_ROOT_TOKEN_ID'),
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
