// Organisation defaults baked into the desktop bundle, read from site-defaults.json at the repository root
// (one file to edit when someone builds the app for another organisation, docs/윈도우-빌드.md):
//   relayDefault       relay offered in the share panel's empty address box (host[:port], '' = none)
//   manifestUrl        trust server for hash lists, <base>/<version>.json (docs/relay-server.md; '' = no trust server)
//   manifestAllowHttp  accept an http:// manifestUrl (off: https only)
//   updateKeys         [] = an update rests on the https certificate of manifestUrl's server (default, user decision
//                      2026-12-30); public keys (scripts/update-key.mjs) = a new version must also be signed with one
// Environment variables override the file for one build (build-exe.sh --relay-default / --manifest-url,
// build-exe.ps1 -RelayDefault / -ManifestUrl set them):
//   RHWP_RELAY_DEFAULT, RHWP_MANIFEST_URL, RHWP_MANIFEST_ALLOW_HTTP=1
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SITE_DEFAULTS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'site-defaults.json');

const UPDATE_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const HOST_PORT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253})(?::\d{1,5})?$/;

/** The defaults of `file` with the environment's overrides, checked. */
export function siteDefaults(env = process.env, file = SITE_DEFAULTS_FILE) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
  const str = (key) => {
    const v = raw[key] ?? '';
    if (typeof v !== 'string') throw new Error(`${file}: "${key}" must be a string`);
    return v.trim();
  };
  const relayDefault = (env.RHWP_RELAY_DEFAULT ?? str('relayDefault')).trim();
  const manifestUrl = (env.RHWP_MANIFEST_URL ?? str('manifestUrl')).trim();
  const allowHttp = env.RHWP_MANIFEST_ALLOW_HTTP !== undefined ? /^(1|true|yes)$/i.test(env.RHWP_MANIFEST_ALLOW_HTTP) : raw.manifestAllowHttp === true;
  if (relayDefault && !HOST_PORT_RE.test(relayDefault)) {
    throw new Error(`relayDefault must be host or host:port (no scheme, no path): ${relayDefault}`);
  }
  if (manifestUrl && !/^https:\/\//i.test(manifestUrl) && !(allowHttp && /^http:\/\//i.test(manifestUrl))) {
    throw new Error(`manifestUrl must be an https:// URL (or set manifestAllowHttp / RHWP_MANIFEST_ALLOW_HTTP=1): ${manifestUrl}`);
  }
  const updateKeys = raw.updateKeys ?? [];
  if (!Array.isArray(updateKeys) || !updateKeys.every((k) => typeof k === 'string' && UPDATE_KEY_RE.test(k))) {
    throw new Error(`${file}: "updateKeys" must be a list of public keys (node scripts/update-key.mjs show)`);
  }
  return { relayDefault, manifestUrl, allowHttp, updateKeys };
}

/** The trust server part, as main.ts reads it (__RHWP_TRUST__). */
export function trustConfig(env = process.env, file = SITE_DEFAULTS_FILE) {
  const { manifestUrl, allowHttp, updateKeys } = siteDefaults(env, file);
  return { manifestUrl, allowHttp, updateKeys };
}

// `node scripts/site-defaults.mjs`: print the defaults this build uses (build-exe.sh / .ps1, last lines)
if (import.meta.main) {
  const s = siteDefaults();
  console.log(`trust server: ${s.manifestUrl || '(none: no update checks)'}${s.allowHttp ? ' (http allowed)' : ''}`);
  console.log(`default relay: ${s.relayDefault || '(none)'}`);
  console.log(`update keys: ${s.updateKeys.length || "(none: updates rest on the trust server's https certificate)"}`);
}
