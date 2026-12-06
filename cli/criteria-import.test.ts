import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';
import { parseStory, readCriteria } from '../framework/criteria.ts';
import { readProject } from '../framework/project.ts';
import { STORY_ID } from '../packages/schema/criteria.ts';
import { criteriaImport, normalizeStoryId, parseSpreadsheetPriority } from './criteria-import.ts';
import { EXIT, UsageError } from './output.ts';
import { buildSampleXlsx } from './xlsx.test.ts';

const dirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
after(async () => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-criteria-import-'));
  dirs.push(root);
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: regression\n');
  mkdirSync(join(root, 'regression/orders'), { recursive: true });
  writeFileSync(join(root, 'regression/orders/service.yaml'), 'name: orders\n');
  return root;
}

describe('story id normalisation and priority mapping', () => {
  it('normalises arbitrary text into valid STORY_IDs capped at 40 chars', () => {
    assert.equal(normalizeStoryId('Checkout Flow'), 'CHECKOUT-FLOW');
    assert.equal(normalizeStoryId('123 Payments!'), 'S-123-PAYMENTS');
    assert.equal(normalizeStoryId('  Café & Notes  '), 'CAFE-NOTES');
    assert.equal(normalizeStoryId('---'), '');
    const longId = normalizeStoryId(`${'A'.repeat(39)} BBBB`);
    assert.ok(longId.length <= 40);
    assert.ok(!longId.endsWith('-'));
    assert.match(longId, STORY_ID);
  });

  it('maps English, Indonesian, P1-P3 and 1-3 priorities', () => {
    assert.equal(parseSpreadsheetPriority('High'), 'high');
    assert.equal(parseSpreadsheetPriority('Tinggi'), 'high');
    assert.equal(parseSpreadsheetPriority('P1'), 'high');
    assert.equal(parseSpreadsheetPriority('1'), 'high');
    assert.equal(parseSpreadsheetPriority('Sedang'), 'medium');
    assert.equal(parseSpreadsheetPriority('P2'), 'medium');
    assert.equal(parseSpreadsheetPriority('Rendah'), 'low');
    assert.equal(parseSpreadsheetPriority('3'), 'low');
    assert.equal(parseSpreadsheetPriority('unknown'), null);
  });
});

describe('vgate criteria import (CSV, idempotency, dry-run, retired ids)', () => {
  it('imports Indonesian semicolon CSV with BOM, skips empty when/then rows, and writes parseStory-valid YAML in doc key order', async () => {
    const root = makeProject();
    const csvPath = join(root, 'cases.csv');
    writeFileSync(
      csvPath,
      '\uFEFFNo;Fitur;Prasyarat;Langkah Pengujian;Hasil yang Diharapkan;Tiket;Prioritas\r\n' +
        '1;Pembayaran;Pelanggan punya 2 barang;Klik bayar;Pesanan lunas;SHOP-10;Tinggi\r\n' +
        '2;Pembayaran;Hanya judul bagian;;;SHOP-10;\r\n' +
        '3;;Catatan kosong;Buat catatan baru;Catatan tersimpan;NOTE-42;Sedang\r\n',
    );

    const res = await criteriaImport(readProject(root), {
      service: 'orders',
      from: csvPath,
      dryRun: false,
    });
    assert.equal(res.exitCode, EXIT.ok);
    const data = res.data as {
      created: Array<{ id: string; ref: string }>;
      skipped: Array<{ locator: string; reason: string }>;
      files: Array<{ file: string }>;
    };
    assert.equal(data.created.length, 2);
    assert.deepEqual(
      data.created.map((c) => c.id),
      ['PEMBAYARAN-AC1', 'NOTE-42-AC1'],
    );
    assert.equal(data.skipped.length, 1);
    assert.match(data.skipped[0].reason, /no when and no then/);
    assert.ok(res.next.some((n) => n.includes('vgate criteria check')));
    assert.ok(res.next.some((n) => /review and accept/i.test(n)));

    // Every written file passes parseStory and readCriteria cleanly.
    const checked = readCriteria(join(root, 'regression/orders'));
    assert.deepEqual(checked.problems, []);
    assert.equal(checked.stories.length, 2);

    // Keys follow docs/criteria.md order.
    const yamlText = readFileSync(join(root, 'regression/orders/criteria/PEMBAYARAN.yaml'), 'utf8');
    const raw = parse(yamlText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(raw), ['story', 'title', 'ticket', 'source', 'criteria']);
    const firstCriterion = (raw.criteria as Array<Record<string, unknown>>)[0];
    assert.deepEqual(Object.keys(firstCriterion), ['id', 'status', 'given', 'when', 'then', 'priority', 'source']);
    assert.equal(firstCriterion.status, 'draft');
  });

  it('supports --map, --story-column, --prefix, and --dry-run (writing nothing)', async () => {
    const root = makeProject();
    const csvPath = join(root, 'custom.csv');
    writeFileSync(
      csvPath,
      'Kode,Area,Aksi,Hasil Akhir\nK-1,,simpan pesanan,pesanan tersimpan\nK-2,Pengiriman,kirim paket,resi dibuat\n',
    );

    const dry = await criteriaImport(readProject(root), {
      service: 'orders',
      from: csvPath,
      maps: ['then=Hasil Akhir'],
      storyColumn: 'Area',
      prefix: 'SHOP',
      dryRun: true,
    });
    assert.equal(dry.exitCode, EXIT.ok);
    assert.equal(
      (dry.data as { created: Array<{ id: string }> }).created.map((c) => c.id).join(','),
      'SHOP-AC1,PENGIRIMAN-AC1',
    );
    // --dry-run writes nothing!
    assert.ok(!existsSync(join(root, 'regression/orders/criteria')));

    // Unknown --map column fails with UsageError.
    await assert.rejects(
      () =>
        criteriaImport(readProject(root), {
          service: 'orders',
          from: csvPath,
          maps: ['then=DoesNotExist'],
          dryRun: true,
        }),
      UsageError,
    );
  });

  it('is idempotent: re-import unchanged, draft updated by ref, accepted untouched with diff, retired ids never reused', async () => {
    const root = makeProject();
    const csvPath = join(root, 'cases.csv');
    writeFileSync(
      csvPath,
      'ID,Story,Given,When,Then,Priority\n' +
        'TC-1,Checkout,cart with 2 items,customer pays,order is paid,high\n' +
        'TC-2,Checkout,expired card,customer pays,payment is declined,medium\n',
    );

    // 1. Initial import -> 2 drafts created.
    const first = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    assert.equal((first.data as { created: unknown[] }).created.length, 2);

    // 2. Re-import unchanged -> 0 created, 0 updated, 2 unchanged, 0 files written.
    const second = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    const d2 = second.data as { created: unknown[]; updated: unknown[]; unchanged: unknown[]; files: unknown[] };
    assert.equal(d2.created.length, 0);
    assert.equal(d2.updated.length, 0);
    assert.equal(d2.unchanged.length, 2);
    assert.equal(d2.files.length, 0);

    // 3. Human accepts CHECKOUT-AC1 and retires CHECKOUT-AC2 (and adds a new draft CHECKOUT-AC3 via import later).
    const file = join(root, 'regression/orders/criteria/CHECKOUT.yaml');
    let content = readFileSync(file, 'utf8');
    content = content.replace('id: CHECKOUT-AC1\n    status: draft', 'id: CHECKOUT-AC1\n    status: accepted');
    writeFileSync(file, content);

    // 4. Modify both rows in CSV + add TC-3:
    //    - TC-1 (accepted): must stay untouched, difference reported!
    //    - TC-2 (still draft): updated in place!
    //    - TC-3 (new): gets CHECKOUT-AC3!
    writeFileSync(
      csvPath,
      'ID,Story,Given,When,Then,Priority\n' +
        'TC-1,Checkout,cart with 2 items,customer pays,TAMPERED TEXT,low\n' +
        'TC-2,Checkout,expired card,customer submits card,card rejected with 402,high\n' +
        'TC-3,Checkout,empty cart,customer clicks pay,shows empty cart warning,low\n',
    );
    const third = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    const d3 = third.data as {
      created: Array<{ id: string }>;
      updated: Array<{ id: string }>;
      skipped: Array<{ id?: string; reason: string; differences?: Array<{ field: string }> }>;
    };
    assert.deepEqual(
      d3.created.map((c) => c.id),
      ['CHECKOUT-AC3'],
    );
    assert.deepEqual(
      d3.updated.map((u) => u.id),
      ['CHECKOUT-AC2'],
    );
    assert.equal(d3.skipped.length, 1);
    assert.equal(d3.skipped[0].id, 'CHECKOUT-AC1');
    assert.match(d3.skipped[0].reason, /accepted and cannot be edited/);
    assert.deepEqual(
      d3.skipped[0].differences?.map((d) => d.field),
      ['then', 'priority'],
    );

    const parsed = parseStory(readFileSync(file, 'utf8'), 'criteria/CHECKOUT.yaml');
    assert.deepEqual(parsed.problems, []);
    // Accepted criterion kept its original text and priority!
    assert.equal(parsed.story!.criteria[0].then, 'order is paid');
    assert.equal(parsed.story!.criteria[0].priority, 'high');
    // Draft was updated!
    assert.equal(parsed.story!.criteria[1].then, 'card rejected with 402');
    assert.equal(parsed.story!.criteria[1].priority, 'high');

    // 5. Retire CHECKOUT-AC3 and import TC-4: id must be CHECKOUT-AC4 (never reuse AC3!).
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(
        'id: CHECKOUT-AC3\n    status: draft',
        'id: CHECKOUT-AC3\n    status: retired',
      ),
    );
    writeFileSync(
      csvPath,
      'ID,Story,Given,When,Then\n' +
        'TC-3,Checkout,empty cart,customer clicks pay,changed retired text\n' +
        'TC-4,Checkout,guest user,clicks pay,redirects to login\n',
    );
    const fourth = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    const d4 = fourth.data as { created: Array<{ id: string }>; skipped: Array<{ id?: string; reason: string }> };
    assert.deepEqual(
      d4.created.map((c) => c.id),
      ['CHECKOUT-AC4'],
    );
    assert.equal(d4.skipped.length, 1);
    assert.equal(d4.skipped[0].id, 'CHECKOUT-AC3');
    assert.match(d4.skipped[0].reason, /retired and cannot be edited/);
  });

  it('updates a story kept in a .yml file in place instead of writing a second .yaml copy', async () => {
    const root = makeProject();
    const dir = join(root, 'regression/orders/criteria');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'CHECKOUT.yml'),
      'story: CHECKOUT\ntitle: Checkout\ncriteria:\n' +
        '  - id: CHECKOUT-AC1\n    status: accepted\n    given: a cart\n    when: the customer pays\n    then: paid\n',
    );
    const csvPath = join(root, 'cases.csv');
    writeFileSync(csvPath, 'ID,Story,Given,When,Then\nTC-9,Checkout,expired card,customer pays,declined\n');
    const res = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    assert.equal(res.exitCode, EXIT.ok);
    assert.equal(existsSync(join(dir, 'CHECKOUT.yaml')), false);
    const files = readCriteria(join(root, 'regression/orders'));
    assert.deepEqual(files.problems, []);
    assert.deepEqual(
      files.stories[0].criteria.map((c) => [c.id, c.status]),
      [
        ['CHECKOUT-AC1', 'accepted'],
        ['CHECKOUT-AC2', 'draft'],
      ],
    );
  });

  it('refuses to import when existing criteria files have validation errors', async () => {
    const root = makeProject();
    mkdirSync(join(root, 'regression/orders/criteria'), { recursive: true });
    writeFileSync(join(root, 'regression/orders/criteria/BAD.yaml'), 'story: [');
    const csvPath = join(root, 'cases.csv');
    writeFileSync(csvPath, 'When,Then\nclick,works\n');

    const res = await criteriaImport(readProject(root), { service: 'orders', from: csvPath, dryRun: false });
    assert.equal(res.exitCode, EXIT.failed);
    assert.equal(res.ok, false);
  });
});

describe('vgate criteria import (XLSX and TestRail)', () => {
  it('imports second sheet from XLSX with --sheet and refuses legacy .xls', async () => {
    const root = makeProject();
    const xlsxPath = join(root, 'cases.xlsx');
    writeFileSync(xlsxPath, buildSampleXlsx());

    const res = await criteriaImport(readProject(root), {
      service: 'orders',
      from: xlsxPath,
      sheet: 'Orders',
      dryRun: false,
    });
    assert.equal(res.exitCode, EXIT.ok);
    const created = (res.data as { created: Array<{ id: string; ref: string }> }).created;
    assert.deepEqual(created, [{ id: 'REFUND-AC1', story: 'REFUND', ref: '7' }]);
    const read = readCriteria(join(root, 'regression/orders'));
    assert.deepEqual(read.problems, []);
    assert.equal(read.stories[0].criteria[0].then, 'dana kembali');

    const xlsPath = join(root, 'old.xls');
    writeFileSync(xlsPath, 'not supported');
    await assert.rejects(
      () => criteriaImport(readProject(root), { service: 'orders', from: xlsPath, dryRun: false }),
      /Legacy \.xls/,
    );
  });

  it('imports from TestRail fake server across 2 pages and keeps credentials out of all output and files', async () => {
    const root = makeProject();
    const user = 'qa-import@shop.example';
    const apiKey = 'tr-top-secret-token-xyz';
    const basicToken = Buffer.from(`${user}:${apiKey}`).toString('base64');

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      assert.equal(req.headers.authorization, `Basic ${basicToken}`);
      res.setHeader('content-type', 'application/json');
      const url = req.url ?? '';
      if (url.includes('/api/v2/get_sections/5')) {
        res.end(JSON.stringify({ sections: [{ id: 1, name: 'Cart Checkout' }], _links: { next: null } }));
        return;
      }
      if (url.includes('/api/v2/get_cases/5') && !url.includes('offset=1')) {
        res.end(
          JSON.stringify({
            _links: { next: '/api/v2/get_cases/5&limit=1&offset=1' },
            cases: [
              {
                id: 201,
                title: 'Pay cart',
                section_id: 1,
                priority_id: 3,
                refs: 'SHOP-99',
                custom_preconds: 'signed-in customer',
                custom_steps_separated: [{ content: 'submit payment', expected: 'order created' }],
              },
            ],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          _links: { next: null },
          cases: [
            {
              id: 202,
              title: 'Cancel cart',
              section_id: 1,
              priority_id: 2,
              refs: 'SHOP-99',
              custom_preconds: 'pending order',
              custom_steps: 'click cancel',
              custom_expected: 'order cancelled',
            },
          ],
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const res = await criteriaImport(readProject(root), {
      service: 'orders',
      testrail: `http://127.0.0.1:${port}`,
      project: '5',
      dryRun: false,
      env: { TESTRAIL_USER: user, TESTRAIL_API_KEY: apiKey },
    });
    assert.equal(res.exitCode, EXIT.ok);
    const created = (res.data as { created: Array<{ id: string }> }).created;
    assert.deepEqual(
      created.map((c) => c.id),
      ['CART-CHECKOUT-AC1', 'CART-CHECKOUT-AC2'],
    );

    const yamlText = readFileSync(join(root, 'regression/orders/criteria/CART-CHECKOUT.yaml'), 'utf8');
    const resultJson = JSON.stringify(res);
    for (const secret of [user, apiKey, basicToken]) {
      assert.ok(!yamlText.includes(secret), 'credential leaked into YAML file');
      assert.ok(!resultJson.includes(secret), 'credential leaked into command Result');
    }
    assert.deepEqual(readCriteria(join(root, 'regression/orders')).problems, []);

    // Missing env vars -> exit 3 (notReady).
    const missingEnv = await criteriaImport(readProject(root), {
      service: 'orders',
      testrail: `http://127.0.0.1:${port}`,
      project: '5',
      dryRun: false,
      env: {},
    });
    assert.equal(missingEnv.exitCode, EXIT.notReady);
  });
});
