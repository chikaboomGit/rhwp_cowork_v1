// Built rhwp WASM packages kept between builds in .cache/wasm/<key>/ (pkg/ and build.json), so a release exe does
// not rebuild upstream's release profile (about 30 min on Linux, hours on Windows) while rhwp and the patches stay.
//   key = <rhwp commit, 12 hex>-<hash of the patches that change the WASM, 12 hex>-<release|quick>
//   release: upstream's profile (LTO, 1 codegen unit), the only WASM a release exe may carry
//   quick:   CARGO_PROFILE_RELEASE_LTO=off, CODEGEN_UNITS=8, for test builds (version <next>-dev)
// Patches that touch only rhwp-studio/ (TypeScript) do not change the WASM and stay out of the key.
//   node scripts/wasm-cache.mjs status             what vendor/rhwp/pkg holds (build-exe.sh --dev, build-exe.ps1 -Dev)
//   node scripts/wasm-cache.mjs restore <profile>  put the kept build for this rhwp and patch set into vendor/rhwp/pkg
//                                                  (quick takes a release build when one is kept); exit 3 when none is
//   node scripts/wasm-cache.mjs save <profile>     keep vendor/rhwp/pkg after a WASM build (scripts/build-wasm.sh,
//                                                  build-exe.ps1 -Wasm)
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROFILES = ['release', 'quick'];
/** Exit code of `restore` when no build is kept for this rhwp and patch set. */
export const NOT_KEPT = 3;

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const dirs = (root) => ({ pkg: join(root, 'vendor', 'rhwp', 'pkg'), cache: join(root, '.cache', 'wasm') });

/** Whether a patch changes the WASM: it touches a file outside rhwp-studio/. */
export function changesWasm(patch) {
  const paths = [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]);
  if (!paths.length) throw new Error('not a git patch (no "diff --git" line)');
  return paths.some((p) => !p.startsWith('rhwp-studio/'));
}

/** Key of a build: rhwp commit (vendor/rhwp.lock), the patches that change the WASM, profile. */
export function wasmKey(root, profile) {
  if (!PROFILES.includes(profile)) throw new Error(`profile must be release or quick: ${profile}`);
  const commit = /^commit=([0-9a-f]{40})\s*$/m.exec(readFileSync(join(root, 'vendor', 'rhwp.lock'), 'utf8'))?.[1];
  if (!commit) throw new Error('vendor/rhwp.lock has no commit= line');
  const hash = createHash('sha256');
  const patches = join(root, 'patches');
  const names = existsSync(patches) ? readdirSync(patches).filter((n) => n.endsWith('.patch')).sort() : [];
  for (const name of names) {
    // the same patch checked out with Windows line ends builds the same WASM
    const text = readFileSync(join(patches, name), 'utf8').replace(/\r\n/g, '\n');
    if (changesWasm(text)) hash.update(`${name}\0${text}\0`);
  }
  return `${commit.slice(0, 12)}-${hash.digest('hex').slice(0, 12)}-${profile}`;
}

/** build.json of a kept build, or null when there is none. */
function keptInfo(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Keep vendor/rhwp/pkg as the build of this rhwp and patch set for `profile`; returns the key. */
export function save(root, profile) {
  const key = wasmKey(root, profile);
  const { pkg, cache } = dirs(root);
  if (!existsSync(join(pkg, 'rhwp_bg.wasm'))) throw new Error('vendor/rhwp/pkg/rhwp_bg.wasm is missing: nothing to keep');
  const dir = join(cache, key);
  rmSync(dir, { recursive: true, force: true });
  cpSync(pkg, join(dir, 'pkg'), { recursive: true });
  const info = { key, profile, wasmSha256: sha256(join(dir, 'pkg', 'rhwp_bg.wasm')), savedAt: new Date().toISOString() };
  writeFileSync(join(dir, 'build.json'), `${JSON.stringify(info, null, 2)}\n`);
  return key;
}

/**
 * Put the kept build of this rhwp and patch set into vendor/rhwp/pkg: { key, restored } (restored false when pkg
 * already holds it), or null when none is kept. `quick` is happy with a release build, which it prefers.
 */
export function restore(root, profile) {
  const keys = profile === 'quick' ? [wasmKey(root, 'release'), wasmKey(root, 'quick')] : [wasmKey(root, profile)];
  const { pkg, cache } = dirs(root);
  for (const key of keys) {
    const dir = join(cache, key);
    const info = keptInfo(dir);
    if (!info) continue;
    if (sha256(join(dir, 'pkg', 'rhwp_bg.wasm')) !== info.wasmSha256) {
      throw new Error(`.cache/wasm/${key} is damaged (rhwp_bg.wasm does not match build.json): delete that folder`);
    }
    const wasm = join(pkg, 'rhwp_bg.wasm');
    if (existsSync(wasm) && sha256(wasm) === info.wasmSha256) return { key, restored: false };
    rmSync(pkg, { recursive: true, force: true });
    cpSync(join(dir, 'pkg'), pkg, { recursive: true });
    return { key, restored: true };
  }
  return null;
}

/** One line on what vendor/rhwp/pkg holds, found by its rhwp_bg.wasm among the kept builds. */
export function describe(root) {
  const { pkg, cache } = dirs(root);
  const wasm = join(pkg, 'rhwp_bg.wasm');
  if (!existsSync(wasm)) return 'WASM: vendor/rhwp/pkg is missing';
  const sha = sha256(wasm);
  const kept = (existsSync(cache) ? readdirSync(cache) : [])
    .map((key) => ({ key, info: keptInfo(join(cache, key)) }))
    .filter((k) => k.info?.wasmSha256 === sha && PROFILES.includes(k.info.profile));
  if (!kept.length) return 'WASM: vendor/rhwp/pkg was not kept by scripts/wasm-cache.mjs (profile unknown)';
  const now = kept.find((k) => k.key === wasmKey(root, k.info.profile));
  const { key, info } = now ?? kept[0];
  return `WASM: ${info.profile} build for ${now ? 'this rhwp and patch set' : 'another rhwp commit or patch set'} (.cache/wasm/${key})`;
}

if (import.meta.main) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const [command, profile] = process.argv.slice(2);
  try {
    if (command === 'status') {
      console.log(describe(root));
    } else if (command === 'save') {
      console.log(`WASM: kept vendor/rhwp/pkg as .cache/wasm/${save(root, profile)}`);
    } else if (command === 'restore') {
      const r = restore(root, profile);
      if (!r) {
        console.error(`WASM: no ${profile} build of this rhwp and patch set is kept (.cache/wasm/${wasmKey(root, profile)})`);
        process.exit(NOT_KEPT);
      }
      console.log(r.restored ? `WASM: took .cache/wasm/${r.key} into vendor/rhwp/pkg` : `WASM: vendor/rhwp/pkg holds .cache/wasm/${r.key}`);
    } else {
      console.error('usage: node scripts/wasm-cache.mjs status | restore <release|quick> | save <release|quick>');
      process.exit(2);
    }
  } catch (err) {
    console.error(`wasm-cache: ${err.message}`);
    process.exit(1);
  }
}
