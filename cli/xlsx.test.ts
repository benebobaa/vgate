import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { colToIndex, readXlsx, XlsxError } from './xlsx.ts';

interface ZipSpecEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  flags?: number;
  overrideUncompSize?: number;
  overrideCompSize?: number;
  overrideTotalEntries?: number;
  extra?: Buffer;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal ZIP writer for tests (supports deflateRawSync and controlled corrupt/hostile headers). */
export function buildZip(entries: ZipSpecEntry[], opts: { zip64Locator?: boolean } = {}): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0x0800; // UTF-8 filename bit
    const extra = entry.extra ?? Buffer.alloc(0);
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const compSize = entry.overrideCompSize ?? compressed.length;
    const uncompSize = entry.overrideUncompSize ?? entry.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compSize, 18);
    local.writeUInt32LE(uncompSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(extra.length, 28);
    localParts.push(local, nameBuf, extra, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf, extra);

    offset += local.length + nameBuf.length + extra.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const parts: Buffer[] = [...localParts, cdBuf];

  if (opts.zip64Locator) {
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    parts.push(loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = entries[0]?.overrideTotalEntries ?? entries.length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  parts.push(eocd);

  return Buffer.concat(parts);
}

/** Builds a minimal valid two-sheet XLSX workbook exercising shared strings, inline strings, numbers, formulas and gaps. */
export function buildSampleXlsx(): Buffer {
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Orders" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`;

  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">
  <si><t>ID</t></si>
  <si><t>Story</t></si>
  <si><t>Given</t></si>
  <si><t>When</t></si>
  <si><t>Then</t></si>
  <si><r><t>cart with </t></r><r><t>2 &amp;amp; 3 items</t></r><rPh sb="0" eb="1"><t>IGNORED</t></rPh></si>
  <si><t>order total matches 200</t></si>
</sst>`;

  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2"><v>101</v></c>
      <c r="B2" t="inlineStr"><is><t>Checkout</t></is></c>
      <c r="C2" t="s"><v>5</v></c>
      <c r="D2" t="str"><f>CONCAT("pay ",200)</f><v>pay 200</v></c>
      <c r="E2" t="s"><v>6</v></c>
    </row>
    <row r="3">
      <c r="A3"><f>100+2</f><v>102</v></c>
      <c r="C3" t="inlineStr"><is><t>gap in B3</t></is></c>
      <c r="D3"><f>1+1</f></c>
      <c r="E3" t="inlineStr"><is><t>uncached formula in D3 stays empty</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>No</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Fitur</t></is></c>
      <c r="D1" t="inlineStr"><is><t>Langkah</t></is></c>
      <c r="E1" t="inlineStr"><is><t>Hasil yang Diharapkan</t></is></c>
    </row>
    <row r="2">
      <c r="A2"><v>7</v></c>
      <c r="B2" t="inlineStr"><is><t>Refund</t></is></c>
      <c r="D2" t="inlineStr"><is><t>ajukan pengembalian</t></is></c>
      <c r="E2" t="inlineStr"><is><t>dana kembali</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  return buildZip([
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStrings, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1, 'utf8') },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2, 'utf8') },
  ]);
}

describe('XLSX reader (dependency-free)', () => {
  it('converts Excel column letters including multi-letter columns', () => {
    assert.equal(colToIndex('A'), 0);
    assert.equal(colToIndex('Z'), 25);
    assert.equal(colToIndex('AA'), 26);
    assert.equal(colToIndex('AB'), 27);
    assert.equal(colToIndex('AZ'), 51);
    assert.equal(colToIndex('BA'), 52);
  });

  it('reads shared strings, inline strings, numbers, cached formula values, gap columns, and second sheet', () => {
    const xlsx = buildSampleXlsx();

    const first = readXlsx(xlsx);
    assert.equal(first.sheetName, 'Summary');
    assert.deepEqual(first.sheets, ['Summary', 'Orders']);
    assert.deepEqual(first.headers, ['ID', 'Story', 'Given', 'When', 'Then']);
    assert.equal(first.rows.length, 2);
    assert.deepEqual(first.rows[0], {
      rowNumber: 2,
      values: ['101', 'Checkout', 'cart with 2 &amp; 3 items', 'pay 200', 'order total matches 200'],
    });
    // Row 3 has a gap at B3 (empty string), cached numeric formula at A3, and uncached formula at D3 (never evaluated).
    assert.deepEqual(first.rows[1], {
      rowNumber: 3,
      values: ['102', '', 'gap in B3', '', 'uncached formula in D3 stays empty'],
    });

    const second = readXlsx(xlsx, { sheet: 'Orders' });
    assert.equal(second.sheetName, 'Orders');
    assert.deepEqual(second.headers, ['No', 'Fitur', '', 'Langkah', 'Hasil yang Diharapkan']);
    assert.deepEqual(second.rows[0], {
      rowNumber: 2,
      values: ['7', 'Refund', '', 'ajukan pengembalian', 'dana kembali'],
    });

    assert.throws(() => readXlsx(xlsx, { sheet: 'Missing' }), /Available sheets: Summary, Orders/);
  });

  it('refuses zip bombs (declared oversized and lying-header deflate bombs)', () => {
    // 1. Lying header: claims uncompSize=100, actually deflates to 2 MB of zeroes (limit 64 KB).
    const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const lyingBomb = buildZip([{ name: 'xl/workbook.xml', data: bombPayload, overrideUncompSize: 100 }]);
    assert.throws(
      () => readXlsx(lyingBomb, { maxInflatedBytes: 64 * 1024 }),
      (err: unknown) => err instanceof XlsxError && /exceeds maximum inflated size/i.test(err.message),
    );

    // 2. Declared oversized entry refused before inflating anything.
    const declaredHuge = buildZip([
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>'), overrideUncompSize: 100 * 1024 * 1024 },
    ]);
    assert.throws(
      () => readXlsx(declaredHuge),
      (err: unknown) => err instanceof XlsxError && /exceeds maximum inflated size/i.test(err.message),
    );
  });

  it('refuses encrypted ZIP entries, OLE2/password-protected files, ZIP64, excessive entries, and XML DOCTYPE', () => {
    const encryptedEntry = buildZip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook/>'), flags: 0x0001 }]);
    assert.throws(() => readXlsx(encryptedEntry), /Encrypted XLSX/);

    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    assert.throws(() => readXlsx(ole2), /Password-protected or legacy \.xls/);

    const zip64 = buildZip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') }], { zip64Locator: true });
    assert.throws(() => readXlsx(zip64), /ZIP64/);

    const tooMany = buildZip([
      { name: 'a.xml', data: Buffer.from('x') },
      { name: 'b.xml', data: Buffer.from('y') },
      { name: 'c.xml', data: Buffer.from('z') },
    ]);
    assert.throws(() => readXlsx(tooMany, { maxEntries: 2 }), /too many entries/i);

    const xxe = buildZip([
      { name: 'xl/workbook.xml', data: Buffer.from('<!DOCTYPE foo [<!ENTITY x "y">]><workbook/>') },
    ]);
    assert.throws(() => readXlsx(xxe), /DOCTYPE or ENTITY/);
  });

  it('refuses a cell beyond the last spreadsheet column instead of allocating a huge row', () => {
    const workbook = '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
    const rels = '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>';
    const sheet =
      '<worksheet><sheetData><row r="1"><c r="ZZZZZZ1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>';
    const xlsx = buildZip([
      { name: 'xl/workbook.xml', data: Buffer.from(workbook) },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(rels) },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet) },
    ]);
    assert.throws(
      () => readXlsx(xlsx),
      (err: unknown) => err instanceof XlsxError && /beyond the last spreadsheet column/.test(err.message),
    );
  });
});
