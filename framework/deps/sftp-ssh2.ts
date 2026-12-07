/**
 * ssh2 is a CommonJS package whose `utils` export Node's ESM loader cannot see by name, so it is loaded the CommonJS
 * way once here (types still come from @types/ssh2).
 */
import { createRequire } from 'node:module';

const ssh2 = createRequire(import.meta.url)('ssh2') as typeof import('ssh2');

export const { Client, Server, utils } = ssh2;
export type Client = InstanceType<typeof ssh2.Client>;
export type { Attributes, Connection, FileEntry, FileEntryWithStats, SFTPWrapper } from 'ssh2';
