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
import { DatabaseSync } from 'node:sqlite';
import {
  checkFeedback,
  cleanCompletion,
  commonStart,
  COMPLETE_MAX_PREFIX,
  CURSOR_MARK,
  followupOf,
  fromBase64Url,
  parseAssigned,
  parseLlmFeedback,
  type ServerMsg,
} from '../../packages/protocol/src/index.ts';
import { startHost } from '../../packages/server/src/index.ts';
import { LlmGateway, llmBaseUrl, type LlmFetch, type LogLevel } from '../../packages/server/src/llm-gateway.ts';
import { createLogFile } from '../../packages/server/src/log-file.ts';
import { electronRefusesArgs, relayConfig, runConfigArguments, urlLikeArg } from '../../packages/server/src/relay-config.ts';
import { RelayServer } from '../../packages/server/src/relay-server.ts';
import { TrainStore } from '../../packages/server/src/train-store.ts';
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
    /** Texts of choices 1.. (sent whole, when the request asks for n > 1). */
    alts: [] as string[],
    /** Log probability of every token, sent when the request asks for logprobs (undefined: none). */
    logprob: undefined as number | undefined,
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
      const wantLp = st.bodies.at(-1)?.logprobs === true && st.logprob !== undefined;
      const ev = (o: { choices: Array<Record<string, unknown>> }) => {
        if (wantLp) for (const c of o.choices) if ((c.delta as { content?: string } | undefined)?.content) c.logprobs = { content: [{ token: 'x', logprob: st.logprob }] };
        res.write(`data: ${JSON.stringify(o)}\n\n`);
      };
      let i = 0;
      const n = Number(st.bodies.at(-1)?.n ?? 1);
      const alts = st.alts.slice(0, n - 1);
      const next = () => {
        if (res.destroyed) return;
        if (st.mode === 'hang' && i === 1) return; // one piece, then nothing
        if (i < st.pieces.length) {
          ev({ choices: [{ index: 0, delta: { content: st.pieces[i++] } }] });
          if (i === 1) alts.forEach((t, k) => ev({ choices: [{ index: k + 1, delta: { content: t }, finish_reason: 'stop' }] }));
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
  assert.deepEqual(r.config.llm, { url: 'http://10.0.0.5:8000', key: KEY, model: MODEL, timeoutMs: 5000, maxConcurrency: 8, maxPerHost: 4, candidates: 8 });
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
  const ini = readFileSync(join(repo, 'packages/desktop/relay/run_config.ini.example'), 'latin1');
  const c = relayConfig(runConfigArguments(ini).args);
  assert.ok(c.ok && c.config.llm === undefined);
  // with the example's model lines turned on: a model server, the key outside the command line
  const on = runConfigArguments(ini.replace(/^;(vllm-(url|model)=)/gm, '$1').replace(/^vllm-key=$/m, 'vllm-key=k1'));
  const m = relayConfig(on.args, {}, { RHWP_VLLM_KEY: on.key });
  assert.ok(m.ok && m.config.llm?.key === 'k1' && !on.args.some((a) => a.includes('k1')) && !electronRefusesArgs(on.args), JSON.stringify(m));
  // URLs are written with "=" wherever an administrator copies a command line from
  for (const f of ['packages/desktop/relay/rhwp-cowork-relay.bat', 'packages/desktop/relay/run_config.ini.example', 'docs/사용설명서.md', 'docs/relay-server.md', 'docs/autocomplete.md', 'CLAUDE.md']) {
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
  assert.deepEqual(r.config.llm, { url: 'https://haiigw01.fss.or.kr:8443', key: 'abc123', model: 'gemma-4-31b-it', timeoutMs: 8000, maxConcurrency: 8, maxPerHost: 4, candidates: 8 });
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
  const relay = new RelayServer({ port: c.config.port, sessionPort: c.config.sessionPort, bind: c.config.bind, app: '0.8.2', roots: { edit: root, join: join(repo, 'packages/join-page') }, llm: g, log: (l) => llog('info', l) });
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

    // LLM suggestions not turned on in this session (no model flag, 0.9.3): the model is not asked;
    // without a dictionary the request ends with 'model-off'
    const asked = v.st.bodies.length;
    s.send({ t: 'complete', id: 'c00', prefix: '2026년 정기 회의', suffix: '' });
    const e00 = await within('message', s.until(() => of('completeEnd', 'c00')[0]));
    assert.deepEqual(e00, { t: 'completeEnd', id: 'c00', ok: false, reason: 'model-off' });
    assert.equal(v.st.bodies.length, asked, 'the model server was not asked');
    await sleep(200);

    s.send({ t: 'complete', id: 'c1', prefix: '2026년 정기 회의', suffix: '', model: true });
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
    s.send({ t: 'complete', id: 'c2', prefix: '보고서를', suffix: ' 제출함', model: true });
    await within('message', s.until(() => of('completeChunk', 'c2')[0]));
    s.send({ t: 'completeCancel', id: 'c2' });
    await waitFor('model stream closed by the cancel', () => v.st.closed === 1, 3000);
    // a new request replaces the running one (the old one is cancelled at the model too)
    await sleep(200);
    s.send({ t: 'complete', id: 'c3', prefix: '보고서를', suffix: '', model: true });
    await within('message', s.until(() => of('completeChunk', 'c3')[0]));
    await sleep(200);
    s.send({ t: 'complete', id: 'c4', prefix: '보고서를', suffix: '', model: true });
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


// ----------------------------------------------------------- training record (docs/autocomplete.md 10)

test('training record: feedback shape, what was written instead, settings, the store', () => {
  assert.deepEqual(checkFeedback({ outcome: 'ignored', shown: '보고드립니다', followup: '보고함', typedMatch: 2 }), { outcome: 'ignored', shown: '보고드립니다', followup: '보고함', typedMatch: 2 });
  for (const bad of [{ outcome: 'liked', shown: 'x' }, { outcome: 'accepted', shown: '' }, { outcome: 'accepted', shown: 'x'.repeat(81) }, { outcome: 'ignored', shown: 'x', followup: 'y'.repeat(121) }, { outcome: 'accepted', shown: 'x', kept: 'yes' }, { outcome: 'ignored', shown: 'x', typedMatch: -1 }]) {
    assert.equal(checkFeedback(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseLlmFeedback({ outcome: 'accepted', shown: 'x', user: 'Kim' }), null, 'users are hex tags, never names');
  assert.deepEqual(parseLlmFeedback({ outcome: 'accepted', shown: 'x', user: 'a1b2c3d4e5f6' }), { outcome: 'accepted', shown: 'x', user: 'a1b2c3d4e5f6' });
  assert.equal(parseAssigned({ port: 7801, room: '0123456789ab', resume: 'r', relay: '0.8.2', policy: 'same', train: true })?.train, undefined, 'no record without a model');
  assert.equal(parseAssigned({ port: 7801, room: '0123456789ab', resume: 'r', relay: '0.8.2', policy: 'same', llm: true, train: true })?.train, true);

  assert.equal(followupOf('회의 결과를 ', '회의 결과를 보고함', 7), '보고함');
  assert.equal(followupOf('표 제목 끝', '표 제목 바꿈 끝', 4), ' 바꿈');
  assert.equal(followupOf('회의 결과를 ', '회의 결과를 ', 7), '', 'nothing written (or the accepted text undone)');
  assert.equal(followupOf('회의 결과를 ', '다른 문단', 7), null);
  assert.equal(commonStart('보고드림', '보고드립니다'), 3);

  const r = relayConfig(['--vllm-url=http://h:8000', '--train-db', 'train/choices.sqlite', '--train-retention-days', '90']);
  assert.ok(r.ok);
  assert.deepEqual(r.config.train, { path: 'train/choices.sqlite', retentionDays: 90, maxMb: 2048 });
  assert.equal(relayConfig(['--train-db', 'x.sqlite']).ok, false, 'a record needs a model');
  assert.equal(relayConfig(['--vllm-url=http://h', '--train-db', 'x', '--train-max-mb', '1']).ok, false);
  assert.equal(relayConfig(['--vllm-url=http://h', '--train-retention-days', '9']).ok, false);

  const dir = mkdtempSync(join(tmpdir(), 'cowork-train-'));
  try {
    let now = 1_000_000_000_000;
    const path = join(dir, 'train.sqlite');
    const t = TrainStore.open(path, { now: () => now, retentionDays: 30 })!;
    const row = { session: 's', user: 'u', model: MODEL, promptVersion: 1, prefix: '회의 결과를 ', suffix: '', raw: '보고드립니다.', shown: '보고드립니다.' };
    t.add({ ...row, ts: now - 40 * 86_400_000, outcome: 'accepted', kept: true, undone: false });
    t.add({ ...row, ts: now, outcome: 'ignored', followup: '보고함', typedMatch: 2, firstMs: 120, totalMs: 300, finish: 'stop' });
    assert.equal(t.count(), 2);
    assert.match(t.summary()!, /accepted 1, dismissed 0, ignored 1, expired 0 \(50% accepted\)/);
    assert.equal(t.summary(), null);
    // another program reads it while it is open
    const reader = new DatabaseSync(path, { readOnly: true });
    const got = reader.prepare('SELECT outcome, followup, typed_match, kept FROM v_events ORDER BY id').all() as Array<Record<string, unknown>>;
    assert.deepEqual(got.map((x) => [x.outcome, x.followup, x.typed_match, x.kept]), [
      ['accepted', null, null, 1],
      ['ignored', '보고함', 2, null],
    ]);
    reader.close();
    t.close();
    now += 86_400_000;
    const t2 = TrainStore.open(path, { now: () => now, retentionDays: 30 })!;
    assert.equal(t2.count(), 1, 'rows past the retention period go');
    t2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('training record end to end: only with the host consent, the relay checks what was shown, no names, no DRM', async () => {
  const v = await fakeVllm();
  const root = mkdtempSync(join(tmpdir(), 'cowork-train-e2e-'));
  const relayLog: string[] = [];
  const g = new LlmGateway({ url: v.url, model: MODEL, timeoutMs: 5000 }, nodeFetch, (_l, line) => relayLog.push(line));
  const dbPath = join(root, 'train.sqlite');
  const train = TrainStore.open(dbPath)!;
  const relayBase = await freeRange(3);
  const relay = new RelayServer({
    port: relayBase,
    bind: '127.0.0.1',
    app: '0.8.2',
    roots: { edit: join(root, 'edit'), join: join(repo, 'packages/join-page') },
    llm: g,
    train,
    log: (l) => relayLog.push(l),
  });
  const hosts: Array<Awaited<ReturnType<typeof startHost>>> = [];
  const sockets: Array<{ ws: { terminate(): void } }> = [];
  const rows = () => {
    train.flush();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare('SELECT * FROM v_events ORDER BY id').all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };
  try {
    mkdirSync(join(root, 'edit'));
    writeFileSync(join(root, 'edit', 'index.html'), 'x');
    await relay.start();
    const open = async (docBytes?: Uint8Array) => {
      const docPath = join(root, `보고서${hosts.length}.hwp`);
      writeFileSync(docPath, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5]));
      const h = await startHost({ docPath, ...(docBytes ? { docBytes } : {}), sessionsRoot: join(root, 'sessions'), editorDir: join(root, 'edit'), joinDir: join(repo, 'packages/join-page'), port: 0, bind: '127.0.0.1', appVersion: '0.8.2', relay: `127.0.0.1:${relayBase}` });
      hosts.push(h);
      const base = `http://127.0.0.1:${h.port}`;
      const { token, key } = h.auth.inviteInfo();
      const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: '김민수' }) });
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
      const s = secureSocket(`ws://127.0.0.1:${h.port}/ws`, { cookie, origin: base }, fromBase64Url(key)!);
      sockets.push(s);
      await within('welcome', s.until(() => s.texts.find((m) => m.t === 'welcome')));
      await within('model offered', s.until(() => s.texts.find((m) => m.t === 'llm' && m.source === 'model')));
      const of = <T extends ServerMsg['t']>(t: T, id?: string) => s.texts.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t && (id === undefined || (m as { id?: string }).id === id));
      const ask = async (id: string, prefix: string, model = true) => {
        await sleep(200);
        s.send({ t: 'complete', id, prefix, suffix: '', ...(model ? { model: true } : {}) });
        await within('answer', s.until(() => of('completeEnd', id)[0]));
        return of('completeChunk', id).filter((m) => (m.i ?? 0) === 0).map((m) => m.text).join('');
      };
      return { h, s, of, ask };
    };

    const a = await open();
    // offered (the relay keeps a record) and on by default; the host can turn it off
    await within('train offered', a.s.until(() => a.of('train').find((m) => m.offered)));
    assert.deepEqual(a.of('train').at(-1), { t: 'train', offered: true, on: true });
    a.h.hub.setTrainConsent(false);
    await within('train off', a.s.until(() => a.of('train').find((m) => !m.on)));
    let raw = await a.ask('c1', '2026년 정기 회의');
    a.s.send({ t: 'completeFeedback', id: 'c1', outcome: 'accepted', shown: '결과를 보고드립니다.', kept: true, undone: false });
    await sleep(300);
    assert.equal(rows().length, 0, 'the host turned it off, no row');

    a.h.hub.setTrainConsent(true);
    await within('train on', a.s.until(() => a.of('train').find((m) => m.on)));
    // recording on, but this editor has not turned LLM suggestions on: no model answer, nothing to record
    const asked = v.st.bodies.length;
    await a.ask('c1x', '2026년 정기 회의', false);
    assert.equal(a.of('completeEnd', 'c1x')[0]!.reason, 'model-off');
    a.s.send({ t: 'completeFeedback', id: 'c1x', outcome: 'accepted', shown: '결과를 보고드립니다.', kept: true, undone: false });
    await sleep(300);
    assert.equal(v.st.bodies.length, asked, 'the model server was not asked');
    assert.equal(rows().length, 0, 'no row without LLM suggestions turned on');
    raw = await a.ask('c2', '2026년 정기 회의');
    assert.equal(raw, '회의 결과를 보고드립니다.');
    const shown = cleanShown(raw, '2026년 정기 회의');
    a.s.send({ t: 'completeFeedback', id: 'c2', outcome: 'ignored', shown, followup: '결과 보고', typedMatch: 2 });
    await waitFor('row', () => rows().length === 1);
    const r0 = rows()[0]!;
    assert.equal(r0.outcome, 'ignored');
    assert.equal(r0.prefix, '2026년 정기 회의');
    assert.equal(r0.raw, '회의 결과를 보고드립니다.');
    assert.equal(r0.shown, shown);
    assert.equal(r0.followup, '결과 보고');
    assert.equal(r0.model, MODEL);
    assert.equal(r0.prompt_version, 1);
    assert.match(String(r0.user), /^[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(r0).includes('김민수'), 'no names in the record');

    // a shown text the relay did not produce, a second report, an unknown id: no rows
    await a.ask('c3', '2026년 정기 회의');
    a.s.send({ t: 'completeFeedback', id: 'c3', outcome: 'accepted', shown: '아무 글이나 기록해 주세요' });
    a.s.send({ t: 'completeFeedback', id: 'c2', outcome: 'accepted', shown });
    a.s.send({ t: 'completeFeedback', id: 'nope', outcome: 'accepted', shown });
    await a.ask('c4', '2026년 정기 회의');
    a.s.send({ t: 'completeFeedback', id: 'c4', outcome: 'accepted', shown, kept: true, undone: false });
    await waitFor('second row', () => rows().length === 2);
    assert.deepEqual(rows().map((x) => x.outcome), ['ignored', 'accepted']);
    assert.deepEqual(JSON.parse(String(rows()[1]!.candidates)), [shown], 'the list shown (one suggestion)');
    assert.deepEqual(JSON.parse(String(rows()[1]!.scores)), [{ k: 'm', s: 1, f: 'stop' }], 'its scores (no log probabilities asked for)');

    // several suggestions (vLLM n): the editor took the second; the row keeps its rank and the list
    v.st.alts = ['검토 의견을 정리함.'];
    await a.ask('c6', '2026년 정기 회의');
    assert.equal(v.st.bodies.at(-1)!.n, 8, 'eight samples asked for (--vllm-n default)');
    // slots follow the order text becomes visible: sample 0 starts with an echo ("회의"), so the other streams first
    assert.equal(a.of('completeChunk', 'c6').filter((m) => !m.i).map((m) => m.text).join(''), '검토 의견을 정리함.');
    assert.deepEqual(a.of('completeEnd', 'c6')[0]!.final, [shown, '검토 의견을 정리함.'], 'the final list: best first (same support: sample order)');
    a.s.send({ t: 'completeFeedback', id: 'c6', outcome: 'accepted', shown: '검토 의견을 정리함.', rank: 1, offered: 2, kept: true, undone: false });
    await waitFor('third row', () => rows().length === 3);
    const r2 = rows()[2]!;
    assert.equal(r2.rank, 1);
    assert.equal(r2.raw, '검토 의견을 정리함.', 'the chosen sample');
    assert.deepEqual(JSON.parse(String(r2.candidates)), [shown, '검토 의견을 정리함.']);
    v.st.alts = [];

    // the host stops it: no more rows
    a.h.hub.setTrainConsent(false);
    await within('train off', a.s.until(() => a.of('train').filter((m) => !m.on).length >= 2));
    await a.ask('c5', '2026년 정기 회의');
    a.s.send({ t: 'completeFeedback', id: 'c5', outcome: 'dismissed', shown });
    await sleep(300);
    assert.equal(rows().length, 3);

    // a DRM document (taken from Hangul): never offered, even when the host says yes
    const d = await open(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 7]));
    d.h.hub.setTrainConsent(true);
    await d.ask('d1', '2026년 정기 회의');
    d.s.send({ t: 'completeFeedback', id: 'd1', outcome: 'accepted', shown });
    await sleep(300);
    assert.equal(d.of('train').filter((m) => m.offered).length, 0);
    assert.equal(rows().length, 3);

    const log = relayLog.join('\n');
    assert.ok(!log.includes('회의') && !log.includes('결과 보고'), 'the relay log has no text');
  } finally {
    for (const x of sockets) x.ws.terminate();
    for (const h of hosts) await h.close();
    await relay.close();
    train.close();
    await v.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** What the editor shows for a model answer (the same clean-up the relay checks against). */
function cleanShown(raw: string, prefix: string): string {
  return cleanCompletion(raw, prefix, '');
}

test('suggestion pick through the relay (0.8.4): floor for automatic requests, Ctrl+Space, the dictionary fills up to three', async () => {
  const v = await fakeVllm();
  const root = mkdtempSync(join(tmpdir(), 'cowork-pick-'));
  const relayLog: string[] = [];
  const g = new LlmGateway({ url: v.url, model: MODEL, timeoutMs: 5000, logprobs: true, suggest: { floorProb: 0.5 } }, nodeFetch, (_l, line) => relayLog.push(line));
  const relayBase = await freeRange(2);
  const relay = new RelayServer({ port: relayBase, bind: '127.0.0.1', app: '0.8.4', roots: { edit: join(root, 'edit'), join: join(repo, 'packages/join-page') }, llm: g, log: (l) => relayLog.push(l) });
  let host: Awaited<ReturnType<typeof startHost>> | null = null;
  let sock: { ws: { terminate(): void } } | null = null;
  try {
    mkdirSync(join(root, 'edit'));
    writeFileSync(join(root, 'edit', 'index.html'), 'x');
    await relay.start();
    const docPath = join(root, '보고서.hwp');
    writeFileSync(docPath, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5]));
    host = await startHost({ docPath, sessionsRoot: join(root, 'sessions'), editorDir: join(root, 'edit'), joinDir: join(repo, 'packages/join-page'), port: 0, bind: '127.0.0.1', appVersion: '0.8.4', relay: `127.0.0.1:${relayBase}` });
    host.hub.setLocal(
      { suggest: () => '', suggestions: () => ['단어 하나', '단어 둘', '단어 셋'], learnTyping() {}, learnTexts: () => 0, forget() {} },
      { learn: false },
    );
    const base = `http://127.0.0.1:${host.port}`;
    const { token, key } = host.auth.inviteInfo();
    const res = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: '김민수' }) });
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    const s = secureSocket(`ws://127.0.0.1:${host.port}/ws`, { cookie, origin: base }, fromBase64Url(key)!);
    sock = s;
    await within('model offered', s.until(() => s.texts.find((m) => m.t === 'llm' && m.source === 'model')));
    const of = <T extends ServerMsg['t']>(t: T, id?: string) => s.texts.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t && (id === undefined || (m as { id?: string }).id === id));
    const ask = async (id: string, explicit = false) => {
      await sleep(200);
      s.send({ t: 'complete', id, prefix: '2026년 정기 회의', suffix: '', model: true, ...(explicit ? { explicit: true } : {}) });
      await within('answer', s.until(() => of('completeEnd', id)[0]));
      return { chunks: of('completeChunk', id), end: of('completeEnd', id)[0]! };
    };

    // automatic request, every sample under the floor (p = 0.3 < 0.5): nothing streams, nothing shown, no fill
    v.st.logprob = Math.log(0.3);
    let r = await ask('a1');
    assert.equal(v.st.bodies.at(-1)!.logprobs, true, 'log probabilities asked for');
    assert.equal(r.chunks.length, 0, 'held back while under the floor');
    assert.deepEqual(r.end, { t: 'completeEnd', id: 'a1', ok: true, final: [] });

    // Ctrl+Space: no floor; one model suggestion, the dictionary fills up to three (marked)
    r = await ask('a2', true);
    assert.equal(v.st.bodies.at(-1)!.n, 8);
    assert.ok(r.chunks.length > 0, 'streams');
    assert.deepEqual(r.end.final, [' 결과를 보고드립니다.', '단어 하나', '단어 둘']);
    assert.deepEqual(r.end.local, [1, 2]);

    // automatic again, now over the floor (p = 0.9): shown, filled the same way
    v.st.logprob = Math.log(0.9);
    r = await ask('a3');
    assert.ok(r.chunks.length > 0);
    assert.deepEqual(r.end.final, [' 결과를 보고드립니다.', '단어 하나', '단어 둘']);

    // three different model suggestions: no dictionary lines
    v.st.alts = ['검토 의견을 정리함.', '관련 자료를 첨부함.'];
    r = await ask('a4');
    assert.equal(r.end.final!.length, 3);
    assert.equal(r.end.local, undefined);
    v.st.alts = [];

    const summary = g.summary()!;
    // the relay counts its own suggestions (the dictionary fills up on the host)
    assert.match(summary, /shown 0-5: 1\/2\/0\/1\/0\/0, under floor 1/);
    assert.ok(!/결과|단어|검토/.test(relayLog.join('\n') + summary), 'no text in the relay log');
  } finally {
    sock?.ws.terminate();
    await host?.close();
    await relay.close();
    await v.close();
    rmSync(root, { recursive: true, force: true });
  }
});
