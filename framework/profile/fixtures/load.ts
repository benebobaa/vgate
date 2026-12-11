/**
 * Test fixtures. The binary ones (the .pb.gz and .jfr files) are stored as `<name>.b64`, because the release binary
 * carries the runtime's files as UTF-8 text (cli/runtime.ts `bundleRuntime`) and binary bytes do not survive that.
 * `fixture('shop.jfr')` returns the decoded bytes of `shop.jfr.b64`; a name with no `.b64` file is read as it is.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function fixture(name: string): Buffer {
  const plain = join(import.meta.dirname, name);
  const packed = `${plain}.b64`;
  return existsSync(packed) ? Buffer.from(readFileSync(packed, 'utf8'), 'base64') : readFileSync(plain);
}
