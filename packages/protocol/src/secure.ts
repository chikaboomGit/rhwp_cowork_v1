// LAN encryption of the WebSocket (docs/lan-encryption.md): wire layout shared by the
// server (node:crypto) and the editor (@noble). The cipher is ChaCha20-Poly1305, keys come
// from HKDF-SHA256; this file holds only the layout, so both implementations agree on it.
//
//   C->S text  {"t":"hello","v":1,"n":<16 random bytes, base64url>}
//   S->C text  {"t":"hello","v":1,"n":<16 random bytes, base64url>}
//   keys       HKDF-SHA256(ikm = session key, salt = client nonce || server nonce, info = INFO_*), 32 bytes each
//   C->S frame seal({"t":"auth"})          the server attaches the user only after this opens
//   then       every message in both directions is a binary frame:
//              ChaCha20-Poly1305(key of the direction, nonce = 4 zero bytes || 8-byte big-endian counter,
//                                plaintext = 1 kind byte (0 text, 1 binary) || payload) = ciphertext || 16-byte tag
// The counter starts at 0 in each direction and counts frames, so a dropped, repeated or
// reordered frame fails to open and the connection is closed.

export const SECURE_VERSION = 1;
export const KEY_BYTES = 32;
export const HELLO_NONCE_BYTES = 16;
export const TAG_BYTES = 16;
export const INFO_C2S = 'rhwp-cowork v1 c2s';
export const INFO_S2C = 'rhwp-cowork v1 s2c';
export const AUTH_TEXT = '{"t":"auth"}';
export const KIND_TEXT = 0;
export const KIND_BINARY = 1;

/** WebSocket close codes of the handshake. */
export const CLOSE_BAD_HELLO = 4400;
export const CLOSE_BAD_KEY = 4401;
export const CLOSE_HANDSHAKE_TIMEOUT = 4408;

/** The session key travels in the URL fragment (never sent to the server): `#k=<43 base64url chars>`. */
export const KEY_FRAGMENT = /^#k=([A-Za-z0-9_-]{43})$/;

export interface Plain {
  kind: number;
  payload: Uint8Array;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let j = 0; j < chars; j++) out += B64[(n >> (18 - 6 * j)) & 63];
  }
  return out;
}

/** Decode unpadded base64url; null for anything else. */
export function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((s.length * 6) / 8));
  let acc = 0;
  let bits = 0;
  let k = 0;
  for (const c of s) {
    acc = (acc << 6) | B64.indexOf(c);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[k++] = (acc >> bits) & 255;
    }
  }
  return out;
}

export function helloText(nonce: Uint8Array): string {
  return JSON.stringify({ t: 'hello', v: SECURE_VERSION, n: toBase64Url(nonce) });
}

/** The peer's hello nonce, or null when the message is not a hello of this version. */
export function parseHello(text: string): Uint8Array | null {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const h = m as { t?: unknown; v?: unknown; n?: unknown };
  if (h.t !== 'hello' || h.v !== SECURE_VERSION || typeof h.n !== 'string') return null;
  const n = fromBase64Url(h.n);
  return n && n.length === HELLO_NONCE_BYTES ? n : null;
}

export function helloSalt(clientNonce: Uint8Array, serverNonce: Uint8Array): Uint8Array {
  const salt = new Uint8Array(clientNonce.length + serverNonce.length);
  salt.set(clientNonce, 0);
  salt.set(serverNonce, clientNonce.length);
  return salt;
}

/** 12-byte AEAD nonce of frame number `counter`. */
export function frameNonce(counter: number): Uint8Array {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setBigUint64(4, BigInt(counter));
  return n;
}

export function packPlain(kind: number, payload: Uint8Array): Uint8Array {
  const p = new Uint8Array(payload.length + 1);
  p[0] = kind;
  p.set(payload, 1);
  return p;
}

export function unpackPlain(plain: Uint8Array): Plain {
  const kind = plain[0];
  if (kind !== KIND_TEXT && kind !== KIND_BINARY) throw new Error('bad frame kind');
  return { kind, payload: plain.subarray(1) };
}
