import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { logsConfigRule } from './guard.ts';

const yaml = (logs: string) => `name: remit\nlogs:\n${logs}\n`;
const BASE = yaml(
  [
    '  format: json',
    '  required: [timestamp, level, message, traceId]',
    '  levels: [debug, info, warn, error]',
    '  sensitive:',
    "    patterns: { nik: '\\b[1-9]\\d{15}\\b', phone: '\\+62\\d{8,12}' }",
  ].join('\n'),
);
const details = (head: string | undefined, base: string | undefined = BASE) =>
  logsConfigRule('services/remit/service.yaml', base, head).findings.map((f) => f.detail);

describe('logsConfigRule: what the app may write to its logs may only get stricter without a human', () => {
  it('flags every loosening, naming it, as config-loosened', () => {
    const head = yaml(
      [
        '  format: text',
        '  startup: lenient',
        '  sensitive:',
        '    disable: [pan, known]',
        "    allow: ['^4111']",
        "    patterns: { phone: '\\+62\\d{8,12}' }",
      ].join('\n'),
    );
    const result = logsConfigRule('services/remit/service.yaml', BASE, head);
    assert.ok(result.findings.every((f) => f.rule === 'config-loosened'));
    assert.deepEqual(details(head), [
      'logs.format moved away from json: json -> text',
      'logs.required no longer demands the field timestamp',
      'logs.required no longer demands the field level',
      'logs.required no longer demands the field message',
      'logs.required no longer demands the field traceId',
      'logs.levels removed: any level value is accepted now',
      'logs.startup is lenient now: lines before the app is ready are not held to the contract',
      'logs.sensitive.disable switches off the pan detector',
      'logs.sensitive.disable switches off the known detector',
      'logs.sensitive.allow now lets ^4111 through',
      'logs.sensitive.patterns.nik removed: it is no longer looked for',
    ]);
  });

  it('flags fewer required fields, more levels and a changed pattern one by one', () => {
    const head = yaml(
      [
        '  format: json',
        '  required: [timestamp, level, message]',
        '  levels: [debug, info, warn, error, fatal]',
        '  sensitive:',
        "    patterns: { nik: '\\d{16}', phone: '\\+62\\d{8,12}' }",
      ].join('\n'),
    );
    assert.deepEqual(details(head), [
      'logs.required no longer demands the field traceId',
      'logs.levels now accepts fatal',
      'logs.sensitive.patterns.nik changed: \\b[1-9]\\d{15}\\b -> \\d{16}',
    ]);
  });

  it('flags removing the block', () => {
    assert.deepEqual(details('name: remit\n'), [
      'logs: removed: what the app writes to its logs is no longer held to the contract and the extra detectors',
    ]);
  });

  it('flags a detector switched off or a form allowed in a service that declared no logs (the defaults held it)', () => {
    const head = yaml(['  sensitive:', '    disable: [secret]', "    allow: ['^Bearer']"].join('\n'));
    assert.deepEqual(details(head, 'name: remit\n'), [
      'logs.sensitive.disable switches off the secret detector (it was on by default)',
      'logs.sensitive.allow now lets ^Bearer through',
    ]);
    assert.deepEqual(details(undefined, 'name: remit\n'), []);
  });

  it('lets a stricter or unrelated change through without a human', () => {
    const stricter = yaml(
      [
        '  format: json',
        '  required: [timestamp, level, message, traceId, actor]',
        '  levels: [info, warn, error]',
        '  startup: strict',
        '  sensitive:',
        "    patterns: { nik: '\\b[1-9]\\d{15}\\b', phone: '\\+62\\d{8,12}', npwp: '\\d{15}' }",
      ].join('\n'),
    );
    assert.deepEqual(details(stricter), []);
    assert.deepEqual(details(BASE), []);
    assert.deepEqual(details(BASE, undefined), []);
  });
});
