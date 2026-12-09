/**
 * An SFTP server in this process, for tests (no Docker): ssh2's Server with an in-memory file system on 127.0.0.1.
 * It behaves like OpenSSH's internal-sftp where it matters to SftpFiles: a plain rename onto an existing name fails,
 * a missing name answers "no such file", directories are listed with their files' sizes and times. `events` records
 * every operation in order, so a test can prove what a client did (a temporary name written, then renamed).
 */
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Server, utils, type Attributes, type Connection, type FileEntry, type SFTPWrapper } from './sftp-ssh2.ts';

const { STATUS_CODE, OPEN_MODE } = utils.sftp;

export interface MemoryFile {
  data: Buffer;
  /** Seconds since the epoch, as SFTP reports it. */
  mtime: number;
}

export interface MemorySftp {
  port: number;
  host: string;
  user: string;
  password: string;
  url: string;
  /** The server's host key as OpenSSH prints it: `SHA256:<base64>`. */
  hostKey: string;
  /** Path relative to the user's home ('outbound/a.txt') -> file. Tests write into it to play "the service". */
  files: Map<string, MemoryFile>;
  dirs: Set<string>;
  events: string[];
  /** Fault injection: while true, every WRITE answers with a failure (after the file was created by OPEN). */
  failWrites: boolean;
  /** Successful logins so far. */
  logins: number;
  /** Ends every open connection (the server stays up): the client must connect again for its next request. */
  dropConnections(): void;
  close(): Promise<void>;
}

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export async function startMemorySftp(
  options: { user?: string; password?: string; folders?: string[] } = {},
): Promise<MemorySftp> {
  const user = options.user ?? 'vgate';
  const password = options.password ?? 'p@ss:w/rd';
  const home = `/home/${user}`;
  const files = new Map<string, MemoryFile>();
  const dirs = new Set<string>(['']);
  const events: string[] = [];
  for (const folder of options.folders ?? []) dirs.add(folder);
  let logins = 0;
  const clients = new Set<Connection>();

  const relative = (path: string): string => {
    let rel = path === home ? '' : path.startsWith(`${home}/`) ? path.slice(home.length + 1) : path.replace(/^\/+/, '');
    rel = rel.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    return rel === '.' ? '' : rel;
  };
  const dirname = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
  const attrsOf = (mode: number, size: number, mtime: number): Attributes => ({
    mode,
    uid: 1000,
    gid: 1000,
    size,
    atime: mtime,
    mtime,
  });
  const statOf = (rel: string): Attributes | undefined => {
    if (dirs.has(rel)) return attrsOf(S_IFDIR | 0o755, 0, Math.floor(Date.now() / 1000));
    const file = files.get(rel);
    return file ? attrsOf(S_IFREG | 0o644, file.data.length, file.mtime) : undefined;
  };
  const entries = (dir: string): FileEntry[] => {
    const out: FileEntry[] = [];
    for (const [rel, file] of files)
      if (dirname(rel) === dir) {
        const name = rel.slice(dir === '' ? 0 : dir.length + 1);
        out.push({
          filename: name,
          longname: `-rw-r--r-- 1 ${user} users ${file.data.length} Dec  7 12:00 ${name}`,
          attrs: statOf(rel)!,
        });
      }
    for (const rel of dirs)
      if (rel !== '' && dirname(rel) === dir) {
        const name = rel.slice(dir === '' ? 0 : dir.length + 1);
        out.push({
          filename: name,
          longname: `drwxr-xr-x 1 ${user} users 0 Dec  7 12:00 ${name}`,
          attrs: statOf(rel)!,
        });
      }
    return out;
  };

  const serveSftp = (sftp: SFTPWrapper): void => {
    const handles = new Map<string, { path: string; write: boolean; dir?: FileEntry[]; sent?: boolean }>();
    let next = 0;
    const open = (state: { path: string; write: boolean; dir?: FileEntry[] }): Buffer => {
      const id = String(next++);
      handles.set(id, state);
      return Buffer.from(id);
    };
    const handleOf = (reqId: number, handle: Buffer) => {
      const state = handles.get(handle.toString());
      if (!state) sftp.status(reqId, STATUS_CODE.FAILURE, 'bad handle');
      return state;
    };
    sftp.on('REALPATH', (reqId, path) => {
      const rel = relative(path);
      const full = rel === '' ? home : `${home}/${rel}`;
      sftp.name(reqId, [{ filename: full, longname: full, attrs: attrsOf(S_IFDIR | 0o755, 0, 0) }]);
    });
    const stat = (reqId: number, path: string) => {
      const attrs = statOf(relative(path));
      if (attrs) sftp.attrs(reqId, attrs);
      else sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
    };
    sftp.on('STAT', stat);
    sftp.on('LSTAT', stat);
    sftp.on('OPENDIR', (reqId, path) => {
      const rel = relative(path);
      events.push(`OPENDIR ${rel}`);
      if (!dirs.has(rel)) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
      sftp.handle(reqId, open({ path: rel, write: false, dir: entries(rel) }));
    });
    sftp.on('READDIR', (reqId, handle) => {
      const state = handleOf(reqId, handle);
      if (!state) return;
      if (state.sent || !state.dir) return sftp.status(reqId, STATUS_CODE.EOF);
      state.sent = true;
      if (state.dir.length === 0) return sftp.status(reqId, STATUS_CODE.EOF);
      sftp.name(reqId, state.dir);
    });
    sftp.on('OPEN', (reqId, path, flags) => {
      const rel = relative(path);
      const write = (flags & OPEN_MODE.WRITE) !== 0;
      events.push(`OPEN ${rel} ${write ? 'write' : 'read'}`);
      const exists = files.has(rel);
      if (!write) {
        if (!exists) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
      } else {
        if (!dirs.has(dirname(rel))) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
        if (exists && (flags & OPEN_MODE.EXCL) !== 0) return sftp.status(reqId, STATUS_CODE.FAILURE, 'file exists');
        if (!exists && (flags & OPEN_MODE.CREAT) === 0) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
        if (!exists || (flags & OPEN_MODE.TRUNC) !== 0)
          files.set(rel, { data: Buffer.alloc(0), mtime: Math.floor(Date.now() / 1000) });
      }
      sftp.handle(reqId, open({ path: rel, write }));
    });
    sftp.on('WRITE', (reqId, handle, offset, data) => {
      const state = handleOf(reqId, handle);
      if (!state) return;
      const file = files.get(state.path);
      if (!file || !state.write || result.failWrites) return sftp.status(reqId, STATUS_CODE.FAILURE, 'disk full');
      events.push(`WRITE ${state.path} ${data.length}`);
      const grown = Buffer.alloc(Math.max(file.data.length, offset + data.length));
      file.data.copy(grown);
      data.copy(grown, offset);
      file.data = grown;
      file.mtime = Math.floor(Date.now() / 1000);
      sftp.status(reqId, STATUS_CODE.OK);
    });
    sftp.on('READ', (reqId, handle, offset, length) => {
      const state = handleOf(reqId, handle);
      if (!state) return;
      const file = files.get(state.path);
      if (!file) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
      if (offset >= file.data.length) return sftp.status(reqId, STATUS_CODE.EOF);
      sftp.data(reqId, file.data.subarray(offset, offset + length));
    });
    sftp.on('FSTAT', (reqId, handle) => {
      const state = handleOf(reqId, handle);
      if (!state) return;
      const attrs = statOf(state.path);
      if (attrs) sftp.attrs(reqId, attrs);
      else sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
    });
    sftp.on('FSETSTAT', (reqId) => sftp.status(reqId, STATUS_CODE.OK));
    sftp.on('SETSTAT', (reqId) => sftp.status(reqId, STATUS_CODE.OK));
    sftp.on('CLOSE', (reqId, handle) => {
      handles.delete(handle.toString());
      sftp.status(reqId, STATUS_CODE.OK);
    });
    sftp.on('REMOVE', (reqId, path) => {
      const rel = relative(path);
      events.push(`REMOVE ${rel}`);
      sftp.status(reqId, files.delete(rel) ? STATUS_CODE.OK : STATUS_CODE.NO_SUCH_FILE);
    });
    sftp.on('RENAME', (reqId, from, to) => {
      const source = relative(from);
      const target = relative(to);
      events.push(`RENAME ${source} ${target}`);
      const file = files.get(source);
      if (!file) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
      if (files.has(target) || dirs.has(target)) return sftp.status(reqId, STATUS_CODE.FAILURE, 'target exists');
      if (!dirs.has(dirname(target))) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
      files.delete(source);
      files.set(target, file);
      sftp.status(reqId, STATUS_CODE.OK);
    });
    sftp.on('MKDIR', (reqId, path) => {
      const rel = relative(path);
      events.push(`MKDIR ${rel}`);
      if (dirs.has(rel) || files.has(rel)) return sftp.status(reqId, STATUS_CODE.FAILURE, 'exists');
      dirs.add(rel);
      sftp.status(reqId, STATUS_CODE.OK);
    });
  };

  // ssh2 (1.17) writes an ed25519 key it cannot read back about once in 270 (measured: 73 of 20 000 "Malformed OpenSSH
  // private key"), so a key is made again until it parses; ten failures in a row would be another fault.
  let key = '';
  let parsed: ReturnType<typeof utils.parseKey> = new Error('no host key made');
  for (let attempt = 0; attempt < 10 && parsed instanceof Error; attempt++) {
    key = utils.generateKeyPairSync('ed25519').private;
    parsed = utils.parseKey(key);
  }
  if (parsed instanceof Error) throw parsed;
  const hostKey = `SHA256:${createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
  const server = new Server({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('error', () => undefined);
    client.on('ready', () => {
      logins += 1;
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => serveSftp(acceptSftp()));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const result: MemorySftp = {
    port,
    host: '127.0.0.1',
    user,
    password,
    url: `sftp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}`,
    hostKey,
    failWrites: false,
    files,
    dirs,
    events,
    get logins() {
      return logins;
    },
    dropConnections: () => {
      for (const client of clients) client.end();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.end();
        server.close(() => resolve());
      }),
  };
  return result;
}
