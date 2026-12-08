/**
 * FTP and explicit FTPS as a transport for the batch-file rules (batch-files.ts, docs/legacy.md "SFTP, FTP and batch
 * files"): this file only moves bytes. Folders, formats, directions, atomic drops and cleanup are the shared
 * `BatchFiles`, the same for SFTP (sftp.ts).
 *
 * - One control connection, used by one command at a time (FTP has no multiplexing): concurrent calls queue. It is
 *   opened on first use and again after the server closed it.
 * - Data connections are passive, and only the PORT of the server's answer is used: the host is always the control
 *   connection's (a server that points the data connection elsewhere cannot make the helper connect to a third
 *   party). `passivePorts` maps a port the server announces to the one that reaches it from here, which is how a
 *   server inside a sealed environment is reached through the edge, whose published ports differ from the server's.
 * - `ftps://` is explicit FTPS (`AUTH TLS` before the user and password are sent) and always checks the server's
 *   certificate: against `ca` when given (the pinned, self-signed certificate of a disposable environment), against
 *   the platform's roots otherwise. Nothing turns checking off, for this connection or for the process.
 * - A plain `ftp://` connection sends the password in the clear, so it is accepted only to loopback (the sealed
 *   environment's server); any other host must use `ftps://`.
 * - The password never appears in an error: it is not in any message the helper writes and is scrubbed from the ones
 *   the server or the socket supply.
 */
import { isIP } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { Client, FTPError, type FTPContext, type FTPResponse } from 'basic-ftp';
import { connectForPassiveTransfer } from 'basic-ftp/dist/transfer.js';
import type { DependencyGuard } from '../http/write-guard.ts';
import { BatchFiles, isLoopback, loadFolderFormats, type FileTransport, type TransportEntry } from './batch-files.ts';
import { parsePassivePorts, type FtpDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';

const CONTROL_TIMEOUT_MS = 30_000;

interface FtpTarget {
  host: string;
  port: number;
  username: string;
  password: string;
  secure: boolean;
}

function target(url: string): FtpTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // No `cause`: the TypeError carries the whole url as `input`, password included, and logs print it.
    throw new Error('the ftp url is not a URL (ftp://user:password@host:port or ftps://...)');
  }
  if (parsed.protocol !== 'ftp:' && parsed.protocol !== 'ftps:')
    throw new Error(`the ftp url must start with ftp:// or ftps:// (got ${parsed.protocol}//)`);
  if (parsed.pathname !== '' && parsed.pathname !== '/')
    throw new Error("the ftp url has a path: name folders under `folders`, relative to the user's home");
  if (!parsed.username) throw new Error('the ftp url has no user (ftp://user:password@host:port)');
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port ? Number(parsed.port) : 21,
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    secure: parsed.protocol === 'ftps:',
  };
}

/** `text` with the password, in the forms it could be echoed in, replaced. */
function scrub(text: string, password: string): string {
  let out = text;
  for (const secret of new Set([password, encodeURIComponent(password)]))
    if (secret !== '') out = out.split(secret).join('***');
  return out;
}

/** The port of a `229 Entering Extended Passive Mode (|||6446|)` answer. */
function epsvPort(message: string): number {
  const match = /[|!]{3}(\d{1,5})[|!]/.exec(message);
  const port = match ? Number(match[1]) : 0;
  if (!(port >= 1 && port <= 65535)) throw new Error(`cannot read the port of the server's EPSV answer: ${message}`);
  return port;
}

/** The port of a `227 Entering Passive Mode (h1,h2,h3,h4,p1,p2)` answer; the host in it is never used. */
function pasvPort(message: string): number {
  const match = /(?<![-\d])\d{1,3},\d{1,3},\d{1,3},\d{1,3},(\d{1,3}),(\d{1,3})/.exec(message);
  if (!match) throw new Error(`cannot read the port of the server's PASV answer: ${message}`);
  return (Number(match[1]) & 255) * 256 + (Number(match[2]) & 255);
}

const dirnameOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.');
const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** One control connection, opened on first use and again after it was lost; one command at a time. */
class FtpTransport implements FileTransport {
  private client?: Client;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly address: FtpTarget;
  private readonly passive: Map<number, number>;

  constructor(
    private readonly name: string,
    private readonly dependency: FtpDependency,
  ) {
    this.address = target(dependency.url);
    if (!this.address.secure) {
      if (dependency.ca !== undefined)
        throw new Error(`${name}: ca needs an ftps:// url: a certificate is not checked on a plain ftp:// connection`);
      if (!isLoopback(this.address.host))
        throw new Error(
          `${name}: ${this.address.host} is not a loopback address and ftp:// sends the password in the clear: use ftps:// (explicit FTPS), with ca: to pin a self-signed certificate`,
        );
    }
    try {
      this.passive = parsePassivePorts(dependency.passivePorts ?? '');
    } catch (error) {
      throw new Error(`${name}: ${(error as Error).message}`, { cause: error });
    }
  }

  get connected(): boolean {
    return this.client !== undefined && !this.client.closed;
  }

  open(): Promise<void> {
    return this.run(() => Promise.resolve());
  }

  /** The data connection of every transfer: passive, to the control connection's host, on the port the map says. */
  private prepareTransfer = async (ftp: FTPContext): Promise<FTPResponse> => {
    let response: FTPResponse;
    let announced: number;
    try {
      response = await ftp.request('EPSV');
      announced = epsvPort(response.message);
    } catch (error) {
      // A server without EPSV answers 500/501/502; anything else (a lost connection) is not the server's "no".
      if (!(error instanceof FTPError)) throw error;
      response = await ftp.request('PASV');
      announced = pasvPort(response.message);
    }
    const host = ftp.socket.remoteAddress;
    if (host === undefined) throw new Error(`${this.name}: the control connection is closed`);
    // With a map, it is the whole list of ports the server may send us to: any other is refused, so a server cannot
    // make the helper connect to an arbitrary port of the control host (a database, an agent) and stream into it.
    if (this.passive.size > 0 && !this.passive.has(announced))
      throw new Error(
        `${this.name}: the server announced passive port ${announced}, which is not in passivePorts (${[...this.passive.keys()].join(', ')}): not connecting to it`,
      );
    const mapped = this.passive.get(announced);
    try {
      await connectForPassiveTransfer(host, mapped ?? announced, ftp);
    } catch (error) {
      if (mapped === undefined && isLoopback(this.address.host))
        throw new Error(
          `${(error as Error).message} (the server announced passive port ${announced}: if the server is in a sealed environment the edge publishes it on another port; set passivePorts: '{<name>.passivePorts}')`,
          { cause: error },
        );
      throw error;
    }
    return response;
  };

  private async connect(): Promise<Client> {
    const { host, port, username, password, secure } = this.address;
    const client = new Client(CONTROL_TIMEOUT_MS);
    client.prepareTransfer = this.prepareTransfer;
    try {
      await client.access({
        host,
        port,
        user: username,
        password,
        secure,
        ...(secure
          ? {
              secureOptions: {
                minVersion: 'TLSv1.2' as const,
                ...(this.dependency.ca !== undefined ? { ca: this.dependency.ca } : {}),
                // The name the certificate is checked for, also on the data connections (which connect to the
                // address the name resolved to); an IP address is checked as an IP address, with no name.
                ...(isIP(host) ? {} : { servername: host }),
              },
            }
          : {}),
      });
    } catch (error) {
      client.close();
      // No `cause`: the original error is not kept, so nothing that carried the password can be printed from it.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `${this.name}: cannot reach ${username}@${host}:${port} over ${secure ? 'FTPS' : 'FTP'}: ${scrub((error as Error).message, password)}`,
      );
    }
    return client;
  }

  /** Runs one operation on the connection, after the ones before it; reconnects when the server closed it. */
  private run<T>(operation: (client: Client) => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.closed) throw new Error(`${this.name}: the FTP connection is closed`);
      if (!this.client || this.client.closed) {
        this.client?.close();
        this.client = undefined;
        const client = await this.connect();
        if (this.closed) {
          client.close();
          throw new Error(`${this.name}: the FTP connection is closed`);
        }
        this.client = client;
      }
      try {
        return await operation(this.client);
      } catch (error) {
        throw this.safe(error);
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The same error with the password scrubbed out of its message. */
  private safe(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    const message = scrub(error.message, this.address.password);
    if (message === error.message) return error;
    const copy = new Error(message);
    copy.name = error.name;
    return copy;
  }

  private async existsWith(client: Client, path: string): Promise<boolean> {
    // Compared without regard to case: a case-insensitive server (IIS, Windows) treats `A.csv` as the file `a.csv`
    // would replace. A case-sensitive server may have both, and refusing the second is the safe side.
    const base = basenameOf(path).toLowerCase();
    return (await client.list(dirnameOf(path))).some((entry) => entry.name.toLowerCase() === base);
  }

  list(folder: string): Promise<TransportEntry[]> {
    return this.run(async (client) =>
      (await client.list(folder)).map((entry) => ({
        name: entry.name,
        file: entry.isFile,
        size: entry.size,
        // MLSD gives the time to the second; a server limited to LIST gives a human-readable string. Either way it is
        // only compared for equality, together with the size, between two polls.
        mtime: entry.modifiedAt?.toISOString() ?? entry.rawModifiedAt,
      })),
    );
  }

  exists(path: string): Promise<boolean> {
    return this.run((client) => this.existsWith(client, path));
  }

  read(path: string, maxBytes: number): Promise<Buffer | undefined> {
    return this.run(async (client) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          total += chunk.length;
          if (total > maxBytes)
            return done(new Error(`${path} is over ${maxBytes} bytes: files that large are not read`));
          chunks.push(chunk);
          done();
        },
      });
      try {
        await client.downloadTo(sink, path);
      } catch (error) {
        // 550 is FTP's "not found" and also its "not allowed": only a file that is not there is `undefined`.
        if (error instanceof FTPError && error.code === 550 && !(await this.existsWith(client, path))) return undefined;
        throw error;
      }
      return Buffer.concat(chunks);
    });
  }

  write(path: string, bytes: Buffer): Promise<void> {
    return this.run(async (client) => {
      const source = new PassThrough();
      source.end(bytes);
      await client.uploadFrom(source, path);
    });
  }

  rename(from: string, to: string): Promise<void> {
    return this.run(async (client) => {
      // FTP's RNTO replaces an existing file on most servers; a drop never overwrites, so the target is looked at first.
      // (Between this look and the rename another writer could still create it: in a folder without `direction` the
      // service may write the same name, which is why docs/legacy.md asks for a direction on every folder.)
      if (await this.existsWith(client, to)) throw new Error(`${to} already exists`);
      await client.rename(from, to);
    });
  }

  remove(path: string): Promise<boolean> {
    return this.run(async (client) => {
      try {
        await client.remove(path);
        return true;
      } catch (error) {
        if (error instanceof FTPError && error.code === 550 && !(await this.existsWith(client, path))) return false;
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    // Behind whatever is still running, so a transfer is not cut in half.
    await this.queue;
    this.client?.close();
    this.client = undefined;
  }
}

/** Files on an FTP or explicit FTPS server (docs/legacy.md): the shared rules over FTP. */
export class FtpFiles extends BatchFiles<FtpDependency> {
  /** `onRecord` receives `{ dependency, operation: '<folder>', status: '<record type>' }` for each record dropped or checked. */
  static async connect(
    name: string,
    dependency: FtpDependency,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
  ): Promise<FtpFiles> {
    const formats = await loadFolderFormats(name, dependency);
    const transport = new FtpTransport(name, dependency);
    const files = new FtpFiles(name, dependency, formats, guard, onRecord, transport);
    await transport.open();
    return files;
  }
}
