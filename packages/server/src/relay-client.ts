// Host side of the relay (docs/relay-server.md): one outgoing WebSocket to ws://<relay>/tunnel,
// encrypted after a key exchange (tunnel-cipher.ts).
// The relay passes on the join page's two JSON calls and the participants' WebSockets; they are
// handed to CoworkHttp directly (relayApi, attachRelayed). No socket is faked and nothing connects
// to 127.0.0.1, so relayed requests can never reach /host or the admin API.

import { EventEmitter } from 'node:events';
import WebSocket, { type RawData } from 'ws';
import {
  decodeTunnel,
  decodeWsMsg,
  DEFAULT_RELAY_PORT,
  encodeTunnel,
  encodeWsMsg,
  jsonBytes,
  parseApiRequest,
  parseAssigned,
  parseJsonObject,
  parseLlmEnd,
  type LlmFeedbackMsg,
  parsePort,
  parseRefused,
  RELAY_MAX_TUNNEL_FRAME,
  relayCloseCode,
  TUN_API,
  TUN_API_RESULT,
  TUN_ASSIGNED,
  decodeLlmChunk,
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
  TUNNEL_VERSION,
  type CompletionContext,
  type RefusedReason,
  type VersionPolicy,
} from '../../protocol/src/index.ts';
import type { CoworkHttp, RelayControl, WsLike } from './http.ts';
import { TunnelHandshake, type TunnelCipher } from './tunnel-cipher.ts';

/** "10.0.0.5", "10.0.0.5:7800", "relay.example:7800" or "http://10.0.0.5:7800/" -> host and port. */
export function parseRelayAddress(s: string): { host: string; port: number } | null {
  let t = s.trim().replace(/^(https?|ws):\/\//i, '').replace(/\/+$/, '');
  if (!t || t.length > 255) return null;
  let port = DEFAULT_RELAY_PORT;
  const m = /^(.*):(\d{1,5})$/.exec(t);
  if (m) {
    const p = parsePort(m[2]!);
    if (p === null) return null;
    port = p;
    t = m[1]!;
  }
  if (!/^[A-Za-z0-9.-]+$/.test(t) || t.startsWith('.') || t.startsWith('-')) return null;
  return { host: t, port };
}

/** How an answered request ended (0.8.4): the relay's list to show, or `gated` (under the floor: show nothing). */
export interface LlmResult {
  final?: string[];
  gated?: boolean;
}

/** Options of one request: `explicit` = asked for with Ctrl+Space (no floor). */
export interface LlmRequestOptions {
  explicit?: boolean;
}

/**
 * Where the hub sends autocomplete requests (docs/autocomplete.md): the relay, when it has a model.
 * `onDelta` gets each new piece of text of suggestion slot `i` (< COMPLETE_CANDIDATES), `onEnd` comes once unless cancelled.
 */
export interface LlmUpstream {
  available(): boolean;
  /** `ref` (answered requests): what feedback() names the request by. */
  complete(
    ctx: CompletionContext,
    onDelta: (text: string, i: number) => void,
    onEnd: (ok: boolean, reason?: string, ref?: number, result?: LlmResult) => void,
    opts?: LlmRequestOptions,
  ): () => void;
  /** The upstream keeps a training record of suggestion choices (docs/autocomplete.md 10). */
  trains?(): boolean;
  /** What became of answered request `ref`. */
  feedback?(ref: number, fb: LlmFeedbackMsg): void;
}

export type RelayStatus = 'connecting' | 'connected' | 'retrying' | 'refused' | 'stopped';

export interface RelayState {
  address: string;
  status: RelayStatus;
  /** The port participants use on the relay (while connected). */
  port?: number;
  /** This session's room on the relay (links go under /s/<room>/). */
  room?: string;
  /** Invite link through the relay. */
  url?: string;
  /** The relay's app version (from assigned / refused). */
  relay?: string;
  policy?: VersionPolicy;
  /** Why the relay refused us. */
  reason?: RefusedReason;
  /** Last connection problem, for the share panel. */
  error?: string;
  /** The relay offers autocomplete. */
  llm?: boolean;
  /** The relay records suggestion choices for training (--train-db). */
  train?: boolean;
}

export interface RelayClientOptions {
  address: string;
  /** This host's app version (must equal the relay's under the "same" policy). */
  app: string;
  http: CoworkHttp;
  log?: (line: string) => void;
  onChange?: (state: RelayState) => void;
  /** Reconnect delays (ms): first and largest. */
  retryMs?: [number, number];
}

/** A participant's WebSocket as seen by CoworkHttp.connected(): messages travel through the tunnel. */
class RelayedSocket extends EventEmitter implements WsLike {
  readonly OPEN = 1;
  readyState = 1;
  private client: RelayClient;
  private id: number;

  constructor(client: RelayClient, id: number) {
    super();
    this.client = client;
    this.id = id;
  }

  get bufferedAmount(): number {
    return this.client.buffered;
  }

  send(data: string | Uint8Array, opts?: { binary?: boolean }): void {
    if (this.readyState !== 1) return;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    this.client.sendFrame(TUN_WS_MSG, this.id, encodeWsMsg(typeof data !== 'string' && opts?.binary !== false, bytes));
  }

  close(code = 1000): void {
    if (this.readyState !== 1) return;
    this.client.sendFrame(TUN_WS_CLOSE, this.id, jsonBytes({ code: relayCloseCode(code) }));
    this.closed();
  }

  terminate(): void {
    this.close(1000);
  }

  /** Closed by the participant, the relay or the tunnel. */
  closed(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.client.forget(this.id);
    queueMicrotask(() => this.emit('close'));
  }
}

export class RelayClient {
  private opts: RelayClientOptions;
  private target: { host: string; port: number } | null;
  private ws: WebSocket | null = null;
  /** Keys of the current tunnel connection (null until the relay's hello arrived). */
  private cipher: TunnelCipher | null = null;
  private resume: string | undefined;
  private st: RelayState;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private delay: number;
  private stopped = false;
  private sockets = new Map<number, RelayedSocket>();
  private llmReqs = new Map<number, { onDelta: (text: string, i: number) => void; onEnd: (ok: boolean, reason?: string, ref?: number, result?: LlmResult) => void }>();
  private nextLlm = 1;

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
    this.target = parseRelayAddress(opts.address);
    this.delay = opts.retryMs?.[0] ?? 1000;
    this.st = { address: opts.address, status: 'connecting' };
  }

  state(): RelayState {
    const url = this.st.status === 'connected' && this.target && this.st.port && this.st.room ? this.opts.http.inviteUrlAt(`${this.target.host}:${this.st.port}`, `/s/${this.st.room}`) : undefined;
    return { ...this.st, ...(url ? { url } : {}) };
  }

  private set(change: Partial<RelayState>, clear: (keyof RelayState)[] = []): void {
    const next: RelayState = { ...this.st, ...change };
    for (const k of clear) delete next[k];
    this.st = next;
    this.opts.onChange?.(this.state());
  }

  get buffered(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  start(): void {
    if (!this.target) {
      this.set({ status: 'stopped', error: '중계 서버 주소가 올바르지 않습니다.' });
      return;
    }
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.dropSockets();
    this.ws?.close(1000, 'host stopped');
    this.ws = null;
    this.cipher = null;
    this.set({ status: 'stopped' }, ['port', 'room']);
  }

  sendFrame(type: number, id: number, payload: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.cipher) this.ws.send(this.cipher.seal(encodeTunnel(type, id, payload)), { binary: true });
  }

  forget(id: number): void {
    this.sockets.delete(id);
  }

  private dropSockets(): void {
    for (const s of [...this.sockets.values()]) s.closed();
    this.sockets.clear();
    const reqs = [...this.llmReqs.values()];
    this.llmReqs.clear();
    for (const r of reqs) r.onEnd(false, 'unavailable');
  }

  /** The relay is connected and answers autocomplete requests. */
  llmAvailable(): boolean {
    return this.st.status === 'connected' && this.st.llm === true && this.ws?.readyState === WebSocket.OPEN;
  }

  /** The relay keeps a training record (LlmUpstream.trains). */
  trains(): boolean {
    return this.llmAvailable() && this.st.train === true;
  }

  /** Feedback on an answered request (LlmUpstream.feedback). */
  feedback(ref: number, fb: LlmFeedbackMsg): void {
    if (this.trains()) this.sendFrame(TUN_LLM_FEEDBACK, ref, jsonBytes(fb));
  }

  /** Ask the relay for a completion (LlmUpstream.complete). */
  complete(
    ctx: CompletionContext,
    onDelta: (text: string, i: number) => void,
    onEnd: (ok: boolean, reason?: string, ref?: number, result?: LlmResult) => void,
    opts: LlmRequestOptions = {},
  ): () => void {
    if (!this.llmAvailable()) {
      queueMicrotask(() => onEnd(false, 'unavailable'));
      return () => {};
    }
    const id = this.nextLlm++;
    if (this.nextLlm > 0x7fffffff) this.nextLlm = 1;
    this.llmReqs.set(id, { onDelta, onEnd });
    this.sendFrame(TUN_LLM_REQ, id, jsonBytes({ prefix: ctx.prefix, suffix: ctx.suffix, ...(opts.explicit ? { explicit: true } : {}) }));
    return () => {
      if (this.llmReqs.delete(id)) this.sendFrame(TUN_LLM_CANCEL, id, new Uint8Array(0));
    };
  }

  private connect(): void {
    if (this.stopped || !this.target) return;
    const { host, port } = this.target;
    const ws = new WebSocket(`ws://${host}:${port}/tunnel`, { maxPayload: RELAY_MAX_TUNNEL_FRAME, perMessageDeflate: false, handshakeTimeout: 10_000 });
    this.ws = ws;
    this.set({ status: this.st.status === 'connected' ? 'retrying' : this.st.status === 'refused' ? 'connecting' : this.st.status }, ['reason']);
    this.cipher = null;
    const hs = new TunnelHandshake('host');
    ws.on('open', () => {
      ws.send(hs.hello, { binary: true });
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws) return;
      const bytes = Array.isArray(data) ? new Uint8Array(Buffer.concat(data)) : new Uint8Array(data as Buffer);
      if (!isBinary) return ws.terminate();
      if (!this.cipher) {
        // first message: the relay's plain hello, or a plain refusal (another tunnel version)
        const refused = decodeTunnel(bytes);
        if (refused?.type === TUN_REFUSED) return this.frame(refused.type, refused.id, refused.payload);
        this.cipher = hs.finish(bytes);
        if (!this.cipher) {
          this.set({ error: '중계 서버와 암호 연결을 맺지 못했습니다.' });
          return ws.terminate();
        }
        this.sendFrame(TUN_REGISTER, 0, jsonBytes({ v: TUNNEL_VERSION, app: this.opts.app, cookie: this.opts.http.cookieName, ...(this.resume ? { resume: this.resume } : {}) }));
        return;
      }
      let f: ReturnType<typeof decodeTunnel>;
      try {
        f = decodeTunnel(this.cipher.open(bytes));
      } catch {
        f = null;
      }
      if (!f) {
        this.set({ error: '중계 서버에서 온 내용이 손상되었습니다.' });
        return ws.terminate();
      }
      this.frame(f.type, f.id, f.payload);
    });
    ws.on('error', (err) => {
      this.set({ error: err.message });
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.cipher = null;
      this.dropSockets();
      if (this.stopped || this.st.status === 'refused') return;
      this.set({ status: 'retrying' }, ['port', 'room']);
      this.retry = setTimeout(() => this.connect(), this.delay);
      this.retry.unref?.();
      this.delay = Math.min(this.delay * 2, this.opts.retryMs?.[1] ?? 30_000);
    });
  }

  private frame(type: number, id: number, payload: Uint8Array): void {
    switch (type) {
      case TUN_ASSIGNED: {
        const a = parseAssigned(parseJsonObject(payload));
        if (!a) return;
        this.resume = a.resume;
        this.delay = this.opts.retryMs?.[0] ?? 1000;
        this.set({ status: 'connected', port: a.port, room: a.room, relay: a.relay, policy: a.policy, llm: a.llm === true, train: a.train === true }, ['error', 'reason']);
        this.opts.log?.(`relay ${this.opts.address}: room ${a.room} on port ${a.port}`);
        return;
      }
      case TUN_REFUSED: {
        const r = parseRefused(parseJsonObject(payload));
        const reason = r?.reason ?? 'bad-request';
        this.opts.log?.(`relay ${this.opts.address} refused: ${reason}`);
        if (reason === 'full' || reason === 'busy') {
          // try again later: a session may end
          this.set({ reason, ...(r?.relay ? { relay: r.relay } : {}) });
          return;
        }
        this.set({ status: 'refused', reason, ...(r?.relay ? { relay: r.relay } : {}) }, ['port', 'room']);
        this.resume = undefined;
        return;
      }
      case TUN_API: {
        const req = parseApiRequest(parseJsonObject(payload));
        const result = req ? this.opts.http.relayApi(req) : { status: 400, body: { ok: false, reason: 'bad-request' } };
        this.sendFrame(TUN_API_RESULT, id, jsonBytes(result));
        return;
      }
      case TUN_WS_OPEN: {
        const o = parseJsonObject(payload);
        const p = this.opts.http.relayedParticipant(typeof o?.cookie === 'string' ? o.cookie : undefined);
        if (!p || this.sockets.has(id)) {
          this.sendFrame(TUN_WS_REFUSE, id, jsonBytes({ status: 401 }));
          return;
        }
        const sock = new RelayedSocket(this, id);
        this.sockets.set(id, sock);
        this.sendFrame(TUN_WS_ACCEPT, id, jsonBytes({}));
        this.opts.http.attachRelayed(p, sock);
        return;
      }
      case TUN_WS_MSG: {
        const sock = this.sockets.get(id);
        const m = decodeWsMsg(payload);
        if (sock && m) sock.emit('message', Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength), m.binary);
        return;
      }
      case TUN_WS_CLOSE:
        this.sockets.get(id)?.closed();
        return;
      case TUN_LLM_CHUNK: {
        const r = this.llmReqs.get(id);
        const c = r ? decodeLlmChunk(payload) : null;
        if (r && c) r.onDelta(c.text, c.i);
        return;
      }
      case TUN_LLM_END: {
        const r = this.llmReqs.get(id);
        if (!r) return;
        this.llmReqs.delete(id);
        const e = parseLlmEnd(parseJsonObject(payload));
        const result: LlmResult | undefined = e?.ok && (e.final || e.gated) ? { ...(e.final ? { final: e.final } : {}), ...(e.gated ? { gated: true } : {}) } : undefined;
        r.onEnd(e?.ok ?? false, e?.reason ?? (e ? undefined : 'error'), e?.ok ? id : undefined, result);
        return;
      }
      default:
        return;
    }
  }
}

/** Relay connection of a host session, switchable from the share panel (RelayControl). */
export class RelayLink implements RelayControl, LlmUpstream {
  private client: RelayClient | null = null;
  private opts: Omit<RelayClientOptions, 'address'> & { onAddress?: (address: string | null) => void; suggest?: string };

  /** `suggest`: address offered in the share panel's empty address box (not connected to by itself). */
  constructor(opts: Omit<RelayClientOptions, 'address'> & { onAddress?: (address: string | null) => void; suggest?: string }) {
    this.opts = opts;
  }

  state(): Record<string, unknown> {
    const extra = { app: this.opts.app, ...(this.opts.suggest ? { suggest: this.opts.suggest } : {}) };
    return this.client ? { ...this.client.state(), ...extra } : { status: 'off', ...extra };
  }

  connect(address: string): void {
    this.client?.stop();
    this.client = new RelayClient({ ...this.opts, address });
    this.client.start();
    this.opts.onAddress?.(address);
  }

  disconnect(): void {
    this.client?.stop();
    this.client = null;
    this.opts.onAddress?.(null);
    this.opts.onChange?.({ address: '', status: 'stopped' });
  }

  close(): void {
    this.client?.stop();
    this.client = null;
  }

  available(): boolean {
    return this.client?.llmAvailable() ?? false;
  }

  trains(): boolean {
    return this.client?.trains() ?? false;
  }

  feedback(ref: number, fb: LlmFeedbackMsg): void {
    this.client?.feedback(ref, fb);
  }

  complete(
    ctx: CompletionContext,
    onDelta: (text: string, i: number) => void,
    onEnd: (ok: boolean, reason?: string, ref?: number, result?: LlmResult) => void,
    opts: LlmRequestOptions = {},
  ): () => void {
    if (!this.client) {
      queueMicrotask(() => onEnd(false, 'unavailable'));
      return () => {};
    }
    return this.client.complete(ctx, onDelta, onEnd, opts);
  }
}
