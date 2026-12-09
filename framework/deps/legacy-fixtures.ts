/**
 * Playwright fixtures for the legacy and third-party kinds (docs/legacy.md), on top of createCatalogTest. A service
 * whose environment has a SOAP provider, an ISO 8583 host, IBM MQ or an SFTP server builds its `test` from
 * `createLegacyTest<paths>()`:
 *
 *   soap.<name>     stubbed SOAP providers (test-scoped; stubs removed when the test ends)   (framework/soap)
 *   grpc.<name>     stubbed gRPC providers (test-scoped and automatic: a session is open in every test, expectations
 *                 are removed when it ends, a simulator violation fails it)                    (framework/grpc)
 *   iso8583.<name>  stubbed ISO 8583 hosts (test-scoped)                                     (framework/iso8583)
 *   terminals.<name> payment terminals and ATMs played against the service as an ISO 8583 host (test-scoped; connections
 *                 closed and the masked transcript attached when the test ends)              (framework/terminal)
 *   cards.<name>    the invented test cards of environments.<env>.cards                       (framework/terminal/cards.ts)
 *   mq              the ibmmq dependency's queues                                            (framework/deps/ibmmq.ts)
 *   files           the sftp or ftp dependency's folders (test-scoped view of one connection per worker;
 *                   what the test dropped and the service did not take is removed after it)   (framework/deps/batch-files.ts)
 *
 * Every stub, message and file a test creates or checks is recorded for the provider-coverage report.
 */
import { createCatalogTest } from './catalog-fixtures.ts';
import { ofKind } from './config.ts';
import { stubRecorder } from './fixtures.ts';
import { IbmMq } from './ibmmq.ts';
import type { BatchFiles } from './batch-files.ts';
import { FtpFiles } from './ftp.ts';
import { SftpFiles } from './sftp.ts';
import { GrpcStub, withGrpcStubs } from '../grpc/stub.ts';
import { guardDependency } from '../http/write-guard.ts';
import type { DataPath } from '../http/client.ts';
import { Iso8583Stub } from '../iso8583/stub.ts';
import { SoapStub } from '../soap/soap-stub.ts';
import { loadCards, type TestCard } from '../terminal/cards.ts';
import { Terminal } from '../terminal/terminal.ts';

export interface LegacyTestFixtures {
  soap: Record<string, SoapStub>;
  grpc: Record<string, GrpcStub>;
  iso8583: Record<string, Iso8583Stub>;
  /** The terminals and ATMs of the environment (docs/terminals.md); a name that is not there fails with the names that are. */
  terminals: Record<string, Terminal>;
  /** The invented test cards of the environment's `cards` file. */
  cards: Record<string, TestCard>;
  /** The worker's SFTP or FTP connection; after each test, the files that test dropped and the service did not take are removed. */
  files: BatchFiles;
}

export interface LegacyWorkerFixtures {
  mq: IbmMq;
  /** One SFTP or FTP connection per worker, shared by its tests (which run one after another); tests use `files`. */
  filesConnection: BatchFiles;
}

/** A record that names the dependencies there are when a test asks for one that is not. */
function named<T>(kind: string, entries: Record<string, T>): Record<string, T> {
  return new Proxy(entries, {
    get(target, name) {
      if (typeof name === 'string' && !(name in target) && name !== 'then')
        throw new Error(`No ${kind} dependency "${name}" (have: ${Object.keys(target).join(', ') || 'none'})`);
      return target[name as string];
    },
  });
}

/** The one dependency of `kind`, or an error naming what the environment has. */
function sole<T>(kind: string, fixture: string, environment: string, entries: Record<string, T>): [string, T] {
  const found = Object.entries(entries);
  if (found.length !== 1)
    throw new Error(
      `The ${fixture} fixture needs exactly one ${kind} dependency in environment ${environment} (found ${found.length}` +
        `${found.length ? `: ${found.map(([name]) => name).join(', ')}` : ''})`,
    );
  return found[0];
}

/** `D` is createTest's: where the envelope's success data sits, for the type of `expectSuccess`. */
export function createLegacyTest<P, D extends DataPath = undefined>() {
  return createCatalogTest<P, D>().extend<LegacyTestFixtures, LegacyWorkerFixtures>({
    soap: async ({ svc }, use, testInfo) => {
      const record = stubRecorder(testInfo.workerIndex);
      const stubs = Object.fromEntries(
        Object.entries(ofKind(svc.env.dependencies ?? {}, 'soap-stub')).map(([name, dep]) => [
          name,
          SoapStub.forDependency(name, dep, record),
        ]),
      );
      await use(named('soap-stub', stubs));
      await Promise.all(Object.values(stubs).map((stub) => stub.cleanup()));
    },
    // Auto: a session is open in every test, so a violation from a call the app makes in a test that never names
    // `grpc` still fails that test (framework/grpc/stub.ts, withGrpcStubs).
    grpc: [
      async ({ svc }, use, testInfo) => {
        const record = stubRecorder(testInfo.workerIndex);
        await withGrpcStubs(ofKind(svc.env.dependencies ?? {}, 'grpc-stub'), record, (stubs) =>
          use(named('grpc-stub', stubs)),
        );
      },
      { auto: true },
    ],
    iso8583: async ({ svc }, use, testInfo) => {
      const record = stubRecorder(testInfo.workerIndex);
      const stubs = Object.fromEntries(
        Object.entries(ofKind(svc.env.dependencies ?? {}, 'iso8583-stub')).map(([name, dep]) => [
          name,
          Iso8583Stub.forDependency(name, dep, record),
        ]),
      );
      await use(named('iso8583-stub', stubs));
      await Promise.all(Object.values(stubs).map((stub) => stub.cleanup()));
    },
    terminals: async ({ svc }, use, testInfo) => {
      const terminals = Object.fromEntries(
        Object.entries(svc.env.terminals ?? {}).map(([name, config]) => [
          name,
          Terminal.forConfig(name, config, { guard: guardDependency(svc.env, name) }),
        ]),
      );
      await use(named('terminal', terminals));
      // What each terminal sent and received (masked: card numbers, track 2 and PIN blocks never reach it).
      const transcripts = Object.fromEntries(
        Object.entries(terminals)
          .filter(([, terminal]) => terminal.transcript.length > 0)
          .map(([name, terminal]) => [name, terminal.transcript]),
      );
      if (Object.keys(transcripts).length > 0)
        await testInfo.attach('terminal-transcript.json', {
          body: JSON.stringify(transcripts, null, 2),
          contentType: 'application/json',
        });
      await Promise.all(Object.values(terminals).map((terminal) => terminal.close()));
    },
    cards: async ({ svc }, use) => {
      await use(named('card', svc.env.cards ? loadCards(svc.env.cards) : {}));
    },
    mq: [
      async ({ svc }, use, workerInfo) => {
        const [name, dep] = sole('ibmmq', 'mq', svc.env.name, ofKind(svc.env.dependencies ?? {}, 'ibmmq'));
        const mq = await IbmMq.connect(name, dep, guardDependency(svc.env, name), stubRecorder(workerInfo.workerIndex));
        await use(mq);
        await mq.close();
      },
      { scope: 'worker' },
    ],
    filesConnection: [
      async ({ svc }, use, workerInfo) => {
        // The same fixture on either transport: the one file server of the environment.
        const servers = {
          ...ofKind(svc.env.dependencies ?? {}, 'sftp'),
          ...ofKind(svc.env.dependencies ?? {}, 'ftp'),
        };
        const [name, dep] = sole('sftp or ftp', 'files', svc.env.name, servers);
        const guard = guardDependency(svc.env, name);
        const record = stubRecorder(workerInfo.workerIndex);
        const files =
          dep.kind === 'ftp'
            ? await FtpFiles.connect(name, dep, guard, record)
            : await SftpFiles.connect(name, dep, guard, record);
        await use(files);
        await files.close();
      },
      { scope: 'worker' },
    ],
    files: async ({ filesConnection }, use) => {
      await use(filesConnection);
      await filesConnection.cleanup();
    },
  });
}
