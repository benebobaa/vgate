/**
 * A SOAP provider replaced by WireMock, held to its WSDL and XSDs (docs/legacy.md, "SOAP"). OWNED BY THE SOAP BUILDER:
 * this skeleton fixes the interface the fixtures (deps/legacy-fixtures.ts) and coverage (deps/coverage.ts) call.
 */
import type { ProviderRow } from '../deps/coverage.ts';
import type { SoapStubDependency } from '../deps/legacy-config.ts';
import type { StubRecord } from '../deps/stubs.ts';

export class SoapStub {
  private constructor(
    readonly name: string,
    readonly dependency: SoapStubDependency,
    private readonly onStub: (record: StubRecord) => void,
  ) {}

  /** Loads the WSDL (and its XSDs) once; `onStub` receives `{ dependency, operation, status: 'response' | 'fault:<name>' }`. */
  static forDependency(name: string, dependency: SoapStubDependency, onStub: (record: StubRecord) => void): SoapStub {
    return new SoapStub(name, dependency, onStub);
  }

  /** Removes every stub this instance created. */
  async cleanup(): Promise<void> {
    await Promise.resolve();
    throw new Error(`soap-stub ${this.name}: not implemented yet`);
  }
}

/** One row per documented (operation, answer): `response` and `fault:<name>` for each documented fault. */
export function soapCoverage(_name: string, _dependency: SoapStubDependency, _records: StubRecord[]): ProviderRow[] {
  return [];
}
