/**
 * Tests for the IBM MQ catalog kind (framework/env/catalog/ibmmq.ts), schema/protocol helpers (ibmmq-schema.ts),
 * IbmMq REST v3 helper and mqCoverage (ibmmq.ts), plus a Docker-gated integration test against real IBM MQ.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { inspect } from 'node:util';
import type { Document } from '@xmldom/xmldom';
import {
  IBM_MQ_DEFAULT_APP_PASSWORD,
  IBM_MQ_DEFAULT_APP_USER,
  IBM_MQ_DEFAULT_CHANNEL,
  IBM_MQ_DEFAULT_QUEUE_MANAGER,
  IBM_MQ_LICENSE_URL,
  ibmmq,
  ibmMqOptions,
} from '../env/catalog/ibmmq.ts';
import type { Endpoint, KindContext } from '../env/catalog/types.ts';
import { parseEnvironment } from '../env/declare.ts';
import { plan, writeKindFiles } from '../env/generate.ts';
import { freePort } from '../env/lifecycle.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { localValue } from '../xml/xml.ts';
import { IbmMq, MQ_BROWSE_LIMIT, mqCoverage, MqSchemaViolation } from './ibmmq.ts';
import { parseLegacyDependency } from './legacy-config.ts';
import {
  closeJsonSchema,
  decodeMqProperties,
  encodeMqProperties,
  loadQueueSchema,
  validateQueueMessage,
} from './ibmmq-schema.ts';
import type { IbmMqDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';

const TESTDATA = resolve(import.meta.dirname, 'testdata/mq');
const CREDIT_TRANSFER_XSD = join(TESTDATA, 'credit-transfer.xsd');
const TRANSFER_STATUS_JSON = join(TESTDATA, 'transfer-status.json');
const BROKEN_XSD = join(TESTDATA, 'broken.xsd');

/** Returns `false` when both opt-in env vars are set, otherwise the skip reason naming both and IBM's licence URL. */
function dockerSuiteSkipReason(env: NodeJS.ProcessEnv = process.env): false | string {
  if (env.VGATE_DOCKER_TESTS === '1' && env.VGATE_IBMMQ_ACCEPT_LICENSE === '1') return false;
  return `requires VGATE_DOCKER_TESTS=1 and VGATE_IBMMQ_ACCEPT_LICENSE=1 (after reading IBM's developer licence at ${IBM_MQ_LICENSE_URL})`;
}

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function validCreditTransferXml(msgId: string, endToEndId = 'E2E-001', amount = '1250.50', ccy = 'USD'): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Document xmlns="urn:vgate:example:clearing:credit-transfer:v1">',
    '  <CreditTransfer>',
    '    <GrpHdr>',
    `      <MsgId>${msgId}</MsgId>`,
    '      <CreDtTm>2026-12-07T10:00:00Z</CreDtTm>',
    '    </GrpHdr>',
    '    <TxInf>',
    `      <EndToEndId>${endToEndId}</EndToEndId>`,
    `      <IntrBkSttlmAmt Ccy="${ccy}">${amount}</IntrBkSttlmAmt>`,
    '      <DbtrNm>Fictional Sender Co</DbtrNm>',
    '      <CdtrNm>Fictional Beneficiary Ltd</CdtrNm>',
    '    </TxInf>',
    '  </CreditTransfer>',
    '</Document>',
  ].join('\n');
}

function validStatusJson(transferId: string, status: 'SETTLED' | 'REJECTED' = 'SETTLED'): string {
  return JSON.stringify({ transferId, status, amountMinor: 125050, currency: 'USD' });
}

interface StoredMessage {
  messageId: string;
  body: string;
  correlationId?: string;
  usr?: string;
}

interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: string;
}

interface FakeMqServer {
  url: string;
  queues: Map<string, StoredMessage[]>;
  requests: RecordedRequest[];
  /** Optional hook to inject transient failures or simulate parallel-worker races. */
  intercept?: (req: RecordedRequest, res: ServerResponse) => boolean;
  pushRaw: (queue: string, body: string, opts?: { correlationId?: string; usr?: string; messageId?: string }) => string;
  close: () => Promise<void>;
}

/** In-process fake mimicking the exact IBM MQ 9.4.5.1-r1 REST API v3 endpoints verified against the real container. */
async function startFakeMq(
  opts: { qmgr?: string; user?: string; password?: string; queues?: string[] } = {},
): Promise<FakeMqServer> {
  const qmgr = opts.qmgr ?? 'QM1';
  const expectedAuth = `Basic ${Buffer.from(`${opts.user ?? 'app'}:${opts.password ?? 'secret-pass'}`).toString('base64')}`;
  const queues = new Map<string, StoredMessage[]>((opts.queues ?? ['CLEARING.OUT', 'CLEARING.IN']).map((q) => [q, []]));
  const requests: RecordedRequest[] = [];
  let seq = 1;
  const nextId = () => `ID:${String(seq++).padStart(48, '0')}`;

  const fake: FakeMqServer = {
    url: '',
    queues,
    requests,
    pushRaw: (queue, body, extra = {}) => {
      const list = queues.get(queue);
      if (!list) throw new Error(`fake MQ: unknown queue ${queue}`);
      const messageId = extra.messageId ?? nextId();
      list.push({ messageId, body, correlationId: extra.correlationId, usr: extra.usr });
      return messageId;
    },
    close: () => Promise.resolve(),
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: req.headers,
      body,
    };
    requests.push(recorded);

    if (fake.intercept?.(recorded, res)) return;

    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ error: [{ msgId: 'MQWB0104E', message: 'Not authenticated' }] }));
      return;
    }

    if ((req.method === 'POST' || req.method === 'DELETE') && !req.headers['ibm-mq-rest-csrf-token']) {
      res.writeHead(403, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ error: [{ msgId: 'MQWB0109E', message: 'Missing ibm-mq-rest-csrf-token header' }] }));
      return;
    }

    const match = /^\/ibmmq\/rest\/v3\/messaging\/qmgr\/([^/]+)\/queue\/([^/]+)\/(message|messagelist)$/.exec(
      parsed.pathname,
    );
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ error: [{ msgId: 'MQWB0116E', message: 'Unknown URI' }] }));
      return;
    }
    const [, reqQmgr, reqQueue, resource] = match.map((v) => decodeURIComponent(v));
    if (reqQmgr !== qmgr || !queues.has(reqQueue)) {
      res.writeHead(404, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(
        JSON.stringify({ error: [{ msgId: 'MQWB0201E', message: `Queue ${reqQueue} not found on ${reqQmgr}` }] }),
      );
      return;
    }
    const list = queues.get(reqQueue)!;

    if (resource === 'messagelist' && req.method === 'GET') {
      const limit = Number(parsed.searchParams.get('limit') ?? 10);
      const messages = list.slice(0, limit).map((m) => ({
        format: 'MQSTR',
        messageId: m.messageId,
        ...(m.correlationId !== undefined ? { correlationId: m.correlationId } : {}),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ messages }));
      return;
    }

    if (resource === 'message' && req.method === 'POST') {
      const messageId = nextId();
      const correlationId =
        typeof req.headers['ibm-mq-md-correlationid'] === 'string' ? req.headers['ibm-mq-md-correlationid'] : undefined;
      const usr = typeof req.headers['ibm-mq-usr'] === 'string' ? req.headers['ibm-mq-usr'] : undefined;
      list.push({ messageId, body, correlationId, usr });
      res.writeHead(201, {
        'Content-Type': 'text/plain; charset=utf-8',
        'ibm-mq-md-messageId': messageId,
        'ibm-mq-resolved-qmgr': qmgr,
      });
      res.end();
      return;
    }

    if (resource === 'message' && (req.method === 'GET' || req.method === 'DELETE')) {
      const id = parsed.searchParams.get('messageId');
      const idx = id ? list.findIndex((m) => m.messageId === id) : list.length > 0 ? 0 : -1;
      if (idx === -1) {
        res.writeHead(204);
        res.end();
        return;
      }
      const msg = req.method === 'DELETE' ? list.splice(idx, 1)[0] : list[idx];
      const headers: Record<string, string> = {
        'Content-Type': 'text/plain;charset=utf-8',
        'ibm-mq-md-messageId': msg.messageId,
        'ibm-mq-resolved-qmgr': qmgr,
      };
      if (msg.correlationId !== undefined) headers['ibm-mq-md-correlationId'] = msg.correlationId;
      if (msg.usr !== undefined) headers['ibm-mq-usr'] = msg.usr;
      res.writeHead(200, headers);
      res.end(msg.body);
      return;
    }

    res.writeHead(405);
    res.end();
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  fake.url = `http://127.0.0.1:${port}`;
  fake.close = () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));
  return fake;
}

function mqDep(restUrl: string, overrides: Partial<IbmMqDependency> = {}): IbmMqDependency {
  return {
    kind: 'ibmmq',
    restUrl,
    queueManager: 'QM1',
    user: 'app',
    password: 'secret-pass',
    queues: {
      'CLEARING.OUT': { schema: CREDIT_TRANSFER_XSD },
      'CLEARING.IN': { schema: TRANSFER_STATUS_JSON },
    },
    ...overrides,
  };
}

describe('IBM MQ catalog kind (framework/env/catalog/ibmmq.ts)', () => {
  const internal: Endpoint = { host: 'clearing', ports: { main: 1414, rest: 9080 } };
  const external: Endpoint = { host: '127.0.0.1', ports: { main: 51414, rest: 59080 } };
  const ctx = (options: Record<string, unknown>, envDir = '/tmp/vgate-env'): KindContext => ({
    name: 'clearing',
    options,
    internal,
    external,
    envDir,
  });

  it('refuses starting without acceptLicense strictly equal to true', () => {
    for (const bad of [{}, { acceptLicense: false }, { acceptLicense: 'true' }, { acceptLicense: 1 }]) {
      assert.throws(
        () => ibmMqOptions(ctx(bad)),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.includes(IBM_MQ_LICENSE_URL), err.message);
          assert.ok(err.message.includes('set acceptLicense: true on clearing'), err.message);
          return true;
        },
      );
      assert.throws(() => ibmmq.environment!(ctx(bad)), /developer licence accepted/);
      assert.throws(() => ibmmq.files!(ctx(bad)), /developer licence accepted/);
      assert.throws(() => ibmmq.exports(external, ctx(bad)), /developer licence accepted/);
    }
  });

  it('Docker-gated test requires BOTH VGATE_DOCKER_TESTS=1 and VGATE_IBMMQ_ACCEPT_LICENSE=1', () => {
    for (const env of [
      {},
      { VGATE_DOCKER_TESTS: '1' },
      { VGATE_IBMMQ_ACCEPT_LICENSE: '1' },
      { VGATE_DOCKER_TESTS: '1', VGATE_IBMMQ_ACCEPT_LICENSE: 'true' },
    ]) {
      const reason = dockerSuiteSkipReason(env);
      assert.equal(typeof reason, 'string');
      assert.ok((reason as string).includes('VGATE_DOCKER_TESTS=1'));
      assert.ok((reason as string).includes('VGATE_IBMMQ_ACCEPT_LICENSE=1'));
      assert.ok((reason as string).includes(IBM_MQ_LICENSE_URL));
    }
    assert.equal(dockerSuiteSkipReason({ VGATE_DOCKER_TESTS: '1', VGATE_IBMMQ_ACCEPT_LICENSE: '1' }), false);
  });

  it('generates secret files, mqweb HTTP config, MQSC queue definitions with AUTHREC, mounts and exports', () => {
    const c = ctx({
      acceptLicense: true,
      queueManager: 'QM_REMIT',
      appPassword: 'custom-dev-pass',
      queues: ['CLEARING.OUT', 'CLEARING.IN'],
    });

    assert.equal(ibmmq.kind, 'ibmmq');
    assert.equal(ibmmq.defaultImage, 'icr.io/ibm-messaging/mq:9.4.5.1-r1');
    assert.equal(ibmmq.platform, 'linux/amd64');
    assert.deepEqual(ibmmq.environment!(c), { LICENSE: 'accept', MQ_QMGR_NAME: 'QM_REMIT' });

    const files = ibmmq.files!(c);
    assert.equal(files.mqAppPassword, 'custom-dev-pass');
    assert.ok(files.mqAdminPassword.length > 0);
    assert.match(files['mqwebuser.xml'], /<variable name="httpPort" value="9080"\/>/);
    assert.match(files['99-vgate.mqsc'], /DEFINE QLOCAL\('CLEARING\.OUT'\) REPLACE/);
    assert.match(
      files['99-vgate.mqsc'],
      /SET AUTHREC PROFILE\('CLEARING\.OUT'\) PRINCIPAL\('app'\) OBJTYPE\(QUEUE\) AUTHADD\(BROWSE,GET,INQ,PUT\)/,
    );
    assert.match(files['99-vgate.mqsc'], /DEFINE QLOCAL\('CLEARING\.IN'\) REPLACE/);

    const mounts = ibmmq.mounts!(c);
    assert.equal(mounts['/tmp/vgate-env/clearing/mqAppPassword'], '/run/secrets/mqAppPassword');
    assert.equal(mounts['/tmp/vgate-env/clearing/mqAdminPassword'], '/run/secrets/mqAdminPassword');
    assert.equal(
      mounts['/tmp/vgate-env/clearing/mqwebuser.xml'],
      '/etc/mqm/web/installations/Installation1/servers/mqweb/mqwebuser.xml',
    );
    assert.equal(mounts['/tmp/vgate-env/clearing/99-vgate.mqsc'], '/etc/mqm/99-vgate.mqsc');

    assert.deepEqual(ibmmq.exports(internal, c), {
      host: 'clearing',
      port: '1414',
      channel: IBM_MQ_DEFAULT_CHANNEL,
      queueManager: 'QM_REMIT',
      appUser: IBM_MQ_DEFAULT_APP_USER,
      appPassword: 'custom-dev-pass',
      restUrl: 'http://clearing:9080',
    });
    assert.deepEqual(ibmmq.exports(external, c), {
      host: '127.0.0.1',
      port: '51414',
      channel: IBM_MQ_DEFAULT_CHANNEL,
      queueManager: 'QM_REMIT',
      appUser: IBM_MQ_DEFAULT_APP_USER,
      appPassword: 'custom-dev-pass',
      restUrl: 'http://127.0.0.1:59080',
    });
  });

  it('uses defaults and omits 99-vgate.mqsc when no custom queues are requested', () => {
    const c = ctx({ acceptLicense: true });
    assert.equal(ibmmq.files!(c)['99-vgate.mqsc'], undefined);
    assert.equal(ibmmq.mounts!(c)['/tmp/vgate-env/clearing/99-vgate.mqsc'], undefined);
    const exp = ibmmq.exports(external, c);
    assert.equal(exp.queueManager, IBM_MQ_DEFAULT_QUEUE_MANAGER);
    assert.equal(exp.appPassword, IBM_MQ_DEFAULT_APP_PASSWORD);
  });

  it('refuses invalid queue names, queueManager names and multiline passwords', () => {
    assert.throws(() => ibmMqOptions(ctx({ acceptLicense: true, queues: ['BAD QUEUE'] })), /valid MQ queue names/);
    assert.throws(() => ibmMqOptions(ctx({ acceptLicense: true, queues: ["A'); DELETE"] })), /valid MQ queue names/);
    assert.throws(() => ibmMqOptions(ctx({ acceptLicense: true, queues: 'CLEARING.OUT' })), /valid MQ queue names/);
    assert.throws(() => ibmMqOptions(ctx({ acceptLicense: true, queueManager: 'QM/1' })), /valid MQ name/);
    assert.throws(() => ibmMqOptions(ctx({ acceptLicense: true, appPassword: 'a\nb' })), /single-line/);
  });

  it('integrates with plan() to emit platform, read-only mounts, kind files and placeholder exports', () => {
    const decl = parseEnvironment(
      {
        app: {
          image: 'remit:dev',
          port: 8080,
          env: {
            MQ_HOST: '{clearing.host}',
            MQ_PORT: '{clearing.port}',
            MQ_CHANNEL: '{clearing.channel}',
            MQ_QMGR: '{clearing.queueManager}',
            MQ_REST: '{clearing.restUrl}',
          },
        },
        dependencies: {
          clearing: { kind: 'ibmmq', acceptLicense: true, queues: ['CLEARING.OUT'] },
        },
      },
      { service: '/repo/services/remit', project: '/repo' },
    )!;
    const ports = new Map([
      ['edge.api', 42000],
      ['app', 42001],
      ['clearing.main', 42002],
      ['clearing.rest', 42003],
    ]);
    const planned = plan({
      service: 'remit',
      runId: 'r1',
      decl,
      hostPort: (k) => ports.get(k) ?? 0,
      subnet: '10.80.1.0/24',
      envDir: '/tmp/env-remit',
    });
    const svc = (planned.compose.services as Record<string, Record<string, unknown>>).clearing;
    assert.equal(svc.platform, 'linux/amd64');
    assert.deepEqual(svc.environment, { LICENSE: 'accept', MQ_QMGR_NAME: 'QM1' });
    assert.ok(
      (svc.volumes as string[]).includes('/tmp/env-remit/clearing/mqAppPassword:/run/secrets/mqAppPassword:ro'),
    );
    assert.ok(planned.files['clearing/99-vgate.mqsc'].includes("DEFINE QLOCAL('CLEARING.OUT') REPLACE"));
    assert.equal(planned.appEnv.MQ_REST, 'http://clearing:9080');
    assert.equal(planned.external.clearing.restUrl, 'http://127.0.0.1:42003');
  });
});

describe('IBM MQ schema and property helpers (ibmmq-schema.ts)', () => {
  it('closes objects with properties, patternProperties, dependentSchemas, allOf and both $defs+definitions', () => {
    const temp = makeTempDir('vgate-mq-schema-');
    const writeJson = (name: string, schema: unknown) => {
      const path = join(temp, name);
      writeFileSync(path, JSON.stringify(schema));
      return path;
    };

    // allOf + $defs
    const allOfSchema = loadQueueSchema(
      'Q.ALLOF',
      writeJson('allof.json', {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $defs: { Base: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
        allOf: [{ $ref: '#/$defs/Base' }],
        type: 'object',
        required: ['amount'],
        properties: { amount: { type: 'integer' } },
      }),
    );
    assert.equal(allOfSchema.kind, 'json');
    assert.equal(allOfSchema.validate({ id: 't1', amount: 100 }), true);
    assert.equal(allOfSchema.validate({ id: 't1', amount: 100, rogue: 'nope' }), false);

    // patternProperties only: rejects undocumented extra property
    const ppSchema = loadQueueSchema(
      'Q.PP',
      writeJson('pp.json', { type: 'object', patternProperties: { '^x-': { type: 'string' } } }),
    );
    assert.equal(ppSchema.kind, 'json');
    assert.equal(ppSchema.validate({ 'x-a': 's' }), true);
    assert.equal(ppSchema.validate({ 'x-a': 's', rogue: 1 }), false);

    // dependentSchemas only: treats dependentSchemas-declared properties as declared and rejects extras
    const dsSchema = loadQueueSchema(
      'Q.DS',
      writeJson('ds.json', {
        type: 'object',
        dependentSchemas: { a: { properties: { a: { type: 'string' }, b: { type: 'string' } } } },
      }),
    );
    assert.equal(dsSchema.kind, 'json');
    assert.equal(dsSchema.validate({}), true);
    assert.equal(dsSchema.validate({ a: 's', b: 't' }), true);
    assert.equal(dsSchema.validate({ a: 's', rogue: 1 }), false);

    // Both $defs and definitions present; allOf references #/definitions/X
    const bothSchema = loadQueueSchema(
      'Q.BOTH',
      writeJson('both.json', {
        $defs: { Y: { type: 'string' } },
        definitions: { X: { type: 'object', properties: { a: { type: 'string' } } } },
        type: 'object',
        allOf: [{ $ref: '#/definitions/X' }],
        properties: { b: { type: 'string' } },
      }),
    );
    assert.equal(bothSchema.kind, 'json');
    assert.equal(bothSchema.validate({ a: 's', b: 't' }), true);
    assert.equal(bothSchema.validate({ a: 's', b: 't', rogue: 1 }), false);

    // props + oneOf, nested additionalProperties schema, and $ref inside array items
    const oneOfSchema = loadQueueSchema(
      'Q.ONEOF',
      writeJson('oneof.json', {
        type: 'object',
        required: ['kind'],
        properties: { kind: { type: 'string' } },
        oneOf: [
          { properties: { kind: { const: 'a' }, x: { type: 'string' } } },
          { properties: { kind: { const: 'b' }, y: { type: 'string' } } },
        ],
      }),
    );
    assert.equal(oneOfSchema.kind, 'json');
    assert.equal(oneOfSchema.validate({ kind: 'a', x: 's' }), true);

    const apNested = loadQueueSchema(
      'Q.AP',
      writeJson('ap.json', {
        type: 'object',
        additionalProperties: { type: 'object', properties: { a: { type: 'string' } } },
      }),
    );
    assert.equal(apNested.kind, 'json');
    assert.equal(apNested.validate({ k: { a: 's' } }), true);
    assert.equal(apNested.validate({ k: { a: 's', rogue: 1 } }), false);

    const arrRef = loadQueueSchema(
      'Q.ARR',
      writeJson('arr.json', {
        type: 'array',
        items: { $ref: '#/$defs/I' },
        $defs: { I: { type: 'object', properties: { a: { type: 'string' } } } },
      }),
    );
    assert.equal(arrRef.kind, 'json');
    assert.equal(arrRef.validate([{ a: 's' }]), true);
    assert.equal(arrRef.validate([{ a: 's', rogue: 1 }]), false);

    // Explicit additionalProperties: true stays open
    const open = closeJsonSchema({
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: true,
    });
    assert.equal(open.unevaluatedProperties, undefined);
    assert.equal(open.additionalProperties, true);
  });

  it('enforces Ajv strict mode: rejects misspelt keywords, unknown formats and legacy drafts while allowing annotations', () => {
    const temp = makeTempDir('vgate-mq-strict-');
    const writeJson = (name: string, schema: unknown) => {
      const path = join(temp, name);
      writeFileSync(path, JSON.stringify(schema));
      return path;
    };

    // Legitimate annotation keywords and ajv-formats formats compile and validate cleanly
    const annotated = loadQueueSchema(
      'Q.ANN',
      writeJson('annotated.json', {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'Status',
        description: 'Transfer status',
        $comment: 'vendored from fictional clearing house',
        deprecated: false,
        readOnly: false,
        writeOnly: false,
        default: {},
        example: { id: '550e8400-e29b-41d4-a716-446655440000', at: '2026-12-07T10:00:00Z' },
        examples: [{ id: '550e8400-e29b-41d4-a716-446655440000', at: '2026-12-07T10:00:00Z' }],
        type: 'object',
        required: ['id', 'at'],
        properties: {
          id: { type: 'string', format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' },
          at: { type: 'string', format: 'date-time' },
        },
      }),
    );
    assert.equal(annotated.kind, 'json');
    assert.equal(annotated.validate({ id: '550e8400-e29b-41d4-a716-446655440000', at: '2026-12-07T10:00:00Z' }), true);
    assert.equal(annotated.validate({ id: 'not-a-uuid', at: '2026-12-07T10:00:00Z' }), false);

    // Misspelt keywords fail loudly (no silent false pass!)
    assert.throws(
      () =>
        loadQueueSchema(
          'Q.TYPO1',
          writeJson('minimun.json', { type: 'object', properties: { n: { type: 'integer', minimun: 5 } } }),
        ),
      /unknown keyword.*minimun/,
    );
    assert.throws(
      () =>
        loadQueueSchema(
          'Q.TYPO2',
          writeJson('require.json', { type: 'object', require: ['n'], properties: { n: { type: 'integer' } } }),
        ),
      /unknown keyword.*require/,
    );

    // Unknown format fails (never a console-only warning!)
    assert.throws(
      () =>
        loadQueueSchema(
          'Q.FMT',
          writeJson('fmt.json', { type: 'object', properties: { c: { type: 'string', format: 'iso4217' } } }),
        ),
      /unknown format "iso4217"/,
    );

    // Draft-04 / draft-07 incompatible schemas fail to compile instead of silently passing
    assert.throws(
      () =>
        loadQueueSchema(
          'Q.D4',
          writeJson('d4.json', {
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: { n: { type: 'number', maximum: 5, exclusiveMaximum: true } },
          }),
        ),
      /invalid JSON Schema/,
    );
    assert.throws(
      () =>
        loadQueueSchema(
          'Q.TUP',
          writeJson('tup.json', { type: 'array', items: [{ type: 'string' }], additionalItems: false }),
        ),
      /invalid JSON Schema/,
    );
  });

  it('rejects XML namespace mismatches, extra elements/attributes and DOCTYPE entity expansion', async () => {
    const schema = loadQueueSchema('CLEARING.OUT', CREDIT_TRANSFER_XSD);
    const base = validCreditTransferXml('M1');

    assert.equal((await validateQueueMessage(schema, base)).ok, true);
    assert.equal(
      (await validateQueueMessage(schema, base.replace('urn:vgate:example:clearing:credit-transfer:v1', 'urn:other')))
        .ok,
      false,
    );
    assert.equal(
      (await validateQueueMessage(schema, base.replace(' xmlns="urn:vgate:example:clearing:credit-transfer:v1"', '')))
        .ok,
      false,
    );
    assert.equal(
      (
        await validateQueueMessage(
          schema,
          base.replace('<CdtrNm>Fictional Beneficiary Ltd</CdtrNm>', '<CdtrNm>Ok</CdtrNm><Rogue>x</Rogue>'),
        )
      ).ok,
      false,
    );
    assert.equal((await validateQueueMessage(schema, base.replace('<DbtrNm>', '<DbtrNm rogue="1">'))).ok, false);
    assert.equal(
      (
        await validateQueueMessage(
          schema,
          base
            .replace(
              '<?xml version="1.0" encoding="UTF-8"?>',
              '<?xml version="1.0"?><!DOCTYPE Document [<!ENTITY m "M1">]>',
            )
            .replace('<MsgId>M1</MsgId>', '<MsgId>&m;</MsgId>'),
        )
      ).ok,
      false,
    );
  });

  it('fails eagerly when a schema file is missing, invalid, non-object JSON or unsupported extension', () => {
    const temp = makeTempDir('vgate-mq-badschema-');
    const boolJson = join(temp, 'bool.json');
    writeFileSync(boolJson, 'true');
    const badJson = join(temp, 'syntax.json');
    writeFileSync(badJson, '{not json');
    const yamlFile = join(temp, 'contract.yaml');
    writeFileSync(yamlFile, 'type: object\n');

    assert.throws(() => loadQueueSchema('Q1', join(temp, 'missing.json')), /could not read JSON Schema/);
    assert.throws(() => loadQueueSchema('Q1', boolJson), /must be a JSON object/);
    assert.throws(() => loadQueueSchema('Q1', badJson), /could not read JSON Schema/);
    assert.throws(() => loadQueueSchema('Q1', yamlFile), /must be an \.xsd \(XML\) or \.json \(JSON Schema\)/);
  });

  it('encodes and decodes ibm-mq-usr properties, honouring quoted commas/semicolons on decode', () => {
    const encoded = encodeMqProperties({ env: 'test', note: 'hello world', retries: 3, rate: 1.25, active: true });
    assert.equal(
      encoded,
      'env;"test";string,note;"hello world";string,retries;3;integer,rate;1.25;double,active;true;boolean',
    );
    assert.deepEqual(decodeMqProperties(encoded ?? null), {
      env: 'test',
      note: 'hello world',
      retries: 3,
      rate: 1.25,
      active: true,
    });
    // Service-set quoted properties carrying commas, semicolons, empty strings or escaped quotes
    assert.deepEqual(
      decodeMqProperties('note;"a,b";string,detail;"x;y,z";string,empty;"";string,q;"a\\"b";string,count;4;integer'),
      { note: 'a,b', detail: 'x;y,z', empty: '', q: 'a"b', count: 4 },
    );

    assert.throws(() => encodeMqProperties({ 'bad name': 'x' }), /Invalid MQ property name/);
    assert.throws(() => encodeMqProperties({ note: 'a,b' }), /cannot contain/);
    assert.throws(() => encodeMqProperties({ note: 'a;b' }), /cannot contain/);
    assert.throws(() => encodeMqProperties({ note: 'a"b' }), /cannot contain/);
    assert.throws(() => encodeMqProperties({ n: Number.NaN }), /must be finite/);
  });
});

describe('IbmMq helper against fake REST v3 server', () => {
  it('puts valid XML and JSON messages with CSRF, correlationId and properties, and records coverage', async () => {
    const fake = await startFakeMq();
    try {
      const records: StubRecord[] = [];
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        (r) => records.push(r),
      );

      const corrId = 'ID:0102030405060708090a0b0c0d0e0f101112131415161718';
      const putXml = await mq.put('CLEARING.OUT', validCreditTransferXml('MSG-1'), {
        correlationId: corrId,
        properties: { channel: 'remit', attempt: 1, urgent: false },
      });
      assert.match(putXml.messageId, /^ID:[0-9a-fA-F]{48}$/);
      assert.equal(putXml.correlationId, corrId);

      const postReq = fake.requests.find((r) => r.method === 'POST');
      assert.ok(postReq);
      assert.equal(postReq.headers['ibm-mq-rest-csrf-token'], 'vgate');
      assert.equal(postReq.headers['ibm-mq-md-correlationid'], corrId);
      assert.equal(postReq.headers['ibm-mq-usr'], 'channel;"remit";string,attempt;1;integer,urgent;false;boolean');
      assert.equal(postReq.headers['content-type'], 'text/plain;charset=utf-8');

      await mq.put('CLEARING.IN', validStatusJson('TX-1'), { correlationId: 'corr-tx-1' });
      assert.deepEqual(records, [
        { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'put' },
        { dependency: 'clearing', operation: 'CLEARING.IN', status: 'put' },
      ]);
      // Both remaining messages are valid, so close() succeeds and leaves them on the queues
      await mq.close();
      assert.equal(fake.queues.get('CLEARING.OUT')!.length, 1);
      assert.equal(fake.queues.get('CLEARING.IN')!.length, 1);
    } finally {
      await fake.close();
    }
  });

  it('connect() compiles every queue XSD and JSON Schema eagerly (broken XSD or typo keyword fails connect)', async () => {
    const fake = await startFakeMq({ queues: ['BROKEN.Q', 'NOTSCHEMA.Q', 'TYPO.Q'] });
    const temp = makeTempDir('vgate-mq-connect-');
    const notSchema = join(temp, 'notschema.xsd');
    writeFileSync(notSchema, '<foo/>');
    const typoJson = join(temp, 'typo.json');
    writeFileSync(typoJson, JSON.stringify({ type: 'object', properties: { n: { type: 'integer', minimun: 5 } } }));
    try {
      await assert.rejects(
        () =>
          IbmMq.connect(
            'clearing',
            mqDep(fake.url, { queues: { 'BROKEN.Q': { schema: BROKEN_XSD } } }),
            () => undefined,
            () => undefined,
          ),
        /Queue BROKEN\.Q: XSD schema .*broken\.xsd failed to compile/,
      );
      await assert.rejects(
        () =>
          IbmMq.connect(
            'clearing',
            mqDep(fake.url, { queues: { 'NOTSCHEMA.Q': { schema: notSchema } } }),
            () => undefined,
            () => undefined,
          ),
        /Queue NOTSCHEMA\.Q: XSD schema .*notschema\.xsd failed to compile/,
      );
      await assert.rejects(
        () =>
          IbmMq.connect(
            'clearing',
            mqDep(fake.url, { queues: { 'TYPO.Q': { schema: typoJson } } }),
            () => undefined,
            () => undefined,
          ),
        /unknown keyword.*minimun/,
      );
    } finally {
      await fake.close();
    }
  });

  it('refuses put when XML or JSON breaks the queue schema', async () => {
    const fake = await startFakeMq();
    try {
      const records: StubRecord[] = [];
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        (r) => records.push(r),
      );
      const before = fake.requests.length;

      // Missing required XML element (<IntrBkSttlmAmt>)
      const missingAmt = validCreditTransferXml('MSG-BAD').replace(/<IntrBkSttlmAmt[^>]*>[^<]*<\/IntrBkSttlmAmt>/, '');
      await assert.rejects(() => mq.put('CLEARING.OUT', missingAmt), MqSchemaViolation);

      // Malformed XML
      await assert.rejects(() => mq.put('CLEARING.OUT', '<Document><unclosed>'), MqSchemaViolation);

      // JSON missing required field
      await assert.rejects(
        () => mq.put('CLEARING.IN', JSON.stringify({ transferId: 'TX-1', status: 'SETTLED' })),
        MqSchemaViolation,
      );

      // JSON undocumented extra field (caught because JSON object schemas are closed by default)
      await assert.rejects(
        () =>
          mq.put(
            'CLEARING.IN',
            JSON.stringify({ transferId: 'TX-1', status: 'SETTLED', amountMinor: 50, currency: 'USD', rogue: 1 }),
          ),
        (err: unknown) => err instanceof MqSchemaViolation && /rogue/.test(err.message),
      );

      // Non-JSON body on a JSON queue
      await assert.rejects(() => mq.put('CLEARING.IN', 'plain text'), MqSchemaViolation);

      // Invalid ID: correlationId (not 48 hex chars)
      await assert.rejects(
        () => mq.put('CLEARING.IN', validStatusJson('TX-1'), { correlationId: 'ID:short' }),
        /48 hex characters/,
      );

      assert.equal(fake.requests.length, before, 'no POST should be sent when validation fails');
      assert.equal(records.length, 0, 'failed puts must not be recorded as coverage');
    } finally {
      await fake.close();
    }
  });

  it('refuses undeclared queues on put, expect and expectNone without calling MQ', async () => {
    const fake = await startFakeMq();
    try {
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        () => undefined,
      );
      const before = fake.requests.length;

      await assert.rejects(() => mq.put('UNKNOWN.Q', '{}'), /not declared on ibmmq dependency "clearing"/);
      await assert.rejects(
        () => mq.expect('UNKNOWN.Q', { '$.transferId': '1' }, { timeoutMs: 50 }),
        /not declared on ibmmq dependency "clearing"/,
      );
      await assert.rejects(
        () => mq.expectNone('UNKNOWN.Q', { '$.transferId': '1' }, { waitMs: 50 }),
        /not declared on ibmmq dependency "clearing"/,
      );
      assert.equal(fake.requests.length, before);
    } finally {
      await fake.close();
    }
  });

  it('expect browses non-destructively, picks the matching message out of several, deletes ONLY it and returns parsed fields', async () => {
    const fake = await startFakeMq();
    try {
      const records: StubRecord[] = [];
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        (r) => records.push(r),
      );

      // Seed 3 XML messages; the target is in the middle with a quoted comma property
      const id1 = fake.pushRaw('CLEARING.OUT', validCreditTransferXml('MSG-OTHER-1', 'E2E-1'));
      const id2 = fake.pushRaw('CLEARING.OUT', validCreditTransferXml('MSG-MINE', 'E2E-TARGET', '500.00', 'EUR'), {
        correlationId: 'corr-mine',
        usr: 'source;"remit-api,v2";string,seq;7;integer',
      });
      const id3 = fake.pushRaw('CLEARING.OUT', validCreditTransferXml('MSG-OTHER-2', 'E2E-3'));

      const xmlMsg = await mq.expect<Document>(
        'CLEARING.OUT',
        { 'GrpHdr/MsgId': 'MSG-MINE', 'TxInf/EndToEndId': 'E2E-TARGET' },
        { timeoutMs: 1000 },
      );
      assert.equal(xmlMsg.messageId, id2);
      assert.equal(xmlMsg.correlationId, 'corr-mine');
      assert.deepEqual(xmlMsg.properties, { source: 'remit-api,v2', seq: 7 });
      assert.equal(localValue(xmlMsg.parsed, 'TxInf/IntrBkSttlmAmt'), '500.00');

      // Other workers' messages MUST still be on the queue untouched
      assert.deepEqual(
        fake.queues.get('CLEARING.OUT')!.map((m) => m.messageId),
        [id1, id3],
      );

      // Verify DELETE sent CSRF header and targeted the exact messageId
      const delReq = fake.requests.find((r) => r.method === 'DELETE');
      assert.ok(delReq);
      assert.equal(delReq.headers['ibm-mq-rest-csrf-token'], 'vgate');
      assert.equal(delReq.query.get('messageId'), id2);

      // Also verify JSON queue matching with simple JSONPath
      const j1 = fake.pushRaw('CLEARING.IN', validStatusJson('TX-OTHER'));
      const j2 = fake.pushRaw('CLEARING.IN', validStatusJson('TX-TARGET', 'REJECTED'));
      const jsonMsg = await mq.expect<{ transferId: string; status: string }>(
        'CLEARING.IN',
        { '$.transferId': 'TX-TARGET' },
        { timeoutMs: 1000 },
      );
      assert.equal(jsonMsg.messageId, j2);
      assert.equal(jsonMsg.parsed.status, 'REJECTED');
      assert.deepEqual(
        fake.queues.get('CLEARING.IN')!.map((m) => m.messageId),
        [j1],
      );

      assert.deepEqual(records, [
        { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'received' },
        { dependency: 'clearing', operation: 'CLEARING.IN', status: 'received' },
      ]);
    } finally {
      await fake.close();
    }
  });

  it('fails closed when a queue reaches the 1000-message browse limit (1001 messages)', async () => {
    const fake = await startFakeMq({ queues: ['CLEARING.IN'] });
    try {
      for (let i = 0; i < MQ_BROWSE_LIMIT + 1; i++) {
        fake.pushRaw('CLEARING.IN', validStatusJson(`T${i}`));
      }
      const dep = mqDep(fake.url, { queues: { 'CLEARING.IN': { schema: TRANSFER_STATUS_JSON } } });
      const mq = await IbmMq.connect(
        'clearing',
        dep,
        () => undefined,
        () => undefined,
      );

      // T1000 is the 1001st message: expectNone MUST throw rather than falsely pass!
      await assert.rejects(
        () => mq.expectNone('CLEARING.IN', { '$.transferId': 'T1000' }, { waitMs: 50, pollMs: 10 }),
        /queue CLEARING\.IN holds at least 1000 messages; vgate cannot prove a message is absent/,
      );

      // expect for T1000 must explain the queue was too long to search completely
      await assert.rejects(
        () => mq.expect('CLEARING.IN', { '$.transferId': 'T1000' }, { timeoutMs: 100, pollMs: 25 }),
        /queue CLEARING\.IN holds at least 1000 messages and was too long to search completely/,
      );

      // close() must also report the queue could not be fully checked
      await assert.rejects(() => mq.close(), /CLEARING\.IN: queue holds at least 1000 messages/);

      // A message within the first 1000 can still be matched and consumed
      const found = await mq.expect<{ transferId: string }>(
        'CLEARING.IN',
        { '$.transferId': 'T5' },
        { timeoutMs: 1000 },
      );
      assert.equal(found.parsed.transferId, 'T5');
    } finally {
      await fake.close();
    }
  });

  it('close() validates every remaining message on every declared queue without removing them', async () => {
    const secret = 'close-secret-pw-42';
    const fake = await startFakeMq({ password: secret });
    try {
      const dep = mqDep(fake.url, { password: secret });
      const mq = await IbmMq.connect(
        'clearing',
        dep,
        () => undefined,
        () => undefined,
      );

      // Valid messages pass close() and stay on their queues
      const okXml = fake.pushRaw('CLEARING.OUT', validCreditTransferXml('MSG-OK'));
      const okJson = fake.pushRaw('CLEARING.IN', validStatusJson('TX-OK'));
      await mq.close();
      assert.deepEqual(
        fake.queues.get('CLEARING.OUT')!.map((m) => m.messageId),
        [okXml],
      );
      assert.deepEqual(
        fake.queues.get('CLEARING.IN')!.map((m) => m.messageId),
        [okJson],
      );

      // Service leaves broken XML on CLEARING.OUT and broken JSON (extra field) on CLEARING.IN without any expect()
      const badXmlBody = validCreditTransferXml('MSG-BAD').replace(/<IntrBkSttlmAmt[^>]*>[^<]*<\/IntrBkSttlmAmt>/, '');
      const badXmlId = fake.pushRaw('CLEARING.OUT', badXmlBody);
      const badJsonId = fake.pushRaw(
        'CLEARING.IN',
        JSON.stringify({
          transferId: 'TX-BAD',
          status: 'SETTLED',
          amountMinor: 10,
          currency: 'USD',
          leakedField: secret,
        }),
      );

      await assert.rejects(
        () => mq.close(),
        (err: unknown) => {
          assert.ok(err instanceof MqSchemaViolation);
          assert.ok(err.message.includes('CLEARING.OUT'), err.message);
          assert.ok(err.message.includes(badXmlId), err.message);
          assert.ok(err.message.includes('IntrBkSttlmAmt'), err.message);
          assert.ok(err.message.includes('CLEARING.IN'), err.message);
          assert.ok(err.message.includes(badJsonId), err.message);
          assert.ok(err.message.includes('leakedField'), err.message);
          assert.ok(!err.message.includes(secret), 'close() error must mask credentials');
          return true;
        },
      );

      // close() never deletes any messages (valid or invalid)
      assert.equal(fake.queues.get('CLEARING.OUT')!.length, 2);
      assert.equal(fake.queues.get('CLEARING.IN')!.length, 2);
    } finally {
      await fake.close();
    }
  });

  it('expect fails with schema reasons when a matching message breaks its schema (XML and JSON)', async () => {
    const fake = await startFakeMq();
    try {
      const records: StubRecord[] = [];
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        (r) => records.push(r),
      );

      // XML message matches GrpHdr/MsgId but misses required IntrBkSttlmAmt
      const badXml = validCreditTransferXml('MSG-BROKEN').replace(/<IntrBkSttlmAmt[^>]*>[^<]*<\/IntrBkSttlmAmt>/, '');
      fake.pushRaw('CLEARING.OUT', badXml);
      await assert.rejects(
        () => mq.expect('CLEARING.OUT', { 'GrpHdr/MsgId': 'MSG-BROKEN' }, { timeoutMs: 500 }),
        (err: unknown) => err instanceof MqSchemaViolation && /IntrBkSttlmAmt/.test(err.message),
      );

      // JSON message matches $.transferId but carries an undocumented field
      fake.pushRaw(
        'CLEARING.IN',
        JSON.stringify({ transferId: 'TX-BROKEN', status: 'SETTLED', amountMinor: 10, currency: 'USD', extra: 'bad' }),
      );
      await assert.rejects(
        () => mq.expect('CLEARING.IN', { '$.transferId': 'TX-BROKEN' }, { timeoutMs: 500 }),
        (err: unknown) => err instanceof MqSchemaViolation && /extra/.test(err.message),
      );

      assert.equal(records.length, 0);
    } finally {
      await fake.close();
    }
  });

  it('expect times out cleanly without deleting unrelated messages, and refuses empty or invalid match', async () => {
    const fake = await startFakeMq();
    try {
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        () => undefined,
      );
      const other = fake.pushRaw('CLEARING.IN', validStatusJson('TX-OTHER'));
      fake.pushRaw('CLEARING.IN', 'not-even-json');

      await assert.rejects(() => mq.expect('CLEARING.IN', {}, { timeoutMs: 50 }), /match is empty/);
      await assert.rejects(
        () => mq.expect('CLEARING.IN', { transferId: 'TX-1' }, { timeoutMs: 50 }),
        /Not a simple JSONPath/,
      );
      await assert.rejects(
        () => mq.expect('CLEARING.OUT', { 'bad/path[0]': '1' }, { timeoutMs: 50 }),
        /not a local-name path/,
      );
      await assert.rejects(
        () => mq.expect('CLEARING.IN', { '$.transferId': 'TX-MISSING' }, { timeoutMs: 120, pollMs: 25 }),
        /No message on clearing queue CLEARING\.IN matched.*2 other message\(s\) inspected/,
      );
      assert.equal(fake.queues.get('CLEARING.IN')![0].messageId, other);
    } finally {
      await fake.close();
    }
  });

  it('expect handles parallel-worker races (204 on GET or DELETE) without returning a stolen message', async () => {
    const fake = await startFakeMq();
    try {
      const records: StubRecord[] = [];
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        (r) => records.push(r),
      );
      const racedId = fake.pushRaw('CLEARING.IN', validStatusJson('TX-RACE'));
      let racedOnce = false;

      // Simulate another worker deleting racedId right between our GET and DELETE, then a second matching message arrives.
      fake.intercept = (req, res) => {
        if (req.method === 'DELETE' && req.query.get('messageId') === racedId && !racedOnce) {
          racedOnce = true;
          const list = fake.queues.get('CLEARING.IN')!;
          const idx = list.findIndex((m) => m.messageId === racedId);
          if (idx >= 0) list.splice(idx, 1);
          fake.pushRaw('CLEARING.IN', validStatusJson('TX-RACE', 'REJECTED'));
          res.writeHead(204);
          res.end();
          return true;
        }
        return false;
      };

      const msg = await mq.expect<{ status: string }>(
        'CLEARING.IN',
        { '$.transferId': 'TX-RACE' },
        { timeoutMs: 1000, pollMs: 20 },
      );
      assert.notEqual(msg.messageId, racedId);
      assert.equal(msg.parsed.status, 'REJECTED');
      assert.equal(records.length, 1);
    } finally {
      await fake.close();
    }
  });

  it('expectNone passes when absent, fails without deleting when present, and refuses bad match on an empty queue', async () => {
    const fake = await startFakeMq();
    try {
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url),
        () => undefined,
        () => undefined,
      );

      // Even on an empty queue, empty or malformed matches must throw (never falsely pass!).
      await assert.rejects(() => mq.expectNone('CLEARING.IN', {}, { waitMs: 20 }), /match is empty/);
      await assert.rejects(
        () => mq.expectNone('CLEARING.IN', { badPath: 'x' }, { waitMs: 20 }),
        /Not a simple JSONPath/,
      );

      fake.pushRaw('CLEARING.IN', validStatusJson('TX-OTHER'));
      await mq.expectNone('CLEARING.IN', { '$.transferId': 'TX-ABSENT' }, { waitMs: 80, pollMs: 20 });

      const presentId = fake.pushRaw('CLEARING.IN', validStatusJson('TX-FOUND'));
      await assert.rejects(
        () => mq.expectNone('CLEARING.IN', { '$.transferId': 'TX-FOUND' }, { waitMs: 200, pollMs: 20 }),
        /Expected no message on clearing queue CLEARING\.IN/,
      );
      // Read-only: must not have deleted the message
      assert.ok(fake.queues.get('CLEARING.IN')!.some((m) => m.messageId === presentId));
    } finally {
      await fake.close();
    }
  });

  it('refuses writes on a non-disposable environment via DependencyGuard, while allowing read-only expectNone', async () => {
    const fake = await startFakeMq();
    try {
      const sharedGuard = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'clearing');
      const mq = await IbmMq.connect('clearing', mqDep(fake.url), sharedGuard, () => undefined);
      const before = fake.requests.length;

      await assert.rejects(() => mq.put('CLEARING.IN', validStatusJson('TX-1')), WriteRefused);
      await assert.rejects(() => mq.expect('CLEARING.IN', { '$.transferId': 'TX-1' }, { timeoutMs: 50 }), WriteRefused);
      assert.equal(fake.requests.length, before, 'guard must stop before hitting MQ');

      // Read-only browse stays allowed
      await mq.expectNone('CLEARING.IN', { '$.transferId': 'TX-1' }, { waitMs: 30, pollMs: 10 });

      // Explicit allowWrites permits put/get
      const allowedGuard = guardDependency(
        { name: 'staging', disposable: false, allowWrites: ['clearing:put', 'clearing:get'] },
        'clearing',
      );
      const mqAllowed = await IbmMq.connect('clearing', mqDep(fake.url), allowedGuard, () => undefined);
      await mqAllowed.put('CLEARING.IN', validStatusJson('TX-ALLOWED'));
      const got = await mqAllowed.expect('CLEARING.IN', { '$.transferId': 'TX-ALLOWED' }, { timeoutMs: 500 });
      assert.equal((got.parsed as { transferId: string }).transferId, 'TX-ALLOWED');
    } finally {
      await fake.close();
    }
  });

  it('refuses credentials in restUrl, fails fast on fetch TypeError, and hides credentials from inspect/JSON/errors', async () => {
    const secret = 'ultra-secret-mq-password-999';
    const b64 = Buffer.from(`app:${secret}`).toString('base64');
    const fake = await startFakeMq({ password: secret });
    try {
      // restUrl with credentials fails immediately without echoing URL or password
      for (const badUrl of [
        `http://app:${secret}@127.0.0.1:9080`,
        'http://onlyuser@127.0.0.1:9080',
        `http://:${secret}@127.0.0.1:9080`,
      ]) {
        const t0 = Date.now();
        await assert.rejects(
          () =>
            IbmMq.connect(
              'clearing',
              mqDep(badUrl, { password: secret }),
              () => undefined,
              () => undefined,
              { connectTimeoutMs: 10_000 },
            ),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.equal(err.message, 'restUrl of clearing must not contain credentials; use user/password');
            assert.ok(!err.message.includes(secret));
            assert.ok(!err.message.includes('onlyuser'));
            return true;
          },
        );
        assert.ok(Date.now() - t0 < 1000, 'credentialed restUrl must fail immediately');
      }

      // Fatal fetch TypeError (e.g. bad port 1) must NOT retry for connectTimeoutMs
      const tBad = Date.now();
      await assert.rejects(
        () =>
          IbmMq.connect(
            'clearing',
            mqDep('http://127.0.0.1:1', { password: secret }),
            () => undefined,
            () => undefined,
            { connectTimeoutMs: 10_000 },
          ),
        /messaging REST API request failed/,
      );
      assert.ok(Date.now() - tBad < 2000, 'fatal fetch TypeError must not be retried');

      // Transient 503 twice, then ready
      let failures = 0;
      fake.intercept = (req, res) => {
        if (req.path.endsWith('/messagelist') && failures < 2) {
          failures++;
          res.writeHead(503);
          res.end('mqweb starting');
          return true;
        }
        return false;
      };
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url, { password: secret }),
        () => undefined,
        () => undefined,
        { connectTimeoutMs: 5000 },
      );
      assert.equal(failures, 2);

      // Hide credentials from util.inspect, customInspect: false, and JSON.stringify
      for (const repr of [
        inspect(mq),
        inspect(mq, { customInspect: false, showHidden: true, depth: 5 }),
        JSON.stringify(mq),
      ]) {
        assert.ok(!repr.includes(secret), `password leaked in representation: ${repr}`);
        assert.ok(!repr.includes(b64), `basic auth leaked in representation: ${repr}`);
      }

      // 500 on put must not contain password or base64 auth
      fake.intercept = (req, res) => {
        if (req.method === 'POST') {
          res.writeHead(500);
          res.end(`internal error echoing ${secret}`);
          return true;
        }
        return false;
      };
      await assert.rejects(
        () => mq.put('CLEARING.IN', validStatusJson('TX-500')),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes(secret), 'password leaked in error');
          assert.ok(!err.message.includes(b64), 'base64 credentials leaked in error');
          return true;
        },
      );

      // Wrong password fails fast on 401 without leaking the password
      fake.intercept = undefined;
      const wrongPass = 'wrong-secret-password-777';
      const t0 = Date.now();
      await assert.rejects(
        () =>
          IbmMq.connect(
            'clearing',
            mqDep(fake.url, { password: wrongPass }),
            () => undefined,
            () => undefined,
            {
              connectTimeoutMs: 10_000,
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 401/);
          assert.ok(!err.message.includes(wrongPass), 'password leaked in 401 error');
          assert.ok(!err.message.includes(Buffer.from(`app:${wrongPass}`).toString('base64')));
          return true;
        },
      );
      assert.ok(Date.now() - t0 < 2000, '401 should fail fast instead of waiting for connectTimeoutMs');
    } finally {
      await fake.close();
    }
  });

  it('a queue with a direction: out refuses put, in refuses expect, and coverage asks only for the row it can have', async () => {
    const fake = await startFakeMq();
    try {
      const queues = {
        'CLEARING.OUT': { schema: CREDIT_TRANSFER_XSD, direction: 'out' as const },
        'CLEARING.IN': { schema: TRANSFER_STATUS_JSON, direction: 'in' as const },
      };
      const mq = await IbmMq.connect(
        'clearing',
        mqDep(fake.url, { queues }),
        () => undefined,
        () => undefined,
      );
      await assert.rejects(() => mq.put('CLEARING.OUT', '<x/>'), /it is an out queue \(the service puts on it\)/);
      await assert.rejects(
        () => mq.expect('CLEARING.IN', { '$.transferId': 'T1' }, { timeoutMs: 50 }),
        /it is an in queue \(the service reads it\)/,
      );
      await mq.close();
      assert.deepEqual(mqCoverage('clearing', mqDep(fake.url, { queues }), []), [
        { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'received', stubbed: false },
        { dependency: 'clearing', operation: 'CLEARING.IN', status: 'put', stubbed: false },
      ]);
    } finally {
      await fake.close();
    }
  });

  it('parses a queue direction and refuses an unknown one or an unknown field', () => {
    const raw = (queues: unknown) => ({
      kind: 'ibmmq',
      restUrl: 'http://127.0.0.1:9080',
      queueManager: 'QM1',
      user: 'app',
      password: 'p',
      queues,
    });
    const parsed = parseLegacyDependency(
      'ibmmq',
      raw({ A: { schema: 'a.xsd', direction: 'out' }, B: { schema: 'b.xsd' } }),
      'deps.mq',
      '/svc',
    ) as IbmMqDependency;
    assert.deepEqual(parsed.queues, { A: { schema: '/svc/a.xsd', direction: 'out' }, B: { schema: '/svc/b.xsd' } });
    assert.throws(
      () => parseLegacyDependency('ibmmq', raw({ A: { schema: 'a.xsd', direction: 'both' } }), 'deps.mq', '/svc'),
      /deps\.mq\.queues\.A\.direction must be out \(the service puts\) or in \(the service reads\)/,
    );
    assert.throws(
      () => parseLegacyDependency('ibmmq', raw({ A: { schema: 'a.xsd', direktion: 'in' } }), 'deps.mq', '/svc'),
      /deps\.mq\.queues\.A has unknown field\(s\): direktion/,
    );
  });

  it('mqCoverage produces one row per (queue, put|received) and reflects recorded observations', () => {
    const dep = mqDep('http://127.0.0.1:9080');
    const records: StubRecord[] = [
      { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'received' },
      { dependency: 'clearing', operation: 'CLEARING.IN', status: 'put' },
      { dependency: 'other-mq', operation: 'CLEARING.OUT', status: 'put' },
    ];
    assert.deepEqual(mqCoverage('clearing', dep, records), [
      { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'put', stubbed: false },
      { dependency: 'clearing', operation: 'CLEARING.OUT', status: 'received', stubbed: true },
      { dependency: 'clearing', operation: 'CLEARING.IN', status: 'put', stubbed: true },
      { dependency: 'clearing', operation: 'CLEARING.IN', status: 'received', stubbed: false },
    ]);
  });
});

describe('IBM MQ real container integration (Docker-gated)', { skip: dockerSuiteSkipReason() }, () => {
  it('starts icr.io/ibm-messaging/mq:9.4.5.1-r1 with catalog files, defines VGATE.TEST.OUT, puts and expects a message', async () => {
    const containerName = 'm6mq-qm';
    const envDir = makeTempDir('vgate-m6mq-docker-');
    const restPort = await freePort();
    const mqPort = await freePort();
    const ctx: KindContext = {
      name: 'clearing',
      options: { acceptLicense: true, queues: ['VGATE.TEST.OUT'] },
      internal: { host: 'clearing', ports: { main: 1414, rest: 9080 } },
      external: { host: '127.0.0.1', ports: { main: mqPort, rest: restPort } },
      envDir,
    };

    const files = ibmmq.files!(ctx);
    const kindFiles = Object.fromEntries(Object.entries(files).map(([rel, content]) => [`clearing/${rel}`, content]));
    writeKindFiles(envDir, kindFiles);
    const mounts = ibmmq.mounts!(ctx);
    const envVars = ibmmq.environment!(ctx);
    const exports = ibmmq.exports(ctx.external, ctx);

    // Ensure no leftover container with this name before starting
    spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });

    const startedAt = Date.now();
    try {
      const args = [
        'run',
        '-d',
        '--name',
        containerName,
        '--platform',
        ibmmq.platform!,
        '-p',
        `127.0.0.1:${mqPort}:1414`,
        '-p',
        `127.0.0.1:${restPort}:9080`,
        ...Object.entries(envVars).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
        ...Object.entries(mounts).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]),
        ibmmq.defaultImage,
      ];
      const runRes = spawnSync('docker', args, { encoding: 'utf8' });
      assert.equal(runRes.status, 0, `docker run failed: ${runRes.stderr || runRes.stdout}`);

      // Wait for the catalog health check (chkmqready + REST v3)
      assert.ok('exec' in ibmmq.health);
      const deadline = Date.now() + (ibmmq.healthTimeout ?? 240) * 1000;
      let ready = false;
      while (Date.now() < deadline) {
        const probe = spawnSync('docker', ['exec', containerName, ...ibmmq.health.exec], { encoding: 'utf8' });
        if (probe.status === 0) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (!ready) {
        const logs = spawnSync('docker', ['logs', '--tail', '40', containerName], { encoding: 'utf8' });
        assert.fail(`IBM MQ container did not become healthy after ${elapsedSec}s:\n${logs.stdout}\n${logs.stderr}`);
      }
      process.stdout.write(`IBM MQ container ${containerName} ready in ${elapsedSec}s (platform ${ibmmq.platform})\n`);

      const records: StubRecord[] = [];
      const dep: IbmMqDependency = {
        kind: 'ibmmq',
        restUrl: exports.restUrl,
        queueManager: exports.queueManager,
        user: exports.appUser,
        password: exports.appPassword,
        queues: { 'VGATE.TEST.OUT': { schema: CREDIT_TRANSFER_XSD } },
      };
      const mq = await IbmMq.connect(
        'clearing',
        dep,
        () => undefined,
        (r) => records.push(r),
      );

      // Put two messages: one unrelated, one target with correlationId + user properties
      const otherPut = await mq.put('VGATE.TEST.OUT', validCreditTransferXml('MSG-REAL-OTHER', 'E2E-OTHER'));
      assert.match(otherPut.messageId, /^ID:[0-9a-fA-F]{48}$/);

      const targetPut = await mq.put(
        'VGATE.TEST.OUT',
        validCreditTransferXml('MSG-REAL-TARGET', 'E2E-REAL', '999.25', 'GBP'),
        {
          correlationId: 'real-corr-001',
          properties: { origin: 'vgate test', priorityTag: 2, dryRun: false },
        },
      );
      assert.match(targetPut.messageId, /^ID:[0-9a-fA-F]{48}$/);

      // Expect picks ONLY the target message and deletes ONLY it
      const got = await mq.expect<Document>(
        'VGATE.TEST.OUT',
        { 'GrpHdr/MsgId': 'MSG-REAL-TARGET' },
        { timeoutMs: 10_000 },
      );
      assert.equal(got.messageId, targetPut.messageId);
      assert.equal(got.correlationId, 'real-corr-001');
      assert.deepEqual(got.properties, { origin: 'vgate test', priorityTag: 2, dryRun: false });
      assert.equal(localValue(got.parsed, 'TxInf/IntrBkSttlmAmt'), '999.25');

      // The target is gone, while the unrelated message is still intact on the queue
      await mq.expectNone('VGATE.TEST.OUT', { 'GrpHdr/MsgId': 'MSG-REAL-TARGET' }, { waitMs: 300 });
      const otherGot = await mq.expect<Document>(
        'VGATE.TEST.OUT',
        { 'GrpHdr/MsgId': 'MSG-REAL-OTHER' },
        { timeoutMs: 5_000 },
      );
      assert.equal(otherGot.messageId, otherPut.messageId);

      // Schema refusal still blocks invalid messages before reaching MQ
      const invalidXml = validCreditTransferXml('MSG-BAD').replace(/<DbtrNm>[^<]*<\/DbtrNm>/, '');
      await assert.rejects(() => mq.put('VGATE.TEST.OUT', invalidXml), MqSchemaViolation);

      assert.equal(
        mqCoverage('clearing', dep, records).every((row) => row.stubbed),
        true,
      );
      await mq.close();
    } finally {
      spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });
    }
  });
});
