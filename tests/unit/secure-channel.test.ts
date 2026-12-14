import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { ClientChannel } from '../../packages/client/src/secure-channel.ts';
import {
  AUTH_TEXT,
  fromBase64Url,
  helloText,
  KIND_BINARY,
  KIND_TEXT,
  parseHello,
  toBase64Url,
} from '../../packages/protocol/src/index.ts';
import { ServerChannel } from '../../packages/server/src/secure-channel.ts';

const text = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);

function pair(clientKey = new Uint8Array(randomBytes(32)), serverKey = clientKey) {
  const cn = ClientChannel.nonce();
  const sn = ServerChannel.nonce();
  return { client: new ClientChannel(clientKey, cn, sn), server: new ServerChannel(serverKey, cn, sn) };
}

test('base64url round trip and hello parsing', () => {
  for (let n = 0; n < 40; n++) {
    const b = new Uint8Array(randomBytes(n));
    assert.equal(toBase64Url(b), Buffer.from(b).toString('base64url'));
    assert.deepEqual(fromBase64Url(toBase64Url(b)), b);
  }
  assert.equal(fromBase64Url('a+b/'), null);
  assert.equal(fromBase64Url('abcde'), null);
  const nonce = new Uint8Array(randomBytes(16));
  assert.deepEqual(parseHello(helloText(nonce)), nonce);
  assert.equal(parseHello('{"t":"hello","v":2,"n":"AAAAAAAAAAAAAAAAAAAAAA"}'), null, 'other version');
  assert.equal(parseHello('{"t":"hello","v":1,"n":"AAAA"}'), null, 'short nonce');
  assert.equal(parseHello('{"t":"welcome"}'), null);
  assert.equal(parseHello('not json'), null);
});

test('server and editor channels understand each other', () => {
  const { client, server } = pair();
  let got = server.open(client.seal(KIND_TEXT, text(AUTH_TEXT)));
  assert.equal(got.kind, KIND_TEXT);
  assert.equal(str(got.payload), AUTH_TEXT);
  for (let i = 0; i < 5; i++) {
    const big = new Uint8Array(randomBytes(i === 4 ? 3_000_000 : i * 100));
    got = client.open(server.seal(KIND_BINARY, big));
    assert.equal(got.kind, KIND_BINARY);
    assert.deepEqual(got.payload, big);
    got = server.open(client.seal(KIND_BINARY, big));
    assert.deepEqual(got.payload, big);
  }
  got = client.open(server.seal(KIND_TEXT, text('{"t":"welcome","문서":"보고서"}')));
  assert.equal(str(got.payload), '{"t":"welcome","문서":"보고서"}');
});

test('ciphertext hides the content and grows by kind byte + tag only', () => {
  const { client } = pair();
  const msg = text('{"t":"op","text":"대외비 문단"}');
  const frame = client.seal(KIND_TEXT, msg);
  assert.equal(frame.length, msg.length + 1 + 16);
  assert.equal(Buffer.from(frame).includes(Buffer.from(msg.subarray(0, 8))), false);
});

test('forged, damaged, repeated, reordered and wrong-key frames are refused', () => {
  {
    const { client, server } = pair();
    const f = client.seal(KIND_TEXT, text('a'));
    const bad = new Uint8Array(f);
    bad[2]! ^= 1;
    assert.throws(() => server.open(bad), 'damaged');
    assert.throws(() => server.open(f.subarray(0, 10)), 'short');
  }
  {
    const { client, server } = pair();
    const f = client.seal(KIND_TEXT, text('a'));
    server.open(f);
    assert.throws(() => server.open(f), 'repeated');
  }
  {
    const { client, server } = pair();
    const f1 = server.seal(KIND_TEXT, text('1'));
    const f2 = server.seal(KIND_TEXT, text('2'));
    assert.throws(() => client.open(f2), 'reordered');
    assert.equal(str(client.open(f1).payload), '1');
  }
  {
    const { client, server } = pair(new Uint8Array(randomBytes(32)), new Uint8Array(randomBytes(32)));
    assert.throws(() => server.open(client.seal(KIND_TEXT, text(AUTH_TEXT))), 'wrong key');
  }
  {
    // a frame recorded on another connection (other hello nonces) does not open
    const key = new Uint8Array(randomBytes(32));
    const a = pair(key);
    const b = pair(key);
    assert.throws(() => b.server.open(a.client.seal(KIND_TEXT, text(AUTH_TEXT))), 'replayed across connections');
    // the direction keys differ: a frame cannot be reflected back
    assert.throws(() => a.client.open(a.client.seal(KIND_TEXT, text('x'))), 'reflected');
  }
});
