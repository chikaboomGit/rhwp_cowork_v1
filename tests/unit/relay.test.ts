// Relay server ("우체부", docs/relay-server.md): wire rules, settings, the .bat launcher, and a real
// relay + host in one process (join, encrypted WebSocket, refusals, resume, misbehaving hosts).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import {
  checkInviteBody,
  checkJoinBody,
  APP_VERSION_RE,
  compareVersions,
  decodeTunnel,
  encodeTunnel,
  fromBase64Url,
  helloText,
  ipAllowed,
  jsonBytes,
  parseCidrList,
  parseJsonObject,
  parsePortRange,
  pickCookie,
  relayRoute,
  roomBase,
  TUN_API,
  TUN_API_RESULT,
  TUN_ASSIGNED,
  TUN_REFUSED,
  TUN_REGISTER,
  TUNNEL_VERSION,
} from '../../packages/protocol/src/index.ts';
import { ClientChannel } from '../../packages/client/src/secure-channel.ts';
import { buildManifest, parseManifest, sha256Hex } from '../../packages/server/src/asset-manifest.ts';
import { startHost, type HostSession } from '../../packages/server/src/index.ts';
import { ManifestSource, manifestUrlOf, type FetchedText } from '../../packages/server/src/manifest-source.ts';
import { parseRelayAddress, RelayLink } from '../../packages/server/src/relay-client.ts';
import { RELAY_FLAGS, electronRefusesArgs, relayConfig, relayFlags, runConfigArguments } from '../../packages/server/src/relay-config.ts';
import { RelayServer, type RelayServerOptions } from '../../packages/server/src/relay-server.ts';
import { TunnelHandshake, type TunnelCipher } from '../../packages/server/src/tunnel-cipher.ts';
import { secureSocket } from './helpers/secure-socket.ts';

const repo = resolve(import.meta.dirname, '../..');
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);
const APP = '0.7.1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, f: () => T | undefined | false | null, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

/** `n` consecutive free ports. */
async function freeRange(n: number): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const base = 20000 + Math.floor(Math.random() * 30000);
    const servers = [];
    let ok = true;
    for (let p = base; p < base + n; p++) {
      const s = netServer();
      const bound = await new Promise<boolean>((r) => {
        s.once('error', () => r(false));
        s.listen(p, '127.0.0.1', () => r(true));
      });
      servers.push(s);
      if (!bound) {
        ok = false;
        break;
      }
    }
    await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r(null)))));
    if (ok) return base;
  }
  throw new Error('no free ports');
}

/** Raw HTTP request (for oversized headers and other things fetch will not send). */
function rawHttp(port: number, text: string): Promise<string> {
  return new Promise((done) => {
    const c = netConnect(port, '127.0.0.1', () => c.write(text));
    let out = '';
    c.on('data', (d) => (out += d.toString('latin1')));
    c.on('close', () => done(out));
    c.on('error', () => done(out));
    setTimeout(() => c.destroy(), 2000);
  });
}

// ------------------------------------------------------------ wire rules

test('relay wire rules: versions, ports, address ranges, routes, schemas', () => {
  assert.equal(compareVersions('0.7.1-dev', '0.7.1'), -1);
  assert.equal(compareVersions('0.7.1', '0.7.1-dev'), 1);
  assert.equal(compareVersions('0.7.2', '0.7.10'), -1);
  assert.equal(compareVersions('0.8.0', '0.7.9'), 1);
  assert.equal(compareVersions('0.7.1', '0.7.1'), 0);
  // test builds since 0.9.6: "-dev-build<YYYYMMDDHHMMSS>", ordered by build time, before the release
  const older = '0.9.6-dev-build20261223053305';
  const newer = '0.9.6-dev-build20261223101500';
  assert.equal(compareVersions(older, newer), -1);
  assert.equal(compareVersions(newer, older), 1);
  assert.equal(compareVersions(newer, newer), 0);
  assert.equal(compareVersions(newer, '0.9.6'), -1);
  assert.equal(compareVersions('0.9.6-dev', older), -1);
  assert.equal(compareVersions(newer, '0.9.5'), 1);
  assert.equal(compareVersions('0.9.7-dev-build20200101000000', newer), 1);
  for (const v of ['0.9.6', '0.9.6-dev', older]) assert.ok(APP_VERSION_RE.test(v), v);
  for (const v of ['0.9.6-dev-build2026122305330', '0.9.6-dev-build', '0.9.6-build20261223053305', '0.9.6-dev-build20261223053305x']) {
    assert.ok(!APP_VERSION_RE.test(v), v);
    assert.throws(() => compareVersions(v, '0.9.6'));
  }

  assert.deepEqual(parsePortRange('7801-7899'), { from: 7801, to: 7899 });
  assert.deepEqual(parsePortRange('7801'), { from: 7801, to: 7801 });
  for (const bad of ['80-90', '7801-7700', '7000-9000', 'x', '7801-70000', '']) assert.equal(parsePortRange(bad), null, bad);

  const cidrs = parseCidrList('10.1.0.0/16, 192.168.5.7')!;
  assert.ok(ipAllowed('10.1.200.3', cidrs) && ipAllowed('::ffff:192.168.5.7', cidrs));
  assert.ok(!ipAllowed('10.2.0.1', cidrs) && !ipAllowed('192.168.5.8', cidrs) && !ipAllowed('fe80::1', cidrs));
  assert.ok(ipAllowed('8.8.8.8', []), 'empty list = no restriction');
  assert.equal(parseCidrList('10.1.0.0/33'), null);
  assert.equal(parseCidrList('10.1.0'), null);

  // 0.9.0: a session's requests go under /s/<room>/, the relay's own files are shared
  const room = '0123456789ab';
  assert.deepEqual(relayRoute('GET', `/s/${room}/j/abcDEF_-12`), { t: 'join-page', room });
  assert.deepEqual(relayRoute('GET', `/s/${room}`), { t: 'join-page', room });
  assert.deepEqual(relayRoute('GET', `/s/${room}/edit/`), { t: 'edit-page', room, file: '' });
  assert.deepEqual(relayRoute('GET', `/s/${room}/api/invite/abc`), { t: 'invite', room, path: '/api/invite/abc' });
  assert.deepEqual(relayRoute('POST', `/s/${room}/api/join`), { t: 'join', room, path: '/api/join' });
  assert.deepEqual(relayRoute('GET', '/edit/assets/a.js'), { t: 'edit', file: 'assets/a.js' });
  assert.deepEqual(relayRoute('GET', '/'), { t: 'download-page' });
  assert.deepEqual(relayRoute('GET', '/join/join.js'), { t: 'join-file', file: 'join.js' });
  for (const [m, p] of [
    ['GET', '/host'],
    ['GET', '/api/admin/state'],
    ['POST', '/api/admin/end'],
    ['GET', '/api/me'],
    ['PUT', '/api/join'],
    ['GET', '/ws'],
    ['DELETE', '/'],
    ['GET', '/etc/passwd'],
    ['GET', '/j/abcDEF_-12'], // links without a room are the old (0.8) shape
    ['POST', '/api/join'],
    ['GET', `/s/${room}/host`],
    ['GET', `/s/${room}/api/admin/state`],
    ['POST', `/s/${room}/api/admin/end`],
    ['GET', `/s/${room}/api/me`],
    ['PUT', `/s/${room}/api/join`],
    ['GET', `/s/${room}/join/join.js`],
    ['GET', '/s/0123456789AB/j/abc'], // rooms are lower-case hex
    ['GET', '/s/0123/j/abc'],
  ]) {
    assert.equal(relayRoute(m!, p!), null, `${m} ${p}`);
  }
  assert.equal(roomBase(`/s/${room}/edit/`), `/s/${room}`);
  assert.equal(roomBase(`/s/${room}`), `/s/${room}`);
  assert.equal(roomBase('/edit/'), '');
  assert.equal(roomBase(`/s/${room}x/edit/`), '');

  assert.deepEqual(checkInviteBody({ status: 'ok', doc: '보고서.hwp', expiresAt: 5, app: true, extra: '<script>' }, false), { status: 'ok', app: false, doc: '보고서.hwp', expiresAt: 5 });
  assert.deepEqual(checkInviteBody({ status: 'invalid-token', app: false }, true), { status: 'invalid-token', app: true });
  assert.equal(checkInviteBody({ status: 'ok', doc: { x: 1 }, expiresAt: 5 }, false), null);
  assert.equal(checkInviteBody({ status: 'hacked' }, false), null);
  assert.equal(checkInviteBody({ status: 'ok', doc: 'x'.repeat(300), expiresAt: 5 }, false), null);
  assert.deepEqual(checkJoinBody({ ok: true, redirect: '/edit/' }, true), { ok: true, redirect: '/edit/' });
  assert.equal(checkJoinBody({ ok: true, redirect: 'http://evil/' }, true), null);
  assert.equal(checkJoinBody({ ok: true, redirect: '/edit/' }, false), null, 'success needs a cookie');
  assert.deepEqual(checkJoinBody({ ok: false, reason: 'expired', more: 1 }, false), { ok: false, reason: 'expired' });

  assert.equal(pickCookie('a=1; rc_sid_0123abcd=AbCdEfGhIjKlMnOpQrStUvWx', 'rc_sid_0123abcd'), 'AbCdEfGhIjKlMnOpQrStUvWx');
  assert.equal(pickCookie('rc_sid_0123abcd=bad value', 'rc_sid_0123abcd'), null);
  assert.equal(pickCookie('rc_sid_ffffffff=AbCdEfGhIjKlMnOpQrStUvWx', 'rc_sid_0123abcd'), null);

  const f = decodeTunnel(encodeTunnel(TUN_API, 0xfffffffe, jsonBytes({ a: 1 })))!;
  assert.equal(f.type, TUN_API);
  assert.equal(f.id, 0xfffffffe);
  assert.deepEqual(parseJsonObject(f.payload), { a: 1 });
  assert.equal(decodeTunnel(new Uint8Array(3)), null);

  assert.deepEqual(parseRelayAddress('10.0.0.5'), { host: '10.0.0.5', port: 7800 });
  assert.deepEqual(parseRelayAddress('http://relay.corp:7810/'), { host: 'relay.corp', port: 7810 });
  for (const bad of ['', 'a b', '10.0.0.5:80', 'x:y', 'user@host']) assert.equal(parseRelayAddress(bad), null, bad);
});

test('relay settings: command line, settings file and the .bat launcher', () => {
  const r = relayConfig(['--relay', '--port', '7810', '--allow-hosts', '10.1.0.0/16']);
  assert.ok(r.ok);
  assert.equal(r.config.port, 7810);
  assert.equal(r.config.sessionPort, 7810, 'sessions share the registration port (0.9.0)');
  assert.equal(r.config.maxSessions, 100);
  assert.equal(r.config.allowHosts.length, 1);
  assert.equal(r.config.policy, 'same');
  const own = relayConfig(['--port', '7800', '--session-port', '7801', '--max-sessions', '300']);
  assert.ok(own.ok);
  assert.equal(own.config.sessionPort, 7801);
  assert.equal(own.config.maxSessions, 300);
  // an old launcher's --ports keeps its firewall opening: its first port takes the sessions
  const old = relayConfig(['--relay', '--port', '7800', '--ports', '7801-7899']);
  assert.ok(old.ok);
  assert.equal(old.config.sessionPort, 7801);
  // the command line wins over the settings file
  const f = relayConfig(['--port', '7900'], { port: 7950, sessionPort: '7951', maxSessionsPerHost: 5, maxSessions: 20 });
  assert.ok(f.ok);
  assert.equal(f.config.port, 7900);
  assert.equal(f.config.sessionPort, 7951);
  assert.equal(f.config.maxSessionsPerHost, 5);
  assert.equal(f.config.maxSessions, 20);
  for (const bad of [['--port', '80'], ['--session-port', '80'], ['--ports', '7900-7800'], ['--max-sessions', '0'], ['--max-sessions', '5000'], ['--port'], ['--allow-clients', 'nope'], ['--version-policy', 'any'], ['--version-policy', 'verified']]) {
    assert.equal(relayConfig(bad).ok, false, bad.join(' '));
  }

  const bat = readFileSync(join(repo, 'packages/desktop/relay/rhwp-cowork-relay.bat'));
  assert.ok(bat.every((b) => b < 0x80), 'the .bat is ASCII (cmd reads the system code page)');
  const text = bat.toString('latin1');
  assert.ok(text.endsWith('\r\n') && !/[^\r]\n/.test(text), 'CRLF line ends');
  // settings live in run_config.ini next to the .bat (user request 2026-12-30); the example is what the .bat used to hold
  const ini = readFileSync(join(repo, 'packages/desktop/relay/run_config.ini.example'));
  assert.ok(ini.every((b) => b < 0x80), 'the example is ASCII (cmd reads the system code page)');
  const iniText = ini.toString('latin1');
  assert.ok(iniText.startsWith(';') && iniText.endsWith('\r\n') && !/[^\r]\n/.test(iniText), 'a comment first, CRLF line ends');
  const run = runConfigArguments(iniText);
  assert.deepEqual(run, { args: ['--relay', '--port=7800', '--max-sessions=100'], key: '', manifestDir: '' });
  const c = relayConfig(run.args);
  assert.ok(c.ok);
  assert.equal(c.config.port, 7800);
  assert.equal(c.config.sessionPort, 7800, 'the launcher keeps everything on 7800');
  assert.equal(c.config.maxSessions, 100);
  // every setting the example names (commented out or not) is one the relay knows, or the .bat's own
  for (const m of iniText.matchAll(/^;?([a-z][a-z-]*)=/gm)) {
    const name = m[1]!;
    if (name === 'vllm-key' || name === 'manifest-dir') continue;
    assert.ok(Object.hasOwn(relayFlags([`--${name}=1`]).values, `--${name}`), name);
  }
  // ...and it names every setting the relay knows (user request 2026-12-30), but the old --ports range
  const named = new Set([...iniText.matchAll(/^;?([a-z][a-z-]*)=/gm)].map((m) => m[1]));
  for (const flag of RELAY_FLAGS) {
    if (flag !== '--ports') assert.ok(named.has(flag.slice(2)), `${flag} in run_config.ini.example`);
  }
  // every value it shows, switched on together, is accepted, and no URL argument stops Windows Electron
  const allRun = runConfigArguments(iniText.replace(/^;([a-z][a-z-]*=)/gm, '$1'));
  const all = relayConfig(allRun.args);
  assert.ok(all.ok, all.ok ? '' : all.error);
  assert.equal(electronRefusesArgs(allRun.args), false);
  assert.equal(allRun.manifestDir, 'manifests');
  // the training record (--train-db) is in the example too: switched on with a model server, it reaches the relay
  const trainRun = runConfigArguments(iniText.replace(/^;(vllm-url|train-db|train-retention-days)=/gm, '$1='));
  const tc = relayConfig(trainRun.args);
  assert.ok(tc.ok && tc.config.train, 'train-db with vllm-url');
  assert.deepEqual(tc.config.train, { path: 'train\\choices.sqlite', retentionDays: 180, maxMb: 2048 });
  assert.deepEqual(runConfigArguments('; c=1\r\n[relay]\r\nPort=7900\r\nempty=\r\nvllm-url=https://h:8000/v1?a=b\r\nvllm-key=k=1\r\nmanifest-dir=D:\\web\\manifests\r\n'), {
    args: ['--relay', '--port=7900', '--vllm-url=https://h:8000/v1?a=b'],
    key: 'k=1',
    manifestDir: 'D:\\web\\manifests',
  });
  // the .bat: reads run_config.ini, starts with 7800 / 100 without one, moves version files (<version>.json) away
  assert.match(text, /^for \/f "usebackq eol=; tokens=1,\* delims==" %%A in \("%~dp0run_config\.ini"\) do \(\r$/m);
  assert.match(text, /^set "RC_ARGS= "--port=7800" "--max-sessions=100""\r$/m);
  assert.match(text, /^for %%D in \(0 1 2 3 4 5 6 7 8 9\) do for %%J in \(%%D\*\.\*\.\*\.json\) do \(\r$/m);
  // builds name the exe after the version (user decision 2026-12-23): the .bat starts the newest rhwp*.exe next to
  // it (last written first, files with the .exe extension only), so an update needs the new exe only
  assert.match(text, /^for \/f "delims=" %%F in \('dir \/b \/a-d \/o-d \/t:w "%~dp0rhwp\*\.exe" 2\^>nul'\) do if not defined RC_EXE if \/i "%%~xF"=="\.exe" set "RC_EXE=%%F"\r$/m);
  assert.match(text, /^start "" "%~dp0%RC_EXE%" --relay%RC_ARGS%\r$/m);
  assert.match(text, /^if defined RC_EXE goto run\r$/m);
});

// --------------------------------------------------------- trust server

test('manifests: build, parse, trust server URL, lookups and the cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-manifest-'));
  try {
    const edit = join(root, 'edit');
    mkdirSync(join(edit, 'assets'), { recursive: true });
    writeFileSync(join(edit, 'index.html'), 'editor');
    writeFileSync(join(edit, 'assets', 'a-1.js'), 'x');
    const m = await buildManifest(APP, { edit, join: join(repo, 'packages/join-page') });
    assert.deepEqual(Object.keys(m.files).sort(), ['edit/assets/a-1.js', 'edit/index.html', 'join/download.html', 'join/download.js', 'join/index.html', 'join/join.css', 'join/join.js']);
    assert.equal(m.files['edit/index.html']!.sha256, sha256Hex(new TextEncoder().encode('editor')));
    assert.deepEqual(parseManifest(JSON.stringify(m), APP), m);
    assert.equal(parseManifest(JSON.stringify(m), '0.7.2'), null, 'another version');
    assert.equal(parseManifest(JSON.stringify({ ...m, files: { 'edit/../x': m.files['edit/index.html'] } })), null);
    assert.equal(parseManifest(JSON.stringify({ ...m, exe: { sha256: 'zz', size: 1 } })), null);

    const trust = { manifestUrl: 'https://otmgt.fss.or.kr/rhwp/manifests', allowHttp: false };
    assert.equal(manifestUrlOf(trust, '0.7.2'), 'https://otmgt.fss.or.kr/rhwp/manifests/0.7.2.json');
    assert.equal(manifestUrlOf(trust, '0.7.2-dev'), 'https://otmgt.fss.or.kr/rhwp/manifests/0.7.2-dev.json');
    assert.equal(manifestUrlOf(trust, '../x'), null);
    assert.equal(manifestUrlOf({ manifestUrl: 'http://x/m/', allowHttp: false }, '0.7.2'), null, 'https only by default');
    assert.equal(manifestUrlOf({ manifestUrl: 'http://x/m/', allowHttp: true }, '0.7.2'), 'http://x/m/0.7.2.json');
    assert.equal(manifestUrlOf({ manifestUrl: '', allowHttp: false }, '0.7.2'), null);

    const served: Record<string, FetchedText | Error> = {};
    const asked: string[] = [];
    const fetchText = async (url: string): Promise<FetchedText> => {
      asked.push(url);
      const v = served[url];
      if (v instanceof Error) throw v;
      return v ?? { status: 404, text: '' };
    };
    const url = (v: string) => `https://otmgt.fss.or.kr/rhwp/manifests/${v}.json`;
    served[url(APP)] = { status: 200, text: JSON.stringify(m) };
    served[url('0.7.3')] = { status: 200, text: JSON.stringify({ ...m, app: '0.7.4' }) };
    served[url('0.7.5')] = new Error('ECONNREFUSED');
    const folder = join(root, 'folder');
    mkdirSync(folder);
    writeFileSync(join(folder, '0.7.5.json'), JSON.stringify({ ...m, app: '0.7.5' }));
    const src = new ManifestSource({ trust, fetchText, cacheDir: join(root, 'cache'), folder });
    const a = await src.get(APP);
    assert.ok(a.ok && a.from === 'trust');
    assert.ok(readFileSync(join(root, 'cache', `${APP}.json`), 'utf8').includes('edit/index.html'), 'kept in the cache');
    // a new source (another run) reads the cache without asking the trust server
    asked.length = 0;
    const again = await new ManifestSource({ trust, fetchText, cacheDir: join(root, 'cache') }).get(APP);
    assert.ok(again.ok && again.from === 'cache');
    assert.equal(asked.length, 0);
    assert.deepEqual(await src.get('0.7.3'), { ok: false, error: 'invalid' }, 'app value must match the version asked');
    assert.deepEqual(await src.get('0.7.9'), { ok: false, error: 'not-found' });
    const offline = await src.get('0.7.5');
    assert.ok(offline.ok && offline.from === 'folder', 'trust server unreachable: the administrator folder');
    // failures are not retried at once
    asked.length = 0;
    await src.get('0.7.9');
    assert.equal(asked.length, 0);
    const tooBig = new ManifestSource({ trust, fetchText: async () => Promise.reject(new Error('too large')) });
    assert.deepEqual(await tooBig.get('0.7.2'), { ok: false, error: 'invalid' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ relay + host

interface Rig {
  relay: RelayServer;
  host: HostSession;
  root: string;
  relayEdit: string;
  /** The relay's port (registration and, 0.9.0, every session). */
  port: number;
  close(): Promise<void>;
}

async function rig(opts: Partial<RelayServerOptions> = {}, hostApp = APP): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-'));
  const relayEdit = join(root, 'relay-editor');
  mkdirSync(join(relayEdit, 'assets'), { recursive: true });
  writeFileSync(join(relayEdit, 'index.html'), '<!doctype html><title>relay editor</title>');
  writeFileSync(join(relayEdit, 'assets', 'app-1.js'), 'console.log("relay")');
  const hostEdit = join(root, 'host-editor');
  mkdirSync(hostEdit);
  writeFileSync(join(hostEdit, 'index.html'), '<!doctype html><title>HOST editor</title>');
  const base = await freeRange(2);
  const relay = new RelayServer({
    port: base,
    bind: '127.0.0.1',
    app: APP,
    roots: { edit: relayEdit, join: join(repo, 'packages/join-page') },
    ...opts,
  });
  await relay.start();
  const docPath = join(root, '보고서.hwp');
  writeFileSync(docPath, HWP);
  const host = await startHost({
    docPath,
    sessionsRoot: join(root, 'sessions'),
    editorDir: hostEdit,
    joinDir: join(repo, 'packages/join-page'),
    port: 0,
    bind: '127.0.0.1',
    appVersion: hostApp,
    relay: `127.0.0.1:${base}`,
  });
  return {
    relay,
    host,
    root,
    relayEdit,
    port: base,
    close: async () => {
      await host.close();
      await relay.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const relayState = (h: HostSession) => h.relay.state() as { status: string; port?: number; room?: string; url?: string; reason?: string; relay?: string };

test('through the relay: join page, join, the relay editor, encrypted WebSocket; nothing else passes', async () => {
  const r = await rig();
  const sockets: WebSocket[] = [];
  try {
    const st = await waitFor('relay connected', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    assert.equal(st.port, r.port, 'sessions share the registration port (0.9.0)');
    assert.match(st.room ?? '', /^[0-9a-f]{12}$/);
    const origin = `http://127.0.0.1:${st.port}`;
    const base = `${origin}/s/${st.room}`;
    const { token, key } = r.host.auth.inviteInfo();
    assert.equal(st.url, `${base}/j/${token}#k=${key}`);
    assert.equal((r.host.http.adminState().relay as { url: string }).url, st.url, 'the share panel sees the relay link');

    let res = await fetch(`${base}/j/${token}?shell=desktop`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.match(await res.text(), /join\.js/);
    res = await fetch(`${base}/api/invite/${token}`);
    assert.deepEqual(await res.json(), { status: 'ok', app: false, doc: '보고서.hwp', expiresAt: r.host.auth.inviteInfo().expiresAt });

    assert.equal((await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token, name: '김민수' }) })).status, 415, 'JSON only');
    res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: '김민수' }) });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    assert.match(setCookie, new RegExp(`^${r.host.http.cookieName}=[A-Za-z0-9_-]+; HttpOnly; SameSite=Strict; Path=/s/${st.room}/$`), 'the cookie stays in its room');
    const cookie = setCookie.split(';')[0]!;
    const p = r.host.auth.all().find((x) => x.name === '김민수')!;
    assert.equal(p.ip, '127.0.0.1');

    // the editor page comes from the relay's own files (never from the host), inside the room
    let moved = await fetch(`${base}/edit/`, { redirect: 'manual' });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get('location'), `/s/${st.room}/`, 'no session: back to the room');
    moved = await fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(moved.headers.get('location'), `/s/${st.room}/edit/`, 'a session goes on to the editor');
    assert.equal((await fetch(`${base}/edit`, { headers: { cookie }, redirect: 'manual' })).headers.get('location'), `/s/${st.room}/edit/`);
    res = await fetch(`${base}/edit/`, { headers: { cookie } });
    assert.match(await res.text(), /relay editor/);
    assert.match(res.headers.get('content-security-policy') ?? '', /wasm-unsafe-eval/);
    // the editor's other files are shared by every room (absolute /edit/...)
    res = await fetch(`${origin}/edit/assets/app-1.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await fetch(`${origin}/edit/`, { redirect: 'manual' })).headers.get('location'), '/', 'the editor page only inside a room');
    assert.equal((await fetch(`${base}/edit/assets/app-1.js`, { headers: { cookie } })).status, 404, 'files are not served under a room');
    assert.equal((await fetch(`${origin}/edit/../../etc/passwd`)).status, 404);
    // a room that does not exist (any more): the link no longer works, nothing reaches a host
    const gone = `${origin}/s/ffffffffffff`;
    assert.deepEqual(await (await fetch(`${gone}/api/invite/${token}`)).json(), { status: 'invalid-token', app: false });
    assert.deepEqual(await (await fetch(`${gone}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: '박지훈' }) })).json(), { ok: false, reason: 'invalid-token' });
    assert.equal(r.host.auth.all().filter((x) => x.name === '박지훈').length, 0);

    // refused without asking the host (admin, host sign-in, other paths and methods, old links)
    const hostPath = `${new URL(r.host.hostUrl).pathname}${new URL(r.host.hostUrl).search}`;
    assert.equal((await fetch(`${origin}${hostPath}`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${base}${hostPath}`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${base}/api/admin/state`, { headers: { 'x-admin-key': r.host.auth.adminKey, cookie } })).status, 404);
    assert.equal((await fetch(`${origin}/api/admin/state`, { headers: { 'x-admin-key': r.host.auth.adminKey, cookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${origin}/j/${token}`)).status, 404, 'links without a room are the 0.8 shape');
    assert.equal((await fetch(`${base}/`, { method: 'PUT' })).status, 405);
    assert.equal((await fetch(`${origin}/download/app`)).status, 404, 'no confirmed exe');
    const version = (await (await fetch(`${origin}/relay/version`)).json()) as { app: string; exe: boolean };
    assert.deepEqual(version, { app: APP, exe: false });
    assert.match(await (await fetch(`${origin}/`)).text(), /download\.js/, 'the download page on the shared port');

    // oversized headers and bodies
    assert.match(await rawHttp(st.port!, `GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20000)}\r\n\r\n`), /^HTTP\/1\.1 431/);
    res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: 'x'.repeat(20000) }) });
    assert.equal(res.status, 413);

    // the encrypted WebSocket through the tunnel
    const wsUrl = `ws://127.0.0.1:${st.port}/s/${st.room}/ws`;
    const good = secureSocket(wsUrl, { cookie, origin }, fromBase64Url(key)!);
    sockets.push(good.ws);
    const welcome = await good.until(() => good.texts.find((m) => m.t === 'welcome'));
    assert.equal(welcome.t, 'welcome');
    await good.until(() => good.frames[0]);
    assert.ok(r.host.hub.isConnected(p.id));
    good.send({ t: 'ping', n: 1 });
    await good.until(() => good.texts.find((m) => m.t === 'pong'));
    assert.deepEqual(good.plain, [], 'nothing in clear after the hello');

    // wrong origin, no cookie, a plain message after the hello, a first message that is not a hello
    const refusedUpgrade = (headers: Record<string, string>) =>
      new Promise<number>((done) => {
        const ws = new WebSocket(wsUrl, { headers });
        ws.on('unexpected-response', (_req, res2) => done(res2.statusCode ?? 0));
        ws.on('error', () => undefined);
      });
    assert.equal(await refusedUpgrade({ cookie, origin: 'http://evil.example' }), 403);
    assert.equal(await refusedUpgrade({ origin }), 401);
    const wrongRoom = (path: string) =>
      new Promise<number>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${st.port}${path}`, { headers: { cookie, origin } });
        ws.on('unexpected-response', (_req, res2) => done(res2.statusCode ?? 0));
        ws.on('error', () => undefined);
      });
    assert.equal(await wrongRoom('/ws'), 404, 'no WebSocket outside a room');
    assert.equal(await wrongRoom('/s/ffffffffffff/ws'), 404);
    const closedWith = (first: (ws: WebSocket) => void) =>
      new Promise<number>((done) => {
        const ws = new WebSocket(wsUrl, { headers: { cookie, origin } });
        sockets.push(ws);
        ws.on('open', () => first(ws));
        ws.on('close', (code) => done(code));
        ws.on('error', () => undefined);
      });
    assert.equal(await closedWith((ws) => ws.send('{"t":"auth"}')), 4400);
    assert.equal(
      await closedWith((ws) => {
        ws.send(helloText(ClientChannel.nonce()));
        setTimeout(() => ws.send('plain text'), 50);
      }),
      4401,
    );
    assert.ok(r.host.hub.isConnected(p.id), 'the real participant stays connected');
  } finally {
    for (const s of sockets) s.terminate();
    await r.close();
  }
});

test('relay: version policy, reconnect to the same room, sessions side by side on one port, grace period, full', async () => {
  // a host of another version is refused with the relay's version (update hint)
  const other = await rig({}, '0.7.0');
  try {
    const st = await waitFor('refused', () => (relayState(other.host).status === 'refused' ? relayState(other.host) : undefined));
    assert.equal(st.reason, 'version');
    assert.equal(st.relay, APP);
  } finally {
    await other.close();
  }

  // the grace period outlasts the host's first retry (1 s)
  const r = await rig({ graceMs: 2500, maxSessions: 2, registerPerMinute: 60 }); // every host here is 127.0.0.1
  const hosts: HostSession[] = [];
  const another = async (name: string) => {
    const docPath = join(r.root, `${name}.hwp`);
    writeFileSync(docPath, HWP);
    const h = await startHost({
      docPath,
      sessionsRoot: join(r.root, `sessions-${name}`),
      editorDir: r.relayEdit,
      joinDir: join(repo, 'packages/join-page'),
      port: 0,
      bind: '127.0.0.1',
      appVersion: APP,
      relay: `127.0.0.1:${r.port}`,
    });
    hosts.push(h);
    return h;
  };
  const joinRoom = async (base: string, h: HostSession, name: string) => {
    const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: h.auth.inviteInfo().token, name }) });
    assert.equal(res.status, 200, name);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  };
  try {
    const st = await waitFor('connected', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    // the tunnel drops: the host comes back in the same room (links stay valid)
    assert.ok(r.relay.disconnectHost(st.room!));
    await waitFor('retrying', () => relayState(r.host).status !== 'connected');
    const back = await waitFor('back', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    assert.equal(back.room, st.room);
    assert.equal(back.url, st.url);

    // a second session on the same port, in its own room; each room reaches only its own host
    const second = await another('두번째');
    const st2 = await waitFor('second connected', () => (relayState(second).status === 'connected' ? relayState(second) : undefined));
    assert.equal(st2.port, st.port, 'one port for both sessions');
    assert.notEqual(st2.room, st.room);
    const origin = `http://127.0.0.1:${r.port}`;
    const base1 = `${origin}/s/${st.room}`;
    const base2 = `${origin}/s/${st2.room}`;
    assert.equal(((await (await fetch(`${base2}/api/invite/${second.auth.inviteInfo().token}`)).json()) as { doc: string }).doc, '두번째.hwp');
    assert.equal(((await (await fetch(`${base1}/api/invite/${second.auth.inviteInfo().token}`)).json()) as { status: string }).status, 'invalid-token', "another room's token is not this room's");
    const c1 = await joinRoom(base1, r.host, '김민수');
    const c2 = await joinRoom(base2, second, '김민수');
    assert.equal(r.host.auth.all().filter((x) => x.name === '김민수').length, 1);
    assert.equal(second.auth.all().filter((x) => x.name === '김민수').length, 1);
    // a cookie of one room does not open the other (other name, other path)
    assert.equal((await fetch(`${base2}/edit/`, { headers: { cookie: c1 }, redirect: 'manual' })).status, 302);
    assert.equal((await fetch(`${base2}/edit/`, { headers: { cookie: c2 } })).status, 200);
    const upgradeWith = (base: string, cookie: string) =>
      new Promise<number>((done) => {
        const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, { headers: { cookie, origin } });
        ws.on('unexpected-response', (_q, res2) => done(res2.statusCode ?? 0));
        ws.on('upgrade', () => {
          done(101);
          ws.terminate();
        });
        ws.on('error', () => undefined);
      });
    assert.equal(await upgradeWith(base2, c1), 401, "room 1's cookie in room 2");
    assert.equal(await upgradeWith(base2, c2), 101);
    assert.equal(r.relay.list().length, 2);

    // --max-sessions 2: a third session waits ("full")
    const third = await another('세번째');
    await waitFor('full', () => relayState(third).reason === 'full');

    // the first host stops: during the grace period its room answers 503, then the room is gone;
    // the other room goes on
    r.host.relay.disconnect();
    await waitFor('host away', () => r.relay.list().some((x) => x.room === st.room && !x.connected));
    assert.equal((await fetch(`${base1}/api/invite/x`)).status, 503, 'host away during the grace period');
    await waitFor('room closed', () => !r.relay.list().some((x) => x.room === st.room));
    assert.deepEqual(await (await fetch(`${base1}/api/invite/${r.host.auth.inviteInfo().token}`)).json(), { status: 'invalid-token', app: false });
    assert.equal((await fetch(`${base2}/edit/`, { headers: { cookie: c2 } })).status, 200);
    // the waiting host gets the free place
    await waitFor('third connected', () => relayState(third).status === 'connected', 15_000);
    assert.equal(r.relay.list().length, 2);
  } finally {
    for (const h of hosts) await h.close();
    await r.close();
  }
});

test('relay --session-port: rooms on their own port, registration only on the first', async () => {
  const r = await rig({ sessionPort: 0 }); // 0: any free port, of its own
  try {
    const st = await waitFor('connected', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    const sessionPort = r.relay.sessionPort;
    assert.ok(sessionPort !== r.port && sessionPort > 0);
    assert.equal(st.port, sessionPort, 'links name the session port');
    const { token } = r.host.auth.inviteInfo();
    assert.equal((await fetch(`http://127.0.0.1:${sessionPort}/s/${st.room}/api/invite/${token}`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${r.port}/s/${st.room}/api/invite/${token}`)).status, 404, 'no rooms on the registration port');
    const tunnelThere = await new Promise<number>((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${sessionPort}/tunnel`);
      ws.on('unexpected-response', (_q, res) => done(res.statusCode ?? 0));
      ws.on('open', () => {
        done(101);
        ws.terminate();
      });
      ws.on('error', () => undefined);
    });
    assert.equal(tunnelThere, 404, 'hosts register only on --port');
    assert.equal((await fetch(`http://127.0.0.1:${sessionPort}/relay/version`)).status, 200);
  } finally {
    await r.close();
  }
});

test('relay: a misbehaving host is cut off and blocked; the exe is offered only when confirmed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-bad-'));
  const exe = join(root, 'rhwp-cowork.exe');
  writeFileSync(exe, 'MZ fake exe');
  const exeHash = { sha256: sha256Hex(new Uint8Array(readFileSync(exe))), size: readFileSync(exe).length };
  const m = { app: APP, files: { 'edit/index.html': { sha256: '0'.repeat(64), size: 1 } }, exe: exeHash };
  const source = new ManifestSource({
    trust: { manifestUrl: 'https://trust.example/m/', allowHttp: false },
    fetchText: async () => ({ status: 200, text: JSON.stringify(m) }),
  });
  const base = await freeRange(2);
  const relayLines: string[] = [];
  const opts = {
    port: base,
    bind: '127.0.0.1',
    app: APP,
    roots: { edit: root, join: join(repo, 'packages/join-page') },
    exePath: exe,
    source,
    maxAutoDownloads: 1,
    log: (l: string) => void relayLines.push(l),
  };
  const relay = new RelayServer(opts);
  await relay.start();
  try {
    await waitFor('exe confirmed', () => relay.exeState === 'verified');
    const v = (await (await fetch(`http://127.0.0.1:${base}/relay/version`)).json()) as { exe: boolean };
    assert.equal(v.exe, true);
    const dl = await fetch(`http://127.0.0.1:${base}/relay/app`);
    assert.equal(await dl.text(), 'MZ fake exe');
    assert.ok(relayLines.some((l) => l === `download app 127.0.0.1 (${exeHash.size} B)`), 'downloads are logged');
    // programs updating by themselves share a few slots; a person is not held up by them
    const getApp = async (query: string): Promise<Response> => {
      // the address is free for its next download a moment after the last byte
      for (let i = 0; ; i++) {
        const r = await fetch(`http://127.0.0.1:${base}/relay/app${query}`);
        if (r.status !== 429 || i > 50) return r;
        await new Promise((ok) => setTimeout(ok, 10));
      }
    };
    for (let i = 0; i < 2; i++) assert.equal(await (await getApp('?auto=1')).text(), 'MZ fake exe', 'the slot is given back');
    assert.ok(relayLines.some((l) => l.endsWith(' B, automatic)')));
    opts.maxAutoDownloads = 0;
    const full = await getApp('?auto=1');
    assert.equal(full.status, 503);
    assert.equal(full.headers.get('retry-after'), '300');
    assert.equal(await (await getApp('')).text(), 'MZ fake exe');

    // a host of tunnel version 1 (plain registration) is told to update
    const old = new WebSocket(`ws://127.0.0.1:${base}/tunnel`);
    await new Promise((ok) => old.on('open', ok));
    old.send(encodeTunnel(TUN_REGISTER, 0, jsonBytes({ v: 1, app: APP, cookie: 'rc_sid_0123abcd' })));
    const oldAnswer = await new Promise<Uint8Array>((ok) => old.once('message', (d) => ok(new Uint8Array(d as Buffer))));
    const refusedOld = decodeTunnel(oldAnswer)!;
    assert.equal(refusedOld.type, TUN_REFUSED);
    assert.deepEqual(parseJsonObject(refusedOld.payload), { reason: 'version', relay: APP });

    // a fake host (after the key exchange) answers the invite call outside the schema
    const tunnel = new WebSocket(`ws://127.0.0.1:${base}/tunnel`);
    await new Promise((ok) => tunnel.on('open', ok));
    const hs = new TunnelHandshake('host');
    tunnel.send(hs.hello);
    let keys: TunnelCipher | null = null;
    let room = '';
    tunnel.on('message', (data) => {
      const bytes = new Uint8Array(data as Buffer);
      if (!keys) {
        keys = hs.finish(bytes)!;
        tunnel.send(keys.seal(encodeTunnel(TUN_REGISTER, 0, jsonBytes({ v: TUNNEL_VERSION, app: APP, cookie: 'rc_sid_0123abcd' }))));
        return;
      }
      const f = decodeTunnel(keys.open(bytes))!;
      if (f.type === TUN_ASSIGNED) room = (parseJsonObject(f.payload) as { room: string }).room;
      if (f.type === TUN_API) tunnel.send(keys.seal(encodeTunnel(TUN_API_RESULT, f.id, jsonBytes({ status: 200, body: { status: 'ok', doc: '<img src=x onerror=alert(1)>'.repeat(20), expiresAt: 1 } }))));
    });
    const tunnelClosed = new Promise((ok) => tunnel.on('close', ok));
    await waitFor('assigned', () => room);
    const res = await fetch(`http://127.0.0.1:${base}/s/${room}/api/invite/abc`);
    assert.equal(res.status, 502);
    await tunnelClosed;
    assert.deepEqual(relay.list(), [], 'the session is ended');
    assert.ok(relay.banned('127.0.0.1'), 'the host address is blocked');
    const again = new WebSocket(`ws://127.0.0.1:${base}/tunnel`);
    const code = await new Promise<number>((done) => {
      again.on('unexpected-response', (_q, r2) => done(r2.statusCode ?? 0));
      again.on('error', () => undefined);
    });
    assert.equal(code, 403);
  } finally {
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }

  // an exe that differs from the trust server's hash is never offered
  const root2 = mkdtempSync(join(tmpdir(), 'cowork-relay-exe-'));
  const exe2 = join(root2, 'rhwp-cowork.exe');
  writeFileSync(exe2, 'MZ tampered');
  const base2 = await freeRange(2);
  const relay2 = new RelayServer({
    port: base2,
    bind: '127.0.0.1',
    app: APP,
    roots: { edit: root2, join: join(repo, 'packages/join-page') },
    exePath: exe2,
    source,
  });
  await relay2.start();
  try {
    await waitFor('exe checked', () => relay2.exeState === 'mismatch');
    assert.equal((await fetch(`http://127.0.0.1:${base2}/relay/app`)).status, 404);
  } finally {
    await relay2.close();
    rmSync(root2, { recursive: true, force: true });
  }
});

test('relay: the trust server wins over a cached list of the same version; an unconfirmed exe is asked again (0.9.4)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-recheck-'));
  const exe = join(root, 'rhwp-cowork.exe');
  writeFileSync(exe, 'MZ rebuilt exe');
  const hashOf = (s: string) => ({ sha256: sha256Hex(new TextEncoder().encode(s)), size: Buffer.byteLength(s) });
  const files = { 'edit/index.html': { sha256: '0'.repeat(64), size: 1 } };
  const morning = { app: APP, files, exe: hashOf('MZ morning exe') };
  const rebuilt = { app: APP, files, exe: hashOf('MZ rebuilt exe') };
  const cacheDir = join(root, 'relay-manifests');
  mkdirSync(cacheDir);
  writeFileSync(join(cacheDir, `${APP}.json`), JSON.stringify(morning));
  let served: object | null = rebuilt;
  const source = () =>
    new ManifestSource({
      trust: { manifestUrl: 'https://trust.example/m/', allowHttp: false },
      fetchText: async () => (served ? { status: 200, text: JSON.stringify(served) } : { status: 404, text: '' }),
      cacheDir,
      retryMs: 0,
    });
  const run = async (check: (relay: RelayServer) => Promise<void>) => {
    const relay = new RelayServer({ port: await freeRange(2), bind: '127.0.0.1', app: APP, roots: { edit: root, join: join(repo, 'packages/join-page') }, exePath: exe, source: source(), exeRecheckMs: 20 });
    await relay.start();
    try {
      await check(relay);
    } finally {
      await relay.close();
    }
  };
  try {
    // the same version built again: the trust server's new list replaces the cached morning one
    await run(async (relay) => {
      await waitFor('exe confirmed', () => relay.exeState === 'verified');
      assert.equal(JSON.parse(readFileSync(join(cacheDir, `${APP}.json`), 'utf8')).exe.sha256, rebuilt.exe.sha256, 'the cache is renewed');
    });
    // a wrong list on the trust server: not offered, and asked again until it is fixed (no restart)
    served = morning;
    await run(async (relay) => {
      await waitFor('exe differs', () => relay.exeState === 'mismatch');
      served = rebuilt;
      await waitFor('exe confirmed after the fix', () => relay.exeState === 'verified');
    });
    // the trust server away: the cached list stands in
    served = null;
    await run(async (relay) => {
      await waitFor('exe confirmed from the cache', () => relay.exeState === 'verified');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('relay port: the download page for people without the program (0.8.2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-dl-'));
  const relays: RelayServer[] = [];
  const start = async (extra: Partial<RelayServerOptions> = {}) => {
    const roots = { edit: root, join: join(repo, 'packages/join-page') };
    const base = await freeRange(2);
    const lines: string[] = [];
    const relay = new RelayServer({ port: base, bind: '127.0.0.1', app: APP, roots, manifest: await buildManifest(APP, roots), log: (l) => lines.push(l), ...extra });
    relays.push(relay);
    await relay.start();
    return { url: `http://127.0.0.1:${base}`, lines };
  };
  try {
    writeFileSync(join(root, 'index.html'), 'editor');
    const { url } = await start();
    for (const path of ['/', '/index.html', '/download']) {
      const r = await fetch(url + path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/);
      const html = await r.text();
      assert.ok(html.includes('전용 프로그램 받기') && html.includes('href="/relay/app"') && html.includes('/join/download.js'), path);
      assert.ok(!html.includes('세션') && !html.includes('127.0.0.1'), 'nothing about sessions or hosts');
    }
    // 0.9.0: the join page's files are shared by every room on this port; the editor page lives in rooms
    for (const path of ['/join/join.css', '/join/download.js', '/join/join.js']) assert.equal((await fetch(url + path)).status, 200, path);
    for (const path of ['/j/abc', '/join/nothing.js', '/ws']) assert.equal((await fetch(url + path)).status, 404, path);
    assert.equal((await fetch(`${url}/edit/index.html`, { redirect: 'manual' })).status, 302);
    // not confirmed by a trust server: the page says so (exe false), the exe is not given
    assert.deepEqual(await (await fetch(`${url}/relay/version`)).json(), { app: APP, exe: false });
    assert.equal((await fetch(`${url}/relay/app`)).status, 404);

    // only addresses that may join or register get the page and the exe
    const closed = await start({ allowClients: parseCidrList('10.0.0.0/8')!, allowHosts: parseCidrList('10.1.0.0/16')! });
    assert.equal((await fetch(`${closed.url}/`)).status, 403);
    assert.equal((await fetch(`${closed.url}/relay/app`)).status, 403);
    assert.equal((await fetch(`${closed.url}/relay/version`)).status, 200, 'the version stays public (update checks)');
    const hostsOnly = await start({ allowClients: parseCidrList('10.0.0.0/8')!, allowHosts: parseCidrList('127.0.0.1')! });
    assert.equal((await fetch(`${hostsOnly.url}/`)).status, 200, 'a host address may get it too');
  } finally {
    for (const r of relays) await r.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('relay refuses to start when its own files differ from its hash list', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-files-'));
  try {
    writeFileSync(join(root, 'index.html'), 'editor');
    const m = await buildManifest(APP, { edit: root, join: join(repo, 'packages/join-page') });
    writeFileSync(join(root, 'index.html'), 'editor (changed)');
    const base = await freeRange(2);
    const relay = new RelayServer({ port: base, bind: '127.0.0.1', app: APP, roots: { edit: root, join: join(repo, 'packages/join-page') }, manifest: m });
    await assert.rejects(relay.start(), /손상/);
    await relay.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('relay link: the default address is only offered to the share panel, never connected to by itself', () => {
  const link = new RelayLink({ app: APP, http: {} as never, suggest: 'otmgt.fss.or.kr' });
  assert.deepEqual(link.state(), { status: 'off', app: APP, suggest: 'otmgt.fss.or.kr' });
  const none = new RelayLink({ app: APP, http: {} as never });
  assert.deepEqual(none.state(), { status: 'off', app: APP });
  assert.deepEqual(parseRelayAddress('otmgt.fss.or.kr'), { host: 'otmgt.fss.or.kr', port: 7800 });
});
