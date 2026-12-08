/**
 * The measuring proxy of `vgate load` (docs/load.md, "Where the numbers come from"). It sits between k6 and the app on
 * two private networks: k6 can reach only this proxy, this proxy can reach only the app. Every request is timed here,
 * in a process the service's script cannot touch, and the figures go to a file on a directory only this container
 * (and vgate) can see. The k6 script shares k6's runtime and could forge any number k6 reports; it cannot forge these.
 *
 * Runs inside a pinned Node image (type stripping, no build step), with Node's own modules only.
 *
 *   node server.ts --upstream http://vgate-upstream:8092 --window-ms 30000 --grace-ms 10000 --out /out/result.json
 *                  [--ok-status 200,404] [--listen 8080]
 *
 * Two paths are the proxy's own and never reach the app: `/__vgate/ready` and `/__vgate/start`, the marker k6's entry
 * script calls when the measured window begins (the first call opens the window; later ones change nothing).
 */
import http from 'node:http';
import https from 'node:https';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { renameSync, writeFileSync } from 'node:fs';
import { Recorder } from './stats.ts';

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}
function required(name: string): string {
  const value = option(name);
  if (value === undefined || value === '') throw new Error(`--${name} is required`);
  return value;
}

const upstream = new URL(required('upstream'));
const windowMs = Number(required('window-ms'));
const graceMs = Number(required('grace-ms'));
const out = required('out');
const listen = Number(option('listen') ?? '8080');
const okStatuses = option('ok-status');
const accepted = okStatuses === undefined || okStatuses === '' ? undefined : okStatuses.split(',').map(Number);

const secure = upstream.protocol === 'https:';
const client = secure ? https : http;
const agent = new client.Agent({ keepAlive: true, maxSockets: Infinity });
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

const now = () => performance.timeOrigin + performance.now();
const recorder = new Recorder({
  windowMs,
  graceMs,
  ok: (status) => (accepted === undefined ? status < 400 : accepted.includes(status)),
});

function write(complete: boolean): void {
  const result = recorder.finalize(now(), complete, loop.count > 0 ? loop.percentile(99) / 1e6 : null);
  writeFileSync(`${out}.tmp`, `${JSON.stringify(result)}\n`);
  renameSync(`${out}.tmp`, out);
}

let timer: NodeJS.Timeout | undefined;
let seq = 0;

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/__vgate/ready') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
    return;
  }
  if (url === '/__vgate/start') {
    if (recorder.mark(now())) {
      timer = setTimeout(
        () => {
          write(true);
        },
        Math.max(0, (recorder.deadline ?? now()) - now()),
      );
      timer.unref();
    }
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
    return;
  }

  const id = ++seq;
  recorder.arrive(id, now());
  const forward = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (secure ? 443 : 80),
      method: req.method,
      path: url,
      headers: req.headers,
      agent,
    },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
      answer.on('end', () => recorder.finish(id, now(), { status: answer.statusCode ?? 502 }));
      answer.on('error', () => {
        recorder.finish(id, now(), { error: 'upstream' });
        res.destroy();
      });
      answer.on('aborted', () => recorder.finish(id, now(), { error: 'upstream' }));
    },
  );
  forward.on('error', () => {
    recorder.finish(id, now(), { error: 'upstream' });
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end();
  });
  res.on('close', () => {
    if (!res.writableFinished) {
      recorder.finish(id, now(), { error: 'aborted' });
      forward.destroy();
    }
  });
  req.pipe(forward);
});
server.keepAliveTimeout = 65_000;
server.listen(listen, '0.0.0.0');

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    // Told to stop (k6 has ended): what exists is written. It is whole when the declared window had passed; a request
    // still waiting then was given up on or is counted unanswered, and is an error either way.
    write(recorder.finalized || recorder.windowElapsed(now()));
    process.exit(0);
  });
