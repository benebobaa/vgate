import {
  expect,
  hostAnswers,
  hostReverses,
  kycAnswers,
  newTransfer,
  sendReport,
  statusReport,
  test,
  valueDateFor,
} from '../../support/fixtures.ts';
import { expectStatus, sentTransfer } from '../../support/flows.ts';

// The service or one of its providers is down while the clearing house or an operator acts. Serial `faults` project only:
// these tests pause shared containers.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.describe('while the service is down', () => {
  test('[CLR-IN-DOWNTIME] a status report sent while the service is down is applied when it is back', async ({
    api,
    soap,
    iso8583,
    mq,
    faults,
    unique,
  }) => {
    const id = await sentTransfer({ api, soap, iso8583, mq, unique }, newTransfer(unique));

    await faults.whilePaused(
      'app',
      async () => {
        // Whatever poll of the queue was in flight when the container stopped is over before the report is put.
        await sleep(3_000);
        await sendReport(mq, statusReport(unique, id, 'ACSC'));
      },
      async () => (await api.anonymous().get('/health')).status === 200,
    );

    await expectStatus(api, id, 'SETTLED');
  });
});

test.describe('while the clearing queue manager is down', () => {
  // The clearing house's REST traffic does not go through a toxiproxy proxy in this environment, so the fault is the
  // compose pause of the `clearing` container: the app's connection is accepted and never answered, and its request
  // to put the pacs.008 times out (CLEARING_TIMEOUT_MS).
  test("[TRF-503-PUT-FAILS] a debit made and the clearing queue silent: 503 with the transfer id, one 0420 with the 0200's data, REVERSED", async ({
    api,
    soap,
    iso8583,
    mq,
    db,
    faults,
    unique,
  }) => {
    const input = newTransfer(unique);
    await kycAnswers(soap.kyc, input, 'CLEAR');
    const debit = await hostAnswers(iso8583.corebank, input, '00');
    const reversal = await hostReverses(iso8583.corebank, input);

    const res = await faults.whilePaused(
      'clearing',
      () => api.as('ops').post('/transfers', { body: input }),
      async () => {
        await mq.expectNone('CLEARING.OUT', { EndToEndId: 'TRF-0000000000000000' }, { waitMs: 100 });
        return true;
      },
    );
    const error = res.expectError(503);
    expect(error).toMatchObject({ code: 'unavailable' });
    expect(error.transferId, 'the 503 names the transfer it stored').toMatch(/^TRF-[0-9A-F]{16}$/);

    const debits = await debit.calls();
    const reversals = await reversal.calls();
    expect(debits, 'the 0200 debit').toHaveLength(1);
    expect(reversals, 'exactly one 0420 reversal').toHaveLength(1);
    for (const field of [2, 3, 4, 11, 37, 41])
      expect(reversals[0].fields[field], `field ${field} of the 0420 is the 0200's`).toBe(debits[0].fields[field]);

    const row = await db.one('SELECT id, status FROM transfers WHERE customer_id = $1', [input.customerId]);
    expect(row).toEqual({ id: error.transferId, status: 'REVERSED' });
  });
});

test.describe('while the drop folder is down', () => {
  test('[JOB-SETTLE-503] a settlement job returns 503 when the drop folder does not answer', async ({
    api,
    faults,
  }) => {
    const valueDate = valueDateFor('JOB-SETTLE-503');
    const res = await faults.whilePaused('drop', () => api.as('ops').post('/jobs/settlement', { body: { valueDate } }));
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
  });

  test('[JOB-RECON-503] a reconciliation job returns 503 when the drop folder does not answer', async ({
    api,
    faults,
    unique,
  }) => {
    const res = await faults.whilePaused('drop', () =>
      api.as('ops').post('/jobs/reconcile', { body: { file: `${unique('recon')}.csv` } }),
    );
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
  });
});
