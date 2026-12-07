import {
  expect,
  expectSettlementFile,
  newTransfer,
  reconRow,
  test,
  transferIdFor,
  valueDateFor,
} from '../support/fixtures.ts';
import { rejectedTransfer, sentTransfer, settledTransfer } from '../support/flows.ts';

test.describe.configure({ mode: 'parallel' });

const fileOf = (valueDate: string) => `SETTLE_${valueDate.replaceAll('-', '')}.txt`;

test.describe('POST /jobs/settlement', () => {
  test('[JOB-SETTLE-200] writes the settled transfers of the value date, with a trailer over exactly them', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const valueDate = valueDateFor('JOB-SETTLE-200');
    const settled = await settledTransfer(fixtures, newTransfer(unique, { valueDate, amount: '125000.50' }));
    // The same value date, but not settled: one rejected by the clearing house, one still waiting for its report.
    await rejectedTransfer(fixtures, newTransfer(unique, { valueDate, amount: '70000.00' }));
    await sentTransfer(fixtures, newTransfer(unique, { valueDate, amount: '5000.00' }));
    // Settled, but another value date.
    await settledTransfer(fixtures, newTransfer(unique, { valueDate: valueDateFor('JOB-SETTLE-200-OTHER-DAY') }));

    const result = (await api.as('ops').post('/jobs/settlement', { body: { valueDate } })).expectSuccess();

    // The file first: the format's own checks (the trailer's count and total against the details) come before any
    // assertion of ours, so a trailer that disagrees with its details is refused by the contract, not by us.
    const file = await expectSettlementFile(files, fileOf(valueDate));
    expect(result).toEqual({ file: fileOf(valueDate), count: 1, total: '125000.50' });
    expect(file.records.map((record) => record.type)).toEqual(['header', 'detail', 'trailer']);
    expect(file.records[0].fields).toMatchObject({ fileDate: valueDate.replaceAll('-', '') });
    expect(file.records[1].fields).toMatchObject({ transferId: settled, amount: '125000.50', currency: 'IDR' });
    expect(file.records[2].fields).toMatchObject({ count: '1', total: '125000.50' });
    await files.remove('outbound', fileOf(valueDate));
  });

  test('[JOB-SETTLE-MANY] sums the settled amounts exactly, to the sen', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const valueDate = valueDateFor('JOB-SETTLE-MANY');
    const amounts = ['0.10', '0.20', '9999999999.99', '1.01'];
    for (const amount of amounts) await settledTransfer(fixtures, newTransfer(unique, { valueDate, amount }));

    const result = (await api.as('ops').post('/jobs/settlement', { body: { valueDate } })).expectSuccess();
    const file = await expectSettlementFile(files, fileOf(valueDate));
    expect(result).toEqual({ file: fileOf(valueDate), count: 4, total: '10000000001.30' });

    expect(
      file.records
        .filter((record) => record.type === 'detail')
        .map((record) => record.fields.amount)
        .sort(),
    ).toEqual([...amounts].sort());
    expect(file.records.at(-1)?.fields).toMatchObject({ count: '4', total: '10000000001.30' });
  });

  test('[JOB-SETTLE-EMPTY] a value date with nothing settled still gets a file, with a zero trailer', async ({
    api,
    files,
  }) => {
    const valueDate = valueDateFor('JOB-SETTLE-EMPTY');
    const result = (await api.as('ops').post('/jobs/settlement', { body: { valueDate } })).expectSuccess();
    const file = await expectSettlementFile(files, fileOf(valueDate));
    expect(result).toEqual({ file: fileOf(valueDate), count: 0, total: '0.00' });

    expect(file.records.map((record) => record.type)).toEqual(['header', 'trailer']);
    expect(file.records[1].fields).toMatchObject({ count: '0', total: '0.00' });
  });

  test('[JOB-SETTLE-RERUN] running it again replaces the file with the new count and total', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const valueDate = valueDateFor('JOB-SETTLE-RERUN');
    await settledTransfer(fixtures, newTransfer(unique, { valueDate, amount: '10.00' }));
    const first = (await api.as('ops').post('/jobs/settlement', { body: { valueDate } })).expectSuccess();
    expect(first).toMatchObject({ count: 1, total: '10.00' });
    await expectSettlementFile(files, fileOf(valueDate));

    await settledTransfer(fixtures, newTransfer(unique, { valueDate, amount: '20.00' }));
    const second = (await api.as('ops').post('/jobs/settlement', { body: { valueDate } })).expectSuccess();
    expect(second).toMatchObject({ count: 2, total: '30.00' });
    const file = await expectSettlementFile(files, fileOf(valueDate));
    expect(file.records.at(-1)?.fields).toMatchObject({ count: '2', total: '30.00' });
  });

  test('[JOB-SETTLE-400] refuses a value date that does not exist or a body with another field', async ({ api }) => {
    for (const body of [
      { valueDate: '2030-02-30' },
      { valueDate: 'tomorrow' },
      {},
      { valueDate: '2030-01-15', file: 'x' },
    ]) {
      const res = await api.as('ops').post('/jobs/settlement', { invalidBody: body });
      expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
    }
  });

  test('[JOB-SETTLE-401] refuses a call without a key', async ({ api }) => {
    const res = await api.anonymous().post('/jobs/settlement', { invalidBody: { valueDate: '2030-01-15' } });
    expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
  });
});

test.describe('POST /jobs/reconcile', () => {
  test('[JOB-RECON-200] matches every row of the clearing house file against the stored transfers', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const settled = newTransfer(unique, { amount: '125000.50' });
    const rejected = newTransfer(unique, { amount: '70000.00' });
    const settledId = await settledTransfer(fixtures, settled);
    const rejectedId = await rejectedTransfer(fixtures, rejected);

    const file = `${unique('recon')}.csv`;
    await files.drop('inbound', file, [
      reconRow(settledId, settled, 'SETTLED'),
      reconRow(rejectedId, rejected, 'REJECTED', { fee: '2250.00' }),
    ]);

    const result = (await api.as('ops').post('/jobs/reconcile', { body: { file } })).expectSuccess();
    const reasons = result.mismatches.map((mismatch) => mismatch.reason);
    expect(result, `reconcile matched ${result.matched} of 2 rows, mismatches: ${JSON.stringify(reasons)}`).toEqual({
      matched: 2,
      mismatches: [],
    });
  });

  test('[JOB-RECON-MISMATCH] names every row that disagrees with the service, and why', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const good = newTransfer(unique, { amount: '125000.50' });
    const wrongAmount = newTransfer(unique, { amount: '100.00' });
    const wrongStatus = newTransfer(unique, { amount: '55.55' });
    const goodId = await settledTransfer(fixtures, good);
    const wrongAmountId = await settledTransfer(fixtures, wrongAmount);
    const wrongStatusId = await sentTransfer(fixtures, wrongStatus); // still SENT here: no report yet
    const stranger = transferIdFor(unique('stranger'));

    const row = (transferId: string, amount: string, status: 'SETTLED' | 'REJECTED') =>
      reconRow(transferId, { valueDate: good.valueDate, amount }, status);
    const file = `${unique('recon')}.csv`;
    await files.drop('inbound', file, [
      row(goodId, good.amount, 'SETTLED'),
      row(wrongAmountId, '100.01', 'SETTLED'),
      row(wrongStatusId, wrongStatus.amount, 'SETTLED'),
      row(stranger, '1.00', 'REJECTED'),
      row(goodId, good.amount, 'SETTLED'),
    ]);

    const result = (await api.as('ops').post('/jobs/reconcile', { body: { file } })).expectSuccess();
    const reasons = result.mismatches.map((mismatch) => mismatch.reason);
    expect(result, `reconcile matched ${result.matched} of 5 rows, mismatches: ${JSON.stringify(reasons)}`).toEqual({
      matched: 1,
      mismatches: [
        { transferId: wrongAmountId, reason: 'amount_mismatch' },
        { transferId: wrongStatusId, reason: 'status_mismatch' },
        { transferId: stranger, reason: 'unknown_transfer' },
        { transferId: goodId, reason: 'duplicate_row' },
      ],
    });
  });

  test('[JOB-RECON-422] a file the format allows but the service refuses (an amount of nothing) is 422 invalid_file, with nothing compared', async ({
    api,
    soap,
    iso8583,
    mq,
    files,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const sent = newTransfer(unique, { amount: '42.00' });
    const sentId = await sentTransfer(fixtures, sent);
    const stranger = transferIdFor(unique('stranger'));

    // Both rows are rows the clearing house's format allows (an amount is a number with two decimals), and the first
    // is one the service could compare; a row of 0.00 is one no transfer can have, so the whole file is refused.
    const file = `${unique('recon')}.csv`;
    await files.drop('inbound', file, [
      reconRow(sentId, sent, 'REJECTED'),
      reconRow(stranger, { valueDate: sent.valueDate, amount: '0.00' }, 'SETTLED'),
    ]);

    const res = await api.as('ops').post('/jobs/reconcile', { body: { file } });
    expect(res.expectError(422)).toMatchObject({ code: 'invalid_file' });
  });

  test('[JOB-RECON-EMPTY] a file with only its header matches nothing and is not an error', async ({
    api,
    files,
    unique,
  }) => {
    const file = `${unique('recon')}.csv`;
    await files.drop('inbound', file, []);
    const result = (await api.as('ops').post('/jobs/reconcile', { body: { file } })).expectSuccess();
    expect(result).toEqual({ matched: 0, mismatches: [] });
  });

  test('[JOB-RECON-404] answers 404 for a file that is not in the inbound folder', async ({ api, unique }) => {
    const res = await api.as('ops').post('/jobs/reconcile', { body: { file: `${unique('absent')}.csv` } });
    expect(res.expectError(404)).toMatchObject({ code: 'not_found' });
  });

  test('[JOB-RECON-400] refuses a file name that is a path, and a body with another field', async ({ api }) => {
    for (const body of [
      { file: '../outbound/SETTLE_20300115.txt' },
      { file: 'a/b.csv' },
      {},
      { file: 'a.csv', x: 1 },
    ]) {
      const res = await api.as('ops').post('/jobs/reconcile', { invalidBody: body });
      expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
    }
  });

  test('[JOB-RECON-401] refuses a call without a key', async ({ api }) => {
    const res = await api.anonymous().post('/jobs/reconcile', { invalidBody: { file: 'a.csv' } });
    expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
  });
});
