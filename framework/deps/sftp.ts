/**
 * Files on an SFTP server, every file held to its folder's format (docs/legacy.md, "SFTP and batch files").
 * OWNED BY THE FILES BUILDER: this skeleton fixes the interface the fixtures and coverage call.
 */
import type { ProviderRow } from './coverage.ts';
import type { SftpDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';
import type { DependencyGuard } from '../http/write-guard.ts';

export class SftpFiles {
  private constructor(
    readonly name: string,
    readonly dependency: SftpDependency,
    private readonly guard: DependencyGuard,
    private readonly onRecord: (record: StubRecord) => void,
  ) {}

  /** `onRecord` receives `{ dependency, operation: '<folder>', status: '<record type>' }` for each record dropped or checked. */
  static async connect(
    name: string,
    dependency: SftpDependency,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
  ): Promise<SftpFiles> {
    await Promise.resolve();
    return new SftpFiles(name, dependency, guard, onRecord);
  }

  async close(): Promise<void> {
    await Promise.resolve();
  }
}

/** One row per (folder, record type of its format). */
export function filesCoverage(_name: string, _dependency: SftpDependency, _records: StubRecord[]): ProviderRow[] {
  return [];
}
