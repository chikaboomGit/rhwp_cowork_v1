// Encrypted relay tunnel (packages/server/src/tunnel-cipher.ts, layout in protocol/relay.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTunnel, encodeTunnel, jsonBytes, toBase64Url, TUN_HELLO, TUN_REGISTER, tunnelHello } from '../../packages/protocol/src/index.ts';
import { TunnelHandshake } from '../../packages/server/src/tunnel-cipher.ts';

function pair() {
  const host = new TunnelHandshake('host');
  const relay = new TunnelHandshake('relay');
  const h = host.finish(relay.hello)!;
  const r = relay.finish(host.hello)!;
  assert.ok(h && r);
  return { h, r };
}

test('tunnel handshake: both sides derive matching keys, one per direction', () => {
  const { h, r } = pair();
  const frame = encodeTunnel(TUN_REGISTER, 0, jsonBytes({ v: 2, app: '0.8.0' }));
  const sealed = h.seal(frame);
  assert.ok(!Buffer.from(sealed).includes(Buffer.from('0.8.0')), 'the frame is not readable on the wire');
  assert.deepEqual(r.open(sealed), frame);
  const back = encodeTunnel(31, 7, new TextEncoder().encode('회의 결과를'));
  assert.deepEqual(h.open(r.seal(back)), back);
  // a host frame is not valid in the other direction
  const { h: h2 } = pair();
  assert.throws(() => h2.open(h2.seal(frame)));
});

test('tunnel cipher: forged, damaged, repeated or reordered frames fail', () => {
  const { h, r } = pair();
  const a = h.seal(encodeTunnel(30, 1, jsonBytes({ prefix: 'a' })));
  const b = h.seal(encodeTunnel(30, 2, jsonBytes({ prefix: 'b' })));
  assert.throws(() => r.open(b), 'out of order');
  assert.ok(r.open(a), 'a failed frame does not move the counter');
  const { h: h1, r: r1 } = pair();
  const x = h1.seal(encodeTunnel(30, 1, jsonBytes({})));
  const bad = x.slice();
  bad[3]! ^= 1;
  assert.throws(() => r1.open(bad), 'damaged');
  assert.ok(r1.open(x));
  assert.throws(() => r1.open(x), 'repeated');
  assert.throws(() => r1.open(new Uint8Array(10)), 'short');
});

test('tunnel hello: other versions, bad keys and the all-zero key are refused', () => {
  const hs = new TunnelHandshake('relay');
  assert.equal(decodeTunnel(hs.hello)!.type, TUN_HELLO);
  assert.equal(hs.finish(encodeTunnel(TUN_REGISTER, 0, jsonBytes({ v: 1, app: '0.8.0', cookie: 'rc_sid_0123abcd' }))), null, 'a version 1 host');
  assert.equal(hs.finish(encodeTunnel(TUN_HELLO, 0, jsonBytes({ v: 1, k: toBase64Url(new Uint8Array(32).fill(9)) }))), null, 'other version');
  assert.equal(hs.finish(encodeTunnel(TUN_HELLO, 0, jsonBytes({ v: 2, k: 'abc' }))), null, 'short key');
  assert.equal(hs.finish(tunnelHello(new Uint8Array(32))), null, 'all-zero key (no shared secret)');
  assert.equal(hs.finish(new Uint8Array(3)), null);
});
