/**
 * Docker smoke test, as CI runs it: builds the image and starts it with Postgres through deploy/docker-compose.yml
 * (read-only root filesystem, tmpfs /tmp, every capability dropped), then checks readiness, setup, sign-in, the
 * dashboard, and a signed runner push that writes a blob to the data volume. Always tears the stack down.
 *
 *   pnpm test:docker-smoke            (from apps/server; needs Docker with Compose v2.24+)
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { artifact, Client, doc, keyPair, manifest, sha256, signManifest, PNG } from '../test/helpers.ts';

const compose = fileURLToPath(new URL('../../../deploy/docker-compose.yml', import.meta.url));
const project = `vgate-smoke-${randomBytes(4).toString('hex')}`;
const port = await new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => resolve(p));
  });
});
const base = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  POSTGRES_PASSWORD: randomBytes(18).toString('hex'),
  VGATE_BIND: '127.0.0.1',
  VGATE_PORT: String(port),
  VGATE_PUBLIC_URL: base,
};

const dc = (...args: string[]) =>
  execFileSync('docker', ['compose', '-p', project, '-f', compose, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();

let failed = false;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed = true;
};

try {
  console.log(`building and starting ${project} on ${base} ...`);
  execFileSync('docker', ['compose', '-p', project, '-f', compose, 'up', '-d', '--build'], { env, stdio: 'inherit' });

  let ready: Response | null = null;
  for (let i = 0; i < 120; i++) {
    ready = await fetch(`${base}/readyz`).catch(() => null);
    if (ready?.ok) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const readiness = ready?.ok ? await ready.json() : null;
  check(readiness?.status === 'ok', `/readyz ${JSON.stringify(readiness?.checks ?? null)}`);
  if (!readiness) throw new Error('the server never became ready');

  const inspect = JSON.parse(execFileSync('docker', ['inspect', dc('ps', '-q', 'server').trim()]).toString())[0];
  check(inspect.HostConfig.ReadonlyRootfs === true, 'root filesystem is read-only');
  check(JSON.stringify(inspect.HostConfig.CapDrop) === '["ALL"]', 'every capability dropped');
  check(dc('exec', '-T', 'server', 'id', '-u').trim() !== '0', 'runs as a non-root user');
  let writable = true;
  try {
    dc('exec', '-T', 'server', 'touch', '/app/x');
  } catch {
    writable = false;
  }
  check(!writable, 'cannot write outside /data and /tmp');

  const anon = new Client(base);
  check((await anon.get('/auth/setup')).body.needed === true, 'setup needed on a fresh instance');
  const admin = new Client(base);
  const setup = await admin.post('/auth/setup', {
    email: 'admin@example.test',
    name: 'Smoke Admin',
    password: 'smoke-password-123',
  });
  check(setup.status === 201, `setup -> ${setup.status}`);
  check(
    (await anon.post('/auth/setup', { email: 'x@example.test', name: 'X', password: 'x'.repeat(12) })).status === 409,
    'setup only once',
  );
  const login = new Client(base);
  const signedIn = await login.login('admin@example.test', 'smoke-password-123');
  check(signedIn.status === 200, `login -> ${signedIn.status}`);
  check((await login.get('/auth/me')).status === 200, 'session works');
  check((await anon.login('admin@example.test', 'wrong-password-123')).status === 401, 'wrong password refused');

  const dashboard = await fetch(`${base}/projects/shop`);
  check(
    dashboard.status === 200 && (dashboard.headers.get('content-security-policy') ?? '').includes("script-src 'self'"),
    `dashboard served with its CSP (${dashboard.status})`,
  );

  // A signed push writes a blob to the data volume under the read-only root filesystem.
  check((await login.post('/projects', { slug: 'shop', name: 'Example Shop' })).status === 201, 'project created');
  const token = await login.post('/projects/shop/enrollment-tokens', {});
  const keys = keyPair();
  const enrolled = await anon.post('/runners/enroll', {
    token: token.body.token,
    name: 'smoke',
    publicKey: keys.publicKey,
  });
  check(enrolled.status === 201, `runner enrolled (${enrolled.status})`);
  const files = [
    doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }),
    artifact('ui/home.png', PNG, 'image/png'),
  ];
  const m = manifest('shop', files);
  const signer = { privateKey: keys.privateKey, keyId: enrolled.body.keyId as string };
  const created = await anon.pushBundle(signManifest(m, signer), signer);
  check(created.status === 201, `bundle accepted (${created.status})`);
  for (const f of files) {
    const put = await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(f.bytes)}`, { body: f.bytes });
    check(put.status === 204, `blob stored (${put.status})`);
  }
  const done = await anon.post(`/bundles/${m.id}/complete`);
  check(done.status === 200 && done.body.state === 'complete', `run created (${done.status})`);
  const file = await login.get(`/runs/${done.body.runId}/files/${sha256(PNG)}`);
  check(file.status === 200 && file.headers.get('content-type') === 'image/png', 'evidence file served');
  check((await login.get('/audit/verify')).body.ok === true, 'audit chain verifies');
} catch (error) {
  failed = true;
  console.error(error);
  try {
    console.error(dc('logs', '--tail', '50', 'server'));
  } catch {
    // no logs
  }
} finally {
  try {
    dc('down', '-v', '--remove-orphans');
  } catch (error) {
    console.error('teardown failed', error);
  }
}
console.log(failed ? 'docker smoke FAILED' : 'docker smoke passed');
process.exit(failed ? 1 : 0);
