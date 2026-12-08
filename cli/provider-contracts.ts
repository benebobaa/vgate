/**
 * Guard rule `provider-contract-changed` (docs/legacy.md): every vendored provider contract a service's dependencies
 * rely on — OpenAPI specs of `http-stub`, Kafka topic schemas, WSDLs and their imported WSDLs/XSDs for `soap-stub`,
 * ISO 8583 specifications for `iso8583-stub`, IBM MQ queue schemas (+ XSD imports), and SFTP folder formats (+ XML
 * schema & XSD imports) — requires human approval on any addition, removal, content edit, path repoint, or parse/read
 * failure. Recordings under `<service>/deps/recordings/**` are example data and are listed as info, never findings.
 *
 * Pure over base/head text and file readers, matching the other rules in `cli/guard.ts`.
 */
import { posix } from 'node:path';
import { parse } from 'yaml';
import { isWellKnownProto, parseProtoSource } from '../framework/grpc/proto.ts';
import { WSDL_NS } from '../framework/soap/wsdl.ts';
import { parseXml } from '../framework/xml/xml.ts';
import type { RuleOutcome } from './guard.ts';

const RULE = 'provider-contract-changed' as const;
const XSD_NS = 'http://www.w3.org/2001/XMLSchema';
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

export type ContractDependencyKind =
  | 'http-stub'
  | 'grpc-stub'
  | 'grpc-sim'
  | 'kafka'
  | 'soap-stub'
  | 'iso8583-stub'
  | 'iso8583-sim'
  | 'ibmmq'
  | 'sftp'
  | 'ftp';

/** Container-side catalog kinds that stand in for a provider -> their contract path option names. */
export const CONTAINER_CONTRACT_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  'iso8583-sim': ['spec'],
  'grpc-sim': ['contract'],
};

/** Container-side catalog path options that are explicitly not provider contracts. */
export const NON_CONTRACT_PATH_OPTIONS: ReadonlySet<string> = new Set(['seed', 'init', 'realmFile', 'ldif']);

export interface Iso8583StubSpecRef {
  env: string;
  dependency: string;
  adminUrl: string;
  specPath: string;
  /** `grpc-stub` declarations share this list: their contract is checked against the `grpc-sim`'s the same way. */
  kind?: 'iso8583-stub' | 'grpc-stub';
}

export interface ProviderContractRef {
  env: string;
  dependency: string;
  kind: ContractDependencyKind;
  slot: string;
}

export interface ProviderContractBinding extends ProviderContractRef {
  /** Project-relative path of the file referenced by this slot. */
  path: string;
  /** Project-relative file declaring the binding (service.yaml or an sftp format file). */
  declaredIn: string;
}

export interface ProviderContractError {
  file: string;
  dependency?: string;
  kind?: ContractDependencyKind;
  detail: string;
}

export interface CollectedProviderContracts {
  /** Project-relative file path -> references naming it. */
  files: Map<string, ProviderContractRef[]>;
  /** `${env}|${dependency}|${slot}` -> binding, to detect path repoints even when file contents are identical. */
  bindings: Map<string, ProviderContractBinding>;
  /** Container-side `iso8583-sim` dependency name -> resolved project-relative spec path. */
  simSpecs: Map<string, string>;
  /** Test-side `iso8583-stub` declarations, to verify they share the simulator's spec. */
  isoStubSpecs: Iso8583StubSpecRef[];
  errors: ProviderContractError[];
  serviceYamlParseError?: string;
}

export type FileReader = (projectRelativePath: string) => string | undefined;

function normalizeDir(dir: string): string {
  const cleaned = posix.normalize(dir.replace(/\\/g, '/')).replace(/\/+$/, '');
  return cleaned === '.' ? '' : cleaned;
}

function resolveRelativePath(baseDir: string, rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed.startsWith('/') || URL_SCHEME.test(trimmed)) return undefined;
  const joined = baseDir === '' ? trimmed : `${baseDir}/${trimmed}`;
  const normalized = posix.normalize(joined.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) return undefined;
  return normalized;
}

function isInsideDir(rootDir: string, filePath: string): boolean {
  const rel = posix.relative(rootDir, filePath);
  return rel !== '' && !rel.startsWith('..') && !posix.isAbsolute(rel);
}

function addFileRef(files: Map<string, ProviderContractRef[]>, filePath: string, ref: ProviderContractRef): void {
  const existing = files.get(filePath);
  if (existing) existing.push(ref);
  else files.set(filePath, [ref]);
}

function walkProto(
  filePath: string,
  rootDir: string,
  ref: ProviderContractRef,
  readFile: FileReader,
  visited: Set<string>,
  files: Map<string, ProviderContractRef[]>,
  errors: ProviderContractError[],
): void {
  addFileRef(files, filePath, ref);
  if (visited.has(filePath)) return;
  visited.add(filePath);

  const contents = readFile(filePath);
  if (contents === undefined) {
    errors.push({ file: filePath, dependency: ref.dependency, kind: ref.kind, detail: 'cannot be read' });
    return;
  }

  let parsed: { imports: string[]; weakImports: string[] };
  try {
    parsed = parseProtoSource(contents);
  } catch (error) {
    errors.push({
      file: filePath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `failed to parse proto: ${(error as Error).message}`,
    });
    return;
  }

  const currentDir = posix.dirname(filePath);
  const allImports = [...parsed.imports, ...parsed.weakImports];
  for (const rawImport of allImports) {
    const target = rawImport.trim();
    if (target === '') {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: 'proto import path is empty',
      });
      continue;
    }
    if (URL_SCHEME.test(target)) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `proto import "${target}" is a URL; vendor the .proto locally`,
      });
      continue;
    }
    if (target.startsWith('/') || target.startsWith('\\')) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `proto import "${target}" is an absolute path; vendor it inside ${rootDir}`,
      });
      continue;
    }

    const clean = target.replace(/\\/g, '/');
    const relCurrent = posix.normalize(posix.join(currentDir, clean));
    const relRoot = posix.normalize(posix.join(rootDir, clean));
    const currentInBounds = isInsideDir(rootDir, relCurrent);
    const rootInBounds = isInsideDir(rootDir, relRoot);

    if (isWellKnownProto(clean)) {
      const localCopy =
        currentInBounds && readFile(relCurrent) !== undefined
          ? relCurrent
          : rootInBounds && readFile(relRoot) !== undefined
            ? relRoot
            : undefined;
      if (localCopy) {
        walkProto(localCopy, rootDir, ref, readFile, visited, files, errors);
      }
      continue;
    }

    if (!currentInBounds && !rootInBounds) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `proto import "${target}" escapes deps directory ${rootDir}`,
      });
      continue;
    }

    const chosen =
      currentInBounds && readFile(relCurrent) !== undefined
        ? relCurrent
        : rootInBounds && readFile(relRoot) !== undefined
          ? relRoot
          : undefined;

    if (!chosen) {
      if (!currentInBounds) {
        errors.push({
          file: filePath,
          dependency: ref.dependency,
          kind: ref.kind,
          detail: `proto import "${target}" escapes deps directory ${rootDir}`,
        });
        continue;
      }
      walkProto(relCurrent, rootDir, ref, readFile, visited, files, errors);
      continue;
    }

    walkProto(chosen, rootDir, ref, readFile, visited, files, errors);
  }
}

function walkXsd(
  filePath: string,
  rootDir: string,
  ref: ProviderContractRef,
  readFile: FileReader,
  visited: Set<string>,
  files: Map<string, ProviderContractRef[]>,
  errors: ProviderContractError[],
): void {
  addFileRef(files, filePath, ref);
  if (visited.has(filePath)) return;
  visited.add(filePath);

  const contents = readFile(filePath);
  if (contents === undefined) {
    errors.push({ file: filePath, dependency: ref.dependency, kind: ref.kind, detail: 'cannot be read' });
    return;
  }

  let doc;
  try {
    doc = parseXml(contents, filePath);
  } catch (error) {
    errors.push({
      file: filePath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `failed to parse XML: ${(error as Error).message}`,
    });
    return;
  }

  const currentDir = posix.dirname(filePath);
  for (const tag of ['import', 'include', 'redefine'] as const) {
    for (const el of Array.from(doc.getElementsByTagNameNS(XSD_NS, tag))) {
      const location = el.getAttribute('schemaLocation')?.trim();
      if (!location) continue;
      if (URL_SCHEME.test(location)) {
        errors.push({
          file: filePath,
          dependency: ref.dependency,
          kind: ref.kind,
          detail: `schemaLocation "${location}" is a URL; vendor the schema locally`,
        });
        continue;
      }
      const next = posix.normalize(posix.join(currentDir, location));
      if (!isInsideDir(rootDir, next)) {
        errors.push({
          file: filePath,
          dependency: ref.dependency,
          kind: ref.kind,
          detail: `schemaLocation "${location}" escapes schema directory ${rootDir}`,
        });
        continue;
      }
      walkXsd(next, rootDir, ref, readFile, visited, files, errors);
    }
  }
}

function walkWsdl(
  filePath: string,
  rootDir: string,
  ref: ProviderContractRef,
  readFile: FileReader,
  visitedWsdl: Set<string>,
  visitedXsd: Set<string>,
  files: Map<string, ProviderContractRef[]>,
  errors: ProviderContractError[],
): void {
  addFileRef(files, filePath, ref);
  if (visitedWsdl.has(filePath)) return;
  visitedWsdl.add(filePath);

  const contents = readFile(filePath);
  if (contents === undefined) {
    errors.push({ file: filePath, dependency: ref.dependency, kind: ref.kind, detail: 'cannot be read' });
    return;
  }

  let doc;
  try {
    doc = parseXml(contents, filePath);
  } catch (error) {
    errors.push({
      file: filePath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `failed to parse XML: ${(error as Error).message}`,
    });
    return;
  }

  const root = doc.documentElement!;
  if (root.namespaceURI === XSD_NS && root.localName === 'schema') {
    walkXsd(filePath, rootDir, ref, readFile, visitedXsd, files, errors);
    return;
  }
  if (root.namespaceURI !== WSDL_NS || root.localName !== 'definitions') {
    errors.push({
      file: filePath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `expected <wsdl:definitions> root element, got <${root.tagName}>`,
    });
    return;
  }

  const currentDir = posix.dirname(filePath);
  for (const imp of Array.from(doc.getElementsByTagNameNS(WSDL_NS, 'import'))) {
    const location = imp.getAttribute('location')?.trim();
    if (!location) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: 'wsdl:import is missing location attribute',
      });
      continue;
    }
    if (URL_SCHEME.test(location)) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `wsdl:import location "${location}" is a URL; vendor the file locally`,
      });
      continue;
    }
    const next = posix.normalize(posix.join(currentDir, location));
    if (!isInsideDir(rootDir, next)) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `wsdl:import location "${location}" escapes WSDL directory ${rootDir}`,
      });
      continue;
    }
    walkWsdl(next, rootDir, ref, readFile, visitedWsdl, visitedXsd, files, errors);
  }

  for (const tag of ['import', 'include', 'redefine'] as const) {
    for (const el of Array.from(doc.getElementsByTagNameNS(XSD_NS, tag))) {
      const location = el.getAttribute('schemaLocation')?.trim();
      if (!location) continue;
      if (URL_SCHEME.test(location)) {
        errors.push({
          file: filePath,
          dependency: ref.dependency,
          kind: ref.kind,
          detail: `schemaLocation "${location}" is a URL; vendor the schema locally`,
        });
        continue;
      }
      const next = posix.normalize(posix.join(currentDir, location));
      if (!isInsideDir(rootDir, next)) {
        errors.push({
          file: filePath,
          dependency: ref.dependency,
          kind: ref.kind,
          detail: `schemaLocation "${location}" escapes WSDL directory ${rootDir}`,
        });
        continue;
      }
      walkXsd(next, rootDir, ref, readFile, visitedXsd, files, errors);
    }
  }
}

function checkYamlOrJsonContract(
  filePath: string,
  ref: ProviderContractRef,
  readFile: FileReader,
  files: Map<string, ProviderContractRef[]>,
  errors: ProviderContractError[],
): void {
  addFileRef(files, filePath, ref);
  const contents = readFile(filePath);
  if (contents === undefined) {
    errors.push({ file: filePath, dependency: ref.dependency, kind: ref.kind, detail: 'cannot be read' });
    return;
  }
  try {
    const parsed: unknown = /\.json$/i.test(filePath) ? JSON.parse(contents) : parse(contents);
    if (!isObject(parsed)) {
      errors.push({
        file: filePath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: 'failed to parse as an object',
      });
    }
  } catch (error) {
    errors.push({
      file: filePath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `failed to parse: ${(error as Error).message}`,
    });
  }
}

function walkSftpFormat(
  formatPath: string,
  ref: ProviderContractRef,
  readFile: FileReader,
  files: Map<string, ProviderContractRef[]>,
  bindings: Map<string, ProviderContractBinding>,
  errors: ProviderContractError[],
): void {
  addFileRef(files, formatPath, ref);
  const contents = readFile(formatPath);
  if (contents === undefined) {
    errors.push({ file: formatPath, dependency: ref.dependency, kind: ref.kind, detail: 'cannot be read' });
    return;
  }
  let parsed: unknown;
  try {
    parsed = parse(contents, { uniqueKeys: true }) as unknown;
  } catch (error) {
    errors.push({
      file: formatPath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: `failed to parse YAML: ${(error as Error).message}`,
    });
    return;
  }
  if (!isObject(parsed)) {
    errors.push({
      file: formatPath,
      dependency: ref.dependency,
      kind: ref.kind,
      detail: 'file format must be a YAML mapping',
    });
    return;
  }
  if (parsed.format === 'xml') {
    if (typeof parsed.schema !== 'string' || parsed.schema.trim() === '') {
      errors.push({
        file: formatPath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: 'xml file format is missing schema path',
      });
      return;
    }
    const schemaPath = resolveRelativePath(posix.dirname(formatPath), parsed.schema);
    if (!schemaPath) {
      errors.push({
        file: formatPath,
        dependency: ref.dependency,
        kind: ref.kind,
        detail: `xml format schema path "${parsed.schema}" is invalid`,
      });
      return;
    }
    const schemaSlot = `${ref.slot}.schema`;
    const schemaRef: ProviderContractRef = { ...ref, slot: schemaSlot };
    bindings.set(`${ref.env}|${ref.dependency}|${schemaSlot}`, {
      ...schemaRef,
      path: schemaPath,
      declaredIn: formatPath,
    });
    walkXsd(schemaPath, posix.dirname(schemaPath), schemaRef, readFile, new Set(), files, errors);
  }
}

/**
 * Collects every provider contract file, dependency binding, and read/parse error from all environments of a
 * service.yaml. Pure over text and `readFile`.
 */
export function collectProviderContracts(
  serviceYamlText: string | undefined,
  serviceDir: string,
  readFile: FileReader,
): CollectedProviderContracts {
  const files = new Map<string, ProviderContractRef[]>();
  const bindings = new Map<string, ProviderContractBinding>();
  const simSpecs = new Map<string, string>();
  const isoStubSpecs: Iso8583StubSpecRef[] = [];
  const errors: ProviderContractError[] = [];
  if (serviceYamlText === undefined) return { files, bindings, simSpecs, isoStubSpecs, errors };

  const dir = normalizeDir(serviceDir);
  const serviceYamlFile = dir === '' ? 'service.yaml' : `${dir}/service.yaml`;

  let parsed: unknown;
  try {
    parsed = parse(serviceYamlText) as unknown;
  } catch (error) {
    return {
      files,
      bindings,
      simSpecs,
      isoStubSpecs,
      errors,
      serviceYamlParseError: `service.yaml failed to parse: ${(error as Error).message}`,
    };
  }
  if (!isObject(parsed)) {
    return {
      files,
      bindings,
      simSpecs,
      isoStubSpecs,
      errors,
      serviceYamlParseError: 'service.yaml must parse as a YAML mapping',
    };
  }

  // Walk top-level container-side `environment.dependencies` for provider stand-ins (e.g. iso8583-sim).
  const topEnv = isObject(parsed.environment) ? parsed.environment : undefined;
  const topDeps = topEnv && isObject(topEnv.dependencies) ? topEnv.dependencies : {};
  for (const [depName, depRaw] of Object.entries(topDeps)) {
    if (!isObject(depRaw) || typeof depRaw.kind !== 'string') continue;
    const contractOpts = CONTAINER_CONTRACT_OPTIONS[depRaw.kind];
    if (!contractOpts) continue;
    const depKind = depRaw.kind as ContractDependencyKind;
    // Match framework/env/declare.ts: options can live under `options:` or directly on the dependency map.
    const opts: Raw = isObject(depRaw.options) ? { ...depRaw.options } : {};
    for (const [k, v] of Object.entries(depRaw)) {
      if (!['kind', 'image', 'options', 'faults'].includes(k)) opts[k] = v;
    }
    for (const optionName of contractOpts) {
      const rawPath = opts[optionName];
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        errors.push({
          file: serviceYamlFile,
          dependency: depName,
          kind: depKind,
          detail: `environment.dependencies.${depName}.${optionName} is missing or not a path`,
        });
        continue;
      }
      const resolved = resolveRelativePath(dir, rawPath);
      if (!resolved) {
        errors.push({
          file: serviceYamlFile,
          dependency: depName,
          kind: depKind,
          detail: `environment.dependencies.${depName}.${optionName} path "${rawPath}" is invalid`,
        });
        continue;
      }
      const ref: ProviderContractRef = { env: 'environment', dependency: depName, kind: depKind, slot: optionName };
      bindings.set(`environment|${depName}|${optionName}`, { ...ref, path: resolved, declaredIn: serviceYamlFile });
      if (
        (depKind === 'iso8583-sim' && optionName === 'spec') ||
        (depKind === 'grpc-sim' && optionName === 'contract')
      ) {
        simSpecs.set(depName, resolved);
      }
      if (depKind === 'grpc-sim') {
        const depsRoot = dir === '' ? 'deps' : `${dir}/deps`;
        // The same sandbox as the simulator's files() and the test side: <service>/deps, never a nested deps/.
        if (!isInsideDir(depsRoot, resolved)) {
          errors.push({
            file: serviceYamlFile,
            dependency: depName,
            kind: depKind,
            detail: `environment.dependencies.${depName}.${optionName} "${rawPath}" must be a .proto file inside ${depsRoot}/`,
          });
        }
        walkProto(resolved, depsRoot, ref, readFile, new Set(), files, errors);
      } else {
        checkYamlOrJsonContract(resolved, ref, readFile, files, errors);
      }
    }
  }

  const environments = isObject(parsed.environments) ? parsed.environments : {};
  for (const [envName, envValue] of Object.entries(environments)) {
    if (!isObject(envValue) || !isObject(envValue.dependencies)) continue;
    for (const [depName, depRaw] of Object.entries(envValue.dependencies)) {
      if (!isObject(depRaw)) continue;
      const kind = depRaw.kind;
      const recordBinding = (
        depKind: ContractDependencyKind,
        slot: string,
        rawPath: unknown,
      ): { path: string; ref: ProviderContractRef } | undefined => {
        if (typeof rawPath !== 'string' || rawPath.trim() === '') {
          errors.push({
            file: serviceYamlFile,
            dependency: depName,
            kind: depKind,
            detail: `environments.${envName}.dependencies.${depName}.${slot} is missing or not a path`,
          });
          return undefined;
        }
        const resolved = resolveRelativePath(dir, rawPath);
        if (!resolved) {
          errors.push({
            file: serviceYamlFile,
            dependency: depName,
            kind: depKind,
            detail: `environments.${envName}.dependencies.${depName}.${slot} path "${rawPath}" is invalid`,
          });
          return undefined;
        }
        const ref: ProviderContractRef = { env: envName, dependency: depName, kind: depKind, slot };
        bindings.set(`${envName}|${depName}|${slot}`, { ...ref, path: resolved, declaredIn: serviceYamlFile });
        return { path: resolved, ref };
      };

      switch (kind) {
        case 'http-stub': {
          const hit = recordBinding('http-stub', 'contract', depRaw.contract);
          if (hit) checkYamlOrJsonContract(hit.path, hit.ref, readFile, files, errors);
          break;
        }
        case 'grpc-stub': {
          const hit = recordBinding('grpc-stub', 'contract', depRaw.contract);
          if (hit) {
            const depsRoot = dir === '' ? 'deps' : `${dir}/deps`;
            if (!isInsideDir(depsRoot, hit.path)) {
              errors.push({
                file: serviceYamlFile,
                dependency: depName,
                kind: 'grpc-stub',
                detail: `environments.${envName}.dependencies.${depName}.contract "${String(depRaw.contract)}" must be a .proto file inside ${depsRoot}/`,
              });
            }
            walkProto(hit.path, depsRoot, hit.ref, readFile, new Set(), files, errors);
            if (typeof depRaw.adminUrl === 'string') {
              isoStubSpecs.push({
                env: envName,
                dependency: depName,
                adminUrl: depRaw.adminUrl,
                specPath: hit.path,
                kind: 'grpc-stub',
              });
            }
          }
          break;
        }
        case 'kafka': {
          if (!isObject(depRaw.topics)) {
            errors.push({
              file: serviceYamlFile,
              dependency: depName,
              kind: 'kafka',
              detail: `environments.${envName}.dependencies.${depName}.topics is missing`,
            });
            break;
          }
          for (const [topic, spec] of Object.entries(depRaw.topics)) {
            const rawSchema = isObject(spec) ? spec.schema : undefined;
            const hit = recordBinding('kafka', `topics.${topic}.schema`, rawSchema);
            if (hit) checkYamlOrJsonContract(hit.path, hit.ref, readFile, files, errors);
          }
          break;
        }
        case 'soap-stub': {
          const hit = recordBinding('soap-stub', 'contract', depRaw.contract);
          if (hit) {
            walkWsdl(hit.path, posix.dirname(hit.path), hit.ref, readFile, new Set(), new Set(), files, errors);
          }
          break;
        }
        case 'iso8583-stub': {
          const hit = recordBinding('iso8583-stub', 'spec', depRaw.spec);
          if (hit) {
            checkYamlOrJsonContract(hit.path, hit.ref, readFile, files, errors);
            if (typeof depRaw.adminUrl === 'string') {
              isoStubSpecs.push({
                env: envName,
                dependency: depName,
                adminUrl: depRaw.adminUrl,
                specPath: hit.path,
              });
            }
          }
          break;
        }
        case 'ibmmq': {
          if (!isObject(depRaw.queues)) {
            errors.push({
              file: serviceYamlFile,
              dependency: depName,
              kind: 'ibmmq',
              detail: `environments.${envName}.dependencies.${depName}.queues is missing`,
            });
            break;
          }
          for (const [queue, spec] of Object.entries(depRaw.queues)) {
            const rawSchema = isObject(spec) ? spec.schema : undefined;
            const hit = recordBinding('ibmmq', `queues.${queue}.schema`, rawSchema);
            if (!hit) continue;
            if (/\.xsd$/i.test(hit.path)) {
              walkXsd(hit.path, posix.dirname(hit.path), hit.ref, readFile, new Set(), files, errors);
            } else {
              checkYamlOrJsonContract(hit.path, hit.ref, readFile, files, errors);
            }
          }
          break;
        }
        case 'sftp':
        case 'ftp': {
          // The same file formats whichever way the files travel (an ftp dependency's folders are held to them too).
          if (!isObject(depRaw.folders)) {
            errors.push({
              file: serviceYamlFile,
              dependency: depName,
              kind,
              detail: `environments.${envName}.dependencies.${depName}.folders is missing`,
            });
            break;
          }
          for (const [folder, spec] of Object.entries(depRaw.folders)) {
            const rawFormat = isObject(spec) ? spec.format : undefined;
            const hit = recordBinding(kind, `folders.${folder}.format`, rawFormat);
            if (hit) walkSftpFormat(hit.path, hit.ref, readFile, files, bindings, errors);
          }
          break;
        }
      }
    }
  }

  return { files, bindings, simSpecs, isoStubSpecs, errors };
}

/**
 * The set of project-relative files that are provider contracts of a service, across EVERY environment's
 * dependencies (http-stub, kafka, soap-stub + transitive WSDL/XSD imports, iso8583-stub, ibmmq + XSD imports,
 * sftp formats + xml format schemas + XSD imports).
 */
export function providerContractFiles(
  serviceYamlText: string | undefined,
  serviceDir: string,
  readFile: FileReader,
): Set<string> {
  return new Set(collectProviderContracts(serviceYamlText, serviceDir, readFile).files.keys());
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function toLines(normalized: string): string[] {
  if (normalized === '') return [];
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n');
}

/** Added and removed line counts between two EOL-normalized strings. */
function diffLineCounts(beforeNorm: string, afterNorm: string): { added: number; removed: number } {
  const a = toLines(beforeNorm);
  const b = toLines(afterNorm);
  // Exact LCS when small enough; multiset fallback for very large schemas.
  if (a.length * b.length <= 2_000_000) {
    const prev = new Int32Array(b.length + 1);
    const curr = new Int32Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        if (a[i - 1] === b[j - 1]) curr[j] = prev[j - 1] + 1;
        else curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
      prev.set(curr);
      curr.fill(0);
    }
    const lcs = prev[b.length];
    return { added: b.length - lcs, removed: a.length - lcs };
  }
  const counts = new Map<string, number>();
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of b) {
    const n = counts.get(line) ?? 0;
    if (n > 0) {
      common++;
      counts.set(line, n - 1);
    }
  }
  return { added: b.length - common, removed: a.length - common };
}

function describeRefs(refs: readonly ProviderContractRef[]): string {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const ref of refs) {
    const label = `${ref.dependency} (${ref.kind})`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.sort().join(', ');
}

export interface ProviderContractsRuleInput {
  serviceDir: string;
  baseServiceYaml: string | undefined;
  headServiceYaml: string | undefined;
  readBase: FileReader;
  readHead: FileReader;
  baseRecordings?: ReadonlyMap<string, string>;
  headRecordings?: ReadonlyMap<string, string>;
}

/**
 * Guard rule `provider-contract-changed`: compares provider contracts of a service between base and head.
 * Any added, removed, modified, repointed, unreadable or unparseable provider contract file needs a human.
 * Recordings under `<service>/deps/recordings/**` are always listed as info, never findings.
 */
export function providerContractsRule(input: ProviderContractsRuleInput): RuleOutcome {
  const result: RuleOutcome = { findings: [], info: [] };
  const find = (file: string, detail: string) => result.findings.push({ rule: RULE, file, detail });
  const note = (file: string, detail: string) => result.info.push({ rule: RULE, file, detail });

  const dir = normalizeDir(input.serviceDir);
  const serviceYamlFile = dir === '' ? 'service.yaml' : `${dir}/service.yaml`;

  const base = collectProviderContracts(input.baseServiceYaml, dir, input.readBase);
  const head = collectProviderContracts(input.headServiceYaml, dir, input.readHead);

  if (base.serviceYamlParseError) {
    find(serviceYamlFile, `base ${base.serviceYamlParseError}`);
  }
  if (head.serviceYamlParseError && (base.files.size > 0 || base.errors.length > 0 || base.serviceYamlParseError)) {
    find(serviceYamlFile, `head ${head.serviceYamlParseError}`);
  }

  // Report read/parse/import errors on either side (never silently skipped).
  const reportedErrorKeys = new Set<string>();
  const emitErrors = (side: 'base' | 'head', list: ProviderContractError[]) => {
    for (const err of list) {
      const prefix = err.dependency && err.kind ? `${err.dependency} (${err.kind}): ` : '';
      const key = `${side}|${err.file}|${prefix}${err.detail}`;
      if (reportedErrorKeys.has(key)) continue;
      reportedErrorKeys.add(key);
      find(err.file, `${prefix}${side} provider contract ${err.detail}`);
    }
  };
  emitErrors('base', base.errors);
  emitErrors('head', head.errors);

  // Compare dependency contract/schema/spec/format path bindings (catches repoints even to byte-identical files).
  const allBindingKeys = [...new Set([...base.bindings.keys(), ...head.bindings.keys()])].sort();
  for (const key of allBindingKeys) {
    const before = base.bindings.get(key);
    const after = head.bindings.get(key);
    if (before && after && before.path !== after.path) {
      find(
        after.declaredIn,
        `${after.dependency} (${after.kind}) ${after.slot} path changed (${before.env}): ${before.path} -> ${after.path}`,
      );
    } else if (before && after && before.kind !== after.kind) {
      find(after.declaredIn, `${after.dependency} kind changed (${before.env}): ${before.kind} -> ${after.kind}`);
    }
  }

  // Check that every test-side iso8583-stub or grpc-stub referencing `{<sim>.adminUrl}` uses the same spec as its simulator.
  for (const stub of head.isoStubSpecs) {
    const match = /\{([a-z][a-z0-9-]*)\.adminUrl\}/i.exec(stub.adminUrl);
    if (!match) continue;
    const simName = match[1];
    const simSpec = head.simSpecs.get(simName);
    if (simSpec !== undefined && simSpec !== stub.specPath) {
      find(
        serviceYamlFile,
        `${stub.dependency} (${stub.kind ?? 'iso8583-stub'}) / ${simName} (${stub.kind === 'grpc-stub' ? 'grpc-sim' : 'iso8583-sim'}): the simulator and the tests read different ${stub.kind === 'grpc-stub' ? 'contracts' : 'specifications'} (${simSpec} vs ${stub.specPath})`,
      );
    }
  }

  // Any provider contract outside the service's own directory escapes per-service CI guarding (affected.ts).
  const allFiles = [...new Set([...base.files.keys(), ...head.files.keys()])].sort();
  if (dir !== '') {
    for (const file of allFiles) {
      if (!file.startsWith(`${dir}/`)) {
        find(
          file,
          `provider contract ${file} is outside ${dir}/: vendor it under the service so the guard sees every change`,
        );
      }
    }
  }

  // Compare the set of contract files and their normalized bytes.
  for (const file of allFiles) {
    const baseRefs = base.files.get(file);
    const headRefs = head.files.get(file);

    if (!baseRefs && headRefs) {
      find(file, `${describeRefs(headRefs)}: provider contract added`);
      continue;
    }
    if (baseRefs && !headRefs) {
      find(file, `${describeRefs(baseRefs)}: provider contract removed`);
      continue;
    }
    if (!baseRefs || !headRefs) continue;

    const baseText = input.readBase(file);
    const headText = input.readHead(file);
    if (baseText === undefined || headText === undefined) continue; // Already reported via read errors above.

    const normBase = normalizeEol(baseText);
    const normHead = normalizeEol(headText);
    if (!Buffer.from(normBase, 'utf8').equals(Buffer.from(normHead, 'utf8'))) {
      const { added, removed } = diffLineCounts(normBase, normHead);
      const summary = added === 0 && removed === 0 ? 'trailing newline changed' : `+${added}/-${removed} lines`;
      find(file, `${describeRefs(headRefs)}: provider contract changed (${summary})`);
    }
  }

  // Recordings under <service>/deps/recordings/** are example data: always info, never findings.
  const baseRecs = input.baseRecordings ?? new Map<string, string>();
  const headRecs = input.headRecordings ?? new Map<string, string>();
  const allRecs = [...new Set([...baseRecs.keys(), ...headRecs.keys()])].sort();
  for (const file of allRecs) {
    // If a service somehow points a contract at a file under deps/recordings/, it is already guarded above.
    if (base.files.has(file) || head.files.has(file)) continue;
    const before = baseRecs.get(file);
    const after = headRecs.get(file);
    if (before === undefined && after !== undefined) {
      note(file, 'provider recording added (example data; still checked against the contract on replay)');
    } else if (before !== undefined && after === undefined) {
      note(file, 'provider recording removed');
    } else if (before !== undefined && after !== undefined && normalizeEol(before) !== normalizeEol(after)) {
      note(file, 'provider recording updated');
    }
  }

  return result;
}
