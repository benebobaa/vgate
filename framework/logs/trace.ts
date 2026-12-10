/**
 * What the log check needs to know about each test (docs/logs.md): its trace id, which the HTTP client sends as a W3C
 * `traceparent` on every call, and the window of time it ran in. A fixture writes one line per test when the test ends,
 * into the run's log directory, only while a capture is running.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TestWindow {
  /** The test as the reports name it: `describe › title`. */
  test: string;
  /** The Playwright project (it carries the browser or the suite). */
  project?: string;
  traceId: string;
  startedAt: string;
  endedAt: string;
}

const testsDir = (dir: string): string => join(dir, 'tests');

export function recordTestWindow(dir: string, worker: number, window: TestWindow): void {
  mkdirSync(testsDir(dir), { recursive: true });
  appendFileSync(join(testsDir(dir), `w${worker}-${process.pid}.jsonl`), `${JSON.stringify(window)}\n`);
}

export function readTestWindows(dir: string): TestWindow[] {
  const folder = testsDir(dir);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      readFileSync(join(folder, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => {
          try {
            const w = JSON.parse(line) as TestWindow;
            return typeof w.traceId === 'string' && typeof w.test === 'string' ? [w] : [];
          } catch {
            return [];
          }
        }),
    );
}
