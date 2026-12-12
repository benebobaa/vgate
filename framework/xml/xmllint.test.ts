import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { materializeXmllint, XMLLINT_FILES, type EmbeddedXmllint } from './xmllint.ts';

const pkg = realpathSync(join(import.meta.dirname, '..', '..', 'node_modules', 'xmllint-wasm'));
/** What cli/build.ts embeds: the installed package's run-time files, base64. */
const embedded = Object.fromEntries(
  XMLLINT_FILES.map((name) => [name, readFileSync(join(pkg, name)).toString('base64')]),
) as EmbeddedXmllint;

const XSD =
  '<?xml version="1.0"?><xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">' +
  '<xs:element name="amount" type="xs:int"/></xs:schema>';

describe('xmllint from the embedded copy (what a compiled binary does)', () => {
  const home = mkdtempSync(join(tmpdir(), 'vgate-xmllint-'));
  after(() => rmSync(home, { recursive: true, force: true }));

  it('writes the files once, under a directory named by their digest, and validates from there', async () => {
    const dir = materializeXmllint(embedded, home);
    assert.match(dir, /xmllint-[0-9a-f]{16}$/);
    for (const name of XMLLINT_FILES) assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(pkg, name))));
    assert.equal(materializeXmllint(embedded, home), dir, 'a second run reuses the complete copy');
    assert.deepEqual(
      readdirSync(home).filter((n) => n.startsWith('.xmllint-')),
      [],
      'no staging directory is left behind',
    );

    const { validateXML } = createRequire(join(dir, 'index-node.js'))(
      './index-node.js',
    ) as typeof import('xmllint-wasm');
    const bad = await validateXML({
      xml: { fileName: 'm.xml', contents: '<amount>ten</amount>' },
      schema: { fileName: 's.xsd', contents: XSD },
    });
    assert.equal(bad.valid, false);
    const good = await validateXML({
      xml: { fileName: 'm.xml', contents: '<amount>10</amount>' },
      schema: { fileName: 's.xsd', contents: XSD },
    });
    assert.equal(good.valid, true);
  });

  it('refuses an embedded copy that lacks a file, and writes nothing', () => {
    const partial = { ...embedded } as Partial<EmbeddedXmllint>;
    delete partial['xmllint.wasm'];
    const other = mkdtempSync(join(tmpdir(), 'vgate-xmllint-'));
    try {
      assert.throws(() => materializeXmllint(partial as EmbeddedXmllint, other), /missing xmllint\.wasm/);
      assert.equal(existsSync(other) && readdirSync(other).length, 0);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
