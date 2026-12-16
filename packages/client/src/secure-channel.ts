// Editor side of the encrypted WebSocket (layout: packages/protocol/src/secure.ts,
// design: docs/lan-encryption.md). The editor page is plain http on the LAN, which is not a
// secure context, so crypto.subtle is missing: the cipher comes from @noble (pure JS, MIT).

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  fromBase64Url,
  frameNonce,
  helloSalt,
  HELLO_NONCE_BYTES,
  INFO_C2S,
  INFO_S2C,
  KEY_BYTES,
  KEY_FRAGMENT,
  packPlain,
  roomBase,
  TAG_BYTES,
  unpackPlain,
  type Plain,
} from '../../protocol/src/index.ts';

const utf8 = (s: string) => new TextEncoder().encode(s);

export class ClientChannel {
  private sendKey: Uint8Array;
  private recvKey: Uint8Array;
  private sent = 0;
  private received = 0;

  constructor(key: Uint8Array, clientNonce: Uint8Array, serverNonce: Uint8Array) {
    if (key.length !== KEY_BYTES) throw new Error('bad session key');
    const salt = helloSalt(clientNonce, serverNonce);
    this.sendKey = hkdf(sha256, key, salt, utf8(INFO_C2S), KEY_BYTES);
    this.recvKey = hkdf(sha256, key, salt, utf8(INFO_S2C), KEY_BYTES);
  }

  static nonce(): Uint8Array {
    return crypto.getRandomValues(new Uint8Array(HELLO_NONCE_BYTES));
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

/**
 * sessionStorage entry of this page's key. Every room of a relay shares one origin (0.9.0), so the
 * key is kept per room: going back to another session in the same tab finds that session's key.
 */
function storeName(): string {
  const room = roomBase(location.pathname);
  return room ? `rhwp-cowork-key:${room}` : 'rhwp-cowork-key';
}

/**
 * The session key of this tab: taken from the address (`#k=...`, left by the join page or the
 * host sign-in), kept in sessionStorage for reloads and removed from the address bar.
 */
export function takeSessionKey(): Uint8Array | null {
  const STORE = storeName();
  const m = KEY_FRAGMENT.exec(location.hash);
  if (m) {
    try {
      sessionStorage.setItem(STORE, m[1]!);
    } catch {
      /* storage disabled: the key still works for this page */
    }
    history.replaceState(history.state, '', location.pathname + location.search);
    return fromBase64Url(m[1]!);
  }
  let saved: string | null = null;
  try {
    saved = sessionStorage.getItem(STORE);
  } catch {
    saved = null;
  }
  const key = saved ? fromBase64Url(saved) : null;
  return key && key.length === KEY_BYTES ? key : null;
}
