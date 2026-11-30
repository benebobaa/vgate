/**
 * Samples an app's processes for `vgate resources` (docs/resources.md): resident memory, open file descriptors,
 * established outbound TCP connections, threads and CPU time, summed over every process of the app.
 *
 *   container   the app runs in a sealed environment: one long-lived probe container (busybox) joins the app
 *               container's PID and network namespaces and reads /proc. Any image, any language, distroless too.
 *   host-proc   a host app on Linux: its process tree (from the port it listens on), read from /proc.
 *   host-ps     a host app elsewhere (macOS): `ps` and `lsof`.
 *
 * A value that cannot be read is null (unmeasured), never 0. The parsers are pure and exported for the tests; the
 * probes only run programs and hand their output to them.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';
import { processName } from '../env/lifecycle.ts';
import type { ProcessSample, SideRun } from './types.ts';

/** The probe container's image, pinned: it only needs a shell and /proc. */
export const PROBE_IMAGE = 'busybox:1.36.1';
/** Every probe container carries this label (beside the run's labels), so a sweep finds it after a crash. */
export const PROBE_LABEL = 'dev.vgate.probe';

/** Clock ticks per second when the probe cannot ask (`getconf CLK_TCK`): Linux's USER_HZ is 100 everywhere. */
const DEFAULT_CLK_TCK = 100;

export interface Prober {
  kind: SideRun['probe'];
  sample(): Promise<ProcessSample>;
  /** Removes what the probe started (the probe container). Safe to call twice. */
  close(): Promise<void>;
}

export const emptySample = (at = Date.now()): ProcessSample => ({
  at,
  rssBytes: null,
  fds: null,
  tcp: null,
  threads: null,
  cpuSeconds: null,
});

// ---------------------------------------------------------------------------------------------------------------
// Pure parsers.
// ---------------------------------------------------------------------------------------------------------------

/** `/proc/<pid>/stat`: state, parent and CPU ticks. The comm field may hold spaces and parentheses: read after the last `)`. */
export function parseStat(
  line: string,
): { state: string; ppid: number; session: number; utime: number; stime: number } | undefined {
  const close = line.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = line
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // After the comm: state(3) ppid(4) pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime(14) stime(15)
  const [state, ppid, session] = [fields[0], Number(fields[1]), Number(fields[3])];
  const [utime, stime] = [Number(fields[11]), Number(fields[12])];
  if (!state || ![ppid, session, utime, stime].every(Number.isFinite)) return undefined;
  return { state, ppid, session, utime, stime };
}

/** `/proc/<pid>/status`: VmRSS (kB), Threads and PPid; absent fields are undefined (a zombie has no VmRSS). */
export function parseStatus(text: string): { rssKb?: number; threads?: number; ppid?: number } {
  const out: { rssKb?: number; threads?: number; ppid?: number } = {};
  for (const line of text.split('\n')) {
    const [key, value] = line.split(/:\s*/, 2);
    const n = Number.parseInt(value ?? '', 10);
    if (!Number.isFinite(n)) continue;
    if (key === 'VmRSS') out.rssKb = n;
    else if (key === 'Threads') out.threads = n;
    else if (key === 'PPid') out.ppid = n;
  }
  return out;
}

interface TcpLine {
  localPort: number;
  state: string;
  inode: string;
}

function tcpLines(text: string): TcpLine[] {
  const out: TcpLine[] = [];
  for (const raw of text.split('\n')) {
    // `  0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000  0 12345 1 ...`
    const fields = raw.trim().split(/\s+/);
    if (fields.length < 10 || !/^\d+:$/.test(fields[0])) continue;
    const local = fields[1];
    const port = Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 16);
    if (!Number.isFinite(port)) continue;
    out.push({ localPort: port, state: fields[3].toUpperCase(), inode: fields[9] });
  }
  return out;
}

/**
 * ESTABLISHED (01) connections in `/proc/net/tcp` and `/proc/net/tcp6` text whose local port is not one the app
 * listens on: what the app opened, not the clients' keep-alive to it. Listening ports are the LISTEN (0A) lines of
 * the same text plus `listenPorts`. `inodes`: only the sockets of these processes (a host's /proc/net shows every
 * process's connections).
 */
export function countEstablished(text: string, listenPorts: number[] = [], inodes?: ReadonlySet<string>): number {
  const lines = tcpLines(text);
  const listening = new Set([...listenPorts, ...lines.filter((l) => l.state === '0A').map((l) => l.localPort)]);
  return lines.filter(
    (l) => l.state === '01' && !listening.has(l.localPort) && (inodes === undefined || inodes.has(l.inode)),
  ).length;
}

/** The inode of the socket listening on `port` (LISTEN lines of /proc/net/tcp text), or undefined. */
export function listeningInode(text: string, port: number): string | undefined {
  return tcpLines(text).find((l) => l.state === '0A' && l.localPort === port)?.inode;
}

/** `pid` and every process below it, from (pid, ppid) pairs. */
export function descendants(pairs: ReadonlyArray<[number, number]>, root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const [pid, ppid] of pairs) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  const out: number[] = [];
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    stack.push(...(kids.get(pid) ?? []));
  }
  return out;
}

/**
 * The probe container's script. It lists every process of the namespace with its parent, VmRSS, Threads, fd count
 * and stat line, then the namespace's TCP table. Only shell builtins run inside the process loop (no forks to count),
 * and the parser leaves out the probe's own processes. Pure.
 */
export function containerScript(): string {
  return [
    'clk=$(getconf CLK_TCK 2>/dev/null) || clk=',
    'case "$clk" in ""|*[!0-9]*) clk=-;; esac',
    'echo "VGATE-PROBE 1"',
    'echo "CLK $clk"',
    'self=-; read -r self 2>/dev/null < /tmp/self',
    'echo "SELF ${self:--} $$"',
    'for d in /proc/[0-9]*; do',
    '  p=${d#/proc/}',
    '  stat=; read -r stat 2>/dev/null < "$d/stat" || continue',
    '  rss=-; thr=-; pp=-',
    '  while read -r k v rest; do',
    '    case "$k" in VmRSS:) rss=$v;; Threads:) thr=$v;; PPid:) pp=$v;; esac',
    '  done 2>/dev/null < "$d/status"',
    '  n=0; fds=-',
    '  for f in "$d"/fd/*; do',
    '    if [ -L "$f" ] || [ -e "$f" ]; then n=$((n+1)); fds=$n; fi',
    '  done',
    '  echo "P $p $pp $rss $thr $fds $stat"',
    'done',
    'echo NET',
    // IPv4's table must be read (a failure is unmeasured, not "no connections"); IPv6's exists only where it is enabled.
    'if [ -r /proc/net/tcp ]; then cat /proc/net/tcp 2>/dev/null || echo NETFAIL; else echo NETFAIL; fi',
    'if [ -e /proc/net/tcp6 ]; then cat /proc/net/tcp6 2>/dev/null || echo NETFAIL; fi',
    'echo END',
  ].join('\n');
}

interface ProcRow {
  pid: number;
  ppid: number | undefined;
  rssKb: number | undefined;
  threads: number | undefined;
  fds: number | undefined;
  stat: ReturnType<typeof parseStat>;
}

/** Sums rows of processes into a sample: any row missing a value makes that value unmeasured. */
function sum(rows: ProcRow[], clk: number, tcp: number | null, at: number): ProcessSample {
  if (rows.length === 0) return emptySample(at);
  const total = (pick: (r: ProcRow) => number | undefined): number | null => {
    let n = 0;
    for (const row of rows) {
      const v = pick(row);
      if (v === undefined || !Number.isFinite(v)) return null;
      n += v;
    }
    return n;
  };
  const rssKb = total((r) => r.rssKb);
  const ticks = total((r) => (r.stat ? r.stat.utime + r.stat.stime : undefined));
  return {
    at,
    rssBytes: rssKb === null ? null : rssKb * 1024,
    fds: total((r) => r.fds),
    tcp,
    threads: total((r) => r.threads),
    cpuSeconds: ticks === null ? null : ticks / clk,
  };
}

/**
 * The output of containerScript(), as one sample of the app's processes: the probe's own (its sleeping process, the
 * exec'd shell and anything that shell started) and zombies are left out. Pure.
 */
export function parseContainerSample(text: string, listenPorts: number[], at = Date.now()): ProcessSample {
  const lines = text.split('\n');
  if (!lines.some((l) => l.trim() === 'VGATE-PROBE 1')) return emptySample(at);
  let clk = DEFAULT_CLK_TCK;
  const own = new Set<number>();
  const rows: ProcRow[] = [];
  const net: string[] = [];
  let inNet = false;
  let ended = false;
  const num = (s: string | undefined) => (s === undefined || s === '-' ? undefined : Number.parseInt(s, 10));
  for (const line of lines) {
    if (inNet) {
      if (line.trim() === 'END') {
        inNet = false;
        ended = true;
      } else net.push(line);
      continue;
    }
    const parts = line.split(' ');
    if (parts[0] === 'CLK') clk = num(parts[1]) || DEFAULT_CLK_TCK;
    else if (parts[0] === 'SELF')
      for (const p of parts.slice(1)) {
        const pid = num(p);
        if (pid !== undefined) own.add(pid);
      }
    else if (parts[0] === 'NET') inNet = true;
    else if (parts[0] === 'P' && parts.length >= 7) {
      const pid = num(parts[1]);
      if (pid === undefined) continue;
      rows.push({
        pid,
        ppid: num(parts[2]),
        rssKb: num(parts[3]),
        threads: num(parts[4]),
        fds: num(parts[5]),
        stat: parseStat(parts.slice(6).join(' ')),
      });
    }
  }
  const pairs = rows.map((r): [number, number] => [r.pid, r.ppid ?? r.stat?.ppid ?? -1]);
  const probe = new Set([...own].flatMap((pid) => descendants(pairs, pid)));
  const app = rows.filter((r) => !probe.has(r.pid) && r.stat?.state !== 'Z');
  // A table cut short (the exec killed) or unreadable is not "no connections".
  const readable =
    ended && !net.some((l) => l.trim() === 'NETFAIL') && net.some((l) => /^\s*sl\s+local_address/.test(l));
  const tcp = readable ? countEstablished(net.join('\n'), listenPorts) : null;
  return sum(app, clk, tcp, at);
}

/** `[dd-][hh:]mm:ss[.ss]` (ps `time`) in seconds; undefined when it is not one. */
export function parseCpuTime(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!m) return undefined;
  const [, days, hours, minutes, seconds] = m;
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** `ps -o rss=,time=` lines (one per process): summed RSS (KiB) and CPU seconds; null when any line is unreadable. */
export function parsePs(text: string): { rssKb: number | null; cpuSeconds: number | null } {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return { rssKb: null, cpuSeconds: null };
  let rss: number | null = 0;
  let cpu: number | null = 0;
  for (const line of lines) {
    const [r, t] = line.trim().split(/\s+/);
    const kb = Number.parseInt(r ?? '', 10);
    const seconds = parseCpuTime(t ?? '');
    rss = rss === null || !Number.isFinite(kb) ? null : rss + kb;
    cpu = cpu === null || seconds === undefined ? null : cpu + seconds;
  }
  return { rssKb: rss, cpuSeconds: cpu };
}

/** `ps -M -p <pids>`: one line per thread under one header. */
export function countPsThreads(text: string): number | null {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  return lines.length < 2 ? null : lines.length - 1;
}

/** `lsof -F f` output: the numbered file descriptors (`f12`), not cwd, txt or memory-mapped entries. */
export function countLsofFds(text: string): number {
  return text.split('\n').filter((l) => /^f\d+$/.test(l.trim())).length;
}

/**
 * `lsof -F n -iTCP -sTCP:ESTABLISHED` output: the connections whose local port is not a listening port of the app
 * (`n127.0.0.1:52344->127.0.0.1:5432`, `n[::1]:5000->[::1]:6000`).
 */
export function countLsofTcp(text: string, listenPorts: number[]): number {
  let n = 0;
  for (const line of text.split('\n')) {
    const name = line.trim();
    if (!name.startsWith('n') || !name.includes('->')) continue;
    const local = name.slice(1, name.indexOf('->'));
    const port = Number(local.slice(local.lastIndexOf(':') + 1));
    if (Number.isFinite(port) && !listenPorts.includes(port)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Probes.
// ---------------------------------------------------------------------------------------------------------------

interface Exec {
  code: number | null;
  out: string;
  err: string;
}

function runProgram(command: string, args: string[], timeoutMs = 30_000): Promise<Exec> {
  return new Promise((done) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: withoutJudgeSecrets(process.env) });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ code: null, out, err: `${err}${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, out, err });
    });
  });
}

const noProbe = (): Prober => ({ kind: 'none', sample: () => Promise.resolve(emptySample()), close: async () => {} });

export interface ContainerTarget {
  /** The environment's compose project and file (framework/env/lifecycle.ts EnvState). */
  project: string;
  composeFile: string;
  /** The port the app listens on inside its container: connections to it are clients, not the app's own. */
  appPort: number;
  /** runLabels() of the run's reports dir and service, so envDown-style sweeps find the probe. */
  labels: Record<string, string>;
  /** A short name for the probe container (`vgate-probe-<name>-<random>`). */
  name: string;
}

/**
 * A probe container in the app container's PID and network namespaces. Returns probe kind `none` (every value
 * unmeasured) when it cannot start, with the reason.
 */
export async function containerProber(target: ContainerTarget): Promise<Prober & { problem?: string }> {
  const ps = await runProgram('docker', ['compose', '-p', target.project, '-f', target.composeFile, 'ps', '-q', 'app']);
  const id = ps.out.split('\n')[0]?.trim();
  if (ps.code !== 0 || !id) return { ...noProbe(), problem: `the app container was not found: ${ps.err.trim()}` };
  const name = `vgate-probe-${target.name.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const labels = Object.entries({ ...target.labels, [PROBE_LABEL]: '1' }).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  const started = await runProgram(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '--pid',
      `container:${id}`,
      '--net',
      `container:${id}`,
      '--cap-add',
      'SYS_PTRACE',
      ...labels,
      PROBE_IMAGE,
      'sh',
      '-c',
      'echo $$ > /tmp/self; exec sleep 2147483647',
    ],
    180_000,
  );
  if (started.code !== 0)
    return { ...noProbe(), problem: `the probe container did not start: ${started.err.trim().split('\n').pop()}` };
  let closed = false;
  const script = containerScript();
  return {
    kind: 'container',
    async sample() {
      const at = Date.now();
      if (closed) return emptySample(at);
      const ran = await runProgram('docker', ['exec', name, 'sh', '-c', script]);
      return ran.code === 0 ? parseContainerSample(ran.out, [target.appPort], at) : emptySample(at);
    },
    async close() {
      if (closed) return;
      closed = true;
      await runProgram('docker', ['rm', '--force', name]);
    },
  };
}

/** Removes every probe container of a run (by its labels), whatever state it is in. How many it removed. */
export async function removeProbes(labels: Record<string, string>): Promise<number> {
  const filters = Object.entries({ ...labels, [PROBE_LABEL]: '1' }).flatMap(([k, v]) => [
    '--filter',
    `label=${k}=${v}`,
  ]);
  const listed = await runProgram('docker', ['ps', '--all', '--quiet', ...filters]);
  const ids = listed.code === 0 ? listed.out.split('\n').filter((l) => l.trim() !== '') : [];
  if (ids.length > 0) await runProgram('docker', ['rm', '--force', ...ids]);
  return ids.length;
}

/**
 * Programs that hold a published port for a container (Docker's proxy, Docker Desktop, OrbStack, Podman, Colima,
 * Lima): a listener of this kind means the app runs in a container, and the host's view of it measures the forwarder.
 */
const PORT_FORWARDER =
  /^(docker-proxy|com\.docker\..*|docker|dockerd|vpnkit.*|orbstack.*|OrbStack.*|rootlessport.*|slirp4netns|pasta|gvproxy|limactl|colima|qemu-system-.*|containerd.*|ssh)$/i;

/** Whether a listening process's executable name is a container's port forwarder (PORT_FORWARDER). Pure. */
export function isPortForwarder(name: string): boolean {
  return PORT_FORWARDER.test(name.trim());
}

/**
 * The app's processes on Linux: the root's tree, plus every process of the root's session (a double-forked helper
 * is no longer below the root, but stays in its session) unless that session is vgate's own. Pure.
 */
export function appProcesses(
  rows: ReadonlyArray<{ pid: number; ppid: number; session: number }>,
  root: number,
  selfSession?: number,
): number[] {
  const tree = new Set(
    descendants(
      rows.map((r): [number, number] => [r.pid, r.ppid]),
      root,
    ),
  );
  const session = rows.find((r) => r.pid === root)?.session;
  if (session !== undefined && session > 0 && session !== selfSession)
    for (const row of rows) if (row.session === session) tree.add(row.pid);
  return [...tree];
}

/** (pid, ppid) of every process on this machine. */
async function processPairs(procRoot: string | undefined): Promise<Array<[number, number]>> {
  if (procRoot) {
    const pairs: Array<[number, number]> = [];
    for (const entry of readdirSync(procRoot).filter((e) => /^\d+$/.test(e))) {
      try {
        const stat = parseStat(readFileSync(join(procRoot, entry, 'stat'), 'utf8'));
        if (stat) pairs.push([Number(entry), stat.ppid]);
      } catch {
        /* gone */
      }
    }
    return pairs;
  }
  const ps = await runProgram('ps', ['-A', '-o', 'pid=,ppid=']);
  return ps.out
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((p): p is [number, number] => p.length === 2 && p.every(Number.isInteger));
}

/** The pid listening on a TCP port: lsof, or (on Linux without it) the socket's inode in /proc. */
export async function listenerPid(port: number, procRoot = '/proc'): Promise<number | undefined> {
  const lsof = await runProgram('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']);
  const pid = Number(lsof.out.split('\n')[0]);
  if (Number.isInteger(pid) && pid > 0) return pid;
  if (!existsSync(join(procRoot, 'net', 'tcp'))) return undefined;
  const table = ['tcp', 'tcp6']
    .map((f) => {
      try {
        return readFileSync(join(procRoot, 'net', f), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
  const inode = listeningInode(table, port);
  if (!inode) return undefined;
  for (const entry of readdirSync(procRoot).filter((e) => /^\d+$/.test(e))) {
    try {
      for (const fd of readdirSync(join(procRoot, entry, 'fd')))
        if (readlinkSync(join(procRoot, entry, 'fd', fd)) === `socket:[${inode}]`) return Number(entry);
    } catch {
      /* another user's process, or gone */
    }
  }
  return undefined;
}

/** The app's processes from /proc: its tree and its session (appProcesses). */
function linuxTree(procRoot: string, root: number): number[] {
  const rows: Array<{ pid: number; ppid: number; session: number }> = [];
  for (const entry of readdirSync(procRoot).filter((e) => /^\d+$/.test(e))) {
    try {
      const stat = parseStat(readFileSync(join(procRoot, entry, 'stat'), 'utf8'));
      if (stat) rows.push({ pid: Number(entry), ppid: stat.ppid, session: stat.session });
    } catch {
      /* gone */
    }
  }
  let self: number | undefined;
  try {
    self = parseStat(readFileSync(join(procRoot, String(process.pid), 'stat'), 'utf8'))?.session;
  } catch {
    self = undefined;
  }
  return appProcesses(rows, root, self);
}

/** One process read from /proc (Linux). */
function readProc(procRoot: string, pid: number): { row: ProcRow; sockets: string[] } | undefined {
  const dir = join(procRoot, String(pid));
  try {
    const stat = parseStat(readFileSync(join(dir, 'stat'), 'utf8'));
    const status = parseStatus(readFileSync(join(dir, 'status'), 'utf8'));
    let fds: number | undefined;
    const sockets: string[] = [];
    try {
      const entries = readdirSync(join(dir, 'fd'));
      fds = entries.length;
      for (const fd of entries) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(dir, 'fd', fd)));
          if (m) sockets.push(m[1]);
        } catch {
          /* closed meanwhile */
        }
      }
    } catch {
      fds = undefined;
    }
    return {
      row: { pid, ppid: status.ppid, rssKb: status.rssKb, threads: status.threads, fds, stat },
      sockets,
    };
  } catch {
    return undefined;
  }
}

export interface HostTarget {
  /** The port the app listens on (on this machine). */
  port: number;
  /** The app's own pid when known (a declared host app): its tree is the app. Default: whoever listens on `port`. */
  pid?: number;
  /** Where /proc is (tests); default `/proc` on Linux, none elsewhere. */
  procRoot?: string;
  /** The executable name of a pid (tests); default framework/env/lifecycle.ts processName. */
  processName?: (pid: number) => string;
}

/** The host app's process tree, read from /proc on Linux (`host-proc`), with ps and lsof elsewhere (`host-ps`). */
export async function hostProber(target: HostTarget): Promise<Prober & { problem?: string }> {
  const procRoot = target.procRoot ?? (process.platform === 'linux' && existsSync('/proc/self') ? '/proc' : undefined);
  const root = target.pid ?? (await listenerPid(target.port, procRoot ?? '/proc'));
  if (root === undefined) return { ...noProbe(), problem: `no process was found listening on port ${target.port}` };
  const name = (target.processName ?? processName)(root);
  if (isPortForwarder(name))
    return {
      ...noProbe(),
      problem:
        `port ${target.port} is held by ${name} (pid ${root}), a container's port forwarder: the app runs in a container ` +
        `its stack.sh started, which the host cannot sample. Declare environment: in service.yaml so the container probe applies`,
    };
  const tree = async () => descendants(await processPairs(procRoot), root);

  if (procRoot) {
    return {
      kind: 'host-proc',
      sample() {
        const at = Date.now();
        const read = linuxTree(procRoot, root)
          .map((pid) => readProc(procRoot, pid))
          .filter((r) => r !== undefined);
        if (read.length === 0) return Promise.resolve(emptySample(at));
        const rows = read.map((r) => r.row).filter((r) => r.stat?.state !== 'Z');
        const inodes = new Set(read.flatMap((r) => r.sockets));
        const tables = ['tcp', 'tcp6'].map((f) => {
          try {
            return readFileSync(join(procRoot, 'net', f), 'utf8');
          } catch {
            return undefined;
          }
        });
        const tcp = tables.every((t) => t === undefined)
          ? null
          : countEstablished(tables.filter((t) => t !== undefined).join('\n'), [target.port], inodes);
        const clk = DEFAULT_CLK_TCK;
        return Promise.resolve(sum(rows, clk, tcp, at));
      },
      close: async () => {},
    };
  }

  return {
    kind: 'host-ps',
    async sample() {
      const at = Date.now();
      const pids = (await tree()).join(',');
      const [ps, threads, files, tcp] = await Promise.all([
        runProgram('ps', ['-o', 'rss=,time=', '-p', pids]),
        runProgram('ps', ['-M', '-p', pids]),
        runProgram('lsof', ['-n', '-P', '-F', 'f', '-p', pids]),
        runProgram('lsof', ['-n', '-P', '-a', '-p', pids, '-iTCP', '-sTCP:ESTABLISHED', '-F', 'n']),
      ]);
      const usage = ps.code === 0 ? parsePs(ps.out) : { rssKb: null, cpuSeconds: null };
      // lsof answers 1 both for "nothing matched" and for an error: only output, or silence, can be trusted.
      const lsofOk = (r: Exec) => r.code === 0 || (r.code === 1 && r.err.trim() === '');
      return {
        at,
        rssBytes: usage.rssKb === null ? null : usage.rssKb * 1024,
        fds: files.code === 0 ? countLsofFds(files.out) : null,
        tcp: lsofOk(tcp) ? countLsofTcp(tcp.out, [target.port]) : null,
        threads: threads.code === 0 ? countPsThreads(threads.out) : null,
        cpuSeconds: usage.cpuSeconds,
      };
    },
    close: async () => {},
  };
}
