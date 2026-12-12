import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { PARTICIPANT_COLORS } from '@coedit/core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist');
const assets = join(out, 'assets');

function colorRules(): string {
  return PARTICIPANT_COLORS.map(
    (color, index) =>
      `.coedit-color-${String(index)}{--coedit-color:${color}}.coedit-bg-${String(index)}{background:${color}}`,
  ).join('\n');
}

await rm(out, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await build({
  entryPoints: [join(root, 'src/main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022', 'chrome110', 'firefox115', 'safari16'],
  sourcemap: 'linked',
  legalComments: 'external',
  outfile: join(assets, 'app.js'),
});
const css = await readFile(join(root, 'static/app.css'), 'utf8');
await writeFile(join(assets, 'app.css'), `${css}\n${colorRules()}\n`);
await copyFile(join(root, 'static/index.html'), join(out, 'index.html'));

const ports = join(out, 'ports');
await mkdir(ports, { recursive: true });
await build({
  entryPoints: {
    'coedit-ports': join(root, 'src/ports/portsPage.ts'),
    'coedit-ports-sw': join(root, 'src/ports/portsWorker.ts'),
  },
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022', 'chrome110', 'firefox115', 'safari16'],
  legalComments: 'none',
  outdir: ports,
});
await copyFile(join(root, 'static/coedit-ports.html'), join(ports, 'coedit-ports.html'));
await copyFile(join(root, 'static/coedit-ports.html'), join(ports, 'index.html'));
await copyFile(join(root, 'static/coedit-ports.css'), join(ports, 'coedit-ports.css'));
