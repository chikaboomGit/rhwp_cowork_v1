// Runs inside the packaged app's Electron (ELECTRON_RUN_AS_NODE, see scripts/electron-crypto-check.sh):
// starts a real host and joins it over the encrypted WebSocket, directly and through a relay server
// (docs/relay-server.md, its encrypted tunnel: X25519 + HKDF from node:crypto, and hash checks). Unit tests use plain Node (OpenSSL); Electron's
// Node uses BoringSSL, which lacks some ciphers (0.7.0: 'chacha20-poly1305').
// Also streams an autocomplete answer from a stand-in model server through the relay's gateway
// (docs/autocomplete.md: SSE reading, AbortSignal.any / timeout, cancel) in Electron's Node.
// Writes "OK ..." or "FAIL ..." to the file given as the first argument.

import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { ClientChannel } from '../packages/client/src/secure-channel.ts';
import { manifestSigned, signManifest, updateKeyOf } from '../packages/server/src/update-signature.ts';
import { AUTH_TEXT, decodeFrame, fromBase64Url, helloText, KIND_BINARY, KIND_TEXT, parseHello } from '../packages/protocol/src/index.ts';
import { buildManifest, LlmGateway, LocalSuggest, RelayServer, startHost, type HostSession, type LlmFetch } from '../packages/server/src/index.ts';

const out = process.argv[2]!;
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 7, 7, 7]);
const APP = '0.0.1';

/** Join through `base` (the host or a relay port) and receive the document over the encrypted WebSocket. */
/** `room` is "/s/<room>" through a relay (0.9.0), '' directly. */
async function joinAndReceive(host: HostSession, base: string, room = ''): Promise<Uint8Array> {
  const r = await fetch(`${base}${room}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: host.auth.inviteInfo().token, name: `check-${Math.random()}` }) });
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  if (!cookie) throw new Error(`join through ${base} failed (${r.status})`);
  const key = fromBase64Url(host.auth.inviteInfo().key)!;
  return new Promise<Uint8Array>((done, fail) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}${room}/ws`, { headers: { cookie, origin: base } });
    const cn = ClientChannel.nonce();
    let ch: ClientChannel | null = null;
    const timer = setTimeout(() => fail(new Error('timeout')), 10_000);
    ws.on('open', () => ws.send(helloText(cn)));
    ws.on('close', (code) => fail(new Error(`closed ${code}`)));
    ws.on('error', (e) => fail(e));
    ws.on('message', (data) => {
      const buf = new Uint8Array(data as Buffer);
      if (!ch) {
        ch = new ClientChannel(key, cn, parseHello(Buffer.from(buf).toString('utf8'))!);
        ws.send(ch.seal(KIND_TEXT, new TextEncoder().encode(AUTH_TEXT)));
        return;
      }
      const m = ch.open(buf);
      if (m.kind === KIND_BINARY) {
        clearTimeout(timer);
        ws.removeAllListeners('close');
        ws.close();
        done(decodeFrame(m.payload).payload);
      }
    });
  });
}

/** The relay's model gateway against a local stand-in: a streamed answer, then a cancelled one. */
async function checkLlm(): Promise<string | null> {
  let closedEarly = 0;
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    req.resume();
    req.on('end', () => {
      res.on('close', () => {
        if (!res.writableFinished) closedEarly++;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '결과를' } }] })}\n\n`);
      if (!String(req.headers.authorization).endsWith('hang')) {
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: ' 보고함' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const nodeFetch: LlmFetch = (u, init) => fetch(u, init);
  try {
    const g = new LlmGateway({ url, key: 'k' }, nodeFetch);
    if (!(await g.check()).ok) return 'FAIL model list';
    const text = await new Promise<string>((done, fail) => {
      let t = '';
      g.complete('check', { prefix: '회의', suffix: '' }, (d) => (t += d), (ok, reason) => (ok ? done(t) : fail(new Error(`llm ${reason}`))));
    });
    if (text !== '결과를 보고함') return `FAIL llm text ${JSON.stringify(text)}`;
    const hanging = new LlmGateway({ url, key: 'hang' }, nodeFetch);
    await hanging.check();
    await new Promise<void>((done) => {
      const cancel = hanging.complete('check', { prefix: '회의', suffix: '' }, () => {
        cancel();
        done();
      }, () => done());
    });
    const end = Date.now() + 5000;
    while (!closedEarly && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    return closedEarly ? null : 'FAIL llm cancel did not close the model stream';
  } finally {
    server.close();
  }
}

/** The host's word dictionary (node:sqlite in Electron's Node, docs/autocomplete.md 9). */
function checkDictionary(root: string): string | null {
  const d = LocalSuggest.open(join(root, 'dict', 'autocomplete-local.sqlite'));
  if (!d) return 'FAIL node:sqlite: the word dictionary cannot be opened';
  try {
    d.learnTexts(['회의 결과를 보고드립니다', '검토 결과를 보고드립니다']);
    const s = d.suggest('점검 결과를 보고드', '');
    return s === '립니다' ? null : `FAIL word dictionary suggested ${JSON.stringify(s)}`;
  } finally {
    d.close();
  }
}

/** Ed25519 in Electron's node:crypto: the signature an update's hash list must carry (update-signature.ts). */
function checkSignature(): string | null {
  const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const m = { app: APP, files: { 'edit/index.html': { sha256: 'a'.repeat(64), size: 1 } }, exe: { sha256: 'b'.repeat(64), size: 2 } };
  const sig = signManifest(m, pem);
  const keys = [updateKeyOf(pem)];
  if (!manifestSigned({ ...m, sig }, keys)) return 'FAIL update signature: a good signature is refused';
  if (manifestSigned({ ...m, exe: { sha256: 'c'.repeat(64), size: 2 }, sig }, keys)) return 'FAIL update signature: a changed list is accepted';
  return null;
}

async function main(): Promise<string> {
  const signature = checkSignature();
  if (signature) return signature;
  const llm = await checkLlm();
  if (llm) return llm;
  const root = mkdtempSync(join(tmpdir(), 'cowork-echeck-'));
  const dict = checkDictionary(root);
  if (dict) return dict;
  mkdirSync(join(root, 'editor'));
  writeFileSync(join(root, 'editor', 'index.html'), 'x');
  writeFileSync(join(root, 'doc.hwp'), HWP);
  const roots = { edit: join(root, 'editor'), join: root };
  const relay = new RelayServer({ port: 0, bind: '127.0.0.1', app: APP, roots, manifest: await buildManifest(APP, roots) });
  await relay.start();
  const host = await startHost({ docPath: join(root, 'doc.hwp'), sessionsRoot: join(root, 's'), editorDir: roots.edit, joinDir: root, port: 0, bind: '127.0.0.1', appVersion: APP, relay: `127.0.0.1:${relay.controlPort}` });
  try {
    const direct = await joinAndReceive(host, `http://127.0.0.1:${host.port}`);
    if (Buffer.compare(Buffer.from(direct), Buffer.from(HWP)) !== 0) return 'FAIL document differs';
    const end = Date.now() + 10_000;
    let st: { port?: number; room?: string } = {};
    while (!st.room && Date.now() < end) {
      st = host.relay.state() as { port?: number; room?: string };
      if (!st.room) await new Promise((r) => setTimeout(r, 50));
    }
    if (!st.port || !st.room) return 'FAIL the host did not register on the relay';
    const relayed = await joinAndReceive(host, `http://127.0.0.1:${st.port}`, `/s/${st.room}`);
    if (Buffer.compare(Buffer.from(relayed), Buffer.from(HWP)) !== 0) return 'FAIL document differs through the relay';
    return `OK encrypted join works, directly and through the relay (encrypted tunnel); autocomplete stream and cancel work; word dictionary (node:sqlite) works; update signature (Ed25519) works (node ${process.versions.node}, openssl ${process.versions.openssl})`;
  } finally {
    await host.close();
    await relay.close();
  }
}

main().then(
  (r) => {
    writeFileSync(out, r);
    process.exit(0);
  },
  (e: Error) => {
    writeFileSync(out, `FAIL ${e.message}`);
    process.exit(1);
  },
);
