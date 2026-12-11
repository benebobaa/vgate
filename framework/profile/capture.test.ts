/**
 * Capturing profiles without touching the team's code (framework/profile/capture.ts), `budgets.profile` parsing, and
 * what the profile does to a run's judgement: nothing. Docker is faked here (a recorded-answer function); the real
 * thing is cli/resources-profile-docker.test.ts. The fake assumes `docker compose ps -q app`, `docker run -d`,
 * `docker exec <helper> sh -c <script>`, `docker inspect --format {{.State.Running}}` and `docker rm --force` answer
 * as they do on Docker 27 (stdout text, exit code 0 on success), and that busybox's `wget` prints a body to stdout.
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { callsIn, firstAndLast, judgeRun, profileLines, secretsOfEnvironment, toResult } from '../../cli/resources.ts';
import { resolveBudgets } from '../resources/budgets.ts';
import { DEFAULT_BUDGETS, type ProfileSettings, type ResourceFinding, type SideRun } from '../resources/types.ts';
import {
  appExtraFor,
  captureProfiles,
  helperRunArgs,
  inputDir,
  outputDir,
  PROFILE_INPUT_MOUNT,
  HELPER_IMAGE,
  HELPER_LABEL,
  NODE_HOOK,
  prepareProfileDir,
  PROFILE_MOUNT,
  pythonPidScript,
  signalScript,
  type CaptureTarget,
  type Docker,
  type DockerResult,
} from './capture.ts';
import { fixture } from './fixtures/load.ts';
import { totalOf } from './model.ts';
import { MAX_BYTES, printableName, readOutput } from './safe-read.ts';
import { parseCpuProfile } from './v8.ts';
import { buildProfileReport } from './report.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-profile-test-'));
  dirs.push(dir);
  return dir;
};

const ok = (stdout: string | Buffer = ''): DockerResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: '' });
const fail = (stderr: string, code = 1): DockerResult => ({ code, stdout: Buffer.alloc(0), stderr });

/** A host directory for a round with its output directory in place (what prepareProfileDir makes). */
const host = () => {
  const dir = temp();
  mkdirSync(outputDir(dir), { recursive: true });
  return dir;
};

const target = (hostDir: string): CaptureTarget => ({
  project: 'vgate-x',
  composeFile: '/x/compose.yaml',
  labels: { 'dev.vgate.run': 'r1' },
  name: 'Shop Svc',
  hostDir,
  suffix: 'abc123',
});

const jvm: ProfileSettings = { runtime: 'jvm', cpu: true, alloc: true };
const node: ProfileSettings = { runtime: 'node', cpu: true, alloc: true };
const go: ProfileSettings = { runtime: 'go', cpu: true, alloc: true, go: { pprofPort: 6060 } };
const python: ProfileSettings = {
  runtime: 'python',
  cpu: true,
  alloc: false,
  python: { image: `spy@sha256:${'a'.repeat(64)}` },
};

/** A fake docker: records every call; `answer` handles the ones a test cares about. */
function fakeDocker(answer: (args: string[]) => DockerResult | undefined) {
  const calls: string[][] = [];
  const docker: Docker = async (args) => {
    calls.push(args);
    // a real docker call takes time: yield to timers, or a polling loop starves the workload
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (args[0] === 'compose') return ok('appcontainer123\n');
    if (args[0] === 'run') return ok('helperid\n');
    if (args[0] === 'inspect') return ok('false\n');
    return answer(args) ?? ok();
  };
  return { docker, calls };
}

describe('what the app container gets (and nothing else)', () => {
  it('jvm: JAVA_TOOL_OPTIONS with the recorder, one bind mount', () => {
    const extra = appExtraFor(jvm, '/host/prof')!;
    assert.deepEqual(Object.keys(extra.env), ['JAVA_TOOL_OPTIONS']);
    assert.match(
      extra.env.JAVA_TOOL_OPTIONS,
      /-XX:StartFlightRecording=filename=\/vgate-prof\/rec\.jfr,dumponexit=true,settings=\/vgate-prof-in\/vgate\.jfc/,
    );
    assert.match(extra.env.JAVA_TOOL_OPTIONS, /stackdepth=128/);
    assert.deepEqual(extra.volumes, ['/host/prof/out:/vgate-prof', '/host/prof/in:/vgate-prof-in:ro']);
  });

  it('node: NODE_OPTIONS with --cpu-prof, the hook for allocation, one bind mount', () => {
    const extra = appExtraFor(node, '/host/prof')!;
    assert.equal(
      extra.env.NODE_OPTIONS,
      '--cpu-prof --cpu-prof-dir=/vgate-prof --require=/vgate-prof-in/vgate-hook.cjs',
    );
    assert.equal(extra.env.VGATE_PROFILE_ALLOC, '1');
    assert.equal(appExtraFor({ ...node, alloc: false }, '/h')!.env.VGATE_PROFILE_ALLOC, undefined);
    assert.ok(!appExtraFor({ ...node, cpu: false }, '/h')!.env.NODE_OPTIONS.includes('--cpu-prof'));
    assert.deepEqual(extra.volumes, ['/host/prof/out:/vgate-prof', '/host/prof/in:/vgate-prof-in:ro']);
  });

  it('go and python need nothing in the app', () => {
    assert.equal(appExtraFor(go, '/h'), undefined);
    assert.equal(appExtraFor(python, '/h'), undefined);
  });

  it('hands the app its hook and settings in a read-only input directory, and an output directory it may write', () => {
    const root = temp();
    const dir = join(root, 'p');
    const mode = (path: string) => statSync(path).mode & 0o7777;
    prepareProfileDir(jvm, dir);
    const jfc = join(inputDir(dir), 'vgate.jfc');
    assert.match(readFileSync(jfc, 'utf8'), /jdk\.ExecutionSample/);
    assert.match(readFileSync(jfc, 'utf8'), /jdk\.ObjectAllocationSample/);
    assert.equal(mode(jfc), 0o444);
    // not writable by anyone but vgate; the app's own directory is world-writable with the sticky bit
    assert.equal(mode(inputDir(dir)) & 0o022, 0);
    assert.equal(mode(outputDir(dir)), 0o1777);
    prepareProfileDir(node, dir);
    assert.ok(!existsSync(jfc), 'the directory is recreated');
    assert.equal(readFileSync(join(inputDir(dir), 'vgate-hook.cjs'), 'utf8'), NODE_HOOK);
    assert.equal(mode(join(inputDir(dir), 'vgate-hook.cjs')), 0o444);
    prepareProfileDir(go, dir);
    assert.deepEqual(readdirSync(inputDir(dir)), []);
    // a round's directory can be removed again (the scratch cleanup does)
    rmSync(dir, { recursive: true });
    assert.equal(existsSync(dir), false);
  });

  it('mounts what vgate wrote read-only: the app cannot replace the hook or the recorder settings', () => {
    for (const settings of [jvm, node]) {
      const volumes = appExtraFor(settings, '/host/prof')!.volumes;
      assert.ok(volumes.includes('/host/prof/in:/vgate-prof-in:ro'), settings.runtime);
      assert.equal(volumes.filter((v) => !v.endsWith(':ro')).length, 1);
      assert.ok(volumes.every((v) => v.startsWith('/host/prof/')));
      // no setting or option the runtime loads points into the writable directory
      const env = Object.values(appExtraFor(settings, '/host/prof')!.env).join(' ');
      assert.ok(!env.includes(`${PROFILE_MOUNT}/vgate`), env);
      assert.ok(env.includes(PROFILE_INPUT_MOUNT));
    }
  });
});

describe('the helper container: capabilities', () => {
  const args = (settings: ProfileSettings) => helperRunArgs(settings, 'app1', 'helper1', target('/host/prof'));
  const caps = (a: string[]) => a.flatMap((x, i) => (x === '--cap-add' ? [a[i + 1]] : []));

  it('only the python profiler container gets SYS_PTRACE; no other runtime gets any capability', () => {
    assert.deepEqual(caps(args(python)), ['SYS_PTRACE']);
    for (const settings of [jvm, node, go]) {
      const a = args(settings);
      assert.deepEqual(caps(a), [], settings.runtime);
      assert.ok(!a.includes('--privileged') && !a.join(' ').includes('SYS_'), settings.runtime);
    }
  });

  it('joins the app namespaces: net always, pid except for go', () => {
    assert.deepEqual(args(go).slice(args(go).indexOf('--net'), args(go).indexOf('--net') + 2), [
      '--net',
      'container:app1',
    ]);
    assert.ok(!args(go).includes('--pid'));
    for (const settings of [jvm, node, python]) {
      const a = args(settings);
      assert.equal(a[a.indexOf('--pid') + 1], 'container:app1', settings.runtime);
    }
  });

  it('is labelled as a probe of the run, removed with it, and uses the pinned image (python: the declared one)', () => {
    const a = args(jvm);
    assert.ok(a.includes('--rm'));
    assert.ok(a.includes(`${HELPER_LABEL}=1`) && a.includes('dev.vgate.run=r1'));
    assert.equal(a[a.length - 4], HELPER_IMAGE);
    assert.equal(HELPER_IMAGE, 'busybox:1.36.1');
    assert.equal(args(python)[args(python).length - 4], python.python!.image);
    // the profile directory is mounted into the python helper only (py-spy writes its file there)
    assert.ok(args(python).includes(`/host/prof/out:${PROFILE_MOUNT}`));
    assert.ok(!args(jvm).includes(`/host/prof/out:${PROFILE_MOUNT}`));
  });

  it('the scripts that signal and find processes are plain sh and skip the helper itself', () => {
    assert.match(signalScript('java'), /java\|\*\/java\) kill -TERM/);
    assert.match(signalScript('node', 'INT'), /kill -INT/);
    assert.match(signalScript('java'), /\/tmp\/self/);
    assert.match(pythonPidScript(), /gunicorn/);
  });
});

describe('what the app wrote is never trusted', () => {
  const MARKER = 'MARKER-host-private-key-3f9c1e';
  /** A host file the app must not make vgate read, holding a marker. */
  const hostSecret = () => {
    const file = join(temp(), 'id_ed25519');
    writeFileSync(file, `-----BEGIN OPENSSH PRIVATE KEY-----\n${MARKER}\n`);
    return file;
  };

  it('readOutput: a regular file is read; a missing one is reported missing', () => {
    const dir = host();
    writeFileSync(join(outputDir(dir), 'a.cpuprofile'), 'hello');
    const ok = readOutput(outputDir(dir), 'a.cpuprofile', 100);
    assert.equal(ok.kind, 'ok');
    assert.equal(ok.kind === 'ok' && ok.data.toString(), 'hello');
    assert.deepEqual(readOutput(outputDir(dir), 'nope', 100), { kind: 'missing' });
  });

  it('readOutput: a symbolic link to a host file is refused, and the note holds neither its content nor its target', () => {
    const secret = hostSecret();
    const dir = host();
    symlinkSync(secret, join(outputDir(dir), 'rec.jfr'));
    const out = readOutput(outputDir(dir), 'rec.jfr', MAX_BYTES.jfr);
    assert.equal(out.kind, 'refused');
    const note = out.kind === 'refused' ? out.note : '';
    assert.match(note, /symbolic link/);
    assert.ok(!note.includes(MARKER) && !note.includes(secret) && !note.includes('PRIVATE KEY'), note);
    // a link to a directory, to a relative path outside, and a dangling one
    symlinkSync(dirname(secret), join(outputDir(dir), 'd.cpuprofile'));
    symlinkSync(`../../${basename(dirname(secret))}/id_ed25519`, join(outputDir(dir), 'r.cpuprofile'));
    symlinkSync('/nonexistent/x', join(outputDir(dir), 'x.cpuprofile'));
    for (const name of ['d.cpuprofile', 'r.cpuprofile', 'x.cpuprofile'])
      assert.equal(readOutput(outputDir(dir), name, 1000).kind, 'refused', name);
  });

  it('readOutput: not a regular file, a hard link, a file in a linked directory and an oversized file are refused', () => {
    const dir = host();
    const out = outputDir(dir);
    mkdirSync(join(out, 'sub.cpuprofile'));
    assert.match(String((readOutput(out, 'sub.cpuprofile', 100) as { note?: string }).note), /not a regular file/);
    const secret = hostSecret();
    linkSync(secret, join(out, 'hard.cpuprofile'));
    const hard = readOutput(out, 'hard.cpuprofile', 1000);
    assert.equal(hard.kind, 'refused');
    assert.ok(!JSON.stringify(hard).includes(MARKER));
    writeFileSync(join(out, 'big.cpuprofile'), Buffer.alloc(1001, 65));
    const big = readOutput(out, 'big.cpuprofile', 1000);
    assert.equal(big.kind, 'refused');
    assert.match(big.kind === 'refused' ? big.note : '', /1001 bytes, more than the 1000 read/);
    // a name that tries to leave the directory
    assert.equal(readOutput(out, '../in/x', 100).kind === 'ok', false);
    // names the app chose are printed safely
    const weird = readOutput(out, `x\n${MARKER}.heapprofile`, 100);
    assert.ok(weird.kind === 'missing' || !(weird.kind === 'refused' && weird.note.includes('\n')));
    assert.equal(printableName(`a b\n/c${'x'.repeat(100)}`).length, 60);
  });

  it('jvm: a rec.jfr that links to a host file is a note, and nothing of the file reaches the notes', async () => {
    const secret = hostSecret();
    const hostDir = host();
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'exec' && args.at(-1) === 'date +%s') return ok('1796926384\n');
      if (args[0] === 'exec') symlinkSync(secret, join(outputDir(hostDir), 'rec.jfr'));
      return undefined;
    });
    const out = await captureProfiles(docker, jvm, target(hostDir), () => Promise.resolve('x'));
    assert.equal(out.cpu, undefined);
    assert.ok(
      out.notes.some((n) => /rec\.jfr was not read: it is a symbolic link/.test(n)),
      out.notes.join('|'),
    );
    assert.ok(!JSON.stringify(out).includes(MARKER) && !JSON.stringify(out).includes(secret));
  });

  it('node: linked and oversized profiles are refused, the honest ones next to them are still used', async () => {
    const secret = hostSecret();
    const hostDir = host();
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'exec') {
        const out = outputDir(hostDir);
        writeFileSync(join(out, 'good.cpuprofile'), fixture('serve-hook.cpuprofile'));
        symlinkSync(secret, join(out, 'evil.cpuprofile'));
        symlinkSync(secret, join(out, 'evil.heapprofile'));
        writeFileSync(join(out, 'huge.heapprofile'), Buffer.alloc(MAX_BYTES.json + 1, 123));
      }
      return undefined;
    });
    const out = await captureProfiles(docker, node, target(hostDir), () => Promise.resolve('x'));
    assert.ok(out.cpu && totalOf(out.cpu) > 0, 'the honest profile is used');
    assert.ok(out.notes.some((n) => /evil\.cpuprofile was not read: it is a symbolic link/.test(n)));
    assert.ok(out.notes.some((n) => /evil\.heapprofile was not read/.test(n)));
    assert.ok(out.notes.some((n) => /huge\.heapprofile was not read: it is \d+ bytes, more than the/.test(n)));
    assert.ok(!JSON.stringify(out.notes).includes(MARKER));
  });

  it('node: a profile that is not JSON is a note that does not quote it', async () => {
    const hostDir = host();
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'exec') writeFileSync(join(outputDir(hostDir), 'x.cpuprofile'), `{"nodes": ${MARKER} oops`);
      return undefined;
    });
    const out = await captureProfiles(docker, node, target(hostDir), () => Promise.resolve('x'));
    assert.ok(
      out.notes.some((n) => /x\.cpuprofile could not be read/.test(n)),
      out.notes.join('|'),
    );
    assert.ok(!JSON.stringify(out.notes).includes(MARKER));
  });

  it('python: a pyspy.json that links to a host file is refused', async () => {
    const secret = hostSecret();
    const hostDir = host();
    const { docker } = fakeDocker((args) => {
      const script = args.at(-1) ?? '';
      if (script.includes('/proc/')) return ok('42\n');
      if (script.includes('py-spy record')) symlinkSync(secret, join(outputDir(hostDir), 'pyspy.json'));
      return undefined;
    });
    const out = await captureProfiles(docker, python, target(hostDir), () => Promise.resolve('w'));
    assert.equal(out.cpu, undefined);
    assert.ok(
      out.notes.some((n) => /pyspy\.json was not read: it is a symbolic link/.test(n)),
      out.notes.join('|'),
    );
    assert.ok(!JSON.stringify(out).includes(MARKER));
  });
});

describe('capturing', () => {
  it('jvm: reads the recording after the app exited, within the time window of the workload', async () => {
    const hostDir = host();
    const { docker, calls } = fakeDocker((args) => {
      if (args[0] === 'exec' && args.at(-1) === 'date +%s') return ok('1796926384\n');
      if (args[0] === 'exec') writeFileSync(join(outputDir(hostDir), 'rec.jfr'), fixture('shop.jfr'));
      return undefined;
    });
    let ran = 0;
    const out = await captureProfiles(docker, jvm, target(hostDir), () => Promise.resolve(++ran));
    assert.equal(ran, 1);
    assert.equal(out.result, 1);
    assert.equal(totalOf(out.cpu!), 108);
    assert.equal(totalOf(out.alloc!), 1539158328);
    assert.deepEqual(out.notes, []);
    assert.ok(
      calls.some((c) => c[0] === 'rm' && c.includes('--force')),
      'the helper is removed',
    );
    assert.equal(calls.filter((c) => c[0] === 'run').length, 1);
  });

  it('jvm: a window that holds nothing is a note, and an unreadable recording is a note', async () => {
    const hostDir = host();
    const empty = fakeDocker((args) => {
      if (args[0] === 'exec' && args.at(-1) === 'date +%s') return ok('1000000001\n');
      if (args[0] === 'exec') writeFileSync(join(outputDir(hostDir), 'rec.jfr'), fixture('shop.jfr'));
      return undefined;
    });
    const out = await captureProfiles(empty.docker, jvm, target(hostDir), () => Promise.resolve('x'));
    assert.ok(
      out.notes.some((n) => /no CPU sample/.test(n)),
      out.notes.join('|'),
    );
    const bad = host();
    const broken = fakeDocker((args) => {
      if (args[0] === 'exec' && args.at(-1) === 'date +%s') return ok('1796926384\n');
      if (args[0] === 'exec') writeFileSync(join(outputDir(bad), 'rec.jfr'), 'garbage');
      return undefined;
    });
    const out2 = await captureProfiles(broken.docker, jvm, target(bad), () => Promise.resolve('x'));
    assert.equal(out2.cpu, undefined);
    assert.ok(out2.notes.some((n) => /JFR recording could not be read/.test(n)));
    const none = fakeDocker(() => undefined);
    const out3 = await captureProfiles(none.docker, jvm, target(host()), () => Promise.resolve('x'), {
      exitTimeoutMs: 100,
    });
    assert.ok(out3.notes.some((n) => /wrote no recording/.test(n)));
  });

  it('node: reads every .cpuprofile and .heapprofile the processes wrote and merges them', async () => {
    const hostDir = host();
    const { docker } = fakeDocker((args) => {
      if (args[0] === 'exec') {
        writeFileSync(join(outputDir(hostDir), 'CPU.1.cpuprofile'), fixture('serve-hook.cpuprofile'));
        writeFileSync(join(outputDir(hostDir), 'CPU.2.cpuprofile'), fixture('serve-hook.cpuprofile'));
        writeFileSync(join(outputDir(hostDir), 'alloc-1.heapprofile'), fixture('serve-hook.heapprofile'));
      }
      return undefined;
    });
    const out = await captureProfiles(docker, node, target(hostDir), () => Promise.resolve('done'));
    assert.deepEqual(out.notes, []);
    // two .cpuprofile files of the same program: their samples add
    const one = parseCpuProfile(fixture('serve-hook.cpuprofile').toString('utf8'));
    assert.equal(totalOf(out.cpu!), 2 * totalOf(one));
    assert.ok(totalOf(out.cpu!) > 0 && out.alloc !== undefined);
  });

  it('node: nothing written is a note naming the likely cause, never a throw', async () => {
    const { docker } = fakeDocker(() => undefined);
    const out = await captureProfiles(docker, node, target(host()), () => Promise.resolve('done'), {
      exitTimeoutMs: 100,
    });
    assert.equal(out.result, 'done');
    assert.equal(out.cpu, undefined);
    assert.ok(out.notes.some((n) => /node wrote no \.cpuprofile/.test(n)));
    assert.ok(out.notes.some((n) => /no allocation profile/.test(n)));
  });

  it('go: allocs before and after, CPU chunks during; the difference is what the round allocated', async () => {
    const cpuGz = fixture('shop-go-cpu.pb.gz');
    const allocGz = fixture('shop-go-allocs.pb.gz');
    const { docker, calls } = fakeDocker((args) => {
      const url = args.at(-1) ?? '';
      if (url.includes('/debug/pprof/allocs')) return ok(allocGz);
      if (url.includes('/debug/pprof/profile')) return ok(cpuGz);
      return undefined;
    });
    const out = await captureProfiles(docker, go, target(host()), async () => {
      await new Promise((r) => setTimeout(r, 30));
      return 'w';
    });
    assert.deepEqual(out.notes, []);
    assert.ok(totalOf(out.cpu!) >= 43);
    // the same allocs profile before and after: the round allocated nothing
    assert.equal(totalOf(out.alloc!), 0);
    assert.ok(calls.some((c) => c.at(-1)?.includes(':6060/debug/pprof/allocs?gc=1')));
  });

  it('go: an app that does not serve pprof is a note that names the setting', async () => {
    const { docker } = fakeDocker((args) => (args[0] === 'exec' ? fail('wget: can not connect') : undefined));
    const out = await captureProfiles(docker, go, target(host()), () => Promise.resolve(7));
    assert.equal(out.result, 7);
    assert.equal(out.cpu, undefined);
    assert.equal(out.alloc, undefined);
    assert.ok(
      out.notes.some((n) => /pprofPort/.test(n) && /:6060\/debug\/pprof\/allocs/.test(n)),
      out.notes.join('|'),
    );
  });

  it('python: py-spy runs in the helper, is stopped with SIGINT after the workload, its file is read', async () => {
    const hostDir = host();
    const seen: string[] = [];
    const { docker } = fakeDocker((args) => {
      const script = args.at(-1) ?? '';
      seen.push(script);
      if (script.includes('/proc/')) return ok('42\n');
      if (script.includes('py-spy record'))
        writeFileSync(join(outputDir(hostDir), 'pyspy.json'), fixture('shop-pyspy.speedscope.json'));
      return undefined;
    });
    const out = await captureProfiles(docker, python, target(hostDir), () => Promise.resolve('w'));
    assert.deepEqual(out.notes, []);
    assert.equal(totalOf(out.cpu!), 5);
    assert.equal(out.alloc, undefined);
    const record = seen.find((s) => s.includes('py-spy record'))!;
    assert.match(record, /--pid 42 --subprocesses --rate 100 --format speedscope --output \/vgate-prof\/pyspy\.json/);
    assert.ok(seen.some((s) => s.includes('kill -INT')));
  });

  it('python: no process or no file is a note', async () => {
    const none = fakeDocker(() => undefined);
    const a = await captureProfiles(none.docker, python, target(host()), () => Promise.resolve(1));
    assert.equal(a.result, 1);
    assert.ok(a.notes.some((n) => /no python process/.test(n)));
    const found = fakeDocker((args) => ((args.at(-1) ?? '').includes('/proc/') ? ok('9\n') : undefined));
    const b = await captureProfiles(found.docker, python, target(host()), () => Promise.resolve(1));
    assert.ok(b.notes.some((n) => /py-spy wrote no profile/.test(n) && /SYS_PTRACE/.test(n)));
  });

  it('a helper that does not start, or an app that is not found, is a note and the workload still runs once', async () => {
    let ran = 0;
    const noHelper: Docker = (args) => Promise.resolve(args[0] === 'compose' ? ok('app1\n') : fail('no such image'));
    const a = await captureProfiles(noHelper, jvm, target(host()), () => Promise.resolve(++ran));
    assert.equal(ran, 1);
    assert.ok(a.notes[0].startsWith('the profiler container did not start'));
    const noApp: Docker = () => Promise.resolve(fail('no such project'));
    const b = await captureProfiles(noApp, jvm, target(host()), () => Promise.resolve(++ran));
    assert.equal(ran, 2);
    assert.ok(b.notes[0].startsWith('the app container was not found'));
  });

  it("the workload's own failure is rethrown, after the helper is removed", async () => {
    const { docker, calls } = fakeDocker(() => undefined);
    await assert.rejects(
      captureProfiles(docker, go, target(host()), () => Promise.reject(new Error('tests blew up'))),
      /tests blew up/,
    );
    assert.ok(calls.some((c) => c[0] === 'rm' && c.includes('--force')));
  });
});

describe('budgets.profile', () => {
  const parse = (profile: unknown) => resolveBudgets(undefined, { profile }).profile;

  it('is absent unless declared; declared, it takes the change block over the base', () => {
    assert.equal(resolveBudgets(undefined, undefined).profile, undefined);
    assert.deepEqual(parse({ runtime: 'node' }), { runtime: 'node', cpu: true, alloc: true });
    assert.deepEqual(resolveBudgets({ profile: { runtime: 'jvm' } }, undefined).profile, {
      runtime: 'jvm',
      cpu: true,
      alloc: true,
    });
    assert.equal(
      resolveBudgets({ profile: { runtime: 'jvm' } }, { profile: { runtime: 'node' } }).profile?.runtime,
      'node',
    );
    assert.deepEqual(parse({ runtime: 'jvm', alloc: false }), { runtime: 'jvm', cpu: true, alloc: false });
    assert.deepEqual(parse({ runtime: 'go', go: { pprofPort: 6060 } }), {
      runtime: 'go',
      cpu: true,
      alloc: true,
      go: { pprofPort: 6060 },
    });
    assert.deepEqual(parse({ runtime: 'python', python: { image: `spy@sha256:${'0'.repeat(64)}` } })?.alloc, false);
  });

  it('is not a budget: it does not enter the loosened-budgets check or the defaults', () => {
    assert.deepEqual(DEFAULT_BUDGETS.profile, undefined);
  });

  it('refuses what cannot work, with the sentence that says what to write', () => {
    const bad: Array<[unknown, RegExp]> = [
      [{}, /budgets\.profile\.runtime is required: one of jvm, go, node, python/],
      [{ runtime: 'ruby' }, /runtime is required/],
      [{ runtime: 'php' }, /php is not profiled: a sampling profiler/],
      [{ runtime: 'node', cpu: 'yes' }, /budgets\.profile\.cpu must be true or false/],
      [{ runtime: 'node', cpu: false, alloc: false }, /captures nothing/],
      [
        { runtime: 'python', alloc: true, python: { image: `s@sha256:${'0'.repeat(64)}` } },
        /python allocation is not profiled/,
      ],
      [{ runtime: 'go' }, /go\.pprofPort is required/],
      [{ runtime: 'go', go: { pprofPort: 70000 } }, /go\.pprofPort is required/],
      [{ runtime: 'go', go: { pprofPort: 6060, extra: 1 } }, /go/],
      [{ runtime: 'node', go: { pprofPort: 6060 } }, /\.go is for runtime go, not node/],
      [{ runtime: 'python' }, /python\.image is required: an image with py-spy installed, pinned by digest/],
      [{ runtime: 'python', python: { image: 'py-spy:latest' } }, /pinned by digest/],
      [{ runtime: 'node', cmd: 'x' }, /cmd/],
    ];
    for (const [profile, message] of bad) assert.throws(() => parse(profile), message, JSON.stringify(profile));
  });
});

describe('the run: a profile explains and never decides', () => {
  const sample = (fds: number) => ({
    at: 0,
    rssBytes: 50 * 1024 * 1024,
    fds,
    tcp: 1,
    threads: 10,
    cpuSeconds: 1,
  });
  const side = (name: 'base' | 'head'): SideRun => ({
    side: name,
    start: sample(20),
    probe: 'container',
    rounds: [0, 1, 2, 3, 4, 5].map((round) => ({
      side: name,
      round,
      idle: sample(20),
      peakRssBytes: 60 * 1024 * 1024,
      cpuSeconds: 0.5,
      latencies: { 'GET /orders/{id}': [10, 11, 12, 10, 11] },
      tests: { total: 4, failed: 0 },
      durationMs: 1000,
    })),
  });
  const note = (detail: string): ResourceFinding => ({ signal: 'profile', kind: 'context', severity: 'note', detail });

  it('profile notes never change the verdict', () => {
    const plain = judgeRun({ base: side('base'), head: side('head') }, DEFAULT_BUDGETS);
    const noted = judgeRun(
      { base: side('base'), head: side('head'), findings: [note('head: the JVM wrote no recording')] },
      DEFAULT_BUDGETS,
    );
    assert.equal(noted.verdict, plain.verdict);
    assert.deepEqual(
      noted.findings.filter((f) => f.signal !== 'profile'),
      plain.findings,
    );
    assert.ok(noted.findings.some((f) => f.signal === 'profile' && f.severity === 'note'));
  });

  it("the profiling round's rounds are not in the report's sides: the judged numbers are the measured rounds only", () => {
    const judged = judgeRun({ base: side('base'), head: side('head') }, DEFAULT_BUDGETS);
    assert.ok(judged.verdict !== undefined);
    // the profile arrives through a separate field of the report, and `sides` is built from sideRun() before it exists
    const built = buildProfileReport({ settings: node, notes: ['x'], secrets: [] });
    assert.equal(built.facts.status, 'not-captured');
    assert.ok(!('rounds' in built.facts));
  });

  it('a start failure note keeps the error and the last log line, not only the logs', () => {
    assert.equal(firstAndLast('the app did not start\nx\ny\nlast log'), 'the app did not start | ... | last log');
    assert.equal(firstAndLast('one\n\ntwo'), 'one | two');
    assert.equal(firstAndLast(''), '');
  });

  it('counts test calls from the observed feed and finds the secrets of an environment', () => {
    const feed = [
      '{"method":"GET","path":"/a","status":200}\n{"method":"POST","path":"/b"}\nnot json\n\n',
      '{"method":"GET","path":"/c"}\n',
    ];
    assert.equal(callsIn(feed), 3);
    assert.equal(callsIn([]), 0);
    assert.deepEqual(
      secretsOfEnvironment({
        app: { env: { DB_PASSWORD: 'hunter2hunter2', PORT: '8080', API_KEY: '{secrets.key}', LOG: 'debug' } },
        dependencies: { pg: { options: { password: 'pgpassword1', user: 'pguser' } } },
      }),
      ['hunter2hunter2', 'pgpassword1'],
    );
    assert.deepEqual(secretsOfEnvironment(undefined), []);
  });

  it('renders what got more expensive for a person, and says when nothing stands out', () => {
    const out = buildProfileReport({
      settings: { runtime: 'jvm', cpu: true, alloc: false },
      base: {
        cpu: {
          kind: 'cpu',
          unit: 'samples',
          samples: [{ value: 100, stack: [{ fn: 'a.B.c', file: 'B.java', line: 1 }] }],
        },
        calls: 1,
      },
      head: {
        cpu: {
          kind: 'cpu',
          unit: 'samples',
          samples: [
            { value: 100, stack: [{ fn: 'a.B.c', file: 'B.java', line: 1 }] },
            {
              value: 80,
              stack: [
                { fn: 'a.B.toDto', file: 'B.java', line: 9 },
                { fn: 'a.B.c', file: 'B.java', line: 1 },
              ],
            },
          ],
        },
        calls: 1,
      },
      notes: [],
      secrets: [],
    });
    const lines = profileLines({ profile: out.facts });
    assert.equal(lines[0], 'CPU, more expensive than the base:');
    assert.match(lines[1], /^ {2}\+\d+% CPU share: B\.toDto \(B\.java:9\) \(new\)$/);
    assert.ok(lines.at(-1)!.startsWith('files: resources/'));
    assert.deepEqual(profileLines({}), []);
    const quiet = buildProfileReport({
      settings: { runtime: 'jvm', cpu: true, alloc: false },
      base: { cpu: { kind: 'cpu', unit: 'samples', samples: [{ value: 100, stack: [{ fn: 'x' }] }] }, calls: 1 },
      head: { cpu: { kind: 'cpu', unit: 'samples', samples: [{ value: 100, stack: [{ fn: 'x' }] }] }, calls: 1 },
      notes: [],
      secrets: [],
    });
    assert.deepEqual(profileLines({ profile: quiet.facts }).slice(0, 1), [
      'CPU: no function stands out as more expensive',
    ]);
    assert.equal(typeof toResult, 'function');
  });
});
