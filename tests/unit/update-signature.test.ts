// The build PC's signature on release/<version>.json (packages/server/src/update-signature.ts, scripts/update-key.mjs).
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseManifest, type Manifest } from '../../packages/server/src/asset-manifest.ts';
import { manifestSigned, signManifest, UPDATE_KEY_RE, updateKeyOf } from '../../packages/server/src/update-signature.ts';
// @ts-expect-error plain ES module without types
import { signForBuild } from '../../scripts/update-key.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const M: Manifest = {
  app: '1.2.3',
  files: { 'join/join.js': { sha256: 'a'.repeat(64), size: 5 }, 'edit/index.html': { sha256: 'b'.repeat(64), size: 7 } },
  exe: { sha256: 'c'.repeat(64), size: 9 },
};

test('update signature: holds for the signed list only, whatever the JSON looks like', () => {
  const pem = newKey();
  const pub = updateKeyOf(pem);
  assert.match(pub, UPDATE_KEY_RE);
  const signed: Manifest = { ...M, sig: signManifest(M, pem) };
  assert.equal(manifestSigned(signed, [pub]), true);
  assert.equal(manifestSigned(signed, [updateKeyOf(newKey()), pub]), true, 'one of several keys (a new key next to the old one)');
  // through the trust server's file, the parser and the cache; other key order and layout
  const file = JSON.stringify({ sig: signed.sig, exe: M.exe, files: Object.fromEntries(Object.entries(M.files).reverse()), app: M.app, more: 1 }, null, 3);
  const back = parseManifest(file, '1.2.3')!;
  assert.equal(manifestSigned(back, [pub]), true);
  assert.equal(manifestSigned(parseManifest(JSON.stringify(back))!, [pub]), true);

  const forged: Array<[string, Manifest]> = [
    ['another exe', { ...signed, exe: { ...M.exe!, sha256: 'd'.repeat(64) } }],
    ['another size', { ...signed, exe: { ...M.exe!, size: 10 } }],
    ['another version', { ...signed, app: '1.2.4' }],
    ['another file', { ...signed, files: { ...M.files, 'join/join.js': { sha256: 'e'.repeat(64), size: 5 } } }],
    ['one file less', { ...signed, files: { 'edit/index.html': M.files['edit/index.html']! } }],
    ['no signature', M],
    ['no exe', { app: M.app, files: M.files, sig: signed.sig! }],
    ['garbage', { ...signed, sig: 'A'.repeat(86) + '==' }],
  ];
  for (const [what, m] of forged) assert.equal(manifestSigned(m, [pub]), false, what);
  assert.equal(manifestSigned(signed, []), false);
  assert.equal(manifestSigned(signed, [updateKeyOf(newKey())]), false, 'somebody else’s key');
  assert.equal(manifestSigned(signed, ['not a key', 'A'.repeat(43) + '=']), false);
  // a malformed "sig" is an unsigned list, not a broken one (the relay still serves its files by it)
  assert.equal(parseManifest(JSON.stringify({ ...M, sig: 'x' }))!.sig, undefined);
  assert.throws(() => signManifest({ app: M.app, files: M.files }, pem), /exe hash/);
  assert.throws(() => updateKeyOf(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) as string), /Ed25519/);
});

test('update signature: a release that cannot be signed stops the build, a test build stays unsigned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-key-'));
  try {
    const file = join(dir, 'update-key.pem');
    const pem = newKey();
    const keys = [updateKeyOf(pem)];
    assert.throws(() => signForBuild(M, '1.2.3', keys, file), /must be signed/);
    assert.equal(signForBuild(M, '1.2.3-dev-build20270101000000', keys, file).sig, undefined);
    assert.equal(signForBuild(M, '1.2.3', [], file).sig, undefined, 'an organisation without update keys');
    writeFileSync(file, newKey());
    assert.throws(() => signForBuild(M, '1.2.3', keys, file), /not one of/, 'another PC’s key');
    writeFileSync(file, pem);
    assert.equal(manifestSigned(signForBuild(M, '1.2.3', keys, file), keys), true);
    assert.equal(manifestSigned(signForBuild(M, '1.2.3-dev', keys, file), keys), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
