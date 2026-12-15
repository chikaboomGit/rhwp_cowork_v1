#!/usr/bin/env node
// Bundle the Electron main process (with the server) and the preload script.
//   node scripts/build-desktop.mjs        -> packages/desktop/dist/{main,preload}.cjs
// Packaging (Windows portable exe): scripts/build-exe.sh (Linux, Docker) or scripts/build-exe.ps1 (Windows).

import { build } from 'esbuild';
import { resolve } from 'node:path';
import { siteDefaults } from './site-defaults.mjs';

const desktop = resolve(import.meta.dirname, '..', 'packages', 'desktop');
// organisation defaults (site-defaults.json via scripts/site-defaults.mjs), read by packages/desktop/src/main.ts
// as __RHWP_TRUST__ (trust server) and __RHWP_RELAY_DEFAULT__ (relay offered in the share panel)
const site = siteDefaults();
const trust = { manifestUrl: site.manifestUrl, allowHttp: site.allowHttp };
const common = { define: { __RHWP_TRUST__: JSON.stringify(JSON.stringify(trust)), __RHWP_RELAY_DEFAULT__: JSON.stringify(site.relayDefault) }, loader: { '.hwp': 'binary' }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: false, legalComments: 'none', external: ['electron'], logLevel: 'info' };

await build({ ...common, entryPoints: [resolve(desktop, 'src/main.ts')], outfile: resolve(desktop, 'dist/main.cjs') });
await build({ ...common, entryPoints: [resolve(desktop, 'src/preload.ts')], outfile: resolve(desktop, 'dist/preload.cjs') });
