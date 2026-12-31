// HTTP routes and the WebSocket endpoint of the host server.
//
//   GET  /j/<token>             join page (ES5, works in IE11 to show guidance)
//   GET  /api/invite/<token>    invite status for the join page
//   POST /api/join              {token, name, color?} -> personal session cookie
//   GET  /host?key=<adminKey>   loopback only: the host editor window signs in
//   GET  /edit/...              editor (session cookie required)
//   GET  /ws                    WebSocket (session cookie + same-origin required), encrypted with the
//                               participant's session key (docs/lan-encryption.md)
//   GET  /download/app          the desktop program (valid invite or session)
//   GET  /api/me                current participant
//   *    /api/admin/...         loopback + (host session or X-Admin-Key)
//
// The session cookie is named rc_sid_<8 hex> per session: the ports of one relay server share cookies.
// A relay (docs/relay-server.md) reaches only relayApi() and attachRelayed(), never the routes above.

import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData } from 'ws';
import {
  AUTH_TEXT,
  CLOSE_BAD_HELLO,
  CLOSE_BAD_KEY,
  CLOSE_HANDSHAKE_TIMEOUT,
  fromBase64Url,
  helloText,
  KIND_BINARY,
  KIND_TEXT,
  parseHello,
  sessionCookieHeader,
  type ApiRequest,
  type ApiResult,
} from '../../protocol/src/index.ts';
import { safeEqual, type Participant } from './auth.ts';
import { cleanFormName, saveForm } from './forms.ts';
import type { CoworkHub, HubConn } from './hub.ts';
import { listLanAddresses, primaryLanAddress } from './lan.ts';
import { ServerChannel } from './secure-channel.ts';

/** Prefix of the per-session cookie name (rc_sid_<8 hex>). */
export const SESSION_COOKIE_PREFIX = 'rc_sid_';

/** What connected() needs from a WebSocket: the `ws` package's socket or a relayed one (relay-client.ts). */
export interface WsLike {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array, opts?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', fn: (data: RawData, isBinary: boolean) => void): unknown;
  on(event: 'close' | 'pong', fn: () => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
}

/** Relay connection state shown in the share panel (set by startHost, relay-client.ts). */
export interface RelayControl {
  state(): Record<string, unknown>;
  connect(address: string): void;
  disconnect(): void;
}

export interface HttpOptions {
  /** Built editor (packages/client build output). */
  editorDir: string;
  /** Join page directory (packages/join-page). */
  joinDir: string;
  /** Path of the running rhwp-cowork.exe, offered at /download/app. */
  appExePath?: string;
  /** Name shown in the host's notices / logs. */
  hostName?: string;
  /** The host's author colour (#rrggbb, kept if free). */
  hostColor?: string;
  maxPayloadBytes?: number;
  /** Close a connection whose send buffer grows beyond this (slow client). */
  maxBufferedBytes?: number;
  heartbeatMs?: number;
  /** Time allowed for the encryption handshake of a new WebSocket. */
  handshakeMs?: number;
  /** Preferred LAN address for invite links. */
  lanAddress?: string;
  log?: (line: string) => void;
  /** Folder for "양식으로 저장" (forms.ts); absent (or a DRM session): the host cannot save forms. */
  formsDir?: string;
}

export const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// The editor needs WebAssembly compilation, inline styles (canvas layout) and blob/data images.
// Checked against the real build in phase 0 (docs/rhwp-internals.md).
export const EDITOR_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export const JOIN_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function isLoopback(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function clientIp(req: IncomingMessage): string {
  return (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
}

/** Resolve `rel` inside `root`, refusing traversal. */
export function safeJoin(root: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const base = resolve(root);
  const p = resolve(base, normalize(`.${sep}${decoded}`));
  return p === base || p.startsWith(base + sep) ? p : null;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', extra);
}

function redirect(res: ServerResponse, location: string, extra: Record<string, string> = {}): void {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...extra });
  res.end();
}

async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('bad body');
  return v as Record<string, unknown>;
}

export function serveFile(res: ServerResponse, path: string, csp?: string, cache = 'no-cache'): boolean {
  let st;
  try {
    st = statSync(path);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  res.writeHead(200, {
    'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': String(st.size),
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(csp ? { 'Content-Security-Policy': csp } : {}),
  });
  createReadStream(path).pipe(res);
  return true;
}

export class CoworkHttp {
  readonly server: Server;
  /** This session's cookie name: rc_sid_<8 hex>. */
  readonly cookieName = `${SESSION_COOKIE_PREFIX}${randomBytes(4).toString('hex')}`;
  private relay: RelayControl | null = null;
  private wss: WebSocketServer;
  private hub: CoworkHub;
  private opts: HttpOptions;
  private port = 0;
  private lan: string | undefined;
  private heartbeat: ReturnType<typeof setInterval>;
  private alive = new WeakMap<WsLike, boolean>();

  constructor(hub: CoworkHub, opts: HttpOptions) {
    this.hub = hub;
    this.opts = opts;
    this.lan = opts.lanAddress;
    this.server = createServer((req, res) => {
      this.route(req, res).catch((err: Error) => {
        this.log(`http error ${req.method} ${req.url}: ${err.message}`);
        if (!res.headersSent) json(res, 500, { ok: false, error: 'server-error' });
        else res.destroy();
      });
    });
    this.server.headersTimeout = 20_000;
    this.server.requestTimeout = 120_000;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayloadBytes ?? 256 * 1024 * 1024, perMessageDeflate: false });
    this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head));
    this.heartbeat = setInterval(() => this.beat(), opts.heartbeatMs ?? 30_000);
    this.heartbeat.unref?.();
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  /** Listen on `port` or the next free one (up to +20). Resolves with the bound port. */
  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolveListen, rejectListen) => {
      let attempt = 0;
      const tryPort = (p: number) => {
        const onError = (err: NodeJS.ErrnoException) => {
          this.server.off('listening', onListening);
          if (err.code === 'EADDRINUSE' && port !== 0 && attempt < 20) {
            attempt += 1;
            tryPort(p + 1);
          } else {
            rejectListen(err);
          }
        };
        const onListening = () => {
          this.server.off('error', onError);
          const addr = this.server.address();
          this.port = typeof addr === 'object' && addr ? addr.port : p;
          resolveListen(this.port);
        };
        this.server.once('error', onError);
        this.server.once('listening', onListening);
        this.server.listen(p, host);
      };
      tryPort(port);
    });
  }

  get boundPort(): number {
    return this.port;
  }

  setLanAddress(address: string): void {
    this.lan = address;
  }

  /** The link to hand out: the session key rides in the fragment, which browsers never send. */
  inviteUrl(): string {
    const inv = this.hub.auth.inviteInfo();
    return `http://${primaryLanAddress(this.lan)}:${this.port}/j/${inv.token}#k=${inv.key}`;
  }

  /** The invite link through another address (a relay: `host:port` and the room `/s/<room>`). */
  inviteUrlAt(hostPort: string, prefix = ''): string {
    const inv = this.hub.auth.inviteInfo();
    return `http://${hostPort}${prefix}/j/${inv.token}#k=${inv.key}`;
  }

  /** The host editor's sign-in (the 302 to /edit/ keeps the fragment). */
  hostUrl(): string {
    return `http://127.0.0.1:${this.port}/host?key=${encodeURIComponent(this.hub.auth.adminKey)}#k=${this.hub.auth.hostKey}`;
  }

  close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
    return new Promise((r) => {
      this.server.close(() => r());
      this.server.closeAllConnections?.();
    });
  }

  private participantOf(req: IncomingMessage): Participant | undefined {
    return this.hub.auth.bySessionId(parseCookies(req.headers.cookie)[this.cookieName]);
  }

  private sessionCookie(sid: string): string {
    return sessionCookieHeader(this.cookieName, sid);
  }

  setRelay(relay: RelayControl | null): void {
    this.relay = relay;
  }

  // ------------------------------------------------- shared with the relay

  private inviteBody(token: string): Record<string, unknown> {
    const status = this.hub.auth.inviteValid(token);
    const inv = this.hub.auth.inviteInfo();
    return {
      status,
      ...(status === 'invalid-token' ? {} : { doc: this.hub.doc.name, expiresAt: inv.expiresAt }),
      app: Boolean(this.opts.appExePath && existsSync(this.opts.appExePath)),
    };
  }

  private joinWith(body: Record<string, unknown>, ip: string, via: string): { status: number; body: Record<string, unknown>; sessionId?: string } {
    const token = typeof body.token === 'string' ? body.token : '';
    const r = this.hub.auth.join(token, body.name, ip, body.color);
    if (!r.ok) return { status: r.reason === 'rate-limited' ? 429 : 403, body: { ok: false, reason: r.reason } };
    this.log(`join ${r.participant.name} (${r.participant.ip}${via})`);
    return { status: 200, body: { ok: true, redirect: '/edit/' }, sessionId: r.participant.sessionId };
  }

  /**
   * A request passed on by the relay: only the join page's two JSON calls. The relay checks the answer
   * against a schema and builds the response (and the cookie header) itself.
   */
  relayApi(req: ApiRequest): ApiResult {
    if (req.method === 'GET') {
      return { status: 200, body: this.inviteBody(req.path.slice('/api/invite/'.length)) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body ?? '');
    } catch {
      parsed = null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { status: 400, body: { ok: false, reason: 'bad-request' } };
    const r = this.joinWith(parsed as Record<string, unknown>, req.ip, ', relay');
    return { status: r.status, body: r.body, ...(r.sessionId ? { setCookie: r.sessionId } : {}) };
  }

  /** The participant a relayed WebSocket belongs to (by its session cookie value). */
  relayedParticipant(cookie: string | undefined): Participant | undefined {
    return cookie ? this.hub.auth.bySessionId(cookie) : undefined;
  }

  /** Run the encrypted handshake and the hub connection over a relayed WebSocket. */
  attachRelayed(p: Participant, ws: WsLike): void {
    this.connected(p, ws);
  }

  // ---------------------------------------------------------------- routes

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      return this.participantOf(req) ? redirect(res, '/edit/') : this.serveJoin(res, 'index.html');
    }
    if (method === 'GET' && path.startsWith('/j/')) return this.serveJoin(res, 'index.html');
    if (method === 'GET' && path.startsWith('/join/')) {
      const f = safeJoin(this.opts.joinDir, path.slice('/join/'.length));
      if (f && serveFile(res, f, JOIN_CSP)) return;
      return send(res, 404, 'not found');
    }
    if (method === 'GET' && path.startsWith('/api/invite/')) return json(res, 200, this.inviteBody(path.slice('/api/invite/'.length)));
    if (method === 'POST' && path === '/api/join') return this.join(req, res);
    if (method === 'GET' && path === '/host') return this.hostSignIn(req, res, url);
    if (method === 'GET' && path === '/api/me') {
      const p = this.participantOf(req);
      if (!p) return json(res, 401, { ok: false });
      return json(res, 200, { ok: true, you: this.hub.auth.toUserInfo(p, this.hub.isConnected(p.id)), doc: this.hub.doc });
    }
    if (method === 'GET' && path === '/download/app') return this.download(req, res, url);
    if (path.startsWith('/api/admin/')) return this.admin(req, res, path.slice('/api/admin/'.length), method);
    if (method === 'GET' && (path === '/edit' || path.startsWith('/edit/'))) return this.serveEditor(req, res, path);
    return send(res, 404, 'not found');
  }

  private serveJoin(res: ServerResponse, file: string): void {
    const f = join(this.opts.joinDir, file);
    if (!serveFile(res, f, JOIN_CSP, 'no-store')) send(res, 500, 'join page missing');
  }

  private serveEditor(req: IncomingMessage, res: ServerResponse, path: string): void {
    if (!this.participantOf(req)) return redirect(res, '/');
    if (path === '/edit') return redirect(res, '/edit/');
    const rel = path.slice('/edit/'.length) || 'index.html';
    const f = safeJoin(this.opts.editorDir, rel);
    if (!f) return send(res, 400, 'bad path');
    const html = f.endsWith('.html');
    // Vite emits content-hashed files under assets/: safe to cache.
    const cache = rel.startsWith('assets/') ? 'private, max-age=31536000, immutable' : 'no-cache';
    if (serveFile(res, f, html ? EDITOR_CSP : undefined, cache)) return;
    // client-side routes fall back to the editor page
    if (!extname(rel) && serveFile(res, join(this.opts.editorDir, 'index.html'), EDITOR_CSP)) return;
    send(res, 404, 'not found');
  }

  private async join(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { ok: false, reason: 'bad-request' });
    }
    const r = this.joinWith(body, clientIp(req), '');
    json(res, r.status, r.body, r.sessionId ? { 'Set-Cookie': this.sessionCookie(r.sessionId) } : {});
  }

  private hostSignIn(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const key = url.searchParams.get('key') ?? '';
    if (!isLoopback(req) || !safeEqual(key, this.hub.auth.adminKey)) return send(res, 403, 'forbidden');
    const p = this.hub.auth.joinHost(this.opts.hostName ?? '호스트', clientIp(req), this.opts.hostColor);
    redirect(res, '/edit/', { 'Set-Cookie': this.sessionCookie(p.sessionId) });
  }

  private download(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const allowed = this.participantOf(req) || this.hub.auth.inviteValid(url.searchParams.get('t') ?? '') === 'ok';
    if (!allowed) return send(res, 403, 'forbidden');
    const exe = this.opts.appExePath;
    if (!exe || !existsSync(exe)) return send(res, 404, '전용 프로그램 파일이 없습니다.');
    const st = statSync(exe);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(st.size),
      'Content-Disposition': `attachment; filename="rhwp-cowork.exe"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    createReadStream(exe).pipe(res);
  }

  // ----------------------------------------------------------------- admin

  private adminAllowed(req: IncomingMessage): boolean {
    if (!isLoopback(req)) return false;
    const header = req.headers['x-admin-key'];
    if (typeof header === 'string' && safeEqual(header, this.hub.auth.adminKey)) return true;
    return this.participantOf(req)?.role === 'host';
  }

  adminState(): Record<string, unknown> {
    const inv = this.hub.auth.inviteInfo();
    const users = this.hub.auth.all().map((p) => ({
      ...this.hub.auth.toUserInfo(p, this.hub.isConnected(p.id)),
      ip: p.ip,
      joinedAt: p.joinedAt,
    }));
    return {
      doc: this.hub.doc,
      invite: { token: inv.token, expiresAt: inv.expiresAt, revoked: inv.revoked, url: this.inviteUrl() },
      lan: { current: primaryLanAddress(this.lan), all: listLanAddresses(), port: this.port },
      users,
      approval: this.hub.auth.approval,
      entries: this.hub.entryRequests(),
      locks: this.hub.lockList(),
      checkpoints: this.hub.checkpointList(),
      seq: this.hub.seq,
      baseSeq: this.hub.baseSeq,
      saved: this.hub.savedInfo(),
      dirty: this.hub.dirty,
      app: Boolean(this.opts.appExePath && existsSync(this.opts.appExePath)),
      relay: this.relay?.state() ?? null,
      forms: Boolean(this.opts.formsDir),
      drm: this.hub.drm,
      /** Started from a form whose "양식 채우기" is not answered yet (the host's editor asks once). */
      formFill: this.hub.store.meta.form && !this.hub.store.meta.formFilled ? { form: this.hub.store.meta.form } : null,
    };
  }

  private async admin(req: IncomingMessage, res: ServerResponse, action: string, method: string): Promise<void> {
    if (!this.adminAllowed(req)) return json(res, 403, { ok: false, reason: 'forbidden' });
    // Admin calls from the host's own page must be same-origin (no cross-site form posts).
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { ok: false, reason: 'origin' });
    if (method === 'GET' && action === 'state') return json(res, 200, { ok: true, ...this.adminState() });
    if (method !== 'POST') return json(res, 405, { ok: false });
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { ok: false, reason: 'bad-request' });
    }
    const minutes = (v: unknown, def: number) => {
      const n = typeof v === 'number' && Number.isFinite(v) ? v : def;
      return Math.min(24 * 60, Math.max(5, n)) * 60_000;
    };
    const id = typeof body.id === 'string' ? body.id : '';
    switch (action) {
      case 'invite/extend':
        this.hub.auth.extend(minutes(body.minutes, 30));
        return json(res, 200, { ok: true, ...this.adminState() });
      case 'invite/reissue':
        this.hub.reissue(minutes(body.minutes, 120), body.drop === true);
        return json(res, 200, { ok: true, ...this.adminState() });
      case 'invite/revoke':
        this.hub.auth.revoke();
        return json(res, 200, { ok: true, ...this.adminState() });
      case 'kick':
        return json(res, 200, { ok: this.hub.kick(id) });
      case 'entry/approve':
        return json(res, 200, { ok: this.hub.approve(id) });
      case 'entry/deny':
        return json(res, 200, { ok: this.hub.deny(id) });
      case 'entry/mode':
        if (typeof body.on !== 'boolean') return json(res, 400, { ok: false });
        this.hub.setApproval(body.on);
        return json(res, 200, { ok: true, ...this.adminState() });
      case 'role':
        return json(res, 200, { ok: body.role === 'admin' || body.role === 'editor' ? this.hub.setRole(id, body.role) : false });
      case 'relay':
        if (!this.relay) return json(res, 400, { ok: false });
        if (body.address === null) this.relay.disconnect();
        else if (typeof body.address === 'string' && body.address.length <= 256) this.relay.connect(body.address);
        else return json(res, 400, { ok: false });
        return json(res, 200, { ok: true, ...this.adminState() });
      case 'lan':
        if (typeof body.address === 'string' && listLanAddresses().some((a) => a.address === body.address)) {
          this.lan = body.address;
          return json(res, 200, { ok: true, ...this.adminState() });
        }
        return json(res, 400, { ok: false });
      case 'save':
        try {
          return json(res, 200, { ok: true, ...(await this.hub.save()) });
        } catch (err) {
          return json(res, 200, { ok: false, error: (err as Error).message });
        }
      case 'form': {
        // "양식으로 저장" (host only: this admin API; never for DRM documents, which get no formsDir)
        if (!this.opts.formsDir) return json(res, 200, { ok: false, error: '이 세션에서는 양식으로 저장할 수 없습니다.' });
        if (!cleanFormName(body.name)) return json(res, 200, { ok: false, error: '양식 이름을 입력하세요.' });
        try {
          const r = saveForm(this.opts.formsDir, body.name, await this.hub.exportHwpx(), { replace: body.replace === true });
          if (r.ok) return json(res, 200, { ok: true, id: r.id, path: r.path });
          if (r.reason === 'exists') return json(res, 200, { ok: false, exists: true, error: '같은 이름의 양식이 있습니다.' });
          return json(res, 200, { ok: false, error: r.reason === 'size' ? '양식으로 저장할 수 없는 문서입니다(50MB 초과).' : `양식 파일을 쓰지 못했습니다: ${r.error ?? ''}` });
        } catch (err) {
          return json(res, 200, { ok: false, error: (err as Error).message });
        }
      }
      case 'form/filled':
        // "양식 채우기" answered ([채우기] or [그대로 시작]): not asked again
        if (this.hub.store.meta.form && !this.hub.store.meta.formFilled) {
          this.hub.store.meta.formFilled = true;
          this.hub.store.writeMeta();
        }
        return json(res, 200, { ok: true });
      case 'checkpoint': {
        const host = this.hub.auth.all().find((p) => p.role === 'host');
        if (!host || !this.hub.isConnected(host.id)) return json(res, 200, { ok: false, error: '호스트 편집기가 연결되어 있지 않습니다.' });
        void this.hub.checkpoint(host.id, typeof body.memo === 'string' ? body.memo.slice(0, 200) : undefined);
        return json(res, 200, { ok: true });
      }
      case 'end':
        return json(res, 200, { ok: true, ...(await this.hub.end({ save: body.save !== false })) });
      default:
        return json(res, 404, { ok: false });
    }
  }

  // ------------------------------------------------------------- websocket

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return reject(404, 'Not Found');
    // Browsers attach cookies to cross-site WebSocket handshakes too: insist on our own origin.
    const origin = req.headers.origin;
    if (!origin || origin !== `http://${req.headers.host}`) return reject(403, 'Forbidden');
    const p = this.participantOf(req);
    if (!p) return reject(401, 'Unauthorized');
    this.wss.handleUpgrade(req, socket, head, (ws) => this.connected(p, ws));
  }

  /**
   * The connection is encrypted with the participant's session key: hello / hello, then the
   * client's sealed auth message proves the key. Only then does the hub see the user, so a
   * stolen cookie or invite token without the key reaches nothing.
   */
  private connected(p: Participant, ws: WsLike): void {
    const maxBuffered = this.opts.maxBufferedBytes ?? 128 * 1024 * 1024;
    let channel: ServerChannel | null = null;
    let attached = false;
    const conn: HubConn = {
      sendText: (text) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > maxBuffered) {
          this.log(`closing slow connection of ${p.name}`);
          ws.terminate();
          return;
        }
        ws.send(channel!.seal(KIND_TEXT, Buffer.from(text, 'utf8')), { binary: true });
      },
      sendBinary: (data) => {
        if (ws.readyState === ws.OPEN) ws.send(channel!.seal(KIND_BINARY, data), { binary: true });
      },
      close: () => ws.close(4000, 'bye'),
    };
    const refuse = (code: number, why: string) => {
      this.log(`refused connection of ${p.name}: ${why}`);
      ws.close(code, why);
    };
    const timer = setTimeout(() => {
      if (!attached) refuse(CLOSE_HANDSHAKE_TIMEOUT, 'handshake timeout');
    }, this.opts.handshakeMs ?? 15_000);
    timer.unref?.();
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (!channel) {
        const clientNonce = isBinary ? null : parseHello(buf.toString('utf8'));
        const key = fromBase64Url(p.key);
        if (!clientNonce || !key) return refuse(CLOSE_BAD_HELLO, 'bad hello');
        const serverNonce = ServerChannel.nonce();
        channel = new ServerChannel(key, clientNonce, serverNonce);
        ws.send(helloText(serverNonce));
        return;
      }
      if (!isBinary) return refuse(CLOSE_BAD_KEY, 'plain message');
      let plain;
      try {
        plain = channel.open(buf);
      } catch {
        return refuse(CLOSE_BAD_KEY, attached ? 'damaged frame' : 'wrong key');
      }
      if (!attached) {
        if (plain.kind !== KIND_TEXT || Buffer.from(plain.payload).toString('utf8') !== AUTH_TEXT) return refuse(CLOSE_BAD_KEY, 'bad auth');
        attached = true;
        clearTimeout(timer);
        this.hub.admit(p, conn);
        this.log(p.approved ? `connected ${p.name}` : `waiting for approval: ${p.name} (${p.ip})`);
        return;
      }
      if (plain.kind === KIND_BINARY) this.hub.handleBinary(p.id, conn, plain.payload);
      else this.hub.handleText(p.id, conn, Buffer.from(plain.payload.buffer, plain.payload.byteOffset, plain.payload.byteLength).toString('utf8'));
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (attached) this.hub.detach(p.id, conn);
    });
    ws.on('error', () => ws.terminate());
  }

  private beat(): void {
    for (const ws of this.wss.clients) {
      if (this.alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      this.alive.set(ws, false);
      ws.ping();
    }
  }
}
