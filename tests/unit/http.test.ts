import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { secureSocket } from './helpers/secure-socket.ts';
import {
  AUTH_TEXT,
  AUTHOR_COLORS,
  CLOSE_BAD_KEY,
  decodeFrame,
  fromBase64Url,
  helloText,
  KIND_BINARY,
  KIND_TEXT,
  parseHello,
  type ServerMsg,
} from '../../packages/protocol/src/index.ts';
import { safeJoin, parseCookies } from '../../packages/server/src/http.ts';
import { isPrivateIPv4, listLanAddresses } from '../../packages/server/src/lan.ts';
import { startHost } from '../../packages/server/src/index.ts';

const repo = resolve(import.meta.dirname, '../..');
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);

test('join page and download page are plain ES5 (Internet Explorer 11)', () => {
  for (const file of ['join.js', 'download.js']) {
  const src = readFileSync(join(repo, 'packages/join-page', file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  for (const [re, what] of [
    [/=>/, 'arrow function'],
    [/\b(let|const|class)\s/, 'let/const/class'],
    [/`/, 'template literal'],
    [/\.\.\.[A-Za-z_$[]/, 'spread'],
    [/\bfetch\(|\bPromise\.|async\s|await\s/, 'fetch/promise/async'],
    [/\?\.|\?\?/, 'optional chaining / nullish'],
  ] as const) {
    assert.doesNotMatch(src, re, `${file} uses ${what}`);
  }
  }
});

test('path and cookie helpers', () => {
  assert.equal(safeJoin('/srv/edit', '../secret'), null);
  assert.equal(safeJoin('/srv/edit', '%2e%2e/secret'), null);
  assert.equal(safeJoin('/srv/edit', 'assets/a.js'), resolve('/srv/edit/assets/a.js'));
  assert.deepEqual(parseCookies('a=1; rc_sid=x%2By; b'), { a: '1', rc_sid: 'x+y' });
  assert.ok(isPrivateIPv4('192.168.0.3') && isPrivateIPv4('172.20.1.1') && !isPrivateIPv4('8.8.8.8') && !isPrivateIPv4('172.32.0.1'));
  const fake = {
    'vEthernet (WSL)': [{ address: '172.28.0.1', family: 'IPv4', internal: false }],
    이더넷: [{ address: '192.168.10.20', family: 'IPv4', internal: false }],
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  } as unknown as Parameters<typeof listLanAddresses>[0];
  assert.deepEqual(listLanAddresses(fake).map((a) => a.address), ['192.168.10.20', '172.28.0.1']);
});

test('join flow, editor gate, admin API and WebSocket handshake', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-http-'));
  const editorDir = join(root, 'editor');
  mkdirSync(join(editorDir, 'assets'), { recursive: true });
  writeFileSync(join(editorDir, 'index.html'), '<!doctype html><title>editor</title>');
  writeFileSync(join(editorDir, 'assets', 'app-1234.js'), 'console.log(1)');
  const docPath = join(root, '보고서.hwp');
  writeFileSync(docPath, HWP);
  const host = await startHost({
    docPath,
    sessionsRoot: join(root, 'sessions'),
    editorDir,
    joinDir: join(repo, 'packages/join-page'),
    port: 0,
    bind: '127.0.0.1',
  });
  const base = `http://127.0.0.1:${host.port}`;
  const token = host.auth.inviteInfo().token;
  const sockets: WebSocket[] = [];
  try {
    let r = await fetch(`${base}/j/${token}`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.match(await r.text(), /join\.js/);
    assert.equal((await fetch(`${base}/join/join.js`)).status, 200);
    assert.equal((await fetch(`${base}/join/../../package.json`)).status, 404);

    r = await fetch(`${base}/api/invite/${token}`);
    assert.deepEqual(await r.json(), { status: 'ok', doc: '보고서.hwp', expiresAt: host.auth.inviteInfo().expiresAt, app: false });
    assert.equal(((await (await fetch(`${base}/api/invite/nope`)).json()) as { status: string }).status, 'invalid-token');

    r = await fetch(`${base}/edit/`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/');

    r = await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token, name: '김민수' }) });
    assert.equal(r.status, 200);
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.match(cookie, /^rc_sid_[0-9a-f]{8}=/);
    assert.match(r.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
    assert.equal((await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token: 'bad', name: 'x' }) })).status, 403);
    // the colour saved by the join page is used when free
    const wanted = AUTHOR_COLORS.find((c) => !host.auth.all().some((p) => p.color === c))!;
    r = await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token, name: '박지훈', color: wanted }) });
    assert.equal(r.status, 200);
    assert.equal(host.auth.all().find((p) => p.name === '박지훈')!.color, wanted);

    r = await fetch(`${base}/edit/`, { headers: { cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy') ?? '', /wasm-unsafe-eval/);
    r = await fetch(`${base}/edit/assets/app-1234.js`, { headers: { cookie } });
    assert.match(r.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await fetch(`${base}/download/app?t=${token}`)).status, 404);
    assert.equal((await fetch(`${base}/download/app`)).status, 403);

    // admin: the editor cookie is not enough, the host sign-in is
    assert.equal((await fetch(`${base}/api/admin/state`, { headers: { cookie } })).status, 403);
    assert.equal((await fetch(`${base}/host?key=wrong`, { redirect: 'manual' })).status, 403);
    r = await fetch(host.hostUrl, { redirect: 'manual' });
    assert.equal(r.status, 302);
    const hostCookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
    r = await fetch(`${base}/api/admin/state`, { headers: { cookie: hostCookie } });
    const state = (await r.json()) as { ok: boolean; users: Array<{ name: string; role: string }>; invite: { url: string } };
    assert.equal(state.ok, true);
    assert.deepEqual(state.users.map((u) => [u.name, u.role]).sort(), [['김민수', 'editor'], ['박지훈', 'editor'], ['호스트', 'host']]);
    const inviteKey = host.auth.inviteInfo().key;
    assert.match(state.invite.url, new RegExp(`/j/${token}#k=${inviteKey}$`));
    assert.match(host.hostUrl, new RegExp(`#k=${host.auth.hostKey}$`));
    assert.notEqual(inviteKey, host.auth.hostKey);
    r = await fetch(`${base}/api/admin/invite/reissue`, {
      method: 'POST',
      headers: { cookie: hostCookie, 'x-admin-key': host.auth.adminKey, origin: 'http://evil.example' },
      body: '{}',
    });
    assert.equal(r.status, 403, 'cross-origin admin calls are refused');

    // WebSocket: same origin + session cookie
    const wsUrl = `ws://127.0.0.1:${host.port}/ws`;
    const refused = await new Promise<number>((done) => {
      const ws = new WebSocket(wsUrl, { headers: { cookie } });
      ws.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0));
      ws.on('open', () => done(101));
    });
    assert.equal(refused, 403);
    // encrypted: the invite's key opens the session, the welcome and the document arrive sealed
    const key = fromBase64Url(inviteKey)!;
    const good = secureSocket(wsUrl, { cookie, origin: base }, key);
    sockets.push(good.ws);
    const welcome = await good.until(() => good.texts.find((m) => m.t === 'welcome'));
    const doc = await good.until(() => good.frames[0]);
    assert.equal(welcome.t, 'welcome');
    assert.deepEqual(new Uint8Array(decodeFrame(doc).payload), HWP);
    assert.deepEqual(good.plain, [], 'nothing but the hello travels in clear');
    good.send({ t: 'ping' });
    await good.until(() => good.texts.find((m) => m.t === 'pong'));

    // a stolen cookie without the key: refused, and the real user stays connected
    const kim = host.auth.all().find((p) => p.name === '김민수')!;
    const thief = secureSocket(wsUrl, { cookie, origin: base }, fromBase64Url(host.auth.hostKey)!);
    sockets.push(thief.ws);
    assert.equal(await thief.closed, CLOSE_BAD_KEY);
    assert.equal(thief.texts.length, 0);
    assert.equal(host.hub.isConnected(kim.id), true);
    good.send({ t: 'ping' });
    const pongs = good.texts.filter((m) => m.t === 'pong').length;
    await good.until(() => (good.texts.filter((m) => m.t === 'pong').length > pongs ? true : undefined));

    // plain JSON instead of the hello is refused too
    const old = new WebSocket(wsUrl, { headers: { cookie, origin: base } });
    sockets.push(old);
    old.on('open', () => old.send(JSON.stringify({ t: 'ping' })));
    assert.equal(await new Promise<number>((done) => old.on('close', (code) => done(code))), 4400);

    // a reissued link brings a new key; those who joined before keep theirs
    host.hub.reissue(60 * 60_000, false);
    assert.notEqual(host.auth.inviteInfo().key, inviteKey);
    assert.equal(host.auth.get(kim.id)!.key, inviteKey);
  } finally {
    for (const s of sockets) s.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('entry approval: joiners wait sealed until the host approves; refused names stay out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-entry-'));
  const editorDir = join(root, 'editor');
  mkdirSync(editorDir, { recursive: true });
  writeFileSync(join(editorDir, 'index.html'), '<!doctype html><title>editor</title>');
  const docPath = join(root, '보고서.hwp');
  writeFileSync(docPath, HWP);
  const host = await startHost({ docPath, sessionsRoot: join(root, 'sessions'), editorDir, joinDir: join(repo, 'packages/join-page'), port: 0, bind: '127.0.0.1', approval: true });
  const base = `http://127.0.0.1:${host.port}`;
  const wsUrl = `ws://127.0.0.1:${host.port}/ws`;
  const { token, key } = host.auth.inviteInfo();
  const sockets: WebSocket[] = [];
  const join_ = async (name: string) => {
    const r = await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token, name }) });
    return { status: r.status, body: (await r.json()) as { ok: boolean; reason?: string }, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]! };
  };
  const admin = async (action: string, body: Record<string, unknown>) =>
    (await (await fetch(`${base}/api/admin/${action}`, { method: 'POST', headers: { 'x-admin-key': host.auth.adminKey }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
  try {
    // the host's editor is told who waits
    const hr = await fetch(host.hostUrl, { redirect: 'manual' });
    const hostCookie = (hr.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hostWs = secureSocket(wsUrl, { cookie: hostCookie, origin: base }, fromBase64Url(host.auth.hostKey)!);
    sockets.push(hostWs.ws);
    await hostWs.until(() => hostWs.texts.find((m) => m.t === 'welcome'));
    const first = await hostWs.until(() => hostWs.texts.find((m) => m.t === 'entryRequests'));
    assert.deepEqual(first, { t: 'entryRequests', approval: true, list: [] });

    const kim = await join_('김민수');
    assert.equal(kim.status, 200);
    const kimWs = secureSocket(wsUrl, { cookie: kim.cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(kimWs.ws);
    await kimWs.until(() => kimWs.texts.find((m) => m.t === 'entry'));
    const asked = await hostWs.until(() => hostWs.texts.find((m) => m.t === 'entryRequests' && m.list.length === 1));
    assert.equal(asked.t === 'entryRequests' && asked.list[0]!.name, '김민수');
    // waiting: no document, no user list, messages ignored, not listed among participants
    kimWs.send({ t: 'ping' });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(kimWs.texts.map((m) => m.t), ['entry']);
    assert.equal(kimWs.frames.length, 0);
    assert.ok(!host.hub.users().some((u) => u.name === '김민수'));

    // approve: the welcome and the document follow on the same connection
    const kimId = host.auth.all().find((p) => p.name === '김민수')!.id;
    assert.equal((await admin('entry/approve', { id: kimId })).ok, true);
    await kimWs.until(() => kimWs.texts.find((m) => m.t === 'welcome'));
    await kimWs.until(() => kimWs.frames[0]);
    assert.ok(host.hub.users().some((u) => u.name === '김민수' && u.connected));
    // the approved name stays; the colour may change
    kimWs.send({ t: 'profile', name: '김팀장' });
    const n = await kimWs.until(() => kimWs.texts.find((m) => m.t === 'notice'));
    assert.match(n.t === 'notice' ? n.text : '', /바꿀 수 없습니다/);
    assert.equal(host.auth.get(kimId)!.name, '김민수');

    // deny: told, closed, and the name cannot ask again
    const lee = await join_('이영희');
    const leeWs = secureSocket(wsUrl, { cookie: lee.cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(leeWs.ws);
    await leeWs.until(() => leeWs.texts.find((m) => m.t === 'entry'));
    const leeId = host.auth.all().find((p) => p.name === '이영희')!.id;
    assert.equal((await admin('entry/deny', { id: leeId })).ok, true);
    const bye = await leeWs.until(() => leeWs.texts.find((m) => m.t === 'bye'));
    assert.deepEqual(bye, { t: 'bye', reason: 'denied' });
    await leeWs.closed;
    assert.deepEqual((await join_('이영희')).body, { ok: false, reason: 'denied' });
    assert.equal(host.auth.get(leeId), undefined);

    // kicked while approval is on: the name stays out too
    assert.equal((await admin('kick', { id: kimId })).ok, true);
    assert.deepEqual((await join_('김민수')).body, { ok: false, reason: 'denied' });

    // approval off: whoever waits comes in, new joiners go straight in
    const park = await join_('박지훈');
    const parkWs = secureSocket(wsUrl, { cookie: park.cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(parkWs.ws);
    await parkWs.until(() => parkWs.texts.find((m) => m.t === 'entry'));
    const st = await admin('entry/mode', { on: false });
    assert.equal(st.approval, false);
    await parkWs.until(() => parkWs.texts.find((m) => m.t === 'welcome'));
    const choi = await join_('최수진');
    const choiWs = secureSocket(wsUrl, { cookie: choi.cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(choiWs.ws);
    await choiWs.until(() => choiWs.texts.find((m) => m.t === 'welcome'));
    assert.ok(!choiWs.texts.some((m) => m.t === 'entry'));
  } finally {
    for (const s of sockets) s.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
