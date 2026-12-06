import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { csvCell, detectDelimiter, formatCsv, neutralizeCsvCell, parseCsv } from './csv.ts';

describe('CSV parser (RFC 4180)', () => {
  it('parses BOM, quoted multi-line fields, escaped quotes, and CRLF', () => {
    const csv =
      '\uFEFFID,Story,Given,When,Then\r\n' +
      'TC-1,Checkout,"a signed-in customer\r\nwith ""VIP"" cart","clicks ""Pay""","order is created,\r\ncart is empty"\r\n' +
      'TC-2,Checkout,empty cart,clicks Pay,shows error\r\n';
    const parsed = parseCsv(csv);
    assert.equal(parsed.delimiter, ',');
    assert.deepEqual(parsed.headers, ['ID', 'Story', 'Given', 'When', 'Then']);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0].rowNumber, 2);
    assert.deepEqual(parsed.rows[0].values, [
      'TC-1',
      'Checkout',
      'a signed-in customer\r\nwith "VIP" cart',
      'clicks "Pay"',
      'order is created,\r\ncart is empty',
    ]);
    assert.equal(parsed.rows[1].rowNumber, 3);
    assert.deepEqual(parsed.rows[1].values, ['TC-2', 'Checkout', 'empty cart', 'clicks Pay', 'shows error']);
  });

  it('detects semicolon delimiter for Indonesian Excel CSVs even when cells contain commas', () => {
    const csv =
      '\uFEFFNo;Fitur;Prasyarat;Langkah Pengujian;Hasil yang Diharapkan\n' +
      '1;Pembayaran;Pelanggan login, punya 2 barang;Klik bayar, pilih kartu;Pesanan lunas, keranjang kosong\n' +
      '2;Pembayaran;Kartu kedaluwarsa;Klik bayar;Pembayaran ditolak\n';
    assert.equal(detectDelimiter(csv), ';');
    const parsed = parseCsv(csv);
    assert.equal(parsed.delimiter, ';');
    assert.deepEqual(parsed.headers, ['No', 'Fitur', 'Prasyarat', 'Langkah Pengujian', 'Hasil yang Diharapkan']);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0].values[4], 'Pesanan lunas, keranjang kosong');
  });

  it('detects tab-delimited TSV', () => {
    const tsv = 'ID\tStory\tWhen\tThen\n1\tNotes\tsave note\tnote stored\n';
    const parsed = parseCsv(tsv);
    assert.equal(parsed.delimiter, '\t');
    assert.deepEqual(parsed.rows[0].values, ['1', 'Notes', 'save note', 'note stored']);
  });

  it('rejects unterminated quotes and trailing garbage after closing quote', () => {
    assert.throws(() => parseCsv('A,B\n"unterminated,2\n'), /Unterminated quoted field/);
    assert.throws(() => parseCsv('A,B\n"ok"oops,2\n'), /Unexpected character/);
  });
});

describe('CSV formatter and formula-injection neutralisation', () => {
  it('prefixes a leading single quote to cells starting with = + - @ tab or CR', () => {
    assert.equal(neutralizeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(neutralizeCsvCell('+1+1'), "'+1+1");
    assert.equal(neutralizeCsvCell('-2+3'), "'-2+3");
    assert.equal(neutralizeCsvCell('@SUM(1,2)'), "'@SUM(1,2)");
    assert.equal(neutralizeCsvCell('\t=cmd'), "'\t=cmd");
    assert.equal(neutralizeCsvCell('\r=cmd'), "'\r=cmd");
    assert.equal(neutralizeCsvCell('plain text'), 'plain text');
    assert.equal(neutralizeCsvCell(''), '');
  });

  it('quotes cells with commas, quotes, or newlines after neutralising formulas', () => {
    assert.equal(
      csvCell('=HYPERLINK("http://evil.example","click")'),
      '"\'=HYPERLINK(""http://evil.example"",""click"")"',
    );
    const out = formatCsv(
      ['ID', 'Then'],
      [
        ['ORD-AC1', '=1+1'],
        ['ORD-AC2', 'ok, "done"'],
      ],
    );
    assert.equal(out, 'ID,Then\nORD-AC1,\'=1+1\nORD-AC2,"ok, ""done"""\n');
  });
});
