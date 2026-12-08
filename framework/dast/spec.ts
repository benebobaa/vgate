/**
 * The contract ZAP scans: the service's vendored OpenAPI file with its `servers` pointed at the app's address inside
 * the sealed environment. The vendored file stays untouched; ZAP gets a rewritten copy (JSON) from a temporary
 * directory, so a production URL in the contract can never be where the scan goes.
 */
import { parse } from 'yaml';

export class SpecRefused extends Error {}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every `$ref` that leaves the document (a file or a URL); ZAP gets one file, so these cannot resolve. */
export function externalRefs(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) for (const item of node) externalRefs(item, found);
  else if (isRecord(node))
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string' && !value.startsWith('#')) found.push(value);
      else externalRefs(value, found);
    }
  return found;
}

/**
 * The base path of an OpenAPI server object (`https://api.example.test/v2` -> `/v2`, `/v2` -> `/v2`, `api/v2` ->
 * `/api/v2`; the contract is served from the root of the app, so a relative URL is relative to it); '' for a bare host.
 * Server variables are filled from their `default`; a variable without one that sits in the path is refused (the scan
 * would go to a path nobody chose), one in the host part does not matter, since the host is replaced anyway.
 */
export function serverBasePath(server: unknown): string {
  const url = isRecord(server) ? server.url : server;
  if (typeof url !== 'string') return '';
  const variables = isRecord(server) && isRecord(server.variables) ? server.variables : {};
  const fill = (text: string, placeholder: string | undefined) =>
    text.replace(/\{([^{}]+)\}/g, (_all, name: string) => {
      const variable = variables[name];
      const value = isRecord(variable) ? variable.default : undefined;
      if (typeof value === 'string' || typeof value === 'number') return String(value);
      if (placeholder !== undefined) return placeholder;
      throw new SpecRefused(`the server URL ${url} uses {${name}}, which has no default: give it one in the contract`);
    });
  const hostMatch = /^([a-z][a-z0-9+.-]*:)?\/\/[^/]*/i.exec(url);
  let path = hostMatch ? url.slice(hostMatch[0].length) : url;
  path = fill(path, undefined);
  if (hostMatch) fill(hostMatch[0], 'host');
  path = path.split(/[?#]/)[0] ?? '';
  try {
    path = new URL(path, 'http://app.invalid/').pathname;
  } catch {
    return '';
  }
  return path.replace(/\/+$/, '');
}

/**
 * The contract as JSON, every server replaced by `address` (`http://10.64.1.3:8092`). The first server's base path is
 * kept (an API served under `/v2` is still served there); path-level and operation-level servers are dropped, since
 * each would send ZAP elsewhere. Swagger 2.0 gets `host`, `schemes` and the same base path. Throws SpecRefused for a
 * file that is not an OpenAPI document or reaches outside itself.
 */
export function rewriteServers(specText: string, address: string): string {
  let doc: unknown;
  try {
    doc = parse(specText);
  } catch (error) {
    throw new SpecRefused(`the contract is not valid YAML or JSON: ${(error as Error).message.split('\n')[0]}`);
  }
  if (!isRecord(doc) || (doc.openapi === undefined && doc.swagger === undefined))
    throw new SpecRefused('the contract is not an OpenAPI document (no `openapi` or `swagger` field)');
  const outside = externalRefs(doc);
  if (outside.length > 0)
    throw new SpecRefused(
      `the contract refers to ${outside[0]}, outside its own file: bundle it into one file so ZAP can read it`,
    );
  const url = new URL(address);
  const clean = { ...doc };
  const paths = isRecord(clean.paths) ? { ...clean.paths } : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    const next = { ...item };
    delete next.servers;
    for (const [method, op] of Object.entries(next)) {
      if (isRecord(op) && 'servers' in op) {
        const copy = { ...op };
        delete copy.servers;
        next[method] = copy;
      }
    }
    paths[path] = next;
  }
  clean.paths = paths;
  if (clean.swagger !== undefined) {
    clean.host = url.host;
    clean.schemes = [url.protocol.replace(':', '')];
  } else {
    const first = Array.isArray(clean.servers) ? (clean.servers[0] as Json | undefined) : undefined;
    clean.servers = [{ url: `${url.origin}${serverBasePath(first)}` }];
  }
  return `${JSON.stringify(clean, null, 2)}\n`;
}
