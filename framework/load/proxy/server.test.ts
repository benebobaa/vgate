/**
 * The measuring proxy as a real process, run the way the container runs it (Node's own type stripping on server.ts),
 * between a test client and a test upstream on the loopback interface. No Docker, no network beyond localhost.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parseProxyResult } from '../analyze.ts';
import type { ProxyResult } from './stats.ts';

const dir = mkdtempSync(join(tmpdir(), 'vgate-proxy-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const children: ChildProcess[] = [];
const servers: http.Server[] = [];
after(() => {
  for (const child of children) child.kill('SIGKILL');
  for (const server of servers) server.closeAllConnections();
  for (const server of servers) server.close();
});

async function listen(handler: http.RequestListener): Promise<{ port: number; server: http.Server }> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, server };
}

async function freePort(): Promise<number> {
  const { port, server } = await listen(() => undefined);
  server.close();
  return port;
}

interface Proxy {
  port: number;
  out: string;
  child: ChildProcess;
  url: (path: string) => string;
  stop(): Promise<ProxyResult>;
}

async function proxyTo(upstreamPort: number, flags: string[] = [], windowMs = 5_000, graceMs = 1_000): Promise<Proxy> {
  const port = await freePort();
  const out = join(dir, `result-${port}.json`);
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, 'server.ts'),
      '--upstream',
      `http://127.0.0.1:${upstreamPort}`,
      '--window-ms',
      String(windowMs),
      '--grace-ms',
      String(graceMs),
      '--out',
      out,
      '--listen',
      String(port),
      ...flags,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  children.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  for (let attempt = 0; ; attempt++) {
    const ready = await fetch(`http://127.0.0.1:${port}/__vgate/ready`).then(
      (r) => r.ok,
      () => false,
    );
    if (ready) break;
    if (attempt > 100 || child.exitCode !== null) throw new Error(`the proxy did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const read = () => parseProxyResult(readFileSync(out, 'utf8'));
  return {
    port,
    out,
    child,
    url: (path) => `http://127.0.0.1:${port}${path}`,
    async stop() {
      child.kill('SIGTERM');
      await once(child, 'exit');
      const result = read();
      assert.ok(result, `a result file: ${stderr}`);
      return result;
    },
  };
}

describe('forwarding', () => {
  it('passes method, path, query, headers and body through, and the status, headers and body back', async () => {
    const seen: Array<{ method?: string; url?: string; host?: string; auth?: string; body: string }> = [];
    const { port } = await listen((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          auth: req.headers['x-api-key'] as string,
          body,
        });
        res.writeHead(201, { 'content-type': 'application/json', 'x-from-app': 'yes' }).end('{"ok":true}');
      });
    });
    const proxy = await proxyTo(port);
    const res = await fetch(proxy.url('/charges?customer=cust-1'), {
      method: 'POST',
      headers: { 'x-api-key': 'k-1', 'content-type': 'application/json' },
      body: '{"amount":10}',
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-from-app'), 'yes');
    assert.equal(await res.text(), '{"ok":true}');
    assert.deepEqual(seen[0], {
      method: 'POST',
      url: '/charges?customer=cust-1',
      host: `127.0.0.1:${proxy.port}`,
      auth: 'k-1',
      body: '{"amount":10}',
    });
    await proxy.stop();
  });

  it('answers 502 and counts a connection error when the app is unreachable', async () => {
    const proxy = await proxyTo(await freePort());
    await fetch(proxy.url('/__vgate/start'));
    const res = await fetch(proxy.url('/charges'));
    assert.equal(res.status, 502);
    const result = await proxy.stop();
    assert.equal(result.errors.upstream, 1);
    assert.equal(result.requests, 1);
  });

  it('keeps its own two paths to itself: they never reach the app', async () => {
    let reached = 0;
    const { port } = await listen((_req, res) => {
      reached++;
      res.end('x');
    });
    const proxy = await proxyTo(port);
    await fetch(proxy.url('/__vgate/start'));
    await fetch(proxy.url('/__vgate/ready'));
    await proxy.stop();
    assert.equal(reached, 0);
  });
});

describe('measuring', () => {
  it('records only what arrives after the marker, with the latency of the app, and writes at the deadline', async () => {
    const { port } = await listen((req, res) => {
      setTimeout(() => res.writeHead(req.url === '/missing' ? 404 : 200).end('x'), req.url === '/slow' ? 120 : 5);
    });
    const proxy = await proxyTo(port, [], 600, 300);
    await fetch(proxy.url('/warmup')); // before the marker
    await fetch(proxy.url('/__vgate/start'));
    await Promise.all([fetch(proxy.url('/slow')), fetch(proxy.url('/fast')), fetch(proxy.url('/missing'))]);
    // The proxy closes the book itself at the window's end plus the grace: 900 ms after the marker.
    for (let i = 0; i < 60 && !proxy.child.killed; i++) {
      try {
        readFileSync(proxy.out);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const result = parseProxyResult(readFileSync(proxy.out, 'utf8'));
    assert.ok(result);
    assert.equal(result.marked, true);
    assert.equal(result.complete, true, 'the window and its grace passed in full');
    assert.equal(result.before, 1, 'the warm-up request is not in the window');
    assert.equal(result.requests, 3);
    assert.deepEqual(result.statuses, { '200': 2, '404': 1 });
    assert.equal(result.errors.status, 1, 'a 404 is an error unless it is expected');
    assert.ok(
      result.latencyMs && result.latencyMs.max >= 115 && result.latencyMs.max < 1_000,
      JSON.stringify(result.latencyMs),
    );
    assert.ok(result.latencyMs.p50 < 100);
    await proxy.stop();
  });

  it('a 404 is fine when the scenario expects it (--ok-status)', async () => {
    const { port } = await listen((_req, res) => res.writeHead(404).end());
    const proxy = await proxyTo(port, ['--ok-status', '200,404']);
    await fetch(proxy.url('/__vgate/start'));
    await fetch(proxy.url('/x'));
    const result = await proxy.stop();
    assert.equal(result.errors.status, 0);
    assert.equal(result.requests, 1);
  });

  it('a hung app: its requests are unanswered at the end of the window, with the time they waited', async () => {
    const { port } = await listen(() => undefined); // accepts and never answers
    const proxy = await proxyTo(port, [], 400, 200);
    await fetch(proxy.url('/__vgate/start'));
    const calls = [1, 2, 3].map(() =>
      fetch(proxy.url('/hang'), { signal: AbortSignal.timeout(5_000) }).catch(() => undefined),
    );
    await new Promise((r) => setTimeout(r, 900));
    const result = parseProxyResult(readFileSync(proxy.out, 'utf8'));
    assert.ok(result);
    assert.equal(result.complete, true);
    assert.equal(result.errors.unanswered, 3);
    assert.ok(result.latencyMs && result.latencyMs.p95 >= 450, JSON.stringify(result.latencyMs));
    proxy.child.kill('SIGKILL');
    await Promise.all(calls);
  });

  it('stopped before the window ended: the result is written and says it is not complete', async () => {
    const { port } = await listen((_req, res) => res.end('x'));
    const proxy = await proxyTo(port, [], 60_000, 1_000);
    await fetch(proxy.url('/__vgate/start'));
    await fetch(proxy.url('/x'));
    const result = await proxy.stop();
    assert.equal(result.marked, true);
    assert.equal(result.complete, false);
    assert.equal(result.requests, 1);
  });

  it('stopped after the window but before the grace ended: whole, with a request still waiting counted as an error', async () => {
    const { port } = await listen(() => undefined);
    const proxy = await proxyTo(port, [], 300, 30_000);
    await fetch(proxy.url('/__vgate/start'));
    const call = fetch(proxy.url('/hang')).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 450));
    const result = await proxy.stop();
    assert.equal(result.complete, true);
    assert.equal(result.errors.unanswered + result.errors.aborted, 1);
    await call;
  });

  it('a script that calls the marker again moves nothing', async () => {
    const { port } = await listen((_req, res) => res.end('x'));
    const proxy = await proxyTo(port, [], 60_000, 1_000);
    await fetch(proxy.url('/__vgate/start'));
    await new Promise((r) => setTimeout(r, 100));
    await fetch(proxy.url('/__vgate/start'));
    const result = await proxy.stop();
    assert.ok(result.markedAt !== null && Date.now() - result.markedAt >= 100, 'the first marker stands');
  });
});

describe('the cost of measuring this way', () => {
  it('adds well under a few milliseconds at the median for an empty handler (printed; the docs quote it)', async () => {
    const { port } = await listen((_req, res) => res.end('ok'));
    const proxy = await proxyTo(port, [], 60_000, 1_000);
    await fetch(proxy.url('/__vgate/start'));
    const timeOf = async (base: string, n: number) => {
      const times: number[] = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        await (await fetch(`${base}/ping`)).text();
        times.push(performance.now() - t);
      }
      return times.sort((a, b) => a - b)[Math.floor(n / 2)];
    };
    await timeOf(`http://127.0.0.1:${port}`, 100); // warm both paths
    await timeOf(proxy.url(''), 100);
    const direct = await timeOf(`http://127.0.0.1:${port}`, 400);
    const via = await timeOf(proxy.url(''), 400);
    const result = await proxy.stop();
    const recorded = result.latencyMs?.p50 ?? NaN;
    console.log(
      `proxy overhead on an empty handler (loopback, one machine): the client sees p50 ${direct.toFixed(2)} ms direct and ${via.toFixed(2)} ms through the proxy (+${(via - direct).toFixed(2)} ms); the proxy records p50 ${recorded.toFixed(2)} ms, ${(recorded - direct).toFixed(2)} ms over a direct call`,
    );
    assert.ok(via - direct < 8, `the client sees +${via - direct} ms`);
    assert.ok(recorded - direct < 5, `the figure the report holds is ${recorded - direct} ms over a direct call`);
  });
});
