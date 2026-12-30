#!/usr/bin/env node
// Not used by default (user decision 2026-12-30): with "updateKeys": [] in site-defaults.json updates rest on the trust
// server's https certificate, and builds are neither signed nor stopped. `create` turns signatures on.
// The key that signs release/<version>.json for the desktop's automatic updates (docs/relay-server.md 3.7,
// packages/server/src/update-signature.ts). The private key never goes into the repository, the exe or a server:
//   node scripts/update-key.mjs create          make a key and add its public half to site-defaults.json "updateKeys"
//   node scripts/update-key.mjs check --app <v> before a build: can this PC sign? (release: stops when not; test
//                                               build: a warning, programs then refuse that build as an update)
//   node scripts/update-key.mjs show            where the key is and its public half
// Place: $RHWP_UPDATE_KEY, else ~/.rhwp-cowork/update-key.pem (Windows: %USERPROFILE%\.rhwp-cowork\update-key.pem).
// Every PC that builds releases needs a copy of the same file; keep a backup. When it is lost, make a new one and
// add it: programs built before that know only the old key, so they take one more update by hand.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { signManifest, updateKeyOf } from '../packages/server/src/update-signature.ts';
import { SITE_DEFAULTS_FILE, siteDefaults } from './site-defaults.mjs';

export function updateKeyFile(env = process.env) {
  return env.RHWP_UPDATE_KEY || join(homedir(), '.rhwp-cowork', 'update-key.pem');
}

/**
 * This PC's key for a build whose exe trusts `updateKeys`: { pem } to sign with, { pem: null, why } when it cannot.
 * No updateKeys: nothing to sign (updates rest on the trust server's certificate).
 */
export function signingKey(updateKeys, file = updateKeyFile()) {
  if (!updateKeys.length) return { pem: null, why: 'site-defaults.json has no updateKeys' };
  if (!existsSync(file)) return { pem: null, why: `no signing key at ${file}` };
  const pem = readFileSync(file, 'utf8');
  let pub;
  try {
    pub = updateKeyOf(pem);
  } catch (err) {
    return { pem: null, why: `${file}: ${err.message}` };
  }
  if (!updateKeys.includes(pub)) return { pem: null, why: `the key in ${file} is not one of site-defaults.json updateKeys` };
  return { pem };
}

/** Sign `m` for `app`; a release that should be signed but cannot be is an error, a test build stays unsigned. */
export function signForBuild(m, app, updateKeys, file = updateKeyFile()) {
  const { pem, why } = signingKey(updateKeys, file);
  if (pem) return { ...m, sig: signManifest(m, pem) };
  if (updateKeys.length && !app.includes('-dev')) throw new Error(`a release must be signed for updates: ${why} (scripts/update-key.mjs)`);
  return m;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const file = updateKeyFile();
  if (cmd === 'create') {
    if (existsSync(file)) {
      console.error(`${file} exists already and is not replaced`);
      process.exit(1);
    }
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
    const site = JSON.parse(readFileSync(SITE_DEFAULTS_FILE, 'utf8'));
    site.updateKeys = [...(site.updateKeys ?? []), updateKeyOf(pem)];
    writeFileSync(SITE_DEFAULTS_FILE, `${JSON.stringify(site, null, 2)}\n`);
    console.log(`signing key: ${file} (keep it secret, make a backup, copy it to every PC that builds releases)`);
    console.log(`public key added to site-defaults.json: ${updateKeyOf(pem)}`);
  } else if (cmd === 'check') {
    const app = rest[rest.indexOf('--app') + 1] ?? '';
    const { updateKeys } = siteDefaults();
    const { pem, why } = signingKey(updateKeys, file);
    if (pem) console.log('update signature: this build will be signed');
    else if (!updateKeys.length) console.log(`update signature: none (${why})`);
    else if (app.includes('-dev')) console.warn(`WARNING update signature: this test build will NOT be signed, programs refuse it as an update (${why})`);
    else {
      console.error(`a release must be signed for updates: ${why} (see scripts/update-key.mjs)`);
      process.exit(1);
    }
  } else if (cmd === 'show') {
    console.log(`signing key: ${existsSync(file) ? file : `${file} (missing)`}`);
    if (existsSync(file)) console.log(`public key: ${updateKeyOf(readFileSync(file, 'utf8'))}`);
    console.log(`site-defaults.json updateKeys: ${siteDefaults().updateKeys.join(' ') || '(none)'}`);
  } else {
    console.error('usage: node scripts/update-key.mjs create | check --app <version> | show');
    process.exit(2);
  }
}
