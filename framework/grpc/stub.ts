/**
 * The test side of a gRPC provider replaced by vgate's gRPC simulator, held to the provider's `.proto` contract
 * (docs/grpc.md, docs/legacy.md). The simulator (sim/admin.ts, the `grpc-sim` container kind) is the real gRPC server
 * the app reaches inside the sealed environment; this class registers expectations on it over the admin API, reads
 * its journal and removes what the test created.
 *
 * - An expectation is validated against the contract BEFORE it is sent (method, request and metadata matchers,
 *   reply message or status): anything undocumented is refused with `StubViolation`. The simulator validates it again.
 * - A call that breaks the contract (unknown field numbers, an undeclared method, client or bidi streaming) or that no
 *   expectation matched is never answered with a default: the simulator journals it and answers an error status, and
 *   the test that was running then fails in `calls()` or `cleanup()` with the reason.
 * - Every expectation carries this session's owner id, so parallel workers and tests that share one simulator only see
 *   the calls their own expectations answered. A violation the simulator cannot attribute to a session (nothing
 *   matched it) fails every session that was open when it happened: fail-closed, like the ISO 8583 simulator. That is
 *   every violation: none is attributed to one session by guessing.
 * - The `grpc` fixture opens a session in EVERY test of a service that declares a `grpc-stub` (`withGrpcStubs`, an auto
 *   fixture), so a call the app makes during a test that never touches `grpc` still fails that test.
 */
import { randomUUID } from 'node:crypto';
import type { GrpcStubDependency } from '../deps/legacy-config.ts';
import type { ProviderRow } from '../deps/coverage.ts';
import { StubViolation, type StubRecord } from '../deps/stubs.ts';
import { frameworkFetch } from '../http/write-guard.ts';
import { validateAndCompileExpectation, type GrpcExpectationSpec } from './expectation.ts';
import { messageMatches } from './matching.ts';
import { normalizeMethodName, ProtoContract, validatePartialMessage } from './proto.ts';
import type { RecordedGrpcCall, RecordedGrpcViolation } from './server.ts';
import { fromWireJson, roundTrip, toWireJson } from './wire-json.ts';

export { StubViolation };
export type { GrpcExpectationSpec, RecordedGrpcCall, RecordedGrpcViolation };

export interface GrpcCallsQuery {
  method?: string;
  request?: Record<string, unknown>;
}

interface Journal {
  seq: number;
  calls: RecordedGrpcCall[];
  violations: RecordedGrpcViolation[];
}

function formatViolations(name: string, violations: readonly RecordedGrpcViolation[]): string {
  return (
    `gRPC stub ${name} recorded contract/matching error(s):\n` +
    violations
      .map((v) => {
        const md = v.metadata && Object.keys(v.metadata).length > 0 ? ` | metadata=${toWireJson(v.metadata)}` : '';
        return `  [${v.kind}] ${v.method}: ${v.reason}${md}`;
      })
      .join('\n')
  );
}

/**
 * One test's view onto a gRPC simulator. Registers expectations with `on(...)`, inspects received calls with
 * `calls()`, and removes its expectations and fails on unreported violations in `cleanup()`.
 */
export class GrpcStub {
  readonly name: string;
  readonly dependency: GrpcStubDependency;
  readonly contract: ProtoContract;
  /** This session's id on the simulator: what its expectations and the calls they answered are filed under. */
  readonly owner = `grpc-${randomUUID()}`;

  private readonly onStub: (record: StubRecord) => void;
  private readonly startSeq: number;
  private readonly created = new Set<string>();
  private readonly reported = new Set<string>();

  private constructor(
    name: string,
    dependency: GrpcStubDependency,
    contract: ProtoContract,
    startSeq: number,
    onStub: (record: StubRecord) => void,
  ) {
    this.name = name;
    this.dependency = dependency;
    this.contract = contract;
    this.startSeq = startSeq;
    this.onStub = onStub;
  }

  /**
   * Loads the contract (sandboxed to the service's deps/) and asks the simulator where its journal stands, so that only
   * violations from now on count for this test. `onStub` receives `{ dependency, operation: 'pkg.Service/Method',
   * status: 'OK' | <gRPC status name> }` for every expectation.
   */
  static async open(
    name: string,
    dependency: GrpcStubDependency,
    onStub: (record: StubRecord) => void = () => {},
  ): Promise<GrpcStub> {
    const contract = ProtoContract.load(dependency.contract, {
      rootDir: dependency.depsDir,
      service: dependency.service,
    });
    const { status, body } = await adminCall(name, dependency.adminUrl, '/info');
    if (status !== 200) throw new Error(`grpc-sim ${name}: GET /info -> ${status} ${toWireJson(body)}`);
    return new GrpcStub(name, dependency, contract, (body as { seq: number }).seq, onStub);
  }

  private async admin(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    return adminCall(this.name, this.dependency.adminUrl, path, init);
  }

  /**
   * Registers an expectation for `method` (`'pkg.Service/Method'`). Validates the method, request/metadata matchers
   * and reply message or gRPC status BEFORE it is sent; throws `StubViolation` on anything undocumented.
   */
  async on(method: string, spec: GrpcExpectationSpec): Promise<GrpcStubHandle> {
    const methodName = normalizeMethodName(method);
    const refuse = (violations: string[], via = ''): never => {
      throw new StubViolation(
        `gRPC stub of ${this.name} ${methodName} refused${via}: the provider's contract (${this.dependency.contract}) ` +
          `does not allow it:\n  ${violations.join('\n  ')}`,
      );
    };

    const compiled = validateAndCompileExpectation(this.contract, methodName, spec);
    if (compiled.violations.length > 0) refuse(compiled.violations);

    // What the simulator will receive is the JSON round trip of the spec: hold that to the contract too, so nothing
    // that JSON would change (a Date, a NaN in a place that cannot hold one) is sent unchecked.
    const sent = roundTrip({ ...spec, owner: this.owner, method: methodName });
    const { owner: _owner, method: _method, ...sentSpec } = sent;
    const again = validateAndCompileExpectation(this.contract, methodName, sentSpec);
    if (again.violations.length > 0) refuse(again.violations, ' (after JSON transport)');

    const { status, body } = await this.admin('/expectations', { method: 'POST', body: toWireJson(sent) });
    if (status === 422) {
      const refused = body as { violations?: string[]; error?: string };
      refuse(refused.violations ?? [refused.error ?? 'refused'], ' by the simulator');
    }
    if (status !== 201) {
      throw new Error(`grpc-sim ${this.name}: POST /expectations -> ${status} ${toWireJson(body)}`);
    }
    const { id } = body as { id: string };
    this.created.add(id);
    this.onStub({ dependency: this.name, operation: compiled.method!.fullName, status: compiled.coverageStatus! });
    return new GrpcStubHandle(this, id, compiled.method!.fullName);
  }

  private async journal(): Promise<Journal> {
    const { status, body } = await this.admin('/journal');
    if (status !== 200) throw new Error(`grpc-sim ${this.name}: GET /journal -> ${status} ${toWireJson(body)}`);
    return body as Journal;
  }

  /** Violations of this session not reported yet: attributed to it, or to nobody while it was open. */
  private unreported(journal: Journal, method?: string): RecordedGrpcViolation[] {
    return journal.violations.filter(
      (v) =>
        !this.reported.has(v.id) &&
        (method === undefined || v.method === method) &&
        (v.owner === this.owner || (v.owner === undefined && v.seq > this.startSeq)),
    );
  }

  /**
   * Returns the calls this test's expectations answered (optionally filtered by `method` and partial `request`), in
   * order. Throws `StubViolation` if the simulator recorded a contract or matching violation for this test.
   */
  async calls(query?: GrpcCallsQuery, expectationId?: string): Promise<RecordedGrpcCall[]> {
    let method: string | undefined;
    let requestNormalized: Record<string, unknown> | undefined;
    if (query?.method !== undefined) {
      const resolved = this.contract.method(query.method);
      if (!resolved) {
        const documented = [...this.contract.methods.keys()].join(', ');
        throw new Error(
          `"${normalizeMethodName(query.method)}" is not a declared gRPC method of ${this.dependency.contract} (documented: ${documented})`,
        );
      }
      method = resolved.fullName;
      if (query.request !== undefined) {
        const res = validatePartialMessage(resolved.requestType, query.request, 'request');
        if (res.violations.length > 0) throw new Error(`Invalid calls() request filter: ${res.violations.join('; ')}`);
        requestNormalized = res.normalized;
      }
    } else if (query?.request !== undefined) {
      throw new Error(
        'calls({ request }) requires `method` so the request filter can be checked against its input type',
      );
    }

    const journal = await this.journal();
    const violations = this.unreported(journal, method);
    if (violations.length > 0) {
      for (const v of violations) this.reported.add(v.id);
      throw new StubViolation(formatViolations(this.name, violations));
    }
    return journal.calls.filter((call) => {
      if (call.owner !== this.owner) return false;
      if (expectationId !== undefined && call.expectationId !== expectationId) return false;
      if (method !== undefined && call.method !== method) return false;
      if (method !== undefined && requestNormalized) {
        const requestType = this.contract.method(method)!.requestType;
        if (!messageMatches(requestType, call.request, requestNormalized)) return false;
      }
      return true;
    });
  }

  /** Removes one expectation this test registered. */
  async remove(id: string): Promise<void> {
    if (!this.created.has(id))
      throw new Error(`Expectation ${id} was not created by this test's ${this.name} gRPC stub`);
    const { status, body } = await this.admin(
      `/expectations/${encodeURIComponent(id)}?owner=${encodeURIComponent(this.owner)}`,
      {
        method: 'DELETE',
      },
    );
    if (status !== 200)
      throw new Error(`grpc-sim ${this.name}: DELETE /expectations/${id} -> ${status} ${toWireJson(body)}`);
    this.created.delete(id);
  }

  /**
   * Removes every expectation this test registered, then fails with `StubViolation` if the simulator recorded a
   * contract or matching violation during this test that `calls()` did not already report.
   */
  async cleanup(): Promise<void> {
    this.created.clear();
    const removed = await this.admin(`/expectations?owner=${encodeURIComponent(this.owner)}`, { method: 'DELETE' });
    if (removed.status !== 200) {
      throw new Error(`grpc-sim ${this.name}: DELETE /expectations -> ${removed.status} ${toWireJson(removed.body)}`);
    }
    const unreported = this.unreported(await this.journal());
    if (unreported.length > 0) {
      for (const v of unreported) this.reported.add(v.id);
      throw new StubViolation(formatViolations(this.name, unreported));
    }
  }
}

/** Handle returned by `grpc.<name>.on(...)`: inspect its calls or remove it early. */
export class GrpcStubHandle {
  constructor(
    private readonly stub: GrpcStub,
    readonly id: string,
    readonly method: string,
  ) {}

  calls(): Promise<RecordedGrpcCall[]> {
    return this.stub.calls({ method: this.method }, this.id);
  }

  remove(): Promise<void> {
    return this.stub.remove(this.id);
  }
}

async function adminCall(
  name: string,
  adminUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const response = await frameworkFetch(`${adminUrl}/__admin${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = fromWireJson(text);
    } catch {
      throw new Error(`grpc-sim ${name}: ${init.method ?? 'GET'} ${path} -> ${response.status} ${text.slice(0, 300)}`);
    }
  }
  return { status: response.status, body };
}

/**
 * Opens one session per `grpc-stub` dependency, runs `use`, then cleans every session up: expectations removed, and a
 * `StubViolation` for any violation the simulator recorded while the sessions were open (also when `use` never named a
 * stub). The `grpc` fixture is this, run for every test (an auto fixture): violations from calls made in a test that
 * did not use `grpc` are not lost.
 */
export async function withGrpcStubs(
  dependencies: Record<string, GrpcStubDependency>,
  onStub: (record: StubRecord) => void,
  use: (stubs: Record<string, GrpcStub>) => Promise<void>,
): Promise<void> {
  const stubs: Record<string, GrpcStub> = Object.fromEntries(
    await Promise.all(
      Object.entries(dependencies).map(async ([name, dep]) => [name, await GrpcStub.open(name, dep, onStub)] as const),
    ),
  );
  let used: unknown;
  let failed = false;
  try {
    await use(stubs);
  } catch (error) {
    failed = true;
    used = error;
  }
  const failures: StubViolation[] = [];
  for (const stub of Object.values(stubs)) {
    try {
      await stub.cleanup();
    } catch (error) {
      if (error instanceof StubViolation) failures.push(error);
      else if (!failed) throw error;
    }
  }
  if (failed) throw used;
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new StubViolation(failures.map((f) => f.message).join('\n'));
}

/**
 * Provider coverage rows for a `grpc-stub` dependency:
 * - Always emits one `OK` row per declared RPC method (`stubbed: false` when no test simulated an `OK` reply).
 * - Also emits one row per distinct non-`OK` gRPC error status the tests exercised on that method.
 */
export function grpcCoverage(name: string, dependency: GrpcStubDependency, records: StubRecord[]): ProviderRow[] {
  const contract = ProtoContract.load(dependency.contract, {
    rootDir: dependency.depsDir,
    service: dependency.service,
  });
  const rows: ProviderRow[] = [];
  for (const method of contract.methods.values()) {
    const ownForMethod = records.filter((r) => r.dependency === name && r.operation === method.fullName);
    const hasOk = ownForMethod.some((r) => String(r.status) === 'OK');
    rows.push({ dependency: name, operation: method.fullName, status: 'OK', stubbed: hasOk });

    const errorStatuses = [...new Set(ownForMethod.map((r) => String(r.status)).filter((s) => s !== 'OK'))].sort();
    for (const status of errorStatuses) {
      rows.push({ dependency: name, operation: method.fullName, status, stubbed: true });
    }
  }
  return rows;
}
