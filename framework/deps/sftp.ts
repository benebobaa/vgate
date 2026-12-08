/**
 * SFTP as a transport for the batch-file rules (batch-files.ts, docs/legacy.md "SFTP, FTP and batch files"): this file
 * only moves bytes over SSH. Folders, formats, directions, atomic drops and cleanup are the shared `BatchFiles`, the
 * same for FTP (ftp.ts).
 *
 * The folder names are the keys of the dependency's `folders`, relative to the user's home. Without `hostKey` the
 * server's identity is not checked, which is only accepted on loopback (a disposable container the environment
 * started); any other host must pin its key.
 */
import { createHash } from 'node:crypto';
import type { DependencyGuard } from '../http/write-guard.ts';
import {
  BatchFiles,
  filesCoverage,
  isLoopback,
  loadFolderFormats,
  plainNameProblem,
  type BatchFile,
  type ExpectFileOptions,
  type FileTransport,
  type TransportEntry,
} from './batch-files.ts';
import type { SftpDependency } from './legacy-config.ts';
import { Client, utils, type FileEntryWithStats, type SFTPWrapper } from './sftp-ssh2.ts';
import type { StubRecord } from './stubs.ts';

export { filesCoverage, isLoopback, plainNameProblem };
export type { BatchFile, ExpectFileOptions };

const { STATUS_CODE } = utils.sftp;

function target(url: string): { host: string; port: number; username: string; password: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // No `cause`: the TypeError carries the whole url as `input`, password included, and logs print it.
    throw new Error('the sftp url is not a URL (sftp://user:password@host:port)');
  }
  if (parsed.protocol !== 'sftp:') throw new Error(`the sftp url must start with sftp:// (got ${parsed.protocol}//)`);
  if (parsed.pathname !== '' && parsed.pathname !== '/')
    throw new Error("the sftp url has a path: name folders under `folders`, relative to the user's home");
  if (!parsed.username) throw new Error('the sftp url has no user (sftp://user:password@host:port)');
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port ? Number(parsed.port) : 22,
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

/** OpenSSH's fingerprint of a host key blob: `SHA256:` and the unpadded base64 of its SHA-256. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

const noSuchFile = (error: unknown): boolean =>
  (error as { code?: number } | undefined)?.code === STATUS_CODE.NO_SUCH_FILE;

/** One SSH connection and its SFTP session, opened on first use and again after it was lost. */
class SftpTransport implements FileTransport {
  private client?: Client;
  private sftp?: SFTPWrapper;
  private connecting?: Promise<SFTPWrapper>;
  private closed = false;
  private readonly address: ReturnType<typeof target>;

  constructor(
    private readonly name: string,
    private readonly dependency: SftpDependency,
  ) {
    this.address = target(dependency.url);
    if (!dependency.hostKey && !isLoopback(this.address.host))
      throw new Error(
        `${name}: ${this.address.host} is not a loopback address, so its identity must be checked: pin the server's host key with hostKey: SHA256:<base64> (ssh-keygen -lf <host key .pub>)`,
      );
  }

  get connected(): boolean {
    return this.sftp !== undefined;
  }

  async open(): Promise<void> {
    await this.session();
  }

  private async session(): Promise<SFTPWrapper> {
    if (this.closed) throw new Error(`${this.name}: the SFTP connection is closed`);
    if (this.sftp) return this.sftp;
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private connect(): Promise<SFTPWrapper> {
    const { host, port, username, password } = this.address;
    const pinned = this.dependency.hostKey;
    return new Promise<SFTPWrapper>((resolve, reject) => {
      const client = new Client();
      let presented: string | undefined;
      const lost = () => {
        if (this.client === client) {
          this.client = undefined;
          this.sftp = undefined;
        }
      };
      client.on('error', (error: Error) => {
        lost();
        const reason =
          pinned && presented !== undefined && presented !== pinned
            ? `the server presented host key ${presented} but hostKey says ${pinned}`
            : error.message;
        reject(
          new Error(`${this.name}: cannot reach ${username}@${host}:${port} over SFTP: ${reason}`, { cause: error }),
        );
      });
      client.on('close', lost);
      client.on('ready', () => {
        client.sftp((error, sftp) => {
          if (error) {
            client.end();
            reject(new Error(`${this.name}: the SFTP session did not start: ${error.message}`, { cause: error }));
            return;
          }
          sftp.on('close', lost);
          this.client = client;
          this.sftp = sftp;
          resolve(sftp);
        });
      });
      client.connect({
        host,
        port,
        username,
        password,
        readyTimeout: 15_000,
        keepaliveInterval: 10_000,
        ...(pinned
          ? {
              hostVerifier: (key: Buffer) => {
                presented = fingerprint(key);
                return presented === pinned;
              },
            }
          : {}),
      });
    });
  }

  private async call<T>(
    run: (sftp: SFTPWrapper, done: (error: Error | null | undefined, value?: T) => void) => void,
  ): Promise<T> {
    const sftp = await this.session();
    return new Promise<T>((resolve, reject) => {
      run(sftp, (error, value) => (error ? reject(error) : resolve(value as T)));
    });
  }

  async list(folder: string): Promise<TransportEntry[]> {
    const entries = await this.call<FileEntryWithStats[]>((sftp, done) => sftp.readdir(folder, done));
    return entries.map((entry) => ({
      name: entry.filename,
      file: entry.attrs.isFile(),
      size: entry.attrs.size,
      mtime: entry.attrs.mtime,
    }));
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.call((sftp, done) => sftp.stat(path, (error) => done(error)));
      return true;
    } catch (error) {
      if (noSuchFile(error)) return false;
      throw error;
    }
  }

  async read(path: string, maxBytes: number): Promise<Buffer | undefined> {
    try {
      const stat = await this.call<{ size: number }>((sftp, done) => sftp.stat(path, done));
      if (stat.size > maxBytes)
        throw new Error(`${path} is ${stat.size} bytes: files over ${maxBytes} bytes are not read`);
      return await this.call<Buffer>((sftp, done) => sftp.readFile(path, done));
    } catch (error) {
      if (noSuchFile(error)) return undefined;
      throw error;
    }
  }

  async write(path: string, bytes: Buffer): Promise<void> {
    await this.call((sftp, done) => sftp.writeFile(path, bytes, { mode: 0o644 }, (error) => done(error)));
  }

  async rename(from: string, to: string): Promise<void> {
    // SFTP's rename fails when the target exists (OpenSSH's does), which is the rule.
    await this.call((sftp, done) => sftp.rename(from, to, (error) => done(error)));
  }

  async remove(path: string): Promise<boolean> {
    try {
      await this.call((sftp, done) => sftp.unlink(path, (error) => done(error)));
      return true;
    } catch (error) {
      if (noSuchFile(error)) return false;
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    this.sftp = undefined;
    if (!client) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      client.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      client.end();
    });
  }
}

/** Files on an SFTP server (docs/legacy.md): the shared rules over SSH. */
export class SftpFiles extends BatchFiles<SftpDependency> {
  /** `onRecord` receives `{ dependency, operation: '<folder>', status: '<record type>' }` for each record dropped or checked. */
  static async connect(
    name: string,
    dependency: SftpDependency,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
  ): Promise<SftpFiles> {
    const formats = await loadFolderFormats(name, dependency);
    const transport = new SftpTransport(name, dependency);
    const files = new SftpFiles(name, dependency, formats, guard, onRecord, transport);
    await transport.open();
    return files;
  }
}
