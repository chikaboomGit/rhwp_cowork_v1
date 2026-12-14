// Server side of the encrypted WebSocket (layout: packages/protocol/src/secure.ts,
// design: docs/lan-encryption.md). node:crypto only.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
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
  private sendKey: Buffer;
  private recvKey: Buffer;
  private sent = 0;
  private received = 0;

  constructor(key: Uint8Array, clientNonce: Uint8Array, serverNonce: Uint8Array) {
    if (key.length !== KEY_BYTES) throw new Error('bad session key');
    const salt = helloSalt(clientNonce, serverNonce);
    this.sendKey = Buffer.from(hkdfSync('sha256', key, salt, INFO_S2C, KEY_BYTES));
    this.recvKey = Buffer.from(hkdfSync('sha256', key, salt, INFO_C2S, KEY_BYTES));
  }

  static nonce(): Uint8Array {
    return new Uint8Array(randomBytes(16));
  }

  seal(kind: number, payload: Uint8Array): Buffer {
    const c = createCipheriv('chacha20-poly1305', this.sendKey, frameNonce(this.sent++), { authTagLength: TAG_BYTES });
    return Buffer.concat([c.update(packPlain(kind, payload)), c.final(), c.getAuthTag()]);
  }

  /** Throws when the frame is forged, damaged, repeated or out of order. */
  open(frame: Uint8Array): Plain {
    if (frame.length < TAG_BYTES + 1) throw new Error('short frame');
    const d = createDecipheriv('chacha20-poly1305', this.recvKey, frameNonce(this.received), { authTagLength: TAG_BYTES });
    d.setAuthTag(frame.subarray(frame.length - TAG_BYTES));
    const plain = Buffer.concat([d.update(frame.subarray(0, frame.length - TAG_BYTES)), d.final()]);
    this.received++;
    return unpackPlain(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
  }
}
