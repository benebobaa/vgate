/**
 * An ISO 8583 host replaced by vgate's simulator, held to the host's specification (docs/legacy.md, "ISO 8583").
 * OWNED BY THE ISO 8583 BUILDER: keeps the skeleton's exported names and signatures called by legacy-fixtures.ts and
 * coverage.ts.
 */
import type { ProviderRow } from '../deps/coverage.ts';
import type { Iso8583StubDependency } from '../deps/legacy-config.ts';
import { loadRecording } from '../deps/recordings.ts';
import { StubViolation, type StubRecord } from '../deps/stubs.ts';
import { frameworkFetch } from '../http/write-guard.ts';
import type { JournalEntry, JournalError } from '../sim/server.ts';
import {
  allowedFieldsFor,
  iso8583StubViolations,
  mask,
  padFixedNumericFields,
  requestViolations,
  type Iso8583StubRequest,
} from './rules.ts';
import { FIELD_KEY_PATTERN, validateFieldValue, type Iso8583Message, type Iso8583Spec } from './spec.ts';
import { loadSpec } from './spec-yaml.ts';

export { iso8583StubViolations, StubViolation, type Iso8583StubRequest };

export interface Iso8583RecordingStubRequest {
  mti: string;
  match: Record<number, string>;
  /** Name of a recorded ISO 8583 sandbox exchange in `<service>/deps/recordings/<dep>/<name>.json`. */
  recording: string;
  delayMs?: number;
  answer?: never;
  noAnswer?: never;
}

export type Iso8583StubInput = Iso8583StubRequest | Iso8583RecordingStubRequest;

export interface Iso8583CallsFilter {
  mti?: string;
  match?: Record<number, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function matchesFilter(message: Iso8583Message, filter: Iso8583CallsFilter): boolean {
  if (filter.mti !== undefined && message.mti !== filter.mti) return false;
  if (filter.match !== undefined) {
    return Object.entries(filter.match).every(([k, expected]) => message.fields[Number(k)] === expected);
  }
  return true;
}

function formatJournalError(entry: JournalEntry, error: JournalError): string {
  const conn = `conn ${entry.connection}`;
  switch (error.kind) {
    case 'decode':
      return `decode error (${conn}): ${error.reason}`;
    case 'request-violation':
      return `request-violation on ${entry.message?.mti ?? 'unknown'} (${conn}): ${error.reasons.join('; ')}${
        entry.message ? ` | message: ${JSON.stringify(entry.message)}` : ''
      }`;
    case 'answer-not-built':
      return `answer-not-built for ${entry.message?.mti ?? 'unknown'} (${conn}): ${error.reasons.join('; ')}`;
    case 'answer-not-sent':
      return `answer-not-sent for ${entry.message?.mti ?? 'unknown'} (${conn}): ${error.reason}`;
  }
}

export class Iso8583Stub {
  readonly name: string;
  readonly dependency: Iso8583StubDependency;
  readonly spec: Iso8583Spec;
  private readonly onStub: (record: StubRecord) => void;
  private readonly created: string[] = [];
  private readonly createdAtMs: number;
  private readonly reportedErrorIds = new Set<string>();

  private constructor(
    name: string,
    dependency: Iso8583StubDependency,
    spec: Iso8583Spec,
    onStub: (record: StubRecord) => void,
  ) {
    this.name = name;
    this.dependency = dependency;
    this.spec = spec;
    this.onStub = onStub;
    this.createdAtMs = Date.now();
  }

  /** Loads the specification once; `onStub` receives `{ dependency, operation: '<request MTI>', status: '<field 39>' | 'answered' | 'no-answer' }`. */
  static forDependency(
    name: string,
    dependency: Iso8583StubDependency,
    onStub: (record: StubRecord) => void = () => {},
  ): Iso8583Stub {
    return new Iso8583Stub(name, dependency, loadSpec(dependency.spec), onStub);
  }

  private async admin(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await frameworkFetch(`${this.dependency.adminUrl}/__admin${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`iso8583-sim ${this.name}: ${init.method ?? 'GET'} ${path} -> ${response.status} ${text}`);
    }
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  private isDuringLifetime(entry: JournalEntry): boolean {
    const ts = Date.parse(entry.receivedAt);
    return Number.isNaN(ts) || ts >= this.createdAtMs;
  }

  /**
   * Registers a stub on the simulator; refuses anything the host specification does not document.
   * Shorter fixed-length `n` values in `answer.fields` are explicitly left-padded with zeros before validation and
   * POST (matching `encode(..., { pad: true })`); nothing else is ever padded.
   * When `recording` is given, answers with the recorded fields (echo fields still come from the live request) and
   * validates them against the current specification.
   */
  async stub(stubSpec: Iso8583StubInput): Promise<Iso8583StubHandle> {
    let normalized: Iso8583StubRequest;
    let recordingName: string | undefined;
    const extraViolations: string[] = [];

    if ('recording' in stubSpec && stubSpec.recording !== undefined) {
      const raw = stubSpec as { answer?: unknown; noAnswer?: unknown };
      if (raw.answer !== undefined || raw.noAnswer !== undefined) {
        throw new Error(
          `Stub of ${this.name} ${stubSpec.mti}: cannot specify answer or noAnswer together with recording "${stubSpec.recording}"`,
        );
      }
      recordingName = stubSpec.recording;
      const recorded = loadRecording(this.dependency.recordings, this.name, 'iso8583-stub', recordingName);
      if (recorded.request.mti !== stubSpec.mti) {
        throw new StubViolation(
          `Recording "${recordingName}" for ${this.name} is for MTI ${recorded.request.mti}, not ${stubSpec.mti}; re-record with \`vgate record\``,
        );
      }
      const reqDef = this.spec.messages[stubSpec.mti];
      if (reqDef?.answer !== undefined && recorded.answer.mti !== reqDef.answer) {
        extraViolations.push(
          `recorded answer MTI "${recorded.answer.mti}" does not match expected answer MTI "${reqDef.answer}"`,
        );
      }
      const echoSet = new Set(this.spec.echo);
      const ansAllowed = reqDef?.answer ? allowedFieldsFor(this.spec, reqDef.answer) : new Set<number>();
      const fields: Record<number, string> = {};
      for (const [key, value] of Object.entries(recorded.answer.fields)) {
        if (!FIELD_KEY_PATTERN.test(key)) {
          (fields as Record<string, unknown>)[key] = value;
          continue;
        }
        const num = Number(key);
        if (echoSet.has(num) && ansAllowed.has(num)) {
          // Validate the recorded echo field against the current spec, then omit it so the simulator echoes the live request.
          const def = this.spec.fields[num];
          if (def) {
            const err = validateFieldValue(num, def, value, { pad: false });
            if (err) extraViolations.push(err);
          }
          continue;
        }
        fields[num] = value;
      }
      normalized = {
        mti: stubSpec.mti,
        match: stubSpec.match,
        answer: { fields },
        ...(stubSpec.delayMs !== undefined ? { delayMs: stubSpec.delayMs } : {}),
      };
    } else {
      normalized =
        isRecord(stubSpec.answer) && isRecord(stubSpec.answer.fields)
          ? {
              ...stubSpec,
              answer: {
                ...stubSpec.answer,
                fields: padFixedNumericFields(this.spec, stubSpec.answer.fields),
              },
            }
          : stubSpec;
    }

    const violations = [...extraViolations, ...iso8583StubViolations(this.spec, normalized)];
    if (violations.length > 0) {
      throw new StubViolation(
        recordingName !== undefined
          ? `Recording "${recordingName}" for ${this.name} ${normalized.mti} no longer matches the host specification ` +
              `(${this.dependency.spec}); re-record with \`vgate record\`:\n  ${violations.join('\n  ')}`
          : `Stub of ${this.name} ${normalized.mti} refused: the host specification (${this.dependency.spec}) does not allow it:\n  ${violations.join('\n  ')}`,
      );
    }

    const created = (await this.admin('/stubs', {
      method: 'POST',
      body: JSON.stringify(normalized),
    })) as { id: string };

    this.created.push(created.id);
    const status = normalized.noAnswer === true ? 'no-answer' : (normalized.answer?.fields[39] ?? 'answered');
    this.onStub({ dependency: this.name, operation: normalized.mti, status });

    return new Iso8583StubHandle(this, created.id, normalized.mti, normalized.match);
  }

  /**
   * Returns decoded requests recorded by the simulator matching `filter`, each checked against `requestViolations`.
   * Throws `StubViolation` for errors on entries belonging to this test (received after this instance was created AND
   * either matching `filter` or having no decodable fields to filter on).
   */
  async calls(filter: Iso8583CallsFilter = {}): Promise<Iso8583Message[]> {
    if (filter.match !== undefined) {
      for (const key of Object.keys(filter.match)) {
        if (!FIELD_KEY_PATTERN.test(key)) {
          throw new Error(`calls() match: invalid field number "${key}"`);
        }
      }
    }

    const payload = (await this.admin('/requests')) as { requests: JournalEntry[] };
    const entries = payload.requests;

    const ownErrors = entries.filter(
      (entry) =>
        entry.error !== null &&
        this.isDuringLifetime(entry) &&
        (entry.message === null || matchesFilter(entry.message, filter)),
    );
    if (ownErrors.length > 0) {
      for (const entry of ownErrors) this.reportedErrorIds.add(entry.id);
      throw new StubViolation(
        `ISO 8583 simulator ${this.name} recorded protocol/contract error(s):\n  ${ownErrors
          .map((e) => formatJournalError(e, e.error!))
          .join('\n  ')}`,
      );
    }

    const matched: Iso8583Message[] = [];
    for (const entry of entries) {
      if (entry.error !== null || !entry.message) continue;
      const message = entry.message;
      if (!matchesFilter(message, filter)) continue;
      const violations = requestViolations(this.spec, message);
      if (violations.length > 0) {
        throw new StubViolation(
          `The service sent ${this.name} a request its specification (${this.dependency.spec}) does not allow (${message.mti}):\n  ${violations.join('\n  ')}\n  message: ${JSON.stringify(mask(this.spec, message))}`,
        );
      }
      matched.push(message);
    }

    return matched;
  }

  /** Removes one stub this instance created. */
  async remove(id: string): Promise<void> {
    const index = this.created.indexOf(id);
    if (index === -1) throw new Error(`Stub ${id} was not created by this test's ${this.name} stubs`);
    await this.admin(`/stubs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    this.created.splice(index, 1);
  }

  /**
   * Removes every stub this instance created, then throws `StubViolation` if the journal holds error entries received
   * during this instance's lifetime that no `calls()` on this instance reported.
   */
  async cleanup(): Promise<void> {
    const ids = this.created.splice(0);
    await Promise.all(
      ids.map((id) => this.admin(`/stubs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined)),
    );

    const payload = (await this.admin('/requests')) as { requests: JournalEntry[] };
    const unreported = payload.requests.filter(
      (entry) => entry.error !== null && this.isDuringLifetime(entry) && !this.reportedErrorIds.has(entry.id),
    );
    if (unreported.length > 0) {
      throw new StubViolation(
        `ISO 8583 simulator ${this.name} recorded unreported error(s) during this test:\n  ${unreported
          .map((e) => formatJournalError(e, e.error!))
          .join('\n  ')}`,
      );
    }
  }
}

export class Iso8583StubHandle {
  readonly id: string;
  readonly mti: string;
  readonly match: Record<number, string>;
  private readonly owner: Iso8583Stub;

  constructor(owner: Iso8583Stub, id: string, mti: string, match: Record<number, string>) {
    this.owner = owner;
    this.id = id;
    this.mti = mti;
    this.match = match;
  }

  calls(): Promise<Iso8583Message[]> {
    return this.owner.calls({ mti: this.mti, match: this.match });
  }

  remove(): Promise<void> {
    return this.owner.remove(this.id);
  }
}

/**
 * One row per (request MTI with an `answer`, documented response code of that answer) — or `'answered'` when the
 * answer MTI has no field 39 / `responseCodes` — plus a `'no-answer'` row per such MTI.
 */
export function iso8583Coverage(name: string, dependency: Iso8583StubDependency, records: StubRecord[]): ProviderRow[] {
  const spec = loadSpec(dependency.spec);
  const rows: ProviderRow[] = [];

  for (const [mti, def] of Object.entries(spec.messages)) {
    if (!def.answer) continue;
    const ansDef = spec.messages[def.answer];
    const codes = ansDef?.responseCodes;
    if (codes && codes.length > 0) {
      for (const code of codes) {
        rows.push({
          dependency: name,
          operation: mti,
          status: code,
          stubbed: records.some((r) => r.dependency === name && r.operation === mti && String(r.status) === code),
        });
      }
    } else {
      rows.push({
        dependency: name,
        operation: mti,
        status: 'answered',
        stubbed: records.some((r) => r.dependency === name && r.operation === mti && String(r.status) === 'answered'),
      });
    }
    rows.push({
      dependency: name,
      operation: mti,
      status: 'no-answer',
      stubbed: records.some((r) => r.dependency === name && r.operation === mti && String(r.status) === 'no-answer'),
    });
  }

  return rows;
}
