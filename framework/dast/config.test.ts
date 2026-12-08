import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_MAX_MINUTES, parseDast, pathPattern } from './config.ts';

describe('dast.yaml', () => {
  const NOW = new Date('2026-12-08T10:00:00Z');
  const parse = (text: string) => parseDast(text, 'dast.yaml', NOW);

  it('an empty file is the defaults', () => {
    assert.deepEqual(parse(''), { maxMinutes: DEFAULT_MAX_MINUTES, accepted: [] });
  });

  it('reads users, maxMinutes and an accepted alert', () => {
    const config = parse(`
users: [buyer, admin]
maxMinutes: 20
accepted:
  - alert: 10038
    path: '^/docs'
    reason: CSP is not applicable to the JSON API
    until: 2027-03-01
`);
    assert.deepEqual(config.users, ['buyer', 'admin']);
    assert.equal(config.maxMinutes, 20);
    assert.deepEqual(config.accepted, [
      { alert: '10038', path: '^/docs', reason: 'CSP is not applicable to the JSON API', until: '2027-03-01' },
    ]);
  });

  it('refuses unknown fields at every level', () => {
    assert.throws(() => parse('user: [buyer]'), /unknown field "user"/);
    assert.throws(
      () => parse('accepted:\n  - { alert: 10038, reason: because we say so, until: 2027-01-01, expires: 2027-01-01 }'),
      /unknown field "expires"/,
    );
  });

  it('an acceptance needs a reason and an end date no more than a year ahead', () => {
    assert.throws(() => parse('accepted:\n  - { alert: 10038, until: 2027-01-01 }'), /reason/);
    assert.throws(() => parse('accepted:\n  - { alert: 10038, reason: ok, until: 2027-01-01 }'), /reason/);
    assert.throws(() => parse('accepted:\n  - { alert: 10038, reason: not applicable here }'), /until.*required/);
    assert.throws(
      () => parse('accepted:\n  - { alert: 10038, reason: not applicable here, until: 2028-06-01 }'),
      /more than a year ahead/,
    );
    assert.throws(
      () => parse('accepted:\n  - { alert: 10038, reason: not applicable here, until: 2027-02-30 }'),
      /not a calendar day/,
    );
    // The last allowed day is accepted; an end date in the past is read (the verdict then asks a person).
    assert.equal(
      parse('accepted:\n  - { alert: 10038, reason: not applicable here, until: 2027-12-09 }').accepted.length,
      1,
    );
    assert.equal(
      parse('accepted:\n  - { alert: 10038, reason: not applicable here, until: 2026-01-01 }').accepted.length,
      1,
    );
  });

  it('rejects a bad plugin id, path regex, maxMinutes and users', () => {
    assert.throws(
      () => parse('accepted:\n  - { alert: abc, reason: not applicable here, until: 2027-01-01 }'),
      /plugin id/,
    );
    assert.throws(
      () => parse("accepted:\n  - { alert: 1, path: '(', reason: not applicable here, until: 2027-01-01 }"),
      /not a valid regular expression/,
    );
    for (const value of ['0', '61', '1.5', "'10'"]) assert.throws(() => parse(`maxMinutes: ${value}`), /maxMinutes/);
    assert.throws(() => parse('users: []'), /empty/);
    assert.throws(() => parse('users: buyer'), /list of seeded user names/);
    assert.throws(() => parse('users: [1]'), /list of seeded user names/);
  });

  it('a path pattern matches the whole path: /docs accepts /docs and nothing longer', () => {
    const [entry] = parse(
      "accepted:\n  - { alert: 1, path: '/docs', reason: not applicable here, until: 2027-01-01 }",
    ).accepted;
    const pattern = pathPattern(entry?.path ?? '');
    assert.equal(pattern.test('/docs'), true);
    for (const path of ['/charges/docs-export', '/docsadmin/users', '/docs/x', '/x/docs'])
      assert.equal(pattern.test(path), false, path);
    // A prefix is written out as a prefix; an optional tail with a group is fine.
    assert.equal(pathPattern('^/docs(/.*)?$').test('/docs/ui/index.html'), true);
    assert.equal(pathPattern('^/docs(/.*)?$').test('/docsadmin'), false);
    // An alternation cannot reach outside the whole-path anchors.
    assert.equal(pathPattern('/a|/b').test('/b/c'), false);
    assert.throws(() => pathPattern('a)|(b'), /not a valid regular expression/);
  });

  it('refuses a path pattern that is too long or that can take exponential time', () => {
    const accept = (path: string) =>
      parse(`accepted:\n  - { alert: 1, path: '${path}', reason: not applicable here, until: 2027-01-01 }`);
    for (const bad of ['^(a+)+$', '^(a*)*$', '^(.*)*x', '(a|aa)+$', '^((ab)+)+c', '^(\\w+\\s?)*$', '^(a{2,})+$'])
      assert.throws(() => accept(bad), /exponential|back reference|longer/, bad);
    assert.throws(() => accept('(a)\\1'), /back reference/);
    assert.throws(() => accept(`/${'a'.repeat(250)}`), /longer than 200/);
    // Everyday patterns stay fine.
    for (const good of ['^/docs(/.*)?$', '/charges/[a-z0-9_]+', '^/(health|ready)$', '/v[0-9]+/orders(/[0-9]+)?'])
      assert.doesNotThrow(() => accept(good), good);
    // And a refused pattern costs no time.
    const started = Date.now();
    assert.throws(() => pathPattern('^(a+)+$'));
    assert.ok(Date.now() - started < 100);
  });

  it('an acceptance may pin the highest risk it covers', () => {
    const config = parse(
      'accepted:\n  - { alert: 10038, risk: Medium, reason: not applicable here, until: 2027-01-01 }',
    );
    assert.equal(config.accepted[0]?.risk, 'Medium');
    assert.throws(
      () => parse('accepted:\n  - { alert: 10038, risk: Critical, reason: not applicable here, until: 2027-01-01 }'),
      /Low, Medium or High/,
    );
  });

  it('refuses a user named anonymous: that name is the scan with no identity', () => {
    assert.throws(() => parse('users: [buyer, Anonymous]'), /anonymous/i);
  });
});
