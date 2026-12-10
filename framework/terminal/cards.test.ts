import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { after, describe, it } from 'node:test';
import {
  CardError,
  defineCard,
  DOCUMENTED_TEST_PANS,
  inventedPan,
  loadCards,
  luhnCheckDigit,
  luhnValid,
  maskPan,
} from './cards.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('Luhn and invented PANs', () => {
  it('checks the Luhn digit (ISO/IEC 7812-1)', () => {
    // 79927398713 is the worked example of the Luhn algorithm (Wikipedia, "Luhn algorithm"); pad to 12 digits.
    assert.equal(luhnCheckDigit('7992739871'.padStart(11, '0')), '3');
    for (const pan of DOCUMENTED_TEST_PANS) assert.ok(luhnValid(pan), pan);
    assert.equal(luhnValid('4111111111111112'), false);
    assert.equal(luhnValid('abc'), false);
  });

  it('builds invented PANs in the 999999 range', () => {
    const pan = inventedPan('1000001');
    assert.equal(pan.length, 16);
    assert.ok(pan.startsWith('999999'));
    assert.ok(luhnValid(pan));
    assert.equal(inventedPan('12', 19).length, 19);
    assert.throws(() => inventedPan('x'), /must be digits/);
    assert.throws(() => inventedPan('1234567890'), /takes a body of at most 9 digits/);
  });

  it('masks first 6 and last 4', () => {
    assert.equal(maskPan('9999991000001002'), '999999******1002');
    assert.equal(maskPan('123456789'), '*********');
  });
});

describe('TestCard', () => {
  const pan = inventedPan('1000001');

  it('builds track 2 from the PAN, expiry and service code', () => {
    const card = defineCard({ pan, expiry: '3012', serviceCode: '201', discretionary: '000' });
    assert.equal(card.track2, `${pan}=3012201000`);
    assert.equal(card.chip, false);
    assert.equal(
      defineCard({ pan, expiry: '3012', serviceCode: '201', emv: { '9f26': 'a1b2c3d4e5f60718' } }).emv['9F26'],
      'A1B2C3D4E5F60718',
    );
  });

  it('accepts documented test numbers and refuses a number that could be real, without echoing it', () => {
    defineCard({ pan: '4111111111111111', expiry: '3012', serviceCode: '201' });
    const real = '4539578763621486'; // Luhn-valid, not a documented test number
    assert.ok(luhnValid(real));
    assert.throws(
      () => defineCard({ pan: real, expiry: '3012', serviceCode: '201' }),
      (error: Error) => {
        assert.ok(error instanceof CardError);
        assert.match(error.message, /neither a documented test number nor in the invented range/);
        assert.ok(!error.message.includes(real), error.message);
        assert.match(error.message, /453957\*{6}1486/);
        return true;
      },
    );
    assert.throws(
      () => defineCard({ pan: '4111111111111112', expiry: '3012', serviceCode: '201' }),
      /does not pass the Luhn check/,
    );
  });

  it('refuses malformed parts and card data smuggled in EMV tags', () => {
    const ok = { pan, expiry: '3012', serviceCode: '201' };
    assert.throws(() => defineCard({ ...ok, expiry: '3013' }), /YYMM/);
    assert.throws(() => defineCard({ ...ok, expiry: '30' }), /YYMM/);
    assert.throws(() => defineCard({ ...ok, serviceCode: '20' }), /3 digits/);
    assert.throws(() => defineCard({ ...ok, pin: '12' }), /card\.pin must be 4 to 12 digits/);
    assert.throws(() => defineCard({ ...ok, discretionary: 'x' }), /digits/);
    assert.throws(() => defineCard({ ...ok, extra: 1 } as never), /unknown key\(s\) extra/);
    assert.throws(() => defineCard({ ...ok, emv: { '5A': pan } }), /carries the PAN or cardholder data/);
    assert.throws(() => defineCard({ ...ok, emv: { '57': '00' } }), /carries the PAN/);
    assert.throws(() => defineCard({ ...ok, emv: { '9F26': 'zz' } }), /whole bytes/);
    assert.throws(() => defineCard({ ...ok, emv: { '9F': '00' } }), /continues in the next byte/);
  });

  it('prints masked: never the PAN, the expiry or the PIN', () => {
    const card = defineCard({ name: 'invented', pan, expiry: '3012', serviceCode: '201', pin: '482916' });
    for (const shown of [inspect(card), JSON.stringify(card), String(card)]) {
      assert.ok(!shown.includes(pan), shown);
      assert.ok(!shown.includes('482916'), shown);
      assert.ok(!shown.includes('3012'), shown);
    }
    assert.match(JSON.stringify(card), /999999\*+1002/);
    assert.match(JSON.stringify(card), /<6 digits>/);
    assert.equal(card.pan, pan, 'the values read normally');
    assert.equal(card.pin, '482916');
  });
});

describe('loadCards', () => {
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-cards-'));
    dirs.push(dir);
    const path = join(dir, 'cards.yaml');
    writeFileSync(path, text);
    return path;
  };

  it('loads named cards, with EMV data', () => {
    const cards = loadCards(
      file(
        `visa-test:\n  pan: '4111111111111111'\n  expiry: '3012'\n  serviceCode: '201'\n  pin: '1234'\n  emv: { '9F26': 'A1B2C3D4E5F60718' }\nplain:\n  pan: '${inventedPan('1000001')}'\n  expiry: '2812'\n  serviceCode: '101'\n`,
      ),
    );
    assert.deepEqual(Object.keys(cards), ['visa-test', 'plain']);
    assert.equal(cards['visa-test'].name, 'visa-test');
    assert.equal(cards['visa-test'].pin, '1234');
    assert.equal(cards['visa-test'].chip, true);
  });

  it('refuses unquoted digits (a YAML number loses its leading zero), bad cards and a bad file, naming the card', () => {
    assert.throws(
      () => loadCards(file("a:\n  pan: '4111111111111111'\n  expiry: 3012\n  serviceCode: '201'\n")),
      /a: expiry must be quoted text/,
    );
    assert.throws(
      () => loadCards(file("a:\n  pan: '4111111111111111'\n  expiry: '3012'\n  serviceCode: '201'\n  color: red\n")),
      /a: card: unknown key\(s\) color/,
    );
    assert.throws(() => loadCards(file('- a\n')), /must be a map of name -> card/);
    assert.throws(() => loadCards(file('a: 1\n')), /a must be a map/);
    assert.throws(() => loadCards('/nonexistent/cards.yaml'), CardError);
  });
});
