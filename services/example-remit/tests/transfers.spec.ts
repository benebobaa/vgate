import { localValue } from '@vgate/framework/xml/xml.ts';
import {
  creditTransferOf,
  expect,
  field4,
  hostAnswers,
  hostReverses,
  hostSilent,
  kycAnswers,
  kycFault,
  newTransfer,
  storedTransfers,
  test,
} from '../support/fixtures.ts';
import { sentTransfer } from '../support/flows.ts';

test.describe.configure({ mode: 'parallel' });

const transfersOf = (customerId: string): [string, string[]] => [
  'SELECT * FROM transfers WHERE customer_id = $1',
  [customerId],
];

test.describe('GET /health', () => {
  test('[HLT-200] answers UP without a key', async ({ api }) => {
    expect((await api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
  });
});

test.describe('POST /transfers', () => {
  test('[TRF-201] screens the sender, debits with a 0200 in sen, puts the pacs.008 on CLEARING.OUT and stores SENT', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    const screening = await kycAnswers(soap.kyc, input, 'CLEAR');
    const debit = await hostAnswers(iso8583.corebank, input, '00');

    const created = (await api.as('ops').post('/transfers', { body: input })).expectSuccess(201);
    expect(created).toMatchObject({
      status: 'SENT',
      amount: input.amount,
      currency: 'IDR',
      valueDate: input.valueDate,
    });

    // What the service asked the screening service.
    const screened = await screening.calls();
    expect(screened).toHaveLength(1);
    expect(localValue(screened[0].payload, 'customerId')).toBe(input.customerId);
    expect(localValue(screened[0].payload, 'fullName')).toBe(input.fullName);

    // What it sent the core banking host: one 0200, the amount in sen padded to 12, a fresh STAN and RRN.
    const debits = await debit.calls();
    expect(debits).toHaveLength(1);
    expect(debits[0].fields).toMatchObject({ 2: input.fromAccount, 3: '400000', 41: 'REMIT001' });
    expect(debits[0].fields[4], 'field 4 of the 0200 in sen').toBe(field4(input.amount));
    expect(debits[0].fields[11]).toMatch(/^\d{6}$/);
    expect(debits[0].fields[37]).toMatch(/^\d{12}$/);
    expect(await iso8583.corebank.calls({ mti: '0420', match: { 2: input.fromAccount } })).toHaveLength(0);

    // What it sent the clearing house: a schema-checked pacs.008 carrying this transfer.
    const message = await mq.expect('CLEARING.OUT', { EndToEndId: created.id });
    expect(creditTransferOf(message)).toEqual({
      messageId: `M${created.id}`,
      endToEndId: created.id,
      amount: input.amount,
      currency: 'IDR',
      valueDate: input.valueDate,
      debtorName: input.fullName,
      debtorAccount: input.fromAccount,
      creditorName: input.beneficiaryName,
      creditorAccount: input.toAccount,
    });

    const row = await db.one(...transfersOf(input.customerId));
    expect(row).toMatchObject({
      id: created.id,
      from_account: input.fromAccount,
      to_account: input.toAccount,
      amount_minor: '12500050',
      currency: 'IDR',
      status: 'SENT',
    });
  });

  for (const [amount, sen] of [
    ['0.01', '000000000001'],
    ['10.00', '000000001000'],
    ['125000.50', '000012500050'],
    ['9999999999.99', '999999999999'],
  ] as const) {
    test(`[TRF-ISO-AMOUNT] field 4 of the 0200 is ${amount} in sen, zero-padded to 12 digits`, async ({
      api,
      soap,
      iso8583,
      mq,
      unique,
    }) => {
      const input = newTransfer(unique, { amount });
      await kycAnswers(soap.kyc, input, 'CLEAR');
      const debit = await hostAnswers(iso8583.corebank, input, '00');
      const created = (await api.as('ops').post('/transfers', { body: input })).expectSuccess(201);
      expect(created.amount).toBe(amount);

      const [sent] = await debit.calls();
      expect(sent.fields[4], `field 4 of the 0200 for ${amount} in sen`).toBe(sen);
      const message = await mq.expect('CLEARING.OUT', { EndToEndId: created.id });
      expect(creditTransferOf(message).amount).toBe(amount);
    });
  }

  test('[TRF-LOG-AUDIT] logs one audit event for the completed transfer, as JSON, with no account number', async ({
    api,
    soap,
    iso8583,
    mq,
    logs,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    await hostAnswers(iso8583.corebank, input, '00');
    const created = (await api.as('ops').post('/transfers', { body: input })).expectSuccess(201);
    await mq.expect('CLEARING.OUT', { EndToEndId: created.id });

    // The line carries this test's trace id (the client sent it in `traceparent`), so no other test's line can match.
    const audit = await logs.expect({
      event: 'transfer.completed',
      fields: { actor: 'api-key', transferId: created.id, amount: input.amount, currency: 'IDR' },
    });
    expect(audit.json).toMatchObject({ level: 'info', message: 'transfer completed' });
    // The audit record names the transfer, never the accounts: no line of this test holds either account number.
    expect(await logs.lines({ match: input.fromAccount })).toEqual([]);
    expect(await logs.lines({ match: input.toAccount })).toEqual([]);
    await logs.expectNone({ level: 'error', waitMs: 300 });
  });

  test('[TRF-402] a 0210 with response code 51 returns 402 insufficient_funds and keeps nothing', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    await hostAnswers(iso8583.corebank, input, '51');

    const res = await api.as('ops').post('/transfers', { body: input });
    expect(res.expectError(402)).toMatchObject({ code: 'insufficient_funds' });
    expect(await storedTransfers(db, input.customerId)).toBe(0);
    await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
  });

  test('[TRF-403] a 0210 with response code 05 returns 403 declined and keeps nothing', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    await hostAnswers(iso8583.corebank, input, '05');

    const res = await api.as('ops').post('/transfers', { body: input });
    expect(res.expectError(403)).toMatchObject({ code: 'declined' });
    expect(await storedTransfers(db, input.customerId)).toBe(0);
    await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
  });

  for (const code of ['91', '96']) {
    test(`[TRF-503-HOST-${code}] a 0210 with response code ${code} returns 503 unavailable and keeps nothing`, async ({
      api,
      soap,
      iso8583,
      mq,
      db,
      unique,
    }) => {
      const input = newTransfer(unique);
      await kycAnswers(soap.kyc, input, 'CLEAR');
      const debit = await hostAnswers(iso8583.corebank, input, code);

      const res = await api.as('ops').post('/transfers', { body: input });
      expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
      expect(await debit.calls()).toHaveLength(1);
      expect(await iso8583.corebank.calls({ mti: '0420', match: { 2: input.fromAccount } })).toHaveLength(0);
      expect(await storedTransfers(db, input.customerId)).toBe(0);
      await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
    });
  }

  test('[TRF-504-REVERSAL] a debit the host never answers is reversed with a 0420 carrying the same data, and returns 504', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    const debit = await hostSilent(iso8583.corebank, input);
    const reversal = await hostReverses(iso8583.corebank, input);

    const error = (await api.as('ops').post('/transfers', { body: input })).expectError(504);
    expect(error).toMatchObject({ code: 'host_timeout' });

    const debits = await debit.calls();
    const reversals = await reversal.calls();
    expect(debits, 'the 0200 debit').toHaveLength(1);
    expect(reversals, 'the 0420 reversal').toHaveLength(1);
    for (const field of [2, 3, 4, 11, 37, 41])
      expect(reversals[0].fields[field], `field ${field} of the 0420 is the 0200's`).toBe(debits[0].fields[field]);
    expect(reversals[0].fields[4], 'field 4 of the 0420 in sen').toBe(field4(input.amount));

    const row = await db.one(...transfersOf(input.customerId));
    expect(row).toMatchObject({ id: error.transferId, status: 'REVERSED' });
    await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
  });

  test('[TRF-504-REVERSAL-PENDING] a reversal the host never confirms leaves REVERSAL_PENDING and is sent once', async ({
    api,
    soap,
    iso8583,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    await hostSilent(iso8583.corebank, input);
    const reversal = await hostReverses(iso8583.corebank, input, false);

    const error = (await api.as('ops').post('/transfers', { body: input })).expectError(504);
    expect(error).toMatchObject({ code: 'host_timeout' });
    expect(await reversal.calls(), 'the 0420 reversal, sent once').toHaveLength(1);
    expect(await db.one(...transfersOf(input.customerId))).toMatchObject({
      id: error.transferId,
      status: 'REVERSAL_PENDING',
    });
  });

  for (const result of ['REVIEW', 'BLOCKED'] as const) {
    test(`[TRF-422-${result}] a screening result of ${result} returns 422 and debits nothing`, async ({
      api,
      soap,
      iso8583,
      mq,
      db,
      unique,
    }) => {
      const input = newTransfer(unique);
      await kycAnswers(soap.kyc, input, result);
      const debit = await hostAnswers(iso8583.corebank, input, '00');

      const res = await api.as('ops').post('/transfers', { body: input });
      expect(res.expectError(422)).toMatchObject({
        code: result === 'REVIEW' ? 'screening_review' : 'screening_blocked',
      });
      expect(await debit.calls()).toHaveLength(0);
      expect(await storedTransfers(db, input.customerId)).toBe(0);
      await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
    });
  }

  test('[TRF-422-FAULT] the UnknownCustomer fault returns 422, sends no 0200 and puts nothing on CLEARING.OUT', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycFault(soap.kyc, input, 'UnknownCustomer');
    // A host that would debit: the test proves the service never asks it.
    const debit = await hostAnswers(iso8583.corebank, input, '00');

    const res = await api.as('ops').post('/transfers', { body: input });
    expect(res.status, 'the UnknownCustomer fault must stop the transfer with a 422').toBe(422);
    expect(res.expectError(422)).toMatchObject({ code: 'unknown_customer' });
    expect(await debit.calls(), 'a 0200 for a customer screening does not know').toHaveLength(0);
    expect(await iso8583.corebank.calls({ mti: '0200', match: { 2: input.fromAccount } })).toHaveLength(0);
    expect(await storedTransfers(db, input.customerId)).toBe(0);
    await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
  });

  test('[TRF-503-KYC-FAULT] the ServiceUnavailable fault returns 503 and debits nothing', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycFault(soap.kyc, input, 'ServiceUnavailable');
    const debit = await hostAnswers(iso8583.corebank, input, '00');

    const res = await api.as('ops').post('/transfers', { body: input });
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
    expect(await debit.calls()).toHaveLength(0);
    expect(await storedTransfers(db, input.customerId)).toBe(0);
    await mq.expectNone('CLEARING.OUT', { 'DbtrAcct/Id/Othr/Id': input.fromAccount }, { waitMs: 300 });
  });

  test('[TRF-503-KYC-TIMEOUT] a screening service slower than the timeout returns 503 and debits nothing', async ({
    api,
    soap,
    iso8583,
    db,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR', 'KYC0001', 5_000);
    const debit = await hostAnswers(iso8583.corebank, input, '00');

    const res = await api.as('ops').post('/transfers', { body: input });
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
    expect(await debit.calls()).toHaveLength(0);
    expect(await storedTransfers(db, input.customerId)).toBe(0);
  });

  const invalid: Array<[string, (valid: ReturnType<typeof newTransfer>) => Record<string, unknown>]> = [
    ['a 15-digit fromAccount', (v) => ({ ...v, fromAccount: v.fromAccount.slice(1) })],
    ['a non-numeric toAccount', (v) => ({ ...v, toAccount: `${v.toAccount.slice(1)}x` })],
    ['an amount without decimals', (v) => ({ ...v, amount: '100' })],
    ['an amount with one decimal', (v) => ({ ...v, amount: '100.5' })],
    ['an amount with three decimals', (v) => ({ ...v, amount: '100.505' })],
    ['a zero amount', (v) => ({ ...v, amount: '0.00' })],
    ['a negative amount', (v) => ({ ...v, amount: '-1.00' })],
    ['an amount a field 4 cannot hold', (v) => ({ ...v, amount: '10000000000.00' })],
    ['an amount that is a number', (v) => ({ ...v, amount: 100.5 })],
    ['a beneficiary name of 36 characters', (v) => ({ ...v, beneficiaryName: 'B'.repeat(36) })],
    ['an empty full name', (v) => ({ ...v, fullName: '' })],
    ['a customer id with a space', (v) => ({ ...v, customerId: 'cus 1' })],
    ['a value date that does not exist', (v) => ({ ...v, valueDate: '2030-02-30' })],
    ['a value date that is not ISO', (v) => ({ ...v, valueDate: '15/01/2030' })],
    ['a missing customer id', ({ customerId: _customerId, ...rest }) => rest],
    ['an unknown field', (v) => ({ ...v, memo: 'hello' })],
  ];
  for (const [what, body] of invalid) {
    test(`[TRF-400] refuses ${what} without calling any provider`, async ({ api, soap, iso8583, unique }) => {
      const input = newTransfer(unique);
      const screening = await kycAnswers(soap.kyc, input, 'CLEAR');
      const debit = await hostAnswers(iso8583.corebank, input, '00');
      const res = await api.as('ops').post('/transfers', { invalidBody: body(input) });
      expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
      expect(await screening.calls()).toHaveLength(0);
      expect(await debit.calls()).toHaveLength(0);
    });
  }

  test('[TRF-400] refuses a non-JSON Content-Type', async ({ api, unique }) => {
    const input = newTransfer(unique);
    const res = await api.as('ops').post('/transfers', {
      rawBody: JSON.stringify(input),
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
  });

  test('[TRF-401] refuses calls without an X-Api-Key or with an unknown key', async ({ api }) => {
    for (const caller of [api.anonymous(), api.asToken('wrong-key')]) {
      const res = await caller.post('/transfers', { invalidBody: {} });
      expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
    }
  });
});

test.describe('GET /transfers/{transferId}', () => {
  test('[GET-200] returns the stored transfer', async ({ api, soap, iso8583, mq, unique }) => {
    const input = newTransfer(unique);
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, input);

    const transfer = (
      await api.as('ops').get('/transfers/{transferId}', { params: { transferId: id } })
    ).expectSuccess();
    expect(transfer).toMatchObject({
      id,
      status: 'SENT',
      amount: input.amount,
      currency: 'IDR',
      valueDate: input.valueDate,
      toAccount: input.toAccount,
      beneficiaryName: input.beneficiaryName,
      customerId: input.customerId,
    });
    expect(transfer.rejectReason).toBeUndefined();
  });

  test('[GET-404] returns 404 for an unknown id or a malformed one', async ({ api }) => {
    for (const transferId of ['TRF-0000000000000000', 'not-a-transfer']) {
      const res = await api.as('ops').get('/transfers/{transferId}', { params: { transferId } });
      expect(res.expectError(404)).toMatchObject({ code: 'not_found' });
    }
  });

  test('[GET-401] refuses a call without a key', async ({ api }) => {
    const res = await api
      .anonymous()
      .get('/transfers/{transferId}', { params: { transferId: 'TRF-0000000000000000' } });
    expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
  });
});
