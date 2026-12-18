// Kept rhwp WASM builds (scripts/wasm-cache.mjs): the key, and taking a kept build back into vendor/rhwp/pkg.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain ES module without types
import { changesWasm, describe, restore, save, wasmKey } from '../../scripts/wasm-cache.mjs';

const RUST = 'diff --git a/src/model/paragraph.rs b/src/model/paragraph.rs\n--- a/src/model/paragraph.rs\n+++ b/src/model/paragraph.rs\n@@ -1 +1 @@\n-a\n+b\n';
const STUDIO =
  'diff --git a/rhwp-studio/src/x.ts b/rhwp-studio/src/x.ts\n--- a/rhwp-studio/src/x.ts\n+++ b/rhwp-studio/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n';

/** A repository with vendor/rhwp.lock, two patches and a built pkg. */
function withRepo(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'wasm-cache-'));
  try {
    mkdirSync(join(root, 'vendor', 'rhwp', 'pkg'), { recursive: true });
    mkdirSync(join(root, 'patches'));
    writeFileSync(join(root, 'vendor', 'rhwp.lock'), `url=https://example.org/rhwp.git\ntag=v1\ncommit=${'c'.repeat(40)}\n`);
    writeFileSync(join(root, 'patches', '0001-rust.patch'), RUST);
    writeFileSync(join(root, 'patches', '0002-studio.patch'), STUDIO);
    build(root, 'quick bytes');
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What a WASM build leaves in vendor/rhwp/pkg. */
function build(root: string, wasm: string): void {
  writeFileSync(join(root, 'vendor', 'rhwp', 'pkg', 'rhwp_bg.wasm'), wasm);
  writeFileSync(join(root, 'vendor', 'rhwp', 'pkg', 'rhwp.js'), `// glue for ${wasm}`);
}
const pkgWasm = (root: string) => readFileSync(join(root, 'vendor', 'rhwp', 'pkg', 'rhwp_bg.wasm'), 'utf8');

test('wasm cache: only patches outside rhwp-studio/ change the WASM', () => {
  assert.equal(changesWasm(RUST), true);
  assert.equal(changesWasm(STUDIO), false);
  assert.equal(changesWasm(STUDIO + RUST), true);
  assert.throws(() => changesWasm('not a patch\n'), /no "diff --git" line/);
});

test('wasm cache: the key is the rhwp commit, the WASM patches and the profile', () => {
  withRepo((root) => {
    const release = wasmKey(root, 'release');
    assert.match(release, /^c{12}-[0-9a-f]{12}-release$/);
    assert.equal(wasmKey(root, 'quick'), release.replace(/release$/, 'quick'));
    assert.throws(() => wasmKey(root, 'fast'), /release or quick/);

    // a studio-only patch and Windows line ends leave it alone
    writeFileSync(join(root, 'patches', '0002-studio.patch'), STUDIO.replace('+b', '+c'));
    writeFileSync(join(root, 'patches', '0001-rust.patch'), RUST.replace(/\n/g, '\r\n'));
    assert.equal(wasmKey(root, 'release'), release);

    // a changed Rust patch or another rhwp commit does not
    writeFileSync(join(root, 'patches', '0001-rust.patch'), RUST.replace('+b', '+c'));
    const patched = wasmKey(root, 'release');
    assert.notEqual(patched, release);
    writeFileSync(join(root, 'vendor', 'rhwp.lock'), `commit=${'d'.repeat(40)}\n`);
    assert.match(wasmKey(root, 'release'), /^d{12}-/);
  });
});

test('wasm cache: a release build is taken back only for the same rhwp and patches; quick takes it too', () => {
  withRepo((root) => {
    assert.match(describe(root), /not kept .*profile unknown/);
    assert.equal(restore(root, 'release'), null);

    const quickKey = save(root, 'quick');
    assert.match(describe(root), new RegExp(`quick build for this rhwp and patch set \\(\\.cache/wasm/${quickKey}\\)`));
    assert.equal(restore(root, 'release'), null, 'a quick build never stands in for a release build');
    assert.deepEqual(restore(root, 'quick'), { key: quickKey, restored: false });

    build(root, 'release bytes');
    const releaseKey = save(root, 'release');
    build(root, 'quick bytes');
    assert.deepEqual(restore(root, 'quick'), { key: releaseKey, restored: true }, 'the release build is preferred');
    assert.equal(pkgWasm(root), 'release bytes');
    assert.equal(readFileSync(join(root, 'vendor', 'rhwp', 'pkg', 'rhwp.js'), 'utf8'), '// glue for release bytes');
    assert.deepEqual(restore(root, 'release'), { key: releaseKey, restored: false });
    assert.match(describe(root), /release build for this rhwp and patch set/);

    // after a Rust patch change the kept builds are for another patch set
    writeFileSync(join(root, 'patches', '0001-rust.patch'), RUST.replace('+b', '+c'));
    assert.match(describe(root), /release build for another rhwp commit or patch set/);
    assert.equal(restore(root, 'release'), null);
  });
});

test('wasm cache: a damaged kept build is refused, not copied', () => {
  withRepo((root) => {
    const key = save(root, 'release');
    writeFileSync(join(root, '.cache', 'wasm', key, 'pkg', 'rhwp_bg.wasm'), 'changed');
    build(root, 'other');
    assert.throws(() => restore(root, 'release'), /damaged/);
    assert.equal(pkgWasm(root), 'other');
  });
});
