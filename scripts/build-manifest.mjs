#!/usr/bin/env node
// Hash list of the files the relay serves (docs/relay-server.md, packages/server/src/asset-manifest.ts).
//   node scripts/build-manifest.mjs --app <version>
//        -> packages/desktop/dist/asset-manifest.json (inside the exe: the relay checks its own files)
//   node scripts/build-manifest.mjs --app <version> --exe packages/desktop/release/rhwp-cowork.exe
//        -> packages/desktop/release/<version>.json (the same list plus the exe hash: the file the
//           administrator takes in and uploads to the trust server); signed when site-defaults.json has updateKeys (scripts/update-key.mjs)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildManifest, fileHash, parseManifest } from '../packages/server/src/asset-manifest.ts';
import { siteDefaults } from './site-defaults.mjs';
import { signForBuild } from './update-key.mjs';

const repo = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { app: { type: 'string' }, exe: { type: 'string' } } });
if (!values.app) {
  console.error('usage: node scripts/build-manifest.mjs --app <version> [--exe <rhwp-cowork.exe>]');
  process.exit(2);
}
const embedded = join(repo, 'packages/desktop/dist/asset-manifest.json');

if (!values.exe) {
  const m = await buildManifest(values.app, { edit: join(repo, 'packages/client/dist'), join: join(repo, 'packages/join-page') });
  mkdirSync(dirname(embedded), { recursive: true });
  writeFileSync(embedded, JSON.stringify(m));
  console.log(`manifest ${values.app}: ${Object.keys(m.files).length} files -> ${embedded}`);
} else {
  const m = parseManifest(readFileSync(embedded, 'utf8'), values.app);
  if (!m) throw new Error(`${embedded} is missing or not for ${values.app}`);
  const exe = resolve(values.exe);
  m.exe = await fileHash(exe);
  const out = join(dirname(exe), `${values.app}.json`);
  const { updateKeys } = siteDefaults();
  const signed = signForBuild(m, values.app, updateKeys);
  writeFileSync(out, JSON.stringify(signed, null, 1) + '\n');
  console.log(`trust server file: ${out} (exe ${m.exe.size} B, sha256 ${m.exe.sha256}${signed.sig ? ', signed' : updateKeys.length ? ', NOT signed' : ''})`);
}
