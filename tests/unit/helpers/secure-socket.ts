// The editor's side of the encrypted WebSocket (packages/client/src/session.ts) on top of the `ws`
// package, for tests that talk to a real host (directly or through a relay).
import WebSocket from 'ws';
import { ClientChannel } from '../../../packages/client/src/secure-channel.ts';
import { AUTH_TEXT, helloText, KIND_BINARY, KIND_TEXT, parseHello, type ServerMsg } from '../../../packages/protocol/src/index.ts';

/** The editor's side of the encrypted WebSocket (session.ts), on top of the `ws` package. */
export function secureSocket(url: string, headers: Record<string, string>, key: Uint8Array) {
  const ws = new WebSocket(url, { headers });
  const cn = ClientChannel.nonce();
  let channel: ClientChannel | null = null;
  const texts: ServerMsg[] = [];
  const frames: Uint8Array[] = [];
  const plain: string[] = [];
  let wake = () => {};
  const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)));
  ws.on('open', () => ws.send(helloText(cn)));
  ws.on('message', (data, isBinary) => {
    const buf = new Uint8Array(data as Buffer);
    if (!channel) {
      channel = new ClientChannel(key, cn, parseHello(Buffer.from(buf).toString('utf8'))!);
      ws.send(channel.seal(KIND_TEXT, new TextEncoder().encode(AUTH_TEXT)));
      return;
    }
    if (!isBinary) plain.push(Buffer.from(buf).toString('utf8'));
    else {
      const m = channel.open(buf);
      if (m.kind === KIND_BINARY) frames.push(m.payload);
      else texts.push(JSON.parse(new TextDecoder().decode(m.payload)) as ServerMsg);
    }
    wake();
  });
  const until = <T>(f: () => T | undefined) =>
    new Promise<T>((done) => {
      const check = () => {
        const v = f();
        if (v !== undefined) done(v);
      };
      wake = check;
      check();
    });
  return {
    ws,
    closed,
    texts,
    frames,
    plain,
    until,
    send: (msg: unknown) => ws.send(channel!.seal(KIND_TEXT, new TextEncoder().encode(JSON.stringify(msg)))),
  };
}

