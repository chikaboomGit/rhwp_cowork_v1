// Autocomplete through the relay (docs/autocomplete.md): relay settings, the model server gateway
// against a fake vLLM (streaming, key, cancel, timeout, limits, what is logged), and the whole way
// editor -> host hub -> relay tunnel -> model server and back, with cancellation reaching the model.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as netConnect, createServer as netServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { COMPLETE_MAX_PREFIX, CURSOR_MARK, fromBase64Url, type ServerMsg } from '../../packages/protocol/src/index.ts';
import { startHost } from '../../packages/server/src/index.ts';
import { LlmGateway, llmBaseUrl, type LlmFetch, type LogLevel } from '../../packages/server/src/llm-gateway.ts';
import { createLogFile } from '../../packages/server/src/log-file.ts';
import { batArguments, electronRefusesArgs, relayConfig, urlLikeArg } from '../../packages/server/src/relay-config.ts';
import { RelayServer } from '../../packages/server/src/relay-server.ts';
import { secureSocket } from './helpers/secure-socket.ts';

const repo = resolve(import.meta.dirname, '../..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KEY = 'sk-test-0123456789';
const MODEL = 'google/gemma-3-12b-it';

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
      const sv = netServer();
      const bound = await new Promise<boolean>((r) => {
        sv.once('error', () => r(false));
        sv.listen(p, '127.0.0.1', () => r(true));
      });
      servers.push(sv);
      if (!bound) {
        ok = false;
        break;
      }
    }
    await Promise.all(servers.map((sv) => new Promise((r) => sv.close(() => r(null)))));
    if (ok) return base;
  }
  throw new Error('no free ports');
}

/** `p`, or a failure naming `what` after `ms`. */
function within<T>(what: string, p: Promise<T>, ms = 5000): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, fail) => (t = setTimeout(() => fail(new Error(`timeout: ${what}`)), ms)))]).finally(() => clearTimeout(t));
}

/** A vLLM stand-in: /v1/models and a streamed /v1/chat/completions. */
async function fakeVllm() {
  const st = {
    mode: 'normal' as 'normal' | 'hang' | 'error',
    /** When set, requests without "Bearer <requireKey>" get 401 (a server that needs a key). */
    requireKey: '',
    pieces: ['회의', ' 결과를', ' 보고드립니다.'],
    bodies: [] as Array<Record<string, unknown>>,
    auth: [] as string[],
    closed: 0,
    open: 0,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    st.auth.push(String(req.headers.authorization ?? ''));
    if (st.requireKey && req.headers.authorization !== `Bearer ${st.requireKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      return;
    }
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      st.bodies.push(JSON.parse(body));
      if (st.mode === 'error') {
        res.writeHead(500).end('boom');
        return;
      }
      st.open++;
      res.on('close', () => {
        st.open--;
        if (!res.writableFinished) st.closed++; // the client went away before the end
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      let i = 0;
      const next = () => {
        if (res.destroyed) return;
        if (st.mode === 'hang' && i === 1) return; // one piece, then nothing
        if (i < st.pieces.length) {
          ev({ choices: [{ index: 0, delta: { content: st.pieces[i++] } }] });
          setTimeout(next, 20);
          return;
        }
        ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      };
      next();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { st, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/**
 * WebSocket message payloads in one direction of a recorded connection (after the HTTP upgrade),
 * unmasked: a client's frames are XOR-masked, which hides text from a plain byte search.
 */
function wsPayloads(stream: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let i = stream.indexOf('\r\n\r\n') + 4;
  while (i > 3 && i + 2 <= stream.length) {
    let len = stream[i + 1]! & 0x7f;
    const masked = (stream[i + 1]! & 0x80) !== 0;
    let at = i + 2;
    if (len === 126) (len = stream.readUInt16BE(at)), (at += 2);
    else if (len === 127) (len = Number(stream.readBigUInt64BE(at))), (at += 8);
    const mask = masked ? stream.subarray(at, at + 4) : null;
    if (masked) at += 4;
    if (at + len > stream.length) break;
    const p = Buffer.from(stream.subarray(at, at + len));
    if (mask) for (let k = 0; k < p.length; k++) p[k]! ^= mask[k & 3]!;
    out.push(p);
    i = at + len;
  }
  return out;
}

/** A TCP proxy in front of `port` that keeps every byte passing (an eavesdropper on the tunnel). */
async function tap(port: number) {
  const up: Buffer[] = [];
  const down: Buffer[] = [];
  const server = netServer((c) => {
    const relay = netConnect(port, '127.0.0.1');
    c.on('data', (d) => (up.push(d), relay.write(d)));
    relay.on('data', (d) => (down.push(d), c.write(d)));
    c.on('close', () => relay.destroy());
    relay.on('close', () => c.destroy());
    c.on('error', () => relay.destroy());
    relay.on('error', () => c.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    /** Everything seen, raw and as unmasked WebSocket payloads. */
    bytes: () => Buffer.concat([...up, ...down, ...wsPayloads(Buffer.concat(up)), ...wsPayloads(Buffer.concat(down))]),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const nodeFetch: LlmFetch = (url, init) => fetch(url, init);

function collect(g: LlmGateway, host: string, ctx: unknown) {
  const out = { text: '', end: null as null | { ok: boolean; reason?: string } };
  const cancel = g.complete(host, ctx, (t) => (out.text += t), (ok, reason) => (out.end = { ok, ...(reason ? { reason } : {}) }));
  return { out, cancel };
}

test('relay settings: model server, key from the command line or the environment, logging', () => {
  assert.equal(llmBaseUrl('http://10.0.0.5:8000'), 'http://10.0.0.5:8000/v1');
  assert.equal(llmBaseUrl('http://10.0.0.5:8000/v1/'), 'http://10.0.0.5:8000/v1');
  assert.equal(llmBaseUrl('https://llm.corp/proxy'), 'https://llm.corp/proxy/v1');
  for (const bad of ['ftp://x', 'x', 'http://u:p@h:1', 'http://h/?a=1']) assert.equal(llmBaseUrl(bad), null, bad);

  const r = relayConfig(['--relay', '--vllm-url=http://10.0.0.5:8000', '--vllm-key', KEY, '--vllm-model', MODEL, '--vllm-timeout=5', '--relay-log-level', 'debug', '--relay-log-file', 'logs/relay.log']);
  assert.ok(r.ok);
  assert.deepEqual(r.config.llm, { url: 'http://10.0.0.5:8000', key: KEY, model: MODEL, timeoutMs: 5000, maxConcurrency: 8, maxPerHost: 4 });
  assert.equal(r.config.logLevel, 'debug');
  assert.equal(r.config.logFile, 'logs/relay.log');

  const env = relayConfig(['--vllm-url', 'http://h:8000'], { vllmModel: 'm', logLevel: 'error' }, { RHWP_VLLM_KEY: 'from-env' });
  assert.ok(env.ok);
  assert.equal(env.config.llm?.key, 'from-env');
  assert.equal(env.config.llm?.model, 'm');
  assert.equal(env.config.logLevel, 'error');
  const fileKey = relayConfig(['--vllm-url', 'http://h:8000'], { vllmKey: 'ignored' });
  assert.ok(fileKey.ok && fileKey.config.llm?.key === undefined, 'no key from the settings file');
  const none = relayConfig([]);
  assert.ok(none.ok && none.config.llm === undefined && none.config.logLevel === 'info' && none.config.logFile === '');

  for (const bad of [
    ['--vllm-url', 'ftp://h'],
    ['--vllm-url', 'http://h', '--vllm-timeout', '0'],
    ['--vllm-url', 'http://h', '--vllm-max-concurrency', '100'],
    ['--vllm-key', 'k'],
    ['--relay-log-level', 'verbose'],
    ['--vllm-url'],
  ]) {
    assert.equal(relayConfig(bad).ok, false, bad.join(' '));
  }
  // the 0.8.0/0.8.1-dev names were Chromium's own switches too: refused with the new name
  for (const old of [['--log-level', 'debug'], ['--log-file=relay.log']]) {
    const o = relayConfig(old);
    assert.ok(!o.ok && o.error.includes('--relay-log-'), old.join(' '));
  }

  // the launcher still starts with plain --relay settings and stays ASCII
  const bat = readFileSync(join(repo, 'packages/desktop/relay/rhwp-cowork-relay.bat'));
  assert.ok(bat.every((b) => b < 0x80));
  const c = relayConfig(batArguments(bat.toString('latin1'))!);
  assert.ok(c.ok && c.config.llm === undefined);
  // URLs are written with "=" wherever an administrator copies a command line from
  for (const f of ['packages/desktop/relay/rhwp-cowork-relay.bat', 'docs/사용설명서.md', 'docs/relay-server.md', 'docs/autocomplete.md', 'CLAUDE.md']) {
    assert.doesNotMatch(readFileSync(join(repo, f), 'utf8'), /--(vllm|manifest)-url\s+[^\s`|]*:/, f);
  }
});

// 0.8.1-dev report (2026-12-16): with a key the relay exe "did not start at all" (no process, no log,
// no dialog). Not the key: Windows Electron ends the exe before any JavaScript when an argument
// follows a URL-like one (`--vllm-url https://h:8443 --vllm-key k`); with no key the URL was last.
test('relay with a model server key: Electron argument rule, settings, start and model check', async () => {
  // what wine showed for the packaged 0.8.0-dev exe (exit code 255 = refused by Electron)
  for (const a of ['https://haiigw01.fss.or.kr:8443', 'http://x', 'host.example:8443', 'rhwp-cowork://j/x']) assert.ok(urlLikeArg(a), a);
  for (const a of ['--vllm-url=https://h:8443', 'C:\\logs\\r.log', 'abc123', '7801-7899', 'gemma-4-31b-it', '::1', '10.0.0.5']) assert.ok(!urlLikeArg(a), a);
  const reported = ['--relay', '--port', '7800', '--ports', '7801-7899', '--vllm-url', 'https://haiigw01.fss.or.kr:8443', '--vllm-model', 'gemma-4-31b-it', '--vllm-key', 'abc123'];
  assert.ok(electronRefusesArgs(reported), 'the reported command line never reaches our code');
  assert.ok(!electronRefusesArgs(reported.slice(0, 7)), 'the URL last (no key, no model): starts');
  assert.ok(electronRefusesArgs(['--relay', '--vllm-url', 'https://h:8443', '--relay-log-level', 'debug']));
  const fixed = ['--relay', '--port', '7800', '--ports', '7801-7899', '--vllm-url=https://haiigw01.fss.or.kr:8443', '--vllm-model', 'gemma-4-31b-it', '--vllm-key', 'abc123', '--relay-log-level', 'debug'];
  assert.ok(!electronRefusesArgs(fixed));

  // the settings with a key, from the command line and from the environment
  const r = relayConfig(fixed);
  assert.ok(r.ok);
  assert.deepEqual(r.config.llm, { url: 'https://haiigw01.fss.or.kr:8443', key: 'abc123', model: 'gemma-4-31b-it', timeoutMs: 8000, maxConcurrency: 8, maxPerHost: 4 });
  const envKey = relayConfig(fixed.filter((a, i) => a !== '--vllm-key' && fixed[i - 1] !== '--vllm-key'), {}, { RHWP_VLLM_KEY: 'abc123' });
  assert.ok(envKey.ok && envKey.config.llm?.key === 'abc123');

  // and the relay starts with that key: the model check sends it, the relay answers
  const v = await fakeVllm();
  v.st.requireKey = 'abc123';
  const root = mkdtempSync(join(tmpdir(), 'cowork-key-'));
  const logPath = join(root, 'relay.log');
  const llog = createLogFile(logPath, { level: 'debug' });
  const base = await freeRange(2);
  const c = relayConfig(['--relay', '--port', String(base), `--ports=${base + 1}-${base + 1}`, '--bind', '127.0.0.1', `--vllm-url=${v.url}`, '--vllm-model', MODEL, '--relay-log-level', 'debug'], {}, { RHWP_VLLM_KEY: 'abc123' });
  assert.ok(c.ok && c.config.llm);
  const g = new LlmGateway(c.config.llm, nodeFetch, llog);
  const relay = new RelayServer({ port: c.config.port, ports: c.config.ports, bind: c.config.bind, app: '0.8.2', roots: { edit: root, join: join(repo, 'packages/join-page') }, llm: g, log: (l) => llog('info', l) });
  try {
    await within('relay start', relay.start());
    const check = await within('model check', g.check());
    assert.ok(check.ok, check.detail);
    assert.equal(v.st.auth.at(-1), 'Bearer abc123');
    const ver = await fetch(`http://127.0.0.1:${base}/relay/version`);
    assert.equal(ver.status, 200);
    // a wrong key is reported, not fatal
    const bad = new LlmGateway({ ...c.config.llm, key: 'wrong' }, nodeFetch, llog);
    const b = await bad.check();
    assert.ok(!b.ok && b.detail.includes('401'));
    const text = readFileSync(logPath, 'utf8');
    assert.ok(text.includes('llm check') && !text.includes('abc123') && !text.includes('wrong'), 'the log has no key');
  } finally {
    await relay.close();
    await v.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('log file: levels, rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-log-'));
  try {
    const path = join(dir, 'sub', 'relay.log');
    const log = createLogFile(path, { level: 'info', maxBytes: 200, keep: 2 });
    log('debug', 'not written');
    for (let i = 0; i < 12; i++) log('info', `line ${i} ${'x'.repeat(20)}`);
    log('error', 'last');
    const cur = readFileSync(path, 'utf8');
    assert.match(cur, /ERROR last\n$/);
    assert.ok(!cur.includes('not written'));
    assert.ok(readFileSync(`${path}.1`, 'utf8').includes('INFO  line'));
    assert.ok(readFileSync(`${path}.2`, 'utf8').length > 0);
    assert.throws(() => readFileSync(`${path}.3`), 'only `keep` old files');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model server gateway: stream, key, cancel, timeout, limits; the log has no text and no key', async () => {
  const v = await fakeVllm();
  const lines: Array<[LogLevel, string]> = [];
  try {
    const g = new LlmGateway({ url: v.url, key: KEY, maxConcurrency: 2, maxPerHost: 1, timeoutMs: 400 }, nodeFetch, (l, s) => lines.push([l, s]));
    assert.deepEqual(await g.check().then((r) => r.ok), true);
    assert.equal(g.modelName, MODEL, 'the first listed model');

    const ctx = { prefix: '2026년 정기 회의', suffix: '' };
    const a = collect(g, 'port 7801', ctx);
    await waitFor('stream end', () => a.out.end);
    assert.deepEqual(a.out.end, { ok: true });
    assert.equal(a.out.text, '회의 결과를 보고드립니다.');
    const body = v.st.bodies.at(-1)!;
    assert.equal(body.model, MODEL);
    assert.equal(body.stream, true);
    const prompt = (body.messages as Array<{ role: string; content: string }>)[0]!;
    assert.equal(prompt.role, 'user');
    assert.ok(prompt.content.endsWith(`2026년 정기 회의${CURSOR_MARK}`));
    assert.ok(v.st.auth.every((h) => h === `Bearer ${KEY}`), 'the key goes to the model server');

    // cancel: the model server sees the connection go
    v.st.mode = 'hang';
    const b = collect(g, 'port 7801', ctx);
    await waitFor('first piece', () => b.out.text);
    b.cancel();
    await waitFor('upstream closed', () => v.st.closed === 1);
    await sleep(50);
    assert.equal(b.out.end, null, 'no end after cancel');

    // one at a time per host, a few overall
    const c1 = collect(g, 'port 7801', ctx);
    const c2 = collect(g, 'port 7801', ctx);
    await waitFor('busy', () => c2.out.end);
    assert.deepEqual(c2.out.end, { ok: false, reason: 'busy' });
    // ... and the hanging one times out
    await waitFor('timeout', () => c1.out.end, 3000);
    assert.deepEqual(c1.out.end, { ok: false, reason: 'timeout' });

    const big = collect(g, 'port 7802', { prefix: 'x'.repeat(COMPLETE_MAX_PREFIX + 1), suffix: '' });
    await waitFor('bad request', () => big.out.end);
    assert.deepEqual(big.out.end, { ok: false, reason: 'bad-request' });
    v.st.mode = 'error';
    const e = collect(g, 'port 7802', ctx);
    await waitFor('error', () => e.out.end);
    assert.deepEqual(e.out.end, { ok: false, reason: 'error' });

    assert.match(g.summary()!, /4 request\(s\): ok 1, cancelled 1, timeout 1, error 1; refused busy 1/);
    assert.equal(g.summary(), null);
    const all = lines.map(([, s]) => s).join('\n');
    assert.ok(!all.includes(KEY) && !all.includes('회의') && !all.includes('보고'), `no key or text in the log:\n${all}`);
    assert.ok(lines.some(([l, s]) => l === 'error' && /timeout/.test(s)));
    assert.ok(lines.some(([l, s]) => l === 'debug' && /: ok, prefix 11, suffix 0, first \d+ ms/.test(s)));
  } finally {
    await v.close();
  }
});

test('autocomplete end to end: editor -> host -> relay -> model server; cancel reaches the model; the tunnel is not readable', async () => {
  const v = await fakeVllm();
  const root = mkdtempSync(join(tmpdir(), 'cowork-ac-'));
  const relayLog: string[] = [];
  const g = new LlmGateway({ url: v.url, model: MODEL, timeoutMs: 5000 }, nodeFetch, (_l, s) => relayLog.push(s));
  const relayBase = await freeRange(2);
  const relay = new RelayServer({
    port: relayBase,
    ports: { from: relayBase + 1, to: relayBase + 1 },
    bind: '127.0.0.1',
    app: '0.8.0',
    roots: { edit: join(root, 'edit'), join: join(repo, 'packages/join-page') },
    llm: g,
  });
  let host: Awaited<ReturnType<typeof startHost>> | null = null;
  let wire: Awaited<ReturnType<typeof tap>> | null = null;
  const sockets: Array<{ ws: { terminate(): void } }> = [];
  try {
    mkdirSync(join(root, 'edit'));
    writeFileSync(join(root, 'edit', 'index.html'), 'x');
    await relay.start();
    const docPath = join(root, '보고서.hwp');
    writeFileSync(docPath, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5]));
    host = await startHost({ docPath, sessionsRoot: join(root, 'sessions'), editorDir: join(root, 'edit'), joinDir: join(repo, 'packages/join-page'), port: 0, bind: '127.0.0.1', appVersion: '0.8.0' });
    const h = host;

    // a participant on the direct link (the relay is only the host's way to the model)
    const base = `http://127.0.0.1:${h.port}`;
    const { token, key } = h.auth.inviteInfo();
    const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: '김민수' }) });
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    const s = secureSocket(`ws://127.0.0.1:${h.port}/ws`, { cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(s);
    await within('message', s.until(() => s.texts.find((m) => m.t === 'welcome')));
    const of = <T extends ServerMsg['t']>(t: T, id?: string) => s.texts.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t && (id === undefined || (m as { id?: string }).id === id));

    // no relay yet: not offered, and a request ends at once
    s.send({ t: 'complete', id: 'c0', prefix: '회의 결과를', suffix: '' });
    const e0 = await within('message', s.until(() => of('completeEnd', 'c0')[0]));
    assert.deepEqual(e0, { t: 'completeEnd', id: 'c0', ok: false, reason: 'unavailable' });

    // the host connects to the relay (through an eavesdropper), which has a model: editors are told
    wire = await tap(relayBase);
    h.relay.connect(`127.0.0.1:${wire.port}`);
    await within('message', s.until(() => of('llm').find((m) => m.available)));
    await sleep(200); // the next request is not "too fast" for the host

    s.send({ t: 'complete', id: 'c1', prefix: '2026년 정기 회의', suffix: '' });
    const e1 = await within('message', s.until(() => of('completeEnd', 'c1')[0]));
    assert.equal(e1.ok, true);
    assert.equal(of('completeChunk', 'c1').map((m) => m.text).join(''), '회의 결과를 보고드립니다.');
    assert.ok(String((v.st.bodies.at(-1)!.messages as Array<{ content: string }>)[0]!.content).includes(`2026년 정기 회의${CURSOR_MARK}`));
    // the text and the answer reached the model and the editor, but the wire between host and relay
    // never carried them (nor the version or cookie name of the registration) readably
    const seen = wire.bytes();
    assert.ok(seen.length > 200, 'the tunnel went through the tap');
    for (const plain of ['2026년 정기 회의', '정기', '보고드립니다', h.http.cookieName, '"app"']) {
      assert.ok(!seen.includes(Buffer.from(plain)), `not on the wire: ${plain}`);
    }

    // a cancel from the editor stops the model's stream
    v.st.mode = 'hang';
    await sleep(200);
    s.send({ t: 'complete', id: 'c2', prefix: '보고서를', suffix: ' 제출함' });
    await within('message', s.until(() => of('completeChunk', 'c2')[0]));
    s.send({ t: 'completeCancel', id: 'c2' });
    await waitFor('model stream closed by the cancel', () => v.st.closed === 1, 3000);
    // a new request replaces the running one (the old one is cancelled at the model too)
    await sleep(200);
    s.send({ t: 'complete', id: 'c3', prefix: '보고서를', suffix: '' });
    await within('message', s.until(() => of('completeChunk', 'c3')[0]));
    await sleep(200);
    s.send({ t: 'complete', id: 'c4', prefix: '보고서를', suffix: '' });
    await waitFor('replaced request closed at the model', () => v.st.closed === 2, 3000);
    // the editor leaving cancels its request
    await within('message', s.until(() => of('completeChunk', 'c4')[0]));
    s.ws.terminate();
    await waitFor('request of a leaving editor closed', () => v.st.closed === 3, 3000);
    assert.equal(of('completeEnd', 'c2').length + of('completeEnd', 'c3').length, 0, 'cancelled requests are not reported');

    // a second editor: the relay going away is announced
    const s2 = secureSocket(`ws://127.0.0.1:${h.port}/ws`, { cookie, origin: base }, fromBase64Url(key)!);
    sockets.push(s2);
    await within('message', s2.until(() => s2.texts.find((m) => m.t === 'llm' && m.available)));
    h.relay.disconnect();
    await within('message', s2.until(() => s2.texts.find((m) => m.t === 'llm' && !m.available)));
    assert.ok(!relayLog.join('\n').includes('회의'), 'the relay log has no text');
  } finally {
    for (const x of sockets) x.ws.terminate();
    await host?.close();
    await relay.close();
    await wire?.close();
    await v.close();
    rmSync(root, { recursive: true, force: true });
  }
});
