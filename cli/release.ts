/**
 * `vgate release create` and `vgate promote`: the stage ladder from the pipeline's side (docs/stages.md).
 *
 * - `release create` records what CI built (a version, its commit and one image digest per service) with a signed
 *   runner request: an enrolled runner's key, or an ephemeral CI credential (`--oidc`, cli/ci-oidc.ts).
 * - `promote --release V --to S` asks the server to record the promotion; the server decides from the evidence and
 *   answers 409 with the reasons when the release is not eligible. `--check` only reads: it exits 0 when the stage
 *   is promoted or eligible, 1 when not, and needs no key, only a read token (`VGATE_READ_TOKEN`).
 *
 * The CLI judges nothing here and never deploys: the pipeline deploys only after `vgate promote` exits 0.
 */
import { createHash } from 'node:crypto';
import { CHANGE_ID } from '../packages/schema/bundle.ts';
import {
  exchangeOidc,
  OidcError,
  parseOidcProvider,
  scrub,
  type CiIdentityInfo,
  type OidcProvider,
} from './ci-oidc.ts';
import { fullSha } from './push.ts';
import { git } from './guard.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import {
  API_PREFIX,
  DEFAULT_RETRY,
  errorText,
  fetchSelf,
  httpRequest,
  loadCredentials,
  NetworkError,
  normalizeServer,
  parseJson,
  printable,
  signedRequestHeaders,
  withRetry,
  type HttpResponse,
  type LoadedCredentials,
  type RetryPolicy,
  type RunnerInfo,
} from './runner.ts';

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const COMMIT_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const SERVICE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const STAGE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const READ_TOKEN_PATTERN = /^vgr_[A-Za-z0-9_-]{43}$/;
const MAX_BUILDS = 100;

/** The contract's patterns (apps/server/openapi.yaml), as this CLI checks them before it sends anything. */
export const CONTRACT_PATTERNS = {
  ReleaseVersionString: VERSION_PATTERN,
  commitSha: COMMIT_PATTERN,
  service: SERVICE_PATTERN,
  BuildDigest: DIGEST_PATTERN,
  StageName: STAGE_PATTERN,
  changeId: CHANGE_ID,
  readToken: READ_TOKEN_PATTERN,
} as const;

/** The values of a repeatable flag (`--build a=x --build b=y`, or `--build=a=x`), in order. parseArgs keeps only one. */
export function repeatedFlag(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new UsageError(`--${name} needs a value`);
      out.push(next);
      i++;
    } else if (arg.startsWith(`--${name}=`)) out.push(arg.slice(name.length + 3));
  }
  return out;
}

export interface BuildRef {
  service: string;
  digest: string;
}

/** `--build orders=sha256:<64 hex>` flags as the contract's builds: 1 to 100, unique services, valid digests. */
export function parseBuilds(values: string[]): BuildRef[] {
  if (values.length === 0)
    throw new UsageError(
      `Pass at least one --build <service>=sha256:<64 hex> (repeat it for each service), e.g. --build orders=sha256:${'a'.repeat(64)}`,
    );
  if (values.length > MAX_BUILDS) throw new UsageError(`A release names at most ${MAX_BUILDS} builds`);
  const seen = new Set<string>();
  return values.map((value) => {
    const at = value.indexOf('=');
    const service = at < 0 ? value : value.slice(0, at);
    const digest = at < 0 ? '' : value.slice(at + 1);
    if (!SERVICE_PATTERN.test(service))
      throw new UsageError(
        `--build must be <service>=sha256:<64 hex>, where the service is lower-case letters, digits and dashes, not ${JSON.stringify(value)}`,
      );
    if (!DIGEST_PATTERN.test(digest))
      throw new UsageError(
        `--build ${service}= needs a digest of sha256: and 64 lower-case hex characters, not ${JSON.stringify(digest)}`,
      );
    if (seen.has(service)) throw new UsageError(`--build names the service ${service} twice`);
    seen.add(service);
    return { service, digest };
  });
}

/** Who writes (signs): the credentials and where they came from, the project and the server. */
interface Writer {
  loaded: LoadedCredentials;
  project: string;
  identity?: CiIdentityInfo;
  provider?: OidcProvider;
}

class Stop extends Error {
  constructor(readonly result: Result) {
    super(result.summary);
  }
}

export interface WriterOptions {
  server?: string;
  project?: string;
  /** --oidc: exchange the CI job's ID token for a credential instead of loading a runner's key. */
  oidc?: string | true;
  audience?: string;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  retry?: RetryPolicy;
  /** Programmatic: credentials already loaded. */
  credentials?: LoadedCredentials;
  /** Programmatic (tests): the ephemeral key pair, so a test knows what must never be printed. */
  generateKey?: () => { publicKey: string; privateKey: string };
  signal?: AbortSignal;
}

function checkSlug(project: string | undefined): string | undefined {
  if (project !== undefined && !SLUG.test(project))
    throw new UsageError(
      `--project must be the project's slug on the server (lower-case, digits, dashes), not ${JSON.stringify(project)}`,
    );
  return project;
}

/**
 * The runner credential for a signed write: the enrolled runner's key (or `VGATE_RUNNER_KEY`), or with `--oidc` an
 * ephemeral one from the job's ID token, and the project it writes to. Throws `Stop` with the result to return.
 */
async function writer(command: string, options: WriterOptions): Promise<Writer> {
  const env = options.env ?? process.env;
  const retry = options.retry ?? DEFAULT_RETRY;
  const insecure = options.allowInsecureHttp === true;
  const fail = (exitCode: number, summary: string, next: string[] = [], data?: unknown): Stop =>
    new Stop({ command, ok: false, exitCode, summary, data, next });
  const project = checkSlug(options.project ?? (env.VGATE_PROJECT_SLUG || undefined));
  const provider = parseOidcProvider(options.oidc);
  if (provider !== undefined) {
    if (options.audience !== undefined && provider === 'gitlab')
      throw new UsageError(
        '--audience applies to GitHub only: on GitLab the pipeline sets the audience under `id_tokens:` (aud:)',
      );
    const raw = options.server ?? (env.VGATE_SERVER || undefined);
    if (raw === undefined) throw new UsageError('--oidc needs the server: pass --server <url> or set VGATE_SERVER');
    if (project === undefined)
      throw new UsageError('--oidc needs the project: pass --project <slug> or set VGATE_PROJECT_SLUG');
    const server = normalizeServer(raw, insecure);
    try {
      const exchanged = await exchangeOidc({
        provider,
        server,
        project,
        audience: options.audience,
        env,
        retry,
        generateKey: options.generateKey,
        signal: options.signal,
      });
      return { loaded: exchanged.loaded, project, identity: exchanged.identity, provider };
    } catch (error) {
      if (error instanceof OidcError)
        throw fail(error.exitCode, `Nothing was sent: ${error.message}`, error.next, { server });
      throw error;
    }
  }
  let loaded = options.credentials;
  try {
    loaded ??= loadCredentials({
      server: options.server,
      env,
      configDir: options.configDir,
      allowInsecureHttp: insecure,
    });
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw fail(EXIT.notReady, (error as Error).message);
  }
  if (!loaded)
    throw fail(
      EXIT.notReady,
      'Nothing was sent: no runner credentials. Set VGATE_SERVER, VGATE_RUNNER_KEY_ID and VGATE_RUNNER_KEY (CI), enrol this machine, or pass --oidc github|gitlab',
      [`${CLI} runner enroll --server <url> --token <token>`],
    );
  const credentials = loaded.credentials;
  let slug = project ?? credentials.project;
  if (slug === undefined) {
    // Credentials from the environment carry no project: the server knows the runner's.
    let self: HttpResponse;
    try {
      self = await fetchSelf(credentials, retry);
    } catch (error) {
      throw fail(
        EXIT.notReady,
        `Nothing was sent: the server at ${credentials.server} cannot be reached: ${printable((error as Error).message)}`,
      );
    }
    const runner = parseJson<RunnerInfo>(self);
    if (self.status !== 200 || !runner || typeof runner.project !== 'string')
      throw fail(
        self.status >= 500 || self.status === 429 ? EXIT.notReady : EXIT.failed,
        `Nothing was sent: the server refused runner key ${printable(credentials.keyId)} (HTTP ${self.status}): ${errorText(self)}`,
        [`${CLI} runner status`],
      );
    slug = runner.project;
  }
  return { loaded, project: slug };
}

/** A signed POST: the request is dated and signed per attempt, over the body's exact bytes. */
async function signedPost(
  w: Writer,
  path: string,
  payload: unknown,
  retry: RetryPolicy,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  const credentials = w.loaded.credentials;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const full = `${API_PREFIX}${path}`;
  return withRetry(
    () =>
      httpRequest(`${credentials.server}${full}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signedRequestHeaders('POST', full, credentials, new Date(), bodySha256),
        },
        body,
        signal,
      }),
    retry,
    undefined,
    signal,
  );
}

/** The exit code of an answer that is not a success: the server's 4xx is its decision (1); 5xx and 429 mean not ready (3). */
const exitOf = (response: HttpResponse) =>
  response.status >= 500 || response.status === 429 ? EXIT.notReady : EXIT.failed;

/** Why the answer was refused, as the lines to print: the reasons of a 409, else the server's message. */
function refusalLines(response: HttpResponse, secrets: string[]): string[] {
  const body = parseJson<{ reasons?: unknown }>(response);
  const reasons = Array.isArray(body?.reasons) ? body.reasons.filter((r): r is string => typeof r === 'string') : [];
  return reasons.slice(0, 50).map((reason) => `  - ${scrub(reason, secrets)}`);
}

const secretsOf = (w: Writer, env: NodeJS.ProcessEnv): string[] => [
  w.loaded.credentials.privateKeyPem,
  env.VGATE_RUNNER_KEY ?? '',
  env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? '',
  env.VGATE_ID_TOKEN ?? '',
  env.VGATE_READ_TOKEN ?? '',
];

// ---------------------------------------------------------------------------------------------------------------
// vgate release create

export interface ReleaseCreateOptions extends WriterOptions {
  version?: string;
  builds: string[];
  commit?: string;
  change?: string;
  /** The checkout the default commit (HEAD) is read from. */
  cwd?: string;
}

interface ReleaseAnswer {
  id?: string;
  version?: string;
  commitSha?: string;
  builds?: BuildRef[];
  ladder?: Array<{ stage?: string; state?: string }>;
}

export async function releaseCreate(options: ReleaseCreateOptions): Promise<Result> {
  const env = options.env ?? process.env;
  const command = 'release create';
  for (const [flag, value] of [
    ['--version', options.version],
    ['--commit', options.commit],
    ['--change', options.change],
    ['--server', options.server],
    ['--project', options.project],
    ['--audience', options.audience],
  ] as const)
    if (value === '') throw new UsageError(`${flag} needs a value`);
  if (options.version === undefined)
    throw new UsageError(
      `Pass --version <version>, e.g. ${CLI} release create --version 1.4.0 --build orders=sha256:...`,
    );
  if (!VERSION_PATTERN.test(options.version))
    throw new UsageError(
      `--version must be 1 to 64 characters of letters, digits, . _ + -, starting with a letter or digit, not ${JSON.stringify(options.version)}`,
    );
  const builds = parseBuilds(options.builds);
  if (options.change !== undefined && !CHANGE_ID.test(options.change))
    throw new UsageError(
      `--change must be pr-<n>, mr-<n> or branch-<slug>-<8 hex>, not ${JSON.stringify(options.change)}`,
    );
  // The commit is the full id of what was built: given in full, else HEAD of the checkout.
  let commitSha = options.commit;
  if (commitSha === undefined) {
    const cwd = options.cwd ?? process.cwd();
    const head = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    commitSha = head.code === 0 ? head.out.trim() : undefined;
    if (commitSha === undefined || !COMMIT_PATTERN.test(commitSha))
      throw new UsageError(`--commit is needed: ${cwd} has no commit to default to (HEAD)`);
  } else if (!COMMIT_PATTERN.test(commitSha)) {
    const resolved = fullSha(options.cwd, /^[0-9a-f]{7,64}$/.test(commitSha) ? commitSha : undefined);
    throw new UsageError(
      `--commit must be the full commit id (40 or 64 lower-case hex characters), not ${JSON.stringify(commitSha)}${resolved ? `: did you mean ${resolved}?` : ''}`,
    );
  }

  let w: Writer;
  try {
    w = await writer(command, options);
  } catch (error) {
    if (error instanceof Stop) return error.result;
    throw error;
  }
  const secrets = secretsOf(w, env);
  const server = w.loaded.credentials.server;
  const path = `/projects/${w.project}/releases`;
  const payload = {
    version: options.version,
    commitSha,
    ...(options.change !== undefined ? { changeId: options.change } : {}),
    builds,
  };
  const fail = (exitCode: number, summary: string, extra: Partial<Result> = {}): Result => ({
    command,
    ok: false,
    exitCode,
    summary,
    data: { server, project: w.project, version: options.version },
    next: [],
    ...extra,
  });
  let response: HttpResponse;
  try {
    response = await signedPost(w, path, payload, options.retry ?? DEFAULT_RETRY, options.signal);
  } catch (error) {
    if (error instanceof NetworkError)
      return fail(
        EXIT.notReady,
        `The release was not confirmed: the server at ${server} cannot be reached: ${scrub(error.message, secrets)}`,
        { next: [`${CLI} release create ... (creating the same release again is safe)`] },
      );
    throw error;
  }
  const body = parseJson<ReleaseAnswer>(response);
  if (response.status !== 200 && response.status !== 201) {
    const why = scrub(errorText(response), secrets);
    return fail(exitOf(response), `The release was not created (HTTP ${response.status}): ${why}`, {
      data: { server, project: w.project, version: options.version, status: response.status },
      next:
        response.status === 409
          ? [
              'a release never changes: use a new version, or the same content again (an identical create answers 200); a project with no stage ladder has no releases: a project admin sets it in Settings, Stages',
            ]
          : response.status === 403
            ? [
                'the runner or CI identity may not create releases: a project admin gives the CI identity canCreateReleases (docs/stages.md)',
              ]
            : [],
    });
  }
  if (!body || body.version !== options.version)
    return fail(
      EXIT.notReady,
      `The server at ${server} answered the release without its version: is it a vgate server?`,
    );
  const created = response.status === 201;
  const first = body.ladder?.[0]?.stage;
  const shownVersion = printable(options.version);
  return {
    command,
    ok: true,
    exitCode: EXIT.ok,
    summary: created
      ? `Release ${shownVersion} created in project ${w.project} (commit ${commitSha.slice(0, 12)}, ${builds.length} build${builds.length === 1 ? '' : 's'})${first ? `; it is on stage ${printable(first)}` : ''}`
      : `Release ${shownVersion} already exists in project ${w.project} with this content; nothing changed`,
    data: {
      server,
      project: w.project,
      created,
      release: body,
      ...(w.identity ? { ciIdentity: { name: w.identity.name, expiresAt: w.identity.expiresAt } } : {}),
    },
    next: first ? [`${CLI} promote --release ${options.version} --to <next stage> --check`] : [],
    text: builds.map((b) => `  ${b.service}  ${b.digest}`),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// vgate promote

export interface PromoteOptions extends WriterOptions {
  release?: string;
  to?: string;
  check?: boolean;
}

interface LadderEntry {
  stage?: unknown;
  state?: unknown;
  reasons?: unknown;
  promotedAt?: unknown;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

export async function promote(options: PromoteOptions): Promise<Result> {
  const env = options.env ?? process.env;
  const command = 'promote';
  for (const [flag, value] of [
    ['--release', options.release],
    ['--to', options.to],
    ['--server', options.server],
    ['--project', options.project],
    ['--audience', options.audience],
  ] as const)
    if (value === '') throw new UsageError(`${flag} needs a value`);
  if (options.release === undefined)
    throw new UsageError(`Pass --release <version> and --to <stage>, e.g. ${CLI} promote --release 1.4.0 --to uat`);
  if (!VERSION_PATTERN.test(options.release))
    throw new UsageError(
      `--release must be a release version (letters, digits, . _ + -; at most 64 characters), not ${JSON.stringify(options.release)}`,
    );
  if (options.to === undefined)
    throw new UsageError(`Pass --to <stage>, the ladder stage to promote ${options.release} to, e.g. --to uat`);
  if (!STAGE_PATTERN.test(options.to))
    throw new UsageError(`--to must be a stage name such as sit, uat or production, not ${JSON.stringify(options.to)}`);
  const release = options.release;
  const to = options.to;
  const retry = options.retry ?? DEFAULT_RETRY;
  if (options.check) return check(command, release, to, options, env, retry);

  let w: Writer;
  try {
    w = await writer(command, options);
  } catch (error) {
    if (error instanceof Stop) return error.result;
    throw error;
  }
  const secrets = secretsOf(w, env);
  const server = w.loaded.credentials.server;
  const data = { server, project: w.project, release, to };
  let response: HttpResponse;
  try {
    response = await signedPost(
      w,
      `/projects/${w.project}/releases/${release}/promotions`,
      { to },
      retry,
      options.signal,
    );
  } catch (error) {
    if (error instanceof NetworkError)
      return {
        command,
        ok: false,
        exitCode: EXIT.notReady,
        summary: `The promotion was not confirmed: the server at ${server} cannot be reached: ${scrub(error.message, secrets)}`,
        data,
        next: [`${CLI} promote --release ${release} --to ${to} --check`],
      };
    throw error;
  }
  const promotion = parseJson<{ id?: unknown; stage?: unknown; at?: unknown }>(response);
  if (response.status === 201 || response.status === 200) {
    if (!promotion || typeof promotion.stage !== 'string')
      return {
        command,
        ok: false,
        exitCode: EXIT.notReady,
        summary: `The server at ${server} answered the promotion without its stage: is it a vgate server?`,
        data,
        next: [],
      };
    return {
      command,
      ok: true,
      exitCode: EXIT.ok,
      summary:
        response.status === 201
          ? `Release ${printable(release)} promoted to ${printable(promotion.stage)} in project ${w.project}`
          : `Release ${printable(release)} was already promoted to ${printable(promotion.stage)}; nothing changed`,
      data: { ...data, created: response.status === 201, promotion },
      next: [],
    };
  }
  const why = scrub(errorText(response), secrets);
  const lines = response.status === 409 ? refusalLines(response, secrets) : [];
  return {
    command,
    ok: false,
    exitCode: exitOf(response),
    summary:
      response.status === 409
        ? `Not promoted: release ${printable(release)} is not eligible for ${printable(to)}: ${why}`
        : `The promotion was refused (HTTP ${response.status}): ${why}`,
    data: {
      ...data,
      status: response.status,
      reasons:
        response.status === 409
          ? strings(parseJson<{ reasons?: unknown }>(response)?.reasons).map((reason) => scrub(reason, secrets))
          : [],
    },
    next:
      response.status === 403
        ? [
            'the runner or CI identity may not promote to this stage: a project admin lists it in the CI identity canPromote (docs/stages.md)',
          ]
        : [],
    text: lines,
  };
}

/** `promote --check`: reads the release with a read token and never signs anything. */
async function check(
  command: string,
  release: string,
  to: string,
  options: PromoteOptions,
  env: NodeJS.ProcessEnv,
  retry: RetryPolicy,
): Promise<Result> {
  if (options.oidc !== undefined)
    throw new UsageError(
      '--check reads with VGATE_READ_TOKEN and signs nothing: leave out --oidc (it is for the promotion itself)',
    );
  const insecure = options.allowInsecureHttp === true;
  const raw = options.server ?? (env.VGATE_SERVER || undefined);
  if (raw === undefined) throw new UsageError('--check needs the server: pass --server <url> or set VGATE_SERVER');
  const project = checkSlug(options.project ?? (env.VGATE_PROJECT_SLUG || undefined));
  if (project === undefined)
    throw new UsageError('--check needs the project: pass --project <slug> or set VGATE_PROJECT_SLUG');
  const server = normalizeServer(raw, insecure);
  const token = env.VGATE_READ_TOKEN;
  const data = { server, project, release, to };
  const notReady = (summary: string, next: string[] = []): Result => ({
    command,
    ok: false,
    exitCode: EXIT.notReady,
    summary,
    data,
    next,
  });
  if (!token)
    return notReady(
      'Nothing was checked: no read token. Set VGATE_READ_TOKEN (a project admin creates one in Settings, Read tokens)',
    );
  if (!READ_TOKEN_PATTERN.test(token))
    return notReady('Nothing was checked: VGATE_READ_TOKEN is not a vgate read token (vgr_ and 43 characters)');
  const path = `${API_PREFIX}/projects/${project}/releases/${release}`;
  let response: HttpResponse;
  try {
    response = await withRetry(
      () =>
        httpRequest(`${server}${path}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: options.signal,
        }),
      retry,
      undefined,
      options.signal,
    );
  } catch (error) {
    if (error instanceof NetworkError)
      return notReady(`The server at ${server} cannot be reached: ${scrub(error.message, [token])}`);
    throw error;
  }
  if (response.status !== 200) {
    const why = scrub(errorText(response), [token]);
    return {
      command,
      ok: false,
      exitCode: exitOf(response),
      summary: `Release ${printable(release)} could not be read (HTTP ${response.status}): ${why}`,
      data: { ...data, status: response.status },
      next:
        response.status === 401 || response.status === 403
          ? ['the read token is expired, revoked or for another project: a project admin creates a new one']
          : [],
    };
  }
  const body = parseJson<{ ladder?: unknown }>(response);
  if (!body || !Array.isArray(body.ladder))
    return notReady(`The server at ${server} answered the release without its ladder: is it a vgate server?`);
  const ladder = body.ladder as LadderEntry[];
  const entry = ladder.find((e) => e.stage === to);
  if (!entry || typeof entry.state !== 'string')
    return {
      command,
      ok: false,
      exitCode: EXIT.failed,
      summary: `Release ${printable(release)} cannot go to ${printable(to)}: it is not a stage of the ladder (${ladder.map((e) => printable(String(e.stage))).join(', ') || 'no stages'})`,
      data: { ...data, state: null },
      next: [],
    };
  const state = entry.state;
  if (state === 'promoted' || state === 'eligible')
    return {
      command,
      ok: true,
      exitCode: EXIT.ok,
      summary:
        state === 'promoted'
          ? `Release ${printable(release)} is promoted to ${printable(to)}`
          : `Release ${printable(release)} is eligible for ${printable(to)}`,
      data: { ...data, state },
      next: state === 'eligible' ? [`${CLI} promote --release ${release} --to ${to}`] : [],
    };
  const reasons = strings(entry.reasons).map((reason) => scrub(reason, [token]));
  return {
    command,
    ok: false,
    exitCode: EXIT.failed,
    summary: `Release ${printable(release)} may not go to ${printable(to)} (${printable(state)})${reasons.length > 0 ? `: ${reasons[0]}` : ''}`,
    data: { ...data, state, reasons },
    next: [],
    text: reasons.map((reason) => `  - ${reason}`),
  };
}
