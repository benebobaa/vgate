/** The `sms-sink` source: reads the sink's admin API (framework/sms/sink-server.ts). */
import { frameworkFetch } from '../http/write-guard.ts';
import { maskedText } from './mask.ts';
import { failureOf, SmsSourceError, toListing, type SmsListing, type SmsQuery, type SmsSource } from './source.ts';

const REQUEST_TIMEOUT_MS = 10_000;

export class SinkSource implements SmsSource {
  readonly kind = 'sink';
  readonly number = undefined;
  private readonly admin: string;

  /** The sink only exists in a sealed (disposable) environment and the helper only reads it: nothing to guard. */
  constructor(adminUrl: string) {
    this.admin = adminUrl.replace(/\/+$/, '');
  }

  private async get(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await frameworkFetch(`${this.admin}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      throw new SmsSourceError(`could not read the SMS sink: ${failureOf(error)}`, { cause: error });
    }
    if (!res.ok) throw new SmsSourceError(`the SMS sink answered ${res.status} to ${path.split('?')[0]}`);
    try {
      return await res.json();
    } catch {
      throw new SmsSourceError('the SMS sink answered something that is not JSON');
    }
  }

  async list(query: SmsQuery): Promise<SmsListing> {
    const params = new URLSearchParams();
    if (query.to !== undefined) params.set('to', query.to);
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    return toListing(await this.get(`/__admin/messages?${params.toString()}`), 'the SMS sink');
  }

  async diagnostics(): Promise<string[]> {
    try {
      const body = (await this.get('/__admin/violations')) as {
        violations?: Array<{ api?: string; reasons?: string[] }>;
      };
      const found = body.violations ?? [];
      if (found.length === 0) return [];
      const reasons = found
        .slice(-3)
        .map((v) => `${v.api ?? 'unknown'}: ${maskedText((v.reasons ?? []).join('; '), 120)}`)
        .join(' | ');
      return [`the sink refused ${found.length} request(s) from the service (last: ${reasons})`];
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {}
}
