/**
 * IBM MQ through its messaging REST API, every message held to its queue's schema (docs/legacy.md, "IBM MQ").
 * OWNED BY THE IBM MQ BUILDER: this skeleton fixes the interface the fixtures and coverage call.
 */
import type { ProviderRow } from './coverage.ts';
import type { IbmMqDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';
import type { DependencyGuard } from '../http/write-guard.ts';

export class IbmMq {
  private constructor(
    readonly name: string,
    readonly dependency: IbmMqDependency,
    private readonly guard: DependencyGuard,
    private readonly onRecord: (record: StubRecord) => void,
  ) {}

  /** `onRecord` receives `{ dependency, operation: '<queue>', status: 'put' | 'received' }`. */
  static async connect(
    name: string,
    dependency: IbmMqDependency,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
  ): Promise<IbmMq> {
    await Promise.resolve();
    return new IbmMq(name, dependency, guard, onRecord);
  }

  async close(): Promise<void> {
    await Promise.resolve();
  }
}

/** One row per (queue, direction): `put` (a test fed it) and `received` (a test checked a message on it). */
export function mqCoverage(_name: string, _dependency: IbmMqDependency, _records: StubRecord[]): ProviderRow[] {
  return [];
}
