import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from './en.ts';
import { id } from './id.ts';
import { pickLocale } from './locale.ts';

type Leaf = { path: string; type: string; value: unknown };

/** Every entry, keyed by its path (` > `-joined: some keys, like `run.failed`, contain dots). */
function leaves(value: unknown, path = ''): Leaf[] {
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).flatMap(([k, v]) => leaves(v, path ? `${path} > ${k}` : k));
  return [{ path, type: typeof value, value }];
}

describe('dictionaries', () => {
  const enLeaves = leaves(en);
  const idLeaves = leaves(id);

  it('have exactly the same keys', () => {
    expect(idLeaves.map((l) => l.path).sort()).toEqual(enLeaves.map((l) => l.path).sort());
  });

  it('agree on which entries are sentences and which take values', () => {
    const idTypes = new Map(idLeaves.map((l) => [l.path, l.type]));
    for (const leaf of enLeaves) expect(`${leaf.path}: ${idTypes.get(leaf.path)}`).toBe(`${leaf.path}: ${leaf.type}`);
  });

  it('functions take the same number of values in both languages', () => {
    const idValues = new Map(idLeaves.map((l) => [l.path, l.value]));
    for (const leaf of enLeaves.filter((l) => l.type === 'function'))
      expect(`${leaf.path}/${(idValues.get(leaf.path) as () => string).length}`).toBe(
        `${leaf.path}/${(leaf.value as () => string).length}`,
      );
  });

  it('have no empty strings', () => {
    for (const leaf of [...enLeaves, ...idLeaves].filter((l) => l.type === 'string'))
      expect(String(leaf.value).trim(), leaf.path).not.toBe('');
  });

  it('is actually translated where it matters', () => {
    expect(id.signoff.approve).toBe('Setujui');
    expect(id.signoff.reject).toBe('Tolak');
    expect(id.evidence.screenshots).toBe('Tangkapan layar');
    expect(id.origin.manualLong).toBe('Hasil manual — belum terverifikasi');
    expect(id.agentSettings.stop).toBe('Hentikan semua pekerjaan agen');
    expect(id.agents.evidenceBacked).toBe('Didukung bukti');
    expect(id.nav.releases).toBe('Rilis');
    expect(id.releases.state.promoted).toBe('Sudah dipromosikan');
    expect(id.releases.state['not-reached']).toBe('Belum tercapai');
    expect(id.readTokens.shownOnce).toContain('hanya ditampilkan sekali');
    expect(id.stages.title).toBe('Tangga tahap');
  });
});

describe('pickLocale', () => {
  it('prefers the account locale saved on the server', () => {
    expect(pickLocale('en', 'id', ['en-US'])).toBe('id');
  });
  it('then the choice made on this device before signing in', () => {
    expect(pickLocale('en', undefined, ['id-ID'])).toBe('en');
  });
  it('then an Indonesian browser', () => {
    expect(pickLocale(null, undefined, ['id-ID', 'en'])).toBe('id');
    expect(pickLocale(null, undefined, ['in'])).toBe('en');
  });
  it('else English, ignoring junk in storage', () => {
    expect(pickLocale('fr', undefined, ['de-DE'])).toBe('en');
  });
});

describe('audit log', () => {
  it('labels every action the server can record, in both languages', () => {
    const source = readFileSync(new URL('../../../server/src/audit.ts', import.meta.url), 'utf8');
    const union = /export type AuditAction =([\s\S]*?);/.exec(source)?.[1] ?? '';
    const actions = [...union.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] ?? '');
    expect(actions.length).toBeGreaterThan(30);
    for (const dict of [en, id]) expect(actions.filter((a) => !(a in dict.audit.actions))).toEqual([]);
  });
});
