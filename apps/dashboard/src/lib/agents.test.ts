import { describe, expect, it } from 'vitest';
import type { Job } from '../api/types.ts';
import { documentKind, orderedDocuments, testFinding } from '../evidence/documents.ts';
import {
  agentLabel,
  blockedReason,
  budgetProblems,
  budgetToSend,
  elapsedMinutes,
  formatMinutes,
  isActive,
  runJobId,
  jobTarget,
  parseAmount,
  policyProblems,
  spendRatio,
  spendTone,
  unsandboxed,
  verifiable,
} from './agents.ts';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const ceiling = { maxUsd: 5, maxMinutes: 45 };

describe('budget lowering', () => {
  it('accepts the default and anything lower', () => {
    expect(budgetProblems({ maxUsd: '5', maxMinutes: '45' }, ceiling)).toEqual({ maxUsd: null, maxMinutes: null });
    expect(budgetProblems({ maxUsd: '0.50', maxMinutes: '1' }, ceiling)).toEqual({ maxUsd: null, maxMinutes: null });
  });
  it('refuses raising it above the project default', () => {
    expect(budgetProblems({ maxUsd: '5.01', maxMinutes: '46' }, ceiling)).toEqual({
      maxUsd: 'aboveDefault',
      maxMinutes: 'aboveDefault',
    });
  });
  it('refuses empty, junk, too low and fractional minutes', () => {
    expect(budgetProblems({ maxUsd: '', maxMinutes: ' ' }, ceiling)).toEqual({
      maxUsd: 'required',
      maxMinutes: 'required',
    });
    expect(budgetProblems({ maxUsd: 'lima', maxMinutes: '-3' }, ceiling)).toEqual({
      maxUsd: 'notNumber',
      maxMinutes: 'notNumber',
    });
    expect(budgetProblems({ maxUsd: '0', maxMinutes: '0' }, ceiling)).toEqual({
      maxUsd: 'tooLow',
      maxMinutes: 'tooLow',
    });
    expect(budgetProblems({ maxUsd: '1', maxMinutes: '2.5' }, ceiling).maxMinutes).toBe('notWhole');
  });
  it('reads an Indonesian decimal comma', () => {
    expect(parseAmount('2,5')).toBe(2.5);
    expect(parseAmount(' 3 ')).toBe(3);
    expect(parseAmount('1.000,00')).toBeNull();
    expect(budgetProblems({ maxUsd: '4,99', maxMinutes: '45' }, ceiling).maxUsd).toBeNull();
  });
  it('sends no budget when it equals the default, else the lowered values rounded to cents', () => {
    expect(budgetToSend({ maxUsd: '5', maxMinutes: '45' }, ceiling)).toBeUndefined();
    expect(budgetToSend({ maxUsd: '2,555', maxMinutes: '20' }, ceiling)).toEqual({ maxUsd: 2.56, maxMinutes: 20 });
  });
});

describe('policy numbers', () => {
  const draft = (cap: string, usd = '5', minutes = '45') => ({
    dailyUsdCap: cap,
    defaults: { 'verify-pr': { maxUsd: usd, maxMinutes: minutes }, 'reproduce-bug': { maxUsd: '3', maxMinutes: '30' } },
  });
  it('allows a cap of 0 (no agent spend) and up to the contract bound', () => {
    expect(policyProblems(draft('0')).dailyUsdCap).toBeNull();
    expect(policyProblems(draft('100000')).dailyUsdCap).toBeNull();
    expect(policyProblems(draft('100001')).dailyUsdCap).toBe('outOfRange');
  });
  it('keeps per-job defaults within 0.01–1000 dollars and 1–720 whole minutes', () => {
    expect(policyProblems(draft('25', '0', '721'))['verify-pr']).toEqual({
      maxUsd: 'outOfRange',
      maxMinutes: 'outOfRange',
    });
    expect(policyProblems(draft('25', '1000', '1.5'))['verify-pr']).toEqual({ maxUsd: null, maxMinutes: 'notWhole' });
  });
});

describe('spend', () => {
  it('is unknown, not zero, when nothing was measured', () => {
    expect(spendRatio(null, 5)).toBeNull();
    expect(spendRatio(undefined, 5)).toBeNull();
    expect(spendTone(null)).toBe('ok');
  });
  it('is a share of the limit, capped at full', () => {
    expect(spendRatio(2.5, 5)).toBe(0.5);
    expect(spendRatio(9, 5)).toBe(1);
    expect(spendRatio(0, 0)).toBe(0);
    expect(spendRatio(0.01, 0)).toBe(1);
    expect(spendTone(0.5)).toBe('ok');
    expect(spendTone(0.8)).toBe('warn');
    expect(spendTone(1)).toBe('over');
  });
  it('says why no job will start, the stop switch first', () => {
    const p = { enabled: true, stopped: false, spentTodayUsd: 3, dailyUsdCap: 25 };
    expect(blockedReason(p)).toBeNull();
    expect(blockedReason({ ...p, spentTodayUsd: 25 })).toBe('cap');
    expect(blockedReason({ ...p, dailyUsdCap: 0, spentTodayUsd: 0 })).toBe('cap');
    expect(blockedReason({ ...p, enabled: false, spentTodayUsd: 25 })).toBe('disabled');
    expect(blockedReason({ ...p, enabled: false, stopped: true })).toBe('stopped');
  });
});

describe('formatting', () => {
  it('reads minutes and hours in both languages', () => {
    expect(formatMinutes('en-GB', 45)).toBe('45 mins');
    expect(formatMinutes('en-GB', 0.2)).toBe('1 min');
    expect(formatMinutes('en-GB', 125)).toBe('2 hrs 5 mins');
    expect(formatMinutes('id-ID', 45)).toBe('45 mnt');
    expect(formatMinutes('id-ID', 120)).toBe('2 j');
  });
  it('names the agent once, with its family when the agent string omits it', () => {
    expect(agentLabel(null)).toBeNull();
    expect(agentLabel({ name: 'ci', agent: 'claude-code / claude-opus', family: 'anthropic' })).toBe(
      'claude-code / claude-opus (anthropic)',
    );
    expect(agentLabel({ agent: 'anthropic claude', family: 'anthropic' })).toBe('anthropic claude');
    expect(agentLabel({ family: 'openai' })).toBe('openai');
  });
  it('measures elapsed time from start to finish, or to now while running', () => {
    const start = '2026-11-27T09:00:00Z';
    expect(elapsedMinutes({ startedAt: null, finishedAt: null })).toBeNull();
    expect(elapsedMinutes({ startedAt: start, finishedAt: '2026-11-27T09:24:00Z' })).toBe(24);
    expect(elapsedMinutes({ startedAt: start, finishedAt: null }, Date.parse('2026-11-27T09:06:00Z'))).toBe(6);
  });
});

describe('job input is read defensively', () => {
  const job = (kind: Job['kind'], input: Record<string, unknown>) => ({ kind, input });
  it('reads a pull request target', () => {
    expect(jobTarget(job('verify-pr', { pullRequest: 318, headSha: SHA, focus: 'refunds' }))).toEqual({
      type: 'pr',
      number: 318,
      headSha: SHA,
      baseSha: undefined,
      focus: 'refunds',
    });
  });
  it('drops values of the wrong shape instead of trusting them', () => {
    expect(jobTarget(job('verify-pr', { pullRequest: '318', headSha: 42 }))).toMatchObject({
      number: undefined,
      headSha: undefined,
    });
    expect(jobTarget(job('reproduce-bug', { title: ['x'], incidentId: 'javascript:alert(1)' }))).toMatchObject({
      title: undefined,
      incidentId: undefined,
    });
    expect(jobTarget({ kind: 'reproduce-bug', input: null as unknown as Record<string, unknown> })).toMatchObject({
      type: 'bug',
    });
  });
  it('flags only a runner that said it ran the agent outside a container', () => {
    const runner = (sandbox: 'docker' | 'unsafe-worktree' | undefined) => ({ runner: { name: 'ci', sandbox } });
    expect(unsandboxed(runner('unsafe-worktree'))).toBe(true);
    expect(unsandboxed(runner('docker'))).toBe(false);
    expect(unsandboxed(runner(undefined))).toBe(false);
    expect(unsandboxed({ runner: null })).toBe(false);
    expect(unsandboxed(undefined)).toBe(false);
  });
  it('knows which jobs are in flight', () => {
    expect(isActive({ state: 'queued' })).toBe(true);
    expect(isActive({ state: 'running' })).toBe(true);
    expect(isActive({ state: 'succeeded' })).toBe(false);
    expect(isActive({ state: 'cancelled' })).toBe(false);
  });
});

describe('linking evidence and changes to jobs', () => {
  it('reads the job a run answers, a UUID only', () => {
    const id = 'ab000000-0000-4000-8000-000000000003';
    expect(runJobId({ job: { id } })).toBe(id);
    expect(runJobId({ job: { id: id.toUpperCase() } })).toBe(id);
    expect(runJobId({ job: { id: '../../admin' } })).toBeNull();
    expect(runJobId({ job: null })).toBeNull();
    expect(runJobId({})).toBeNull();
  });
  it('offers a verification only for a pull request with a full head commit', () => {
    expect(verifiable({ pullRequest: { number: 330, headSha: SHA.toUpperCase() }, head: null })).toEqual({
      pullRequest: 330,
      headSha: SHA,
    });
    expect(verifiable({ pullRequest: { number: 318 }, head: { sha: SHA, groups: [] } })).toEqual({
      pullRequest: 318,
      headSha: SHA,
    });
    expect(verifiable({ pullRequest: { number: 318 }, head: { sha: 'a1b2c3d', groups: [] } })).toBeNull();
    expect(verifiable({ pullRequest: null, head: { sha: SHA, groups: [] } })).toBeNull();
  });
});

describe('agent documents', () => {
  it('a test proves a regression only when it fails on the change and passes on the base', () => {
    expect(testFinding({ head: 'fail', base: 'pass' })).toBe('regression');
    expect(testFinding({ head: 'fail', base: 'fail' })).toBe('pre-existing');
    expect(testFinding({ head: 'pass', base: 'fail' })).toBe('passing');
    expect(testFinding({ head: 'fail', base: 'missing' })).toBe('unclear');
    expect(testFinding({ head: 'error' })).toBe('unclear');
    expect(testFinding({})).toBe('unclear');
  });
  it('are recognised by schema and come right after a decision', () => {
    expect(documentKind({ schema: 'vgate.verification/1' })).toBe('verification');
    expect(documentKind({ schema: 'vgate.reproduction/1' })).toBe('reproduction');
    const order = orderedDocuments({
      'a/verdict.json': { schema: 'vgate.verdict/1' },
      'b/verification.json': { schema: 'vgate.verification/1' },
      'c/decision.json': { schema: 'vgate.decision/1' },
    }).map((d) => d.kind);
    expect(order).toEqual(['decision', 'verification', 'verdict']);
  });
});
