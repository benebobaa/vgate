/**
 * `record`: captures real sandbox answers as redacted example recordings under
 * `<service>/deps/recordings/<dependency>/<name>.json` (`vgate.recording/1`), so stubs can replay realistic payloads
 * (`stub({ ..., recording: '<name>' })`) while still holding every answer strictly to the vendored contract.
 *
 *   vgate record --env local --service remit --dependency kyc
 *
 * Uses the exact same sandbox definitions and strict contract checks as `vgate drift` (`cli/drift.ts`), with three
 * extra rules:
 * 1. Every request/message (or SFTP sandbox) must carry a unique `name` (`[a-z0-9][a-z0-9-]{0,62}`).
 * 2. Before anything is written: auth/sandbox headers are dropped, ISO 8583 `sensitive` fields are masked, `redact:`
 *    paths/fields are replaced, the redacted answer is re-validated against the contract, and a secret scan refuses
 *    any leaked `${VAR}` value or credential shape (exiting 1 and writing nothing for the dependency).
 * 3. Answers the contract does not document are never saved as recordings; they are written to
 *    `reports/record/<dependency>.md` as a proposed contract change for a human, and the command exits 1.
 *    Unreachable or refused calls save nothing for that request and exit 3.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { loadFormatChecked, validateFile } from '../framework/batch/file.ts';
import {
  RECORDING_NAME,
  RECORDING_SCHEMA,
  recordingHttpHeaders,
  recordingPath,
  redactBatchFile,
  redactIso8583,
  redactJson,
  redactXml,
  scanRecordingObject,
  type HttpRecording,
  type Iso8583Recording,
  type Recording,
  type SftpRecording,
  type SoapRecording,
} from '../framework/deps/recordings.ts';
import { OpenApiContract } from '../framework/http/openapi.ts';
import { answerViolations } from '../framework/iso8583/rules.ts';
import { loadSpec } from '../framework/iso8583/spec-yaml.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { WsdlContract } from '../framework/soap/wsdl.ts';
import { validateXsd } from '../framework/xml/xml.ts';
import { probeSandbox, redact, sandboxesOf, type CapturedExchange, type DriftCheck, type Sandbox } from './drift.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';

export const DEPENDENCY_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export interface RecordOptions {
  service: string;
  env: string;
  dependency: string;
  timeoutMs?: number;
}

export interface RecordSummaryEntry {
  name: string;
  state: 'recorded' | 'undocumented' | 'refused' | 'unreachable' | 'rejected';
  file?: string;
  problems: string[];
}

function toProjectPosix(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

function requireUniqueNames(sandbox: Sandbox): void {
  const at = `${sandbox.service} environments.<env>.dependencies.${sandbox.dependency}.sandbox`;
  const seen = new Set<string>();
  const check = (name: string | undefined, where: string): void => {
    if (name === undefined || !RECORDING_NAME.test(name)) {
      throw new UsageError(
        `${where}: \`vgate record\` requires name: matching ${RECORDING_NAME.source} on every request`,
      );
    }
    if (seen.has(name)) {
      throw new UsageError(`${at}: duplicate recording name "${name}" (names must be unique per dependency)`);
    }
    seen.add(name);
  };

  switch (sandbox.kind) {
    case 'http-stub':
      sandbox.requests.forEach((r, i) => check(r.name, `${at}.requests[${i}] (${r.operation})`));
      break;
    case 'soap-stub':
      sandbox.requests.forEach((r, i) => check(r.name, `${at}.requests[${i}] (${r.operation})`));
      break;
    case 'iso8583-stub':
      sandbox.messages.forEach((m, i) => check(m.name, `${at}.messages[${i}] (${m.mti})`));
      break;
    case 'sftp':
      check(sandbox.name, at);
      break;
  }
}

function stringKeyFields(fields: Record<number, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(fields).sort((a, b) => Number(a) - Number(b))) {
    out[key] = fields[Number(key)];
  }
  return out;
}

async function prepareRecording(
  project: ProjectConfig,
  sandbox: Sandbox,
  exchange: CapturedExchange,
  recordedAt: string,
): Promise<{ ok: true; recording: Recording; serialized: string } | { ok: false; reasons: string[] }> {
  const name = exchange.name!;
  const contractRel = toProjectPosix(project.root, sandbox.contract);
  const hide = (text: string) => redact(text, sandbox.secrets);

  let recording: Recording;
  try {
    switch (sandbox.kind) {
      case 'http-stub': {
        const cap = exchange.http!;
        const [method, template] = cap.request.operation.split(' ') as [string, string];
        const reqBody = cap.request.body !== undefined ? redactJson(cap.request.body, sandbox.redact) : undefined;
        const ansBody = cap.body !== undefined ? redactJson(cap.body, sandbox.redact) : undefined;
        const headers = recordingHttpHeaders(cap.headers, sandbox.headers);

        // Re-validate the redacted answer against the contract.
        const contract = OpenApiContract.load(sandbox.contract, { strictResponseProperties: true });
        const violations = contract.validateResponse(
          method,
          template,
          cap.status,
          ansBody === undefined ? '' : ansBody,
          headers['content-type'],
        );
        if (violations.length > 0) {
          const fields = sandbox.redact.length > 0 ? ` (redact: ${sandbox.redact.join(', ')})` : '';
          return {
            ok: false,
            reasons: [
              `redacted recording "${name}" broke the OpenAPI contract${fields}: ${violations.map(hide).join('; ')}`,
            ],
          };
        }

        const query = cap.request.query && Object.keys(cap.request.query).length > 0 ? cap.request.query : undefined;
        const rec: HttpRecording = {
          schema: RECORDING_SCHEMA,
          dependency: sandbox.dependency,
          kind: 'http-stub',
          name,
          recordedAt,
          contract: contractRel,
          request: {
            operation: cap.request.operation,
            path: cap.request.path,
            ...(query ? { query } : {}),
            ...(reqBody !== undefined ? { body: reqBody } : {}),
          },
          answer: {
            status: cap.status,
            headers,
            ...(ansBody !== undefined ? { body: ansBody } : {}),
          },
        };
        recording = rec;
        break;
      }

      case 'soap-stub': {
        const cap = exchange.soap!;
        const wsdl = WsdlContract.load(sandbox.contract, sandbox.serviceName, sandbox.portName);
        const reqBody = redactXml(cap.request.body, sandbox.redact);
        const ansBody = redactXml(cap.body, sandbox.redact);
        const ansHeaders = cap.headers?.map((h) => redactXml(h, sandbox.redact));

        const xsdErrors = await validateXsd(ansBody, wsdl.schemas);
        if (ansHeaders) {
          for (const h of ansHeaders) xsdErrors.push(...(await validateXsd(h, wsdl.schemas)));
        }
        if (xsdErrors.length > 0) {
          const fields = sandbox.redact.length > 0 ? ` (redact: ${sandbox.redact.join(', ')})` : '';
          return {
            ok: false,
            reasons: [`redacted recording "${name}" broke the WSDL XSD${fields}: ${xsdErrors.map(hide).join('; ')}`],
          };
        }

        const rec: SoapRecording = {
          schema: RECORDING_SCHEMA,
          dependency: sandbox.dependency,
          kind: 'soap-stub',
          name,
          recordedAt,
          contract: contractRel,
          request: {
            operation: cap.request.operation,
            body: reqBody,
            ...(cap.request.soapHeaders && cap.request.soapHeaders.length > 0
              ? { headers: cap.request.soapHeaders.map((h) => redactXml(h, sandbox.redact)) }
              : {}),
          },
          answer: {
            kind: cap.answerKind,
            ...(cap.faultName !== undefined ? { name: cap.faultName } : {}),
            ...(cap.faultCode !== undefined ? { code: cap.faultCode } : {}),
            ...(cap.faultReason !== undefined ? { reason: cap.faultReason } : {}),
            ...(ansHeaders && ansHeaders.length > 0 ? { headers: ansHeaders } : {}),
            body: ansBody,
          },
        };
        recording = rec;
        break;
      }

      case 'iso8583-stub': {
        const cap = exchange.iso8583!;
        const spec = loadSpec(sandbox.contract);
        const redReq = redactIso8583(spec, cap.request, sandbox.redact);
        const redAns = redactIso8583(spec, cap.answer, sandbox.redact);

        const violations = answerViolations(spec, redReq, redAns);
        if (violations.length > 0) {
          const fields = sandbox.redact.length > 0 ? ` (redact: ${sandbox.redact.join(', ')})` : '';
          return {
            ok: false,
            reasons: [
              `redacted recording "${name}" broke the ISO 8583 specification${fields}: ${violations.map(hide).join('; ')}`,
            ],
          };
        }

        const rec: Iso8583Recording = {
          schema: RECORDING_SCHEMA,
          dependency: sandbox.dependency,
          kind: 'iso8583-stub',
          name,
          recordedAt,
          contract: contractRel,
          request: { mti: redReq.mti, fields: stringKeyFields(redReq.fields) },
          answer: { mti: redAns.mti, fields: stringKeyFields(redAns.fields) },
        };
        recording = rec;
        break;
      }

      case 'sftp': {
        const cap = exchange.sftp!;
        const format = await loadFormatChecked(sandbox.contract);
        const redacted = await redactBatchFile(format, cap.bytes, sandbox.redact);

        const errors = await validateFile(format, redacted.bytes);
        if (errors.length > 0) {
          const fields = sandbox.redact.length > 0 ? ` (redact: ${sandbox.redact.join(', ')})` : '';
          const summary = errors.map((e) => hide(e.line > 0 ? `line ${e.line}: ${e.reason}` : e.reason)).join('; ');
          return {
            ok: false,
            reasons: [`redacted recording "${name}" broke the file format${fields}: ${summary}`],
          };
        }

        const rec: SftpRecording = {
          schema: RECORDING_SCHEMA,
          dependency: sandbox.dependency,
          kind: 'sftp',
          name,
          recordedAt,
          contract: contractRel,
          request: { folder: cap.folder, file: cap.file },
          answer: { encoding: format.encoding, content: redacted.content },
        };
        recording = rec;
        break;
      }
    }
  } catch (error) {
    return { ok: false, reasons: [hide((error as Error).message)] };
  }

  const serialized = `${JSON.stringify(recording, null, 2)}\n`;
  const leaks = scanRecordingObject(recording, serialized, sandbox.secrets);
  if (leaks.length > 0) {
    return {
      ok: false,
      reasons: [`recording "${name}" refused by secret scan: ${leaks.join('; ')}`],
    };
  }
  return { ok: true, recording, serialized };
}

function renderProposalMarkdown(
  sandbox: Sandbox,
  contractRel: string,
  undocumented: Array<{ name: string; check: DriftCheck }>,
  recordedAt: string,
): string {
  const hide = (text: string) => redact(text, sandbox.secrets);
  const lines = [
    `# Proposed contract change: ${sandbox.service}/${sandbox.dependency}`,
    '',
    `- **Kind:** \`${sandbox.kind}\``,
    `- **Contract:** \`${contractRel}\``,
    `- **Checked at:** ${recordedAt}`,
    '',
    'The sandbox returned answers that the vendored contract does not document. No recording was saved for these requests.',
    'Review each difference with a human before updating the vendored contract (guarded by `provider-contract-changed`).',
    '',
  ];
  for (const { name, check } of undocumented) {
    lines.push(
      `## \`${name}\` — ${hide(check.operation)}${check.status === null ? '' : ` (${hide(String(check.status))})`}`,
    );
    lines.push('');
    lines.push(`- **Target:** \`${hide(check.path)}\``);
    for (const problem of check.problems) {
      lines.push(`- ${hide(problem)}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}`;
}

export async function record(project: ProjectConfig, options: RecordOptions): Promise<Result> {
  if (!DEPENDENCY_LABEL.test(options.dependency) || options.dependency.includes('..')) {
    throw new UsageError(
      `Invalid dependency name ${JSON.stringify(options.dependency)}: must be a plain label (${DEPENDENCY_LABEL.source}, no "..")`,
    );
  }
  const dir = join(project.servicesDir, options.service);
  const serviceFile = join(dir, 'service.yaml');
  if (!existsSync(serviceFile)) throw new UsageError(`Unknown service "${options.service}": no ${serviceFile}`);
  const serviceYaml: unknown = parse(readFileSync(serviceFile, 'utf8'));

  let sandboxes: Sandbox[];
  try {
    sandboxes = sandboxesOf(serviceYaml, options.service, options.env, dir, options.dependency);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return {
      command: 'record',
      ok: false,
      exitCode: EXIT.notReady,
      summary: redact((error as Error).message, []),
      next: [],
    };
  }
  if (sandboxes.length === 0) {
    throw new UsageError(
      `${options.service} environments.${options.env}.dependencies.${options.dependency} declares no sandbox`,
    );
  }
  const [sandbox] = sandboxes;
  const hide = (text: string) => redact(text, sandbox.secrets);
  requireUniqueNames(sandbox);

  const exchanges = await probeSandbox(sandbox, options.timeoutMs);
  const recordedAt = new Date().toISOString();
  const recordingsDir = join(dir, 'deps/recordings', sandbox.dependency);
  const proposalPath = join(project.reportsDir, 'record', `${sandbox.dependency}.md`);
  const contractRel = toProjectPosix(project.root, sandbox.contract);

  const pendingWrites: Array<{ name: string; file: string; serialized: string }> = [];
  const undocumented: Array<{ name: string; check: DriftCheck }> = [];
  const entries: RecordSummaryEntry[] = [];
  let rejectedCount = 0;

  for (const exchange of exchanges) {
    const name = exchange.name!;
    if (exchange.check.state === 'ok') {
      const prepared = await prepareRecording(project, sandbox, exchange, recordedAt);
      if (!prepared.ok) {
        rejectedCount++;
        entries.push({ name, state: 'rejected', problems: prepared.reasons.map(hide) });
        continue;
      }
      const file = recordingPath(recordingsDir, name);
      pendingWrites.push({ name, file, serialized: prepared.serialized });
      entries.push({ name, state: 'recorded', file: toProjectPosix(project.root, file), problems: [] });
    } else if (exchange.check.state === 'drift') {
      undocumented.push({ name, check: exchange.check });
      entries.push({ name, state: 'undocumented', problems: exchange.check.problems.map(hide) });
    } else {
      entries.push({ name, state: exchange.check.state, problems: exchange.check.problems.map(hide) });
    }
  }

  // Atomic per dependency: if ANY recording fails redaction re-validation or secret scan, write NOTHING for this dependency.
  let written: string[] = [];
  if (rejectedCount === 0 && pendingWrites.length > 0) {
    mkdirSync(recordingsDir, { recursive: true });
    for (const item of pendingWrites) {
      writeFileSync(item.file, item.serialized);
      written.push(toProjectPosix(project.root, item.file));
    }
  } else if (rejectedCount > 0) {
    // Mark pending ok entries as not written since the dependency write was aborted.
    for (const entry of entries) {
      if (entry.state === 'recorded') {
        entry.state = 'rejected';
        entry.file = undefined;
        entry.problems.push('not written: another recording for this dependency failed redaction or secret scan');
      }
    }
    written = [];
  }

  let proposalFile: string | null = null;
  if (undocumented.length > 0) {
    mkdirSync(join(project.reportsDir, 'record'), { recursive: true });
    writeFileSync(proposalPath, renderProposalMarkdown(sandbox, contractRel, undocumented, recordedAt));
    proposalFile = toProjectPosix(project.root, proposalPath);
  } else {
    rmSync(proposalPath, { force: true });
  }

  const notReady = entries.filter((e) => e.state === 'unreachable' || e.state === 'refused');
  const exitCode =
    rejectedCount > 0 || undocumented.length > 0 ? EXIT.failed : notReady.length > 0 ? EXIT.notReady : EXIT.ok;

  const summary =
    rejectedCount > 0
      ? `REFUSED: ${rejectedCount} recording${rejectedCount === 1 ? '' : 's'} for ${options.service}/${sandbox.dependency} failed redaction or secret scan; nothing written`
      : undocumented.length > 0
        ? `UNDOCUMENTED: ${undocumented.length} of ${entries.length} sandbox answers for ${options.service}/${sandbox.dependency} broke the contract (proposal written to ${proposalFile}); ${written.length} recorded`
        : notReady.length > 0
          ? `NOT RECORDED: ${notReady.length} of ${entries.length} sandbox calls for ${options.service}/${sandbox.dependency} got no usable answer; ${written.length} recorded`
          : `Recorded ${written.length} sandbox answer${written.length === 1 ? '' : 's'} for ${options.service}/${sandbox.dependency}`;

  const next: string[] = [];
  if (rejectedCount > 0) {
    next.push(
      'add or adjust sandbox.redact entries so no secret leaks and every redacted value still satisfies the contract',
    );
  }
  if (proposalFile) {
    next.push(`review ${proposalFile} with a human before updating ${contractRel}`);
  }
  if (notReady.length > 0) {
    next.push(
      'check the sandbox endpoint, credentials and test data, then re-run ' +
        `${CLI} record --env ${options.env} --service ${options.service} --dependency ${sandbox.dependency}`,
    );
  }

  return {
    command: 'record',
    ok: exitCode === EXIT.ok,
    exitCode,
    summary: hide(summary),
    data: {
      service: options.service,
      environment: options.env,
      dependency: sandbox.dependency,
      kind: sandbox.kind,
      contract: contractRel,
      recorded: written,
      proposal: proposalFile,
      entries,
    },
    next,
    text: [
      ...entries.flatMap((e) => [
        hide(
          `${e.state.padEnd(13)} ${options.service}/${sandbox.dependency}/${e.name}${e.file ? ` -> ${e.file}` : ''}`,
        ),
        ...e.problems.map((p) => `              ${hide(p)}`),
      ]),
      ...(proposalFile ? [`Proposal: ${proposalFile}`] : []),
    ],
  };
}
