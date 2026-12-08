import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';

// The CI templates live in vgate's repository; a project's unpacked runtime does not carry them as files (the binary
// embeds them for `vgate init`), so there these tests have nothing to read and skip.
const ci = join(import.meta.dirname, '..', 'ci');
const templates = existsSync(join(ci, 'github', 'deploy-verify.yml'));
const skip = templates ? false : 'the CI templates are not part of a project runtime';
const read = (path: string) => (templates ? readFileSync(join(ci, path), 'utf8') : '');

// The after-deploy workflow's own logic (ci/github/deploy-verify.yml), run as GitHub runs it, with a stand-in vgate.
const workflow = (parse(read('github/deploy-verify.yml')) ?? { jobs: { verify: { if: '', steps: [] } } }) as {
  jobs: {
    verify: {
      if: string;
      steps: Array<{ name?: string; uses?: string; run?: string; with?: Record<string, unknown> }>;
    };
  };
};
const steps = workflow.jobs.verify.steps;
const script = steps.find((step) => step.name === 'Smoke, canary, rollback')?.run ?? '';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FAKE = `#!/usr/bin/env bash
case "$1" in
  services) [ -n "$FAKE_SERVICES" ] || exit 3; echo "{\\"data\\":{\\"services\\":$FAKE_SERVICES}}" ;;
  smoke) echo '{"summary":"smoke"}'; exit "\${FAKE_SMOKE:-0}" ;;
  canary) printf '{"summary":"%s"}\\n' "$FAKE_CANARY_SUMMARY"; exit "\${FAKE_CANARY:-0}" ;;
  *) exit 0 ;;
esac
`;

function verify(fake: Record<string, string>): { code: number | null; rolledBack: number } {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-after-deploy-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'vgate'), FAKE);
  chmodSync(join(dir, 'bin', 'vgate'), 0o755);
  const marker = join(dir, 'rolled-back');
  const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      VGATE_ENVIRONMENT: 'production',
      VGATE_EVENT: 'deployment_status',
      VGATE_CANARY_FOR: '10m',
      VGATE_CANARY_EVERY: '30s',
      VGATE_ROLLBACK_COMMAND: `echo once >> '${marker}'`,
      FAKE_SERVICES: '["api"]',
      ...fake,
    },
  });
  return { code: run.status, rolledBack: existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').length - 1 : 0 };
}

describe('after-deploy workflow', { skip }, () => {
  it('rolls back once on a failed smoke, never on metrics it could not read', () => {
    assert.deepEqual(verify({ FAKE_SMOKE: '1' }), { code: 1, rolledBack: 1 });
    assert.deepEqual(verify({ FAKE_CANARY: '3', FAKE_CANARY_SUMMARY: 'CANARY UNKNOWN' }), { code: 1, rolledBack: 0 });
    assert.deepEqual(verify({ FAKE_CANARY: '0', FAKE_CANARY_SUMMARY: 'CANARY HEALTHY' }), { code: 0, rolledBack: 0 });
  });

  it('skips only a service with no canary configured; any other wrong call fails the run', () => {
    const none = 'api service.yaml has no environments.production.canary: name a metrics source';
    assert.deepEqual(verify({ FAKE_CANARY: '2', FAKE_CANARY_SUMMARY: none }), { code: 0, rolledBack: 0 });
    const bad = '--for: a duration such as 30s, 10m or 1h (got \\"ten\\")';
    assert.equal(verify({ FAKE_CANARY: '2', FAKE_CANARY_SUMMARY: bad }).code, 1);
  });

  it('fails when no service could be listed: nothing verified is never a pass', () => {
    assert.equal(verify({ FAKE_SERVICES: '' }).code, 1);
    assert.equal(verify({ FAKE_SERVICES: '[]' }).code, 1);
  });

  it('verifies only the listed environments of a deployment, and keeps no repository token for the tests', () => {
    assert.match(workflow.jobs.verify.if, /vars\.VGATE_DEPLOY_ENVIRONMENTS/);
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout?.with?.['persist-credentials'], false);
  });
});

// The gate job's mutation step: it runs `vgate mutate` when vgate.yaml sets policy.mutationScore, in any YAML style.
const gate = (parse(read('github/vgate.yml')) ?? { jobs: { gate: { steps: [] } } }) as {
  jobs: { gate: { steps: Array<{ name?: string; run?: string }> } };
};
const mutationStep = gate.jobs.gate.steps.find((step) => step.name === 'Mutation score')?.run ?? '';
const gitlab = read('gitlab/regression-gate.yml');

function mutates(vgateYaml: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-mutation-step-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'vgate'), `#!/usr/bin/env bash\ntouch '${join(dir, 'ran')}'\n`);
  chmodSync(join(dir, 'bin', 'vgate'), 0o755);
  writeFileSync(join(dir, 'vgate.yaml'), vgateYaml);
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', mutationStep], {
    cwd: dir,
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, SERVICE: 'api', BASE: 'main' },
  });
  return existsSync(join(dir, 'ran'));
}

describe('gate workflows: the mutation step', { skip }, () => {
  it('runs whenever vgate.yaml sets policy.mutationScore, whatever the YAML style', () => {
    assert.ok(mutates('version: 0.3.0\npolicy:\n  mutationScore: 0.7\n'));
    assert.ok(mutates('version: 0.3.0\npolicy: { autoMerge: low, mutationScore: 0.7 }\n'));
    assert.ok(mutates('version: 0.3.0\npolicy:\n  "mutationScore": 0.7\n'));
    assert.ok(!mutates('version: 0.3.0\npolicy:\n  autoMerge: low\n  # mutationScore: 0.7\n'));
  });

  it('GitLab reads the policy the same way', () => {
    const pattern = /grep -Eq '[^\n]*mutationScore[^\n]*?' /.exec(mutationStep)?.[0] ?? 'none';
    assert.ok(gitlab.includes(pattern), pattern);
  });
});

// The gate job's resource step: it runs `vgate resources` only when vgate.yaml sets `policy.resources: required`.
const resourcesStep = gate.jobs.gate.steps.find((step) => step.name === 'Resource budgets')?.run ?? '';

function measures(vgateYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-resources-step-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'vgate'), `#!/usr/bin/env bash\necho "$*" > '${join(dir, 'ran')}'\nexit 1\n`);
  chmodSync(join(dir, 'bin', 'vgate'), 0o755);
  writeFileSync(join(dir, 'vgate.yaml'), vgateYaml);
  const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', resourcesStep], {
    cwd: dir,
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, SERVICE: 'api', BASE: 'main' },
  });
  // A regressed or breached run exits 1: the step still succeeds, decide weighs the evidence.
  assert.equal(run.status, 0);
  return existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8').trim() : '';
}

describe('gate workflows: the resource step', { skip }, () => {
  it('runs whenever vgate.yaml sets policy.resources: required, whatever the YAML style', () => {
    assert.equal(measures('version: 0.3.0\npolicy:\n  resources: required\n'), 'resources --service api --base main');
    assert.ok(measures('version: 0.3.0\npolicy: { autoMerge: low, resources: required }\n'));
    assert.ok(measures("version: 0.3.0\npolicy:\n  'resources': 'required'\n"));
    assert.ok(measures('version: 0.3.0\npolicy:\n  "resources" :  "required" # measured\n'));
  });

  it('does not run without the policy, or with it commented out', () => {
    assert.equal(measures('version: 0.3.0\npolicy:\n  autoMerge: low\n'), '');
    assert.equal(measures('version: 0.3.0\npolicy:\n  resources: off\n'), '');
    assert.equal(measures('version: 0.3.0\npolicy:\n  autoMerge: low\n  # resources: required\n'), '');
  });

  it('collects resources.json as evidence and runs only on changes, which have a merge base', () => {
    const step = gate.jobs.gate.steps.find((s) => s.name === 'Resource budgets') as { if?: string } | undefined;
    assert.match(step?.if ?? '', /needs\.plan\.outputs\.base != ''/);
    const collect = gate.jobs.gate.steps.find((s) => s.name === 'Collect the evidence')?.run ?? '';
    assert.match(collect, /cp "\$VGATE_REPORTS_DIR\/resources\.json" "\$stage\/\$SERVICE\/resources\.json"/);
  });

  it('GitLab reads the policy the same way and keeps only a resources report for its own service', () => {
    const pattern = /grep -Eq '[^\n]*resources[^\n]*?' /.exec(resourcesStep)?.[0] ?? 'none';
    assert.ok(gitlab.includes(pattern), pattern);
    assert.ok(gitlab.includes('vgate resources --root "$CI_PROJECT_DIR" --service "$SERVICE" --base'));
    assert.ok(gitlab.includes('select(.schema == "vgate.resources/1" and .service == $s)'));
    assert.ok(gitlab.includes('> "vgate-evidence/$SERVICE/resources.json"'));
  });
});

// The gate job's own result: decide and automerge must not trust a passing verdict.json from a gate job that failed
// after writing it (a migrations or mutation step, a shallow checkout), and approval must run whatever the gate did.
type Step = {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = { needs?: string | string[]; if?: string; steps: Step[] };
const pr = (parse(read('github/vgate.yml')) ?? { jobs: {} }) as { jobs: Record<string, Job | undefined> };
const job = (name: string): Job => pr.jobs[name] ?? { steps: [] };
const needs = (name: string) => [job(name).needs ?? []].flat();
const decideStep = job('decide').steps.find((step) => step.name === 'Decide') ?? {};
const automergeStep = job('automerge').steps.find((step) => step.name === 'Auto-merge') ?? {};

function sandbox(prefix: string, tools: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(dir, 'bin', name), body);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  return dir;
}

function decides(gateResult: string, decision = 'merge'): string {
  const exit = decision === 'merge' ? 0 : 1;
  const dir = sandbox('vgate-decide-step-', {
    vgate: `#!/usr/bin/env bash\necho '{"data":{"decision":"${decision}"}}'\nexit ${exit}\n`,
  });
  const output = join(dir, 'output');
  writeFileSync(output, '');
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', decideStep.run ?? 'exit 1'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      VGATE_REPORTS_DIR: 'reports',
      BASE: 'main',
      DETAILS_URL: 'https://example.invalid/run',
      GATE_RESULT: gateResult,
    },
  });
  return /^decision=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1] ?? 'none';
}

function automerges(gate: string, decision = 'merge'): string {
  const dir = sandbox('vgate-automerge-step-', { gh: `#!/usr/bin/env bash\necho "$*" >> "$GH_LOG"\n` });
  const log = join(dir, 'gh.log');
  writeFileSync(log, '');
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', automergeStep.run ?? 'exit 1'], {
    cwd: dir,
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      GH_LOG: log,
      REPO: 'o/r',
      PR: '1',
      DECISION: decision,
      GATE: gate,
      VGATE_AUTOMERGE: 'true',
      VGATE_MERGE_METHOD: 'squash',
    },
  });
  return readFileSync(log, 'utf8').trim();
}

describe('gate workflow: the gate job result', { skip }, () => {
  it('checks out the full history in the gate job: migrations, mutation and resources read the merge base from git', () => {
    const checkout = job('gate').steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout?.with?.['fetch-depth'], 0);
  });

  it('decide blocks when the gate job failed or was cancelled, whatever its evidence says', () => {
    assert.equal(decideStep.env?.GATE_RESULT, '${{ needs.gate.result }}');
    assert.equal(decides('failure'), 'blocked');
    assert.equal(decides('cancelled'), 'blocked');
    // success, or skipped because no service was affected: the evidence decides.
    assert.equal(decides('success'), 'merge');
    assert.equal(decides('skipped'), 'merge');
    assert.equal(decides('skipped', 'needs-approval'), 'needs-approval');
  });

  it('automerge needs the gate job and turns auto-merge on only after a passed or skipped gate', () => {
    assert.ok(needs('automerge').includes('gate'));
    assert.equal(automergeStep.env?.GATE, '${{ needs.gate.result }}');
    assert.match(automerges('success'), /pr merge 1 --repo o\/r --auto --squash/);
    assert.match(automerges('skipped'), /--auto --squash/);
    for (const gate of ['failure', 'cancelled', '']) {
      assert.match(automerges(gate), /--disable-auto/);
      assert.doesNotMatch(automerges(gate), /--auto /);
    }
    assert.match(automerges('success', 'blocked'), /--disable-auto/);
  });

  it('approval runs on needs-approval even when the gate job was skipped', () => {
    const condition = job('approval').if ?? '';
    assert.match(condition, /^always\(\) && /);
    assert.match(condition, /needs\.decide\.result == 'success'/);
    assert.match(condition, /needs\.decide\.outputs\.decision == 'needs-approval'/);
  });
});

describe('gate workflows: the browsers of a UI service', { skip }, () => {
  // The step that lists the browsers to install, run as the workflows run it, against a service.yaml.
  const github = templates ? read('github/vgate.yml') : '';
  const gitlab = templates ? read('gitlab/regression-gate.yml') : '';
  const lister = (text: string) => /node -e '([\s\S]*?)' "\$runtime"/.exec(text)?.[1] ?? '';
  const runtimeRoot = join(import.meta.dirname, '..');

  function browsersOf(text: string, ui: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-browsers-yaml-'));
    dirs.push(dir);
    const file = join(dir, 'service.yaml');
    writeFileSync(file, `name: web\n${ui}`);
    const run = spawnSync('node', ['-e', lister(text), runtimeRoot, file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  }

  it('installs the system libraries of the browsers service.yaml declares, Chromium when it declares none', () => {
    for (const text of [github, gitlab]) {
      assert.ok(lister(text), 'both templates list the declared browsers');
      assert.equal(browsersOf(text, 'ui: {}\n'), 'chromium');
      assert.equal(browsersOf(text, 'ui:\n  browsers: [chromium, firefox, webkit]\n'), 'chromium firefox webkit');
      assert.equal(browsersOf(text, 'ui:\n  browsers:\n    - webkit\n'), 'webkit');
    }
    assert.match(github, /install-deps \$\{browsers:-chromium\}/);
    assert.match(gitlab, /install-deps \$\{browsers:-chromium\}/);
  });

  it('lets nothing but the three known names reach the command: service.yaml comes from the pull request', () => {
    for (const text of [github, gitlab]) {
      assert.equal(browsersOf(text, 'ui:\n  browsers: ["webkit; touch /tmp/pwned", firefox, "$(id)"]\n'), 'firefox');
      assert.equal(browsersOf(text, 'ui:\n  browsers: "webkit"\n'), 'chromium');
    }
  });

  // The GitLab block that installs the libraries and checks again, run as the job runs it, with stand-ins.
  function gitlabStatus(first: number, secondDoctor: number): { status: number; installed: string } {
    const block = /(\n\s+if grep -qE '\^ui:'[\s\S]*?)\n\s+started=false/.exec(gitlab)?.[1] ?? '';
    assert.ok(block, 'the template has the UI block');
    const dir = mkdtempSync(join(tmpdir(), 'vgate-gitlab-ui-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'home', 'x', 'runtime', 'node_modules', '.bin'), { recursive: true });
    symlinkSync(join(runtimeRoot, 'node_modules', 'yaml'), join(dir, 'home', 'x', 'runtime', 'node_modules', 'yaml'));
    writeFileSync(
      join(dir, 'home', 'x', 'runtime', 'node_modules', '.bin', 'playwright'),
      `#!/usr/bin/env bash\necho "$@" >>"${dir}/installed"\n`,
    );
    chmodSync(join(dir, 'home', 'x', 'runtime', 'node_modules', '.bin', 'playwright'), 0o755);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'vgate'), `#!/usr/bin/env bash\nexit ${secondDoctor}\n`);
    chmodSync(join(dir, 'bin', 'vgate'), 0o755);
    mkdirSync(join(dir, 'proj', 'services', 'web'), { recursive: true });
    writeFileSync(join(dir, 'proj', 'services', 'web', 'service.yaml'), 'name: web\nui:\n  browsers: [webkit]\n');
    const run = spawnSync('bash', ['--noprofile', '--norc', '-c', `status=${first}\n${block}\necho "status=$status"`], {
      encoding: 'utf8',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        VGATE_HOME: join(dir, 'home'),
        CI_PROJECT_DIR: join(dir, 'proj'),
        services_dir: 'services',
        SERVICE: 'web',
        TEST_ENV: 'local',
      },
    });
    const installed = existsSync(join(dir, 'installed')) ? readFileSync(join(dir, 'installed'), 'utf8').trim() : '';
    return { status: Number(/status=(\d+)/.exec(run.stdout)?.[1] ?? NaN), installed };
  }

  it('GitLab: installs the declared browsers and lets the second doctor decide only after "not ready"', () => {
    assert.deepEqual(gitlabStatus(0, 0), { status: 0, installed: 'install-deps webkit' });
    assert.deepEqual(
      gitlabStatus(3, 0),
      { status: 0, installed: 'install-deps webkit' },
      'libraries were what was missing',
    );
    assert.deepEqual(gitlabStatus(3, 3), { status: 3, installed: 'install-deps webkit' }, 'still does not start');
    assert.deepEqual(gitlabStatus(0, 3), { status: 3, installed: 'install-deps webkit' });
  });

  it('GitLab: an earlier failed verification or wrong call is never overwritten by the second doctor', () => {
    assert.deepEqual(gitlabStatus(1, 0), { status: 1, installed: '' });
    assert.deepEqual(gitlabStatus(2, 0), { status: 2, installed: '' });
  });

  it('the repository CI writes the Linux baselines after a failed gate, keeps the gate reports, and uploads them', () => {
    const ci = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
    const steps = (
      parse(ci) as {
        jobs: {
          gate: {
            steps: Array<{
              name?: string;
              if?: string;
              run?: string;
              uses?: string;
              with?: { name?: string; path?: string };
            }>;
          };
        };
      }
    ).jobs.gate.steps;
    const write = steps.find((step) => step.name?.startsWith('Write the Linux baselines'));
    assert.ok(write, 'the step exists');
    assert.match(write.if ?? '', /failure\(\)/);
    assert.match(write.if ?? '', /example-web/);
    const run = write.run ?? '';
    assert.match(run, /VGATE_UPDATE_SNAPSHOTS=1/);
    // Playwright takes its output directory from the project, not from VGATE_REPORTS: the gate's evidence is copied
    // away before the run and moved back after it.
    assert.ok(run.indexOf('cp -R reports') < run.indexOf('VGATE_UPDATE_SNAPSHOTS=1'));
    assert.ok(run.indexOf('VGATE_UPDATE_SNAPSHOTS=1') < run.indexOf('mv "$RUNNER_TEMP/gate-reports" reports'));
    const upload = steps.find((step) => step.with?.name === 'example-web-linux-baselines');
    assert.ok(upload, 'the baselines are uploaded');
    assert.match(upload.if ?? '', /failure\(\)/);
    assert.match(upload.with?.path ?? '', /services\/example-web\/tests\/__screenshots__\/linux\//);
    assert.ok(steps.indexOf(upload) > steps.indexOf(write));
    const reports = steps.find((step) => step.with?.name === 'reports-${{ matrix.service }}');
    assert.ok(
      reports && steps.indexOf(reports) > steps.indexOf(upload),
      'the gate reports are uploaded after the move back',
    );
  });

  it('checks again that the browsers start, after the libraries: a fresh runner cannot start them before', () => {
    const names = (
      parse(github) as { jobs: { gate: { steps: Array<{ name?: string; run?: string }> } } }
    ).jobs.gate.steps.map((step) => step.name ?? '');
    const at = (name: string) => names.findIndex((n) => n.startsWith(name));
    assert.ok(at('Doctor') >= 0 && at('Browser system libraries') > at('Doctor'));
    assert.ok(at('Doctor (the browsers start)') > at('Browser system libraries'), 'the last word is a doctor run');
    // The first doctor may fail on a UI service only (the libraries are still missing); never on any other.
    assert.match(github, /--fix \|\| \[ "\$\{\{ steps\.kind\.outputs\.ui \}\}" = true \]/);
    // GitLab: the doctor after install-deps decides the job's status.
    assert.match(
      gitlab,
      /install-deps \$\{browsers:-chromium\} \|\| echo[^\n]*\n\s+vgate doctor [^\n]*\n\s+status=\$\?/,
    );
  });
});
