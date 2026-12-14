// Server side of the encrypted WebSocket (layout: packages/protocol/src/secure.ts,
// design: docs/lan-encryption.md). The host runs inside Electron, whose Node uses BoringSSL:
// node:crypto has no 'chacha20-poly1305' there ("Unknown cipher"), so the cipher comes from
// @noble/ciphers like in the editor; HKDF and random bytes stay with node:crypto (both work).

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdfSync, randomBytes } from 'node:crypto';
import {
  frameNonce,
  helloSalt,
  INFO_C2S,
  INFO_S2C,
  KEY_BYTES,
  packPlain,
  TAG_BYTES,
  unpackPlain,
  type Plain,
} from '../../protocol/src/index.ts';

export class ServerChannel {
  private sendKey: Uint8Array;
  private recvKey: Uint8Array;
  private sent = 0;
  private received = 0;

  constructor(key: Uint8Array, clientNonce: Uint8Array, serverNonce: Uint8Array) {
    if (key.length !== KEY_BYTES) throw new Error('bad session key');
    const salt = helloSalt(clientNonce, serverNonce);
    this.sendKey = new Uint8Array(hkdfSync('sha256', key, salt, INFO_S2C, KEY_BYTES));
    this.recvKey = new Uint8Array(hkdfSync('sha256', key, salt, INFO_C2S, KEY_BYTES));
  }

  static nonce(): Uint8Array {
    return new Uint8Array(randomBytes(16));
  }

  seal(kind: number, payload: Uint8Array): Uint8Array {
    return chacha20poly1305(this.sendKey, frameNonce(this.sent++)).encrypt(packPlain(kind, payload));
  }

  /** Throws when the frame is forged, damaged, repeated or out of order. */
  open(frame: Uint8Array): Plain {
    if (frame.length < TAG_BYTES + 1) throw new Error('short frame');
    const plain = chacha20poly1305(this.recvKey, frameNonce(this.received)).decrypt(frame);
    this.received++;
    return unpackPlain(plain);
  }
}
