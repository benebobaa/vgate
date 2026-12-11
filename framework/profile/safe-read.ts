/**
 * Reading what the app wrote into the profile output directory. The directory is writable by the app, and the app runs
 * the pull request's code, which is untrusted: it can leave a symbolic link named `rec.jfr` that points at a file of the
 * host (an SSH key), or a file of any size. Everything vgate reads from there goes through `readOutput`, which
 * reads only a regular file that is really inside the directory, never follows a link, reads at most `maxBytes`, and
 * says no with a sentence that holds neither the file's content nor its target.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

/** The most a profile file may hold, per kind (docs/resources.md, Profiles): a recording of a short test round is far below. */
export const MAX_BYTES = {
  /** JFR recording (also parseJfr's own limit). */
  jfr: 256 * 1024 * 1024,
  /** A V8 .cpuprofile or .heapprofile, py-spy's output. */
  json: 64 * 1024 * 1024,
} as const;

/** At most this many files of one kind are read from the directory; more is a note. */
export const MAX_FILES = 64;

export type Output = { kind: 'ok'; data: Buffer } | { kind: 'missing' } | { kind: 'refused'; note: string };

/** A file name of the app's choosing, made safe to print: only letters, digits and `._-`, at most 60 characters. */
export const printableName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 60);

/** `dir/name` as the bytes the app wrote, or why not. Never throws, never returns content in a note. */
export function readOutput(dir: string, name: string, maxBytes: number): Output {
  const shown = printableName(name);
  const refuse = (why: string): Output => ({ kind: 'refused', note: `${shown} was not read: ${why}` });
  const file = join(dir, name);
  try {
    let before;
    try {
      before = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      return refuse('it could not be inspected');
    }
    if (before.isSymbolicLink()) return refuse('it is a symbolic link');
    if (!before.isFile()) return refuse('it is not a regular file');
    if (before.nlink > 1) return refuse('it has more than one hard link');
    const root = realpathSync(dir);
    const real = realpathSync(file);
    if (!real.startsWith(root + sep)) return refuse('it resolves outside the profile directory');
    if (before.size > maxBytes) return refuse(`it is ${before.size} bytes, more than the ${maxBytes} read`);
    // O_NOFOLLOW makes the open itself fail on a link swapped in after the checks above (not available on Windows: 0).
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev)
        return refuse('it changed while it was being opened');
      if (opened.size > maxBytes) return refuse(`it is ${opened.size} bytes, more than the ${maxBytes} read`);
      const buffer = Buffer.alloc(Math.min(opened.size, maxBytes) + 1);
      let length = 0;
      for (;;) {
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (n === 0) break;
        length += n;
        if (length >= buffer.length) return refuse(`it grew past ${maxBytes} bytes while it was being read`);
      }
      return { kind: 'ok', data: buffer.subarray(0, length) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return refuse('it could not be read');
  }
}
