#!/usr/bin/env node
// Bundle the Electron main process (with the server) and the preload script.
//   node scripts/build-desktop.mjs        -> packages/desktop/dist/{main,preload}.cjs
// Packaging (Windows portable exe): scripts/build-exe.sh (Linux, Docker) or scripts/build-exe.ps1 (Windows).

import { build } from 'esbuild';
import { resolve } from 'node:path';
import { trustConfig } from './trust.mjs';

const desktop = resolve(import.meta.dirname, '..', 'packages', 'desktop');
// trust server default (scripts/trust.mjs): read by packages/desktop/src/main.ts as __RHWP_TRUST__
const trust = trustConfig();
const common = { define: { __RHWP_TRUST__: JSON.stringify(JSON.stringify(trust)) }, loader: { '.hwp': 'binary' }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: false, legalComments: 'none', external: ['electron'], logLevel: 'info' };

await build({ ...common, entryPoints: [resolve(desktop, 'src/main.ts')], outfile: resolve(desktop, 'dist/main.cjs') });
await build({ ...common, entryPoints: [resolve(desktop, 'src/preload.ts')], outfile: resolve(desktop, 'dist/preload.cjs') });
