/**
 * `vgate audit anchor` and `vgate audit verify` (docs/trust.md): the audit log checked from outside the server.
 *
 * The server hash-chains its audit log, but whoever runs the database can rewrite the whole chain, or drop its newest
 * entries, and the chain still verifies from inside. An anchor is the chain's head written somewhere the server's
 * operators do not control (a git repository of another team, a bucket, a directory a CI job commits). `verify`
 * recomputes every hash from the entries the server serves (never trusting its own /audit/verify) and requires every
 * anchor to still be part of that chain. An RFC 3161 time stamp (cli/rfc3161.ts) beside an anchor shows when it existed,
 * by an authority that is neither the server nor the anchoring job.
 *
 * The CLI only reads the server (and, with --report, tells it which head was anchored). It never pushes anywhere: the
 * operator's own job commits the directory.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { scrub } from './ci-oidc.ts';
import {
  advanceChain,
  chainStart,
  describeBreak,
  GENESIS,
  type ChainBreak,
  type ChainEntry,
} from '../packages/verification/audit-chain.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import {
  buildTimestampRequest,
  newNonce,
  parseTimestampRequest,
  verifyTimestamp,
  type TimestampResult,
} from './rfc3161.ts';
import { httpRequest, isLoopback, NetworkError, printable, type RetryPolicy } from './runner.ts';
import {
  AUDIT_TOKEN_PATTERN,
  jsonOf,
  NotReady,
  notReadyResult,
  reader,
  type Reader,
  type ServerOptions,
} from './trust-client.ts';

export const ANCHOR_SCHEMA = 'vgate.audit-anchor/1';
const ANCHOR_FILE = /^audit-anchor-(\d{12})\.json$/;
const PAGE = 1000;
/** A time stamp may come a little before the anchor's own clock says it was written (clocks differ). */
const CLOCK_SKEW_MS = 10 * 60_000;
const MAX_ANCHOR_BYTES = 16 * 1024;

export interface AuditAnchor {
  schema: typeof ANCHOR_SCHEMA;
  server: string;
  seq: number;
  hash: string;
  at: string;
}

interface CommonOptions extends ServerOptions {
  /** The audit token (`VGATE_AUDIT_TOKEN`). */
  token?: string;
  /** Where the time stamp authority's CA certificate(s) are (`--tsa-ca`). */
  tsaCa?: string;
}

export interface AnchorOptions extends CommonOptions {
  out?: string;
  tsa?: string;
  /** Tell the server which head was anchored (POST /audit/anchors). */
  report?: boolean;
  /** A label for where the anchors are kept, shown in the trust receipt (never a credential). */
  location?: string;
  now?: Date;
  tsaRetry?: RetryPolicy;
}

export interface VerifyOptions extends CommonOptions {
  anchors?: string;
}

const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const tokenOf = (options: CommonOptions): string => {
  const token = options.token ?? (options.env ?? process.env).VGATE_AUDIT_TOKEN;
  if (!token)
    throw new NotReady(
      'Nothing was checked: no audit token. Set VGATE_AUDIT_TOKEN (an instance admin creates one: POST /audit/tokens, docs/trust.md)',
    );
  return token;
};

function readCa(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  if (path === '') throw new UsageError('--tsa-ca needs a value');
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new UsageError(`--tsa-ca ${printable(path)} cannot be read: ${(error as Error).message}`);
  }
}

/** The anchor file names in a directory, oldest first. Only regular files with this name count, never a link. */
function anchorFiles(dir: string): Array<{ name: string; path: string; seq: number }> {
  return readdirSync(dir)
    .map((name) => ({ name, match: ANCHOR_FILE.exec(name) }))
    .filter((f): f is { name: string; match: RegExpExecArray } => f.match !== null)
    .map((f) => ({ name: f.name, path: join(dir, f.name), seq: Number(f.match[1]) }))
    .filter((f) => lstatSync(f.path).isFile())
    .sort((a, b) => a.seq - b.seq);
}

/** An anchor file's content, or why it is not one. */
export function parseAnchor(bytes: Buffer): { anchor: AuditAnchor } | { problem: string } {
  if (bytes.length > MAX_ANCHOR_BYTES) return { problem: 'is too large to be an anchor' };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { problem: 'is not JSON' };
  }
  const a = value as Record<string, unknown> | null;
  if (typeof a !== 'object' || a === null || a.schema !== ANCHOR_SCHEMA)
    return { problem: `is not a ${ANCHOR_SCHEMA}` };
  if (typeof a.server !== 'string' || !Number.isSafeInteger(a.seq) || (a.seq as number) < 1)
    return { problem: 'has no server or no positive seq' };
  if (!hex64(a.hash)) return { problem: 'has no SHA-256 hash' };
  if (typeof a.at !== 'string' || Number.isNaN(Date.parse(a.at))) return { problem: 'has no date' };
  return { anchor: { schema: ANCHOR_SCHEMA, server: a.server, seq: a.seq as number, hash: a.hash, at: a.at } };
}

interface Head {
  seq: number;
  hash: string;
}

async function headOf(r: Reader): Promise<Head> {
  const head = jsonOf<Partial<Head>>(await r.get('/audit/head'), 'the audit head', r.secrets);
  const { seq, hash } = head;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || !hex64(hash))
    throw new NotReady(
      `The server at ${r.server} answered /audit/head without a seq and a hash: is it a vgate server?`,
    );
  return { seq, hash };
}

/**
 * Walks the chain after `after` to the head, in pages, handing each page to `onPage`. The first break ends the walk.
 * `state` carries the previous hash, so a walk can start at an anchor instead of at the genesis.
 */
async function walk(
  r: Reader,
  state: ReturnType<typeof chainStart>,
  untilSeq: number,
  onPage: (entries: ChainEntry[]) => void,
): Promise<{ break?: ChainBreak; lastSeq: number }> {
  let after = state.lastSeq;
  for (;;) {
    if (state.lastSeq >= untilSeq) return { lastSeq: state.lastSeq };
    const page = jsonOf<{ items?: unknown; done?: unknown }>(
      await r.get(`/audit/entries?after=${after}&limit=${PAGE}`),
      'the audit entries',
      r.secrets,
    );
    if (!Array.isArray(page.items))
      throw new NotReady(`The server at ${r.server} answered /audit/entries without a list of entries`);
    // Entries appended after the head was read (a sign-in, an upload, this run's own report) are not part of the
    // snapshot being checked: walking past it would report a busy server as a tampered one.
    const all = page.items as ChainEntry[];
    const items = all.filter((e) => !(typeof e?.seq === 'number' && e.seq > untilSeq));
    const broken = advanceChain(state, items);
    onPage(items);
    if (broken) return { break: broken, lastSeq: state.lastSeq };
    if (items.length < all.length || items.length === 0 || page.done === true) return { lastSeq: state.lastSeq };
    // Never loop on a server that repeats a page: advanceChain already refused entries not after the last seen.
    after = state.lastSeq;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// vgate audit anchor

function checkTsaUrl(raw: string, allowInsecureHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`--tsa needs a URL such as https://tsa.example.com/tsr, not ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new UsageError(`--tsa must be an http(s) URL, not ${url.protocol}`);
  if (url.username || url.password) throw new UsageError('--tsa must not carry a user name or password');
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !allowInsecureHttp)
    throw new UsageError(
      `${url.origin} is plain http: pass --allow-insecure-http to use it (the time stamp response is signed, but the request would be readable)`,
    );
  return url;
}

function stamp(
  options: AnchorOptions,
  data: Buffer,
  caPem: string | undefined,
): Promise<{ response: Buffer; request: Buffer; nonce: Buffer; result: TimestampResult }> {
  const url = checkTsaUrl(options.tsa as string, options.allowInsecureHttp === true);
  const nonce = newNonce();
  const request = buildTimestampRequest(createHash('sha256').update(data).digest(), nonce);
  return httpRequest(url.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/timestamp-query', accept: 'application/timestamp-reply' },
    body: request,
    binary: true,
    signal: options.signal,
    timeoutMs: 30_000,
  }).then((answer) => {
    if (answer.status !== 200 || !answer.bytes)
      throw new NotReady(`The time stamp authority answered HTTP ${answer.status}`);
    return { response: answer.bytes, request, nonce, result: verifyTimestamp(answer.bytes, { data, nonce, caPem }) };
  });
}

export async function auditAnchor(options: AnchorOptions): Promise<Result> {
  const command = 'audit anchor';
  if (options.out === undefined || options.out === '')
    throw new UsageError(
      `Pass --out <dir>, where the anchor is written (a git checkout your own job commits, or any directory)`,
    );
  if (options.tsaCa !== undefined && options.tsa === undefined) throw new UsageError('--tsa-ca belongs to --tsa');
  if (options.tsa === '') throw new UsageError('--tsa needs a value');
  if (options.location === '') throw new UsageError('--location needs a value');
  const caPem = readCa(options.tsaCa);
  if (options.tsa !== undefined) checkTsaUrl(options.tsa, options.allowInsecureHttp === true);
  const out = resolve(options.out);
  let r: Reader;
  try {
    const token = tokenOf(options);
    r = reader(options, token, 'VGATE_AUDIT_TOKEN', AUDIT_TOKEN_PATTERN);
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error);
    throw error;
  }
  const now = options.now ?? new Date();
  try {
    const head = await headOf(r);
    if (head.seq === 0)
      return {
        command,
        ok: false,
        exitCode: EXIT.notReady,
        summary: `Nothing to anchor: the audit log of ${r.server} is empty`,
        data: { server: r.server },
        next: [],
      };

    // What is already anchored here: the newest anchor of this server is where the check of the chain starts.
    const known = existsSync(out) ? anchorFiles(out) : [];
    let previous: AuditAnchor | undefined;
    let previousFile: string | undefined;
    for (const file of known.reverse()) {
      const parsed = parseAnchor(readFileSync(file.path));
      if ('anchor' in parsed && parsed.anchor.server === r.server) {
        previous = parsed.anchor;
        previousFile = file.path;
        break;
      }
    }
    const fail = (summary: string, data: Record<string, unknown> = {}): Result => ({
      command,
      ok: false,
      exitCode: EXIT.failed,
      summary,
      data: { server: r.server, head, ...data },
      next: [],
    });
    if (previous && head.seq < previous.seq)
      return fail(
        `NOT ANCHORED: the server's audit log ends at entry ${head.seq}, below the anchor at entry ${previous.seq} (${previous.at}): entries were removed, or the log was rolled back`,
        { previous },
      );
    if (previous && head.seq === previous.seq && head.hash !== previous.hash)
      return fail(
        `NOT ANCHORED: the server's entry ${head.seq} has the hash ${head.hash}, the anchor kept says ${previous.hash}: the chain was rewritten`,
        { previous },
      );

    // The chain must be intact up to this head: from the genesis the first time, from the newest anchor afterwards.
    const state = chainStart();
    if (previous) {
      state.prevHash = previous.hash;
      state.lastSeq = previous.seq;
    }
    let checked = 0;
    const walked = await walk(r, state, head.seq, (items) => (checked += items.length));
    if (walked.break) return fail(`NOT ANCHORED: the audit chain does not verify: ${describeBreak(walked.break)}`);
    if (state.lastSeq !== head.seq || state.prevHash !== head.hash)
      return fail(
        `NOT ANCHORED: the entries the server serves end at ${state.lastSeq} (${state.prevHash}), not at the head it reports (${head.seq}, ${head.hash})`,
      );
    const mode = previous ? `since the anchor at entry ${previous.seq}` : 'from the genesis';
    const already = previous !== undefined && previousFile !== undefined && head.seq === previous.seq;
    // An anchor whose time stamp or report failed on an earlier run is finished now, not left unstamped forever.
    const wantStamp = options.tsa !== undefined && !(already && existsSync(`${previousFile}.tsr`));
    if (already && !wantStamp && options.report !== true)
      return {
        command,
        ok: true,
        exitCode: EXIT.ok,
        summary: `Already anchored: entry ${head.seq} is the newest anchor in ${printable(out)}; nothing new to write`,
        data: { server: r.server, seq: head.seq, hash: head.hash, written: false },
        next: [],
      };

    const record: AuditAnchor = already
      ? (previous as AuditAnchor)
      : { schema: ANCHOR_SCHEMA, server: r.server, seq: head.seq, hash: head.hash, at: now.toISOString() };
    const file = already
      ? (previousFile as string)
      : join(out, `audit-anchor-${String(head.seq).padStart(12, '0')}.json`);
    const name = basename(file);
    let bytes: Buffer;
    if (already) bytes = readFileSync(file);
    else {
      bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
      mkdirSync(out, { recursive: true });
      // 'wx': an anchor is never overwritten; two different heads of one seq would be the alarm, not a file to replace.
      try {
        writeFileSync(file, bytes, { flag: 'wx', mode: 0o644 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return fail(
          `NOT ANCHORED: ${printable(file)} already exists and is not an anchor of ${r.server} that this run can read; move it away or anchor into another directory`,
        );
      }
    }
    const data: Record<string, unknown> = {
      server: r.server,
      seq: head.seq,
      hash: head.hash,
      at: record.at,
      file,
      checked: { entries: checked, mode },
      written: !already,
    };
    const text = [
      `  anchor ${printable(name)}: entry ${head.seq}, ${head.hash}${already ? ' (written on an earlier run)' : ''}`,
      `  chain verified ${mode} (${checked} entries)`,
    ];
    let tsaName: string | undefined;
    let stampFailure: Result | undefined;
    if (wantStamp) {
      try {
        const stamped = await stamp(options, bytes, caPem);
        if (!stamped.result.ok || (caPem !== undefined && !stamped.result.trusted)) {
          // With --tsa-ca, "could not be checked" is as bad as "failed": the operator asked for a trusted stamp.
          const bad = stamped.result.checks
            .filter(
              (c) =>
                c.status === 'failed' || (caPem !== undefined && c.status === 'not verifiable' && c.id !== 'nonce'),
            )
            .map((c) => `${c.id}: ${c.detail}`);
          stampFailure = fail(
            `${already ? `The anchor kept in ${printable(file)}` : `The anchor was written to ${printable(file)}`} but its time stamp is not valid: ${bad.join('; ')}`,
            { ...data, timestamp: stamped.result },
          );
        } else {
          writeFileSync(`${file}.tsr`, stamped.response, { flag: 'wx', mode: 0o644 });
          writeFileSync(`${file}.tsq`, stamped.request, { flag: 'wx', mode: 0o644 });
          tsaName = stamped.result.tsa;
          data.timestamp = { ...stamped.result, trusted: stamped.result.trusted };
          text.push(
            `  time stamp ${printable(name)}.tsr: ${stamped.result.genTime}${stamped.result.trusted ? ' (chains to the CA you gave)' : ' (TSA certificate not checked: no --tsa-ca)'}`,
          );
        }
      } catch (error) {
        const why =
          error instanceof NetworkError || error instanceof NotReady ? error.message : (error as Error).message;
        stampFailure = {
          command,
          ok: false,
          exitCode: error instanceof UsageError ? EXIT.usage : EXIT.notReady,
          summary: `${already ? `The anchor kept in ${printable(file)}` : `The anchor was written to ${printable(file)}`} but the time stamp authority could not be used: ${scrub(why, r.secrets)}`,
          data,
          next: [],
        };
      }
    }
    if (stampFailure) return { ...stampFailure, text };

    if (options.report === true) {
      let response;
      try {
        response = await httpRequest(`${r.server}/api/v1/audit/anchors`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokenOf(options)}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            seq: record.seq,
            hash: record.hash,
            at: record.at,
            ...(options.location ? { location: options.location } : {}),
            ...(tsaName ? { tsa: tsaName.slice(0, 300) } : {}),
          }),
          signal: options.signal,
        });
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        return {
          command,
          ok: false,
          exitCode: EXIT.notReady,
          summary: `${already ? `The anchor kept in ${printable(file)}` : `The anchor was written to ${printable(file)}`} but could not be reported: ${scrub(error.message, r.secrets)}`,
          data,
          next: [],
          text,
        };
      }
      data.reported = response.status === 201 || response.status === 200;
      if (!data.reported)
        return {
          command,
          ok: false,
          exitCode: response.status >= 500 ? EXIT.notReady : EXIT.failed,
          summary: `${already ? `The anchor kept in ${printable(file)}` : `The anchor was written to ${printable(file)}`} but the server refused the report (HTTP ${response.status}): ${scrub(response.body.slice(0, 300), r.secrets)}`,
          data,
          next: [],
          text,
        };
      text.push('  reported to the server (it shows in the trust receipts of changes up to this entry)');
    }
    return {
      command,
      ok: true,
      exitCode: EXIT.ok,
      summary: already
        ? `ANCHORED entry ${head.seq} of ${r.server}: the anchor written earlier in ${printable(file)} is now ${[wantStamp ? 'time-stamped' : '', options.report === true ? 'reported' : ''].filter(Boolean).join(' and ')}`
        : `ANCHORED entry ${head.seq} of ${r.server} in ${printable(file)}; commit it from a job the server's admins do not control`,
      data,
      next: [`${CLI} audit verify --anchors ${out}`],
      text,
    };
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// vgate audit verify

export interface AnchorReport {
  file: string;
  seq: number;
  hash: string;
  at: string;
  status: 'verified' | 'failed';
  problem?: string;
  timestamp?: { status: 'verified' | 'failed' | 'not verifiable'; genTime?: string; trusted: boolean; detail: string };
}

export async function auditVerify(options: VerifyOptions): Promise<Result> {
  const command = 'audit verify';
  if (options.anchors === undefined || options.anchors === '')
    throw new UsageError(
      `Pass --anchors <dir>, the directory ${CLI} audit anchor wrote: without an anchor kept outside the server there is nothing independent to compare the chain with`,
    );
  const caPem = readCa(options.tsaCa);
  const dir = resolve(options.anchors);
  let files: ReturnType<typeof anchorFiles>;
  try {
    files = anchorFiles(dir);
  } catch (error) {
    throw new UsageError(`--anchors ${printable(options.anchors)} cannot be read: ${(error as Error).message}`);
  }
  let r: Reader;
  try {
    const token = tokenOf(options);
    r = reader(options, token, 'VGATE_AUDIT_TOKEN', AUDIT_TOKEN_PATTERN);
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error);
    throw error;
  }
  if (files.length === 0)
    return {
      command,
      ok: false,
      exitCode: EXIT.notReady,
      summary: `Nothing was checked: ${printable(dir)} holds no audit-anchor-<seq>.json file`,
      data: { server: r.server, anchors: [] },
      next: [`${CLI} audit anchor --server ${r.server} --out ${dir}`],
    };

  // Read the anchors first: their seqs are the only entries whose hash must be remembered while walking.
  const loaded = files.map((f) => {
    const bytes = readFileSync(f.path);
    return { ...f, bytes, parsed: parseAnchor(bytes) };
  });
  const wanted = new Map<number, string>();
  for (const f of loaded) if ('anchor' in f.parsed) wanted.set(f.parsed.anchor.seq, '');

  try {
    const head = await headOf(r);
    const state = chainStart();
    const walked = await walk(r, state, head.seq, (items) => {
      for (const e of items) if (wanted.has(e.seq)) wanted.set(e.seq, e.hash);
    });
    const problems: string[] = [];
    let chainOk = true;
    if (walked.break) {
      chainOk = false;
      problems.push(`the chain does not verify: ${describeBreak(walked.break)}`);
    } else if (state.lastSeq !== head.seq || state.prevHash !== head.hash) {
      chainOk = false;
      problems.push(
        `the entries end at ${state.lastSeq} (${state.prevHash}), but the server reports the head ${head.seq} (${head.hash})`,
      );
    }
    const reports: AnchorReport[] = [];
    for (const f of loaded) {
      const base = { file: f.name, seq: f.seq, hash: '', at: '' };
      if (!('anchor' in f.parsed)) {
        const problem = `${f.name} ${f.parsed.problem}`;
        problems.push(problem);
        reports.push({ ...base, status: 'failed', problem });
        continue;
      }
      const a = f.parsed.anchor;
      const report: AnchorReport = { file: f.name, seq: a.seq, hash: a.hash, at: a.at, status: 'verified' };
      const fail = (problem: string) => {
        report.status = 'failed';
        report.problem = problem;
        problems.push(`anchor ${a.seq} (${a.at}): ${problem}`);
      };
      if (a.seq !== f.seq) fail(`its file name says entry ${f.seq}, its content entry ${a.seq}`);
      else if (a.server !== r.server) fail(`it is an anchor of ${printable(a.server)}, not of ${r.server}`);
      else if (state.lastSeq < a.seq)
        fail(
          walked.break
            ? `it is beyond the break in the chain (the chain is only intact to entry ${state.lastSeq})`
            : `the server's chain ends at entry ${state.lastSeq}, below this anchor: entries were removed or the log was rolled back`,
        );
      else if (wanted.get(a.seq) === '')
        fail(`the chain has no entry ${a.seq} (it was removed), though entries after it exist`);
      else if (wanted.get(a.seq) !== a.hash)
        fail(
          `the chain's entry ${a.seq} has the hash ${wanted.get(a.seq)}, the anchor says ${a.hash}: it was rewritten`,
        );

      const tsr = `${f.path}.tsr`;
      if (existsSync(tsr) && lstatSync(tsr).isFile()) {
        let nonce: Buffer | undefined;
        const tsq = `${f.path}.tsq`;
        if (existsSync(tsq)) {
          try {
            const sent = parseTimestampRequest(readFileSync(tsq));
            if (sent.imprint.equals(createHash('sha256').update(f.bytes).digest())) nonce = sent.nonce;
          } catch {
            /* an unreadable request file leaves the nonce unverified */
          }
        }
        const stamped = verifyTimestamp(readFileSync(tsr), { data: f.bytes, nonce, caPem });
        const failedChecks = stamped.checks.filter((c) => c.status === 'failed');
        const unverifiable = stamped.checks.filter((c) => c.status === 'not verifiable');
        let status: 'verified' | 'failed' | 'not verifiable' = stamped.ok
          ? unverifiable.length
            ? 'not verifiable'
            : 'verified'
          : 'failed';
        // The reason that matters most first: the signature and the CA, then the rest (the nonce is often just absent).
        const rank = (c: { id: string }) => ['signature', 'chain', 'usage', 'imprint'].indexOf(c.id) >>> 0;
        const first = (list: typeof stamped.checks) => [...list].sort((x, y) => rank(x) - rank(y))[0];
        let detail = (first(failedChecks) ?? first(unverifiable) ?? stamped.checks[stamped.checks.length - 1]).detail;
        if (caPem !== undefined && status === 'not verifiable') {
          // --tsa-ca asks for a stamp that is shown to come from a TSA you trust; anything less fails.
          const unchecked = unverifiable.filter((c) => c.id !== 'nonce');
          if (unchecked.length > 0 || !stamped.trusted) {
            status = 'failed';
            detail = first(unchecked)?.detail ?? 'the TSA certificate was not shown to chain to a CA in --tsa-ca';
          } else status = 'verified';
        }
        if (stamped.ok && stamped.genTime && Date.parse(stamped.genTime) < Date.parse(a.at) - CLOCK_SKEW_MS) {
          status = 'failed';
          detail = `the time stamp (${stamped.genTime}) is older than the anchor's own date (${a.at})`;
        }
        report.timestamp = { status, genTime: stamped.genTime, trusted: stamped.trusted, detail };
        if (status === 'failed') fail(`its time stamp is not valid: ${detail}`);
      }
      reports.push(report);
    }

    const verified = reports.filter((a) => a.status === 'verified').length;
    const ok = problems.length === 0 && chainOk;
    const newest = reports.reduce((m, a) => Math.max(m, a.seq), 0);
    const stamped = reports.filter((a) => a.timestamp?.status === 'verified').length;
    const text = [
      ...reports.map(
        (a) =>
          `  ${a.status === 'verified' ? 'verified' : 'FAILED  '} anchor ${a.seq} (${a.at})${a.timestamp ? `; time stamp ${a.timestamp.status}${a.timestamp.genTime ? ` at ${a.timestamp.genTime}` : ''}${a.timestamp.status === 'not verifiable' ? ` (${a.timestamp.detail})` : ''}` : ''}${a.problem ? `: ${a.problem}` : ''}`,
      ),
      ...problems.filter((p) => !p.startsWith('anchor ')).map((p) => `  FAILED   ${p}`),
    ];
    return {
      command,
      ok,
      exitCode: ok ? EXIT.ok : EXIT.failed,
      summary: ok
        ? `AUDIT LOG VERIFIED: ${state.entries} entries recomputed from the genesis to entry ${state.lastSeq}; ${verified} of ${reports.length} anchors are part of this chain (newest: entry ${newest})${stamped > 0 ? `; ${stamped} with an RFC 3161 time stamp` : ''}`
        : `AUDIT LOG NOT VERIFIED: ${problems.length} problem${problems.length === 1 ? '' : 's'}; first: ${problems[0]}`,
      data: {
        server: r.server,
        entries: state.entries,
        head: { seq: head.seq, hash: head.hash },
        genesis: GENESIS,
        anchors: reports,
        problems,
      },
      next: [],
      text,
    };
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error);
    throw error;
  }
}
