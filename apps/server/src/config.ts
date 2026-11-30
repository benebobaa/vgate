/**
 * The server's configuration, read once from the environment (apps/server/README.md lists every variable).
 * Invalid configuration fails at startup with a message naming the variable, never later at request time.
 */
import { parseSecretKey } from './secrets.ts';

export interface S3Config {
  endpoint?: string;
  bucket: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Lower-case email domains allowed to sign in; empty means any verified address of an existing user. */
  allowedDomains: string[];
  label: string;
}

export interface Config {
  port: number;
  databaseUrl: string;
  /** The schema owner's connection, for migrations only; the runtime role may then lack DDL and audit UPDATE. */
  migrationsDatabaseUrl: string;
  /** Without a trailing slash, e.g. `https://vgate.example.com`. */
  publicUrl: string;
  secureCookies: boolean;
  storage: { kind: 'fs'; dir: string } | { kind: 's3'; s3: S3Config; tempDir: string };
  oidc?: OidcConfig;
  smtp?: { url: string; from: string };
  /** VGATE_SECRET_KEY (and VGATE_SECRET_KEY_PREVIOUS while rotating): encrypts integration tokens at rest. */
  secretKey?: { current: Buffer; previous: Buffer[] };
  /** The GitHub REST API base (instance-level only, so no project can point the server elsewhere). */
  githubApiUrl: string;
  sessionTtlHours: number;
  allowPrivateWebhooks: boolean;
  dashboardDir?: string;
  maxBlobBytes: number;
  /** Stored bytes a project's bundles may reference; 0 is unlimited. */
  projectQuotaBytes: number;
  /** Pending (not yet completed) bundles one runner or one uploader may have at once. */
  maxPendingBundles: number;
  /** Use the last X-Forwarded-For hop as the client address (only behind a reverse proxy that sets it). */
  trustProxy: boolean;
  /** How often the notification worker and the garbage collector wake, in milliseconds. */
  workerIntervalMs: number;
  /** Bun's per-connection idle timeout, in seconds (uploads and completions opt out and keep their own deadlines). */
  idleTimeoutSeconds: number;
  /** The base read deadline for a JSON request body (scaled up for manifests). */
  bodyTimeoutMs: number;
  /** The absolute deadline for one notification delivery. */
  deliveryTimeoutMs: number;
  /** The notification worker's own database connections, which GitHub status deliveries hold while they send. */
  deliveryDbConnections: number;
  gcIntervalMs: number;
  /** How often the agent audit (expired leases, silent runners, evidence of finished jobs) runs; also at startup. */
  agentAuditIntervalMs: number;
  /** How long a runner's claim on a job lasts without a heartbeat, in seconds (runners on slow CI may need longer). */
  agentLeaseSeconds: number;
  /** The OIDC issuers whose CI job tokens may be exchanged for a runner credential (https only; docs/stages.md). */
  ciOidcIssuers: string[];
  /** The `aud` a CI job token must carry (VGATE_CI_OIDC_AUDIENCE; default the public URL). */
  ciOidcAudience: string;
  version: string;
}

export class ConfigError extends Error {}

/** Issuers whose job tokens are accepted unless VGATE_CI_OIDC_ISSUERS says otherwise. */
export const DEFAULT_CI_OIDC_ISSUERS = 'https://token.actions.githubusercontent.com,https://gitlab.com';

/** The longest deadline a delivery may have: it bounds the outbox lease (notify.ts outboxLeaseSeconds). */
export const MAX_DELIVERY_TIMEOUT_MS = 60_000;

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new ConfigError(`${name} must be an integer >= ${min}`);
  if (value > max) throw new ConfigError(`${name} must be at most ${max}`);
  return value;
}

/** One entry of VGATE_CI_OIDC_ISSUERS: an https URL with no credentials, query or fragment (exactly the token's `iss`). */
function ciIssuer(entry: string): string {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    throw new ConfigError(`VGATE_CI_OIDC_ISSUERS: ${entry} is not an https URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new ConfigError(
      `VGATE_CI_OIDC_ISSUERS: ${entry} must be an https URL without credentials, query or fragment`,
    );
  return entry;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  return ['1', 'true', 'yes'].includes((env[name] ?? '').toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.VGATE_DATABASE_URL;
  if (!databaseUrl) throw new ConfigError('VGATE_DATABASE_URL is required');
  const port = int(env, 'PORT', 8080, 0);
  const publicUrlRaw = env.VGATE_PUBLIC_URL || `http://localhost:${port}`;
  let publicUrl: URL;
  try {
    publicUrl = new URL(publicUrlRaw);
  } catch {
    throw new ConfigError('VGATE_PUBLIC_URL must be an absolute http(s) URL');
  }
  if (!['http:', 'https:'].includes(publicUrl.protocol))
    throw new ConfigError('VGATE_PUBLIC_URL must be an absolute http(s) URL');

  const storageKind = (env.VGATE_STORAGE || 'fs').toLowerCase();
  let storage: Config['storage'];
  if (storageKind === 'fs') {
    storage = { kind: 'fs', dir: env.VGATE_STORAGE_DIR || './data' };
  } else if (storageKind === 's3') {
    const bucket = env.VGATE_S3_BUCKET;
    if (!bucket) throw new ConfigError('VGATE_S3_BUCKET is required when VGATE_STORAGE=s3');
    storage = {
      kind: 's3',
      tempDir: env.VGATE_STORAGE_DIR || '',
      s3: {
        endpoint: env.VGATE_S3_ENDPOINT || undefined,
        bucket,
        region: env.VGATE_S3_REGION || 'us-east-1',
        accessKeyId: env.VGATE_S3_ACCESS_KEY || undefined,
        secretAccessKey: env.VGATE_S3_SECRET_KEY || undefined, // gitleaks:allow (read from the environment)
        forcePathStyle: flag(env, 'VGATE_S3_FORCE_PATH_STYLE'),
      },
    };
  } else {
    throw new ConfigError('VGATE_STORAGE must be fs or s3');
  }

  let oidc: OidcConfig | undefined;
  if (env.VGATE_OIDC_ISSUER) {
    if (!env.VGATE_OIDC_CLIENT_ID) throw new ConfigError('VGATE_OIDC_CLIENT_ID is required with VGATE_OIDC_ISSUER');
    oidc = {
      issuer: env.VGATE_OIDC_ISSUER,
      clientId: env.VGATE_OIDC_CLIENT_ID,
      clientSecret: env.VGATE_OIDC_CLIENT_SECRET || undefined,
      allowedDomains: (env.VGATE_OIDC_ALLOWED_DOMAINS ?? '')
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean),
      label: env.VGATE_OIDC_LABEL || 'Single sign-on',
    };
  }

  const smtp = env.VGATE_SMTP_URL
    ? { url: env.VGATE_SMTP_URL, from: env.VGATE_SMTP_FROM || 'vgate <vgate@localhost>' }
    : undefined;

  let secretKey: Config['secretKey'];
  if (env.VGATE_SECRET_KEY) {
    try {
      secretKey = {
        current: parseSecretKey(env.VGATE_SECRET_KEY),
        previous: env.VGATE_SECRET_KEY_PREVIOUS
          ? [parseSecretKey(env.VGATE_SECRET_KEY_PREVIOUS, 'VGATE_SECRET_KEY_PREVIOUS')]
          : [],
      };
    } catch (error) {
      throw new ConfigError((error as Error).message);
    }
  }
  const githubApiUrl = (env.VGATE_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  try {
    if (!['http:', 'https:'].includes(new URL(githubApiUrl).protocol)) throw new Error();
  } catch {
    throw new ConfigError('VGATE_GITHUB_API_URL must be an http(s) URL');
  }

  const ciOidcIssuers = [
    ...new Set(
      (env.VGATE_CI_OIDC_ISSUERS || DEFAULT_CI_OIDC_ISSUERS)
        .split(',')
        .map((entry) => entry.trim().replace(/\/+$/, ''))
        .filter(Boolean)
        .map(ciIssuer),
    ),
  ];
  const ciOidcAudience = (env.VGATE_CI_OIDC_AUDIENCE || '').trim() || publicUrl.toString().replace(/\/+$/, '');

  return {
    port,
    secretKey,
    githubApiUrl,
    databaseUrl,
    migrationsDatabaseUrl: env.VGATE_MIGRATIONS_DATABASE_URL || databaseUrl,
    publicUrl: publicUrl.toString().replace(/\/+$/, ''),
    secureCookies: publicUrl.protocol === 'https:',
    storage,
    oidc,
    smtp,
    sessionTtlHours: int(env, 'VGATE_SESSION_TTL_HOURS', 168),
    allowPrivateWebhooks: flag(env, 'VGATE_ALLOW_PRIVATE_WEBHOOKS'),
    dashboardDir: env.VGATE_DASHBOARD_DIR || undefined,
    maxBlobBytes: int(env, 'VGATE_MAX_BLOB_BYTES', 512 * 1024 * 1024),
    projectQuotaBytes: int(env, 'VGATE_PROJECT_QUOTA_BYTES', 50 * 1024 ** 3, 0),
    maxPendingBundles: int(env, 'VGATE_MAX_PENDING_BUNDLES', 20),
    trustProxy: flag(env, 'VGATE_TRUST_PROXY'),
    workerIntervalMs: int(env, 'VGATE_WORKER_INTERVAL_MS', 5000),
    idleTimeoutSeconds: int(env, 'VGATE_IDLE_TIMEOUT_S', 60),
    bodyTimeoutMs: int(env, 'VGATE_BODY_TIMEOUT_MS', 10_000),
    deliveryTimeoutMs: int(env, 'VGATE_DELIVERY_TIMEOUT_MS', 10_000, 1, MAX_DELIVERY_TIMEOUT_MS),
    deliveryDbConnections: int(env, 'VGATE_DELIVERY_DB_CONNECTIONS', 3, 1, 8),
    gcIntervalMs: int(env, 'VGATE_GC_INTERVAL_MS', 15 * 60 * 1000),
    agentAuditIntervalMs: int(env, 'VGATE_AGENT_AUDIT_INTERVAL_MS', 60 * 60 * 1000),
    agentLeaseSeconds: int(env, 'VGATE_AGENT_LEASE_SECONDS', 120, 30, 3600),
    ciOidcIssuers,
    ciOidcAudience,
    version: env.VGATE_VERSION || process.env.npm_package_version || '0.1.1',
  };
}
