/**
 * Production build: one Bun bundle (dist/server.js) holding the server and the relative imports of
 * ../../packages/*, plus its SQL migrations (dist/migrations). `bun dist/server.js` runs it with no node_modules.
 */
import { cp, rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const pkg = (await Bun.file(join(root, 'package.json')).json()) as { version: string };

await rm(join(root, 'dist'), { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: [join(root, 'src/main.ts')],
  outdir: join(root, 'dist'),
  naming: 'server.js',
  target: 'bun',
  format: 'esm',
  sourcemap: 'linked',
  minify: false,
  define: { 'process.env.npm_package_version': JSON.stringify(pkg.version) },
});
if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}
await cp(join(root, 'migrations'), join(root, 'dist/migrations'), { recursive: true });
for (const output of result.outputs)
  console.log(`${output.path.replace(root + '/', '')}  ${(output.size / 1024).toFixed(0)} KiB`);
