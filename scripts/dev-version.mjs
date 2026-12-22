// `--release` prints the release version itself (packages/desktop/package.json), for the build scripts.
// Version stamped into development exes (build-exe.sh --dev, build-exe.ps1 -Dev / -DevWasm):
// "<next version>-dev-build<YYYYMMDDHHMMSS>" (the build PC's local time; user decision 2026-12-23), so a test
// build is never mistaken for a release and every test build has its own version (and trust server file).
//   - packages/desktop/package.json already released (tag v<version> exists): next patch, e.g. 0.7.0 -> 0.7.1-dev-build…
//   - not tagged yet (a release commit being tested):                           that version, e.g. 0.7.1 -> 0.7.1-dev-build…
// The package.json files are not changed; the build passes the result to electron-builder
// (-c.extraMetadata.version), which is what app.getVersion() reports.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'packages/desktop/package.json'), 'utf8'));
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
if (!m) throw new Error(`packages/desktop/package.json: expected x.y.z, found ${version}`);

if (process.argv.includes('--release')) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

let tags = null; // null: git or its tags are not available
try {
  tags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
} catch {}

// without tags assume the version is released: the dev build then reads as the next one
const released = !tags?.length || tags.includes(`v${version}`);
const base = released ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : version;
const now = new Date();
const two = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
process.stdout.write(`${base}-dev-build${stamp}\n`);
