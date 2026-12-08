import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  authFile,
  HOOK_PY,
  ISOLATION,
  mountArg,
  parseStats,
  ZAP_IMAGE,
  ZAP_PATHS,
  zapDockerArgs,
  zapScriptArgs,
  type ZapScanPlan,
} from './zap.ts';

describe('the ZAP container', () => {
  const plan = (over: Partial<ZapScanPlan> = {}): ZapScanPlan => ({
    kind: 'api',
    name: 'vgate-dast-payments-api-anonymous-x1',
    network: 'vgate-payments-ab12cd_sealed',
    dns: '10.64.3.2',
    target: 'http://10.64.3.4:8092',
    host: { out: '/p/reports/dast/api-anonymous', hook: '/tmp/d/hook.py', spec: '/tmp/d/openapi.json' },
    labels: { 'dev.vgate.reports': '/p/reports', 'dev.vgate.service': 'payments', 'dev.vgate.dast': 'zap' },
    ...over,
  });

  const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('the image is the pinned official tag', () => {
    assert.match(ZAP_IMAGE, /^zaproxy\/zap-stable:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
    assert.ok(zapDockerArgs(plan()).includes(ZAP_IMAGE));
  });

  it('the container joins only the sealed network and uses the environment resolver', () => {
    const args = zapDockerArgs(plan());
    assert.equal(args.filter((a) => a === '--network').length, 1);
    assert.equal(valueOf(args, '--network'), 'vgate-payments-ab12cd_sealed');
    assert.equal(valueOf(args, '--dns'), '10.64.3.2');
    assert.equal(valueOf(args, '--dns-search'), '.');
    // Never the host network, never a published port, never a privileged container.
    assert.ok(
      !args.includes('host') && !args.includes('--publish') && !args.includes('-p') && !args.includes('--privileged'),
    );
    assert.equal(valueOf(args, '--cap-drop'), 'ALL');
    assert.equal(valueOf(args, '--security-opt'), 'no-new-privileges');
  });

  it('ZAP is told not to check for updates, fetch news, or install add-ons', () => {
    const scan = zapScriptArgs(plan());
    const options = valueOf(scan, '-z') ?? '';
    assert.equal(options, ISOLATION.join(' '));
    for (const needle of [
      '-silent',
      'start.checkForUpdates=false',
      'start.checkAddonUpdates=false',
      'start.installAddonUpdates=false',
      'start.installScannerRules=false',
      'start.downloadNewRelease=false',
    ])
      assert.ok(options.includes(needle), needle);
    for (const kind of ['api', 'baseline'] as const)
      assert.ok(zapScriptArgs(plan({ kind })).includes('-z'), `${kind} scan carries the options`);
  });

  it('memory is bounded for the container and the JVM', () => {
    const args = zapDockerArgs(plan());
    assert.equal(valueOf(args, '--memory'), '1536m');
    assert.equal(valueOf(args, '--memory-swap'), '1536m');
    assert.ok(!args.some((a) => a.startsWith('JAVA_TOOL_OPTIONS')));
    assert.ok((valueOf(zapScriptArgs(plan()), '-z') ?? '').split(' ').includes('-Xmx1g'));
  });

  it('the API scan reads the contract mounted read-only; the baseline scan spiders the app', () => {
    const api = zapDockerArgs(plan());
    assert.ok(api.includes('type=bind,source=/tmp/d/openapi.json,target=/zap/spec/openapi.json,readonly'));
    assert.ok(api.includes('type=bind,source=/tmp/d/hook.py,target=/zap/hook/hook.py,readonly'));
    assert.ok(api.includes('type=bind,source=/p/reports/dast/api-anonymous,target=/zap/wrk'));
    // `--mount`, never `-v host:container:mode`: a colon in a path cannot be taken for the separator.
    assert.ok(!api.includes('-v'));
    assert.equal(api.filter((a) => a === '--mount').length, 3);
    const script = zapScriptArgs(plan());
    assert.deepEqual(script.slice(0, 5), ['zap-api-scan.py', '-t', ZAP_PATHS.spec, '-f', 'openapi']);
    const baseline = zapScriptArgs(plan({ kind: 'baseline', spiderMinutes: 2 }));
    assert.deepEqual(baseline.slice(0, 4), ['zap-baseline.py', '-t', 'http://10.64.3.4:8092/', '-m']);
    assert.equal(valueOf(baseline, '-m'), '2');
    assert.equal(valueOf(script, '-J'), 'zap.json');
  });

  it('the credential is mounted from a file and never appears in the command line', () => {
    const secret = 'payments-key-9f8e7d6c';
    const args = zapDockerArgs(plan({ host: { ...plan().host, auth: '/tmp/d/auth-orders.json' } }));
    assert.ok(args.includes('type=bind,source=/tmp/d/auth-orders.json,target=/zap/auth/auth.json,readonly'));
    assert.ok(!args.join(' ').includes(secret));
    assert.ok(!zapDockerArgs(plan()).some((a) => a.includes('/zap/auth/')));
    assert.ok(!HOOK_PY.includes(secret));
  });

  it('every container carries the labels that let a later run find and remove it', () => {
    const args = zapDockerArgs(plan());
    const labels = args.flatMap((a, i) => (args[i - 1] === '--label' ? [a] : []));
    assert.deepEqual(labels.sort(), [
      'dev.vgate.dast=zap',
      'dev.vgate.reports=/p/reports',
      'dev.vgate.service=payments',
    ]);
    assert.equal(valueOf(args, '--name'), 'vgate-dast-payments-api-anonymous-x1');
  });

  it('the hook sets the headers through the replacer and records what ZAP did, and never writes the credential out', () => {
    assert.match(HOOK_PY, /zap\.replacer\.add_rule/);
    assert.match(HOOK_PY, /REQ_HEADER/);
    assert.match(HOOK_PY, /def zap_started\(zap, target\)/);
    assert.match(HOOK_PY, /def zap_pre_shutdown\(zap\)/);
    assert.match(HOOK_PY, /number_of_messages/);
    assert.match(HOOK_PY, /zap\.core\.messages/);
    assert.match(HOOK_PY, /'statuses'/);
    assert.doesNotMatch(HOOK_PY, /print\(/);
  });

  it('reads the hook stats; anything else is no proof the scan ran', () => {
    assert.deepEqual(parseStats('{"requests":240,"urls":12}'), { requests: 240, urls: 12, statuses: undefined });
    assert.deepEqual(parseStats('{"requests":0}'), { requests: 0, urls: 0, statuses: undefined });
    assert.deepEqual(parseStats('{"requests":3,"statuses":{"200":2,"401":1}}'), {
      requests: 3,
      urls: 0,
      statuses: { '200': 2, '401': 1 },
    });
    // Counts that are not counts are no counts at all (the judge then cannot tell whether the scan was let in).
    for (const bad of [
      '{"statuses":{"200":"2"}}',
      '{"statuses":{"abc":1}}',
      '{"statuses":[1]}',
      '{"statuses":{"200":-1}}',
    ])
      assert.equal(parseStats(`{"requests":3,${bad.slice(1)}`)?.statuses, undefined, bad);
    for (const bad of [undefined, '', '{', '{}', '{"requests":"12"}', '{"requests":-1}', '{"requestsError":"x"}', '[]'])
      assert.equal(parseStats(bad), undefined, String(bad));
  });

  it('mounts a path with a comma or a colon in it without confusing the separator; refuses a quote or a line break', () => {
    assert.equal(mountArg('/a:b/c', '/zap/x', true), 'type=bind,source=/a:b/c,target=/zap/x,readonly');
    assert.equal(mountArg('/a,b/c', '/zap/x', false), 'type=bind,"source=/a,b/c",target=/zap/x');
    assert.throws(() => mountArg('/a"b', '/zap/x', true), /cannot be mounted/);
    assert.throws(() => mountArg('/a\nb', '/zap/x', true), /cannot be mounted/);
  });

  it('refuses a header name that is not one and a value that holds a line break', () => {
    assert.deepEqual(JSON.parse(authFile({ 'X-Api-Key': 'k', Cookie: 'a=1; b=2' })), {
      headers: { 'X-Api-Key': 'k', Cookie: 'a=1; b=2' },
    });
    assert.throws(() => authFile({ 'X Api Key': 'k' }), /not a header name/);
    assert.throws(() => authFile({ 'X-Api-Key': 'k\r\nHost: evil' }), /line break/);
  });
});
