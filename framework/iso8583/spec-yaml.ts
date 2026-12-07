/**
 * YAML loader for ISO 8583 specifications (framework/iso8583/spec.ts). Kept separate from spec.ts so the simulator
 * container never imports the `yaml` package or anything from node_modules.
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { parseSpec, type Iso8583Spec } from './spec.ts';

/** Reads and validates an ISO 8583 YAML specification file. Throws on unreadable file, bad YAML, or spec errors. */
export function loadSpec(path: string): Iso8583Spec {
  const raw: unknown = parse(readFileSync(path, 'utf8'));
  return parseSpec(raw, path);
}
