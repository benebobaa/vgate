/**
 * The coverage step of a mobile service (docs/mobile.md): every flow under `flows/` ran on every device that ran, and
 * every flow takes at least one screenshot. Writes <reports>/coverage/coverage.{md,json} like the contract report.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Flow } from './flows.ts';
import type { MobileFacts } from './types.ts';

export interface MobileCoverage {
  covered: number;
  demanded: number;
  percent: number;
  /** `<flow> [<platform> <device>]: not run` or `: no screenshot`. */
  untested: string[];
}

export function mobileCoverage(flows: Pick<Flow, 'name'>[], facts: MobileFacts): MobileCoverage {
  const untested: string[] = [];
  let demanded = 0;
  for (const device of facts.devices.filter((d) => d.ran)) {
    for (const flow of flows) {
      demanded++;
      const label = `${flow.name} [${device.platform} ${device.name}]`;
      const run = facts.flows.find(
        (f) => f.platform === device.platform && f.device === device.name && f.flow === flow.name,
      );
      if (!run) untested.push(`${label}: not run`);
      else if (run.screenshots < 1) untested.push(`${label}: no screenshot`);
    }
  }
  const covered = demanded - untested.length;
  return { covered, demanded, percent: demanded === 0 ? 0 : Math.round((covered / demanded) * 1000) / 10, untested };
}

export function writeMobileCoverage(reportsDir: string, service: string, coverage: MobileCoverage): void {
  const dir = join(reportsDir, 'coverage');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'coverage.json'),
    JSON.stringify(
      {
        service,
        kind: 'mobile',
        covered: coverage.covered,
        demanded: coverage.demanded,
        excluded: 0,
        percent: coverage.percent,
        rows: [],
        untested: coverage.untested,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'coverage.md'),
    [
      `# Coverage: ${service} (mobile)`,
      '',
      `Flow runs that ran and took a screenshot: **${coverage.covered}/${coverage.demanded}** (${coverage.percent}%).`,
      '',
      ...(coverage.untested.length > 0
        ? ['## Without a run or a screenshot', '', ...coverage.untested.map((u) => `- ${u}`), '']
        : []),
    ].join('\n'),
  );
}
