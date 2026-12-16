// Desktop updates from a relay (packages/desktop/src/updater.ts, docs/relay-server.md): download, hash check
// against the trust server, where the file goes, reuse, starting the new exe, the first-run notice.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../packages/server/src/asset-manifest.ts';
import { ManifestSource } from '../../packages/server/src/manifest-source.ts';
import {
  afterUpdatePid,
  compareWithRelay,
  firstRunNotice,
  isSkipped,
  launchUpdate,
  prepareUpdate,
  readState,
  relayVersionOf,
  skip,
  waitForExit,
  type Fetch,
  type SpawnedProcess,
  type UpdaterDeps,
} from '../../packages/desktop/src/updater.ts';

const NEW = '0.7.2';
const EXE = new TextEncoder().encode('MZ new version 0.7.2');

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, 5));
      c.enqueue(bytes.subarray(5));
      c.close();
    },
  });
}

function setup(opts: { exe?: Uint8Array; manifestExe?: { sha256: string; size: number } | null; trust?: 'ok' | 'down' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-update-'));
  const exeDir = join(root, 'program');
  const downloads = join(root, 'downloads');
  mkdirSync(exeDir);
  mkdirSync(downloads);
  const served = opts.exe ?? EXE;
  const manifestExe = opts.manifestExe === undefined ? { sha256: sha256Hex(EXE), size: EXE.length } : opts.manifestExe;
  const manifest = { app: NEW, files: { 'edit/index.html': { sha256: '0'.repeat(64), size: 1 } }, ...(manifestExe ? { exe: manifestExe } : {}) };
  let downloadsAsked = 0;
  const fetch: Fetch = async (url) => {
    if (url.endsWith('/relay/app')) {
      downloadsAsked++;
      return { status: 200, body: stream(served) };
    }
    if (url.endsWith('/relay/version')) return { status: 200, body: stream(new TextEncoder().encode(JSON.stringify({ app: NEW, exe: true }))) };
    return { status: 404, body: null };
  };
  const source = new ManifestSource({
    trust: { manifestUrl: 'https://trust.example/m/', allowHttp: false },
    fetchText: async () => {
      if (opts.trust === 'down') throw new Error('ECONNREFUSED');
      return { status: 200, text: JSON.stringify(manifest) };
    },
  });
  const spawned: Array<{ cmd: string; args: string[]; detached: boolean; env: NodeJS.ProcessEnv }> = [];
  const deps: UpdaterDeps = {
    current: '0.7.1',
    exePath: join(exeDir, 'rhwp-cowork.exe'),
    exeDir,
    downloadsDir: downloads,
    stateFile: join(root, 'update.json'),
    source,
    fetch,
    spawn: (cmd, args, o) => {
      spawned.push({ cmd, args, detached: o.detached, env: o.env });
      const handlers: Record<string, (x?: Error) => void> = {};
      const child: SpawnedProcess = {
        once: (ev: string, fn: (x?: Error) => void) => {
          handlers[ev] = fn;
          if (ev === 'spawn') queueMicrotask(() => (existsSync(cmd) ? handlers.spawn?.() : handlers.error?.(new Error('ENOENT'))));
          return child;
        },
        unref: () => undefined,
      } as SpawnedProcess;
      return child;
    },
  };
  return { root, exeDir, downloads, deps, spawned, downloadsAsked: () => downloadsAsked, close: () => rmSync(root, { recursive: true, force: true }) };
}

test('versions and the relay version check', async () => {
  assert.equal(compareWithRelay('0.7.1', '0.7.2'), 'older');
  assert.equal(compareWithRelay('0.7.1-dev', '0.7.1'), 'older');
  assert.equal(compareWithRelay('0.7.2', '0.7.1'), 'newer');
  assert.equal(compareWithRelay('0.7.2', '0.7.2'), 'same');
  const s = setup();
  try {
    assert.deepEqual(await relayVersionOf('http://relay:7801', s.deps.fetch), { app: NEW, exe: true });
    const direct: Fetch = async () => ({ status: 404, body: null });
    assert.equal(await relayVersionOf('http://host:7700', direct), null, 'a direct (P2P) link has no /relay/version');
    const junk: Fetch = async () => ({ status: 200, body: stream(new TextEncoder().encode('{"app":"../x"}')) });
    assert.equal(await relayVersionOf('http://relay:7801', junk), null);
  } finally {
    s.close();
  }
});

test('download, hash check, rhwp-cowork-<version>.exe next to the exe, reuse', async () => {
  const s = setup();
  try {
    const r = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
    assert.deepEqual(r, { ok: true, path: join(s.exeDir, `rhwp-cowork-${NEW}.exe`), reused: false, inDownloads: false });
    assert.deepEqual(new Uint8Array(readFileSync(join(s.exeDir, `rhwp-cowork-${NEW}.exe`))), EXE);
    assert.deepEqual(readdirSync(s.exeDir), [`rhwp-cowork-${NEW}.exe`], 'no .part left');
    assert.equal(readState(s.deps.stateFile).version, NEW);
    // the same version again: no second download
    const again = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
    assert.ok(again.ok && again.reused);
    assert.equal(s.downloadsAsked(), 1);
    // a different file under that name is never overwritten
    writeFileSync(join(s.exeDir, `rhwp-cowork-${NEW}.exe`), 'something else');
    writeFileSync(s.deps.stateFile, '{}');
    const third = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
    assert.ok(third.ok);
    assert.equal(third.path, join(s.exeDir, `rhwp-cowork-${NEW} (2).exe`));
    assert.equal(readFileSync(join(s.exeDir, `rhwp-cowork-${NEW}.exe`), 'utf8'), 'something else');
  } finally {
    s.close();
  }
});

test('an exe folder that cannot be written: the downloads folder', { skip: process.getuid?.() === 0 }, async () => {
  const s = setup();
  try {
    chmodSync(s.exeDir, 0o555);
    const r = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
    assert.ok(r.ok);
    assert.equal(r.path, join(s.downloads, `rhwp-cowork-${NEW}.exe`));
    assert.equal(r.inDownloads, true);
  } finally {
    chmodSync(s.exeDir, 0o755);
    s.close();
  }
});

test('nothing is kept when the file cannot be confirmed', async () => {
  const cases: Array<[string, Parameters<typeof setup>[0], string]> = [
    ['wrong hash', { exe: new TextEncoder().encode('MZ tampered 0.7.2!!') }, 'hash'],
    ['larger than announced', { exe: new Uint8Array(EXE.length + 100) }, 'hash'],
    ['trust server down', { trust: 'down' }, 'unverifiable'],
    ['manifest without an exe hash', { manifestExe: null }, 'unverifiable'],
  ];
  for (const [what, opts, error] of cases) {
    const s = setup(opts);
    try {
      const r = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
      assert.deepEqual(r, { ok: false, error }, what);
      assert.deepEqual(readdirSync(s.exeDir), [], `${what}: no file left`);
      assert.deepEqual(readdirSync(s.downloads), []);
    } finally {
      s.close();
    }
  }
  const s = setup();
  try {
    assert.deepEqual(await prepareUpdate({ ...s.deps, source: null }, 'http://relay:7800', NEW), { ok: false, error: 'unverifiable' }, 'build without a trust server');
    assert.deepEqual(await prepareUpdate(s.deps, 'http://relay:7800', '../../x'), { ok: false, error: 'unverifiable' });
  } finally {
    s.close();
  }
});

test('starting the new version, waiting for the old one, skip and the first-run notice', async () => {
  const s = setup();
  try {
    const r = await prepareUpdate(s.deps, 'http://relay:7800', NEW);
    assert.ok(r.ok);
    const link = 'http://10.0.0.5:7801/j/abcdefgh?shell=desktop#k=' + 'A'.repeat(43);
    process.env.PORTABLE_EXECUTABLE_FILE = 'C:\\old\\rhwp-cowork.exe';
    assert.equal(await launchUpdate(s.deps, r.path, [link, '--after-update', '77'], 4242), true);
    delete process.env.PORTABLE_EXECUTABLE_FILE;
    assert.equal(s.spawned.length, 1);
    assert.equal(s.spawned[0]!.cmd, r.path);
    assert.deepEqual(s.spawned[0]!.args, ['--after-update', '4242', link], 'same arguments, one --after-update, the link last');
    // Electron (Windows) ends an exe at once when anything follows a URL-like argument
    assert.equal(await launchUpdate(s.deps, r.path, ['http://10.0.0.5:7801/j/x', '--relay-x', 'C:\\d\\a.hwp', 'http://other'], 1), true);
    assert.deepEqual(s.spawned[1]!.args, ['--after-update', '1', '--relay-x', 'C:\\d\\a.hwp', 'http://10.0.0.5:7801/j/x']);
    assert.equal(s.spawned[0]!.detached, true);
    assert.equal(s.spawned[0]!.env.PORTABLE_EXECUTABLE_FILE, undefined, 'the new launcher sets its own');
    assert.equal(await launchUpdate(s.deps, join(s.root, 'missing.exe'), [], 1), false, 'failed start: the old program keeps running');
    assert.equal(await launchUpdate({ spawn: undefined }, r.path, [], 1), false);

    assert.equal(afterUpdatePid(['x', '--after-update', '4242']), 4242);
    assert.equal(afterUpdatePid(['--after-update', 'x']), null);
    let checks = 0;
    await waitForExit(1, () => ++checks < 3, 5000, 1);
    assert.equal(checks, 3);
    const t0 = Date.now();
    await waitForExit(1, () => true, 50, 5);
    assert.ok(Date.now() - t0 < 1000, 'gives up after the timeout');

    let now = 1_000_000;
    const clock = { stateFile: s.deps.stateFile, now: () => now };
    assert.equal(isSkipped(clock, NEW), false);
    skip(clock, NEW);
    assert.equal(isSkipped(clock, NEW), true);
    now += 25 * 60 * 60_000;
    assert.equal(isSkipped(clock, NEW), false, 'asked again after a day');

    // first start of the new version: shown once
    assert.deepEqual(firstRunNotice(s.deps.stateFile, NEW, r.path), { previous: s.deps.exePath, newFile: r.path });
    assert.equal(firstRunNotice(s.deps.stateFile, NEW, r.path), null);
    assert.equal(firstRunNotice(s.deps.stateFile, '0.7.1', s.deps.exePath), null, 'the old version says nothing');
  } finally {
    s.close();
  }
});
