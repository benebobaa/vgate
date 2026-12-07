/**
 * An ISO 8583 host replaced by vgate's simulator, held to the host's specification (docs/legacy.md, "ISO 8583").
 * OWNED BY THE ISO 8583 BUILDER: this skeleton fixes the interface the fixtures and coverage call.
 */
import type { ProviderRow } from '../deps/coverage.ts';
import type { Iso8583StubDependency } from '../deps/legacy-config.ts';
import type { StubRecord } from '../deps/stubs.ts';

export class Iso8583Stub {
  private constructor(
    readonly name: string,
    readonly dependency: Iso8583StubDependency,
    private readonly onStub: (record: StubRecord) => void,
  ) {}

  /** Loads the specification once; `onStub` receives `{ dependency, operation: '<request MTI>', status: '<field 39>' | 'no-answer' }`. */
  static forDependency(
    name: string,
    dependency: Iso8583StubDependency,
    onStub: (record: StubRecord) => void,
  ): Iso8583Stub {
    return new Iso8583Stub(name, dependency, onStub);
  }

  async cleanup(): Promise<void> {
    await Promise.resolve();
    throw new Error(`iso8583-stub ${this.name}: not implemented yet`);
  }
}

/** One row per (request MTI with an `answer`, documented response code of that answer). */
export function iso8583Coverage(
  _name: string,
  _dependency: Iso8583StubDependency,
  _records: StubRecord[],
): ProviderRow[] {
  return [];
}
