import { createHash } from 'node:crypto';
import type { Document } from '@xmldom/xmldom';
import { FileRefused } from '@vgate/framework/batch/file.ts';
import type { Db } from '@vgate/framework/db/postgres.ts';
import type { IbmMq, MqMessage } from '@vgate/framework/deps/ibmmq.ts';
import { expect } from '@vgate/framework/deps/fixtures.ts';
import { createLegacyTest } from '@vgate/framework/deps/legacy-fixtures.ts';
import type { BatchFile, BatchFiles } from '@vgate/framework/deps/batch-files.ts';
import type { Iso8583Stub, Iso8583StubHandle } from '@vgate/framework/iso8583/stub.ts';
import type { SoapStub, SoapStubHandle } from '@vgate/framework/soap/soap-stub.ts';
import { localValue, selectLocal } from '@vgate/framework/xml/xml.ts';
import type { components, paths } from '../generated/openapi.ts';

export type TransferRequest = components['schemas']['TransferRequest'];

export const test = createLegacyTest<paths>();

const KYC_NS = 'urn:example:remit:kyc';
const PACS002_NS = 'urn:example:remit:clearing:pacs002:v1';

/**
 * A 16-digit account number that is the same for the same seed and different for any other (run-unique seeds). It
 * starts with 4 and passes the Luhn check, like a card number: a bank's account numbers often do, and a log that
 * prints one is a leak the log check (docs/logs.md) must find every time, not one run in ten.
 */
export function account(seed: string): string {
  const digest = BigInt(`0x${createHash('sha256').update(seed).digest('hex')}`);
  const body = `4${(digest % 10n ** 14n).toString().padStart(14, '0')}`;
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let digit = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

/** A well-formed transfer id (`TRF-` and 16 hex digits) no transfer has: for a report or a file row about a stranger. */
export function transferIdFor(seed: string): string {
  return `TRF-${createHash('sha256').update(seed).digest('hex').slice(0, 16).toUpperCase()}`;
}

/**
 * The settlement tests, each with its own fixed offset: a value date belongs to one test of one run. A test that
 * settles transfers needs a value date no other test, and no earlier run on the same environment, has settled on.
 */
const SETTLEMENT_SLOTS = [
  'JOB-SETTLE-200',
  'JOB-SETTLE-200-OTHER-DAY',
  'JOB-SETTLE-MANY',
  'JOB-SETTLE-EMPTY',
  'JOB-SETTLE-RERUN',
  'JOB-SETTLE-503',
] as const;

/** Every day of 2030-2099, as 28 days a month (so every one of them exists): the dates a settlement test can get. */
const DAYS = 70 * 12 * 28;

/**
 * The value date of a settlement test: a date in 2030-2099 that is the run's own start plus the test's fixed slot.
 * The start comes from the run id (RUN_ID, shared by every worker of a run and new in every run), so two runs on one
 * environment (`vgate up`, then the gate twice) do not share a date unless their starts are less than 6 days apart
 * modulo 23520 (about 1 run in 2000), and no two tests of a run ever share one (distinct slots, distinct dates).
 */
export function valueDateFor(testId: (typeof SETTLEMENT_SLOTS)[number]): string {
  const slot = SETTLEMENT_SLOTS.indexOf(testId);
  if (slot < 0) throw new Error(`${testId} has no settlement slot`);
  const runId = process.env.RUN_ID;
  if (!runId) throw new Error('RUN_ID is not set: the gate sets it, and so must a run of these tests by hand');
  const start = createHash('sha256').update(runId).digest().readUInt32BE(0) % DAYS;
  const day = (start + slot) % DAYS;
  const year = 2030 + Math.floor(day / (12 * 28));
  const month = 1 + Math.floor((day % (12 * 28)) / 28);
  return `${year}-${String(month).padStart(2, '0')}-${String((day % 28) + 1).padStart(2, '0')}`;
}

/** The value date of every other test: outside 2030-2099, so no settlement test's file ever contains its transfers. */
export const ORDINARY_VALUE_DATE = '2029-12-31';

/** A valid transfer whose account numbers and customer are unique to the caller. */
export function newTransfer(
  unique: (prefix: string) => string,
  overrides: Partial<TransferRequest> = {},
): TransferRequest {
  return {
    fromAccount: account(unique('from')),
    toAccount: account(unique('to')),
    beneficiaryName: 'Dewi Lestari',
    customerId: unique('cus'),
    fullName: 'Budi Santoso',
    amount: '125000.50',
    valueDate: ORDINARY_VALUE_DATE,
    ...overrides,
  };
}

/** Sen, zero-padded to 12 digits: what field 4 of the 0200 must carry for an amount such as `125000.50`. */
export function field4(amount: string): string {
  const [rupiah, sen] = amount.split('.');
  return String(Number(rupiah) * 100 + Number(sen)).padStart(12, '0');
}

// -- KYC screening (SOAP) ------------------------------------------------------------------------------------------

const screenMatch = (input: TransferRequest) => ({ 'ScreenCustomerRequest/customerId': input.customerId });

export function screeningResult(result: string, reference: string): string {
  return `<ScreenCustomerResponse xmlns="${KYC_NS}"><result>${result}</result><reference>${reference}</reference></ScreenCustomerResponse>`;
}

export function kycAnswers(
  kyc: SoapStub,
  input: TransferRequest,
  result: 'CLEAR' | 'REVIEW' | 'BLOCKED',
  reference = 'KYC0001',
  delayMs?: number,
): Promise<SoapStubHandle> {
  return kyc.stub({
    operation: 'ScreenCustomer',
    match: screenMatch(input),
    body: screeningResult(result, reference),
    ...(delayMs === undefined ? {} : { delayMs }),
  });
}

export function kycFault(kyc: SoapStub, input: TransferRequest, fault: 'UnknownCustomer' | 'ServiceUnavailable') {
  const detail =
    fault === 'UnknownCustomer'
      ? `<UnknownCustomerFault xmlns="${KYC_NS}"><customerId>${input.customerId}</customerId><reason>no such customer</reason></UnknownCustomerFault>`
      : `<ServiceUnavailableFault xmlns="${KYC_NS}"><reason>maintenance window</reason></ServiceUnavailableFault>`;
  return kyc.stub({ operation: 'ScreenCustomer', match: screenMatch(input), fault: { name: fault, detail } });
}

// -- Core banking host (ISO 8583) ----------------------------------------------------------------------------------

export function hostAnswers(corebank: Iso8583Stub, input: TransferRequest, code: string): Promise<Iso8583StubHandle> {
  return corebank.stub({ mti: '0200', match: { 2: input.fromAccount }, answer: { fields: { 39: code } } });
}

export function hostSilent(corebank: Iso8583Stub, input: TransferRequest): Promise<Iso8583StubHandle> {
  return corebank.stub({ mti: '0200', match: { 2: input.fromAccount }, noAnswer: true });
}

export function hostReverses(
  corebank: Iso8583Stub,
  input: TransferRequest,
  answered = true,
): Promise<Iso8583StubHandle> {
  return corebank.stub({
    mti: '0420',
    match: { 2: input.fromAccount },
    ...(answered ? { answer: { fields: { 39: '00' } } } : { noAnswer: true }),
  });
}

// -- Clearing house (IBM MQ) ---------------------------------------------------------------------------------------

/** What a pacs.008 on CLEARING.OUT says, read from the queue's own (schema-checked) message. */
export function creditTransferOf(message: MqMessage) {
  const doc = message.parsed as Document;
  return {
    messageId: localValue(doc, 'GrpHdr/MsgId'),
    endToEndId: localValue(doc, 'PmtId/EndToEndId'),
    amount: localValue(doc, 'IntrBkSttlmAmt'),
    currency: selectLocal(doc, 'IntrBkSttlmAmt')[0]?.getAttribute('Ccy'),
    valueDate: localValue(doc, 'IntrBkSttlmDt'),
    debtorName: localValue(doc, 'Dbtr/Nm'),
    debtorAccount: localValue(doc, 'DbtrAcct/Id/Othr/Id'),
    creditorName: localValue(doc, 'Cdtr/Nm'),
    creditorAccount: localValue(doc, 'CdtrAcct/Id/Othr/Id'),
  };
}

/** A pacs.002-shaped status report from the clearing house for one transfer. */
export function statusReport(
  unique: (prefix: string) => string,
  transferId: string,
  status: 'ACSC' | 'RJCT',
  reason?: string,
): string {
  const rsn = reason === undefined ? '' : `<StsRsnInf><Rsn><Cd>${reason}</Cd></Rsn></StsRsnInf>`;
  return (
    `<Document xmlns="${PACS002_NS}"><FIToFIPmtStsRpt>` +
    `<GrpHdr><MsgId>${unique('rpt')}</MsgId><CreDtTm>${new Date().toISOString()}</CreDtTm></GrpHdr>` +
    `<TxInfAndSts><OrgnlEndToEndId>${transferId}</OrgnlEndToEndId><TxSts>${status}</TxSts>${rsn}</TxInfAndSts>` +
    `</FIToFIPmtStsRpt></Document>`
  );
}

export function sendReport(mq: IbmMq, report: string): Promise<unknown> {
  return mq.put('CLEARING.IN', report);
}

export function storedTransfers(db: Db, customerId: string): Promise<number> {
  return db.count('SELECT count(*) FROM transfers WHERE customer_id = $1', [customerId]);
}

// -- Drop folder (SFTP) --------------------------------------------------------------------------------------------

/**
 * The settlement file the service wrote, checked against its format (header, details, trailer, control totals). A
 * file the format refuses fails the test with the first reason on the FIRST line of its message, which is the only
 * line a verdict keeps.
 */
export async function expectSettlementFile(files: BatchFiles, name: string): Promise<BatchFile> {
  try {
    return await files.expectFile('outbound', name);
  } catch (error) {
    if (!(error instanceof FileRefused)) throw error;
    const problems = error.message
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .join('; ');
    throw new Error(`the settlement file ${name} breaks its format: ${problems}`, { cause: error });
  }
}

/** A row of the clearing house's reconciliation CSV for a transfer: its amount, a fee and the status it reports. */
export function reconRow(
  transferId: string,
  input: Pick<TransferRequest, 'valueDate' | 'amount'>,
  status: 'SETTLED' | 'REJECTED',
  overrides: Partial<{ amount: string; fee: string }> = {},
) {
  return { transferId, valueDate: input.valueDate, amount: input.amount, fee: '1500.00', status, ...overrides };
}

export { expect };
