/**
 * `xmllint-wasm`, loaded so that it also works from the compiled binary.
 *
 * The package starts a worker from a file beside itself (`xmllint-node.js`), which reads `xmllint.wasm` beside itself.
 * Inside a binary neither file exists on the user's machine (the bundle only remembers the path they had where it was
 * built), so XSD validation would fail with "Cannot find module". The release build therefore embeds the package's
 * three files (cli/build.ts, `VGATE_XMLLINT`). From a binary they are written once to the cache (`VGATE_HOME`, by
 * default ~/.cache/vgate, as the runtime is) under a directory named by their digest, and the package is loaded from
 * there. From source, the installed package is used as it is.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

type ValidateXML = (typeof import('xmllint-wasm'))['validateXML'];

/** The files the package needs at run time, as the build embeds them: file name -> base64 content. */
export const XMLLINT_FILES = ['index-node.js', 'xmllint-node.js', 'xmllint.wasm'] as const;
export type EmbeddedXmllint = Record<(typeof XMLLINT_FILES)[number], string>;

let loaded: Promise<ValidateXML> | undefined;

/** The package's `validateXML`, from the embedded copy when this is the compiled binary. */
export function xmllint(): Promise<ValidateXML> {
  loaded ??= load();
  return loaded;
}

async function load(): Promise<ValidateXML> {
  const embedded = (globalThis as Record<string, unknown>).VGATE_XMLLINT;
  if (typeof embedded !== 'string') return (await import('xmllint-wasm')).validateXML;
  const dir = materializeXmllint(JSON.parse(embedded) as EmbeddedXmllint);
  return (createRequire(join(dir, 'index-node.js'))('./index-node.js') as { validateXML: ValidateXML }).validateXML;
}

const cacheHome = () => resolve(process.env.VGATE_HOME ?? join(homedir(), '.cache', 'vgate'));

/**
 * Writes the embedded files to `<home>/xmllint-<digest>/` unless a complete copy is already there, and returns that
 * directory. A copy is written to a temporary directory and renamed into place, so a concurrent run sees either no
 * directory or a complete one.
 */
export function materializeXmllint(files: EmbeddedXmllint, home = cacheHome()): string {
  const hash = createHash('sha256');
  for (const name of XMLLINT_FILES) {
    if (typeof files[name] !== 'string') throw new Error(`the embedded xmllint is missing ${name}`);
    hash.update(`${name}\0${files[name]}\0`);
  }
  const dir = join(home, `xmllint-${hash.digest('hex').slice(0, 16)}`);
  const marker = join(dir, '.complete');
  if (existsSync(marker)) return dir;
  mkdirSync(home, { recursive: true });
  const staging = mkdtempSync(join(home, '.xmllint-'));
  try {
    for (const name of XMLLINT_FILES) writeFileSync(join(staging, name), Buffer.from(files[name], 'base64'));
    writeFileSync(join(staging, '.complete'), '');
    try {
      renameSync(staging, dir);
    } catch (error) {
      // Another run put a complete copy there first; anything else is a real failure.
      if (!existsSync(marker)) throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return dir;
}
