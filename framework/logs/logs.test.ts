import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { inspect } from 'node:util';
import { analyze, contractProblems, type LogFinding } from './analyze.ts';
import { captureFileOf, countLines, logsDirOf, settleCapture, type CaptureInfo } from './capture.ts';
import { DEFAULT_LOGS, parseLogs, type LogsConfig } from './config.ts';
import { createScanner, newScanState, plausibleIin, type KnownValue } from './detect.ts';
import { judgeLogs, readCaptureLines } from './evidence.ts';
import { environmentSecrets, recordCode, recordedKnown, recordKnown } from './known.ts';
import { newTraceId, parseLine, traceIdsOf, traceparentOf } from './lines.ts';
import { Logs } from './logs.ts';
import { readTestWindows, recordTestWindow } from './trace.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-logs-'));
  temps.push(dir);
  return dir;
};

// Card numbers from the documented test ranges (docs/terminals.md) and vgate's invented range (prefix 999999).
const VISA = '4111111111111111';
const MASTERCARD = '5555555555554444';
const AMEX = '378282246310005';
const MC_2SERIES = '2223003122003222';
const INVENTED = '9999990000000008';
const OTP = '482916';

const sensitive = (patterns: Record<string, string> = {}, allow: string[] = [], disable: string[] = []) =>
  parseLogs({ sensitive: { patterns, allow, disable } }).sensitive;
const scan = (text: string, known: KnownValue[] = [], config = sensitive()) =>
  createScanner(config, known).hits(text, newScanState());
const names = (text: string, known?: KnownValue[], config?: ReturnType<typeof sensitive>) =>
  scan(text, known, config).map((h) => `${h.detector}:${h.name}`);

describe('logs: parseLogs', () => {
  it('has defaults when nothing is declared, and says so', () => {
    const config = parseLogs(undefined);
    assert.equal(config.declared, false);
    assert.deepEqual(config, DEFAULT_LOGS);
    assert.equal(config.traceField, 'traceId');
    assert.equal(config.levelField, 'level');
  });

  it('reads a full block', () => {
    const config = parseLogs({
      format: 'json',
      required: ['timestamp', 'level', 'message', 'traceId'],
      levels: ['debug', 'info', 'warn', 'error'],
      traceField: 'trace.id',
      startup: 'lenient',
      sensitive: { disable: ['pan'], patterns: { nik: '\\b[1-9]\\d{15}\\b' }, allow: ['^41'] },
    });
    assert.equal(config.declared, true);
    assert.equal(config.format, 'json');
    assert.equal(config.startup, 'lenient');
    assert.deepEqual(config.sensitive.disable, ['pan']);
    assert.equal(config.traceField, 'trace.id');
  });

  it('refuses what it would have to guess', () => {
    const bad = (raw: unknown) => assert.throws(() => parseLogs(raw), /logs/);
    bad('json');
    bad({ formats: 'json' });
    bad({ format: 'yaml' });
    bad({ format: 'text', required: ['level'] });
    bad({ required: ['level'] });
    bad({ format: 'json', required: [] });
    bad({ format: 'json', required: ['level', 'level'] });
    bad({ format: 'json', levels: ['info', ''] });
    bad({ startup: 'sloppy' });
    bad({ levelField: 'bad name' });
    bad({ sensitive: { disable: ['everything'] } });
    bad({ sensitive: { extra: true } });
    bad({ sensitive: { patterns: { nik: '(' } } });
    bad({ sensitive: { patterns: { nik: '' } } });
    bad({ sensitive: { patterns: { nik: 'x*' } } });
    bad({ sensitive: { patterns: { '1bad': 'x' } } });
    bad({ sensitive: { allow: ['['] } });
    bad({ sensitive: { allow: [''] } });
  });

  it('names the pattern whose source is not a regular expression', () => {
    assert.throws(
      () => parseLogs({ sensitive: { patterns: { nik: '(' } } }),
      /logs\.sensitive\.patterns\.nik is not a valid regular expression/,
    );
  });
});

describe('logs: the pan detector', () => {
  it('finds card numbers, whole or grouped', () => {
    for (const pan of [VISA, MASTERCARD, AMEX, MC_2SERIES]) {
      assert.deepEqual(names(`charge for ${pan} failed`), ['pan:card number'], pan);
    }
    assert.deepEqual(names('card 4111 1111 1111 1111 declined'), ['pan:card number']);
    assert.deepEqual(names('card 4111-1111-1111-1111 declined'), ['pan:card number']);
    assert.deepEqual(names('amex 3782 822463 10005'), ['pan:card number']);
    assert.deepEqual(names(`{"card":"${VISA}","amount":1}`), ['pan:card number']);
  });

  it('keeps the first 6 and last 4 digits of the mask, as M6 does', () => {
    const [hit] = scan(`pan=${VISA}`);
    assert.equal(hit.masked, '411111******1111');
  });

  it('finds a card number next to other numbers in a sentence', () => {
    assert.deepEqual(names(`paid ${VISA} 5 times`), ['pan:card number']);
  });

  it('does not raise what is not a card number', () => {
    const quiet = (text: string) => assert.deepEqual(names(text), [], text);
    quiet('order 4111111111111112 created'); // 16 digits, fails Luhn
    quiet('pan=411111******1111'); // already masked
    quiet('pan=4111 11** **** 1111');
    quiet('request 550e8400-e29b-41d4-a716-446655440000 done'); // a UUID
    quiet('id 12345678-1234-1234-1234-123456789012'); // an all-digit UUID: 32 digits
    quiet('at 2026-12-11T10:00:00.123456789Z'); // a timestamp
    quiet('at 1765432100000'); // epoch milliseconds
    quiet('stamp 20261211100000'); // a compact timestamp: no card starts 20
    quiet(`ratio 0.${VISA.slice(1)}`); // the tail of a decimal number
    quiet(`ratio 1.${VISA}`);
    quiet(`id a${VISA}b`); // inside a hex-like identifier
    quiet(`phone +628123456789012`);
    quiet(`call ${INVENTED}`); // vgate's invented range starts with 9: `known` is what finds those
  });

  it('knows which first digits cards use', () => {
    assert.equal(plausibleIin(VISA), true);
    assert.equal(plausibleIin(MC_2SERIES), true);
    assert.equal(plausibleIin('2013000000000000'), false);
    assert.equal(plausibleIin('1111111111111111'), false);
    assert.equal(plausibleIin(INVENTED), false);
  });
});

describe('logs: the secret detector', () => {
  const jwt = (header: object) =>
    `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from('{"sub":"u1"}').toString('base64url')}.c2lnbmF0dXJl`;

  it('finds a Bearer token, a JWT, a PEM key and a password with a value', () => {
    assert.deepEqual(names('Authorization: Bearer 9f8e7d6c5b4a3210abcd'), ['secret:bearer']);
    assert.deepEqual(names(`token ${jwt({ alg: 'HS256', typ: 'JWT' })} issued`), ['secret:jwt']);
    assert.deepEqual(names('login password=hunter2 user=ayu'), ['secret:password']);
    assert.deepEqual(names('{"password":"hunter2","user":"ayu"}'), ['secret:password']);
    assert.deepEqual(names("body: {'password': 'hunter2'}"), ['secret:password']);
    assert.deepEqual(names('a=1&passwd=hunter2&b=2'), ['secret:password']);
  });

  it('masks only the value of a password, never the key', () => {
    const scanner = createScanner(sensitive());
    assert.equal(scanner.mask('{"password":"hunter2","user":"ayu"}'), '{"password":"<7 bytes>","user":"ayu"}');
    assert.equal(scanner.mask('password=hunter2 next'), 'password=<7 bytes> next');
    assert.equal(scanner.mask('Bearer 9f8e7d6c5b4a'), 'Bearer <12 bytes>');
  });

  it('follows a PEM private key across lines', () => {
    const scanner = createScanner(sensitive());
    const state = newScanState();
    const lines = [
      'key follows -----BEGIN RSA PRIVATE KEY-----', // gitleaks:allow (invented test value for the detector)
      'MIIEowIBAAKCAQEA1234567890abcdef',
      'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ',
      '-----END RSA PRIVATE KEY----- done',
      'ordinary line',
    ];
    const masked = lines.map((l) => scanner.mask(l, state));
    assert.match(masked[0], /^key follows <\d+ bytes>$/);
    assert.match(masked[1], /^<\d+ bytes>$/);
    assert.match(masked[2], /^<\d+ bytes>$/);
    assert.match(masked[3], /^<\d+ bytes> done$/);
    assert.equal(masked[4], 'ordinary line');
    assert.deepEqual(names('-----BEGIN PRIVATE KEY----- MIIE -----END PRIVATE KEY-----'), ['secret:private-key']); // gitleaks:allow (invented test value for the detector)
    assert.deepEqual(names('-----BEGIN PUBLIC KEY-----'), []);
  });

  it('does not raise prose, placeholders or other fields', () => {
    const quiet = (text: string) => assert.deepEqual(names(text), [], text);
    quiet('send the Bearer token in the header');
    quiet('Bearer authentication failed');
    quiet('the password was reset');
    quiet('password=');
    quiet('password: ***');
    quiet('{"password":""}');
    quiet('{"password":null}');
    quiet('{"password":"<7 bytes>"}');
    quiet('password=[REDACTED]');
    quiet('password=${DB_PASSWORD}');
    quiet('{"password_hash":"abc123"}');
    quiet('passwordless login enabled');
    quiet(`token ${jwt({ typ: 'JWT' })}`); // decodes to JSON but has no alg
    quiet('version 1.2.3 of com.example.service');
    quiet('eyJhbGciOi.notbase64json.sig');
  });
});

describe('logs: the patterns detector and allow', () => {
  const config = sensitive({ nik: '\\b[1-9]\\d{15}\\b', phone: '\\+62\\d{8,12}' });

  it("finds the service's own patterns, by name", () => {
    assert.deepEqual(names('nik 3171234567890002 saved', undefined, config), ['patterns:nik']);
    // A sixteen-digit identity number that is also a card number is one: the card detector goes first.
    assert.deepEqual(names('nik 3171234567890001 saved', undefined, config), ['pan:card number']);
    assert.deepEqual(names('call +628123456789', undefined, config), ['patterns:phone']);
    assert.deepEqual(names('call 08123456789', undefined, config), []);
  });

  it('masks a pattern hit by its length', () => {
    const scanner = createScanner(config);
    assert.equal(scanner.mask('call +628123456789 now'), 'call <13 bytes> now');
  });

  it('lets the masked form of a hit through when allow says so, never a known value', () => {
    const allowed = sensitive({}, ['^411111\\*{6}1111$']);
    assert.deepEqual(names(`card ${VISA}`, undefined, allowed), []);
    assert.deepEqual(names(`card ${MASTERCARD}`, undefined, allowed), ['pan:card number']);
    const known: KnownValue[] = [{ value: VISA, kind: 'pan', label: 'terminal edc1 card number' }];
    assert.deepEqual(names(`card ${VISA}`, known, allowed), ['known:terminal edc1 card number']);
  });
});

describe('logs: the known detector', () => {
  const known: KnownValue[] = [
    { value: OTP, kind: 'otp', label: 'one-time code' },
    { value: INVENTED, kind: 'pan', label: 'terminal edc1 card number' },
    { value: 'p4ss/w0rd"x', kind: 'password', label: 'user ops password' },
    { value: 'abc', kind: 'custom', label: 'too short' },
    { value: 'sk_live_51Hq0aZZZZZZ', kind: 'token', label: 'user ops token' }, // gitleaks:allow (invented test value for the detector)
  ];

  it('finds exact values, with zero false positives around them', () => {
    assert.deepEqual(names(`kode ${OTP}`, known), ['known:one-time code']);
    assert.deepEqual(names(`card ${INVENTED}`, known), ['known:terminal edc1 card number']);
    assert.deepEqual(names('using sk_live_51Hq0aZZZZZZ now', known), ['known:user ops token']); // gitleaks:allow (invented test value for the detector)
    // Not the code: a longer digit run, or another number.
    assert.deepEqual(names(`id 1${OTP}`, known), []);
    assert.deepEqual(names(`id ${OTP}7`, known), []);
    assert.deepEqual(names('kode 482917', known), []);
  });

  it('finds a value as a log line may print it: URL-encoded or inside a JSON string', () => {
    assert.deepEqual(names(`q=${encodeURIComponent('p4ss/w0rd"x')}`, known), ['known:user ops password']);
    assert.deepEqual(names(JSON.stringify({ pw: 'p4ss/w0rd"x' }), known), ['known:user ops password']);
  });

  it('does not search values shorter than four characters, and says which', () => {
    const scanner = createScanner(sensitive(), known);
    assert.deepEqual(scanner.skipped, ['too short (shorter than 4 characters)']);
    assert.deepEqual(scanner.hits('abc abc abc'), []);
  });

  it('masks a card number first 6 and last 4 and anything else by its length', () => {
    const scanner = createScanner(sensitive(), known);
    assert.equal(scanner.mask(`card ${INVENTED} kode ${OTP}`), 'card 999999******0008 kode <6 bytes>');
  });

  it('lets a known value win over another detector on the same text', () => {
    const visa: KnownValue[] = [{ value: VISA, kind: 'pan', label: 'terminal edc1 card number' }];
    assert.deepEqual(names(`card ${VISA}`, visa), ['known:terminal edc1 card number']);
    const pw: KnownValue[] = [{ value: 'hunter2', kind: 'password', label: 'user ops password' }];
    assert.deepEqual(names('password=hunter2', pw), ['known:user ops password']);
  });

  it('does not search a secret that is also an ordinary setting, and says so', () => {
    const secrets = environmentSecrets(
      [
        {
          name: 'postgres',
          kind: {
            environment: () => ({
              POSTGRES_USER: 'remit',
              POSTGRES_DB: 'remit',
              POSTGRES_PASSWORD: 'remit',
              API_TOKEN: 'tok-9f8e7d',
            }),
          },
          ctx: {},
        },
      ],
      { REMIT_API_KEY: 'remit-key-123', KEYCLOAK_URL: 'http://keycloak:8080', PLAIN: 'x' },
    );
    assert.deepEqual(secrets.values.map((v) => v.source).sort(), ['app.REMIT_API_KEY', 'postgres.API_TOKEN']);
    assert.equal(secrets.ambiguous.length, 1);
    assert.match(secrets.ambiguous[0], /^postgres\.POSTGRES_PASSWORD \(/);
    assert.ok(!JSON.stringify(secrets.ambiguous).includes('"remit"'));
  });
});

describe('logs: lines and traces', () => {
  it('reads Docker timestamps and JSON objects', () => {
    const line = parseLine('2026-12-11T10:00:00.123456789Z {"level":"info","traceId":"x"}', 7, true);
    assert.equal(line.n, 7);
    assert.equal(line.at, Date.parse('2026-12-11T10:00:00.123Z'));
    assert.deepEqual(line.json, { level: 'info', traceId: 'x' });
    const plain = parseLine('2026-12-11T10:00:00Z listening', 1, false);
    assert.equal(plain.at, undefined);
    assert.equal(plain.json, null);
    assert.equal(parseLine('[1,2]', 1, false).json, null);
  });

  it('finds the trace id in the field the service names, and anywhere in a text line', () => {
    const id = newTraceId();
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.deepEqual(traceIdsOf(parseLine(`{"traceId":"${id}"}`, 1, false), 'traceId'), [id]);
    assert.deepEqual(traceIdsOf(parseLine(`{"trace":{"id":"${id.toUpperCase()}"}}`, 1, false), 'trace.id'), [id]);
    assert.deepEqual(traceIdsOf(parseLine(`{"traceparent":"${traceparentOf(id)}"}`, 1, false), 'traceparent'), [id]);
    assert.deepEqual(traceIdsOf(parseLine(`GET /x trace=${id} ok`, 1, false), 'traceId'), [id]);
    assert.deepEqual(traceIdsOf(parseLine(`{"other":"${id}"}`, 1, false), 'traceId'), []);
  });

  it('builds a W3C traceparent', () => {
    assert.match(traceparentOf(newTraceId()), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });
});

// A capture of a few tests' lines, for the analysis.
const T1 = newTraceId();
const T2 = newTraceId();
const WINDOWS = [
  {
    test: 'remit › transfer one',
    traceId: T1,
    startedAt: '2026-12-11T10:00:00.000Z',
    endedAt: '2026-12-11T10:00:05.000Z',
  },
  {
    test: 'remit › transfer two',
    traceId: T2,
    startedAt: '2026-12-11T10:00:03.000Z',
    endedAt: '2026-12-11T10:00:09.000Z',
  },
];
const stamp = (second: number, body: string) =>
  `2026-12-11T10:00:${String(second).padStart(2, '0')}.000000000Z ${body}`;
const jsonLine = (fields: Record<string, unknown>) =>
  JSON.stringify({ timestamp: '2026-12-11T10:00:00Z', level: 'info', message: 'ok', traceId: T1, ...fields });
const linesOf = (...raw: string[]) => raw.map((text, i) => parseLine(text, i + 1, true));

describe('logs: analyze', () => {
  const run = (raw: string[], config: LogsConfig = parseLogs(undefined), known: KnownValue[] = []) =>
    analyze({ lines: linesOf(...raw), config, known, windows: WINDOWS });

  it('attributes a line to the test whose trace id it carries', () => {
    const { findings, facts } = run([stamp(1, jsonLine({ message: `card ${VISA}`, traceId: T2 }))]);
    assert.equal(findings.length, 1);
    assert.deepEqual(findings[0].tests, ['remit › transfer two']);
    assert.equal(findings[0].attribution, 'trace');
    assert.equal(facts.attributed, 1);
    assert.equal(facts.windowed, 0);
  });

  it('attributes a line with no trace id by time, and says it may belong to several tests', () => {
    const { findings, facts } = run([stamp(4, `card ${VISA} charged`)]);
    assert.equal(findings[0].attribution, 'window');
    assert.deepEqual(findings[0].tests.sort(), ['remit › transfer one', 'remit › transfer two']);
    assert.match(findings[0].note ?? '', /may belong to any of the 2 test/);
    assert.equal(facts.windowed, 1);
  });

  it("leaves a line to the run when no test was running or its trace id is nobody's", () => {
    const { findings } = run([stamp(30, `card ${VISA}`), stamp(1, `card ${VISA} ${newTraceId()}`)]);
    assert.deepEqual(
      findings.map((f) => [f.attribution, f.tests.length]),
      [
        ['run', 0],
        ['window', 1],
      ],
    );
    assert.match(findings[0].note ?? '', /start-up or background work/);
    assert.match(findings[1].note ?? '', /belongs to no test this run recorded|may belong/);
  });

  it("takes Docker's clock skew into account", () => {
    const lines = linesOf(stamp(12, `card ${VISA}`)); // 12 s on Docker's clock, 9 s here: still test two
    const skewed = analyze({ lines, config: parseLogs(undefined), known: [], windows: WINDOWS, clockSkewMs: 3_000 });
    assert.deepEqual(skewed.findings[0].tests, ['remit › transfer two']);
    const straight = analyze({ lines, config: parseLogs(undefined), known: [], windows: WINDOWS });
    assert.equal(straight.findings[0].attribution, 'run');
  });

  it('never repeats a value in a finding: the line is masked, for every detector', () => {
    const known: KnownValue[] = [
      { value: OTP, kind: 'otp', label: 'one-time code' },
      { value: INVENTED, kind: 'pan', label: 'terminal edc1 card number' },
    ];
    const config = parseLogs({ sensitive: { patterns: { nik: '\\b[1-9]\\d{15}\\b' } } });
    const text = stamp(
      1,
      `${jsonLine({ message: `a ${VISA} b ${OTP} c ${INVENTED} d Bearer 9f8e7d6c5b4a3210 e password=hunter2 f nik 3171234567890002` })}`,
    );
    const { findings } = run([text], config, known);
    assert.equal(
      new Set(findings.map((f) => f.detector)).size,
      4,
      `all four detectors fire: ${findings.map((f) => f.detector).join(',')}`,
    );
    const everything = JSON.stringify(findings);
    for (const secret of [VISA, OTP, INVENTED, '9f8e7d6c5b4a3210', 'hunter2', '3171234567890002'])
      assert.ok(!everything.includes(secret), `${secret} must not be in a finding`);
    assert.match(findings[0].masked, /411111\*{6}1111/);
  });

  it('groups the matches of one detector on a line into one finding with their count', () => {
    const { findings } = run([stamp(1, `a ${VISA} b ${MASTERCARD}`)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].count, 2);
  });

  it('does not fail a detector the service turned off, but still masks what it shows', () => {
    const config = parseLogs({ format: 'json', sensitive: { disable: ['pan'] } });
    const { findings, facts } = run([stamp(1, jsonLine({ message: `card ${VISA}` })), stamp(2, 'plain text')], config);
    assert.deepEqual(
      findings.map((f) => f.kind),
      ['contract'],
    );
    assert.ok(!findings[0].masked.includes(VISA), 'a contract finding shows the line masked too');
    assert.equal(facts.findings.sensitive, 0);
  });

  it('checks a JSON contract: a line that is not JSON, a missing field, an unknown level', () => {
    const config = parseLogs({
      format: 'json',
      required: ['timestamp', 'level', 'message', 'traceId'],
      levels: ['debug', 'info', 'warn', 'error'],
    });
    const { findings, facts } = run(
      [
        stamp(1, jsonLine({})),
        stamp(1, 'Server listening on 8080'),
        stamp(1, '{"level":"info","message":"no time"}'),
        stamp(1, jsonLine({ level: 'fatal' })),
        stamp(1, jsonLine({ level: undefined })),
        stamp(1, ''),
      ],
      config,
    );
    assert.deepEqual(
      findings.map((f) => [f.line, f.name, f.message]),
      [
        [2, 'not-json', 'the line is not one JSON object'],
        [3, 'missing-field', 'missing field(s) timestamp, traceId'],
        [4, 'level', 'level "fatal" is not one of debug, info, warn, error'],
        [5, 'missing-field', 'missing field(s) level'],
      ],
    );
    assert.deepEqual(facts.findings.byDetector, { contract: 4 });
    assert.equal(facts.findings.contract, 4);
  });

  it('exempts start-up lines only when the service says lenient', () => {
    const base = { format: 'json', required: ['level'] };
    const lines = [stamp(1, 'banner: starting'), stamp(20, 'not json after ready')];
    const ready = Date.parse('2026-12-11T10:00:10Z');
    const strict = analyze({
      lines: linesOf(...lines),
      config: parseLogs(base),
      known: [],
      windows: [],
      readyAt: ready,
    });
    assert.deepEqual(
      strict.findings.map((f) => f.line),
      [1, 2],
    );
    const lenient = analyze({
      lines: linesOf(...lines),
      config: parseLogs({ ...base, startup: 'lenient' }),
      known: [],
      windows: [],
      readyAt: ready,
    });
    assert.deepEqual(
      lenient.findings.map((f) => f.line),
      [2],
    );
    // A host app's output has no timestamps: the line count when it was ready says where start-up ends.
    const host = analyze({
      lines: ['banner', 'also a banner', 'late'].map((t, i) => parseLine(t, i + 1, false)),
      config: parseLogs({ ...base, startup: 'lenient' }),
      known: [],
      windows: [],
      readyLine: 2,
    });
    assert.deepEqual(
      host.findings.map((f) => f.line),
      [3],
    );
  });

  it('still looks for sensitive data in start-up lines, and checks no contract for text format', () => {
    const lenient = parseLogs({ format: 'json', startup: 'lenient' });
    const { findings } = analyze({
      lines: linesOf(stamp(1, `banner card ${VISA}`)),
      config: lenient,
      known: [],
      windows: [],
      readyAt: Date.parse('2026-12-11T10:00:10Z'),
    });
    assert.deepEqual(
      findings.map((f) => f.kind),
      ['sensitive'],
    );
    assert.deepEqual(contractProblems(parseLine('anything', 1, false), parseLogs({ format: 'text' })), []);
  });

  it('counts what it captured and lists the first 20 findings only', () => {
    const lines = Array.from({ length: 30 }, (_, i) => stamp(1, `card ${VISA} #${i}`));
    const { facts, findings } = run(lines);
    assert.equal(facts.captured, 30);
    assert.equal(findings.length, 30);
    assert.equal(facts.first.length, 20);
    assert.deepEqual(facts.findings.byDetector, { pan: 30 });
  });

  it('is clean for an ordinary log', () => {
    const { facts } = run([
      stamp(1, jsonLine({ message: 'transfer completed id TRF-0123456789ABCDEF amount 150000' })),
      stamp(2, 'GET /health 200 3ms request 550e8400-e29b-41d4-a716-446655440000'),
    ]);
    assert.equal(facts.findings.total, 0);
    assert.equal(facts.unmeasured, undefined);
  });
});

// ---- the capture on disk -------------------------------------------------------------------------------------------

const SERVICE = 'logsvc';
function capture(options: {
  lines?: string[];
  kind?: 'docker' | 'host';
  pid?: number;
  readyLine?: number;
  windows?: typeof WINDOWS;
  known?: KnownValue[];
}): string {
  const reports = temp();
  const dir = logsDirOf(reports, SERVICE);
  mkdirSync(dir, { recursive: true });
  const info: CaptureInfo = {
    schema: 'vgate.logs-capture/1',
    service: SERVICE,
    kind: options.kind ?? 'host',
    pid: options.pid ?? process.pid,
    stamped: (options.kind ?? 'host') === 'docker',
    startedAt: '2026-12-11T10:00:00.000Z',
    clockSkewMs: 0,
    ...(options.readyLine === undefined ? {} : { readyLine: options.readyLine }),
  };
  writeFileSync(join(dir, 'capture.json'), JSON.stringify(info));
  writeFileSync(captureFileOf(reports, SERVICE), (options.lines ?? []).map((l) => `${l}\n`).join(''));
  for (const w of options.windows ?? []) recordTestWindow(dir, 0, w);
  for (const k of options.known ?? []) recordKnown(k.kind, k.value, k.label, { service: SERVICE, reportsDir: reports });
  return reports;
}
const svcOf = (logs?: unknown, environment = true) =>
  ({
    name: SERVICE,
    logs: parseLogs(logs),
    env: { users: { ops: { token: 'ops-secret-token-1' } } },
    environment: environment ? ({} as never) : undefined,
  }) as unknown as Parameters<typeof judgeLogs>[0];

describe('logs: judging a capture', () => {
  it('writes masked findings and the facts of a capture that holds a leak', async () => {
    const reports = capture({
      lines: [jsonLine({ message: 'started' }), jsonLine({ message: `card ${VISA}`, traceId: T1 })],
      windows: WINDOWS,
    });
    const facts = await judgeLogs(svcOf({ format: 'json' }), reports);
    assert.ok(facts);
    assert.equal(facts.unmeasured, undefined);
    assert.equal(facts.captured, 2);
    assert.equal(facts.findings.sensitive, 1);
    const file = readFileSync(join(reports, 'logs', 'findings.jsonl'), 'utf8');
    assert.ok(!file.includes(VISA), 'the findings file never holds the value');
    const finding = JSON.parse(file.trim()) as LogFinding & { service: string };
    assert.equal(finding.service, SERVICE);
    assert.equal(finding.line, 2);
    assert.deepEqual(finding.tests, ['remit › transfer one']);
  });

  it('knows the values the helpers recorded, the seeded users and the environment', async () => {
    const reports = capture({
      lines: [
        jsonLine({ message: `otp ${OTP}` }),
        jsonLine({ message: 'auth ops-secret-token-1' }),
        jsonLine({ message: 'db hunter22-db-pass' }),
        jsonLine({ message: 'clean' }),
      ],
      known: [{ value: OTP, kind: 'otp', label: 'one-time code received by sms' }],
    });
    writeFileSync(
      join(logsDirOf(reports, SERVICE), 'secrets.json'),
      JSON.stringify({
        values: [{ value: 'hunter22-db-pass', source: 'postgres.POSTGRES_PASSWORD' }],
        ambiguous: ['x.PASSWORD (the same text as an ordinary setting)'],
      }),
    );
    const facts = await judgeLogs(svcOf(), reports);
    assert.deepEqual(
      facts!.first.map((f) => [f.line, f.detector, f.name]),
      [
        [1, 'known', 'one-time code received by sms'],
        [2, 'known', 'user ops token'],
        [3, 'known', 'postgres.POSTGRES_PASSWORD'],
      ],
    );
    assert.deepEqual(facts!.skippedKnown, ['x.PASSWORD (the same text as an ordinary setting)']);
    assert.ok(!readFileSync(join(reports, 'logs', 'findings.jsonl'), 'utf8').includes(OTP));
  });

  it('is clean only when a capture ran and held lines', async () => {
    const reports = capture({ lines: [jsonLine({ message: 'transfer completed' })], windows: WINDOWS });
    const facts = await judgeLogs(svcOf(), reports);
    assert.equal(facts!.findings.total, 0);
    assert.equal(facts!.unmeasured, undefined);
    assert.equal(facts!.captured, 1);
  });

  it('is unmeasured, never clean, when the capture stopped', async () => {
    // A pid no process has: the follower of a container capture is gone.
    const reports = capture({ kind: 'docker', pid: 2 ** 22 + 12345, lines: [stamp(1, jsonLine({}))] });
    const facts = await judgeLogs(svcOf(), reports, { settle: { expected: () => Promise.resolve(undefined) } });
    assert.match(facts!.unmeasured ?? '', /log follower \(pid \d+\) is no longer running/);
    assert.equal(facts!.findings.total, 0);
  });

  it('is unmeasured when the capture lost lines Docker still has', async () => {
    const reports = capture({ kind: 'docker', lines: [stamp(1, jsonLine({})), stamp(2, jsonLine({}))] });
    const facts = await judgeLogs(svcOf(), reports, {
      settle: { expected: () => Promise.resolve(5), timeoutMs: 100 },
    });
    assert.match(facts!.unmeasured ?? '', /holds 2 of the 5 lines Docker has: lines were lost/);
  });

  it('waits for the capture to catch up with Docker before it judges', async () => {
    const reports = capture({ kind: 'docker', lines: [stamp(1, jsonLine({}))] });
    let polls = 0;
    const facts = await judgeLogs(svcOf(), reports, {
      settle: {
        expected: () => Promise.resolve(2),
        held: () => {
          polls++;
          if (polls === 3)
            appendFileSync(captureFileOf(reports, SERVICE), `${stamp(2, jsonLine({ message: `late ${VISA}` }))}\n`);
          return Promise.resolve(polls < 3 ? 1 : 2);
        },
        timeoutMs: 5_000,
      },
    });
    assert.equal(facts!.unmeasured, undefined);
    assert.equal(facts!.captured, 2);
    assert.equal(facts!.findings.sensitive, 1);
  });

  it('is unmeasured when the capture holds no line at all', async () => {
    const reports = capture({ lines: [] });
    const facts = await judgeLogs(svcOf(), reports);
    assert.match(facts!.unmeasured ?? '', /holds no line/);
  });

  it('reports leaks it found even when the capture was not whole', async () => {
    const reports = capture({ kind: 'docker', pid: 2 ** 22 + 12345, lines: [stamp(1, `card ${VISA}`)] });
    const facts = await judgeLogs(svcOf(), reports, { settle: { expected: () => Promise.resolve(undefined) } });
    assert.equal(facts!.findings.sensitive, 1);
    assert.ok(facts!.unmeasured);
  });

  it('says nothing for a service with no capture that declares no logs, and not measured for one that does', async () => {
    const reports = temp();
    assert.equal(await judgeLogs(svcOf(undefined, false), reports), undefined);
    const stack = await judgeLogs(svcOf({ format: 'json' }, false), reports);
    assert.match(stack!.unmeasured ?? '', /stack\.sh/);
    assert.equal(stack!.declared, true);
    const env = await judgeLogs(svcOf({ format: 'json' }, true), reports);
    assert.match(env!.unmeasured ?? '', /vgate up/);
    assert.equal(readFileSync(join(reports, 'logs', 'findings.jsonl'), 'utf8'), '');
  });

  it('counts lines the way Docker does', () => {
    assert.equal(countLines(''), 0);
    assert.equal(countLines('a\n'), 1);
    assert.equal(countLines('a\nb'), 2);
    assert.equal(countLines('a\n\nb\n'), 3);
  });

  it('settles at once when Docker cannot be asked, and gives up when the capture cannot catch up', async () => {
    assert.deepEqual(
      await settleCapture({ held: () => Promise.resolve(0), expected: () => Promise.resolve(undefined) }),
      { ok: true },
    );
    const lost = await settleCapture({
      held: () => Promise.resolve(1),
      expected: () => Promise.resolve(3),
      timeoutMs: 50,
      stepMs: 10,
    });
    assert.equal(lost.ok, false);
  });

  it('reads the lines of a capture file, a last one with no newline included', () => {
    const reports = capture({ lines: [] });
    writeFileSync(captureFileOf(reports, SERVICE), 'a\n\nlast');
    assert.deepEqual(
      readCaptureLines(captureFileOf(reports, SERVICE), false).map((l) => [l.n, l.text]),
      [
        [1, 'a'],
        [2, ''],
        [3, 'last'],
      ],
    );
  });
});

describe('logs: what the helpers hand to the check', () => {
  it('records nothing when no capture runs, and what a helper saw when one does', () => {
    const none = temp();
    recordKnown('otp', OTP, 'one-time code', { service: SERVICE, reportsDir: none });
    assert.equal(existsSync(join(none, 'logs')), false);

    const reports = capture({ lines: ['x'] });
    const dir = logsDirOf(reports, SERVICE);
    const where = { service: SERVICE, reportsDir: reports };
    recordKnown('pan', INVENTED, 'terminal edc1 card number', where);
    recordKnown('pin', '12', 'too short', where);
    recordKnown('pin', OTP, 'terminal edc1 PIN', where);
    assert.deepEqual(
      recordedKnown(dir).map((k) => [k.kind, k.label]),
      [
        ['pan', 'terminal edc1 card number'],
        ['pin', 'terminal edc1 PIN'],
      ],
    );
  });

  it('records the digits inside a code that came with its words', () => {
    const service = `logs-selftest-${process.pid}`;
    const { project } = awaitedProject();
    const dir = logsDirOf(project.reportsDir, service);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'capture.json'),
        JSON.stringify({
          schema: 'vgate.logs-capture/1',
          service,
          kind: 'host',
          stamped: false,
          startedAt: '',
          clockSkewMs: 0,
        }),
      );
      process.env.SERVICE = service;
      recordCode('kode 482916', 'one-time code received by sms');
      assert.deepEqual(
        recordedKnown(dir).map((k) => k.value),
        ['kode 482916', '482916'],
      );
    } finally {
      delete process.env.SERVICE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function awaitedProject(): { project: { reportsDir: string } } {
  // framework/project.ts reads vgate.yaml when it is first imported; the helpers above already did that.
  const { project } = require_project();
  return { project };
}

import * as projectModule from '../project.ts';
function require_project(): { project: { reportsDir: string } } {
  return { project: projectModule.project };
}

// ---- the helper a test uses ----------------------------------------------------------------------------------------

describe('logs: the logs helper', () => {
  const TRACE = newTraceId();
  const OTHER = newTraceId();
  const helper = (reports: string, config = parseLogs({ format: 'json' })) =>
    new Logs({ reportsDir: reports, service: SERVICE, config, traceId: TRACE, pollMs: 10 });
  const write = (reports: string, ...lines: string[]) =>
    appendFileSync(captureFileOf(reports, SERVICE), lines.map((l) => `${l}\n`).join(''));
  const mine = (fields: Record<string, unknown>) => jsonLine({ traceId: TRACE, ...fields });
  const theirs = (fields: Record<string, unknown>) => jsonLine({ traceId: OTHER, ...fields });

  it('finds an event with its fields, by exact value', async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    write(reports, mine({ event: 'transfer.completed', amount: 150000, actor: 'u-1' }));
    const entry = await logs.expect({
      event: 'transfer.completed',
      fields: { amount: 150000, actor: 'u-1' },
      timeoutMs: 500,
    });
    assert.equal(entry.json?.amount, 150000);
    await assert.rejects(
      logs.expect({ event: 'transfer.completed', fields: { amount: '150000' }, timeoutMs: 50 }),
      /no line matching event "transfer.completed", fields \{"amount":"150000"\} within 50 ms/,
    );
  });

  it('waits for a line that arrives later', async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    setTimeout(() => write(reports, mine({ event: 'late' })), 60);
    const entry = await logs.expect({ event: 'late', timeoutMs: 2_000 });
    assert.equal(entry.json?.event, 'late');
  });

  it("ignores another test's line unless the scope is the run, and says so then", async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    write(reports, theirs({ event: 'transfer.completed' }));
    await assert.rejects(logs.expect({ event: 'transfer.completed', timeoutMs: 50 }), (error: Error) => {
      assert.doesNotMatch(error.message, /scope: run/);
      assert.match(error.message, /holds 0 line\(s\) of this test/);
      return true;
    });
    const entry = await logs.expect({ event: 'transfer.completed', scope: 'run', timeoutMs: 50 });
    assert.equal(entry.json?.traceId, OTHER);
    await assert.rejects(
      logs.expect({ event: 'nope', scope: 'run', timeoutMs: 20 }),
      /scope: run: it may also have seen lines of other tests/,
    );
  });

  it('looks only at lines written after the test started', async () => {
    const reports = capture({ lines: [mine({ event: 'before' })] });
    const logs = helper(reports);
    await assert.rejects(logs.expect({ event: 'before', timeoutMs: 30 }), /no line matching/);
    await logs.expectNone({ event: 'before', waitMs: 0 });
  });

  it('expectNone passes after looking, and fails on a line of this test', async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    write(reports, theirs({ level: 'error', message: 'someone else' }));
    const started = Date.now();
    await logs.expectNone({ level: 'error', waitMs: 150 });
    assert.ok(Date.now() - started >= 140, 'it waited out waitMs');
    write(reports, mine({ level: 'error', message: `boom ${VISA}` }));
    await assert.rejects(logs.expectNone({ level: 'error', waitMs: 100 }), (error: Error) => {
      assert.match(error.message, /level "error" was logged: line 2:/);
      assert.ok(!error.message.includes(VISA), 'the failure shows the line masked');
      assert.match(error.message, /411111\*{6}1111/);
      return true;
    });
  });

  it('throws when the capture is not running: it could not look, so it cannot say nothing was logged', async () => {
    const reports = capture({ kind: 'docker', pid: 2 ** 22 + 12345, lines: [] });
    const logs = helper(reports);
    await assert.rejects(
      logs.expectNone({ level: 'error', waitMs: 10 }),
      /the log capture is not running \(the log follower/,
    );
    await assert.rejects(logs.expect({ event: 'x', timeoutMs: 10 }), /the log capture is not running/);
    await assert.rejects(logs.lines(), /could not look/);
    // Gone while it was waiting.
    const live = capture({ lines: [] });
    const watcher = helper(live);
    setTimeout(() => rmSync(captureFileOf(live, SERVICE)), 40);
    await assert.rejects(watcher.expectNone({ level: 'error', waitMs: 2_000 }), /the capture file is gone/);
  });

  it("hands back this test's lines, masked, and filters them", async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    write(
      reports,
      mine({ message: `settlement for ${MASTERCARD}` }),
      mine({ message: 'other' }),
      theirs({ message: 'settlement x' }),
    );
    const lines = await logs.lines({ match: /settlement/ });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes(MASTERCARD));
    assert.match(lines[0], /555555\*{6}4444/);
    assert.equal((await logs.lines({ scope: 'run' })).length, 3);
    assert.equal((await logs.lines({ match: 'other' })).length, 1);
  });

  it('masks the values the run knows, in what it throws', async () => {
    const reports = capture({ lines: [], known: [{ kind: 'otp', value: OTP, label: 'one-time code' }] });
    const logs = helper(reports);
    write(reports, mine({ message: `sent kode ${OTP}` }));
    const lines = await logs.lines();
    assert.ok(!lines[0].includes(OTP));
    await assert.rejects(logs.expect({ match: `kode ${OTP} not`, timeoutMs: 20 }), (error: Error) => {
      assert.ok(!error.message.includes(OTP), error.message);
      return true;
    });
  });

  it('refuses options it does not know, and a text log has no fields', async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    await assert.rejects(logs.expect({ event: 'x', timeout: 5 } as never), /unknown option\(s\) timeout/);
    await assert.rejects(logs.expect({}), /say what to look for/);
    await assert.rejects(logs.expectNone({ waitMs: 5 }), /say what must not appear/);
    await assert.rejects(logs.expect({ event: 'x', timeoutMs: 0 }), /timeoutMs must be a whole number/);
    await assert.rejects(logs.expect({ event: 'x', scope: 'all' as never }), /scope must be/);
    const text = helper(reports, parseLogs({ format: 'text' }));
    await assert.rejects(text.expect({ fields: { a: 1 } }), /fields needs format: json/);
  });

  it('matches a text line by its trace id anywhere in it, by event, level and pattern', async () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports, parseLogs({ format: 'text' }));
    write(
      reports,
      `INFO transfer.completed trace=${TRACE} amount=150000`,
      `ERROR boom trace=${OTHER}`,
      `ERROR boom trace=${TRACE}`,
    );
    await logs.expect({ event: 'transfer.completed', timeoutMs: 50 });
    await logs.expect({ level: 'error', match: /boom/, timeoutMs: 50 });
    await assert.rejects(logs.expectNone({ level: 'error', waitMs: 10 }), /was logged/);
  });

  it('keeps the trace id out of nothing but its own printing, and tracks a value for the gate', () => {
    const reports = capture({ lines: [] });
    const logs = helper(reports);
    assert.equal(logs.traceId, TRACE);
    assert.ok(!inspect(logs).includes('known'));
    assert.throws(() => logs.track('abc'), /at least 4 characters/);
    logs.track(INVENTED, 'sender card');
    assert.deepEqual(
      recordedKnown(logsDirOf(reports, SERVICE)).map((k) => [k.kind, k.label]),
      [['custom', 'sender card']],
    );
  });
});

describe('logs: test windows', () => {
  it('writes one line per test and reads them all back', () => {
    const dir = join(temp(), 'logs', SERVICE);
    recordTestWindow(dir, 0, WINDOWS[0]);
    recordTestWindow(dir, 1, WINDOWS[1]);
    assert.deepEqual(
      readTestWindows(dir)
        .map((w) => w.traceId)
        .sort(),
      [T1, T2].sort(),
    );
    assert.deepEqual(readTestWindows(join(dir, 'nowhere')), []);
  });
});
