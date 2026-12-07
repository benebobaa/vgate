/**
 * Files on an SFTP server, every file held to its folder's format (docs/legacy.md, "SFTP and batch files").
 *
 * - `drop` puts a file where the service will pick it up. The content is checked against the folder's format first
 *   and REFUSED when it breaks it: a test may not feed the service a file the provider would never send. The file is
 *   uploaded under a hidden temporary name in the same folder and then renamed, so the service never reads half a
 *   file, and it never overwrites a file that is already there.
 * - `expectFile` waits for a file the service wrote, until it is complete (its size and time stay the same across
 *   two polls), and checks it against the format: a file that breaks it is an error listing every reason.
 * - `list`, `read` (checked like `expectFile`) and `remove`. Names are plain file names.
 * - What a test drops and leaves behind is removed when the fixture closes, so it cannot answer the next test.
 *
 * The folder names are the keys of the dependency's `folders`, relative to the user's home. The host key is not
 * verified (the server is a disposable container the environment started); do not point this at a real provider
 * without adding that.
 */
import { createHash, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { encode } from '../batch/encoding.ts';
import { hasControl } from '../batch/values.ts';
import {
  FileRefused,
  loadFormat,
  loadFormatChecked,
  parseFile,
  renderFile,
  type Format,
  type ParsedRecord,
  type RecordInput,
} from '../batch/file.ts';
import { recordTypes, typesPresent } from '../batch/file.ts';
import type { DependencyGuard } from '../http/write-guard.ts';
import type { ProviderRow } from './coverage.ts';
import type { SftpDependency } from './legacy-config.ts';
import { Client, utils, type FileEntryWithStats, type SFTPWrapper } from './sftp-ssh2.ts';
import type { StubRecord } from './stubs.ts';

const { STATUS_CODE } = utils.sftp;

/** A file that was dropped, read or waited for: its name, its bytes and the records its format found in it. */
export interface BatchFile {
  name: string;
  bytes: Buffer;
  records: ParsedRecord[];
}

export interface ExpectFileOptions {
  /** How long to wait for the file to appear and finish (default 10 s). */
  timeoutMs?: number;
  /** How often to look (default 250 ms). */
  pollMs?: number;
}

/** A file larger than this is refused rather than read into memory. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** Why a file name is not a plain name, or undefined. */
export function plainNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || name === '') return 'must be a non-empty string';
  if (name.includes('/') || name.includes('\\')) return 'must be a plain file name, without / or \\';
  if (name.startsWith('.'))
    return 'must not start with "." (hidden names are the temporary ones, and ".." is the parent)';
  if (hasControl(name)) return 'must not contain control characters';
  if (Buffer.byteLength(name) > 255) return 'is longer than 255 bytes';
  return undefined;
}

function assertPlainName(name: unknown, what: string): asserts name is string {
  const problem = plainNameProblem(name);
  if (problem) throw new Error(`${what} ${JSON.stringify(name)} ${problem}`);
}

/** Why a folder (a relative path of plain names) is not usable, or undefined. */
function folderProblem(folder: string): string | undefined {
  if (folder === '' || folder.startsWith('/')) return 'must be a relative path';
  for (const segment of folder.split('/')) {
    const problem = plainNameProblem(segment);
    if (problem) return `has the segment ${JSON.stringify(segment)}, which ${problem}`;
  }
  return undefined;
}

/** `*` and `?` in a string pattern are wildcards within one name; anything else matches itself. */
function matcher(pattern: string | RegExp): (name: string) => boolean {
  if (pattern instanceof RegExp) {
    const plain = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
    return (name) => plain.test(name);
  }
  const source = pattern
    .split(/([*?])/)
    .map((part) => (part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const regex = new RegExp(`^${source}$`);
  return (name) => regex.test(name);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

/** Loopback: where a sealed environment's server is reached, and the only place a host key need not be pinned. */
export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/** OpenSSH's fingerprint of a host key blob: `SHA256:` and the unpadded base64 of its SHA-256. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

const noSuchFile = (error: unknown): boolean =>
  (error as { code?: number } | undefined)?.code === STATUS_CODE.NO_SUCH_FILE;

export class SftpFiles {
  private readonly formats = new Map<string, Format>();
  /** `<folder>/<name>` -> the bytes this instance dropped there, so cleanup only removes what is still its own file. */
  private readonly dropped = new Map<string, Buffer>();
  private client?: Client;
  private sftp?: SFTPWrapper;
  private connecting?: Promise<SFTPWrapper>;
  private closed = false;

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
    const files = new SftpFiles(name, dependency, guard, onRecord);
    await files.loadFormats();
    const { host } = target(dependency.url);
    if (!dependency.hostKey && !isLoopback(host))
      throw new Error(
        `${name}: ${host} is not a loopback address, so its identity must be checked: pin the server's host key with hostKey: SHA256:<base64> (ssh-keygen -lf <host key .pub>)`,
      );
    await files.session();
    return files;
  }

  /** What a log or an assertion message prints for this object: never the dependency, whose url holds the password. */
  [inspect.custom](): string {
    return `SftpFiles { name: ${JSON.stringify(this.name)} }`;
  }

  toJSON(): { name: string } {
    return { name: this.name };
  }

  /** Every folder's format must load and compile, or the fixture fails: a folder without its contract lets anything through. */
  private async loadFormats(): Promise<void> {
    const problems: string[] = [];
    for (const [folder, { format }] of Object.entries(this.dependency.folders)) {
      const problem = folderProblem(folder);
      if (problem) {
        problems.push(`folder ${JSON.stringify(folder)} ${problem}`);
        continue;
      }
      try {
        this.formats.set(folder, await loadFormatChecked(format));
      } catch (error) {
        problems.push(`folder ${folder}: ${(error as Error).message}`);
      }
    }
    if (this.formats.size === 0 && problems.length === 0) problems.push('the sftp dependency lists no folders');
    if (problems.length > 0) throw new Error(`${this.name}: ${problems.join('\n')}`);
  }

  private format(folder: string): Format {
    const format = this.formats.get(folder);
    if (!format)
      throw new Error(
        `${this.name} has no folder ${JSON.stringify(folder)} (folders: ${[...this.formats.keys()].join(', ')})`,
      );
    return format;
  }

  private async session(): Promise<SFTPWrapper> {
    if (this.closed) throw new Error(`${this.name}: the SFTP connection is closed`);
    if (this.sftp) return this.sftp;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private open(): Promise<SFTPWrapper> {
    const { host, port, username, password } = target(this.dependency.url);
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

  private entries(folder: string): Promise<FileEntryWithStats[]> {
    return this.call<FileEntryWithStats[]>((sftp, done) => sftp.readdir(folder, done));
  }

  /** The visible regular files of a folder, with the size and time that tell whether one is still being written. */
  private async files(folder: string): Promise<{ name: string; size: number; mtime: number }[]> {
    return (await this.entries(folder))
      .filter((entry) => entry.attrs.isFile() && !entry.filename.startsWith('.'))
      .map((entry) => ({ name: entry.filename, size: entry.attrs.size, mtime: entry.attrs.mtime }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await this.call((sftp, done) => sftp.stat(path, (error) => done(error)));
      return true;
    } catch (error) {
      if (noSuchFile(error)) return false;
      throw error;
    }
  }

  private async download(path: string): Promise<Buffer | undefined> {
    try {
      const stat = await this.call<{ size: number }>((sftp, done) => sftp.stat(path, done));
      if (stat.size > MAX_FILE_BYTES)
        throw new Error(`${path} is ${stat.size} bytes: files over ${MAX_FILE_BYTES} bytes are not read`);
      return await this.call<Buffer>((sftp, done) => sftp.readFile(path, done));
    } catch (error) {
      if (noSuchFile(error)) return undefined;
      throw error;
    }
  }

  private recordTypes(folder: string, format: Format, records: ParsedRecord[]): void {
    for (const status of typesPresent(format, records))
      this.onRecord({ dependency: this.name, operation: folder, status });
  }

  /** The file as the format reads it, or an error with every reason it breaks the format. */
  private async checked(folder: string, name: string, bytes: Buffer, format: Format): Promise<BatchFile> {
    const { records, errors } = await parseFile(format, bytes);
    if (errors.length > 0) throw new FileRefused(`file ${folder}/${name}`, errors);
    this.recordTypes(folder, format, records);
    return { name, bytes, records };
  }

  /**
   * Puts a file in `folder` for the service to pick up. `content` is the text or bytes of the file, or its records
   * (rendered by the folder's format). Nothing is dropped, and the test fails, when the format refuses it or a file
   * of that name is already there.
   */
  async drop(folder: string, name: string, content: string | Buffer | RecordInput[]): Promise<BatchFile> {
    const format = this.format(folder);
    if (this.dependency.folders[folder]?.direction === 'out')
      throw new Error(
        `${this.name}: refused drop into ${folder}: it is an out folder (the service writes it); a test only checks what the service wrote`,
      );
    this.guard('drop');
    assertPlainName(name, 'file name');
    let bytes: Buffer;
    if (Array.isArray(content)) {
      try {
        bytes = renderFile(format, content);
      } catch (error) {
        if (error instanceof FileRefused)
          throw new FileRefused(`the records for ${folder}/${name} (not dropped)`, error.errors, 'record');
        throw error;
      }
    } else if (typeof content === 'string') {
      const encoded = encode(content, format.encoding);
      if ('error' in encoded)
        throw new FileRefused(`the text for ${folder}/${name} (not dropped)`, [
          { line: 0, reason: `the text ${encoded.error}` },
        ]);
      bytes = encoded.bytes;
    } else bytes = content;
    const { records, errors } = await parseFile(format, bytes);
    if (errors.length > 0) throw new FileRefused(`the file ${folder}/${name} (not dropped)`, errors);

    const path = `${folder}/${name}`;
    const temporary = `${folder}/.vgate-${randomUUID()}.part`;
    try {
      // Inside the try: a write that fails half way has already created the temporary file, which must not stay.
      await this.call((sftp, done) => sftp.writeFile(temporary, bytes, { mode: 0o644 }, (error) => done(error)));
      try {
        await this.call((sftp, done) => sftp.rename(temporary, path, (error) => done(error)));
      } catch (error) {
        if (await this.exists(path))
          throw new Error(`${this.name}: ${path} already exists; drop never overwrites (remove it first)`, {
            cause: error,
          });
        throw error;
      }
    } catch (error) {
      await this.call((sftp, done) => sftp.unlink(temporary, (e) => done(e))).catch(() => undefined);
      throw error;
    }
    this.dropped.set(path, bytes);
    this.recordTypes(folder, format, records);
    return { name, bytes, records };
  }

  /**
   * The one file in `folder` whose name matches `pattern` (a name with `*` and `?` wildcards, or a RegExp), once the
   * service has finished writing it, checked against the folder's format. Two or more matches are an error: the
   * pattern must pick out this test's file.
   */
  async expectFile(
    folder: string,
    pattern: string | RegExp,
    { timeoutMs = 10_000, pollMs = 250 }: ExpectFileOptions = {},
  ): Promise<BatchFile> {
    const format = this.format(folder);
    if (this.dependency.folders[folder]?.direction === 'in')
      throw new Error(
        `${this.name}: refused expectFile in ${folder}: it is an in folder (the service reads it); a test only drops files there`,
      );
    const matches = matcher(pattern);
    const deadline = Date.now() + timeoutMs;
    let previous = new Map<string, string>();
    let sawMatch = false;
    for (;;) {
      const all = await this.files(folder);
      const others = all.map((file) => file.name);
      const found = all.filter((file) => matches(file.name));
      sawMatch ||= found.length > 0;
      const now = new Map(found.map((file) => [file.name, `${file.size}:${file.mtime}`]));
      const stable = found.length > 0 && found.every((file) => previous.get(file.name) === now.get(file.name));
      previous = now;
      if (stable) {
        if (found.length > 1)
          throw new Error(
            `${this.name}: ${found.length} files in ${folder} match ${String(pattern)} (${found.map((f) => f.name).join(', ')}): the pattern must pick out one`,
          );
        const bytes = await this.download(`${folder}/${found[0].name}`);
        if (bytes && bytes.length === found[0].size) return this.checked(folder, found[0].name, bytes, format);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error(
          sawMatch
            ? `${this.name}: ${folder}/ has a file matching ${String(pattern)} but it was still changing (or vanished) after ${timeoutMs} ms`
            : `${this.name}: no file matching ${String(pattern)} appeared in ${folder}/ within ${timeoutMs} ms (it holds: ${others.join(', ') || 'nothing'})`,
        );
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** The names of the files in `folder` (hidden and temporary names left out), sorted. */
  async list(folder: string): Promise<string[]> {
    this.format(folder);
    return (await this.files(folder)).map((file) => file.name);
  }

  /** A file of `folder`, checked against its format like `expectFile` (but not waited for). */
  async read(folder: string, name: string): Promise<BatchFile> {
    const format = this.format(folder);
    assertPlainName(name, 'file name');
    const bytes = await this.download(`${folder}/${name}`);
    if (!bytes) throw new Error(`${this.name}: ${folder}/${name} does not exist`);
    return this.checked(folder, name, bytes, format);
  }

  /** Removes a file; false when there was none. */
  async remove(folder: string, name: string): Promise<boolean> {
    this.guard('remove');
    this.format(folder);
    assertPlainName(name, 'file name');
    const path = `${folder}/${name}`;
    try {
      await this.call((sftp, done) => sftp.unlink(path, (error) => done(error)));
    } catch (error) {
      if (noSuchFile(error)) {
        // Gone already (the service took it): it is no longer ours, whatever shows up under that name later.
        this.dropped.delete(path);
        return false;
      }
      throw error;
    }
    this.dropped.delete(path);
    return true;
  }

  /**
   * Removes the files this instance dropped and the service has not taken: a file is removed only while it still holds
   * exactly the bytes that were dropped, so a file the service wrote under the same name afterwards is left alone.
   * Best effort; skipped where removing is refused.
   */
  async cleanup(): Promise<void> {
    for (const [path, bytes] of [...this.dropped]) {
      this.dropped.delete(path);
      try {
        this.guard('remove');
        const now = await this.download(path);
        if (now?.equals(bytes)) await this.call((sftp, done) => sftp.unlink(path, (error) => done(error)));
      } catch {
        // Refused, or the connection is down: nothing more to do for a file we dropped.
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.sftp) await this.cleanup();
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

/** One row per (folder, record type of its format); a CSV or XML folder has one, `file`. */
export function filesCoverage(name: string, dependency: SftpDependency, records: StubRecord[]): ProviderRow[] {
  return Object.entries(dependency.folders).flatMap(([folder, { format }]) =>
    recordTypes(loadFormat(format)).map((status) => ({
      dependency: name,
      operation: folder,
      status,
      stubbed: records.some((r) => r.dependency === name && r.operation === folder && String(r.status) === status),
    })),
  );
}
