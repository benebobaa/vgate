import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkVerdict } from '../../packages/schema/checks.ts';
import { judge, maskEvidence, parseZapReport, type RawAlert, type ScanOutcome, type ZapReport } from './alerts.ts';

describe('ZAP alerts and the verdict', () => {
  const TODAY = '2026-12-08';

  const alert = (over: Partial<RawAlert> = {}): RawAlert => ({
    pluginId: '40018',
    name: 'SQL Injection',
    risk: 'High',
    confidence: 'Medium',
    method: 'GET',
    path: '/charges',
    param: 'customer',
    evidence: '',
    ...over,
  });

  const scan = (alerts: RawAlert[], over: Partial<ScanOutcome> = {}): ScanOutcome => ({
    kind: 'api',
    as: 'anonymous',
    timedOut: false,
    exitCode: 0,
    requests: 120,
    statuses: { '200': 100, '404': 20 },
    report: { version: '2.17.0', alerts } satisfies ZapReport,
    ...over,
  });

  const zapJson = (alerts: unknown[]) =>
    JSON.stringify({
      '@programName': 'ZAP',
      '@version': '2.17.0',
      site: [{ '@name': 'http://10.1.0.5:8092', alerts }],
    });

  it('reads ZAP traditional JSON: one row per instance, path without query, risk and confidence from the codes', () => {
    const report = parseZapReport(
      zapJson([
        {
          pluginid: '40018',
          name: 'SQL Injection',
          riskcode: '3',
          confidence: '2',
          instances: [
            {
              uri: 'http://10.1.0.5:8092/charges?customer=x%27',
              method: 'get',
              param: 'customer',
              evidence: 'syntax error',
            },
            { uri: 'http://10.1.0.5:8092/charges/ch_1', method: 'GET', param: '' },
          ],
        },
      ]),
    );
    assert.equal(report?.version, '2.17.0');
    assert.deepEqual(
      report?.alerts.map((a) => [a.pluginId, a.risk, a.confidence, a.method, a.path, a.param, a.evidence]),
      [
        ['40018', 'High', 'Medium', 'GET', '/charges', 'customer', 'syntax error'],
        ['40018', 'High', 'Medium', 'GET', '/charges/ch_1', '', ''],
      ],
    );
  });

  it('text that is not a ZAP report is no report; an unreadable risk counts as High', () => {
    assert.equal(parseZapReport(''), undefined);
    assert.equal(parseZapReport('<html>502</html>'), undefined);
    assert.equal(parseZapReport('{}'), undefined);
    assert.equal(parseZapReport('{"site": "x"}'), undefined);
    const odd = parseZapReport(
      zapJson([{ pluginid: '1', name: 'New thing', riskcode: '9', confidence: 'x', instances: [] }]),
    );
    assert.equal(odd?.alerts[0]?.risk, 'High');
    assert.equal(odd?.alerts[0]?.confidence, 'High');
  });

  it('masks the injected credential, its encodings, card numbers and credential shapes in evidence', () => {
    const secret = 'payments-key-9f8e7d6c';
    const text = `X-Api-Key: ${secret} ${encodeURIComponent(secret)} ${Buffer.from(secret).toString('base64')} card 4111 1111 1111 1111 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc`;
    const masked = maskEvidence(text, [secret]);
    assert.doesNotMatch(masked, /9f8e7d6c/);
    assert.doesNotMatch(masked, /4111 1111 1111 1111/);
    assert.match(masked, /411111\*{6}1111/);
    assert.doesNotMatch(masked, /eyJzdWIi/);
    assert.equal(maskEvidence('x'.repeat(400)).length, 303);
    // A scheme-prefixed credential is masked in its pieces too.
    assert.doesNotMatch(
      maskEvidence('Authorization: Bearer abcdefgh12345678', ['Bearer abcdefgh12345678']),
      /abcdefgh12345678/,
    );
  });

  it('an unaccepted High alert is a breach with a block finding named <pluginId>:<path>', () => {
    const result = judge({ scans: [scan([alert()])], accepted: [], today: TODAY });
    assert.equal(result.verdict, 'breach');
    assert.deepEqual(
      result.findings.filter((f) => f.severity === 'block'),
      [{ severity: 'block', id: '40018:/charges', detail: 'SQL Injection on GET /charges (risk High)' }],
    );
    assert.equal(checkVerdict(result), 'breach');
    assert.equal(result.rows[0]?.accepted, false);
  });

  it('Medium blocks, Low and Informational are notes, False Positive is dropped', () => {
    const result = judge({
      scans: [
        scan([
          alert({ pluginId: '10038', name: 'CSP header not set', risk: 'Medium', path: '/docs', param: '' }),
          alert({ pluginId: '10021', name: 'Nosniff missing', risk: 'Low', path: '/health', param: '' }),
          alert({ pluginId: '10094', name: 'Info', risk: 'Informational', path: '/health', param: '' }),
          alert({ pluginId: '40018', risk: 'High', confidence: 'False Positive', path: '/fp' }),
        ]),
      ],
      accepted: [],
      today: TODAY,
    });
    assert.equal(result.verdict, 'breach');
    assert.deepEqual(
      result.findings.map((f) => `${f.severity}:${f.id}`),
      ['block:10038:/docs', 'note:10021:/health', 'note:10094:/health'],
    );
    assert.equal(result.rows.length, 3);
  });

  it('Low and Informational alone pass', () => {
    const result = judge({
      scans: [scan([alert({ risk: 'Low' }), alert({ pluginId: '2', risk: 'Informational', path: '/x' })])],
      accepted: [],
      today: TODAY,
    });
    assert.equal(result.verdict, 'pass');
    assert.equal(checkVerdict(result), 'pass');
  });

  it('a live acceptance covers its alert, by plugin id and path pattern; another path still blocks', () => {
    const accepted = [{ alert: '10038', path: '^/docs', reason: 'CSP is not applicable', until: '2027-03-01' }];
    const result = judge({
      scans: [
        scan([
          alert({ pluginId: '10038', risk: 'Medium', path: '/docs', param: '' }),
          alert({ pluginId: '10038', risk: 'Medium', path: '/charges', param: '' }),
        ]),
      ],
      accepted,
      today: TODAY,
    });
    assert.equal(result.verdict, 'breach');
    assert.deepEqual(
      result.findings.filter((f) => f.severity === 'block').map((f) => f.id),
      ['10038:/charges'],
    );
    assert.deepEqual(
      result.rows.map((r) => [r.path, r.accepted, r.acceptedUntil]),
      [
        ['/docs', true, '2027-03-01'],
        ['/charges', false, undefined],
      ],
    );
    const only = judge({
      scans: [scan([alert({ pluginId: '10038', risk: 'Medium', path: '/docs', param: '' })])],
      accepted,
      today: TODAY,
    });
    assert.equal(only.verdict, 'pass');
  });

  it('an acceptance with no path covers every path; its last day still counts', () => {
    const accepted = [{ alert: '10038', reason: 'not applicable here', until: TODAY }];
    const result = judge({
      scans: [scan([alert({ pluginId: '10038', risk: 'Medium', path: '/anything' })])],
      accepted,
      today: TODAY,
    });
    assert.equal(result.verdict, 'pass');
  });

  it('an acceptance past its date makes approve findings, never a silent pass', () => {
    const result = judge({
      scans: [scan([alert({ pluginId: '10038', name: 'CSP', risk: 'Medium', path: '/docs', param: '' })])],
      accepted: [{ alert: '10038', path: '^/docs', reason: 'CSP is not applicable', until: '2026-12-07' }],
      today: TODAY,
    });
    assert.equal(result.verdict, 'needs-review');
    assert.deepEqual(
      result.findings.map((f) => f.severity),
      ['approve'],
    );
    assert.match(result.findings[0]?.detail ?? '', /accepted until 2026-12-07, which has passed/);
    assert.equal(result.rows[0]?.accepted, false);
    assert.equal(result.rows[0]?.acceptedUntil, '2026-12-07');
    assert.equal(checkVerdict(result), 'needs-review');
  });

  it('an expired entry beside a live one for the same alert still covers it', () => {
    const result = judge({
      scans: [scan([alert({ pluginId: '10038', risk: 'Medium', path: '/docs' })])],
      accepted: [
        { alert: '10038', reason: 'old reason here', until: '2026-01-01' },
        { alert: '10038', path: '^/docs', reason: 'renewed reason', until: '2027-01-01' },
      ],
      today: TODAY,
    });
    assert.equal(result.verdict, 'pass');
  });

  it('an accepted entry that matched nothing is a stale note', () => {
    const result = judge({
      scans: [scan([])],
      accepted: [{ alert: '10038', path: '^/docs', reason: 'CSP is not applicable', until: '2027-03-01' }],
      today: TODAY,
    });
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(
      result.findings.map((f) => f.severity),
      ['note'],
    );
    assert.match(result.findings[0]?.detail ?? '', /matched nothing/);
  });

  it('a scan cut by the time cap is inconclusive, never a pass', () => {
    const result = judge({
      scans: [scan([], { timedOut: true, report: undefined, exitCode: null })],
      accepted: [],
      today: TODAY,
    });
    assert.equal(result.verdict, 'inconclusive');
    assert.match(result.reasons.join('\n'), /time limit/);
    assert.equal(checkVerdict(result), 'inconclusive');
  });

  it('ZAP exiting abnormally is inconclusive; exit codes 0, 1 and 2 are results', () => {
    for (const code of [3, 137, null]) {
      const result = judge({ scans: [scan([], { exitCode: code })], accepted: [], today: TODAY });
      assert.equal(result.verdict, 'inconclusive', `exit ${code}`);
    }
    for (const code of [0, 1, 2])
      assert.equal(judge({ scans: [scan([], { exitCode: code })], accepted: [], today: TODAY }).verdict, 'pass');
  });

  it('zero requests, unknown requests and a missing or unparseable report are inconclusive', () => {
    for (const over of [{ requests: 0 }, { requests: undefined }, { report: undefined }]) {
      const result = judge({ scans: [scan([], over)], accepted: [], today: TODAY });
      assert.equal(result.verdict, 'inconclusive', JSON.stringify(over));
      assert.equal(checkVerdict(result), 'inconclusive');
    }
  });

  it('one good scan does not excuse another that measured nothing', () => {
    const result = judge({
      scans: [scan([]), scan([], { as: 'buyer', requests: 0 })],
      accepted: [],
      today: TODAY,
    });
    assert.equal(result.verdict, 'inconclusive');
    assert.match(result.reasons.join('\n'), /api scan as buyer: ZAP sent no request/);
  });

  it('a High alert in a cut scan is still a breach', () => {
    const result = judge({ scans: [scan([alert()], { timedOut: true })], accepted: [], today: TODAY });
    assert.equal(result.verdict, 'breach');
  });

  it('the same alert seen anonymously and as a user is one row', () => {
    const result = judge({ scans: [scan([alert()]), scan([alert()], { as: 'buyer' })], accepted: [], today: TODAY });
    assert.equal(result.rows.length, 1);
    assert.equal(result.findings.filter((f) => f.severity === 'block').length, 1);
  });

  it('a False Positive is dropped before rows merge: it never stands in for the same alert seen as real', () => {
    const fp = alert({ confidence: 'False Positive' });
    const real = alert({ confidence: 'Medium' });
    // Seen anonymously as real, as a user as a False Positive; and the other way round; and twice in one scan.
    for (const scans of [
      [scan([real]), scan([fp], { as: 'buyer' })],
      [scan([fp]), scan([real], { as: 'buyer' })],
      [scan([fp, real])],
      [scan([real, fp])],
    ]) {
      const result = judge({ scans, accepted: [], today: TODAY });
      assert.equal(result.verdict, 'breach');
      assert.equal(result.rows.length, 1);
      assert.equal(result.rows[0]?.confidence, 'Medium');
    }
    assert.equal(judge({ scans: [scan([fp])], accepted: [], today: TODAY }).rows.length, 0);
  });

  it('a risk or confidence code that is not one digit counts as High, never as the first level', () => {
    for (const code of ['', ' ', null, undefined, '1.5', '03', '3 ', 'x', [], {}]) {
      const report = parseZapReport(
        zapJson([{ pluginid: '7', name: 'Odd', riskcode: code, confidence: '2', instances: [{ uri: 'http://a/x' }] }]),
      );
      assert.equal(report?.alerts[0]?.risk, 'High', `riskcode ${JSON.stringify(code)}`);
      const unsure = parseZapReport(
        zapJson([{ pluginid: '7', name: 'Odd', riskcode: '3', confidence: code, instances: [{ uri: 'http://a/x' }] }]),
      );
      assert.equal(unsure?.alerts[0]?.confidence, 'High', `confidence ${JSON.stringify(code)}`);
    }
    // Real codes, as text or as numbers.
    const real = parseZapReport(
      zapJson([{ pluginid: '7', name: 'Ok', riskcode: 1, confidence: '0', instances: [{ uri: 'http://a/x' }] }]),
    );
    assert.deepEqual([real?.alerts[0]?.risk, real?.alerts[0]?.confidence], ['Low', 'False Positive']);
  });

  describe('a scan as a user that was not let in', () => {
    const user = (statuses: Record<string, number>, over: Partial<ScanOutcome> = {}) =>
      scan([], { as: 'buyer', statuses, ...over });
    const verdictOf = (scans: ScanOutcome[]) => judge({ scans, accepted: [], today: TODAY });

    it('is inconclusive when 90 % or more of its answers were 401 or 403', () => {
      const result = verdictOf([scan([]), user({ '200': 10, '401': 70, '403': 20 })]);
      assert.equal(result.verdict, 'inconclusive');
      assert.match(result.reasons.join('\n'), /api scan as buyer: 90 % of 100 answers were 401 or 403/);
      assert.equal(verdictOf([scan([]), user({ '200': 11, '401': 89 })]).verdict, 'pass');
    });

    it('is inconclusive when it is not clearly below anonymous, which was turned away', () => {
      const anon = scan([], { statuses: { '200': 20, '401': 80 } });
      assert.equal(verdictOf([anon, user({ '200': 25, '401': 75 })]).verdict, 'inconclusive');
      assert.match(verdictOf([anon, user({ '200': 25, '401': 75 })]).reasons.join('\n'), /not clearly let in/);
      assert.equal(verdictOf([anon, user({ '200': 90, '401': 10 })]).verdict, 'pass');
    });

    it('a public API where nobody is turned away is no problem', () => {
      assert.equal(verdictOf([scan([]), user({ '200': 100 })]).verdict, 'pass');
    });

    it('the 401 and 403 of anonymous are no problem by themselves', () => {
      assert.equal(verdictOf([scan([], { statuses: { '200': 5, '401': 95 } }), user({ '200': 100 })]).verdict, 'pass');
    });
  });

  it('a target that answered almost only 404 is inconclusive; so are unreadable response codes', () => {
    const notFound = judge({ scans: [scan([], { statuses: { '404': 95, '200': 5 } })], accepted: [], today: TODAY });
    assert.equal(notFound.verdict, 'inconclusive');
    assert.match(notFound.reasons.join('\n'), /95 % of 100 answers were 404/);
    for (const statuses of [undefined, {}]) {
      const result = judge({ scans: [scan([], { statuses })], accepted: [], today: TODAY });
      assert.equal(result.verdict, 'inconclusive');
      assert.match(result.reasons.join('\n'), /response codes of the app could not be read/);
    }
  });

  it('a scan that was never started says so, once', () => {
    const result = judge({
      scans: [
        scan([]),
        scan([], { as: 'buyer', notStarted: true, timedOut: true, requests: undefined, report: undefined }),
      ],
      accepted: [],
      today: TODAY,
    });
    assert.equal(result.verdict, 'inconclusive');
    assert.deepEqual(result.reasons, [
      'api scan as buyer: not started: the time limit (maxMinutes) was used up by the scans before it',
    ]);
  });

  it('an acceptance that pins a risk does not cover an alert that rose above it', () => {
    const pinned = [{ alert: '10038', risk: 'Medium' as const, reason: 'CSP is not applicable', until: '2027-03-01' }];
    const medium = judge({
      scans: [scan([alert({ pluginId: '10038', risk: 'Medium' })])],
      accepted: pinned,
      today: TODAY,
    });
    assert.equal(medium.verdict, 'pass');
    const high = judge({ scans: [scan([alert({ pluginId: '10038', risk: 'High' })])], accepted: pinned, today: TODAY });
    assert.equal(high.verdict, 'needs-review');
    assert.match(high.findings[0]?.detail ?? '', /accepted only up to risk Medium, and it is now High/);
    assert.equal(high.rows[0]?.accepted, false);
  });

  describe('masking', () => {
    it('masks the pieces of a cookie or a list, split on ; , = and white space', () => {
      const secret = 'session=AbCdEf0123456789xyz; theme=dark-mode-long';
      const masked = maskEvidence('reflected AbCdEf0123456789xyz and theme dark-mode-long end', [secret]);
      assert.doesNotMatch(masked, /AbCdEf0123456789xyz/);
      assert.doesNotMatch(masked, /dark-mode-long/);
      assert.doesNotMatch(maskEvidence('Cookie: sid=AbCdEf0123456789xyz', ['sid=AbCdEf0123456789xyz']), /AbCdEf01/);
    });

    it('masks a credential that went through JSON, HTML, a form post or base64', () => {
      const secret = 'svc:\u00ff\u00fe\u00fdpass-long?>?';
      const base64 = Buffer.from(secret).toString('base64');
      assert.match(base64, /\//, 'the fixture must hold a slash in its base64 form');
      const forms = [
        base64,
        base64.replace(/\//g, '\\/'),
        base64.replace(/\//g, '&#x2F;'),
        encodeURIComponent(secret),
        encodeURIComponent(secret).replace(/%20/g, '+'),
        JSON.stringify(secret).slice(1, -1),
        secret.replace(/>/g, '&gt;'),
      ];
      for (const form of forms) {
        const masked = maskEvidence(`before ${form} after`, [secret]);
        assert.equal(masked, 'before <redacted> after', form);
      }
      const token = 'tok_ab+cd/ef==1234567890';
      for (const form of [
        token,
        token.replace(/\//g, '\\/'),
        token.replace(/\//g, '&#x2F;'),
        token.replace(/\+/g, '%2B'),
      ])
        assert.doesNotMatch(maskEvidence(`x ${form} y`, [token]), /1234567890/, form);
    });
  });
});
