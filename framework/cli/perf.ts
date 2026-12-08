/**
 * Runs a k6 script of a service with its environment and a seeded user's token. Outside the gate: a smoke-level
 * check that latency and error-rate thresholds hold, not a load test (`vgate load` is the gate's load test,
 * docs/load.md). k6 runs from the same pinned official image as `vgate load`, as a container of its own, with the
 * script mounted read-only and the summary written to <reports>/perf.
 *
 *   tsx framework/cli/perf.ts --service example [--script smoke] [--user reader]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';
import { Auth } from '../auth/auth.ts';
import { loadService, reportsDir } from '../config.ts';
import { containerUrl, HOST_ALIAS, K6_IMAGE } from '../load/k6.ts';
import { sharedEnvironmentRefusal } from '../load/refusal.ts';
import { fail, parseArgs, str } from './args.ts';

const args = parseArgs(process.argv.slice(2));
const svc = loadService(str(args.service));
// Load against a shared environment (staging, production) is a decision, never a default: the environment says so.
const refusal = sharedEnvironmentRefusal(svc);
if (refusal) fail(refusal);
const name = str(args.script, 'smoke') as string;
// The script may sit in a subdirectory of perf/ (`--script api/smoke`) and import from anywhere in the service, as it
// did when k6 ran on the host; it may not leave the service directory.
const serviceDir = realpathSync(svc.dir);
const script = resolve(serviceDir, 'perf', `${name}.ts`);
if (!existsSync(script)) fail(`No k6 script at ${script}`);
if (!realpathSync(script).startsWith(serviceDir + sep)) fail(`The k6 script ${name} is outside the service directory`);
if (/[:,]/.test(serviceDir)) fail('The service directory has a ":" or "," in its path: docker cannot mount it');
const user = str(args.user) ?? Object.keys(svc.env.users)[0] ?? fail('No seeded users');
if (!svc.env.users[user]) fail(`No user "${user}" in ${svc.name} ${svc.env.name}`);
const auth = new Auth(svc.env);
// The script gets the credential and, for services that do not use `Authorization: Bearer`, where it goes.
const token = (await auth.credential(user)) ?? '';
const [authHeader, authValue] = Object.entries(token ? auth.header(token) : {})[0] ?? ['', ''];

const outDir = resolve(reportsDir, 'perf');
mkdirSync(outDir, { recursive: true });
const { url, viaHost } = containerUrl(svc.env.baseUrl);
const inside = `/service/${realpathSync(script)
  .slice(serviceDir.length + 1)
  .split(sep)
  .join('/')}`;
const result = spawnSync(
  'docker',
  [
    'run',
    '--rm',
    // Like `vgate load`'s container: read-only, no capabilities, bounded. It runs as the person running vgate, so it
    // writes its summary into their directory without that directory being open to everyone.
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '1536m',
    '--memory-swap',
    '1536m',
    '--pids-limit',
    '1024',
    ...(viaHost ? ['--add-host', `${HOST_ALIAS}:host-gateway`] : []),
    '-v',
    `${serviceDir}:/service:ro`,
    '-v',
    `${outDir}:/out`,
    '-e',
    'K6_NO_USAGE_REPORT=true',
    '-e',
    'HOME=/tmp',
    '-e',
    `BASE_URL=${url}`,
    // Bare names: the values travel in the docker client's environment, never in its argument list.
    '-e',
    'TOKEN',
    '-e',
    'AUTH_HEADER',
    '-e',
    'AUTH_VALUE',
    K6_IMAGE,
    'run',
    '--quiet',
    '--summary-export',
    `/out/${svc.name}-${name.replaceAll('/', '-')}.json`,
    inside,
  ],
  {
    stdio: 'inherit',
    env: { ...withoutJudgeSecrets(process.env), TOKEN: token, AUTH_HEADER: authHeader, AUTH_VALUE: authValue },
  },
);
process.exit(result.status ?? 1);
