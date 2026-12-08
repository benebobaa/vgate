import type { IbmMq } from '@vgate/framework/deps/ibmmq.ts';
import type { ApiClient } from '@vgate/framework/http/client.ts';
import type { Iso8583Stub } from '@vgate/framework/iso8583/stub.ts';
import type { SoapStub } from '@vgate/framework/soap/soap-stub.ts';
import type { paths } from '../generated/openapi.ts';
import { expect, hostAnswers, kycAnswers, sendReport, statusReport, type TransferRequest } from './fixtures.ts';

/** The fixtures a test already has, for the flows below that several tests start from. */
export interface Fixtures {
  api: ApiClient<paths>;
  soap: Record<string, SoapStub>;
  iso8583: Record<string, Iso8583Stub>;
  mq: IbmMq;
  unique: (prefix: string) => string;
}

/** A transfer the service sent: screened clear, debited (00), its pacs.008 taken off CLEARING.OUT. Returns its id. */
export async function sentTransfer({ api, soap, iso8583, mq }: Fixtures, input: TransferRequest): Promise<string> {
  await kycAnswers(soap.kyc, input, 'CLEAR');
  await hostAnswers(iso8583.corebank, input, '00');
  const created = (await api.as('ops').post('/transfers', { body: input })).expectSuccess(201);
  await mq.expect('CLEARING.OUT', { EndToEndId: created.id });
  return created.id;
}

/** The transfer as the service stores it, once its status is `status` (the consumer applies reports in the background). */
export async function expectStatus(api: ApiClient<paths>, id: string, status: string) {
  const read = async () =>
    (await api.as('ops').get('/transfers/{transferId}', { params: { transferId: id } })).expectSuccess();
  await expect
    .poll(async () => (await read()).status, { timeout: 20_000, message: `${id} never became ${status}` })
    .toBe(status);
  return read();
}

/** A transfer the clearing house settled (ACSC), confirmed through the service's own API. */
export async function settledTransfer(fixtures: Fixtures, input: TransferRequest): Promise<string> {
  const id = await sentTransfer(fixtures, input);
  await sendReport(fixtures.mq, statusReport(fixtures.unique, id, 'ACSC'));
  await expectStatus(fixtures.api, id, 'SETTLED');
  return id;
}

/** A transfer the clearing house rejected (RJCT, reason AC04), confirmed through the service's own API. */
export async function rejectedTransfer(fixtures: Fixtures, input: TransferRequest): Promise<string> {
  const id = await sentTransfer(fixtures, input);
  await sendReport(fixtures.mq, statusReport(fixtures.unique, id, 'RJCT', 'AC04'));
  await expectStatus(fixtures.api, id, 'REJECTED');
  return id;
}
