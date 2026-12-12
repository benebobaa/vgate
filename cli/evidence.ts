/**
 * `vgate evidence verify <run-id | bundle dir>` (docs/trust.md): the evidence of one run checked by someone who does not
 * have to trust the agent, the runner's operators or the vgate server.
 *
 * It re-derives, from the bytes, what the server only claims: every file against the manifest's SHA-256 and size, the
 * runner's Ed25519 signature over the manifest, the signature of each signed document, the runner's signature over the
 * upload request (when the server kept it), and that each verdict is bound to the commit, tree and service the run says
 * it judged. One line per check: verified, failed, or not verifiable, with the reason. Exit 0 only when every check is
 * verified.
 *
 * Which key checks a signature decides what a "verified" means. With `--keys` (a file the operator publishes elsewhere)
 * it means the evidence is what that key signed. With only the server's runner registry it means the evidence is intact,
 * not that the server is honest about whose key it is. HMAC-SHA256 evidence can only be checked by whoever holds the
 * secret, so it is reported "not verifiable", never as verified.
 *
 * `--replay --repo <dir>` goes further: it runs the gate again on the run's commit in a throwaway clone and compares the
 * deterministic facts (tests by name, steps, criteria states, guard findings; never timings).
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
// The documents this file reads (verdicts, criteria, guard reports, a replay's output) are parsed JSON of a shape other
// vgate versions may have written, and each field is checked before it is trusted; typing them would only restate the checks.
import { createHash, verify as cryptoVerify } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readProject } from '../framework/project.ts';
import { outcomeOf, validateManifest, type BundleManifest } from '../packages/schema/bundle.ts';
import { verifyEvidenceSignature, type SignedEnvelope } from '../packages/verification/signing.ts';
import { scrub } from './ci-oidc.ts';
import { invocation } from './hook.ts';
import { parseTestcases } from './junit.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { regularFiles } from './runner-checks.ts';
import { toolEnv, withoutJudgeSecrets } from './runtime.ts';
import { API_PREFIX, printable } from './runner.ts';
import {
  jsonOf,
  NotReady,
  notReadyResult,
  reader,
  READ_TOKEN_PATTERN,
  type Reader,
  type ServerOptions,
} from './trust-client.ts';
import { VERSION } from './version.ts';

export type CheckStatus = 'verified' | 'failed' | 'not verifiable';
export interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
}

/** A public key and when it may be trusted: what `--keys` and the server's `/runner-keys` both carry. */
export interface KeyEntry {
  keyId: string;
  algorithm: string;
  publicKey: string;
  notBefore?: string | null;
  notAfter?: string | null;
  revokedAt?: string | null;
}

/** What GET /runs/{id}/bundle answers, and what `--save` writes to `bundle.json`. */
export interface RunBundle {
  runId: string;
  project: string;
  bundleId?: string;
  origin: 'runner' | 'manual';
  receivedAt: string;
  manifest: BundleManifest;
  signature: SignedEnvelope['signature'] | null;
  upload: { keyId: string; date: string; bodySha256: string; signature: string } | null;
}

/** The files a replay or the evidence yields, as the same shape so one function reads both. */
export interface FactSource {
  verdict?: Record<string, any>;
  criteria?: Record<string, any>;
  guard?: Record<string, any>;
  junit: string[];
}

export interface Replayer {
  /** Runs the gate (and the guard, when `guardBase` is given) for `service` in the checkout at `root`. */
  run(input: { root: string; service: string; guardBase?: string; signal?: AbortSignal }): Promise<FactSource>;
}

export interface EvidenceOptions extends ServerOptions {
  /** A run id, or a directory written by `--save`. */
  target?: string;
  token?: string;
  keys?: string;
  /** Write the downloaded bundle to this directory, for a later offline check. */
  save?: string;
  replay?: boolean;
  repo?: string;
  replayer?: Replayer;
  /** The vgate version this process is, for the replay's same-version rule. */
  version?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
const time = (value: unknown): number | undefined => {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? undefined : t;
};
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------------------------------------------
// Keys

/** `--keys <file>`: `{ "schema": "vgate.keys/1", "keys": [ { keyId, algorithm, publicKey, notBefore?, notAfter?, revokedAt? } ] }`. */
export function loadKeys(path: string): KeyEntry[] {
  let value: any;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new UsageError(`--keys ${printable(path)} cannot be read as JSON: ${(error as Error).message}`);
  }
  const list = Array.isArray(value?.keys) ? value.keys : Array.isArray(value?.items) ? value.items : undefined;
  if (!list) throw new UsageError(`--keys ${printable(path)} has no "keys" list (vgate.keys/1, docs/trust.md)`);
  return list.map((k: any, i: number) => {
    if (typeof k?.keyId !== 'string' || typeof k?.publicKey !== 'string')
      throw new UsageError(`--keys ${printable(path)}: key ${i} needs a keyId and a publicKey`);
    for (const field of ['notBefore', 'notAfter', 'revokedAt'] as const)
      if (k[field] != null && time(k[field]) === undefined)
        throw new UsageError(`--keys ${printable(path)}: ${printable(k.keyId)} has an invalid ${field}`);
    return {
      keyId: k.keyId,
      algorithm: typeof k.algorithm === 'string' ? k.algorithm : 'ed25519',
      publicKey: k.publicKey,
      notBefore: k.notBefore ?? null,
      notAfter: k.notAfter ?? null,
      revokedAt: k.revokedAt ?? null,
    };
  });
}

/** Why a key may not vouch for evidence made at `signedAt` and received at `receivedAt`; undefined when it may. */
export function keyProblem(key: KeyEntry, signedAt: unknown, receivedAt: unknown): string | undefined {
  const signed = time(signedAt);
  const received = time(receivedAt);
  const latest = Math.max(signed ?? 0, received ?? 0);
  if (signed === undefined) return 'the signature carries no valid signing time';
  const notBefore = time(key.notBefore);
  const notAfter = time(key.notAfter);
  const revoked = time(key.revokedAt);
  if (notBefore !== undefined && signed < notBefore)
    return `signed at ${String(signedAt)}, before the key was valid (${String(key.notBefore)})`;
  if (notAfter !== undefined && signed > notAfter)
    return `signed at ${String(signedAt)}, after the key expired (${String(key.notAfter)})`;
  if (revoked !== undefined && latest >= revoked)
    return `the key was revoked at ${String(key.revokedAt)}; this evidence is from ${new Date(latest).toISOString()}`;
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Facts, for --replay

/** The deterministic facts of a gate run: never timings, never paths of the machine. */
export function factsOf(source: FactSource): Record<string, Record<string, string>> {
  const steps: Record<string, string> = {};
  for (const step of source.verdict?.steps ?? []) steps[String(step.name)] = String(step.status);
  const tests: Record<string, string> = {};
  for (const xml of source.junit) for (const t of parseTestcases(xml)) tests[`${t.file}::${t.title}`] = t.result;
  const criteria: Record<string, string> = {};
  for (const story of source.criteria?.stories ?? [])
    for (const c of story.criteria ?? []) criteria[String(c.id)] = String(c.state);
  const guard: Record<string, string> = {};
  for (const f of source.guard?.findings ?? []) guard[`${f.rule} ${f.file}`] = 'finding';
  return {
    verdict: { verdict: String(source.verdict?.verdict ?? 'none'), complete: String(source.verdict?.complete) },
    steps,
    tests,
    criteria,
    guard,
  };
}

/** What differs between two groups of facts, one line each. */
export function differences(group: string, evidence: Record<string, string>, replay: Record<string, string>): string[] {
  const out: string[] = [];
  for (const key of [...new Set([...Object.keys(evidence), ...Object.keys(replay)])].sort()) {
    if (evidence[key] === replay[key]) continue;
    out.push(
      `${group} ${printable(key)}: the evidence says ${evidence[key] ?? 'nothing'}, the replay ${replay[key] ?? 'nothing'}`,
    );
  }
  return out;
}

/** The real replay: this vgate's own `up`, `gate`, `down` (and `guard`) in the clone, never the code of the run's author. */
export function realReplayer(): Replayer {
  const run = (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal, timeoutMs = 60 * 60_000) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const [command, ...pre] = invocation();
      const child = spawn(command, [...pre, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out = (out + c.toString()).slice(-400_000)));
      child.stderr.on('data', (c: Buffer) => (out = (out + c.toString()).slice(-400_000)));
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
      child.on('error', (e) => ((out += e.message), clearTimeout(timer), done({ code: null, out })));
      child.on('close', (code) => (clearTimeout(timer), done({ code, out })));
    });
  return {
    async run({ root, service, guardBase, signal }) {
      const env = toolEnv(process.env);
      const common = ['--service', service, '--root', root, '--json'];
      const reports = readProject(root).reportsDir;
      const out: FactSource = { junit: [] };
      const up = await run(['up', ...common], env, signal, 15 * 60_000);
      try {
        if (up.code !== 0) throw new Error(`vgate up failed: ${up.out.slice(-300)}`);
        await run(['gate', ...common], env, signal);
        const read = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);
        out.verdict = read(join(reports, 'verdict.json'));
        out.criteria = read(join(reports, 'coverage', 'criteria.json'));
        for (const file of regularFiles(root, join(reports, 'junit'), /\.xml$/))
          out.junit.push(readFileSync(file, 'utf8'));
        if (!out.verdict) throw new Error('the gate wrote no verdict.json');
      } finally {
        await run(['down', ...common], env, undefined, 5 * 60_000);
      }
      if (guardBase) {
        await run(
          ['guard', '--service', service, '--root', root, '--base', guardBase, '--json'],
          env,
          signal,
          15 * 60_000,
        );
        out.guard = (() => {
          try {
            return JSON.parse(readFileSync(join(reports, 'guard.json'), 'utf8'));
          } catch {
            return undefined;
          }
        })();
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------

interface Doc {
  path: string;
  schema: string;
  bytes: Buffer;
  payload: any;
  envelope?: SignedEnvelope;
}

export async function evidenceVerify(options: EvidenceOptions): Promise<Result> {
  const command = 'evidence verify';
  const target = options.target;
  if (target === undefined || target === '')
    throw new UsageError(
      `Pass a run id or a bundle directory: ${CLI} evidence verify <run-id | dir> [--server <url>] [--keys <file>]`,
    );
  if (options.keys === '') throw new UsageError('--keys needs a value');
  if (options.replay === true && options.repo === undefined)
    throw new UsageError('--replay needs --repo <a clean checkout of the repository>');
  if (options.repo !== undefined && options.replay !== true) throw new UsageError('--repo belongs to --replay');
  const keysFile = options.keys === undefined ? undefined : loadKeys(options.keys);
  const env = options.env ?? process.env;

  const checks: Check[] = [];
  const add = (id: string, status: CheckStatus, detail: string) => checks.push({ id, status, detail });
  let r: Reader | undefined;
  const readerFor = () => {
    if (r) return r;
    const token = options.token ?? env.VGATE_READ_TOKEN;
    if (!token)
      throw new NotReady(
        'Nothing was checked: no read token. Set VGATE_READ_TOKEN (a project admin creates one in Settings, Read tokens; role stakeholder or auditor)',
      );
    r = reader(options, token, 'VGATE_READ_TOKEN', READ_TOKEN_PATTERN);
    return r;
  };

  try {
    // 1. The bundle: from the server by run id, or from a directory.
    let bundle: RunBundle;
    let fetchFile: (sha: string) => Promise<Buffer | undefined>;
    const dir = UUID.test(target) ? undefined : resolve(target);
    if (dir === undefined) {
      const server = readerFor();
      bundle = jsonOf<RunBundle>(await server.get(`/runs/${target}/bundle`), `run ${target}`, server.secrets);
      fetchFile = async (sha) => {
        const answer = await server.get(`/runs/${target}/files/${sha}`, true);
        return answer.status === 200 ? answer.bytes : undefined;
      };
    } else {
      if (!existsSync(join(dir, 'bundle.json')))
        throw new UsageError(
          `${printable(target)} is not a run id, and has no bundle.json (a directory written by ${CLI} evidence verify <run-id> --save <dir>)`,
        );
      bundle = JSON.parse(readFileSync(join(dir, 'bundle.json'), 'utf8')) as RunBundle;
      // eslint-disable-next-line @typescript-eslint/require-await -- the callback type is async; this one reads a local file
      fetchFile = async (sha) => {
        const file = join(dir, 'files', sha);
        return SHA.test(sha) && existsSync(file) && lstatSync(file).isFile() ? readFileSync(file) : undefined;
      };
    }
    const manifest = bundle.manifest;
    const problems = validateManifest(manifest);
    if (problems.length > 0) {
      add('manifest', 'failed', `the manifest is not valid: ${problems.slice(0, 3).join('; ')}`);
      return finish(command, checks, bundle);
    }
    add(
      'manifest',
      'verified',
      `${manifest.kind} of ${manifest.service ?? manifest.project} at ${manifest.stage}, vgate ${manifest.vgateVersion}`,
    );

    // 2. Every file against the manifest's digests.
    const saved = options.save === undefined ? undefined : resolve(options.save);
    if (saved) {
      mkdirSync(join(saved, 'files'), { recursive: true });
      writeFileSync(join(saved, 'bundle.json'), `${JSON.stringify(bundle, null, 2)}\n`);
    }
    const docs: Doc[] = [];
    const junit: string[] = [];
    let intact = 0;
    const listed = [
      ...manifest.documents.map((f) => ({ ...f, role: 'document' as const })),
      ...manifest.artifacts.map((f) => ({ ...f, role: 'artifact' as const })),
    ];
    for (const file of listed) {
      const bytes = await fetchFile(file.sha256);
      if (!bytes) {
        add(`file ${file.path}`, 'failed', `the file is not served (${file.sha256}): it was removed or never stored`);
        continue;
      }
      if (sha256(bytes) !== file.sha256 || bytes.length !== file.size) {
        add(
          `file ${file.path}`,
          'failed',
          `the bytes hash to ${sha256(bytes)} (${bytes.length} bytes); the manifest says ${file.sha256} (${file.size} bytes): the file was changed`,
        );
        continue;
      }
      intact++;
      if (saved) writeFileSync(join(saved, 'files', file.sha256), bytes);
      if (file.role === 'artifact' && (file as any).kind === 'junit') junit.push(bytes.toString('utf8'));
      if (file.role === 'document') {
        try {
          const parsed = JSON.parse(bytes.toString('utf8'));
          const signed = parsed?.signature?.schema === 'vgate.signature/1' && 'payload' in parsed;
          docs.push({
            path: file.path,
            schema: file.schema,
            bytes,
            payload: signed ? parsed.payload : parsed,
            envelope: signed ? parsed : undefined,
          });
        } catch {
          add(`file ${file.path}`, 'failed', 'a document that is not JSON');
        }
      }
    }
    if (intact === listed.length)
      add(
        'files',
        'verified',
        `${listed.length} file${listed.length === 1 ? '' : 's'} hash to the manifest's SHA-256 and size`,
      );
    else add('files', 'failed', `${listed.length - intact} of ${listed.length} files do not match the manifest`);

    // 3. Signatures, with keys from --keys or from the server's registry.
    const keyCache = new Map<string, KeyEntry | undefined>();
    const lookup = async (keyId: string): Promise<{ key?: KeyEntry; source: string }> => {
      if (keysFile) return { key: keysFile.find((k) => k.keyId === keyId), source: '--keys' };
      if (!keyCache.has(keyId)) {
        let found: KeyEntry | undefined;
        if (dir === undefined || options.server !== undefined || env.VGATE_SERVER) {
          const server = readerFor();
          const answer = jsonOf<{ items?: KeyEntry[] }>(
            await server.get(`/projects/${manifest.project}/runner-keys?keyId=${encodeURIComponent(keyId)}`),
            `the runner keys of ${manifest.project}`,
            server.secrets,
          );
          found = answer.items?.find((k) => k.keyId === keyId);
        }
        keyCache.set(keyId, found);
      }
      return { key: keyCache.get(keyId), source: "the server's runner registry" };
    };
    const registryNote = (source: string) =>
      source === '--keys'
        ? ''
        : " (the key comes from the server's own registry: this shows the evidence is intact, not that the server is honest about whose key it is; publish the keys and use --keys)";

    const checkSignature = async (id: string, envelope: SignedEnvelope | undefined, what: string) => {
      const sig = envelope?.signature;
      if (!sig) {
        add(
          id,
          bundle.origin === 'manual' ? 'not verifiable' : 'failed',
          bundle.origin === 'manual'
            ? `${what} is a person's upload, not signed by a runner`
            : `${what} has no signature`,
        );
        return undefined;
      }
      if (sig.algorithm === 'hmac-sha256') {
        add(
          id,
          'not verifiable',
          `${what} is signed with HMAC-SHA256 (key ${printable(sig.keyId)}): only the holder of the secret can check it; use Ed25519 for third-party checks`,
        );
        return undefined;
      }
      if (sig.algorithm !== 'ed25519') {
        add(
          id,
          'not verifiable',
          `${what} uses the algorithm ${printable(String(sig.algorithm))}, which this check does not support`,
        );
        return undefined;
      }
      const { key, source } = await lookup(sig.keyId);
      if (!key) {
        add(
          id,
          'not verifiable',
          `no public key for ${printable(sig.keyId)} in ${source === '--keys' ? 'the --keys file' : source}: ${what} cannot be checked`,
        );
        return undefined;
      }
      if (key.algorithm !== 'ed25519') {
        add(
          id,
          'failed',
          `the key ${printable(key.keyId)} is a ${printable(key.algorithm)} key, the signature is Ed25519`,
        );
        return undefined;
      }
      const result = verifyEvidenceSignature(envelope, { key: key.publicKey, expectedAlgorithm: 'ed25519' });
      if (!result.ok) {
        add(id, 'failed', `${what}: ${result.reason} (key ${printable(key.keyId)} from ${source})`);
        return undefined;
      }
      const problem = keyProblem(key, sig.signedAt, bundle.receivedAt);
      if (problem) {
        add(id, 'failed', `${what} verifies with ${printable(key.keyId)}, but ${problem}`);
        return undefined;
      }
      add(
        id,
        'verified',
        `${what} verifies with ${printable(key.keyId)} (${source}), signed ${sig.signedAt}${registryNote(source)}`,
      );
      return key;
    };

    const envelope: SignedEnvelope | undefined = bundle.signature
      ? { payload: manifest, signature: bundle.signature }
      : undefined;
    const runnerKey = await checkSignature('manifest signature', envelope, "the runner's signature over the manifest");

    // The runner's signature over the upload request (docs/push.md): which runner sent it to this server, and when.
    if (!bundle.upload)
      add(
        'upload signature',
        'not verifiable',
        bundle.origin === 'manual'
          ? 'a manual upload is made by a person, not a runner'
          : "the server did not keep the runner's upload signature (this bundle was uploaded before it did)",
      );
    else if (!bundle.signature || bundle.upload.keyId !== bundle.signature.keyId)
      add(
        'upload signature',
        'failed',
        `the upload was signed by ${printable(bundle.upload.keyId)}, the manifest by ${printable(bundle.signature?.keyId ?? 'nobody')}`,
      );
    else if (!runnerKey)
      add('upload signature', 'not verifiable', 'the runner key could not be established (see the manifest signature)');
    else {
      const signed = Buffer.from(
        `POST ${API_PREFIX}/bundles ${bundle.upload.date} ${bundle.upload.bodySha256}`,
        'utf8',
      );
      let ok = false;
      try {
        ok = cryptoVerify(null, signed, runnerKey.publicKey, Buffer.from(bundle.upload.signature, 'base64'));
      } catch {
        ok = false;
      }
      const problem = ok ? keyProblem(runnerKey, bundle.upload.date, bundle.receivedAt) : undefined;
      const rebuilt = sha256(Buffer.from(JSON.stringify({ payload: manifest, signature: bundle.signature }), 'utf8'));
      if (!ok) add('upload signature', 'failed', "the runner's signature over the upload request does not verify");
      else if (problem) add('upload signature', 'failed', `the upload signature verifies, but ${problem}`);
      else
        add(
          'upload signature',
          'verified',
          rebuilt === bundle.upload.bodySha256
            ? `${printable(runnerKey.keyId)} signed the upload of this manifest at ${bundle.upload.date}`
            : // The stored manifest is not the sent bytes (key order), so this ties the runner and the date, not the bundle.
              `${printable(runnerKey.keyId)} signed an upload at ${bundle.upload.date} (body ${bundle.upload.bodySha256.slice(0, 12)}…); the body cannot be rebuilt from what the server stores, so this shows who uploaded and when, not that it was this bundle: the manifest signature is what ties the evidence to the runner`,
        );
    }

    // Each signed document.
    const unsigned = docs.filter((d) => !d.envelope);
    for (const d of docs.filter((x) => x.envelope))
      await checkSignature(`signature ${d.path}`, d.envelope, `${d.path}`);
    if (unsigned.length > 0)
      add(
        'unsigned documents',
        runnerKey ? 'verified' : 'not verifiable',
        runnerKey
          ? `${unsigned.length} document${unsigned.length === 1 ? '' : 's'} (${unsigned.map((d) => d.path).join(', ')}) carry no signature of their own; the runner's signature over the manifest binds their bytes`
          : `${unsigned.length} document${unsigned.length === 1 ? '' : 's'} carry no signature of their own and the manifest signature could not be checked`,
      );

    // 4. Bound to the commit, tree and service the run says it judged.
    bindingChecks(manifest, docs, add);

    // 5. --replay.
    if (options.replay === true) await replay(options, manifest, docs, junit, add);
    return finish(command, checks, bundle);
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error, { checks });
    throw error;
  }
}

function bindingChecks(manifest: BundleManifest, docs: Doc[], add: (id: string, s: CheckStatus, d: string) => void) {
  const sha = manifest.commit.sha;
  for (const d of docs) {
    const p = d.payload ?? {};
    const id = `binding ${d.path}`;
    const wrong: string[] = [];
    let unbound: string | undefined;
    const sameService = (name: unknown) => {
      if (name !== undefined && manifest.service !== undefined && name !== manifest.service && name !== '_repo')
        wrong.push(
          `the document is about service ${printable(typeof name === 'string' ? name : JSON.stringify(name))}, the bundle says ${manifest.service}`,
        );
    };
    if (d.schema === 'vgate.verdict/1' || d.schema === 'vgate.guard/1' || d.schema === 'vgate.criteria/1') {
      sameService(p.service);
      const tree =
        d.schema === 'vgate.verdict/1'
          ? p.commit
          : d.schema === 'vgate.guard/1'
            ? p.head
            : { sha: p.commit, dirty: false };
      if (sha === null)
        unbound = 'the bundle names no commit (the gate ran outside git): only the expectation hashes bind it';
      else if (tree?.sha === undefined || tree.sha === null) unbound = 'the document names no commit';
      else if (tree.sha !== sha)
        wrong.push(
          `the document was computed on commit ${String(tree.sha).slice(0, 12)}, the bundle says ${sha.slice(0, 12)}`,
        );
      else if (tree.dirty === true)
        unbound =
          'it was computed on a working tree with uncommitted changes: the commit does not identify the code that was judged';
    } else if (d.schema === 'vgate.decision/1') {
      const heads = [sha, manifest.pullRequest?.headSha].filter(Boolean);
      if (typeof p.head !== 'string' || !heads.includes(p.head))
        wrong.push(
          `the decision is about ${String(p.head).slice(0, 12)}, the bundle about ${heads.map((h) => String(h).slice(0, 12)).join(' / ') || 'no commit'}`,
        );
    } else continue;
    // The word the document ends with and the outcome the manifest was filed under must agree.
    const word =
      d.schema === 'vgate.verdict/1'
        ? p.verdict
        : d.schema === 'vgate.guard/1'
          ? p.decision
          : d.schema === 'vgate.decision/1'
            ? p.decision
            : undefined;
    // Only the document the bundle's kind is about: a gate bundle may carry a guard report beside its verdict.
    const own = (
      { 'vgate.verdict/1': 'gate', 'vgate.guard/1': 'guard', 'vgate.decision/1': 'decision' } as Record<string, string>
    )[d.schema];
    if (typeof word === 'string' && own === manifest.kind && outcomeOf(word) !== manifest.outcome)
      wrong.push(
        `the document says ${printable(word)} (${outcomeOf(word)}), the bundle was filed as ${manifest.outcome}`,
      );
    if (d.schema === 'vgate.verdict/1' && p.criteria?.sha256) {
      const criteria = docs.find((x) => x.schema === 'vgate.criteria/1');
      if (!criteria || sha256(criteria.bytes) !== p.criteria.sha256)
        wrong.push('the verdict names a criteria.json by SHA-256 that is not in the bundle');
    }
    if (wrong.length > 0) add(id, 'failed', wrong.join('; '));
    else if (unbound) add(id, 'not verifiable', unbound);
    else
      add(
        id,
        'verified',
        `${d.schema.replace('vgate.', '').replace('/1', '')} is about ${manifest.service ?? 'the project'} at ${sha?.slice(0, 12) ?? 'the pull request head'}, on a clean tree`,
      );
  }
}

async function replay(
  options: EvidenceOptions,
  manifest: BundleManifest,
  docs: Doc[],
  junit: string[],
  add: (id: string, s: CheckStatus, d: string) => void,
): Promise<void> {
  const version = options.version ?? VERSION;
  const verdict = docs.find((d) => d.schema === 'vgate.verdict/1');
  if (manifest.kind !== 'gate' || !verdict || !manifest.service || !manifest.commit.sha) {
    add(
      'replay',
      'not verifiable',
      'only a gate run on a commit can be replayed (its bundle has a verdict.json, a service and a commit)',
    );
    return;
  }
  if (manifest.vgateVersion !== version) {
    add(
      'replay',
      'not verifiable',
      `the evidence was made by vgate ${manifest.vgateVersion}, this is ${version}: install that version first (${CLI} install, docs/install.md)`,
    );
    return;
  }
  const repo = resolve(options.repo as string);
  const git = (cwd: string, ...args: string[]) =>
    spawnSync('git', args, { cwd, encoding: 'utf8', env: withoutJudgeSecrets(process.env) });
  const top = git(repo, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) throw new NotReady(`--repo ${printable(options.repo as string)} is not a git checkout`);
  const topDir = realpathSync(top.stdout.trim());
  const inside = relative(topDir, realpathSync(repo));
  if (inside.startsWith('..') || isAbsolute(inside))
    throw new NotReady(`--repo ${printable(options.repo as string)} is not inside its git checkout`);
  if (git(topDir, 'status', '--porcelain').stdout.trim() !== '')
    throw new NotReady(
      `--repo ${printable(options.repo as string)} has uncommitted changes: replay needs a clean checkout (it never touches yours; it clones it)`,
    );
  if (git(topDir, 'cat-file', '-e', `${manifest.commit.sha}^{commit}`).status !== 0) {
    add(
      'replay',
      'not verifiable',
      `the commit ${manifest.commit.sha.slice(0, 12)} is not in ${printable(options.repo as string)}: fetch it first`,
    );
    return;
  }
  const work = mkdtempSync(join(tmpdir(), 'vgate-replay-'));
  try {
    // A shared clone: reads the user's objects, writes only into the temporary directory.
    const clone = join(work, 'checkout');
    for (const args of [
      ['clone', '--quiet', '--shared', '--no-checkout', topDir, clone],
      ['-C', clone, 'checkout', '--quiet', '--detach', manifest.commit.sha],
    ])
      if (spawnSync('git', args, { encoding: 'utf8', env: withoutJudgeSecrets(process.env) }).status !== 0)
        throw new NotReady('git could not make the temporary checkout for the replay');
    const guard = docs.find((d) => d.schema === 'vgate.guard/1');
    const replayer = options.replayer ?? realReplayer();
    let replayed: FactSource;
    try {
      replayed = await replayer.run({
        root: join(clone, inside),
        service: manifest.service,
        guardBase: guard?.payload?.base,
        signal: options.signal,
      });
    } catch (error) {
      add('replay', 'not verifiable', `the gate could not be run again: ${scrub((error as Error).message, [])}`);
      return;
    }
    const then = factsOf({
      verdict: verdict.payload,
      criteria: docs.find((d) => d.schema === 'vgate.criteria/1')?.payload,
      guard: guard?.payload,
      junit,
    });
    const now = factsOf(replayed);
    for (const group of ['verdict', 'steps', 'tests', 'criteria'] as const) {
      const diff = differences(group, then[group], now[group]);
      const count = Object.keys(then[group]).length;
      if (diff.length === 0)
        add(`replay ${group}`, 'verified', `${count} ${group === 'verdict' ? 'fact' : group} the same as the evidence`);
      else
        add(
          `replay ${group}`,
          'failed',
          diff.slice(0, 20).join('; ') + (diff.length > 20 ? `; and ${diff.length - 20} more` : ''),
        );
    }
    if (guard) {
      if (!replayed.guard)
        add('replay guard', 'not verifiable', 'the guard could not be run again (is its base ref in this checkout?)');
      else {
        const diff = differences('guard finding', then.guard, now.guard);
        if (diff.length === 0)
          add('replay guard', 'verified', `${Object.keys(then.guard).length} findings, the same as the evidence`);
        else add('replay guard', 'failed', diff.join('; '));
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function finish(command: string, checks: Check[], bundle?: RunBundle): Result {
  const failed = checks.filter((c) => c.status === 'failed');
  const unverifiable = checks.filter((c) => c.status === 'not verifiable');
  const ok = failed.length === 0 && unverifiable.length === 0 && checks.length > 0;
  const tag = { verified: 'verified      ', failed: 'FAILED        ', 'not verifiable': 'not verifiable' } as const;
  return {
    command,
    ok,
    exitCode: ok ? EXIT.ok : EXIT.failed,
    summary: ok
      ? `EVIDENCE VERIFIED: ${checks.length} checks, all verified`
      : `EVIDENCE NOT VERIFIED: ${failed.length} failed, ${unverifiable.length} not verifiable, ${checks.length - failed.length - unverifiable.length} verified`,
    data: {
      run: bundle?.runId,
      project: bundle?.project,
      commit: bundle?.manifest?.commit?.sha ?? null,
      service: bundle?.manifest?.service ?? null,
      checks,
    },
    next: [],
    text: checks.map((c) => `  ${tag[c.status]} ${c.id}: ${c.detail}`),
  };
}
