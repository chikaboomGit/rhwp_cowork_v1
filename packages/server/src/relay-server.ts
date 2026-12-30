// Relay server ("우체부", docs/relay-server.md): joins hosts and participants on different networks.
//
//   port 7800             GET /tunnel (WebSocket)  a host registers and keeps its tunnel open
//                         GET /relay/version        {app, exe}: the relay's version (update checks)
//                         GET /relay/app            the relay's own exe (updates, "전용 프로그램 받기")
//                         GET /relay/forms[/<id>]   forms (양식) for hosts: list, one form (forms.ts)
//                         GET /, /join/..., /edit/... the download page and the relay's own files
//   rooms /s/<room>/...   one per registered host (0.9.0: all sessions share the port; --session-port
//                         moves them, and only them, to a port of their own)
//                         the join page and the editor page from the relay's own hash-checked files,
//                         GET api/invite/<token> and POST api/join through the tunnel (answers checked
//                         against a schema and rebuilt), GET ws (hello, then sealed binary frames only)
//
// Nothing else passes: /host, /api/admin, other paths and methods are refused here, without asking
// the host. Under the default "same" version policy only hosts of the relay's own version register,
// so the editor the relay serves speaks the host's protocol; the host never sends files.
//
// With a model server (--vllm-url, llm-gateway.ts) a registered host may also ask for autocomplete
// over its tunnel (TUN_LLM_*, docs/autocomplete.md).
//
// Tunnels are encrypted after a key exchange (tunnel-cipher.ts): a host's first message is a plain
// hello, everything after it is sealed in both directions.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { extname } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  checkCompletionContext,
  checkInviteBody,
  checkJoinBody,
  cleanCompletion,
  encodeLlmChunk,
  parseLlmFeedback,
  pickSuggestions,
  PROMPT_VERSION,
  scoreSamples,
  StreamSlots,
  tidyCompletion,
  type CompletionContext,
  type Sample,
  type Suggestion,
  CLOSE_BAD_HELLO,
  CLOSE_BAD_KEY,
  CLOSE_TRY_AGAIN,
  decodeTunnel,
  decodeWsMsg,
  encodeTunnel,
  encodeWsMsg,
  ipAllowed,
  isHelloMessage,
  isSealedMessage,
  jsonBytes,
  MAX_JOIN_BODY,
  parseApiResult,
  parseJsonObject,
  parseRegister,
  pickCookie,
  RELAY_MAX_TUNNEL_FRAME,
  RELAY_MAX_WS_MESSAGE,
  relayCloseCode,
  relayRoute,
  roomPath,
  sessionCookieHeader,
  TUN_API,
  TUN_API_RESULT,
  TUN_ASSIGNED,
  TUN_LLM_CANCEL,
  TUN_LLM_CHUNK,
  TUN_LLM_END,
  TUN_LLM_FEEDBACK,
  TUN_LLM_REQ,
  TUN_REFUSED,
  TUN_REGISTER,
  TUN_WS_ACCEPT,
  TUN_WS_CLOSE,
  TUN_WS_MSG,
  TUN_WS_OPEN,
  TUN_WS_REFUSE,
  type AssignedMsg,
  type Cidr,
  type RefusedMsg,
  type RelayRoute,
  type VersionPolicy,
} from '../../protocol/src/index.ts';
import { manifestPath, verifyFiles, type Manifest, type ManifestRoots } from './asset-manifest.ts';
import { EDITOR_CSP, JOIN_CSP, safeJoin, TYPES } from './http.ts';
import type { LlmDone, LlmGateway } from './llm-gateway.ts';
import type { CandidateScore, TrainStore } from './train-store.ts';
import { encodeForm, listForms, readForm } from './forms.ts';
import type { ManifestSource } from './manifest-source.ts';
import { TunnelHandshake, type TunnelCipher } from './tunnel-cipher.ts';

export interface RelayServerOptions {
  /** Hosts register here (default 7800); sessions are served here too unless `sessionPort` differs. */
  port: number;
  /** Port for participants (every session, told apart by room); absent or equal to `port` = the same port. */
  sessionPort?: number;
  /** Sessions at one time (default 100). */
  maxSessions?: number;
  bind?: string;
  /** The relay's own app version. */
  app: string;
  /** "same" (default): only hosts of the relay's version. */
  policy?: VersionPolicy;
  /** The relay's own editor build and join page. */
  roots: ManifestRoots;
  /**
   * Hash list of the relay's own files (packaged exe). When given, the files are checked at start
   * (the relay refuses to start when one differs) and only listed files are served.
   */
  manifest?: Manifest | null;
  /** The relay's own exe (offered at /relay/app and /download/app once its hash is confirmed). */
  exePath?: string;
  /** Trust server lookups (the exe hash of the relay's version). */
  source?: ManifestSource;
  /** How soon an exe that is not confirmed yet is checked again (default 5 minutes). */
  exeRecheckMs?: number;
  /** Automatic exe downloads (/relay/app?auto=1) at one time (default 4); more are told to come back (503). */
  maxAutoDownloads?: number;
  allowHosts?: Cidr[];
  allowClients?: Cidr[];
  maxSessionsPerHost?: number;
  /** Registration attempts per host address and minute. */
  registerPerMinute?: number;
  /** How long a room waits for its host to reconnect. */
  graceMs?: number;
  /** Connections at one time per address and in all (on the port serving the rooms), WebSockets per session. */
  maxConnsPerIp?: number;
  maxConns?: number;
  maxConnsPerSession?: number;
  /** API requests (invite, join) per participant address and minute. */
  apiPerMinute?: number;
  /** How long an address stays blocked after misbehaving. */
  banMs?: number;
  heartbeatMs?: number;
  /** Time a host has to answer an API request or a WebSocket open. */
  answerMs?: number;
  /** Model server for autocomplete (none: hosts are told it is not offered). */
  llm?: LlmGateway | null;
  /** Training record of suggestion choices (--train-db; only with a model). */
  train?: TrainStore | null;
  /** Forms offered to hosts (forms.ts; the relay exe's "forms" folder): listed and sent, never received. */
  formsDir?: string;
  log?: (line: string) => void;
}

/** The relay's own exe as checked against the trust server: only a confirmed exe is offered. */
export type ExeState = 'none' | 'checking' | 'unverified' | 'verified' | 'mismatch';

const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', extra);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end();
}

function ipOf(socket: { remoteAddress?: string }): string {
  return (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
}

function rejectUpgrade(socket: Duplex, code: number, text: string): void {
  socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Keys of each tunnel whose handshake is done (tunnelOpen). */
const tunnelKeys = new WeakMap<WebSocket, TunnelCipher>();

/** Send one tunnel frame: sealed once the handshake is done, plain before (only refusals). */
function sendTunnel(ws: WebSocket, type: number, id: number, payload?: Uint8Array): void {
  const frame = encodeTunnel(type, id, payload);
  const keys = tunnelKeys.get(ws);
  ws.send(keys ? keys.seal(frame) : frame, { binary: true });
}

/** The tunnel frame in a message from a host; null when it does not open (forged, damaged, out of order). */
function openTunnel(ws: WebSocket, data: RawData, isBinary: boolean): ReturnType<typeof decodeTunnel> {
  const keys = tunnelKeys.get(ws);
  if (!keys || !isBinary) return null;
  try {
    return decodeTunnel(keys.open(toBytes(data)));
  } catch {
    return null;
  }
}

/** Sliding one-minute counter per key. */
class RateLimit {
  private hits = new Map<string, number[]>();
  private perMinute: number;
  private now: () => number;
  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }
  allow(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= this.perMinute) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }
}

interface PendingApi {
  res: ServerResponse;
  route: 'invite' | 'join';
  timer: ReturnType<typeof setTimeout>;
}

interface RelayedWs {
  ws: WebSocket | null;
  /** Upgrade waiting for the host's accept / refuse. */
  pending?: { req: IncomingMessage; socket: Duplex; head: Buffer; timer: ReturnType<typeof setTimeout> };
  fromClientHello: boolean;
  fromHostHello: boolean;
  ip: string;
}

/** A request the relay answered, kept a minute for the editor's feedback (training record only). */
interface Answered {
  ctx: CompletionContext;
  raws: string[];
  /** What the editor was told to show (pickSuggestions). */
  picked: Suggestion[];
  done: LlmDone;
  at: number;
}

/** A shown suggestion's scores as the training record keeps them (no text). */
function candidateScore(x: Suggestion): CandidateScore {
  return {
    k: x.kind === 'variant' ? 'v' : 'm',
    s: x.support,
    ...(x.prob !== undefined ? { p: Math.round(x.prob * 1e4) / 1e4 } : {}),
    ...(x.minProb !== undefined ? { q: Math.round(x.minProb * 1e4) / 1e4 } : {}),
    ...(x.finish ? { f: x.finish } : {}),
  };
}

/** One registered host: its room and its tunnel. */
class RelaySession {
  private wss: WebSocketServer;
  tunnel: WebSocket | null = null;
  graceTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private apis = new Map<number, PendingApi>();
  private conns = new Map<number, RelayedWs>();
  /** Running autocomplete requests of this host (tunnel id -> cancel). */
  private llmReqs = new Map<number, () => void>();
  /** Answered requests kept a minute for the editor's feedback (training record only). */
  private answered = new Map<number, Answered>();
  /** Random per session: rows name sessions by this, never by room or address. */
  private readonly trainTag = randomBytes(6).toString('hex');
  private alive = new WeakMap<WebSocket, boolean>();
  private heartbeat: ReturnType<typeof setInterval>;
  closed = false;
  private relay: RelayServer;
  readonly room: string;
  readonly hostIp: string;
  readonly app: string;
  readonly cookieName: string;
  readonly resume: string;

  constructor(relay: RelayServer, room: string, hostIp: string, app: string, cookieName: string, resume: string) {
    this.relay = relay;
    this.room = room;
    this.hostIp = hostIp;
    this.app = app;
    this.cookieName = cookieName;
    this.resume = resume;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_WS_MESSAGE, perMessageDeflate: false });
    this.heartbeat = setInterval(() => this.beat(), relay.opts.heartbeatMs ?? 30_000);
    this.heartbeat.unref?.();
  }

  /** Where this session's pages live: /s/<room>. */
  get base(): string {
    return `/s/${this.room}`;
  }

  get participants(): number {
    return [...this.conns.values()].filter((c) => c.ws).length;
  }

  // ------------------------------------------------------------ tunnel side

  attachTunnel(ws: WebSocket): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.tunnel = ws;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.tunnel !== ws) return;
      const f = openTunnel(ws, data, isBinary);
      if (!f) return this.misbehaved('bad tunnel frame');
      this.fromHost(f.type, f.id, f.payload);
    });
    ws.on('close', () => {
      if (this.tunnel === ws) this.hostAway();
    });
  }

  /** The tunnel dropped: keep the room for the grace period so the links stay valid. */
  private hostAway(): void {
    this.tunnel = null;
    this.cancelCompletions();
    for (const [id, p] of this.apis) {
      clearTimeout(p.timer);
      json(p.res, 503, { ok: false, reason: 'host-away' });
      this.apis.delete(id);
    }
    for (const id of [...this.conns.keys()]) this.dropConn(id, CLOSE_TRY_AGAIN, 'host away', false);
    if (this.closed) return;
    this.relay.log(`host ${this.hostIp} away from room ${this.room}`);
    this.graceTimer = setTimeout(() => this.relay.endSession(this, 'host did not come back'), this.relay.opts.graceMs ?? 120_000);
    this.graceTimer.unref?.();
  }

  private toHost(type: number, id: number, payload?: Uint8Array): boolean {
    if (!this.tunnel || this.tunnel.readyState !== this.tunnel.OPEN) return false;
    sendTunnel(this.tunnel, type, id, payload);
    return true;
  }

  /** The host broke the rules: block its address, drop the tunnel and end the room. */
  misbehaved(why: string): void {
    this.relay.ban(this.hostIp, `host ${why}`);
    this.tunnel?.terminate();
    this.relay.endSession(this, `host misbehaved: ${why}`);
  }

  private fromHost(type: number, id: number, payload: Uint8Array): void {
    switch (type) {
      case TUN_API_RESULT: {
        const p = this.apis.get(id);
        if (!p) return;
        this.apis.delete(id);
        clearTimeout(p.timer);
        const r = parseApiResult(parseJsonObject(payload));
        if (!r) {
          send(p.res, 502, 'bad answer');
          return this.misbehaved('sent a malformed API answer');
        }
        if (p.route === 'invite') {
          const body = checkInviteBody(r.body, this.relay.exeOffered);
          if (!body || r.setCookie) {
            send(p.res, 502, 'bad answer');
            return this.misbehaved('sent an invite answer outside the schema');
          }
          return json(p.res, r.status, body);
        }
        const body = checkJoinBody(r.body, Boolean(r.setCookie));
        if (!body) {
          send(p.res, 502, 'bad answer');
          return this.misbehaved('sent a join answer outside the schema');
        }
        return json(p.res, r.status, body, r.setCookie ? { 'Set-Cookie': sessionCookieHeader(this.cookieName, r.setCookie, `${this.base}/`) } : {});
      }
      case TUN_WS_ACCEPT:
      case TUN_WS_REFUSE: {
        const c = this.conns.get(id);
        if (!c?.pending) return;
        const { req, socket, head, timer } = c.pending;
        clearTimeout(timer);
        c.pending = undefined;
        if (type === TUN_WS_REFUSE) {
          this.conns.delete(id);
          return rejectUpgrade(socket, 401, 'Unauthorized');
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => this.clientOpen(id, c, ws));
        return;
      }
      case TUN_WS_MSG: {
        const c = this.conns.get(id);
        const m = decodeWsMsg(payload);
        if (!m) return this.misbehaved('sent a malformed WebSocket message');
        if (!c?.ws || c.ws.readyState !== c.ws.OPEN) return;
        const ok = c.fromHostHello ? isSealedMessage(m.binary, m.data) : isHelloMessage(m.binary, m.data);
        if (!ok) return this.misbehaved('sent a WebSocket message that is not a hello or a sealed frame');
        c.fromHostHello = true;
        if (c.ws.bufferedAmount > 128 * 1024 * 1024) {
          this.relay.log(`closing slow participant ${c.ip} in room ${this.room}`);
          return this.dropConn(id, CLOSE_TRY_AGAIN, 'slow', true);
        }
        c.ws.send(m.data, { binary: m.binary });
        return;
      }
      case TUN_WS_CLOSE: {
        const o = parseJsonObject(payload);
        const c = this.conns.get(id);
        if (!c) return;
        this.conns.delete(id);
        if (c.pending) {
          clearTimeout(c.pending.timer);
          rejectUpgrade(c.pending.socket, 401, 'Unauthorized');
        }
        c.ws?.close(relayCloseCode(o?.code), 'host');
        return;
      }
      case TUN_LLM_REQ:
        return this.completion(id, payload);
      case TUN_LLM_FEEDBACK:
        return this.feedback(id, payload);
      case TUN_LLM_CANCEL: {
        const cancel = this.llmReqs.get(id);
        this.llmReqs.delete(id);
        cancel?.();
        return;
      }
      default:
        this.misbehaved(`sent tunnel frame type ${type}`);
    }
  }

  /**
   * Autocomplete for the host: the relay builds the prompt from the context, streams up to
   * COMPLETE_STREAM_SLOTS distinct suggestions as the model writes them (TUN_LLM_CHUNK carries the
   * slot, not the model's choice index) and ends with the list to show (pickSuggestions,
   * docs/autocomplete.md 13). With a floor (--suggest-floor-prob) an automatic request streams
   * nothing until a sample reaches it, and ends `gated` when none does; Ctrl+Space (`explicit`) never waits.
   */
  private completion(id: number, payload: Uint8Array): void {
    const llm = this.relay.opts.llm;
    const end = (msg: Record<string, unknown>) => this.toHost(TUN_LLM_END, id, jsonBytes(msg));
    if (!llm) return void end({ ok: false, reason: 'unavailable' });
    this.llmReqs.get(id)?.(); // a reused id replaces the old request
    const req = parseJsonObject(payload, 32 * 1024);
    const ctx = checkCompletionContext(req);
    const policy = llm.policy;
    let open = req?.explicit === true || policy.floorProb === undefined;
    const samples: Sample[] = [];
    const slots = ctx ? new StreamSlots(ctx) : null;
    /** Give sample `i` a streaming slot when one is free and its text differs from the streamed ones. */
    const trySlot = (i: number) => {
      if (!open || !slots) return;
      const slot = slots.offer(i, samples.map((x) => x?.raw));
      if (slot !== undefined) this.toHost(TUN_LLM_CHUNK, id, encodeLlmChunk(slot, samples[i]!.raw));
    };
    const cancel = llm.complete(
      `room ${this.room}`,
      req,
      (text, i, fin) => {
        if (this.llmReqs.get(id) !== cancel) return;
        const s = (samples[i] ??= { raw: '' });
        if (text && s.raw.length < 4096) s.raw += text;
        if (fin) Object.assign(s, fin);
        if (!open) {
          // waiting for a sample over the floor (it must also leave something to show)
          if (!fin || !ctx || !fin.lpN || Math.exp(fin.lpSum! / fin.lpN) < policy.floorProb!) return;
          if (!tidyCompletion(cleanCompletion(s.raw, ctx.prefix, ctx.suffix), fin.finish)) return;
          open = true;
          for (let j = 0; j < samples.length; j++) if (samples[j]) trySlot(j);
          return;
        }
        if (!text) return;
        const slot = slots?.slot(i);
        if (slot !== undefined) this.toHost(TUN_LLM_CHUNK, id, encodeLlmChunk(slot, text));
        else trySlot(i);
      },
      (ok, reason, done) => {
        if (this.llmReqs.get(id) !== cancel) return;
        this.llmReqs.delete(id);
        if (!ok || !ctx || !done) return void end({ ok, ...(reason ? { reason } : {}) });
        const dense = Array.from(samples, (x) => x ?? { raw: '' });
        const distinct = new Set(scoreSamples(dense, ctx.prefix, ctx.suffix).map((x) => x.text).filter(Boolean)).size;
        if (!open) {
          llm.notePick({ shown: 0, gated: true, samples: done.samples ?? 0, distinct });
          return void end({ ok: true, final: [], gated: true });
        }
        const picked = pickSuggestions(dense, ctx.prefix, ctx.suffix, {
          streamed: slots?.order ?? [],
          ...(policy.minSupport !== undefined ? { minSupport: policy.minSupport } : {}),
          ...(policy.minProb !== undefined ? { minProb: policy.minProb } : {}),
        });
        llm.notePick({ shown: picked.length, variants: picked.filter((x) => x.kind === 'variant').length, samples: done.samples ?? 0, distinct });
        if (this.relay.opts.train && picked.length) this.remember(id, { ctx, raws: dense.map((x) => x.raw), picked, done, at: Date.now() });
        end({ ok: true, final: picked.map((x) => x.text) });
      },
    );
    this.llmReqs.set(id, cancel);
  }

  private remember(id: number, a: Answered): void {
    const old = Date.now() - 60_000;
    for (const [k, v] of this.answered) {
      if (v.at >= old && this.answered.size < 500) break;
      this.answered.delete(k);
    }
    this.answered.set(id, a);
  }

  /**
   * The editor's feedback on answered request `id`: one row in the training record. The shown text
   * must be (the start of) what the relay itself makes of the model's output, so a host cannot
   * write arbitrary suggestions into the record; "written instead" is the user's own text.
   */
  private feedback(id: number, payload: Uint8Array): void {
    const train = this.relay.opts.train;
    const a = this.answered.get(id);
    if (!train || !a) return;
    this.answered.delete(id);
    if (Date.now() - a.at > 60_000) return;
    const fb = parseLlmFeedback(parseJsonObject(payload, 8 * 1024));
    if (!fb) return;
    // the suggestion shown must be (the start of) one the relay made of its own samples
    const raw = a.raws.find((x) => cleanCompletion(x, a.ctx.prefix, a.ctx.suffix).startsWith(fb.shown));
    if (raw === undefined) return;
    train.add({
      ts: Date.now(),
      session: this.trainTag,
      user: fb.user,
      model: a.done.model,
      promptVersion: PROMPT_VERSION,
      prefix: a.ctx.prefix,
      suffix: a.ctx.suffix,
      raw,
      shown: fb.shown,
      candidates: a.picked.map((x) => x.text),
      scores: a.picked.map(candidateScore),
      ...(a.done.samples !== undefined ? { samples: a.done.samples } : {}),
      ...(fb.rank !== undefined ? { rank: fb.rank } : {}),
      outcome: fb.outcome,
      ...(fb.kept !== undefined ? { kept: fb.kept } : {}),
      ...(fb.undone !== undefined ? { undone: fb.undone } : {}),
      ...(fb.typedMatch !== undefined ? { typedMatch: fb.typedMatch } : {}),
      ...(fb.followup !== undefined && fb.outcome !== 'accepted' ? { followup: fb.followup } : {}),
      ...(a.done.firstMs !== undefined ? { firstMs: a.done.firstMs } : {}),
      totalMs: a.done.totalMs,
      ...(a.done.finish ? { finish: a.done.finish } : {}),
    });
  }

  private cancelCompletions(): void {
    const all = [...this.llmReqs.values()];
    this.llmReqs.clear();
    for (const cancel of all) cancel();
  }

  // -------------------------------------------------------- participant side

  /** A request under /s/<room>/ (already allowed by address; `route` from relayRoute). */
  request(req: IncomingMessage, res: ServerResponse, route: Extract<RelayRoute, { room: string }>): void {
    const ip = ipOf(req.socket);
    const cookie = pickCookie(req.headers.cookie, this.cookieName);
    switch (route.t) {
      case 'join-page':
        // /s/<room>/ with a session goes on to the editor; a join link always shows the join page
        if (cookie && !(req.url ?? '').includes('/j/')) return redirect(res, `${this.base}/edit/`);
        this.relay.serveOwn(res, 'join', 'index.html', JOIN_CSP, 'no-store');
        return;
      case 'edit-page':
        return this.serveEditor(res, route.file, Boolean(cookie), req.url ?? '');
      case 'invite':
      case 'join':
        return void this.api(req, res, route.t, ip, cookie, route.path);
    }
  }

  /** The editor page of this room; its other files are shared (/edit/..., RelayServer.serveShared). */
  private serveEditor(res: ServerResponse, file: string, signedIn: boolean, url: string): void {
    if (!signedIn) return redirect(res, `${this.base}/`);
    if (!file && !url.split('?')[0]!.endsWith('/')) return redirect(res, `${this.base}/edit/`);
    // the page itself, and client-side routes (no extension) falling back to it
    if (file === '' || file === 'index.html' || !extname(file)) {
      if (this.relay.serveOwn(res, 'edit', 'index.html', EDITOR_CSP, 'no-cache', true)) return;
    }
    send(res, 404, 'not found');
  }

  private async api(req: IncomingMessage, res: ServerResponse, route: 'invite' | 'join', ip: string, cookie: string | null, path: string): Promise<void> {
    if (!this.relay.apiRate.allow(ip)) {
      req.resume();
      this.relay.strike(ip, 'too many requests');
      return json(res, 429, { ok: false, reason: 'rate-limited' });
    }
    let body: string | undefined;
    if (route === 'join') {
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
        req.resume();
        return json(res, 415, { ok: false, reason: 'bad-request' });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > MAX_JOIN_BODY) {
            this.relay.strike(ip, 'oversized join');
            return json(res, 413, { ok: false, reason: 'bad-request' }, { Connection: 'close' });
          }
          chunks.push(chunk as Buffer);
        }
        body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        return json(res, 400, { ok: false, reason: 'bad-request' });
      }
    } else {
      req.resume();
    }
    if (!this.tunnel) return json(res, 503, { ok: false, reason: 'host-away' });
    const id = this.nextId++;
    const timer = setTimeout(() => {
      if (this.apis.delete(id)) json(res, 504, { ok: false, reason: 'host-timeout' });
    }, this.relay.opts.answerMs ?? 10_000);
    timer.unref?.();
    this.apis.set(id, { res, route, timer });
    res.on('close', () => {
      if (this.apis.get(id)?.res === res && !res.writableEnded) {
        clearTimeout(timer);
        this.apis.delete(id);
      }
    });
    this.toHost(TUN_API, id, jsonBytes({ method: route === 'join' ? 'POST' : 'GET', path, ip, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { body } : {}) }));
  }

  /** GET /s/<room>/ws from an editor of this room. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const ip = ipOf(req.socket);
    const origin = req.headers.origin;
    if (!origin || origin !== `http://${req.headers.host}`) return rejectUpgrade(socket, 403, 'Forbidden');
    const cookie = pickCookie(req.headers.cookie, this.cookieName);
    if (!cookie) return rejectUpgrade(socket, 401, 'Unauthorized');
    if (!this.tunnel) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (this.conns.size >= (this.relay.opts.maxConnsPerSession ?? 200)) return rejectUpgrade(socket, 503, 'Service Unavailable');
    const id = this.nextId++;
    const timer = setTimeout(() => {
      if (this.conns.get(id)?.pending) {
        this.conns.delete(id);
        rejectUpgrade(socket, 504, 'Gateway Timeout');
      }
    }, this.relay.opts.answerMs ?? 10_000);
    timer.unref?.();
    this.conns.set(id, { ws: null, pending: { req, socket, head, timer }, fromClientHello: false, fromHostHello: false, ip });
    socket.on('error', () => undefined);
    this.toHost(TUN_WS_OPEN, id, jsonBytes({ cookie, ip }));
  }

  private clientOpen(id: number, c: RelayedWs, ws: WebSocket): void {
    if (this.conns.get(id) !== c || !this.tunnel) {
      ws.close(CLOSE_TRY_AGAIN, 'host away');
      return;
    }
    c.ws = ws;
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const bytes = toBytes(data);
      if (!c.fromClientHello) {
        if (!isHelloMessage(isBinary, bytes)) {
          this.relay.strike(c.ip, 'bad hello');
          return this.dropConn(id, CLOSE_BAD_HELLO, 'bad hello', true);
        }
        c.fromClientHello = true;
      } else if (!isSealedMessage(isBinary, bytes)) {
        this.relay.strike(c.ip, 'unsealed frame');
        return this.dropConn(id, CLOSE_BAD_KEY, 'plain message', true);
      }
      if (this.tunnel && this.tunnel.bufferedAmount > 256 * 1024 * 1024) return this.dropConn(id, CLOSE_TRY_AGAIN, 'busy', true);
      this.toHost(TUN_WS_MSG, id, encodeWsMsg(isBinary, bytes));
    });
    ws.on('close', (code: number) => {
      if (this.conns.get(id) !== c) return;
      this.conns.delete(id);
      this.toHost(TUN_WS_CLOSE, id, jsonBytes({ code: relayCloseCode(code) }));
    });
    ws.on('error', () => ws.terminate());
  }

  /** Close one participant connection (telling the host when `tell`). */
  private dropConn(id: number, code: number, why: string, tell: boolean): void {
    const c = this.conns.get(id);
    if (!c) return;
    this.conns.delete(id);
    if (c.pending) {
      clearTimeout(c.pending.timer);
      rejectUpgrade(c.pending.socket, 503, 'Service Unavailable');
    }
    c.ws?.close(code, why);
    if (tell) this.toHost(TUN_WS_CLOSE, id, jsonBytes({ code }));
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

  close(): Promise<void> {
    this.closed = true;
    this.cancelCompletions();
    clearInterval(this.heartbeat);
    if (this.graceTimer) clearTimeout(this.graceTimer);
    for (const id of [...this.conns.keys()]) this.dropConn(id, 1001, 'relay closing', false);
    for (const [, p] of this.apis) {
      clearTimeout(p.timer);
      json(p.res, 503, { ok: false, reason: 'host-away' });
    }
    this.apis.clear();
    for (const ws of this.wss.clients) ws.terminate();
    this.tunnel?.close(1001, 'session ended');
    return Promise.resolve();
  }
}

export interface RelaySessionInfo {
  room: string;
  hostIp: string;
  app: string;
  connected: boolean;
  participants: number;
}

export class RelayServer {
  readonly opts: RelayServerOptions;
  /** Port 7800: registration, and the rooms too unless --session-port names another port. */
  private control: Server;
  /** The rooms' own port (--session-port), or null when they share the control port. */
  private sessionServer: Server | null = null;
  private tunnels: WebSocketServer;
  private sessions = new Map<string, RelaySession>();
  private registerRate: RateLimit;
  /** API requests (invite, join) per participant address and minute, over all rooms. */
  readonly apiRate: RateLimit;
  /** Open connections per address on the port serving the rooms. */
  private sockets = new Set<Socket>();
  private perIp = new Map<string, number>();
  private bans = new Map<string, number>();
  private strikes = new Map<string, number[]>();
  private downloads = new Set<string>();
  private autoDownloads = 0;
  private exeCheck: ReturnType<typeof setTimeout> | null = null;
  exeState: ExeState = 'none';
  private onChange = new Set<() => void>();

  constructor(opts: RelayServerOptions) {
    this.opts = opts;
    this.registerRate = new RateLimit(opts.registerPerMinute ?? 5);
    this.apiRate = new RateLimit(opts.apiPerMinute ?? 120);
    this.tunnels = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_TUNNEL_FRAME, perMessageDeflate: false });
    const separate = opts.sessionPort !== undefined && opts.sessionPort !== opts.port;
    this.control = this.httpServer(!separate, true);
    if (separate) this.sessionServer = this.httpServer(true, false);
  }

  /** One listening server: `rooms` serves /s/<room>/..., `tunnel` takes host registrations. */
  private httpServer(rooms: boolean, tunnel: boolean): Server {
    const server = createServer({ maxHeaderSize: 8192 }, (req, res) => this.request(req, res, rooms));
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head, rooms, tunnel));
    server.on('clientError', (err: NodeJS.ErrnoException, socket: Duplex) => {
      // oversized headers (431), slow or malformed requests: answer briefly and drop
      const code = err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : '400 Bad Request';
      if ((socket as Socket).writable) socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      else socket.destroy();
    });
    if (rooms) server.on('connection', (socket: Socket) => this.accept(socket));
    return server;
  }

  /**
   * Connection limits on the port serving the rooms. Address lists and blocks are checked per
   * request (403), since this port may also answer /relay/version to anyone and take hosts.
   */
  private accept(socket: Socket): void {
    const ip = ipOf(socket);
    const o = this.opts;
    const n = (this.perIp.get(ip) ?? 0) + 1;
    if (n > (o.maxConnsPerIp ?? 20) || this.sockets.size >= (o.maxConns ?? 2000)) {
      socket.destroy();
      return;
    }
    this.perIp.set(ip, n);
    this.sockets.add(socket);
    socket.on('close', () => {
      this.sockets.delete(socket);
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left > 0) this.perIp.set(ip, left);
      else this.perIp.delete(ip);
    });
  }

  log(line: string): void {
    this.opts.log?.(line);
  }

  /** Called whenever sessions change (tray tooltip). */
  watch(fn: () => void): () => void {
    this.onChange.add(fn);
    return () => this.onChange.delete(fn);
  }

  private changed(): void {
    for (const fn of this.onChange) fn();
  }

  get policy(): VersionPolicy {
    return this.opts.policy ?? 'same';
  }

  /** Check the relay's own files, then listen on the control port (and the session port). */
  async start(): Promise<void> {
    if (this.opts.manifest) {
      if (this.opts.manifest.app !== this.opts.app) throw new Error(`중계 서버 파일 목록의 버전(${this.opts.manifest.app})이 프로그램 버전(${this.opts.app})과 다릅니다.`);
      const bad = await verifyFiles(this.opts.manifest, this.opts.roots);
      if (bad.length) throw new Error(`중계 서버 프로그램 파일이 손상되었거나 바뀌었습니다: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ` 외 ${bad.length - 3}개` : ''}`);
    } else {
      this.log('no hash list of the relay files (development run): files are served without the check');
    }
    const listen = (server: Server, port: number) =>
      new Promise<void>((ok, fail) => {
        server.once('error', fail);
        server.listen(port, this.opts.bind ?? '0.0.0.0', () => {
          server.off('error', fail);
          ok();
        });
      });
    await listen(this.control, this.opts.port);
    if (this.sessionServer) {
      try {
        await listen(this.sessionServer, this.opts.sessionPort!);
      } catch (err) {
        await new Promise<void>((r) => this.control.close(() => r()));
        throw err;
      }
    }
    void this.checkExe();
    const where = this.sessionServer ? `, sessions on port ${this.sessionPort}` : ' (sessions too)';
    this.log(`relay ${this.opts.app} on port ${this.controlPort}${where}, up to ${this.opts.maxSessions ?? 100} sessions (${this.policy})`);
  }

  /**
   * Compare the relay's own exe with the trust server's hash. The trust server is asked first, so a list
   * fixed there (the same version built again, a wrong upload) wins over the cache; the cache and the
   * administrator's folder stand in only while it cannot answer. Asked again until the exe is confirmed.
   */
  private async checkExe(): Promise<void> {
    const exe = this.opts.exePath;
    if (!exe || !existsSync(exe)) {
      this.exeState = 'none';
      return;
    }
    if (!this.opts.source) {
      this.exeState = 'unverified';
      return;
    }
    this.exeState = 'checking';
    const fresh = await this.opts.source.fromTrust(this.opts.app);
    const found = fresh.ok ? fresh : await this.opts.source.get(this.opts.app);
    if (!found.ok || !found.manifest.exe) {
      this.exeState = 'unverified';
      this.log(`relay exe not confirmed (${found.ok ? 'no exe hash in the manifest' : found.error}); updates are not offered`);
    } else {
      const want = found.manifest.exe;
      const h = createHash('sha256');
      let size = 0;
      await new Promise<void>((ok, fail) =>
        createReadStream(exe)
          .on('data', (c) => {
            size += (c as Buffer).length;
            h.update(c as Buffer);
          })
          .on('error', fail)
          .on('end', () => ok()),
      ).catch(() => undefined);
      this.exeState = size === want.size && h.digest('hex') === want.sha256 ? 'verified' : 'mismatch';
      this.log(`relay exe ${this.exeState === 'verified' ? 'confirmed by the trust server' : 'DIFFERS from the trust server hash: not offered'}`);
    }
    if (this.exeState === 'verified') return;
    this.exeCheck = setTimeout(() => void this.checkExe(), this.opts.exeRecheckMs ?? 5 * 60_000);
    this.exeCheck.unref?.();
  }

  /** The relay offers its exe only once the trust server confirmed it. */
  get exeOffered(): boolean {
    return this.exeState === 'verified';
  }

  version(res: ServerResponse): void {
    json(res, 200, { app: this.opts.app, exe: this.exeOffered });
  }

  /**
   * `auto`: a program fetching a new version by itself (updater.ts). After a relay update every PC wants the exe,
   * so only a few get it at one time; people who press a button are never held up by them.
   */
  serveExe(req: IncomingMessage, res: ServerResponse, auto = false): void {
    const ip = ipOf(req.socket);
    const exe = this.opts.exePath;
    if (!this.exeOffered || !exe) return send(res, 404, '전용 프로그램 파일이 없습니다.');
    if (this.downloads.has(ip)) return send(res, 429, '이미 내려받는 중입니다.');
    if (auto && this.autoDownloads >= (this.opts.maxAutoDownloads ?? 4)) return send(res, 503, 'busy', undefined, { 'Retry-After': '300' });
    const st = statSync(exe);
    this.downloads.add(ip);
    if (auto) this.autoDownloads++;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(st.size),
      'Content-Disposition': 'attachment; filename="rhwp-cowork.exe"',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    const stream = createReadStream(exe);
    res.on('close', () => {
      this.downloads.delete(ip);
      if (auto) this.autoDownloads--;
      stream.destroy();
    });
    this.log(`download app ${ip} (${st.size} B${auto ? ', automatic' : ''})`);
    stream.pipe(res);
  }

  /** Serve one of the relay's own files (only listed ones when there is a manifest). */
  serveOwn(res: ServerResponse, root: 'edit' | 'join', rel: string, csp: string | undefined, cache: string, quiet = false): boolean {
    const m = this.opts.manifest;
    let path: string | null;
    if (m) {
      const key = `${root}/${rel}`;
      path = m.files[key] ? manifestPath(this.opts.roots, key) : null;
    } else {
      path = safeJoin(root === 'edit' ? this.opts.roots.edit : this.opts.roots.join, rel);
    }
    let size = -1;
    try {
      if (path) {
        const st = statSync(path);
        if (st.isFile()) size = st.size;
      }
    } catch {
      size = -1;
    }
    if (!path || size < 0) {
      if (!quiet) send(res, 404, 'not found');
      return false;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': String(size),
      'Cache-Control': cache,
      ...SECURITY_HEADERS,
      ...(csp ? { 'Content-Security-Policy': csp } : {}),
    });
    createReadStream(path).pipe(res);
    return true;
  }

  // ------------------------------------------------------------- blocking

  banned(ip: string): boolean {
    const until = this.bans.get(ip);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.bans.delete(ip);
    return false;
  }

  ban(ip: string, why: string): void {
    this.bans.set(ip, Date.now() + (this.opts.banMs ?? 30 * 60_000));
    this.log(`blocked ${ip}: ${why}`);
  }

  /** A participant broke a rule: ten strikes in ten minutes block the address. */
  strike(ip: string, why: string): void {
    const t = Date.now();
    const list = (this.strikes.get(ip) ?? []).filter((x) => t - x < 10 * 60_000);
    list.push(t);
    this.strikes.set(ip, list);
    if (list.length >= 10) {
      this.strikes.delete(ip);
      this.ban(ip, `repeated: ${why}`);
    }
  }

  // ------------------------------------------------------------- control

  /**
   * Every HTTP request. Rooms (/s/<room>/...) for addresses that may join (--allow-clients); the
   * shared files and the download page for addresses that may join or register; /relay/version for anyone.
   */
  private request(req: IncomingMessage, res: ServerResponse, rooms: boolean): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://relay');
    } catch {
      return send(res, 400, 'bad request');
    }
    const method = req.method ?? 'GET';
    const route = relayRoute(method, url.pathname);
    if (!route || (!rooms && 'room' in route)) {
      req.resume();
      return send(res, method === 'GET' || method === 'POST' ? 404 : 405, 'not found');
    }
    if (route.t === 'version') return this.version(res);
    const ip = ipOf(req.socket);
    const o = this.opts;
    if ('room' in route) {
      if (this.banned(ip) || !ipAllowed(ip, o.allowClients ?? [])) {
        req.resume();
        return send(res, 403, 'forbidden');
      }
      const s = this.sessions.get(route.room);
      if (s) return s.request(req, res, route);
      req.resume();
      // an ended (or never given) room: the join page says the link no longer works
      if (route.t === 'invite') return json(res, 200, { status: 'invalid-token', app: this.exeOffered });
      if (route.t === 'join') return json(res, 200, { ok: false, reason: 'invalid-token' });
      if (route.t === 'edit-page') return redirect(res, `/s/${route.room}/`);
      return void this.serveOwn(res, 'join', 'index.html', JOIN_CSP, 'no-store');
    }
    if (route.t === 'forms' || route.t === 'form') {
      // hosts only; each file is checked (size, hash, HWPX) and sent rebuilt, never as it lies on disk
      if (this.banned(ip) || !ipAllowed(ip, o.allowHosts ?? [])) return send(res, 403, 'forbidden');
      if (route.t === 'forms') return json(res, 200, { forms: o.formsDir ? listForms(o.formsDir) : [] });
      const form = o.formsDir ? readForm(o.formsDir, route.id) : null;
      if (!form) return send(res, 404, 'not found');
      return send(res, 200, encodeForm(form.name, form.bytes, form.createdAt), 'application/json; charset=utf-8');
    }
    if (this.banned(ip) || !(ipAllowed(ip, o.allowClients ?? []) || ipAllowed(ip, o.allowHosts ?? []))) return send(res, 403, 'forbidden');
    switch (route.t) {
      case 'app':
        return this.serveExe(req, res, url.searchParams.get('auto') === '1');
      case 'download-page':
        return void this.serveOwn(res, 'join', 'download.html', JOIN_CSP, 'no-store');
      case 'join-file':
        return void this.serveOwn(res, 'join', route.file, JOIN_CSP, 'no-cache');
      case 'edit': {
        // the editor page belongs to a room (/s/<room>/edit/); here only its files
        const file = route.file;
        if (file === '' || file === 'index.html') return redirect(res, '/');
        const cache = file.startsWith('assets/') ? 'private, max-age=31536000, immutable' : 'no-cache';
        return void this.serveOwn(res, 'edit', file, file.endsWith('.html') ? EDITOR_CSP : undefined, cache);
      }
    }
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, rooms: boolean, tunnel: boolean): void {
    let path = '';
    try {
      path = new URL(req.url ?? '/', 'http://relay').pathname;
    } catch {
      /* refused below */
    }
    if (tunnel && path === '/tunnel') return this.tunnelUpgrade(req, socket, head);
    const inRoom = rooms ? roomPath(path) : null;
    if (!inRoom || inRoom.rest !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
    const ip = ipOf(req.socket);
    if (this.banned(ip) || !ipAllowed(ip, this.opts.allowClients ?? [])) return rejectUpgrade(socket, 403, 'Forbidden');
    const s = this.sessions.get(inRoom.room);
    if (!s) return rejectUpgrade(socket, 404, 'Not Found');
    s.upgrade(req, socket, head);
  }

  private tunnelUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const ip = ipOf(req.socket);
    if (!ipAllowed(ip, this.opts.allowHosts ?? []) || this.banned(ip)) return rejectUpgrade(socket, 403, 'Forbidden');
    if (!this.registerRate.allow(ip)) return rejectUpgrade(socket, 429, 'Too Many Requests');
    this.tunnels.handleUpgrade(req, socket, head, (ws) => this.tunnelOpen(ws, ip));
  }

  private refuse(ws: WebSocket, msg: RefusedMsg, why: string, ip: string): void {
    this.log(`refused host ${ip}: ${why}`);
    sendTunnel(ws, TUN_REFUSED, 0, jsonBytes(msg));
    ws.close(1000, msg.reason);
  }

  private tunnelOpen(ws: WebSocket, ip: string): void {
    let registered = false;
    let alive = true;
    ws.on('pong', () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, this.opts.heartbeatMs ?? 20_000);
    ping.unref?.();
    ws.on('close', () => clearInterval(ping));
    ws.on('error', () => ws.terminate());
    const timer = setTimeout(() => {
      if (!registered) ws.terminate();
    }, 10_000);
    timer.unref?.();
    ws.once('message', (data: RawData, isBinary: boolean) => {
      // first the host's plain hello; a plain registration is a host of tunnel version 1
      const bytes = isBinary ? toBytes(data) : new Uint8Array(0);
      if (decodeTunnel(bytes)?.type === TUN_REGISTER) {
        clearTimeout(timer);
        return this.refuse(ws, { reason: 'version', relay: this.opts.app }, 'tunnel version 1', ip);
      }
      const hs = new TunnelHandshake('relay');
      const keys = hs.finish(bytes);
      if (!keys) {
        clearTimeout(timer);
        return this.refuse(ws, { reason: 'bad-request' }, 'bad tunnel hello', ip);
      }
      ws.send(hs.hello, { binary: true });
      tunnelKeys.set(ws, keys);
      ws.once('message', (data2: RawData, isBinary2: boolean) => {
        clearTimeout(timer);
        const f = openTunnel(ws, data2, isBinary2);
        const reg = f?.type === TUN_REGISTER ? parseRegister(parseJsonObject(f.payload, 4096)) : null;
        if (!reg) return this.refuse(ws, { reason: 'bad-request' }, 'bad registration', ip);
        if (reg.app !== this.opts.app) {
          // "verified" accepts other versions only once their files can be served checked; the
          // relay serves its own files, so for now both policies need the relay's version.
          return this.refuse(ws, { reason: 'version', relay: this.opts.app }, `version ${reg.app} (relay ${this.opts.app})`, ip);
        }
        void this.register(ws, ip, reg.app, reg.cookie, reg.resume).then((ok) => {
          registered = ok;
        });
      });
    });
  }

  private async register(ws: WebSocket, ip: string, app: string, cookie: string, resume?: string): Promise<boolean> {
    if (resume) {
      for (const s of this.sessions.values()) {
        if (s.resume === resume && s.hostIp === ip && s.app === app && s.cookieName === cookie && !s.closed) {
          s.tunnel?.terminate();
          s.attachTunnel(ws);
          this.assigned(ws, s);
          this.log(`host ${ip} back in room ${s.room}`);
          this.changed();
          return true;
        }
      }
    }
    const mine = [...this.sessions.values()].filter((s) => s.hostIp === ip).length;
    if (mine >= (this.opts.maxSessionsPerHost ?? 3)) {
      this.refuse(ws, { reason: 'busy' }, `already ${mine} sessions`, ip);
      return false;
    }
    if (this.sessions.size >= (this.opts.maxSessions ?? 100)) {
      this.refuse(ws, { reason: 'full' }, `${this.sessions.size} sessions open`, ip);
      return false;
    }
    if (ws.readyState !== ws.OPEN) return false;
    let room: string;
    do room = randomBytes(6).toString('hex');
    while (this.sessions.has(room));
    const s = new RelaySession(this, room, ip, app, cookie, randomBytes(18).toString('base64url'));
    this.sessions.set(room, s);
    s.attachTunnel(ws);
    this.assigned(ws, s);
    this.log(`host ${ip} registered: room ${room}`);
    this.changed();
    return true;
  }

  private assigned(ws: WebSocket, s: RelaySession): void {
    const msg: AssignedMsg = {
      port: this.sessionPort,
      room: s.room,
      resume: s.resume,
      relay: this.opts.app,
      policy: this.policy,
      ...(this.opts.llm ? { llm: true } : {}),
      ...(this.opts.llm && this.opts.train ? { train: true } : {}),
    };
    sendTunnel(ws, TUN_ASSIGNED, 0, jsonBytes(msg));
  }

  endSession(s: RelaySession, why: string): void {
    if (this.sessions.get(s.room) !== s) return;
    this.sessions.delete(s.room);
    this.log(`room ${s.room} closed: ${why}`);
    void s.close();
    this.changed();
  }

  /** The control port actually bound (the option may be 0 in tests). */
  get controlPort(): number {
    const a = this.control.address();
    return typeof a === 'object' && a ? a.port : this.opts.port;
  }

  /** The port participants use (the control port unless --session-port). */
  get sessionPort(): number {
    if (!this.sessionServer) return this.controlPort;
    const a = this.sessionServer.address();
    return typeof a === 'object' && a ? a.port : this.opts.sessionPort!;
  }

  /** Drop a host's tunnel (it reconnects and keeps its room within the grace period). */
  disconnectHost(room: string): boolean {
    const s = this.sessions.get(room);
    if (!s?.tunnel) return false;
    s.tunnel.terminate();
    return true;
  }

  list(): RelaySessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ room: s.room, hostIp: s.hostIp, app: s.app, connected: Boolean(s.tunnel), participants: s.participants }));
  }

  async close(): Promise<void> {
    if (this.exeCheck) clearTimeout(this.exeCheck);
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
    this.sessions.clear();
    for (const ws of this.tunnels.clients) ws.terminate();
    await Promise.all(
      [this.control, this.sessionServer].map(
        (server) =>
          server &&
          new Promise<void>((r) => {
            if (!server.listening) return r();
            server.close(() => r());
            server.closeAllConnections?.();
          }),
      ),
    );
  }
}
