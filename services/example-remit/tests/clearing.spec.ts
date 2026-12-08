import {
  expect,
  hostReverses,
  hostSilent,
  kycAnswers,
  newTransfer,
  sendReport,
  statusReport,
  test,
} from '../support/fixtures.ts';
import { expectStatus, sentTransfer } from '../support/flows.ts';

test.describe.configure({ mode: 'parallel' });

// The clearing house answers each credit transfer with a status report on CLEARING.IN; the service applies it.
test.describe('CLEARING.IN status reports', () => {
  test('[CLR-IN-ACSC] an accepted report (ACSC) settles the transfer', async ({ api, soap, iso8583, mq, unique }) => {
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));
    await sendReport(mq, statusReport(unique, id, 'ACSC'));

    const transfer = await expectStatus(api, id, 'SETTLED');
    expect(transfer.rejectReason).toBeUndefined();
  });

  test('[CLR-IN-RJCT] a rejection (RJCT) rejects the transfer and keeps its reason', async ({
    api,
    soap,
    iso8583,
    mq,
    unique,
  }) => {
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));
    await sendReport(mq, statusReport(unique, id, 'RJCT', 'AC04'));

    expect(await expectStatus(api, id, 'REJECTED')).toMatchObject({ rejectReason: 'AC04' });
  });

  test('[CLR-IN-RJCT-NOREASON] a rejection without a reason still rejects the transfer, never settles it', async ({
    api,
    soap,
    iso8583,
    mq,
    unique,
  }) => {
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));
    await sendReport(mq, statusReport(unique, id, 'RJCT'));

    expect(await expectStatus(api, id, 'REJECTED')).toMatchObject({ rejectReason: 'NARR' });
  });

  test('[CLR-IN-UNKNOWN] a report for a transfer the service never made is dropped and the consumer carries on', async ({
    api,
    soap,
    iso8583,
    mq,
    unique,
  }) => {
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));
    // The unknown report is first on the queue; the real one behind it is only applied if the consumer survived it.
    await sendReport(mq, statusReport(unique, 'TRF-FFFFFFFFFFFFFFFF', 'ACSC'));
    await sendReport(mq, statusReport(unique, id, 'ACSC'));

    await expectStatus(api, id, 'SETTLED');
  });

  test('[CLR-IN-FINAL] a late report never changes a transfer that is settled', async ({
    api,
    soap,
    iso8583,
    mq,
    unique,
  }) => {
    const fixtures = { api, soap, iso8583, mq, unique };
    const settled = await sentTransfer(fixtures, newTransfer(unique));
    const marker = await sentTransfer(fixtures, newTransfer(unique));
    await sendReport(mq, statusReport(unique, settled, 'ACSC'));
    await expectStatus(api, settled, 'SETTLED');

    // The contradicting report comes first, the marker's behind it: once the marker is settled, the first was applied.
    await sendReport(mq, statusReport(unique, settled, 'RJCT', 'AC04'));
    await sendReport(mq, statusReport(unique, marker, 'ACSC'));
    await expectStatus(api, marker, 'SETTLED');
    expect(await expectStatus(api, settled, 'SETTLED')).toMatchObject({ status: 'SETTLED' });
  });

  test('[CLR-IN-REVERSED] a report never brings back a transfer whose debit was reversed', async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    unique,
  }) => {
    const reversed = newTransfer(unique);
    await kycAnswers(soap.kyc, reversed, 'CLEAR');
    await hostSilent(iso8583.corebank, reversed);
    await hostReverses(iso8583.corebank, reversed);
    const failure = (await api.as('ops').post('/transfers', { body: reversed })).expectError(504);
    const marker = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));

    await sendReport(mq, statusReport(unique, failure.transferId!, 'ACSC'));
    await sendReport(mq, statusReport(unique, marker, 'ACSC'));
    await expectStatus(api, marker, 'SETTLED');
    expect(await db.one('SELECT status FROM transfers WHERE id = $1', [failure.transferId])).toEqual({
      status: 'REVERSED',
    });
  });
});

// Contracts of the providers, from the test's side: a stand-in refuses what the provider's contract does not allow.
test.describe('provider contracts', () => {
  test('[KYC-CONTRACT] a screening stub the WSDL does not document is refused', async ({ soap, unique }) => {
    const match = { 'ScreenCustomerRequest/customerId': unique('cus') };
    const body = (result: string, extra = '') =>
      `<ScreenCustomerResponse xmlns="urn:example:remit:kyc"><result>${result}</result><reference>R1</reference>${extra}</ScreenCustomerResponse>`;
    await expect(soap.kyc.stub({ operation: 'ScreenCustomer', match, body: body('MAYBE') })).rejects.toThrow(
      /MAYBE|enumeration/,
    );
    await expect(
      soap.kyc.stub({ operation: 'ScreenCustomer', match, body: body('CLEAR', '<score>9</score>') }),
    ).rejects.toThrow(/score/);
    await expect(
      soap.kyc.stub({
        operation: 'ScreenCustomer',
        match,
        fault: { name: 'Banned', detail: '<BannedFault xmlns="urn:example:remit:kyc"/>' },
      }),
    ).rejects.toThrow(/not documented/);
    await expect(soap.kyc.stub({ operation: 'ScreenCustomers', match, body: body('CLEAR') })).rejects.toThrow(
      /not an operation/,
    );
  });

  test('[HOST-CONTRACT] a core banking stub the ISO 8583 specification does not document is refused', async ({
    iso8583,
  }) => {
    const match = { 2: '4000000000000001' };
    await expect(iso8583.corebank.stub({ mti: '0200', match, answer: { fields: { 39: '99' } } })).rejects.toThrow(/99/);
    await expect(
      iso8583.corebank.stub({ mti: '0200', match, answer: { fields: { 39: '00', 4: '000000000001' } } }),
    ).rejects.toThrow(/echo/);
    await expect(
      iso8583.corebank.stub({ mti: '0200', match, answer: { fields: { 39: '00', 38: '123456' } } }),
    ).rejects.toThrow(/38/);
    await expect(iso8583.corebank.stub({ mti: '0200', match: {}, answer: { fields: { 39: '00' } } })).rejects.toThrow(
      /match is empty/,
    );
    await expect(iso8583.corebank.stub({ mti: '0430', match, answer: { fields: { 39: '00' } } })).rejects.toThrow(
      /answer/,
    );
  });
});
