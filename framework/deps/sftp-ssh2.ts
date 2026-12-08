/**
 * ssh2 is a CommonJS package whose `utils` export Node's ESM loader cannot see by name, so it is taken as the default
 * export (module.exports) once here (types still come from @types/ssh2). A static import, not createRequire: the
 * standalone binary's bundler (bun build --compile) follows only static imports, and the binary runs drift and record.
 */
import ssh2 from 'ssh2';

export const { Client, Server, utils } = ssh2;
export type Client = InstanceType<typeof ssh2.Client>;
export type { Attributes, Connection, FileEntry, FileEntryWithStats, SFTPWrapper } from 'ssh2';
