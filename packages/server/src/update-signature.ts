// Off by default (user decision 2026-12-30: updates rest on the trust server's certificate); on when a build has
// "updateKeys" in site-defaults.json.
// Signature of a version's hash list (release/<version>.json, docs/relay-server.md 3.7): an Ed25519 signature made
// at build time with a key that stays on the build PC (scripts/update-key.mjs), checked by the desktop updater with
// the public keys baked into the exe (site-defaults.json "updateKeys"). The trust server and the relay may be the
// same machine, so its hash alone does not prove who built an exe; the signature does.
//
// Signed text (UTF-8), independent of how the JSON is laid out:
//   rhwp-cowork-manifest-v1\n<app>\n(<file key> <sha256> <size>\n)* sorted by key, exe <sha256> <size>\n

import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import type { Manifest } from './asset-manifest.ts';

/** A raw Ed25519 public key (32 bytes) in base64. */
export const UPDATE_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
/** SPKI DER header of an Ed25519 public key; the 32 raw bytes follow. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function manifestText(m: Manifest): string | null {
  if (!m.exe) return null;
  const keys = Object.keys(m.files).sort();
  return ['rhwp-cowork-manifest-v1', m.app, ...keys.map((k) => `${k} ${m.files[k]!.sha256} ${m.files[k]!.size}`), `exe ${m.exe.sha256} ${m.exe.size}`, ''].join('\n');
}

function publicKeyOf(raw: string): KeyObject | null {
  if (!UPDATE_KEY_RE.test(raw)) return null;
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/** The public key (raw, base64) of a private key in PEM; throws when it is not an Ed25519 key. */
export function updateKeyOf(privatePem: string): string {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 key');
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length).toString('base64');
}

/** The signature (base64) for `m`, which must hold the exe hash. */
export function signManifest(m: Manifest, privatePem: string): string {
  const text = manifestText(m);
  if (text === null) throw new Error('only a manifest with the exe hash is signed');
  updateKeyOf(privatePem);
  return sign(null, Buffer.from(text, 'utf8'), createPrivateKey(privatePem)).toString('base64');
}

/** `m` was signed with one of `keys` (raw public keys, base64). */
export function manifestSigned(m: Manifest, keys: readonly string[]): boolean {
  const text = manifestText(m);
  if (text === null || !m.sig) return false;
  const data = Buffer.from(text, 'utf8');
  const sig = Buffer.from(m.sig, 'base64');
  return keys.some((k) => {
    const key = publicKeyOf(k);
    try {
      return key !== null && verify(null, data, key, sig);
    } catch {
      return false;
    }
  });
}
