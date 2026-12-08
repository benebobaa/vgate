/**
 * An FTP server in this process, for tests (no Docker): an in-memory file system on 127.0.0.1 that speaks the part of
 * FTP a client needs for drop folders, behaves like real servers where it matters to the helper, and lets a test
 * play "the service" by writing into `files`:
 *
 * - Passive mode like a server behind a proxy: the data ports it ANNOUNCES (`40001`, `40002`, ...) are not the ones it
 *   listens on, so a client that does not map them cannot connect. PASV announces an address that is not the server's
 *   (10.9.8.7): a client must use the control connection's host.
 * - RNTO onto an existing name REPLACES it, as most servers do, so a helper that wants "never overwrite" must check.
 * - Optional explicit FTPS (`AUTH TLS`, `PROT P`) with the certificate it is given, optionally REQUIRED (plain USER is
 *   refused until AUTH TLS), and without MLSD when asked, so listings come as Unix `LIST` text.
 * - `events` records every operation in order (`STOR`, `RENAME`, `REMOVE`), so a test can prove what a client did.
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';

export interface MemoryFtpFile {
  data: Buffer;
  mtime: Date;
}

export interface MemoryFtpOptions {
  user?: string;
  password?: string;
  folders?: string[];
  /** Certificate and key (PEM) for explicit FTPS; without them the server has no TLS. */
  tls?: { certificate: string; privateKey: string };
  /** With `tls`: USER is refused until the client has sent AUTH TLS. */
  requireTls?: boolean;
  /** Answer FEAT without MLST, so a client lists with LIST. Default: MLSD is offered. */
  noMlsd?: boolean;
  /** RNTO replaces a file whose name differs only in case, as IIS and Windows servers do. */
  caseInsensitive?: boolean;
  /** The certificate for DATA connections, when it is not the control connection's (a data endpoint that is not the server). */
  dataTls?: { certificate: string; privateKey: string };
  /** Answer EPSV with 500, so a client falls back to PASV. */
  noEpsv?: boolean;
  /** A refused login quotes the password it was sent, as a careless server's message might. */
  echoPassword?: boolean;
  /** The first announced passive port; ten are announced from here. */
  announceFrom?: number;
}

export interface MemoryFtp {
  host: string;
  port: number;
  user: string;
  password: string;
  /** `ftp://user:password@host:port` (`ftps://` when the server has TLS), credentials URL-encoded. */
  url: string;
  /** `announced=listening,...`: the `passivePorts` that reach this server. */
  passivePorts: string;
  /** Path relative to the root ('outbound/a.txt') -> file. Tests write into it to play "the service". */
  files: Map<string, MemoryFtpFile>;
  dirs: Set<string>;
  events: string[];
  /** Every command line a client sent, with PASS masked. */
  commands: string[];
  /** Successful logins so far. */
  logins: number;
  /** Paths that exist but may not be read or removed: RETR and DELE answer 550, as for a missing file. */
  denied: Set<string>;
  /** While true, STOR answers 451 after the file was created (a transfer that failed half way). */
  failWrites: boolean;
  /** Ends every open control connection (the server stays up). */
  dropConnections(): void;
  close(): Promise<void>;
}

const POOL = 10;

const stamp = (date: Date): string => date.toISOString().replace(/[-:T]/g, '').slice(0, 14);

export async function startMemoryFtp(options: MemoryFtpOptions = {}): Promise<MemoryFtp> {
  const user = options.user ?? 'vgate';
  const password = options.password ?? 'p@ss:w/rd';
  const announceFrom = options.announceFrom ?? 40001;
  const files = new Map<string, MemoryFtpFile>();
  const dirs = new Set<string>(['']);
  for (const folder of options.folders ?? []) dirs.add(folder);
  const events: string[] = [];
  const commands: string[] = [];
  const controls = new Set<Socket>();
  const context = options.tls
    ? createSecureContext({ key: options.tls.privateKey, cert: options.tls.certificate })
    : undefined;
  // The data connections resume the control connection's TLS session, which only the context that made it can do:
  // the same certificate, so the same context, unless the test asks for another one.
  const dataContext =
    options.dataTls && options.dataTls.certificate !== options.tls?.certificate
      ? createSecureContext({ key: options.dataTls.privateKey, cert: options.dataTls.certificate })
      : context;
  const denied = new Set<string>();
  let logins = 0;

  // The pool of data listeners: slot i is announced as announceFrom + i and listens on its own port.
  interface Slot {
    server: Server;
    port: number;
    claim?: { tls: boolean; ready: (socket: Socket) => void };
  }
  const slots: Slot[] = [];
  for (let i = 0; i < POOL; i++) {
    const slot: Slot = { server: createServer(), port: 0 };
    slot.server.on('connection', (socket) => {
      const claim = slot.claim;
      if (!claim) return void socket.destroy();
      slot.claim = undefined;
      claim.ready(
        claim.tls && dataContext ? new TLSSocket(socket, { isServer: true, secureContext: dataContext }) : socket,
      );
    });
    await new Promise<void>((resolve) => slot.server.listen(0, '127.0.0.1', resolve));
    slot.port = (slot.server.address() as AddressInfo).port;
    slots.push(slot);
  }

  const relative = (path: string): string => path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/^\.$/, '');
  const dirname = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
  const inDir = (dir: string): Array<[string, MemoryFtpFile]> =>
    [...files]
      .filter(([rel]) => dirname(rel) === dir)
      .map(([rel, file]) => [rel.slice(dir ? dir.length + 1 : 0), file]);

  const control = createServer((raw) => {
    controls.add(raw);
    raw.on('close', () => controls.delete(raw));
    raw.on('error', () => undefined);
    let socket: Socket = raw;
    let authenticated = false;
    let secured = false;
    let userOk = false;
    let protect = false;
    let renaming: string | undefined;
    let pending: { index: number; data: Promise<Socket> } | undefined;
    const reply = (text: string): void => void socket.write(`${text}\r\n`);

    const listen = (): { index: number; announced: number } => {
      const index = slots.findIndex((slot) => !slot.claim);
      if (index < 0) throw new Error('no free passive port');
      const data = new Promise<Socket>((ready) => {
        slots[index].claim = { tls: protect, ready };
      });
      pending = { index, data };
      return { index, announced: announceFrom + index };
    };
    const takeData = async (): Promise<Socket> => {
      if (!pending) throw new Error('no data connection prepared');
      const { data } = pending;
      pending = undefined;
      return data;
    };
    const send = async (head: string, body: Buffer): Promise<void> => {
      const data = await takeData();
      reply(head);
      data.on('error', () => undefined);
      await new Promise<void>((resolve) => data.end(body, resolve));
      reply('226 Transfer complete');
    };
    const entries = (dir: string): string | undefined => {
      if (!dirs.has(dir)) return undefined;
      return inDir(dir)
        .map(([name, file]) =>
          options.noMlsd
            ? `-rw-r--r-- 1 ftp ftp ${file.data.length} ${file.mtime.toUTCString().slice(8, 11)} ${file.mtime.toUTCString().slice(5, 7)} 12:00 ${name}`
            : `type=file;size=${file.data.length};modify=${stamp(file.mtime)}; ${name}`,
        )
        .concat(
          [...dirs]
            .filter((d) => d !== '' && dirname(d) === dir)
            .map((d) =>
              options.noMlsd
                ? `drwxr-xr-x 1 ftp ftp 0 Dec 08 12:00 ${d.slice(dir ? dir.length + 1 : 0)}`
                : `type=dir;modify=${stamp(new Date())}; ${d.slice(dir ? dir.length + 1 : 0)}`,
            ),
        )
        .join('\r\n');
    };

    const handle = async (line: string): Promise<void> => {
      const space = line.indexOf(' ');
      const command = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const argument = space < 0 ? '' : line.slice(space + 1);
      commands.push(command === 'PASS' ? 'PASS ***' : line);
      const gate =
        !authenticated && !['USER', 'PASS', 'AUTH', 'FEAT', 'OPTS', 'QUIT', 'PBSZ', 'PROT', 'SYST'].includes(command);
      if (gate) return reply('530 Please login with USER and PASS');
      switch (command) {
        case 'AUTH':
          if (!context || argument.toUpperCase() !== 'TLS') return reply('504 Unsupported');
          reply('234 Proceed with negotiation');
          raw.removeAllListeners('data');
          socket = new TLSSocket(raw, { isServer: true, secureContext: context });
          socket.on('error', () => undefined);
          socket.on('data', onData);
          secured = true;
          return;
        case 'USER':
          if (options.requireTls && !secured) return reply('534 Policy requires TLS: send AUTH TLS first');
          userOk = argument === user;
          return reply('331 Password required');
        case 'PASS':
          if (userOk && argument === password) {
            authenticated = true;
            logins++;
            return reply('230 Logged in');
          }
          return reply(options.echoPassword ? `530 Login incorrect for password ${argument}` : '530 Login incorrect');
        case 'SYST':
          return reply('215 UNIX Type: L8');
        case 'FEAT':
          return void socket.write(
            `211-Features:\r\n UTF8\r\n${options.noMlsd ? '' : ' MLST type*;size*;modify*;\r\n'} EPSV\r\n${context ? ' AUTH TLS\r\n PBSZ\r\n PROT\r\n' : ''}211 End\r\n`,
          );
        case 'OPTS':
        case 'TYPE':
        case 'STRU':
        case 'MODE':
        case 'NOOP':
        case 'PBSZ':
          return reply('200 OK');
        case 'PROT':
          protect = argument.toUpperCase() === 'P';
          return reply('200 OK');
        case 'PWD':
          return reply('257 "/" is the current directory');
        case 'CWD':
          return reply(dirs.has(relative(argument)) ? '250 OK' : '550 No such directory');
        case 'EPSV': {
          if (options.noEpsv) return reply('500 EPSV is not supported');
          return reply(`229 Entering Extended Passive Mode (|||${listen().announced}|)`);
        }
        case 'PASV': {
          const { announced } = listen();
          return reply(`227 Entering Passive Mode (10,9,8,7,${announced >> 8},${announced & 255})`);
        }
        case 'MLSD':
        case 'LIST': {
          const listing = entries(relative(argument));
          if (listing === undefined) {
            pending = undefined;
            return reply('550 No such directory');
          }
          return send('150 Here comes the listing', Buffer.from(listing ? `${listing}\r\n` : ''));
        }
        case 'SIZE': {
          const file = files.get(relative(argument));
          return reply(file ? `213 ${file.data.length}` : '550 No such file');
        }
        case 'RETR': {
          const file = files.get(relative(argument));
          if (!file || denied.has(relative(argument))) {
            pending = undefined;
            return reply(file ? '550 Permission denied' : '550 No such file');
          }
          events.push(`RETR ${relative(argument)}`);
          return send('150 Opening data connection', file.data);
        }
        case 'STOR': {
          const path = relative(argument);
          if (!dirs.has(dirname(path))) {
            pending = undefined;
            return reply('550 No such directory');
          }
          const data = await takeData();
          events.push(`STOR ${path}`);
          reply('150 Ready');
          const chunks: Buffer[] = [];
          data.on('data', (chunk: Buffer) => chunks.push(chunk));
          data.on('error', () => undefined);
          await new Promise<void>((resolve) => data.on('close', () => resolve()));
          files.set(path, { data: Buffer.concat(chunks), mtime: new Date() });
          return reply(memory.failWrites ? '451 Local error in processing' : '226 Transfer complete');
        }
        case 'RNFR':
          if (!files.has(relative(argument))) return reply('550 No such file');
          renaming = relative(argument);
          return reply('350 Ready for RNTO');
        case 'RNTO': {
          const from = renaming;
          renaming = undefined;
          const source = from ? files.get(from) : undefined;
          if (!from || !source) return reply('503 RNFR first');
          // Replaces what is there: the usual FTP behaviour the helper must not rely on.
          files.delete(from);
          if (options.caseInsensitive)
            for (const key of [...files.keys()])
              if (key.toLowerCase() === relative(argument).toLowerCase()) files.delete(key);
          files.set(relative(argument), source);
          events.push(`RENAME ${from} ${relative(argument)}`);
          return reply('250 Renamed');
        }
        case 'DELE':
          if (denied.has(relative(argument))) return reply('550 Permission denied');
          if (!files.delete(relative(argument))) return reply('550 No such file');
          events.push(`REMOVE ${relative(argument)}`);
          return reply('250 Deleted');
        case 'QUIT':
          reply('221 Goodbye');
          return void socket.end();
        default:
          return reply('502 Not implemented');
      }
    };

    let buffered = '';
    let chain: Promise<void> = Promise.resolve();
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        chain = chain.then(() => handle(line)).catch((error: Error) => void reply(`451 ${error.message}`));
      }
    };
    raw.on('data', onData);
    reply('220 memory ftp ready');
  });
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  const port = (control.address() as AddressInfo).port;

  const memory: MemoryFtp = {
    host: '127.0.0.1',
    port,
    user,
    password,
    url: `${options.tls ? 'ftps' : 'ftp'}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}`,
    passivePorts: slots.map((slot, i) => `${announceFrom + i}=${slot.port}`).join(','),
    files,
    dirs,
    events,
    commands,
    denied,
    get logins() {
      return logins;
    },
    failWrites: false,
    dropConnections: () => controls.forEach((socket) => socket.destroy()),
    close: async () => {
      controls.forEach((socket) => socket.destroy());
      await Promise.all(
        [control, ...slots.map((slot) => slot.server)].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
  return memory;
}
