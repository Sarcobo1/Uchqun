import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';

import {build} from 'esbuild';

const require = createRequire(import.meta.url);
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(desktopDir, 'dist');

const run = (command, args) => {
  const result = spawnSync(command, args, {cwd: desktopDir, stdio: 'inherit'});
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
};

rmSync(distDir, {recursive: true, force: true});
mkdirSync(distDir, {recursive: true});

const tscBin = require.resolve('typescript/bin/tsc');
run(process.execPath, [tscBin, '-p', 'tsconfig.node.json']);

await build({
  entryPoints: [path.join(desktopDir, 'src/preload/preload.ts')],
  outfile: path.join(distDir, 'preload/preload.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  logLevel: 'info',
});

await build({
  entryPoints: [path.join(desktopDir, 'src/renderer/renderer.ts')],
  outfile: path.join(distDir, 'renderer/renderer.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  logLevel: 'info',
});

const rendererSrc = path.join(desktopDir, 'src/renderer');
cpSync(path.join(rendererSrc, 'index.html'), path.join(distDir, 'renderer/index.html'));
cpSync(path.join(rendererSrc, 'styles.css'), path.join(distDir, 'renderer/styles.css'));

const iconSource = path.join(desktopDir, 'assets/icon.png');
if (existsSync(iconSource)) {
  cpSync(iconSource, path.join(distDir, 'renderer/icon.png'));
}

console.log('Desktop build finished: dist/main, dist/preload, dist/renderer');
