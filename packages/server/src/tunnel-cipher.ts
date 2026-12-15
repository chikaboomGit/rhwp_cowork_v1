// Encryption of the relay tunnel (layout: packages/protocol/src/relay.ts, docs/relay-server.md 3.3).
// Each tunnel connection makes a fresh X25519 key pair; the two hellos give a shared secret, HKDF
// turns it into one key per direction, and every later message is a whole tunnel frame sealed with
// ChaCha20-Poly1305. X25519 and HKDF come from node:crypto (both work in Electron's BoringSSL,
// measured), the cipher from @noble/ciphers (node:crypto has no chacha20-poly1305 there).

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from 'node:crypto';
import {
  frameNonce,
  fromBase64Url,
  helloSalt,
  parseTunnelHello,
  TAG_BYTES,
  toBase64Url,
  TUNNEL_INFO_H2R,
  TUNNEL_INFO_R2H,
  TUNNEL_KEY_BYTES,
  tunnelHello,
} from '../../protocol/src/index.ts';

export class TunnelCipher {
  private sendKey: Uint8Array;
  private recvKey: Uint8Array;
  private sent = 0;
  private received = 0;

  constructor(sendKey: Uint8Array, recvKey: Uint8Array) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
  }

  /** Seal one encoded tunnel frame. */
  seal(frame: Uint8Array): Uint8Array {
    return chacha20poly1305(this.sendKey, frameNonce(this.sent++)).encrypt(frame);
  }

  /** The encoded tunnel frame; throws when the message is forged, damaged, repeated or out of order. */
  open(message: Uint8Array): Uint8Array {
    if (message.length < TAG_BYTES) throw new Error('short tunnel message');
    const frame = chacha20poly1305(this.recvKey, frameNonce(this.received)).decrypt(message);
    this.received++;
    return frame;
  }
}

export class TunnelHandshake {
  /** The plain hello frame to send first. */
  readonly hello: Uint8Array;
  private side: 'host' | 'relay';
  private privateKey: KeyObject;
  private publicKey: Uint8Array;

  constructor(side: 'host' | 'relay') {
    this.side = side;
    const pair = generateKeyPairSync('x25519');
    this.privateKey = pair.privateKey;
    this.publicKey = fromBase64Url(pair.publicKey.export({ format: 'jwk' }).x ?? '')!;
    this.hello = tunnelHello(this.publicKey);
  }

  /** The channel for the peer's hello message; null when it is not a valid hello of this version. */
  finish(peerHello: Uint8Array): TunnelCipher | null {
    const peer = parseTunnelHello(peerHello);
    if (!peer) return null;
    let shared: Uint8Array;
    try {
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: toBase64Url(peer) }, format: 'jwk' });
      shared = new Uint8Array(diffieHellman({ privateKey: this.privateKey, publicKey: key }));
    } catch {
      return null;
    }
    if (shared.every((b) => b === 0)) return null; // a low-order key: no secret at all
    const host = this.side === 'host' ? this.publicKey : peer;
    const relay = this.side === 'host' ? peer : this.publicKey;
    const salt = helloSalt(host, relay);
    const h2r = new Uint8Array(hkdfSync('sha256', shared, salt, TUNNEL_INFO_H2R, TUNNEL_KEY_BYTES));
    const r2h = new Uint8Array(hkdfSync('sha256', shared, salt, TUNNEL_INFO_R2H, TUNNEL_KEY_BYTES));
    return this.side === 'host' ? new TunnelCipher(h2r, r2h) : new TunnelCipher(r2h, h2r);
  }
}
