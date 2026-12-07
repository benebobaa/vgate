/**
 * IBM MQ Advanced for Developers (docs/legacy.md, "IBM MQ"). The image starts only with IBM's developer licence
 * accepted, and vgate never accepts it for anyone: `acceptLicense: true` must be written in service.yaml. Published
 * for amd64 only, so it runs under emulation on arm64 hosts.
 *
 * Configuration is mounted read-only from `<envDir>/<name>/`:
 * - `/run/secrets/mqAppPassword` and `/run/secrets/mqAdminPassword` (replacing the deprecated MQ_*_PASSWORD env vars)
 * - `/etc/mqm/web/installations/Installation1/servers/mqweb/mqwebuser.xml` enabling plain HTTP on port 9080 inside the
 *   sealed environment, so tests use the messaging REST API without any TLS bypass
 * - `/etc/mqm/99-vgate.mqsc` defining each declared queue and granting the `app` user BROWSE/GET/INQ/PUT on it
 */
import { join } from 'node:path';
import type { DependencyKind, KindContext } from './types.ts';

/** IBM's License Information document for IBM MQ Advanced for Developers 9.4 (L-HYGL-6STWD6). */
export const IBM_MQ_LICENSE_URL = 'https://www.ibm.com/support/customer/csol/terms/?id=L-HYGL-6STWD6';

export const IBM_MQ_DEFAULT_QUEUE_MANAGER = 'QM1';
export const IBM_MQ_DEFAULT_APP_USER = 'app';
export const IBM_MQ_DEFAULT_APP_PASSWORD = 'vgate-dev-app';
export const IBM_MQ_DEFAULT_ADMIN_PASSWORD = 'vgate-dev-admin';
export const IBM_MQ_DEFAULT_CHANNEL = 'DEV.APP.SVRCONN';

const MQ_NAME = /^[A-Za-z0-9][A-Za-z0-9._]{0,47}$/;
const MQWEB_HTTP_PORT = 9080;

const MQWEB_USER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<server>
  <variable name="httpPort" value="${MQWEB_HTTP_PORT}"/>
</server>
`;

export interface IbmMqOptions {
  queueManager: string;
  appPassword: string;
  adminPassword: string;
  queues: string[];
}

function readSecret(ctx: KindContext, key: 'appPassword' | 'adminPassword', fallback: string): string {
  const raw = ctx.options[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || raw === '' || /[\r\n\0]/.test(raw))
    throw new Error(`${ctx.name}.${key} must be a non-empty single-line string`);
  return raw;
}

function readQueueManager(ctx: KindContext): string {
  const raw = ctx.options.queueManager;
  if (raw === undefined) return IBM_MQ_DEFAULT_QUEUE_MANAGER;
  if (typeof raw !== 'string' || !MQ_NAME.test(raw))
    throw new Error(`${ctx.name}.queueManager must be a valid MQ name (1-48 of A-Z a-z 0-9 . _)`);
  return raw;
}

function readQueues(ctx: KindContext): string[] {
  const raw = ctx.options.queues;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === 'string' && MQ_NAME.test(name)))
    throw new Error(`${ctx.name}.queues must be a list of valid MQ queue names (1-48 of A-Z a-z 0-9 . _)`);
  return [...new Set(raw as string[])];
}

/** Validates the IBM MQ options (including explicit licence acceptance) and returns the resolved values. */
export function ibmMqOptions(ctx: KindContext): IbmMqOptions {
  if (ctx.options.acceptLicense !== true) {
    throw new Error(
      `IBM MQ starts only with IBM's developer licence accepted; read ${IBM_MQ_LICENSE_URL} and set acceptLicense: true on ${ctx.name}`,
    );
  }
  return {
    queueManager: readQueueManager(ctx),
    appPassword: readSecret(ctx, 'appPassword', IBM_MQ_DEFAULT_APP_PASSWORD),
    adminPassword: readSecret(ctx, 'adminPassword', IBM_MQ_DEFAULT_ADMIN_PASSWORD),
    queues: readQueues(ctx),
  };
}

/** MQSC script defining every custom queue and granting `app` access (10-dev.mqsc only authorises `DEV.**`). */
export function ibmMqQueuesScript(queues: string[]): string {
  return (
    queues
      .flatMap((queue) => [
        `DEFINE QLOCAL('${queue}') REPLACE`,
        `SET AUTHREC PROFILE('${queue}') PRINCIPAL('${IBM_MQ_DEFAULT_APP_USER}') OBJTYPE(QUEUE) AUTHADD(BROWSE,GET,INQ,PUT)`,
      ])
      .join('\n') + '\n'
  );
}

export const ibmmq: DependencyKind = {
  kind: 'ibmmq',
  defaultImage: 'icr.io/ibm-messaging/mq:9.4.5.1-r1',
  platform: 'linux/amd64',
  ports: { main: 1414, rest: MQWEB_HTTP_PORT },
  environment: (ctx) => {
    const opts = ibmMqOptions(ctx);
    return {
      LICENSE: 'accept',
      MQ_QMGR_NAME: opts.queueManager,
    };
  },
  files: (ctx) => {
    const opts = ibmMqOptions(ctx);
    const out: Record<string, string> = {
      mqAppPassword: opts.appPassword,
      mqAdminPassword: opts.adminPassword,
      'mqwebuser.xml': MQWEB_USER_XML,
    };
    if (opts.queues.length > 0) out['99-vgate.mqsc'] = ibmMqQueuesScript(opts.queues);
    return out;
  },
  mounts: (ctx) => {
    const opts = ibmMqOptions(ctx);
    if (!ctx.envDir) throw new Error(`ibmmq ${ctx.name}: envDir is required to mount secret and configuration files`);
    const dir = join(ctx.envDir, ctx.name);
    const out: Record<string, string> = {
      [join(dir, 'mqAppPassword')]: '/run/secrets/mqAppPassword',
      [join(dir, 'mqAdminPassword')]: '/run/secrets/mqAdminPassword',
      [join(dir, 'mqwebuser.xml')]: '/etc/mqm/web/installations/Installation1/servers/mqweb/mqwebuser.xml',
    };
    if (opts.queues.length > 0) out[join(dir, '99-vgate.mqsc')] = '/etc/mqm/99-vgate.mqsc';
    return out;
  },
  // chkmqready exits 0 once the queue manager accepts connections, a few seconds before mqweb finishes booting.
  // Verify the messaging REST API responds too so tests never race Liberty startup.
  health: {
    exec: [
      'sh',
      '-c',
      `chkmqready && curl -sf -u "${IBM_MQ_DEFAULT_APP_USER}:$(cat /run/secrets/mqAppPassword)" "http://127.0.0.1:${MQWEB_HTTP_PORT}/ibmmq/rest/v3/messaging/qmgr/\${MQ_QMGR_NAME}/queue/DEV.QUEUE.1/messagelist?limit=1" >/dev/null`, // gitleaks:allow (the password is read from its secret file)
    ],
  },
  healthTimeout: 240,
  exports: (endpoint, ctx) => {
    const opts = ibmMqOptions(ctx);
    return {
      host: endpoint.host,
      port: String(endpoint.ports.main),
      channel: IBM_MQ_DEFAULT_CHANNEL,
      queueManager: opts.queueManager,
      appUser: IBM_MQ_DEFAULT_APP_USER,
      appPassword: opts.appPassword,
      restUrl: `http://${endpoint.host}:${endpoint.ports.rest}`,
    };
  },
};
