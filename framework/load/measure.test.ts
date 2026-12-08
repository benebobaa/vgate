import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GRACE_MS, PROXY_DIGEST, PROXY_IMAGE, proxyArgs, proxyFiles, type ProxyContainer } from './measure.ts';

const container = (patch: Partial<ProxyContainer> = {}): ProxyContainer => ({
  name: 'vgate-load-abc-checkout-proxy',
  sourceDir: '/reports/load/checkout/proxy-src',
  outDir: '/reports/load/checkout/proxy-out',
  upstream: 'http://vgate-upstream:8092',
  upstreamNetwork: 'vgate-loadup-abc',
  addHost: false,
  windowMs: 30_000,
  labels: { 'dev.vgate.load': 'k6' },
  user: '501:20',
  ...patch,
});

describe('the proxy image', () => {
  it('is the Node image the environment catalogue uses, pinned by digest (round 2 item 5)', () => {
    assert.match(PROXY_DIGEST, /^sha256:[0-9a-f]{64}$/);
    assert.equal(PROXY_IMAGE, `node:24.23.0-alpine3.24@${PROXY_DIGEST}`);
  });
});

describe('the proxy container', () => {
  const args = proxyArgs(container());
  const has = (...seq: string[]) => args.join(' ').includes(seq.join(' '));

  it('is unprivileged, read-only but for its result directory, bounded and publishes nothing', () => {
    assert.ok(args.includes('--read-only'));
    assert.ok(has('--cap-drop ALL'));
    assert.ok(has('--security-opt no-new-privileges'));
    assert.ok(has('--memory 512m'));
    assert.ok(has('--pids-limit 256'));
    assert.ok(has('--user 501:20'));
    assert.ok(!args.includes('--publish') && !args.includes('-p'));
    assert.ok(has('-v /reports/load/checkout/proxy-src:/opt/vgate-proxy:ro'));
    assert.ok(has('-v /reports/load/checkout/proxy-out:/out'));
  });
  it('starts on the app’s network, not the generator’s: k6 reaches it only after vgate adds that network', () => {
    assert.ok(has('--network vgate-loadup-abc'));
    assert.equal(args.filter((a) => a === '--network').length, 1);
  });
  it('knows the app, the window, the grace and where to write', () => {
    assert.ok(has('--upstream http://vgate-upstream:8092'));
    assert.ok(has('--window-ms 30000'));
    assert.ok(has(`--grace-ms ${GRACE_MS}`));
    assert.ok(has('--out /out/result.json'));
    assert.ok(!args.includes('--ok-status'));
  });
  it('takes the expected statuses of the scenario', () => {
    assert.ok(
      proxyArgs(container({ expectStatus: [200, 404] }))
        .join(' ')
        .includes('--ok-status 200,404'),
    );
  });
  it('reaches a host-run app through the host alias and the default bridge', () => {
    const host = proxyArgs(
      container({ upstreamNetwork: undefined, addHost: true, upstream: 'http://host.docker.internal:8080' }),
    );
    assert.ok(!host.includes('--network'));
    assert.ok(host.join(' ').includes('--add-host host.docker.internal:host-gateway'));
  });
});

describe('the files copied into the container', () => {
  it('are the proxy’s two sources and an ES-module package.json, nothing else of vgate', () => {
    const files = proxyFiles();
    assert.deepEqual(Object.keys(files).sort(), ['package.json', 'server.ts', 'stats.ts']);
    assert.equal(files['package.json'], '{"type":"module"}\n');
    assert.match(files['server.ts'], /import \{ Recorder \} from '\.\/stats\.ts'/);
  });
  it('import only Node’s own modules and each other: the image has nothing else', () => {
    for (const [file, text] of Object.entries(proxyFiles()).filter(([f]) => f.endsWith('.ts')))
      for (const m of text.matchAll(/^import .* from '([^']+)'/gm))
        assert.ok(m[1].startsWith('node:') || m[1] === './stats.ts', `${file} imports ${m[1]}`);
  });
});
