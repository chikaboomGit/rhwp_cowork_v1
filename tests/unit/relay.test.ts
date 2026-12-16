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
import { batArguments, relayConfig } from '../../packages/server/src/relay-config.ts';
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

  assert.deepEqual(parsePortRange('7801-7899'), { from: 7801, to: 7899 });
  assert.deepEqual(parsePortRange('7801'), { from: 7801, to: 7801 });
  for (const bad of ['80-90', '7801-7700', '7000-9000', 'x', '7801-70000', '']) assert.equal(parsePortRange(bad), null, bad);

  const cidrs = parseCidrList('10.1.0.0/16, 192.168.5.7')!;
  assert.ok(ipAllowed('10.1.200.3', cidrs) && ipAllowed('::ffff:192.168.5.7', cidrs));
  assert.ok(!ipAllowed('10.2.0.1', cidrs) && !ipAllowed('192.168.5.8', cidrs) && !ipAllowed('fe80::1', cidrs));
  assert.ok(ipAllowed('8.8.8.8', []), 'empty list = no restriction');
  assert.equal(parseCidrList('10.1.0.0/33'), null);
  assert.equal(parseCidrList('10.1.0'), null);

  assert.deepEqual(relayRoute('GET', '/j/abcDEF_-12'), { t: 'join-page' });
  assert.deepEqual(relayRoute('GET', '/edit/assets/a.js'), { t: 'edit', file: 'assets/a.js' });
  assert.deepEqual(relayRoute('POST', '/api/join'), { t: 'join' });
  for (const [m, p] of [['GET', '/host'], ['GET', '/api/admin/state'], ['POST', '/api/admin/end'], ['GET', '/api/me'], ['PUT', '/api/join'], ['GET', '/ws'], ['DELETE', '/'], ['GET', '/etc/passwd']]) {
    assert.equal(relayRoute(m!, p!), null, `${m} ${p}`);
  }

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
  const r = relayConfig(['--relay', '--port', '7810', '--ports=7811-7812', '--allow-hosts', '10.1.0.0/16']);
  assert.ok(r.ok);
  assert.equal(r.config.port, 7810);
  assert.deepEqual(r.config.ports, { from: 7811, to: 7812 });
  assert.equal(r.config.allowHosts.length, 1);
  assert.equal(r.config.policy, 'same');
  // the command line wins over the settings file
  const f = relayConfig(['--port', '7900'], { port: 7950, ports: '7951-7960', maxSessionsPerHost: 5 });
  assert.ok(f.ok);
  assert.equal(f.config.port, 7900);
  assert.deepEqual(f.config.ports, { from: 7951, to: 7960 });
  assert.equal(f.config.maxSessionsPerHost, 5);
  for (const bad of [['--port', '80'], ['--ports', '7800-7900', '--port', '7850'], ['--port'], ['--allow-clients', 'nope'], ['--version-policy', 'any'], ['--version-policy', 'verified']]) {
    assert.equal(relayConfig(bad).ok, false, bad.join(' '));
  }

  const bat = readFileSync(join(repo, 'packages/desktop/relay/rhwp-cowork-relay.bat'));
  assert.ok(bat.every((b) => b < 0x80), 'the .bat is ASCII (cmd reads the system code page)');
  const text = bat.toString('latin1');
  assert.ok(text.endsWith('\r\n') && !/[^\r]\n/.test(text), 'CRLF line ends');
  const args = batArguments(text)!;
  assert.deepEqual(args.slice(0, 1), ['--relay']);
  const c = relayConfig(args);
  assert.ok(c.ok);
  assert.equal(c.config.port, 7800);
  assert.deepEqual(c.config.ports, { from: 7801, to: 7899 });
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
  ports: { control: number; from: number; to: number };
  close(): Promise<void>;
}

async function rig(opts: Partial<RelayServerOptions> = {}, hostApp = APP, portsCount = 3): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-'));
  const relayEdit = join(root, 'relay-editor');
  mkdirSync(join(relayEdit, 'assets'), { recursive: true });
  writeFileSync(join(relayEdit, 'index.html'), '<!doctype html><title>relay editor</title>');
  writeFileSync(join(relayEdit, 'assets', 'app-1.js'), 'console.log("relay")');
  const hostEdit = join(root, 'host-editor');
  mkdirSync(hostEdit);
  writeFileSync(join(hostEdit, 'index.html'), '<!doctype html><title>HOST editor</title>');
  const base = await freeRange(portsCount + 1);
  const relay = new RelayServer({
    port: base,
    ports: { from: base + 1, to: base + portsCount },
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
    ports: { control: base, from: base + 1, to: base + portsCount },
    close: async () => {
      await host.close();
      await relay.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const relayState = (h: HostSession) => h.relay.state() as { status: string; port?: number; url?: string; reason?: string; relay?: string };

test('through the relay: join page, join, the relay editor, encrypted WebSocket; nothing else passes', async () => {
  const r = await rig();
  const sockets: WebSocket[] = [];
  try {
    const st = await waitFor('relay connected', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    assert.equal(st.port, r.ports.from);
    const base = `http://127.0.0.1:${st.port}`;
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
    assert.match(setCookie, new RegExp(`^${r.host.http.cookieName}=[A-Za-z0-9_-]+; HttpOnly; SameSite=Strict; Path=/$`));
    const cookie = setCookie.split(';')[0]!;
    const p = r.host.auth.all().find((x) => x.name === '김민수')!;
    assert.equal(p.ip, '127.0.0.1');

    // the editor comes from the relay's own files, never from the host
    assert.equal((await fetch(`${base}/edit/`, { redirect: 'manual' })).status, 302);
    res = await fetch(`${base}/edit/`, { headers: { cookie } });
    assert.match(await res.text(), /relay editor/);
    assert.match(res.headers.get('content-security-policy') ?? '', /wasm-unsafe-eval/);
    res = await fetch(`${base}/edit/assets/app-1.js`, { headers: { cookie } });
    assert.match(res.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await fetch(`${base}/edit/../../etc/passwd`, { headers: { cookie } })).status, 404);

    // refused without asking the host (admin, host sign-in, other paths and methods)
    assert.equal((await fetch(`${base}${new URL(r.host.hostUrl).pathname}${new URL(r.host.hostUrl).search}`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${base}/api/admin/state`, { headers: { 'x-admin-key': r.host.auth.adminKey, cookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/`, { method: 'PUT' })).status, 405);
    assert.equal((await fetch(`${base}/download/app`)).status, 404, 'no confirmed exe');
    const version = (await (await fetch(`${base}/relay/version`)).json()) as { app: string; exe: boolean };
    assert.deepEqual(version, { app: APP, exe: false });

    // oversized headers and bodies
    assert.match(await rawHttp(st.port!, `GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20000)}\r\n\r\n`), /^HTTP\/1\.1 431/);
    res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: 'x'.repeat(20000) }) });
    assert.equal(res.status, 413);

    // the encrypted WebSocket through the tunnel
    const wsUrl = `ws://127.0.0.1:${st.port}/ws`;
    const good = secureSocket(wsUrl, { cookie, origin: base }, fromBase64Url(key)!);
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
    assert.equal(await refusedUpgrade({ origin: base }), 401);
    const closedWith = (first: (ws: WebSocket) => void) =>
      new Promise<number>((done) => {
        const ws = new WebSocket(wsUrl, { headers: { cookie, origin: base } });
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

test('relay: version policy, reconnect to the same port, grace period, full', async () => {
  // a host of another version is refused with the relay's version (update hint)
  const other = await rig({}, '0.7.0');
  try {
    const st = await waitFor('refused', () => (relayState(other.host).status === 'refused' ? relayState(other.host) : undefined));
    assert.equal(st.reason, 'version');
    assert.equal(st.relay, APP);
  } finally {
    await other.close();
  }

  const r = await rig({ graceMs: 400 }, APP, 1);
  try {
    const st = await waitFor('connected', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    // the tunnel drops: the host comes back on the same port (links stay valid)
    assert.ok(r.relay.disconnectHost(st.port!));
    await waitFor('retrying', () => relayState(r.host).status !== 'connected');
    const back = await waitFor('back', () => (relayState(r.host).status === 'connected' ? relayState(r.host) : undefined));
    assert.equal(back.port, st.port);

    // only one port: a second host (another session) gets "full"
    const docPath = join(r.root, '두번째.hwp');
    writeFileSync(docPath, HWP);
    const second = await startHost({
      docPath,
      sessionsRoot: join(r.root, 'sessions2'),
      editorDir: r.relayEdit,
      joinDir: join(repo, 'packages/join-page'),
      port: 0,
      bind: '127.0.0.1',
      appVersion: APP,
      relay: `127.0.0.1:${r.ports.control}`,
    });
    try {
      await waitFor('full', () => relayState(second).reason === 'full');
    } finally {
      await second.close();
    }

    // the host stops: after the grace period the port is closed
    r.host.relay.disconnect();
    const base = `http://127.0.0.1:${st.port}`;
    assert.equal((await fetch(`${base}/api/invite/x`)).status, 503, 'host away during the grace period');
    await sleep(700);
    await assert.rejects(fetch(`${base}/`));
    assert.deepEqual(r.relay.list(), []);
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
  const relay = new RelayServer({
    port: base,
    ports: { from: base + 1, to: base + 1 },
    bind: '127.0.0.1',
    app: APP,
    roots: { edit: root, join: join(repo, 'packages/join-page') },
    exePath: exe,
    source,
    log: (l) => relayLines.push(l),
  });
  await relay.start();
  try {
    await waitFor('exe confirmed', () => relay.exeState === 'verified');
    const v = (await (await fetch(`http://127.0.0.1:${base}/relay/version`)).json()) as { exe: boolean };
    assert.equal(v.exe, true);
    const dl = await fetch(`http://127.0.0.1:${base}/relay/app`);
    assert.equal(await dl.text(), 'MZ fake exe');
    assert.ok(relayLines.some((l) => l === `download app 127.0.0.1 (${exeHash.size} B)`), 'downloads are logged');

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
    let port = 0;
    tunnel.on('message', (data) => {
      const bytes = new Uint8Array(data as Buffer);
      if (!keys) {
        keys = hs.finish(bytes)!;
        tunnel.send(keys.seal(encodeTunnel(TUN_REGISTER, 0, jsonBytes({ v: TUNNEL_VERSION, app: APP, cookie: 'rc_sid_0123abcd' }))));
        return;
      }
      const f = decodeTunnel(keys.open(bytes))!;
      if (f.type === TUN_ASSIGNED) port = (parseJsonObject(f.payload) as { port: number }).port;
      if (f.type === TUN_API) tunnel.send(keys.seal(encodeTunnel(TUN_API_RESULT, f.id, jsonBytes({ status: 200, body: { status: 'ok', doc: '<img src=x onerror=alert(1)>'.repeat(20), expiresAt: 1 } }))));
    });
    const tunnelClosed = new Promise((ok) => tunnel.on('close', ok));
    await waitFor('assigned', () => port);
    const res = await fetch(`http://127.0.0.1:${port}/api/invite/abc`);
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
    ports: { from: base2 + 1, to: base2 + 1 },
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

test('relay registration port: the download page for people without the program (0.8.2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-relay-dl-'));
  const relays: RelayServer[] = [];
  const start = async (extra: Partial<RelayServerOptions> = {}) => {
    const roots = { edit: root, join: join(repo, 'packages/join-page') };
    const base = await freeRange(2);
    const lines: string[] = [];
    const relay = new RelayServer({ port: base, ports: { from: base + 1, to: base + 1 }, bind: '127.0.0.1', app: APP, roots, manifest: await buildManifest(APP, roots), log: (l) => lines.push(l), ...extra });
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
    for (const path of ['/join/join.css', '/join/download.js']) assert.equal((await fetch(url + path)).status, 200, path);
    for (const path of ['/join/join.js', '/join/index.html', '/edit/index.html', '/join/../join/join.js', '/j/abc']) assert.equal((await fetch(url + path)).status, 404, path);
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
    const relay = new RelayServer({ port: base, ports: { from: base + 1, to: base + 1 }, bind: '127.0.0.1', app: APP, roots: { edit: root, join: join(repo, 'packages/join-page') }, manifest: m });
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
