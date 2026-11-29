/**
 * Notifications: an outbox written in the same transaction as the event, and a worker that delivers it with retries
 * (exponential backoff, at most MAX_ATTEMPTS). Channels: a Slack incoming webhook, email over SMTP, and a generic
 * webhook signed with the rule's secret (`X-Vgate-Signature: sha256=<hex HMAC-SHA256 of the body>`).
 */
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createTransport, type Transporter } from 'nodemailer';
import type { Config } from './config.ts';
import type { Db, Queryable } from './db.ts';
import { log } from './log.ts';
import { assertSafeTarget, guardedLookup } from './ssrf.ts';

export const MAX_ATTEMPTS = 6;
export const NOTIFICATION_EVENTS = ['run.failed', 'run.attention', 'run.passed', 'approval.recorded'] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export interface RunPayload {
  id: string;
  title: string;
  outcome: string;
  verdict: string;
  kind: string;
  stage: string;
  service: string | null;
  commit: string | null;
  branch: string | null;
  summary: string;
  manual: boolean;
}

export interface NotificationPayload {
  event: NotificationEvent;
  project: { slug: string; name: string };
  run: RunPayload;
  approval?: { decision: 'approve' | 'reject'; comment: string | null; user: string; role: string };
  url: string;
  at: string;
}

export interface Notifier {
  /** Queues one delivery per matching rule; call inside the event's transaction. */
  enqueue(tx: Queryable, projectId: string, payload: NotificationPayload): Promise<number>;
  /** Delivers what is due now; returns how many deliveries were attempted. */
  deliverDue(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

const OUTCOME_WORDS: Record<'id' | 'en', Record<string, string>> = {
  en: { passed: 'PASSED', failed: 'FAILED', attention: 'NEEDS ATTENTION', neutral: 'NEUTRAL' },
  id: { passed: 'LULUS', failed: 'GAGAL', attention: 'PERLU PERHATIAN', neutral: 'NETRAL' },
};

/** The human message for a payload, in the rule's locale. Plain text: no markup from evidence is ever interpreted. */
export function renderMessage(p: NotificationPayload, locale: 'id' | 'en'): { subject: string; text: string } {
  const where = [p.run.service, p.run.stage, p.run.commit ? p.run.commit.slice(0, 7) : null]
    .filter(Boolean)
    .join(' · ');
  const manual = p.run.manual ? (locale === 'id' ? ' (manual)' : ' (manual)') : '';
  if (p.event === 'approval.recorded' && p.approval) {
    const decided =
      locale === 'id'
        ? p.approval.decision === 'approve'
          ? 'disetujui'
          : 'ditolak'
        : p.approval.decision === 'approve'
          ? 'approved'
          : 'rejected';
    const by = locale === 'id' ? 'oleh' : 'by';
    const subject = `[${p.project.slug}] ${p.run.title}${manual}: ${decided} ${by} ${p.approval.user}`;
    const lines = [subject, where, p.approval.comment ? `“${p.approval.comment}”` : '', p.url].filter(Boolean);
    return { subject, text: lines.join('\n') };
  }
  const word = OUTCOME_WORDS[locale][p.run.outcome] ?? p.run.outcome;
  const subject = `[${p.project.slug}] ${p.run.title}${manual}: ${word}`;
  const lines = [subject, where, p.run.summary, p.url].filter(Boolean);
  return { subject, text: lines.join('\n') };
}

/**
 * Slack reads `<...>` as links and mentions (`<!channel>`, `<https://x|label>`): evidence text and comments are
 * escaped so they can never ping a channel or disguise a link.
 */
export function slackEscape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The SMTP URL with connection, greeting and socket timeouts (nodemailer reads them from the query string). */
export function smtpUrlWithTimeouts(raw: string): string {
  const url = new URL(raw);
  for (const [key, value] of [
    ['connectionTimeout', '10000'],
    ['greetingTimeout', '10000'],
    ['socketTimeout', '30000'],
  ])
    if (!url.searchParams.has(key)) url.searchParams.set(key, value);
  return url.toString();
}

export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

/** POSTs a body to a checked URL; no redirects are followed; resolves with the status code. */
export async function postGuarded(
  target: string,
  body: string,
  headers: Record<string, string>,
  allowPrivate: boolean,
  timeoutMs = 10_000,
): Promise<number> {
  // One absolute deadline for everything (DNS, connect, TLS, sending, the answer's headers): a target that trickles
  // bytes forever cannot hold a delivery past it.
  const signal = AbortSignal.timeout(timeoutMs);
  const url = await assertSafeTarget(target, allowPrivate);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<number>((resolve, reject) => {
    const req = send(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
        lookup: guardedLookup(allowPrivate) as never,
        signal,
      },
      (res) => {
        // The status line is the answer; the body is never read.
        resolve(res.statusCode ?? 0);
        res.destroy();
        req.destroy();
      },
    );
    const abort = () => {
      req.destroy(new Error(`no answer within ${timeoutMs} ms`));
      reject(new Error(`no answer within ${timeoutMs} ms`));
    };
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    req.on('error', reject);
    req.end(body);
  });
}

/** Runs `work` over `items` with at most `limit` at once; one item's failure never affects another. */
async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        log('error', 'notification worker item failed', { error: (error as Error).message });
      }
    }
  });
  await Promise.all(lanes);
}

/** Deliveries in flight at once. */
export const DELIVERY_CONCURRENCY = 8;

interface OutboxRow {
  id: number;
  event: NotificationEvent;
  payload: NotificationPayload;
  attempts: number;
  channel: 'slack' | 'email' | 'webhook';
  target: string;
  locale: 'id' | 'en';
  secret: string | null;
}

/** Seconds to wait before the next attempt after `attempts` failures: 30s, 1m, 2m, 4m, 8m. */
export function backoffSeconds(attempts: number): number {
  return 30 * 2 ** Math.max(0, attempts - 1);
}

export function createNotifier(db: Db, config: Config): Notifier {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> | null = null;
  let mailer: Transporter | null = null;
  let warnedNoSmtp = false;

  /** Sends one delivery; returns a note when it was skipped rather than sent. */
  async function deliver(row: OutboxRow): Promise<string | null> {
    const message = renderMessage(row.payload, row.locale);
    if (row.channel === 'email') {
      if (!config.smtp) {
        if (!warnedNoSmtp) log('warn', 'email notification skipped: VGATE_SMTP_URL is not set', { outbox: row.id });
        warnedNoSmtp = true;
        return 'skipped: VGATE_SMTP_URL is not set';
      }
      // Bounded like every delivery: a stalled SMTP server cannot hold the worker.
      mailer ??= createTransport(smtpUrlWithTimeouts(config.smtp.url));
      await mailer.sendMail({
        from: config.smtp.from,
        to: row.target,
        subject: message.subject.replace(/[\r\n]+/g, ' ').slice(0, 250),
        text: message.text,
      });
      return null;
    }
    const body =
      row.channel === 'slack' ? JSON.stringify({ text: slackEscape(message.text) }) : JSON.stringify(row.payload);
    const headers: Record<string, string> = { 'user-agent': 'vgate-server' };
    if (row.channel === 'webhook') {
      headers['x-vgate-event'] = row.event;
      headers['x-vgate-delivery'] = String(row.id);
      if (row.secret) headers['x-vgate-signature'] = signBody(row.secret, body);
    }
    const status = await postGuarded(row.target, body, headers, config.allowPrivateWebhooks, config.deliveryTimeoutMs);
    if (status < 200 || status >= 300) throw new Error(`the target answered ${status}`);
    return null;
  }

  async function deliverDue(): Promise<number> {
    // Claim a batch with a lease, so two replicas never deliver the same row at once.
    const { rows } = await db.query<OutboxRow>(
      `WITH due AS (
         SELECT id FROM notification_outbox
          WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at LIMIT 20 FOR UPDATE SKIP LOCKED)
       UPDATE notification_outbox o SET next_attempt_at = now() + interval '5 minutes', attempts = o.attempts + 1
         FROM due, notification_rules r
        WHERE o.id = due.id AND r.id = o.rule_id
       RETURNING o.id, o.event, o.payload, o.attempts, r.channel, r.target, r.locale, r.secret`,
    );
    await eachLimited(rows, DELIVERY_CONCURRENCY, async (row) => {
      try {
        const note = await deliver(row);
        await db.query(
          `UPDATE notification_outbox SET status = 'delivered', delivered_at = now(), last_error = $2 WHERE id = $1`,
          [row.id, note],
        );
      } catch (error) {
        const message = (error as Error).message.slice(0, 500);
        const final = row.attempts >= MAX_ATTEMPTS;
        await db.query(
          `UPDATE notification_outbox SET last_error = $2, status = $3,
                  next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
          [row.id, message, final ? 'failed' : 'pending', backoffSeconds(row.attempts)],
        );
        log(final ? 'error' : 'warn', 'notification delivery failed', {
          outbox: row.id,
          channel: row.channel,
          attempts: row.attempts,
          final,
          error: message,
        });
      }
    });
    return rows.length;
  }

  return {
    async enqueue(tx, projectId, payload) {
      const { rowCount } = await tx.query(
        `INSERT INTO notification_outbox (rule_id, event, payload)
         SELECT r.id, $2, $3::text::jsonb FROM notification_rules r
          WHERE r.project_id = $1 AND $2 = ANY (r.events)
            AND (r.filter->>'stage' IS NULL OR r.filter->>'stage' = $4)
            AND (r.filter->>'service' IS NULL OR r.filter->>'service' = $5)`,
        [projectId, payload.event, JSON.stringify(payload), payload.run.stage, payload.run.service],
      );
      return rowCount ?? 0;
    },
    deliverDue,
    start() {
      const tick = () => {
        running = deliverDue()
          .catch((error) => log('error', 'notification worker failed', { error: (error as Error).message }))
          .finally(() => {
            running = null;
            if (timer) timer = setTimeout(tick, config.workerIntervalMs);
          });
      };
      timer = setTimeout(tick, config.workerIntervalMs);
    },
    async stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
      mailer?.close();
    },
  };
}
