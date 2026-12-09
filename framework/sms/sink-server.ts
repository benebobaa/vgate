/**
 * vgate's SMS sink (docs/otp.md, docs/catalog.md `sms-sink`): the stand-in for a service's SMS provider in a sealed
 * environment. It keeps every message the service "sends", in memory, for the tests to read through its admin API. It
 * delivers nothing anywhere.
 *
 * Two listeners, as the ISO 8583 simulator has: the provider API the service calls, and the admin API only the tests
 * use (`/__admin/...`). Erasable TypeScript with node: builtins and ./e164.ts only, so `node framework/sms/sink-main.ts`
 * runs directly on Node 24 inside the pinned image without a build step or node_modules.
 *
 * Provider API (what the service's SMS client is pointed at):
 *   POST /sms                                       JSON {to, from?, text} or the same as form fields -> 202 {id}
 *   POST /2010-04-01/Accounts/{AccountSid}/Messages.json   form To, From (or MessagingServiceSid), Body -> 201
 *        the shape of Twilio's "Create a Message" resource (https://www.twilio.com/docs/messaging/api/message-resource);
 *        any Basic credentials, or none, are accepted. Switched off with `twilio: false`.
 * A request that breaks the rules (a `to` that is not an E.164 number, a missing text) gets 400 and is journaled as a
 * `request-violation`; a route that does not exist (or is switched off) gets 404 and is journaled as `refused`. Neither
 * is ever stored as a message: a test must not pass on a message the real provider would have rejected.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { E164_RULE, isE164 } from './e164.ts';

export interface SinkMessage {
  id: string;
  /** Increases by one per message and never resets (not even by DELETE): a test marks "everything up to here". */
  seq: number;
  to: string;
  from: string | null;
  text: string;
  receivedAt: string;
  api: 'generic' | 'twilio';
}

export interface SinkJournalEntry {
  id: string;
  at: string;
  kind: 'request-violation' | 'refused';
  method: string;
  /** The path as called, cut at 200 characters. Never a body. */
  path: string;
  api: 'generic' | 'twilio' | 'unknown';
  /** What was wrong, without the values the request carried (a message text or a number may be a secret). */
  reasons: string[];
}

export interface SinkOptions {
  host?: string;
  /** The provider API's port (0: any free port). */
  port?: number;
  /** The admin API's port (0: any free port). */
  adminPort?: number;
  /** The Twilio-shaped route; default true. */
  twilio?: boolean;
  /** How many messages are kept (default MAX_MESSAGES); the tests lower it. */
  maxMessages?: number;
}

export interface RunningSink {
  readonly host: string;
  readonly port: number;
  readonly adminPort: number;
  readonly url: string;
  readonly adminUrl: string;
  close(): Promise<void>;
}

/** The most messages and journal entries kept; the oldest go first and the admin API says how many did. */
export const MAX_MESSAGES = 10_000;
const MAX_JOURNAL = 1_000;
const MAX_BODY_BYTES = 64 * 1024;
const TWILIO_ROUTE = /^\/2010-04-01\/Accounts\/([^/]+)\/Messages\.json$/;

class BadRequest extends Error {
  readonly reasons: string[];
  /** Twilio's error code for the same mistake, https://www.twilio.com/docs/api/errors. */
  readonly twilioCode: number | undefined;
  constructor(reasons: string[], twilioCode?: number) {
    super(reasons.join('; '));
    this.reasons = reasons;
    this.twilioCode = twilioCode;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

/** The body of a request, or a BadRequest when it is larger than a message could be. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new BadRequest([`the body is larger than ${MAX_BODY_BYTES} bytes`]);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function contentType(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

/** Form or JSON fields of a request as a plain map of strings; `formOnly` for the Twilio route. */
function fields(req: IncomingMessage, body: string, formOnly: boolean): Record<string, string> {
  const type = contentType(req);
  if (type === 'application/x-www-form-urlencoded') {
    const out: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(body)) out[key] = value;
    return out;
  }
  if (type === 'application/json' && !formOnly) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new BadRequest(['the body is not valid JSON']);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new BadRequest(['the JSON body must be an object']);
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
      else if (key === 'to' || key === 'text' || key === 'from') throw new BadRequest([`${key} must be a string`]);
    }
    return out;
  }
  throw new BadRequest([
    formOnly
      ? 'the content type must be application/x-www-form-urlencoded'
      : 'the content type must be application/json or application/x-www-form-urlencoded',
  ]);
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function nonNegativeInteger(raw: string | null, name: string): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d{1,16}$/.test(raw)) throw new BadRequest([`${name} must be a non-negative integer`]);
  return Number(raw);
}

/** Starts the sink. Port 0 picks free ports (tests); the container uses 8080 (provider API) and 8081 (admin API). */
export async function startSmsSink(options: SinkOptions = {}): Promise<RunningSink> {
  const host = options.host ?? '127.0.0.1';
  const twilioOn = options.twilio !== false;
  const maxMessages = options.maxMessages ?? MAX_MESSAGES;
  const messages: SinkMessage[] = [];
  const journal: SinkJournalEntry[] = [];
  let seq = 0;
  let dropped = 0;

  const record = (message: Omit<SinkMessage, 'seq' | 'receivedAt'>): SinkMessage => {
    const stored: SinkMessage = { ...message, seq: ++seq, receivedAt: new Date().toISOString() };
    messages.push(stored);
    if (messages.length > maxMessages) {
      messages.shift();
      dropped += 1;
    }
    return stored;
  };
  const refuse = (
    kind: SinkJournalEntry['kind'],
    req: IncomingMessage,
    api: SinkJournalEntry['api'],
    reasons: string[],
  ) => {
    journal.push({
      id: randomUUID(),
      at: new Date().toISOString(),
      kind,
      method: req.method ?? 'GET',
      path: (req.url ?? '/').slice(0, 200),
      api,
      reasons,
    });
    if (journal.length > MAX_JOURNAL) journal.shift();
  };

  /** The generic route: `to` must be an E.164 number and `text` must be there. */
  const generic = (fieldMap: Record<string, string>): SinkMessage => {
    const reasons: string[] = [];
    const to = fieldMap.to;
    if (to === undefined || to === '') reasons.push('to is required');
    else if (!isE164(to)) reasons.push(`to must be ${E164_RULE} (got ${to.length} characters)`);
    if (fieldMap.text === undefined || fieldMap.text === '') reasons.push('text is required');
    if (reasons.length > 0) throw new BadRequest(reasons);
    return record({
      id: randomUUID(),
      to,
      from: fieldMap.from === undefined || fieldMap.from === '' ? null : fieldMap.from,
      text: fieldMap.text,
      api: 'generic',
    });
  };

  /** Twilio's Create a Message: `To`, `Body` and `From` or `MessagingServiceSid`; its error codes where it has them. */
  const twilio = (account: string, fieldMap: Record<string, string>): { message: SinkMessage; body: unknown } => {
    const to = fieldMap.To;
    if (to === undefined || to === '') throw new BadRequest(['To is required'], 21201);
    if (!isE164(to)) throw new BadRequest([`To must be ${E164_RULE} (got ${to.length} characters)`], 21211);
    if (fieldMap.Body === undefined || fieldMap.Body === '') throw new BadRequest(['Body is required'], 21602);
    const from = fieldMap.From === undefined || fieldMap.From === '' ? null : fieldMap.From;
    const service = fieldMap.MessagingServiceSid;
    if (from === null && (service === undefined || service === ''))
      throw new BadRequest(['From or MessagingServiceSid is required'], 21603);
    const sid = `SM${randomBytes(16).toString('hex')}`;
    const message = record({ id: sid, to, from, text: fieldMap.Body, api: 'twilio' });
    const when = new Date(message.receivedAt).toUTCString().replace('GMT', '+0000');
    return {
      message,
      body: {
        sid,
        account_sid: account,
        api_version: '2010-04-01',
        body: message.text,
        date_created: when,
        date_sent: null,
        date_updated: when,
        direction: 'outbound-api',
        error_code: null,
        error_message: null,
        from,
        messaging_service_sid: service === undefined || service === '' ? null : service,
        num_media: '0',
        num_segments: '1',
        status: 'queued',
        to,
        uri: `/2010-04-01/Accounts/${account}/Messages/${sid}.json`,
      },
    };
  };

  const provider = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const pathname = new URL(req.url ?? '/', 'http://sink.invalid').pathname;
      const twilioRoute = TWILIO_ROUTE.exec(pathname);
      const api = twilioRoute ? 'twilio' : pathname === '/sms' ? 'generic' : 'unknown';
      try {
        if (method === 'POST' && pathname === '/sms') {
          const stored = generic(fields(req, await readBody(req), false));
          sendJson(res, 202, { id: stored.id });
          return;
        }
        if (method === 'POST' && twilioRoute && twilioOn) {
          const { body } = twilio(decodeURIComponent(twilioRoute[1]), fields(req, await readBody(req), true));
          sendJson(res, 201, body);
          return;
        }
        // Not a route of this sink, or the Twilio route while it is switched off: nothing is stored, it is journaled.
        refuse('refused', req, api, [
          twilioRoute && !twilioOn
            ? 'the Twilio route is switched off (twilio: false)'
            : `no route for ${method} ${pathname.slice(0, 80)}`,
        ]);
        sendJson(res, 404, { error: 'not found' });
      } catch (error) {
        if (error instanceof BadRequest) {
          refuse('request-violation', req, api, error.reasons);
          // Twilio answers errors in its own shape (https://www.twilio.com/docs/api/errors).
          sendJson(
            res,
            400,
            api === 'twilio'
              ? {
                  code: error.twilioCode ?? 20001,
                  message: error.reasons.join('; '),
                  more_info: `https://www.twilio.com/docs/errors/${error.twilioCode ?? 20001}`,
                  status: 400,
                }
              : { error: error.reasons.join('; ') },
          );
          return;
        }
        sendJson(res, 500, { error: 'internal error' });
      }
    })();
  });

  const admin = createServer((req, res) => {
    // Synchronous: the admin API only reads and clears what is in memory.
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://sink.invalid');
      if (method === 'GET' && url.pathname === '/__admin/health') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && url.pathname === '/__admin/messages') {
        // `+` in a query string is a space: `?to=+62...` typed by hand still means the number.
        const rawTo = url.searchParams.get('to');
        const to = rawTo === null ? undefined : rawTo.replace(/^ /, '+');
        const since = url.searchParams.get('since');
        if (since !== null && Number.isNaN(Date.parse(since))) throw new BadRequest(['since must be an ISO 8601 time']);
        const afterSeq = nonNegativeInteger(url.searchParams.get('afterSeq'), 'afterSeq');
        const limit = nonNegativeInteger(url.searchParams.get('limit'), 'limit');
        const found = messages.filter(
          (m) =>
            (to === undefined || m.to === to) &&
            (since === null || Date.parse(m.receivedAt) > Date.parse(since)) &&
            (afterSeq === undefined || m.seq > afterSeq),
        );
        sendJson(res, 200, { messages: limit === undefined ? found : found.slice(0, limit), lastSeq: seq, dropped });
        return;
      }
      if (method === 'DELETE' && url.pathname === '/__admin/messages') {
        messages.length = 0;
        sendJson(res, 200, { cleared: true });
        return;
      }
      if (method === 'GET' && url.pathname === '/__admin/violations') {
        sendJson(res, 200, { violations: journal });
        return;
      }
      if (method === 'DELETE' && url.pathname === '/__admin/violations') {
        journal.length = 0;
        sendJson(res, 200, { cleared: true });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      if (error instanceof BadRequest) sendJson(res, 400, { error: error.message });
      else sendJson(res, 500, { error: 'internal error' });
    }
  });

  const port = await listen(provider, options.port ?? 0, host);
  let adminPort: number;
  try {
    adminPort = await listen(admin, options.adminPort ?? 0, host);
  } catch (error) {
    provider.close();
    throw error;
  }
  const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
  return {
    host,
    port,
    adminPort,
    url: `http://${host}:${port}`,
    adminUrl: `http://${host}:${adminPort}`,
    async close() {
      provider.closeAllConnections();
      admin.closeAllConnections();
      await Promise.all([closeServer(provider), closeServer(admin)]);
    },
  };
}
