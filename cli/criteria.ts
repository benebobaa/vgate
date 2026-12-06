/**
 * `vgate criteria list|check|report` (docs/criteria.md): inspect, validate and report a service's acceptance criteria.
 *
 * Fail closed: invalid criteria files fail `check` and `list` (exit 1) and are never treated as empty; a missing,
 * invalid, wrong-service, hash-mismatched or stale `reports/coverage/criteria.json` is never shown as state in `list`
 * and exits 3 in `report`. CSV reports neutralise spreadsheet formula injection.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCriteria, type Story } from '../framework/criteria.ts';
import type { ProjectConfig } from '../framework/project.ts';
import {
  CRITERION_STATUSES,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriterionResult,
  type CriterionStatus,
} from '../packages/schema/criteria.ts';
import { withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { formatCsv } from './csv.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';

export const CRITERIA_REPORT_REL = join('coverage', 'criteria.json');
export const REPORT_FORMATS = ['md', 'json', 'csv'] as const;
export type CriteriaReportFormat = (typeof REPORT_FORMATS)[number];

export interface LoadedCriteriaReport {
  status: 'valid' | 'missing' | 'invalid' | 'other-service' | 'stale';
  file: string;
  reason?: string;
  problems?: string[];
  document?: CriteriaDocument;
}

const FULL_COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

function headCommit(root: string): string | null {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
    env: withoutJudgeSecrets(process.env),
  });
  if (res.status !== 0) return null;
  const sha = (res.stdout ?? '').trim();
  return FULL_COMMIT.test(sha) ? sha : null;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Why criteria.json is not the one this service's last gate run bound in verdict.json; null when it is. */
function verdictMismatchReason(project: ProjectConfig, service: string, rawBytes: Buffer): string | null {
  const verdictPath = join(project.reportsDir, 'verdict.json');
  const unbound = 'reports/coverage/criteria.json is not bound by a gate run of this service (reports/verdict.json)';
  if (!existsSync(verdictPath)) return unbound;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(verdictPath, 'utf8')) as unknown;
  } catch {
    return unbound;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unbound;
  // verdict.json may be a signed envelope: the verdict itself is its payload.
  const outer = parsed as { payload?: unknown };
  const body = (outer.payload && typeof outer.payload === 'object' ? outer.payload : parsed) as {
    service?: unknown;
    criteria?: unknown;
  };
  if (body.service !== service) return unbound;
  if (!body.criteria || typeof body.criteria !== 'object' || Array.isArray(body.criteria)) return unbound;
  const expectedSha = (body.criteria as { sha256?: unknown }).sha256;
  if (typeof expectedSha !== 'string') return unbound;
  if (sha256Hex(rawBytes) !== expectedSha)
    return 'reports/coverage/criteria.json SHA-256 does not match reports/verdict.json';
  return null;
}

function matchesDiskStories(doc: CriteriaDocument, diskStories: readonly Story[]): boolean {
  const diskMap = new Map<
    string,
    {
      story: string;
      status: string;
      verifiedBy: string;
      reason: string | null;
      given: string;
      when: string;
      then: string;
    }
  >();
  for (const s of diskStories) {
    for (const c of s.criteria) {
      diskMap.set(c.id, {
        story: s.story,
        status: c.status,
        verifiedBy: c.verifiedBy,
        reason: c.reason,
        given: c.given.trim(),
        when: c.when.trim(),
        then: c.then.trim(),
      });
    }
  }

  let docCount = 0;
  for (const s of doc.stories) {
    for (const c of s.criteria) {
      docCount++;
      const disk = diskMap.get(c.id);
      if (!disk) return false;
      if (
        disk.story !== s.story ||
        disk.status !== c.status ||
        disk.verifiedBy !== c.verifiedBy ||
        disk.reason !== c.reason ||
        disk.given !== c.given.trim() ||
        disk.when !== c.when.trim() ||
        disk.then !== c.then.trim()
      ) {
        return false;
      }
    }
  }
  return docCount === diskMap.size;
}

/**
 * Loads and validates `reports/coverage/criteria.json` for `service`. When `diskStories` is supplied (as in `list`),
 * also detects staleness against the criteria files on disk and the git HEAD commit.
 */
export function loadCriteriaReport(
  project: ProjectConfig,
  service: string,
  diskStories?: readonly Story[],
): LoadedCriteriaReport {
  const file = join(project.reportsDir, CRITERIA_REPORT_REL);
  if (!existsSync(file)) {
    return { status: 'missing', file, reason: `no ${CRITERIA_REPORT_REL} found in ${project.reportsDir}` };
  }
  let rawBytes: Buffer;
  let parsed: unknown;
  try {
    rawBytes = readFileSync(file);
    parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
  } catch (error) {
    return {
      status: 'invalid',
      file,
      reason: `not valid JSON (${(error as Error).message.split('\n')[0]})`,
    };
  }

  const problems = validateCriteriaDocument(parsed);
  if (problems.length > 0) {
    return {
      status: 'invalid',
      file,
      reason: problems[0],
      problems,
    };
  }

  const doc = parsed as CriteriaDocument;
  if (doc.service !== service) {
    return {
      status: 'other-service',
      file,
      reason: `reports/coverage/criteria.json is for service "${doc.service}", not "${service}"`,
    };
  }

  const bindingProblem = verdictMismatchReason(project, service, rawBytes);
  if (bindingProblem) {
    return { status: 'stale', file, reason: bindingProblem };
  }

  if (diskStories !== undefined) {
    const head = headCommit(project.root);
    if (head !== null && doc.commit !== null && doc.commit !== head) {
      return {
        status: 'stale',
        file,
        reason: `reports/coverage/criteria.json is for commit ${doc.commit.slice(0, 7)}, working tree is on ${head.slice(0, 7)}`,
      };
    }
    if (!matchesDiskStories(doc, diskStories)) {
      return {
        status: 'stale',
        file,
        reason: 'criteria files on disk changed since reports/coverage/criteria.json was generated',
      };
    }
  }

  return { status: 'valid', file, document: doc };
}

export interface CriteriaListOptions {
  service: string;
  status?: string;
}

export function criteriaList(project: ProjectConfig, options: CriteriaListOptions): Result {
  const statusFilter = options.status;
  if (statusFilter !== undefined && !(CRITERION_STATUSES as readonly string[]).includes(statusFilter)) {
    throw new UsageError(
      `--status must be one of ${CRITERION_STATUSES.join(', ')}, not ${JSON.stringify(statusFilter)}`,
    );
  }

  const serviceDir = join(project.servicesDir, options.service);
  const { stories, problems } = readCriteria(serviceDir);
  if (problems.length > 0) {
    return {
      command: 'criteria list',
      ok: false,
      exitCode: EXIT.failed,
      summary: `${problems.length} problem${problems.length === 1 ? '' : 's'} in ${options.service} criteria files`,
      data: { service: options.service, problems, stories: [], report: null },
      next: [`${CLI} criteria check --service ${options.service}`],
      text: problems,
    };
  }

  const report = loadCriteriaReport(project, options.service, stories);
  const stateById = new Map<string, CriterionResult>();
  if (report.status === 'valid' && report.document) {
    for (const s of report.document.stories) {
      for (const c of s.criteria) stateById.set(c.id, c);
    }
  }

  const counts = { total: 0, accepted: 0, draft: 0, retired: 0 };
  const listedStories = stories
    .map((story) => {
      const criteria = story.criteria
        .filter((c) => statusFilter === undefined || c.status === (statusFilter as CriterionStatus))
        .map((c) => {
          counts.total++;
          counts[c.status]++;
          const judged = stateById.get(c.id);
          return {
            id: c.id,
            status: c.status,
            verifiedBy: c.verifiedBy,
            reason: c.reason,
            given: c.given,
            when: c.when,
            then: c.then,
            priority: c.priority,
            state: judged?.state ?? null,
            tests: judged?.tests ?? null,
          };
        });
      return {
        story: story.story,
        title: story.title,
        ticket: story.ticket,
        url: story.url,
        file: story.file,
        criteria,
      };
    })
    .filter((s) => s.criteria.length > 0);

  const reportMeta = {
    status: report.status,
    ...(report.reason ? { reason: report.reason } : {}),
    ...(report.problems ? { problems: report.problems } : {}),
    ...(report.status === 'valid' && report.document
      ? { startedAt: report.document.startedAt, commit: report.document.commit, summary: report.document.summary }
      : {}),
  };

  const text: string[] = [];
  if (report.status === 'invalid' || report.status === 'stale' || report.status === 'other-service') {
    text.push(`Warning: reports/coverage/criteria.json ignored (${report.status}: ${report.reason ?? 'not valid'})`);
  }
  for (const s of listedStories) {
    const ticketSuffix = s.ticket ? ` [${s.ticket}]` : '';
    text.push(`${s.story}${ticketSuffix} — ${s.title} (${s.file})`);
    for (const c of s.criteria) {
      const stateLabel = c.state ?? '-';
      const verified = c.verifiedBy === 'manual' ? 'manual' : 'auto';
      const prio = c.priority ?? '-';
      text.push(
        `  ${c.id.padEnd(20)} ${c.status.padEnd(9)} ${stateLabel.padEnd(9)} ${verified.padEnd(7)} ${prio.padEnd(7)} ${c.then}`,
      );
    }
  }

  const next: string[] = [];
  if (stories.length === 0) {
    next.push(`${CLI} criteria import --service ${options.service} --from <file.csv|file.xlsx>`);
  } else {
    if (counts.draft > 0)
      next.push(
        `review and accept draft criteria in ${options.service}, then run ${CLI} gate --service ${options.service}`,
      );
    if (counts.accepted > 0 && report.status !== 'valid') next.push(`${CLI} gate --service ${options.service}`);
  }

  const filterLabel = statusFilter ? ` (status=${statusFilter})` : '';
  return {
    command: 'criteria list',
    ok: true,
    exitCode: EXIT.ok,
    summary:
      counts.total === 0
        ? `No criteria for ${options.service}${filterLabel}`
        : `${options.service}${filterLabel}: ${counts.total} criteria across ${listedStories.length} stor${listedStories.length === 1 ? 'y' : 'ies'} (${counts.accepted} accepted, ${counts.draft} draft, ${counts.retired} retired)${report.status === 'valid' ? '; state from last gate run' : ''}`,
    data: {
      service: options.service,
      filter: { status: statusFilter ?? null },
      report: reportMeta,
      counts,
      stories: listedStories,
    },
    next,
    text,
  };
}

export function criteriaCheck(project: ProjectConfig, service: string): Result {
  const serviceDir = join(project.servicesDir, service);
  const { stories, problems } = readCriteria(serviceDir);
  const counts = { total: 0, accepted: 0, draft: 0, retired: 0 };
  for (const s of stories) {
    for (const c of s.criteria) {
      counts.total++;
      counts[c.status]++;
    }
  }

  if (problems.length > 0) {
    return {
      command: 'criteria check',
      ok: false,
      exitCode: EXIT.failed,
      summary: `${service}: ${problems.length} problem${problems.length === 1 ? '' : 's'} in criteria files`,
      data: { service, stories: stories.length, counts, problems },
      next: [`fix the problems above and run ${CLI} criteria check --service ${service}`],
      text: problems,
    };
  }

  const next: string[] = [];
  if (counts.accepted > 0) next.push(`${CLI} gate --service ${service}`);
  else if (counts.draft > 0) next.push(`review and accept draft criteria, then run ${CLI} gate --service ${service}`);

  return {
    command: 'criteria check',
    ok: true,
    exitCode: EXIT.ok,
    summary:
      stories.length === 0
        ? `${service}: no criteria files`
        : `${service}: ${stories.length} stor${stories.length === 1 ? 'y' : 'ies'}, ${counts.total} criteria (${counts.accepted} accepted, ${counts.draft} draft, ${counts.retired} retired) — valid`,
    data: { service, stories: stories.length, counts, problems: [] },
    next,
  };
}

function mdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderCriteriaMarkdown(doc: CriteriaDocument): string {
  const s = doc.summary;
  const commitPart = doc.commit ? ` · commit \`${doc.commit.slice(0, 7)}\`` : '';
  const lines: string[] = [
    `## Acceptance criteria: ${doc.service}`,
    '',
    `Run: ${doc.startedAt}${commitPart}`,
    `Summary: ${s.accepted} accepted (${s.passed} passed, ${s.failed} failed, ${s.untested} untested, ${s.manual} manual), ${s.draft} draft, ${s.retired} retired`,
    '',
    '| ID | Story | Status | State | Verified By | Priority | Given | When | Then | Tests |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const story of doc.stories) {
    for (const c of story.criteria) {
      const tests = c.tests.length === 0 ? '-' : c.tests.map((t) => `${t.outcome}: ${t.title}`).join('; ');
      lines.push(
        `| ${mdCell(c.id)} | ${mdCell(story.story)} | ${mdCell(c.status)} | ${mdCell(c.state)} | ${mdCell(c.verifiedBy)} | ${mdCell(c.priority ?? '-')} | ${mdCell(c.given)} | ${mdCell(c.when)} | ${mdCell(c.then)} | ${mdCell(tests)} |`,
      );
    }
  }

  if (doc.unknown.length > 0) {
    lines.push('', '### Unknown criterion tags', '', '| Tag | Test |', '| --- | --- |');
    for (const u of doc.unknown) {
      lines.push(`| ${mdCell(u.id)} | ${mdCell(u.test)} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function renderCriteriaCsv(doc: CriteriaDocument): string {
  const headers = [
    'id',
    'story',
    'title',
    'ticket',
    'status',
    'verifiedBy',
    'priority',
    'state',
    'given',
    'when',
    'then',
    'reason',
    'tests',
  ];
  const rows: string[][] = [];
  for (const story of doc.stories) {
    for (const c of story.criteria) {
      const tests = c.tests.map((t) => `${t.outcome}: ${t.title}`).join('; ');
      rows.push([
        c.id,
        story.story,
        story.title,
        story.ticket ?? '',
        c.status,
        c.verifiedBy,
        c.priority ?? '',
        c.state,
        c.given,
        c.when,
        c.then,
        c.reason ?? '',
        tests,
      ]);
    }
  }
  return formatCsv(headers, rows);
}

export interface CriteriaReportOptions {
  service: string;
  format?: string;
}

export function criteriaReport(project: ProjectConfig, options: CriteriaReportOptions): Result {
  const format = options.format ?? 'md';
  if (!(REPORT_FORMATS as readonly string[]).includes(format)) {
    throw new UsageError(`--format must be one of ${REPORT_FORMATS.join(', ')}, not ${JSON.stringify(format)}`);
  }

  const loaded = loadCriteriaReport(project, options.service);
  if (loaded.status !== 'valid' || !loaded.document) {
    return {
      command: 'criteria report',
      ok: false,
      exitCode: EXIT.notReady,
      summary: `No valid criteria report for ${options.service}: ${loaded.reason ?? loaded.status}`,
      data: {
        service: options.service,
        format,
        status: loaded.status,
        file: loaded.file,
        ...(loaded.problems ? { problems: loaded.problems } : {}),
      },
      next: [`${CLI} gate --service ${options.service}`],
      text: loaded.problems ?? [],
    };
  }

  const doc = loaded.document;
  const rendered =
    format === 'md'
      ? renderCriteriaMarkdown(doc)
      : format === 'csv'
        ? renderCriteriaCsv(doc)
        : `${JSON.stringify(doc, null, 2)}\n`;
  const s = doc.summary;
  const needsGate = s.failed > 0 || s.untested > 0 || doc.unknown.length > 0;

  return {
    command: 'criteria report',
    ok: true,
    exitCode: EXIT.ok,
    summary: `${options.service}: ${s.accepted} accepted (${s.passed} passed, ${s.failed} failed, ${s.untested} untested, ${s.manual} manual), ${s.draft} draft, ${s.retired} retired`,
    data: {
      service: options.service,
      format,
      report: rendered,
      document: doc,
    },
    next: needsGate ? [`${CLI} gate --service ${options.service}`] : [],
    text: [rendered.trimEnd()],
  };
}
