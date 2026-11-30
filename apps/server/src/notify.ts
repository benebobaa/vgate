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
import { createPool, LOCKS, transaction, type Db, type Queryable } from './db.ts';
import { log } from './log.ts';
import { deliverGithubStatus, GithubPermanentError, secretBoxOf } from './github.ts';
import { assertSafeTarget, guardedLookup } from './ssrf.ts';

export const MAX_ATTEMPTS = 6;
/** About a day: 30 s doubling to an hour, then hourly. */
export const GITHUB_MAX_ATTEMPTS = 30;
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
/** Rows one worker claims at a time. */
export const CLAIM_BATCH = 20;
/**
 * How long a claimed row is a worker's: at least five minutes, and long enough for every wave of a batch to run to its
 * deadline (GitHub statuses run VGATE_DELIVERY_DB_CONNECTIONS at a time, the rest DELIVERY_CONCURRENCY at a time). A
 * GitHub status is also under its commit's lock, so even a lease that ran out could not reorder it.
 */
export function outboxLeaseSeconds(config: Pick<Config, 'deliveryTimeoutMs' | 'deliveryDbConnections'>): number {
  const lanes = Math.min(DELIVERY_CONCURRENCY, config.deliveryDbConnections);
  const waves = Math.ceil(CLAIM_BATCH / lanes);
  return Math.max(300, waves * Math.ceil(config.deliveryTimeoutMs / 1000) + 60);
}

interface OutboxRow {
  id: number;
  event: NotificationEvent | 'github.status';
  payload: NotificationPayload;
  attempts: number;
  /** null for a GitHub commit status (github_project_id set). */
  channel: 'slack' | 'email' | 'webhook' | null;
  target: string;
  locale: 'id' | 'en';
  secret: string | null;
  github_project_id: string | null;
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

  const box = secretBoxOf(config);
  /**
   * GitHub status deliveries hold a connection while they send (the commit's lock is a transaction's): they get their
   * own few, so a slow GitHub can never take the connections requests need.
   */
  let statusDb: Db | null = null;
  const statusPool = () =>
    (statusDb ??= createPool(config.databaseUrl, config.deliveryDbConnections, 'vgate-delivery'));

  /** Sends one delivery (on `q`); returns a note when it was skipped rather than sent. */
  async function deliver(q: Queryable, row: OutboxRow): Promise<string | null> {
    if (row.github_project_id) {
      const { headSha } = row.payload as unknown as { headSha: string };
      return deliverGithubStatus(q, config, box, row.github_project_id, headSha);
    }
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

  /** One attempt at a claimed row, recorded on `q`. */
  async function attempt(q: Queryable, row: OutboxRow): Promise<void> {
    try {
      const note = await deliver(q, row);
      await q.query(
        `UPDATE notification_outbox SET status = 'delivered', delivered_at = now(), last_error = $2,
                in_flight_until = NULL WHERE id = $1`,
        [row.id, note],
      );
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      // A commit status is retried for about a day (safe: its state is read when it is sent); others six times. A
      // permanent failure (the repository moved) is given up at once.
      const github = row.github_project_id !== null;
      const final =
        error instanceof GithubPermanentError || row.attempts >= (github ? GITHUB_MAX_ATTEMPTS : MAX_ATTEMPTS);
      const wait = github ? Math.min(backoffSeconds(row.attempts), 3600) : backoffSeconds(row.attempts);
      await q.query(
        `UPDATE notification_outbox SET last_error = $2, status = $3, in_flight_until = NULL,
                next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
        [row.id, message, final ? 'failed' : 'pending', wait],
      );
      log(final ? 'error' : 'warn', 'notification delivery failed', {
        outbox: row.id,
        channel: row.channel ?? 'github',
        attempts: row.attempts,
        final,
        error: message,
      });
    }
  }

  async function deliverDue(): Promise<number> {
    // Claim a batch with a lease, so two replicas never deliver the same row at once.
    const { rows } = await db.query<OutboxRow>(
      `WITH due AS (
         SELECT id FROM notification_outbox
          WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       UPDATE notification_outbox o SET next_attempt_at = now() + make_interval(secs => $2),
                                        attempts = o.attempts + 1, in_flight_until = now() + make_interval(secs => $2)
         FROM due
        WHERE o.id = due.id
       RETURNING o.id, o.event, o.payload, o.attempts, o.github_project_id,
                 (SELECT r.channel FROM notification_rules r WHERE r.id = o.rule_id) AS channel,
                 (SELECT r.target FROM notification_rules r WHERE r.id = o.rule_id) AS target,
                 (SELECT r.locale FROM notification_rules r WHERE r.id = o.rule_id) AS locale,
                 (SELECT r.secret FROM notification_rules r WHERE r.id = o.rule_id) AS secret`,
      [CLAIM_BATCH, outboxLeaseSeconds(config)],
    );
    const statuses = rows.filter((row) => row.github_project_id !== null);
    const others = rows.filter((row) => row.github_project_id === null);
    const sendStatus = async (row: OutboxRow) => {
      // A commit's status: its state is read, sent and the row marked under the commit's lock, in one transaction, so
      // two workers (or two instances) never land an older state after a newer one. Locked elsewhere: left queued.
      const { headSha } = row.payload as unknown as { headSha: string };
      await transaction(statusPool(), async (tx) => {
        const { rows: lock } = await tx.query('SELECT pg_try_advisory_xact_lock($1::int, hashtext($2)) AS ok', [
          LOCKS.githubStatus,
          `${row.github_project_id}:${headSha}`,
        ]);
        if (lock[0].ok) return attempt(tx, row);
        await tx.query(
          `UPDATE notification_outbox SET attempts = attempts - 1, next_attempt_at = now(), in_flight_until = NULL
            WHERE id = $1`,
          [row.id],
        );
      });
    };
    await Promise.all([
      eachLimited(others, DELIVERY_CONCURRENCY, (row) => attempt(db, row)),
      eachLimited(statuses, config.deliveryDbConnections, sendStatus),
    ]);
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
      await statusDb?.end();
      statusDb = null;
    },
  };
}
