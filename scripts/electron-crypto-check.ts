// Runs inside the packaged app's Electron (ELECTRON_RUN_AS_NODE, see scripts/electron-crypto-check.sh):
// starts a real host and joins it over the encrypted WebSocket, directly and through a relay server
// (docs/relay-server.md, its tunnel and hash checks). Unit tests use plain Node (OpenSSL); Electron's
// Node uses BoringSSL, which lacks some ciphers (0.7.0: 'chacha20-poly1305').
// Writes "OK ..." or "FAIL ..." to the file given as the first argument.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { ClientChannel } from '../packages/client/src/secure-channel.ts';
import { AUTH_TEXT, decodeFrame, fromBase64Url, helloText, KIND_BINARY, KIND_TEXT, parseHello } from '../packages/protocol/src/index.ts';
import { buildManifest, RelayServer, startHost, type HostSession } from '../packages/server/src/index.ts';

const out = process.argv[2]!;
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 7, 7, 7]);
const APP = '0.0.1';

/** Join through `base` (the host or a relay port) and receive the document over the encrypted WebSocket. */
async function joinAndReceive(host: HostSession, base: string): Promise<Uint8Array> {
  const r = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: host.auth.inviteInfo().token, name: `check-${Math.random()}` }) });
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  if (!cookie) throw new Error(`join through ${base} failed (${r.status})`);
  const key = fromBase64Url(host.auth.inviteInfo().key)!;
  return new Promise<Uint8Array>((done, fail) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, { headers: { cookie, origin: base } });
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

async function main(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-echeck-'));
  mkdirSync(join(root, 'editor'));
  writeFileSync(join(root, 'editor', 'index.html'), 'x');
  writeFileSync(join(root, 'doc.hwp'), HWP);
  const roots = { edit: join(root, 'editor'), join: root };
  const relay = new RelayServer({ port: 0, ports: { from: 47811, to: 47819 }, bind: '127.0.0.1', app: APP, roots, manifest: await buildManifest(APP, roots) });
  await relay.start();
  const host = await startHost({ docPath: join(root, 'doc.hwp'), sessionsRoot: join(root, 's'), editorDir: roots.edit, joinDir: root, port: 0, bind: '127.0.0.1', appVersion: APP, relay: `127.0.0.1:${relay.controlPort}` });
  try {
    const direct = await joinAndReceive(host, `http://127.0.0.1:${host.port}`);
    if (Buffer.compare(Buffer.from(direct), Buffer.from(HWP)) !== 0) return 'FAIL document differs';
    const end = Date.now() + 10_000;
    let port: number | undefined;
    while (!port && Date.now() < end) {
      port = (host.relay.state() as { port?: number }).port;
      if (!port) await new Promise((r) => setTimeout(r, 50));
    }
    if (!port) return 'FAIL the host did not register on the relay';
    const relayed = await joinAndReceive(host, `http://127.0.0.1:${port}`);
    if (Buffer.compare(Buffer.from(relayed), Buffer.from(HWP)) !== 0) return 'FAIL document differs through the relay';
    return `OK encrypted join works, directly and through the relay (node ${process.versions.node}, openssl ${process.versions.openssl})`;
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
