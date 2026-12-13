#!/usr/bin/env node
// Build (or type-check) the co-editing editor with rhwp-studio's own toolchain.
//   node scripts/build-client.mjs              -> packages/client/dist
//   node scripts/build-client.mjs --typecheck  -> tsc over packages/client/src
// Needs: vendor/rhwp (scripts/fetch-rhwp.sh) and vendor/rhwp/pkg (WASM build, see CLAUDE.md).
// Installs rhwp-studio's npm dependencies on first use (network needed once).

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const studio = resolve(repo, 'vendor', 'rhwp', 'rhwp-studio');
const client = resolve(repo, 'packages', 'client');
// The tools' JS entry points, run with this Node: no shell, so paths with spaces work on Windows.
const tools = {
  vite: resolve(studio, 'node_modules', 'vite', 'bin', 'vite.js'),
  tsc: resolve(studio, 'node_modules', 'typescript', 'bin', 'tsc'),
};

function run(cmd, args, cwd, shell = false) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

if (!existsSync(resolve(studio, 'package.json'))) {
  console.error('vendor/rhwp is missing: run scripts/fetch-rhwp.sh');
  process.exit(1);
}
if (!existsSync(resolve(repo, 'vendor', 'rhwp', 'pkg', 'rhwp.js'))) {
  console.error('vendor/rhwp/pkg is missing: build the WASM package first (see CLAUDE.md)');
  process.exit(1);
}
// npm is a .cmd on Windows, so it needs the shell (no user paths in this command line)
if (!existsSync(tools.vite) || !existsSync(tools.tsc)) run('npm', ['ci', '--no-audit', '--no-fund'], studio, process.platform === 'win32');

if (process.argv.includes('--typecheck')) {
  run(process.execPath, [tools.tsc, '-p', resolve(client, 'tsconfig.json'), '--noEmit'], client);
} else {
  process.env.RHWP_DISABLE_EXTERNAL_WEBFONTS = '1';
  process.env.RHWP_WITHOUT_AI = '1';
  run(process.execPath, [tools.vite, 'build', '--config', resolve(client, 'vite.config.ts')], client);
  // rhwp-studio's public/ also holds a copy of the WASM package (for its own dev/test pages) and
  // sample documents. The bundle imports the WASM through @wasm, so these copies are never fetched.
  const dist = resolve(client, 'dist');
  for (const f of ['rhwp.js', 'rhwp_bg.wasm', 'rhwp.d.ts', 'rhwp_bg.wasm.d.ts', 'samples']) {
    rmSync(resolve(dist, f), { recursive: true, force: true });
  }
  // public/fonts is a symlink to assets/fonts in rhwp. Git on Windows without symlink support
  // checks it out as a small text file; the editor would then ship without its offline fonts.
  if (!isDir(resolve(dist, 'fonts'))) {
    const fonts = resolve(repo, 'vendor', 'rhwp', 'assets', 'fonts');
    if (!isDir(fonts)) {
      console.error('vendor/rhwp/assets/fonts is missing: the editor needs its bundled fonts');
      process.exit(1);
    }
    rmSync(resolve(dist, 'fonts'), { force: true });
    cpSync(fonts, resolve(dist, 'fonts'), { recursive: true });
    console.log('copied vendor/rhwp/assets/fonts -> dist/fonts (symlink not available)');
  }
}
