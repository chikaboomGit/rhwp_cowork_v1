// Runs inside the packaged app's Electron (ELECTRON_RUN_AS_NODE, see scripts/electron-crypto-check.sh):
// starts a real host and joins it over the encrypted WebSocket. Unit tests use plain Node (OpenSSL);
// Electron's Node uses BoringSSL, which lacks some ciphers (0.7.0: 'chacha20-poly1305').
// Writes "OK ..." or "FAIL ..." to the file given as the first argument.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { ClientChannel } from '../packages/client/src/secure-channel.ts';
import { AUTH_TEXT, decodeFrame, fromBase64Url, helloText, KIND_BINARY, KIND_TEXT, parseHello } from '../packages/protocol/src/index.ts';
import { startHost } from '../packages/server/src/index.ts';

const out = process.argv[2]!;
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 7, 7, 7]);

async function main(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-echeck-'));
  mkdirSync(join(root, 'editor'));
  writeFileSync(join(root, 'editor', 'index.html'), 'x');
  writeFileSync(join(root, 'doc.hwp'), HWP);
  const host = await startHost({ docPath: join(root, 'doc.hwp'), sessionsRoot: join(root, 's'), editorDir: join(root, 'editor'), joinDir: root, port: 0, bind: '127.0.0.1' });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const r = await fetch(`${base}/api/join`, { method: 'POST', body: JSON.stringify({ token: host.auth.inviteInfo().token, name: 'check' }) });
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
    const key = fromBase64Url(host.auth.inviteInfo().key)!;
    const doc = await new Promise<Uint8Array>((done, fail) => {
      const ws = new WebSocket(`ws://127.0.0.1:${host.port}/ws`, { headers: { cookie, origin: base } });
      const cn = ClientChannel.nonce();
      let ch: ClientChannel | null = null;
      const timer = setTimeout(() => fail(new Error('timeout')), 10_000);
      ws.on('open', () => ws.send(helloText(cn)));
      ws.on('close', (code) => fail(new Error(`closed ${code}`)));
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
    if (Buffer.compare(Buffer.from(doc), Buffer.from(HWP)) !== 0) return 'FAIL document differs';
    return `OK encrypted join works (node ${process.versions.node}, openssl ${process.versions.openssl})`;
  } finally {
    await host.close();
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
