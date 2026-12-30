// Desktop updates from a relay (packages/desktop/src/updater.ts, docs/relay-server.md): download, hash check
// against the trust server, where the file goes, reuse, starting the new exe, the first-run notice.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../packages/server/src/asset-manifest.ts';
import { ManifestSource } from '../../packages/server/src/manifest-source.ts';
import { signManifest, updateKeyOf } from '../../packages/server/src/update-signature.ts';
import {
  afterUpdatePid,
  cancelDownloads,
  checkAuto,
  compareWithRelay,
  confirmStart,
  firstRunNotice,
  isSkipped,
  launchUpdate,
  MAX_TRIES,
  nextCheckMs,
  noteTry,
  prepareUpdate,
  readState,
  readyUpdate,
  relayVersionOf,
  skip,
  takesByItself,
  waitForExit,
  type Fetch,
  type SpawnedProcess,
  type UpdaterDeps,
  updatesByItself,
  worthAsking,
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

// ---------------------------------------------------------------- automatic (0.9.6)

const PEM = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const KEYS = [updateKeyOf(PEM)];
const bytesOf = (version: string) => new TextEncoder().encode(`MZ program ${version}`);
const listOf = (app: string, bytes = bytesOf) => ({ app, files: { 'edit/index.html': { sha256: '0'.repeat(64), size: 1 } }, exe: { sha256: sha256Hex(bytes(app)), size: bytes(app).length } });

/** A relay and a trust server that can change while the test runs. No keys = as shipped: the certificate decides. */
function world(keys: string[] = [], manifestUrl = 'https://trust.example/m/') {
  const version = '0.7.2';
  const root = mkdtempSync(join(tmpdir(), 'cowork-auto-'));
  const exeDir = join(root, 'program');
  const downloads = join(root, 'downloads');
  mkdirSync(exeDir);
  mkdirSync(downloads);
  const w = {
    root,
    exeDir,
    relay: { up: true, version, exe: true, bytes: bytesOf(version), status: 200 },
    trust: { up: true, missing: false, sign: (keys.length ? 'good' : 'none') as 'good' | 'none' | 'other', bytesOf },
    asked: [] as string[],
    gate: null as Promise<void> | null,
    deps: null as unknown as UpdaterDeps,
    exe: (v: string) => join(exeDir, `rhwp-cowork-${v}.exe`),
    /** The same PC with the program started again as `current`. */
    restart(current: string): UpdaterDeps {
      const source = new ManifestSource({
        trust: { manifestUrl, allowHttp: true },
        cacheDir: join(root, 'cache'),
        folder: join(exeDir, 'manifests'),
        retryMs: 0,
        fetchText: async (url) => {
          if (!w.trust.up) throw new Error('net::ERR_CERT_DATE_INVALID');
          if (w.trust.missing) return { status: 404, text: '' };
          const m = listOf(/([^/]+)\.json$/.exec(url)![1]!, w.trust.bytesOf);
          const pem = w.trust.sign === 'good' ? PEM : (generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string);
          return { status: 200, text: JSON.stringify(w.trust.sign === 'none' ? m : { ...m, sig: signManifest(m, pem) }) };
        },
      });
      w.deps = { current, exePath: w.exe(current), exeDir, downloadsDir: downloads, stateFile: join(root, 'update.json'), source, updateKeys: keys, fetch };
      return w.deps;
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
  const fetch: Fetch = async (url) => {
    if (!w.relay.up) throw new Error('ECONNREFUSED');
    if (url.endsWith('/relay/version')) return { status: 200, body: stream(new TextEncoder().encode(JSON.stringify({ app: w.relay.version, exe: w.relay.exe }))) };
    w.asked.push(url);
    if (w.gate) await w.gate;
    return w.relay.status === 200 ? { status: 200, body: stream(w.relay.bytes) } : { status: w.relay.status, body: null };
  };
  w.restart('0.7.1');
  return w;
}

const RELAY = 'http://relay:7800';

test('automatic update: what is taken without asking', () => {
  assert.equal(takesByItself('0.9.6', '0.9.7'), true);
  assert.equal(takesByItself('0.9.6-dev-build20261230104549', '0.9.6'), true, 'a test build goes on to the release');
  assert.equal(takesByItself('0.9.6', '0.9.7-dev-build20270105090000'), false, 'a release only offers test builds');
  assert.equal(takesByItself('0.9.6-dev-build20261230133339', '0.9.6-dev-build20261230150000'), true, 'a test build takes the next one, no settings file needed');
  assert.equal(takesByItself('0.9.6-dev-build20261230133339', '0.9.6-dev-build20261230132702'), false);
  assert.equal(takesByItself('0.9.6', '0.9.7-dev-build20270105090000', true), true);
  assert.equal(takesByItself('0.9.6', '0.9.6'), false);
  assert.equal(takesByItself('0.9.7', '0.9.6'), false, 'never back to an older version');
  assert.equal(takesByItself('0.9.6', '../x'), false);
});

test('automatic update: fetched once, ready at the next start when the trust server says so again', async () => {
  const w = world();
  try {
    assert.equal(updatesByItself(w.deps), true, 'no key needed');
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'ready', version: '0.7.2', path: w.exe('0.7.2') });
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'ready', version: '0.7.2', path: w.exe('0.7.2') });
    assert.equal(w.asked.length, 1, 'not fetched twice');

    const ready = { version: '0.7.2', path: w.exe('0.7.2'), stuck: false };
    assert.deepEqual(await readyUpdate(w.restart('0.7.1')), ready);
    // the server does not answer (or its certificate is not trusted): this version opens, the file stays for later
    w.trust.up = false;
    assert.equal(await readyUpdate(w.restart('0.7.1')), null, 'the list kept on this PC does not count');
    w.trust.up = true;
    assert.deepEqual(await readyUpdate(w.restart('0.7.1')), ready);
    // taken back by the administrator, or uploaded again for another build
    w.trust.missing = true;
    assert.equal(await readyUpdate(w.restart('0.7.1')), null);
    w.trust.missing = false;
    w.trust.bytesOf = (v) => new TextEncoder().encode(`MZ another ${v}`);
    assert.equal(await readyUpdate(w.restart('0.7.1')), null);
    w.trust.bytesOf = bytesOf;
    // the new version never came up twice
    noteTry(w.deps.stateFile);
    noteTry(w.deps.stateFile);
    assert.equal((await readyUpdate(w.restart('0.7.1')))?.stuck, true);
    // a file changed on the disk is never started
    writeFileSync(w.exe('0.7.2'), 'MZ something else');
    assert.equal(await readyUpdate(w.restart('0.7.1')), null);
  } finally {
    w.close();
  }
});

test('automatic update: only a list straight from the trust server over https counts', async () => {
  const w = world();
  try {
    // lists somebody put on this PC: next to the exe, and where the trust server's answers are kept
    for (const dir of [join(w.exeDir, 'manifests'), join(w.root, 'cache')]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '0.7.2.json'), JSON.stringify(listOf('0.7.2')));
    }
    w.trust.up = false;
    const r = await checkAuto(w.deps, RELAY);
    assert.deepEqual(r, { t: 'failed', version: '0.7.2', error: 'unverifiable' });
    assert.ok(nextCheckMs(r, () => 1) <= 60 * 60_000, 'looked at again within the hour');
    assert.deepEqual(await prepareUpdate(w.deps, RELAY, '0.7.2'), { ok: false, error: 'unverifiable' }, 'nor when a person asks');
    assert.deepEqual(w.asked, [], 'not even downloaded');
    w.trust.up = true;
    assert.equal((await checkAuto(w.deps, RELAY)).t, 'ready');
  } finally {
    w.close();
  }
  // "manifestAllowHttp" with an http:// address: nobody's certificate, so a person has to ask
  const h = world([], 'http://trust.example/m/');
  try {
    assert.equal(updatesByItself(h.deps), false);
    assert.equal(updatesByItself({ ...h.deps, updateKeys: KEYS }), true, 'a signature needs no certificate');
    assert.equal(updatesByItself({ ...h.deps, source: null }), false);
    assert.deepEqual(await checkAuto(h.deps, RELAY), { t: 'current' });
    assert.equal((await prepareUpdate(h.deps, RELAY, '0.7.2')).ok, true);
    assert.equal(await readyUpdate(h.restart('0.7.1')), null);
  } finally {
    h.close();
  }
});

test('automatic update with update keys: ready offline at the next start, confirmed by the new version', async () => {
  const w = world(KEYS);
  try {
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'ready', version: '0.7.2', path: w.exe('0.7.2') });
    assert.deepEqual(w.asked, [`${RELAY}/relay/app?auto=1`], 'marked, so that the relay can hold it back');
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'ready', version: '0.7.2', path: w.exe('0.7.2') });
    assert.equal(w.asked.length, 1, 'not fetched twice');

    // the next start of the old exe, with no server in reach
    w.relay.up = w.trust.up = false;
    let deps = w.restart('0.7.1');
    assert.deepEqual(await readyUpdate(deps), { version: '0.7.2', path: w.exe('0.7.2'), stuck: false });
    assert.equal(await readyUpdate({ ...deps, exeDir: w.root }), null, 'a copy in another folder keeps its own settings');
    assert.equal(await readyUpdate({ ...deps, updateKeys: [updateKeyOf(generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)] }), null, 'the kept list is checked again');
    noteTry(deps.stateFile);
    noteTry(deps.stateFile);
    assert.equal(MAX_TRIES, 2);
    assert.equal((await readyUpdate(deps))?.stuck, true, 'the new version never came up: this one opens');

    deps = w.restart('0.7.2');
    confirmStart(deps.stateFile, '0.7.2');
    assert.equal(await readyUpdate(deps), null, 'the new version has nothing to hand over to');
    assert.equal(readState(deps.stateFile).tries, 0);
    // a file changed on the disk is never started
    writeFileSync(w.exe('0.7.2'), 'MZ something else');
    assert.equal(await readyUpdate(w.restart('0.7.1')), null);
  } finally {
    w.close();
  }
});

test('automatic update with update keys: nothing without the build PC’s signature', async () => {
  for (const sign of ['none', 'other'] as const) {
    const w = world(KEYS);
    try {
      w.trust.sign = sign;
      assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'failed', version: '0.7.2', error: 'signature' });
      assert.deepEqual(await prepareUpdate(w.deps, RELAY, '0.7.2'), { ok: false, error: 'signature' }, 'nor when a person asks');
      assert.deepEqual(w.asked, [], 'not even downloaded');
      // uploaded again with its signature: the unsigned list kept earlier does not stand in the way
      w.trust.sign = 'good';
      assert.equal((await checkAuto(w.deps, RELAY)).t, 'ready');
    } finally {
      w.close();
    }
  }
});

test('automatic update: relay and folder states, when to look again', async () => {
  const w = world();
  try {
    assert.deepEqual(await checkAuto(w.deps, null), { t: 'offline' });
    w.relay.up = false;
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'offline' });
    w.relay.up = true;
    w.relay.exe = false;
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'not-offered', version: '0.7.2' });
    w.relay.exe = true;
    w.relay.status = 503;
    const busy = await checkAuto(w.deps, RELAY);
    assert.deepEqual(busy, { t: 'failed', version: '0.7.2', error: 'busy' });
    assert.ok(nextCheckMs(busy, () => 0) >= 3 * 60_000 && nextCheckMs(busy, () => 1) <= 10 * 60_000);
    assert.ok(nextCheckMs({ t: 'current' }, () => 0) >= 4 * 60 * 60_000);
    // an exe that does not match: thrown away, and not fetched again for a day
    w.relay.status = 200;
    w.relay.bytes = new TextEncoder().encode('MZ program 0.0.0');
    const before = w.asked.length;
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'failed', version: '0.7.2', error: 'hash' });
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'failed', version: '0.7.2', error: 'hash' });
    assert.equal(w.asked.length, before + 1);
    assert.deepEqual(readdirSync(w.exeDir), []);
    w.relay.bytes = bytesOf('0.7.2');
    assert.equal((await checkAuto({ ...w.deps, now: () => Date.now() + 25 * 60 * 60_000 }, RELAY)).t, 'ready');
    // test builds
    w.relay.version = '0.7.3-dev-build20270105090000';
    w.relay.bytes = bytesOf(w.relay.version);
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'current' });
    assert.equal((await checkAuto(w.deps, RELAY, true)).t, 'ready');
  } finally {
    w.close();
  }
});

test('automatic update: a newer version is known before its download, so that a person can be asked first', async () => {
  const w = world();
  try {
    const heard: Array<[string, number]> = [];
    const onFound = (v: string) => heard.push([v, w.asked.length]);
    const r = await checkAuto(w.deps, RELAY, false, onFound);
    assert.deepEqual(heard, [['0.7.2', 0]], 'before the exe is asked for');
    assert.equal(worthAsking(r), true);
    // nothing newer, not offered, or refused: nobody is asked
    assert.equal(worthAsking(await checkAuto(w.restart('0.7.2'), RELAY, false, onFound)), false);
    w.restart('0.7.1');
    w.relay.exe = false;
    assert.equal(worthAsking(await checkAuto(w.deps, RELAY, false, onFound)), false);
    w.relay.version = '0.7.3-dev-build20270105090000';
    w.relay.exe = true;
    assert.equal(worthAsking(await checkAuto(w.deps, RELAY, false, onFound)), false, 'a test build');
    assert.equal(heard.length, 1);
    for (const error of ['busy', 'download'] as const) assert.equal(worthAsking({ t: 'failed', version: '0.7.2', error }), true, error);
    for (const error of ['hash', 'signature', 'unverifiable', 'not-writable'] as const) assert.equal(worthAsking({ t: 'failed', version: '0.7.2', error }), false, error);
  } finally {
    w.close();
  }
});

test('automatic update: a folder that cannot be written is left to the question', { skip: process.getuid?.() === 0 }, async () => {
  const w = world();
  try {
    chmodSync(w.exeDir, 0o555);
    assert.deepEqual(await checkAuto(w.deps, RELAY), { t: 'failed', version: '0.7.2', error: 'not-writable' });
    assert.deepEqual(w.asked, []);
  } finally {
    chmodSync(w.exeDir, 0o755);
    w.close();
  }
});

test('downloads: one at a time, cut off cleanly, leftovers and superseded versions removed', async () => {
  const w = world();
  try {
    // a person asks while the automatic download runs: the same download serves both
    let open!: () => void;
    w.gate = new Promise((r) => (open = r));
    const auto = checkAuto(w.deps, RELAY);
    await new Promise((r) => setTimeout(r, 20));
    const asked = prepareUpdate(w.deps, RELAY, '0.7.2');
    open();
    w.gate = null;
    assert.equal((await auto).t, 'ready');
    assert.equal((await asked).ok, true);
    assert.equal(w.asked.length, 1);

    // 0.7.3 comes before 0.7.2 was ever started: 0.7.2's file goes
    w.relay.version = '0.7.3';
    w.relay.bytes = bytesOf('0.7.3');
    assert.equal((await checkAuto(w.deps, RELAY)).t, 'ready');
    assert.deepEqual(readdirSync(w.exeDir), ['rhwp-cowork-0.7.3.exe']);

    // 0.7.3 ran here (the user's program now): it stays when 0.7.4 comes
    confirmStart(w.deps.stateFile, '0.7.3');
    w.relay.version = '0.7.4';
    w.relay.bytes = bytesOf('0.7.4');
    const old = join(w.exeDir, 'rhwp-cowork-0.7.0.exe.0a1b2c3d.part');
    const mine = join(w.exeDir, 'my.exe.part');
    for (const p of [old, mine]) {
      writeFileSync(p, 'half');
      utimesSync(p, new Date(Date.now() - 2 * 60 * 60_000), new Date(Date.now() - 2 * 60 * 60_000));
    }
    assert.equal((await checkAuto(w.deps, RELAY)).t, 'ready');
    assert.deepEqual(readdirSync(w.exeDir).sort(), ['my.exe.part', 'rhwp-cowork-0.7.3.exe', 'rhwp-cowork-0.7.4.exe']);

    // the program ends in the middle of a download
    w.relay.version = '0.7.5';
    let more!: ReadableStreamDefaultController<Uint8Array>;
    const slow: Fetch = async (url) =>
      url.includes('/relay/app') ? { status: 200, body: new ReadableStream({ start: (c) => void ((more = c), c.enqueue(bytesOf('0.7.5').subarray(0, 4))) }) } : w.deps.fetch(url, { signal: AbortSignal.timeout(1000) });
    const cut = checkAuto({ ...w.deps, fetch: slow }, RELAY);
    while (!readdirSync(w.exeDir).some((f) => f.startsWith('rhwp-cowork-0.7.5'))) await new Promise((r) => setTimeout(r, 5));
    cancelDownloads();
    assert.ok(!readdirSync(w.exeDir).some((f) => f.includes('0.7.5')), 'no half file next to the exe');
    more.enqueue(new Uint8Array(1));
    assert.deepEqual(await cut, { t: 'failed', version: '0.7.5', error: 'download' });
  } finally {
    w.close();
  }
});
