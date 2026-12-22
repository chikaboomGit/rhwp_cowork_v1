// Relay server ("우체부", docs/relay-server.md): the tunnel between a host and the relay, and the
// rules the relay applies to everything it passes on. Pure TypeScript shared by the relay
// (packages/server/src/relay-server.ts), the host side (relay-client.ts) and the tests.
//
// The host opens one WebSocket to the relay (ws://<relay>:<port>/tunnel) and keeps it. Every message
// on it is a binary frame:  1 byte type || 4-byte big-endian stream id || payload.
// Control payloads are UTF-8 JSON; TUN_WS_MSG carries 1 kind byte (0 text, 1 binary) || data.
//
// The tunnel is encrypted (docs/relay-server.md 3.3): each side first sends a plain TUN_HELLO with a
// fresh X25519 public key; both derive two keys with HKDF-SHA256(ikm = shared secret,
// salt = host key || relay key, info = TUNNEL_INFO_*), and every later message is a whole tunnel
// frame sealed with ChaCha20-Poly1305 (nonce = 4 zero bytes || 8-byte frame counter, like secure.ts).
// This keeps the network between host and relay from reading the tunnel; it does not prove who the
// relay is (no pinned key), and the relay itself reads everything it forwards.
//
// The relay only forwards a fixed set of requests (RELAY_ROUTES below), rebuilds every response from
// validated fields and serves the editor and join page from its own, hash-checked files. WebSocket
// contents stay end-to-end encrypted between editor and host (secure.ts); the relay only checks
// their shape: a hello text first, then sealed binary frames.
//
// Autocomplete (docs/autocomplete.md): when the relay was started with a model server (--vllm-url),
// a host may ask it for completions (TUN_LLM_*). The host sends only the text around a caret; the
// relay builds the prompt itself and streams the model's text back. The relay reads this text; the
// model server should be reached over https (--vllm-url https://...).

import { checkFeedback, codePoints, COMPLETE_CANDIDATES, COMPLETE_MAX_OUTPUT, type CompletionFeedback } from './complete.ts';
import { fromBase64Url, parseHello, TAG_BYTES, toBase64Url } from './secure.ts';

/** Version of the tunnel protocol (not the app version). 2: encrypted tunnel. */
export const TUNNEL_VERSION = 2;

export const TUN_REGISTER = 1; // host -> relay   RegisterMsg
export const TUN_ASSIGNED = 2; // relay -> host   AssignedMsg
export const TUN_REFUSED = 3; // relay -> host    RefusedMsg
export const TUN_API = 10; // relay -> host       ApiRequest            (id = request)
export const TUN_API_RESULT = 11; // host -> relay ApiResult            (id = request)
export const TUN_WS_OPEN = 20; // relay -> host   WsOpenMsg             (id = connection)
export const TUN_WS_ACCEPT = 21; // host -> relay {}
export const TUN_WS_REFUSE = 22; // host -> relay {status}
export const TUN_WS_MSG = 23; // both            kind byte || data
export const TUN_WS_CLOSE = 24; // both          {code}
export const TUN_LLM_REQ = 30; // host -> relay  CompletionContext (+ explicit: Ctrl+Space) (id = request)
export const TUN_LLM_CHUNK = 31; // relay -> host suggestion slot byte || UTF-8 text (new model output, 0.8.4: streamed slots)
export const TUN_LLM_END = 32; // relay -> host  LlmEndMsg
export const TUN_LLM_CANCEL = 33; // host -> relay {}
export const TUN_LLM_FEEDBACK = 34; // host -> relay LlmFeedbackMsg   (id = the answered request)
export const TUN_HELLO = 40; // both, plain     TunnelHello            (first frame of each side)

/** X25519 public keys and the derived keys are 32 bytes. */
export const TUNNEL_KEY_BYTES = 32;
export const TUNNEL_INFO_H2R = 'rhwp-cowork tunnel v2 h2r';
export const TUNNEL_INFO_R2H = 'rhwp-cowork tunnel v2 r2h';

/** Largest WebSocket message the relay passes on (either direction). */
export const RELAY_MAX_WS_MESSAGE = 256 * 1024 * 1024; // same as the host (http.ts maxPayloadBytes)
/** Largest tunnel frame: a WebSocket message plus headers and the AEAD tag. */
export const RELAY_MAX_TUNNEL_FRAME = RELAY_MAX_WS_MESSAGE + 64;
/** A sealed frame is at least the kind byte plus the AEAD tag. */
export const MIN_SEALED_FRAME = 1 + TAG_BYTES;
/** The hello text is small: {"t":"hello","v":1,"n":<22 chars>}. */
export const MAX_HELLO_TEXT = 256;
/** POST /api/join body limit (same as the host's readJson). */
export const MAX_JOIN_BODY = 16 * 1024;
/** Close code asking the editor to reconnect later (host temporarily away). */
export const CLOSE_TRY_AGAIN = 1013;

export const DEFAULT_RELAY_PORT = 7800;
/** Co-editing sessions on one relay at one time (0.9.0: they share one port, told apart by room). */
export const DEFAULT_RELAY_MAX_SESSIONS = 100;

// ------------------------------------------------------------------- rooms
//
// 0.9.0: every session of a relay shares one port. The relay gives each registered host a room
// (12 hex) and everything of that session goes under /s/<room>/: the join page /s/<room>/j/<token>,
// /s/<room>/api/invite/<token>, /s/<room>/api/join, the editor page /s/<room>/edit/ and
// /s/<room>/ws. The editor's and join page's other files (/edit/assets/..., /join/...) are the
// relay's own and shared by all rooms. Cookies are scoped to Path=/s/<room>/.

export const ROOM_RE = /^[0-9a-f]{12}$/;

/** "/s/<room>" when `pathname` lies in a relay room, else '' (direct links have no prefix). */
export function roomBase(pathname: string): string {
  const m = /^\/s\/([0-9a-f]{12})(?:\/|$)/.exec(pathname);
  return m ? `/s/${m[1]}` : '';
}

// ------------------------------------------------------------------ framing

export interface TunnelFrame {
  type: number;
  id: number;
  payload: Uint8Array;
}

export function encodeTunnel(type: number, id: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, id >>> 0);
  out.set(payload, 5);
  return out;
}

export function decodeTunnel(buf: Uint8Array): TunnelFrame | null {
  if (buf.length < 5) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { type: buf[0]!, id: view.getUint32(1), payload: buf.subarray(5) };
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export function jsonBytes(value: unknown): Uint8Array {
  return enc.encode(JSON.stringify(value));
}

/** Parse a JSON object payload; null for anything else (bad UTF-8, arrays, primitives). */
export function parseJsonObject(bytes: Uint8Array, max = 64 * 1024): Record<string, unknown> | null {
  if (bytes.length > max) return null;
  try {
    const v = JSON.parse(dec.decode(bytes)) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function encodeWsMsg(binary: boolean, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 1);
  out[0] = binary ? 1 : 0;
  out.set(data, 1);
  return out;
}

export function decodeWsMsg(payload: Uint8Array): { binary: boolean; data: Uint8Array } | null {
  if (payload.length < 1 || payload[0]! > 1) return null;
  return { binary: payload[0] === 1, data: payload.subarray(1) };
}

/** The plain hello frame: {v, k: X25519 public key (base64url)}. */
export function tunnelHello(publicKey: Uint8Array): Uint8Array {
  return encodeTunnel(TUN_HELLO, 0, jsonBytes({ v: TUNNEL_VERSION, k: toBase64Url(publicKey) }));
}

/** The peer's public key from its hello frame; null for anything else (other versions included). */
export function parseTunnelHello(bytes: Uint8Array): Uint8Array | null {
  const f = decodeTunnel(bytes);
  if (!f || f.type !== TUN_HELLO) return null;
  const o = parseJsonObject(f.payload, 256);
  if (!o || o.v !== TUNNEL_VERSION || typeof o.k !== 'string') return null;
  const k = fromBase64Url(o.k);
  return k && k.length === TUNNEL_KEY_BYTES ? k : null;
}

// ----------------------------------------------------------------- versions

/**
 * App versions the tunnel and the trust server accept: x.y.z, x.y.z-dev (test builds before 0.9.6) or
 * x.y.z-dev-buildYYYYMMDDHHMMSS (test builds since 0.9.6, user decision 2026-12-23).
 */
export const APP_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(-dev(-build\d{14})?)?$/;

/**
 * Compare app versions: 0.7.1-dev < 0.7.1-dev-build<older> < 0.7.1-dev-build<newer> < 0.7.1 < 0.7.2
 * (test builds of one version by their build time).
 */
export function compareVersions(a: string, b: string): number {
  const re = /^(\d+)\.(\d+)\.(\d+)(-dev(?:-build(\d{14}))?)?$/;
  const pa = re.exec(a);
  const pb = re.exec(b);
  if (!pa || !pb) throw new Error(`not a version: ${pa ? b : a}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  const rank = (p: RegExpExecArray) => (p[4] ? (p[5] ?? '0') : '9'.repeat(15));
  const ra = rank(pa);
  const rb = rank(pb);
  return ra === rb ? 0 : ra < rb ? -1 : 1;
}

// ------------------------------------------------------------------ cookies

/** Per-session cookie name (http.ts); on a relay the cookie is also scoped to its room (Path=/s/<room>/). */
export const SESSION_COOKIE_NAME_RE = /^rc_sid_[0-9a-f]{8}$/;
/** Session ids are newSecret(24): 32 base64url characters. */
export const SESSION_COOKIE_VALUE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** `path` is "/" on the host itself and "/s/<room>/" on a relay (the cookie stays in its room). */
export function sessionCookieHeader(name: string, value: string, path = '/'): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=${path}`;
}

/** The value of cookie `name` in a Cookie header when it has the session id shape, else null. */
export function pickCookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    return SESSION_COOKIE_VALUE_RE.test(v) ? v : null;
  }
  return null;
}

// ----------------------------------------------------------------- messages

export type VersionPolicy = 'same' | 'verified';

export interface RegisterMsg {
  v: number;
  /** App version of the host (packages/desktop/package.json or the dev build's "-dev" version). */
  app: string;
  /** The host's session cookie name (rc_sid_<8 hex>): the only cookie the relay passes on. */
  cookie: string;
  /** Reconnect token from an earlier `assigned`, to get the same room back. */
  resume?: string;
}

export interface AssignedMsg {
  /** The port participants use (shared by every session of the relay). */
  port: number;
  /** This session's room: links are http://<relay>:<port>/s/<room>/j/<token>#k=... */
  room: string;
  resume: string;
  /** The relay's own app version (the update check compares against it). */
  relay: string;
  policy: VersionPolicy;
  /** The relay answers autocomplete requests (TUN_LLM_REQ). */
  llm?: boolean;
  /** The relay records suggestion choices for training (--train-db, TUN_LLM_FEEDBACK). */
  train?: boolean;
}

export type RefusedReason = 'version' | 'unknown-version' | 'full' | 'busy' | 'blocked' | 'bad-request';

export interface RefusedMsg {
  reason: RefusedReason;
  /** The relay's app version, for 'version' / 'unknown-version'. */
  relay?: string;
}

export function parseRegister(o: Record<string, unknown> | null): RegisterMsg | null {
  if (!o || o.v !== TUNNEL_VERSION) return null;
  if (typeof o.app !== 'string' || !APP_VERSION_RE.test(o.app)) return null;
  if (typeof o.cookie !== 'string' || !SESSION_COOKIE_NAME_RE.test(o.cookie)) return null;
  if (o.resume !== undefined && (typeof o.resume !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(o.resume))) return null;
  return { v: o.v, app: o.app, cookie: o.cookie, ...(o.resume ? { resume: o.resume as string } : {}) };
}

export function parseAssigned(o: Record<string, unknown> | null): AssignedMsg | null {
  if (!o || !isPort(o.port) || typeof o.room !== 'string' || !ROOM_RE.test(o.room)) return null;
  if (typeof o.resume !== 'string' || typeof o.relay !== 'string' || !APP_VERSION_RE.test(o.relay)) return null;
  if (o.policy !== 'same' && o.policy !== 'verified') return null;
  return { port: o.port, room: o.room, resume: o.resume, relay: o.relay, policy: o.policy, ...(o.llm === true ? { llm: true } : {}), ...(o.llm === true && o.train === true ? { train: true } : {}) };
}

/** TUN_LLM_CHUNK payload: which suggestion (model choice index) and its new text. */
export function encodeLlmChunk(i: number, text: string): Uint8Array {
  const t = new TextEncoder().encode(text);
  const out = new Uint8Array(1 + t.length);
  out[0] = i;
  out.set(t, 1);
  return out;
}

/** Null for anything else (an index out of range, e.g. a plain-text chunk of an older relay). */
export function decodeLlmChunk(p: Uint8Array): { i: number; text: string } | null {
  if (p.length < 2 || p[0]! >= COMPLETE_CANDIDATES) return null;
  return { i: p[0]!, text: new TextDecoder().decode(p.subarray(1)) };
}

/** TUN_LLM_FEEDBACK payload: the editor's feedback and a per-session pseudonym of the user (no name). */
export type LlmFeedbackMsg = CompletionFeedback & { user: string };

export function parseLlmFeedback(o: Record<string, unknown> | null): LlmFeedbackMsg | null {
  const fb = checkFeedback(o);
  if (!fb || typeof o?.user !== 'string' || !/^[0-9a-f]{8,16}$/.test(o.user)) return null;
  return { ...fb, user: o.user };
}

/** Why a completion ended without text. */
export type LlmEndReason = 'unavailable' | 'busy' | 'timeout' | 'error' | 'bad-request';
const LLM_END_REASONS: readonly string[] = ['unavailable', 'busy', 'timeout', 'error', 'bad-request'];

export interface LlmEndMsg {
  ok: boolean;
  reason?: LlmEndReason;
  /**
   * (0.8.4) The suggestions to show, in order, as the relay picked them (pickSuggestions: the
   * streamed ones stay, at least COMPLETE_MIN_SHOWN, beyond that only over the quality bar).
   */
  final?: string[];
  /** (0.8.4) An automatic request whose suggestions all stayed under the floor: show nothing, fill nothing. */
  gated?: boolean;
}

/** A final suggestion list within the limits, or null. */
export function checkFinalList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > COMPLETE_CANDIDATES) return null;
  if (!v.every((t) => typeof t === 'string' && t !== '' && codePoints(t) <= COMPLETE_MAX_OUTPUT)) return null;
  return v as string[];
}

export function parseLlmEnd(o: Record<string, unknown> | null): LlmEndMsg | null {
  if (!o || typeof o.ok !== 'boolean') return null;
  const reason = typeof o.reason === 'string' && LLM_END_REASONS.includes(o.reason) ? (o.reason as LlmEndReason) : undefined;
  const final = o.ok && o.final !== undefined ? checkFinalList(o.final) : null;
  return { ok: o.ok, ...(reason ? { reason } : {}), ...(final ? { final } : {}), ...(o.ok && o.gated === true ? { gated: true } : {}) };
}

const REFUSED: readonly string[] = ['version', 'unknown-version', 'full', 'busy', 'blocked', 'bad-request'];

export function parseRefused(o: Record<string, unknown> | null): RefusedMsg | null {
  if (!o || typeof o.reason !== 'string' || !REFUSED.includes(o.reason)) return null;
  const relay = typeof o.relay === 'string' && APP_VERSION_RE.test(o.relay) ? o.relay : undefined;
  return { reason: o.reason as RefusedReason, ...(relay ? { relay } : {}) };
}

/** A request the relay passes to the host (only the two JSON APIs of the join page). */
export interface ApiRequest {
  method: 'GET' | 'POST';
  /** /api/invite/<token> or /api/join */
  path: string;
  /** Value of the session cookie (when present and well-formed). */
  cookie?: string;
  /** Participant address as seen by the relay. */
  ip: string;
  /** POST body (UTF-8 JSON text, at most MAX_JOIN_BODY bytes). */
  body?: string;
}

export interface ApiResult {
  status: number;
  body: unknown;
  /** New session cookie value (the relay builds the header itself). */
  setCookie?: string;
}

const INVITE_PATH = /^\/api\/invite\/[A-Za-z0-9_-]{1,128}$/;

export function parseApiRequest(o: Record<string, unknown> | null): ApiRequest | null {
  if (!o || typeof o.ip !== 'string' || o.ip.length > 64) return null;
  const cookie = typeof o.cookie === 'string' && SESSION_COOKIE_VALUE_RE.test(o.cookie) ? o.cookie : undefined;
  if (o.method === 'GET' && typeof o.path === 'string' && INVITE_PATH.test(o.path) && o.body === undefined) {
    return { method: 'GET', path: o.path, ip: o.ip, ...(cookie ? { cookie } : {}) };
  }
  if (o.method === 'POST' && o.path === '/api/join' && typeof o.body === 'string' && o.body.length <= MAX_JOIN_BODY) {
    return { method: 'POST', path: '/api/join', ip: o.ip, body: o.body, ...(cookie ? { cookie } : {}) };
  }
  return null;
}

export function parseApiResult(o: Record<string, unknown> | null): ApiResult | null {
  if (!o || !Number.isInteger(o.status) || (o.status as number) < 200 || (o.status as number) > 599) return null;
  if (o.setCookie !== undefined && (typeof o.setCookie !== 'string' || !SESSION_COOKIE_VALUE_RE.test(o.setCookie))) return null;
  return { status: o.status as number, body: o.body, ...(o.setCookie ? { setCookie: o.setCookie as string } : {}) };
}

const INVITE_STATUS: readonly string[] = ['ok', 'invalid-token', 'expired'];

/**
 * The host's answer to GET /api/invite/<token>, rebuilt from checked fields only (the join page shows
 * `doc` as text). `app` is the relay's own: it offers its own exe, never the host's.
 */
export function checkInviteBody(body: unknown, relayHasApp: boolean): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.status !== 'string' || !INVITE_STATUS.includes(b.status)) return null;
  const out: Record<string, unknown> = { status: b.status, app: relayHasApp };
  if (b.status !== 'invalid-token') {
    if (typeof b.doc !== 'string' || b.doc.length > 255) return null;
    if (typeof b.expiresAt !== 'number' || !Number.isFinite(b.expiresAt)) return null;
    out.doc = b.doc;
    out.expiresAt = b.expiresAt;
  }
  return out;
}

const JOIN_REASONS: readonly string[] = ['invalid-token', 'expired', 'full', 'rate-limited', 'bad-name', 'name-taken', 'denied', 'bad-request'];

/** The host's answer to POST /api/join: {ok:true, redirect:'/edit/'} (with a cookie) or {ok:false, reason}. */
export function checkJoinBody(body: unknown, hasCookie: boolean): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.ok === true) return hasCookie && b.redirect === '/edit/' ? { ok: true, redirect: '/edit/' } : null;
  if (b.ok === false && typeof b.reason === 'string' && JOIN_REASONS.includes(b.reason)) return { ok: false, reason: b.reason };
  return null;
}

// -------------------------------------------------------------- websockets

/** First message of an editor or host WebSocket: the plain hello of secure.ts. */
export function isHelloMessage(binary: boolean, data: Uint8Array): boolean {
  if (binary || data.length > MAX_HELLO_TEXT) return false;
  try {
    return parseHello(dec.decode(data)) !== null;
  } catch {
    return false;
  }
}

/** Every later message must be a sealed binary frame. */
export function isSealedMessage(binary: boolean, data: Uint8Array): boolean {
  return binary && data.length >= MIN_SEALED_FRAME && data.length <= RELAY_MAX_WS_MESSAGE;
}

/** Close codes passed on as they are; anything else becomes 1000. */
export function relayCloseCode(code: unknown): number {
  return Number.isInteger(code) && ((code as number) === 1000 || (code as number) === 1001 || ((code as number) >= 4000 && (code as number) <= 4999))
    ? (code as number)
    : 1000;
}

// ------------------------------------------------------------------ routes

export type RelayRoute =
  // one session, under /s/<room>/ (the path after the room is what the host sees)
  | { t: 'join-page'; room: string } // GET /s/<room>/ and /s/<room>/j/<token>: the join page (or the editor with a session)
  | { t: 'edit-page'; room: string; file: string } // GET /s/<room>/edit/...: the editor page
  | { t: 'invite'; room: string; path: string } // GET /s/<room>/api/invite/<token>
  | { t: 'join'; room: string; path: string } // POST /s/<room>/api/join
  // shared by every session: the relay's own files and its version
  | { t: 'download-page' } // GET /, /index.html, /download: "전용 프로그램 받기"
  | { t: 'join-file'; file: string } // GET /join/<file>
  | { t: 'edit'; file: string } // GET /edit/<file>: editor files (the page itself only inside a room)
  | { t: 'app' } // GET /download/app, /relay/app: the relay's own exe
  | { t: 'version' } // GET /relay/version
  | { t: 'forms' } // GET /relay/forms: the relay's forms (양식), for hosts (download only, user decision 2026-12-22)
  | { t: 'form'; id: string }; // GET /relay/forms/<id>: one of them

/** The room of /s/<room>/... and the path after it ('/' for /s/<room>); null outside rooms. */
export function roomPath(path: string): { room: string; rest: string } | null {
  const m = /^\/s\/([0-9a-f]{12})(\/.*)?$/.exec(path);
  return m ? { room: m[1]!, rest: m[2] ?? '/' } : null;
}

/** What the relay does with a request; null = refuse (404/405) without asking the host. */
export function relayRoute(method: string, path: string): RelayRoute | null {
  if (method !== 'GET' && method !== 'POST') return null;
  const inRoom = roomPath(path);
  if (inRoom) {
    const { room, rest } = inRoom;
    if (method === 'POST') return rest === '/api/join' ? { t: 'join', room, path: rest } : null;
    if (rest === '/' || rest === '/index.html' || /^\/j\/[A-Za-z0-9_-]{1,128}$/.test(rest)) return { t: 'join-page', room };
    if (rest === '/edit' || rest.startsWith('/edit/')) return { t: 'edit-page', room, file: rest.slice('/edit/'.length) };
    if (INVITE_PATH.test(rest)) return { t: 'invite', room, path: rest };
    return null;
  }
  if (method !== 'GET') return null;
  if (path === '/' || path === '/index.html' || path === '/download') return { t: 'download-page' };
  if (path.startsWith('/join/')) return { t: 'join-file', file: path.slice('/join/'.length) };
  if (path.startsWith('/edit/')) return { t: 'edit', file: path.slice('/edit/'.length) };
  if (path === '/download/app' || path === '/relay/app') return { t: 'app' };
  if (path === '/relay/version') return { t: 'version' };
  if (path === '/relay/forms') return { t: 'forms' };
  if (path.startsWith('/relay/forms/')) {
    let id: string;
    try {
      id = decodeURIComponent(path.slice('/relay/forms/'.length));
    } catch {
      return null;
    }
    return id && id.length <= 64 && !/[\\/:*?"<>|\u0000-\u001f]/.test(id) && !id.startsWith('.') ? { t: 'form', id } : null;
  }
  return null;
}

// ------------------------------------------------------------ ports, CIDRs

function isPort(x: unknown): x is number {
  return Number.isInteger(x) && (x as number) >= 1024 && (x as number) <= 65535;
}

export interface PortRange {
  from: number;
  to: number;
}

/** "7801-7899" (or one port "7801"); null when malformed, outside 1024..65535 or wider than 1000 ports. */
export function parsePortRange(s: string): PortRange | null {
  const m = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5}))?\s*$/.exec(s);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (!isPort(from) || !isPort(to) || to < from || to - from >= 1000) return null;
  return { from, to };
}

export function parsePort(s: string | number): number | null {
  const n = typeof s === 'number' ? s : /^\s*\d{1,5}\s*$/.test(s) ? Number(s) : NaN;
  return isPort(n) ? n : null;
}

export interface Cidr {
  base: number;
  mask: number;
}

function ipv4(ip: string): number | null {
  if (ip === '::1') return 0x7f000001;
  const p = ip.replace(/^::ffff:/i, '').split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s) || Number(s) > 255) return null;
    n = n * 256 + Number(s);
  }
  return n >>> 0;
}

/** "10.1.0.0/16, 192.168.5.7" -> CIDRs (IPv4); null when any entry is malformed. Empty string -> []. */
export function parseCidrList(s: string): Cidr[] | null {
  const out: Cidr[] = [];
  for (const raw of s.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const [addr, bits] = item.split('/');
    const n = ipv4(addr ?? '');
    const b = bits === undefined ? 32 : /^\d{1,2}$/.test(bits) ? Number(bits) : NaN;
    if (n === null || !(b >= 0 && b <= 32)) return null;
    const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
    out.push({ base: (n & mask) >>> 0, mask });
  }
  return out;
}

/** True when `list` is empty (no restriction) or `ip` falls in one of its ranges. */
export function ipAllowed(ip: string, list: readonly Cidr[]): boolean {
  if (!list.length) return true;
  const n = ipv4(ip);
  if (n === null) return false;
  return list.some((c) => ((n & c.mask) >>> 0) === c.base);
}
