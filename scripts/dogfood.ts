/**
 * Dogfood: vgate's own CI pushes the evidence of its own gate to a throwaway vgate server and checks what the server
 * made of it (.github/workflows/ci.yml, job `dogfood`; docs/ci.md). Two steps around the push, which runs on its own
 * with only the runner's secrets:
 *
 *   tsx scripts/dogfood.ts bootstrap --server <url> --token-file <file>
 *       the first admin (POST /auth/setup, once), sign-in, project `vgate`, a one-time enrolment token into <file> (0600)
 *   tsx scripts/dogfood.ts verify --server <url> --reports-root <dir> --services a,b,c [--require-screenshots a,b]
 *       one gate run per service whose outcome is its verdict.json's, every screenshot the gate wrote in the run as a
 *       screenshot, every file downloadable with the type the server must serve it as and the bytes it was pushed
 *       with, change.id = pr-<n> on a pull request, the audit chain intact; a summary to $GITHUB_STEP_SUMMARY
 *
 * An entry of --services is `<service>` (reports in reports-<service>) or `<service>:<variant>` (reports in
 * reports-<service>-<variant>): one service gated in several jobs, as example-mobile is, once per platform
 * (`example-mobile:android`, `example-mobile:ios`). Each variant is one gate run of that service on the server, found
 * by the verdict.json it pushed. --require-screenshots names entries, or a service to require it of all its variants.
 *
 * The admin's password comes from DOGFOOD_ADMIN_PASSWORD or the file DOGFOOD_ADMIN_PASSWORD_FILE (never a flag).
 * Both commands can run again on the same server. Exit 0 when everything holds, 1 with every failure listed.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs, str } from '../framework/cli/args.ts';
import { servedAs } from '../packages/schema/bundle.ts';
import { outcomeFor } from '../cli/push.ts';

const PROJECT = 'vgate';
const ADMIN_EMAIL = process.env.DOGFOOD_ADMIN_EMAIL || 'dogfood-admin@example.test';
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

class Failure extends Error {}
const die = (message: string): never => {
  throw new Failure(message);
};

function adminPassword(): string {
  const file = process.env.DOGFOOD_ADMIN_PASSWORD_FILE;
  const password = file ? readFileSync(file, 'utf8').trim() : (process.env.DOGFOOD_ADMIN_PASSWORD ?? '');
  if (password.length < 12)
    die('Set DOGFOOD_ADMIN_PASSWORD (or DOGFOOD_ADMIN_PASSWORD_FILE) to a password of 12 characters or more');
  return password;
}

interface Reply<T> {
  status: number;
  headers: Headers;
  body: T;
  bytes: Buffer;
}

/** A dashboard user's session: the cookie and the CSRF token every state-changing request carries. */
class Session {
  private cookie = '';
  private csrf = '';
  constructor(readonly server: string) {}

  async request<T = Record<string, unknown>>(method: string, path: string, json?: unknown): Promise<Reply<T>> {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf && method !== 'GET') headers['x-vgate-csrf'] = this.csrf;
    if (json !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${this.server}/api/v1${path}`, {
        method,
        headers,
        body: json === undefined ? undefined : JSON.stringify(json),
        redirect: 'manual',
      });
    } catch (error) {
      return die(`${method} ${path}: the server at ${this.server} cannot be reached (${(error as Error).message})`);
    }
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      const [name, value] = pair.split('=');
      if (name.endsWith('vgate_session')) this.cookie = value ? `${name}=${value}` : '';
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    let body: unknown = undefined;
    if ((res.headers.get('content-type') ?? '').startsWith('application/json') && bytes.length > 0) {
      try {
        body = JSON.parse(bytes.toString('utf8'));
      } catch {
        body = undefined;
      }
    }
    const token = (body as { csrfToken?: unknown } | undefined)?.csrfToken;
    if (typeof token === 'string') this.csrf = token;
    return { status: res.status, headers: res.headers, body: body as T, bytes };
  }

  /** The body of a reply that must have `status`, else a failure naming the call and the server's message. */
  async expect<T = Record<string, unknown>>(method: string, path: string, status: number[], json?: unknown) {
    const reply = await this.request<T>(method, path, json);
    if (!status.includes(reply.status)) {
      const message = (reply.body as { message?: unknown } | undefined)?.message;
      die(
        `${method} ${path} answered ${reply.status}, expected ${status.join(' or ')}${typeof message === 'string' ? `: ${message}` : ''}`,
      );
    }
    return reply;
  }
}

async function waitUntilReady(server: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${server}/readyz`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  die(`the server at ${server} was not ready within 90s (${last}); see its log`);
}

/** Signed in as the dogfood admin, creating it first on a fresh server. */
async function signIn(server: string): Promise<Session> {
  const password = adminPassword();
  const session = new Session(server);
  const setup = await session.expect<{ needed?: boolean }>('GET', '/auth/setup', [200]);
  if (setup.body?.needed === true) {
    await session.expect('POST', '/auth/setup', [201], { email: ADMIN_EMAIL, name: 'Dogfood admin', password });
    console.log(`created the first admin ${ADMIN_EMAIL}`);
  }
  const login = await session.request('POST', '/auth/login', { email: ADMIN_EMAIL, password });
  if (login.status !== 200)
    die(
      `cannot sign in as ${ADMIN_EMAIL} (HTTP ${login.status}): this server was set up with another admin or password`,
    );
  return session;
}

async function bootstrap(server: string, tokenFile: string): Promise<void> {
  await waitUntilReady(server);
  const session = await signIn(server);
  const project = await session.request('GET', `/projects/${PROJECT}`);
  if (project.status === 404) {
    await session.expect('POST', '/projects', [201], { slug: PROJECT, name: 'vgate (dogfood)' });
    console.log(`created project ${PROJECT}`);
  } else if (project.status !== 200) die(`GET /projects/${PROJECT} answered ${project.status}`);
  const issued = await session.expect<{ token?: string }>(
    'POST',
    `/projects/${PROJECT}/enrollment-tokens`,
    [200, 201],
    {},
  );
  const token = issued.body?.token;
  if (typeof token !== 'string' || token === '') die('the server issued no enrolment token');
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  console.log(`enrolment token for ${PROJECT} written to ${tokenFile}`);
}

/** Every image under test-results/ and ui/ of a reports directory: what push sends as screenshots. */
function screenshotsIn(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && IMAGE.test(name)) out.push(relative(dir, path).split(sep).join('/'));
    }
  };
  for (const sub of ['test-results', 'ui']) if (existsSync(join(dir, sub))) walk(join(dir, sub));
  return out.sort();
}

/** One --services entry: a service, and the variant of it a job gated (`example-mobile:ios`), when there is one. */
interface Target {
  /** The entry as written: what --require-screenshots and the summary name. */
  id: string;
  service: string;
  variant?: string;
  /** The reports artifact directories to look for under --reports-root, in order. */
  dirs: string[];
}

function targetOf(entry: string): Target {
  const [service, variant, ...rest] = entry.split(':');
  if (!service || variant === '' || rest.length > 0)
    die(`--services entry "${entry}": use <service> or <service>:<variant>`);
  return variant === undefined
    ? { id: service, service, dirs: [`reports-${service}`, service] }
    : { id: entry, service, variant, dirs: [`reports-${service}-${variant}`] };
}

/** The mobile platforms a verdict.json says it ran or declared, e.g. `android`, `ios`: what a variant is checked against. */
function mobilePlatforms(payload: Record<string, unknown>): string[] {
  const devices = (payload.mobile as { devices?: Array<{ platform?: unknown }> } | undefined)?.devices ?? [];
  return [...new Set(devices.map((d) => String(d.platform)))];
}

interface RunFile {
  path: string;
  sha256: string;
  size: number;
  mediaType: string;
  role: string;
  kind?: string;
  test?: string;
}

interface Run {
  id: string;
  service: string | null;
  kind: string;
  outcome: string;
  verdict: string;
  change?: { id: string; revert?: boolean } | null;
  files?: RunFile[];
}

async function verify(
  server: string,
  reportsRoot: string,
  services: string[],
  requireScreenshots: string[],
): Promise<void> {
  const session = await signIn(server);
  const failures: string[] = [];
  const fail = (message: string) => {
    failures.push(message);
    console.log(`FAIL ${message}`);
  };
  const ok = (message: string) => console.log(`ok   ${message}`);
  const pr = /^refs\/pull\/(\d+)\/merge$/.exec(process.env.GITHUB_REF ?? '');
  const runs = (await session.expect<{ items: Run[] }>('GET', `/projects/${PROJECT}/runs?kind=gate&limit=200`, [200]))
    .body.items;
  const rows: string[] = [];

  const targets = services.map(targetOf);
  for (const target of targets) {
    const { service } = target;
    const label = target.id;
    const dir = target.dirs.map((d) => join(reportsRoot, d)).find((d) => existsSync(d));
    const mine = runs.filter((r) => r.service === service);
    // A service gated in several jobs (variants) has one run per variant that made a verdict.
    const finished = targets.filter(
      (t) =>
        t.service === service &&
        t.dirs.map((d) => join(reportsRoot, d)).some((d) => existsSync(join(d, 'verdict.json'))),
    ).length;
    // A gate that uploaded nothing, or stopped before its verdict, is the gate's problem (it already failed the pull
    // request): nothing was there to push, so nothing may be on the server either.
    if (!dir || !existsSync(join(dir, 'verdict.json'))) {
      const why = !dir ? 'no reports artifact' : 'no verdict.json (the gate did not finish)';
      if (mine.length > finished)
        fail(`${label}: ${why}, yet ${mine.length} gate run(s) on the server for ${finished} verdict(s)`);
      else ok(`${label}: ${why}; nothing pushed`);
      rows.push(`| ${label} | ${why} | 0 | 0 |`);
      continue;
    }
    const verdictFile = join(dir, 'verdict.json');
    const raw = JSON.parse(readFileSync(verdictFile, 'utf8')) as Record<string, unknown>;
    const payload = (raw.signature && raw.payload ? raw.payload : raw) as Record<string, unknown>;
    const expected = outcomeFor('gate', payload);
    const testsRan = Number((payload.tests as { total?: unknown } | undefined)?.total ?? 0) > 0;
    if (mine.length !== finished) {
      fail(`${label}: ${mine.length} gate runs of ${service} on the server, expected ${finished}`);
      continue;
    }
    let summary: Run = mine[0];
    if (target.variant !== undefined) {
      // Which of the service's runs is this variant's: the one whose pushed verdict.json is this file, byte for byte.
      const sha = createHash('sha256').update(readFileSync(verdictFile)).digest('hex');
      let found: Run | undefined;
      for (const candidate of mine) {
        const files = (await session.expect<Run>('GET', `/runs/${candidate.id}`, [200])).body.files ?? [];
        if (files.some((f) => f.path === 'verdict.json' && f.sha256 === sha)) found = candidate;
      }
      if (!found) {
        fail(`${label}: none of the ${mine.length} runs of ${service} on the server has this verdict.json`);
        continue;
      }
      summary = found;
    }
    if (summary.outcome === expected) ok(`${label}: one run, outcome ${summary.outcome} as verdict.json says`);
    else fail(`${label}: the run's outcome is ${summary.outcome}, verdict.json's is ${expected}`);

    if (pr) {
      const want = `pr-${pr[1]}`;
      if (summary.change === undefined) fail(`${label}: the server does not report the run's change (needs M2a)`);
      else if (summary.change?.id !== want)
        fail(`${label}: change.id is ${summary.change?.id ?? 'none'}, expected ${want}`);
      else ok(`${label}: change.id ${want}`);
    }

    const run = (await session.expect<Run>('GET', `/runs/${summary.id}`, [200])).body;
    const files = run.files ?? [];
    const shots = screenshotsIn(dir);
    const missing = shots.filter((path) => !files.some((f) => f.path === path && f.kind === 'screenshot'));
    if (missing.length > 0) fail(`${label}: screenshots the gate wrote are not in the run: ${missing.join(', ')}`);
    else if (shots.length > 0) ok(`${label}: all ${shots.length} screenshots in the run`);
    // Every browser test takes a screenshot (playwright.config.ts), and so does every mobile flow (docs/mobile.md
    // coverage): none at all, when tests ran or the gate drove devices, is a dogfood problem.
    const wanted = requireScreenshots.includes(label) || requireScreenshots.includes(service);
    if (wanted && (testsRan || mobilePlatforms(payload).length > 0) && shots.length === 0)
      fail(`${label}: its tests ran but left no screenshot, and this service must have some`);
    const labelled = files.filter((f) => f.kind === 'screenshot' && f.test).length;
    if (shots.length > 0) ok(`${label}: ${labelled} of ${shots.length} screenshots labelled with their test`);

    let downloaded = 0;
    for (const file of files) {
      const got = await session.request('GET', `/runs/${run.id}/files/${file.sha256}`);
      const type = got.headers.get('content-type');
      const want = servedAs(file.mediaType).contentType;
      if (got.status !== 200) fail(`${label}: ${file.path} answered ${got.status}`);
      else if (type !== want) fail(`${label}: ${file.path} served as ${type ?? 'nothing'}, expected ${want}`);
      else if (createHash('sha256').update(got.bytes).digest('hex') !== file.sha256)
        fail(`${label}: ${file.path} came back with other bytes than were pushed`);
      else downloaded++;
    }
    if (downloaded === files.length) ok(`${label}: all ${files.length} files download with their types and bytes`);
    rows.push(`| ${label} | ${summary.outcome} | ${files.length} | ${shots.length} |`);
  }

  const audit = await session.expect<{ ok?: boolean; message?: string }>('GET', '/audit/verify', [200]);
  if (audit.body?.ok === true) ok('the audit chain verifies');
  else fail(`the audit chain does not verify: ${JSON.stringify(audit.body)}`);

  const report = [
    `### Dogfood: the gate's evidence on a throwaway vgate server`,
    '',
    '| service | outcome | files | screenshots |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    failures.length === 0
      ? 'Every check held.'
      : `**${failures.length} failed:**\n\n${failures.map((f) => `- ${f}`).join('\n')}`,
    '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  else console.log(`\n${report}`);
  if (failures.length > 0) die(`${failures.length} dogfood check(s) failed`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [command] = args._;
  const server = str(args.server)?.replace(/\/+$/, '');
  if (!server) die('Pass --server <url>');
  if (command === 'bootstrap') {
    const tokenFile = str(args['token-file']) ?? die('Pass --token-file <file> (where the enrolment token goes)');
    return bootstrap(server!, tokenFile);
  }
  if (command === 'verify') {
    const list = (value: string | undefined) =>
      (value ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const services = list(str(args.services));
    if (services.length === 0) die('Pass --services a,b,c');
    const reportsRoot =
      str(args['reports-root']) ?? die('Pass --reports-root <dir> (the downloaded reports artifacts)');
    return verify(server!, reportsRoot, services, list(str(args['require-screenshots'])));
  }
  die('Usage: tsx scripts/dogfood.ts bootstrap|verify ... (see the comment at the top)');
}

main().catch((error: unknown) => {
  console.error(error instanceof Failure ? `dogfood: ${error.message}` : error);
  process.exitCode = 1;
});
