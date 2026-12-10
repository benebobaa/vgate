import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { analyze } from './analyze.ts';
import {
  bytesWords,
  cpuWords,
  readSizing,
  sizingFindings,
  sizingFromManifests,
  sizingFromValues,
  workloadUse,
} from './sizing.ts';
import { DEFAULT_BUDGETS, type RoundResult, type SideRun } from './types.ts';

const MIB = 1024 * 1024;
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const DEPLOYMENT = `
apiVersion: v1
kind: Service
metadata: { name: orders }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: orders }
spec:
  template:
    spec:
      containers:
        - name: orders
          image: registry.example/orders:1
          resources:
            requests: { cpu: '1', memory: 2Gi }
            limits: { cpu: 2, memory: 512Mi }
        - name: sidecar
          resources:
            requests: { cpu: 50m, memory: 64Mi }
`;

describe('sizing from manifests', () => {
  it('reads the named container of a Deployment among other documents, exactly', () => {
    const read = sizingFromManifests([{ file: 'deploy/k8s/orders.yaml', text: DEPLOYMENT }], 'orders');
    assert.deepEqual(read.sizing, {
      source: 'deploy/k8s/orders.yaml',
      cpuRequestMilli: 1000,
      cpuLimitMilli: 2000,
      memoryRequestBytes: 2 * 1024 * MIB,
      memoryLimitBytes: 512 * MIB,
    });
  });

  it('reads a StatefulSet and a DaemonSet too, and a container with no resources at all', () => {
    const text = `kind: StatefulSet\nspec:\n  template:\n    spec:\n      containers:\n        - name: db\n`;
    assert.deepEqual(sizingFromManifests([{ file: 'db.yaml', text }], 'db').sizing, { source: 'db.yaml' });
    assert.ok(sizingFromManifests([{ file: 'd.yaml', text: text.replace('StatefulSet', 'DaemonSet') }]).sizing);
  });

  it('needs a name when the pods hold more than one container, and says which', () => {
    const read = sizingFromManifests([{ file: 'o.yaml', text: DEPLOYMENT }]);
    assert.equal(read.sizing, undefined);
    assert.match(
      read.problem ?? '',
      /2 containers match \(name one with budgets\.sizing\.container\): orders in o\.yaml, sidecar/,
    );
  });

  it('says so when no container matches or nothing is a workload, never throws', () => {
    assert.match(sizingFromManifests([{ file: 'o.yaml', text: DEPLOYMENT }], 'nope').problem ?? '', /named nope/);
    assert.match(sizingFromManifests([{ file: 'o.yaml', text: 'kind: ConfigMap\n' }]).problem ?? '', /no Deployment/);
    assert.match(
      sizingFromManifests([{ file: 'o.yaml', text: 'a: [1, 2' }]).problem ?? '',
      /o\.yaml is not valid YAML/,
    );
  });

  it('names a quantity that does not parse', () => {
    const text = DEPLOYMENT.replace('memory: 2Gi', 'memory: 2GB');
    const read = sizingFromManifests([{ file: 'o.yaml', text }], 'orders');
    assert.match(
      read.problem ?? '',
      /o\.yaml: container orders resources\.requests\.memory: "2GB" is not a Kubernetes quantity/,
    );
  });
});

describe('sizing from a Helm values file', () => {
  const values = {
    file: 'deploy/helm/values.yaml',
    cpuRequest: 'resources.requests.cpu',
    memoryLimit: 'resources.limits.memory',
  };
  it('reads the dotted paths it is given, and only those', () => {
    const text = 'resources:\n  requests: { cpu: 250m, memory: 1Gi }\n  limits: { memory: 1536Mi }\n';
    assert.deepEqual(sizingFromValues(text, values).sizing, {
      source: 'deploy/helm/values.yaml',
      cpuRequestMilli: 250,
      memoryLimitBytes: 1536 * MIB,
    });
  });
  it('says so when a path holds nothing, an invalid value or a file that is not YAML', () => {
    assert.match(sizingFromValues('other: 1\n', values).problem ?? '', /holds none of the quantities/);
    assert.match(
      sizingFromValues('resources: { requests: { cpu: lots } }\n', values).problem ?? '',
      /resources\.requests\.cpu: "lots" is not a Kubernetes quantity/,
    );
    assert.match(sizingFromValues('a: [1, 2', values).problem ?? '', /not valid YAML/);
  });
});

describe('reading the files', () => {
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-sizing-'));
    dirs.push(root);
    mkdirSync(join(root, 'deploy', 'k8s'), { recursive: true });
    writeFileSync(join(root, 'deploy', 'k8s', 'orders.yaml'), DEPLOYMENT);
    return root;
  };

  it('reads the manifests below the project root', () => {
    const read = readSizing({ manifests: ['deploy/k8s/orders.yaml'], container: 'orders' }, project());
    assert.equal(read.sizing?.memoryRequestBytes, 2 * 1024 * MIB);
  });

  it('a missing file, or one that resolves outside the repository, is a problem and never an exception', () => {
    const root = project();
    assert.match(readSizing({ manifests: ['deploy/k8s/none.yaml'] }, root).problem ?? '', /none\.yaml does not exist/);
    const outside = mkdtempSync(join(tmpdir(), 'vgate-sizing-out-'));
    dirs.push(outside);
    writeFileSync(join(outside, 'x.yaml'), DEPLOYMENT);
    symlinkSync(join(outside, 'x.yaml'), join(root, 'deploy', 'k8s', 'link.yaml'));
    assert.match(
      readSizing({ manifests: ['deploy/k8s/link.yaml'], container: 'orders' }, root).problem ?? '',
      /resolves outside the repository/,
    );
    assert.match(
      readSizing({ manifests: ['deploy/k8s/orders.yaml'] }, join(root, 'nowhere')).problem ?? '',
      /cannot be read/,
    );
  });
});

describe('the notes', () => {
  const sizing = {
    source: 'deploy/k8s/orders.yaml',
    memoryRequestBytes: 2048 * MIB,
    memoryLimitBytes: 512 * MIB,
    cpuRequestMilli: 1000,
  };

  it('says what share of the memory request the test workload used', () => {
    const found = sizingFindings({ sizing }, { peakBytes: 210 * MIB, cpuCores: 0.03 });
    assert.ok(found.every((f) => f.signal === 'sizing' && f.kind === 'context' && f.severity === 'note'));
    assert.ok(
      found.some((f) => f.detail.startsWith('memory: requests 2 GiB, peak 210 MiB in the test workload: 10 % used')),
    );
    assert.ok(
      found.some((f) =>
        /cpu: requests 1 CPU, the app used 0\.03 CPU on average over a round of the test workload: 3 % used/.test(
          f.detail,
        ),
      ),
    );
  });

  it('says plainly that the test workload is not production traffic', () => {
    const found = sizingFindings({ sizing }, { peakBytes: 210 * MIB, cpuCores: 0.03 });
    assert.match(
      found.at(-1)?.detail ?? '',
      /the test workload is not production traffic: these figures are a lead for a person, not a sizing decision/,
    );
  });

  it('says how close the peak is to the limit, and when it is above it', () => {
    const near = sizingFindings(
      { sizing: { ...sizing, memoryRequestBytes: undefined } },
      { peakBytes: 480 * MIB, cpuCores: null },
    );
    assert.ok(
      near.some((f) => f.detail === 'memory: peak RSS 480 MiB is within 6 % of the 512 MiB limit'),
      JSON.stringify(near),
    );
    const over = sizingFindings({ sizing }, { peakBytes: 600 * MIB, cpuCores: null });
    assert.ok(over.some((f) => f.detail === 'memory: peak RSS 600 MiB is above the 512 MiB limit'));
    const far = sizingFindings(
      { sizing: { ...sizing, memoryRequestBytes: undefined } },
      { peakBytes: 100 * MIB, cpuCores: null },
    );
    assert.ok(!far.some((f) => /limit/.test(f.detail) && f.detail.startsWith('memory')));
  });

  it('says what it could not compare, never inventing a figure', () => {
    const none = sizingFindings({ sizing }, { peakBytes: null, cpuCores: null });
    assert.ok(none.some((f) => /peak memory was not measured/.test(f.detail)));
    assert.ok(none.some((f) => /CPU was not measured/.test(f.detail)));
    assert.ok(!none.some((f) => /% used/.test(f.detail)));
    const unset = sizingFindings({ sizing: { source: 'x.yaml' } }, { peakBytes: 1, cpuCores: 1 });
    assert.ok(unset.some((f) => /sets no memory request or limit/.test(f.detail)));
    assert.ok(unset.some((f) => /sets no CPU request or limit/.test(f.detail)));
  });

  it('a manifest that cannot be read is one note, not an error', () => {
    const found = sizingFindings({ problem: 'deploy/k8s/orders.yaml does not exist' }, { peakBytes: 1, cpuCores: 1 });
    assert.deepEqual(found, [
      {
        signal: 'sizing',
        kind: 'context',
        severity: 'note',
        detail: 'right-sizing was not compared: deploy/k8s/orders.yaml does not exist',
      },
    ]);
  });

  it('words bytes and CPU', () => {
    assert.equal(bytesWords(2 * 1024 * MIB), '2 GiB');
    assert.equal(bytesWords(1536 * MIB), '1.5 GiB');
    assert.equal(bytesWords(210 * MIB), '210 MiB');
    assert.equal(bytesWords(64 * 1024), '64 KiB');
    assert.equal(bytesWords(12), '12 B');
    assert.equal(cpuWords(500), '500m CPU');
    assert.equal(cpuWords(1500), '1.5 CPU');
  });
});

describe('what the workload used', () => {
  const round = (r: number, peak: number | null, cpu: number | null, durationMs = 2000): RoundResult => ({
    side: 'head',
    round: r,
    idle: { at: 0, rssBytes: 1, fds: 1, tcp: 1, threads: 1, cpuSeconds: null },
    peakRssBytes: peak,
    cpuSeconds: cpu,
    latencies: {},
    tests: { total: 1, failed: 0 },
    durationMs,
  });
  it('takes the median peak and CPU cores over the measured rounds, never the warm-up, never an unmeasured one as zero', () => {
    const side: SideRun = {
      side: 'head',
      start: round(0, 0, 0).idle,
      probe: 'container',
      rounds: [
        round(0, 999 * MIB, 99),
        round(1, 100 * MIB, 1),
        round(2, 120 * MIB, 3),
        round(3, null, null),
        round(4, 110 * MIB, 2),
      ],
    };
    const use = workloadUse(side);
    assert.equal(use.peakBytes, 110 * MIB);
    assert.equal(use.cpuCores, 1); // 0.5, 1.5, 1 cores -> median 1
    assert.deepEqual(workloadUse(null), { peakBytes: null, cpuCores: null });
  });
});

describe('right-sizing never decides', () => {
  it('a wildly oversized request, a peak above the limit and an unreadable manifest all leave the verdict a pass', () => {
    const rounds = (side: 'base' | 'head'): SideRun => ({
      side,
      start: { at: 0, rssBytes: 100 * MIB, fds: 10, tcp: 1, threads: 5, cpuSeconds: null },
      probe: 'container',
      rounds: Array.from({ length: 6 }, (_, r) => ({
        side,
        round: r,
        idle: { at: 0, rssBytes: 100 * MIB, fds: 10, tcp: 1, threads: 5, cpuSeconds: null },
        peakRssBytes: 150 * MIB,
        cpuSeconds: 1,
        latencies: { 'GET /a': [10, 11, 12] },
        tests: { total: 3, failed: 0 },
        durationMs: 1000,
      })),
    });
    const base = rounds('base');
    const head = rounds('head');
    const verdict = analyze(base, head, DEFAULT_BUDGETS).verdict;
    const notes = [
      ...sizingFindings(
        { sizing: { source: 'x', memoryRequestBytes: 64 * 1024 * MIB, memoryLimitBytes: 100 * MIB } },
        workloadUse(head),
      ),
      ...sizingFindings({ problem: 'nope' }, workloadUse(head)),
    ];
    assert.equal(verdict, 'pass');
    assert.ok(notes.length > 0 && notes.every((f) => f.severity === 'note'));
  });
});
