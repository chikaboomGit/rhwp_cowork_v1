// Connection to the host: WebSocket transport, ClientSync (ordering / transforms),
// locks, freeze protocol, snapshot requests and digests. Editor access goes
// through the EditorPort implemented by main.ts on top of rhwp-adapter.ts.
// The WebSocket is encrypted with the session key from the join link (secure-channel.ts,
// docs/lan-encryption.md).

import {
  AttributionLayer,
  AUTH_TEXT,
  blobRefs,
  CLOSE_BAD_KEY,
  COMPLETE_CANDIDATES,
  ClientSync,
  decodeFrame,
  checkFinalList,
  deltasOfSteps,
  encodeFrame,
  helloText,
  KIND_BINARY,
  KIND_TEXT,
  mapLockEntries,
  parseHello,
  type Batch,
  type CheckpointInfo,
  type ClientMsg,
  type CompletionSource,
  type DocInfo,
  type EntryRequest,
  type LockEntry,
  type LockTarget,
  type OpClass,
  type SequencedBatch,
  type ServerMsg,
  type Step,
  type UserInfo,
  type ViewSpot,
  roomBase,
} from '../../protocol/src/index.ts';
import type { CompletionProvider, CompletionResult } from './autocomplete.ts';
import { ClientChannel } from './secure-channel.ts';

export interface EditorPort {
  /** Replace the document with `bytes` (join / resync). */
  loadDocument(bytes: Uint8Array, doc: DocInfo): Promise<void>;
  /** Apply sequenced entries on top of a freshly loaded base (no transforms needed). */
  replay(entries: SequencedBatch[]): void;
  /** Apply already-transformed remote steps. */
  applyRemote(steps: Step[], author: string): void;
  exportDocument(format: DocInfo['format']): Uint8Array;
  /** Text/structure dump for consistency checks (environment-independent). */
  digestSource(): string;
  /** Bytes of a blob produced by local capture (images ...). */
  localBlob(id: string): Uint8Array | undefined;
}

export type SessionEvent =
  | { t: 'status'; state: 'connecting' | 'online' | 'offline' | 'ended'; detail?: string }
  | { t: 'ready'; you: UserInfo; doc: DocInfo }
  | { t: 'users' }
  | { t: 'locks' }
  | { t: 'checkpoints' }
  | { t: 'attribution' }
  | { t: 'freeze'; holderName: string }
  | { t: 'unfreeze' }
  /** I held these locks for the longest time allowed and `toName` waits: send typing, then release them. */
  | { t: 'yield'; kinds: Array<LockTarget['t']>; toName: string }
  | { t: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  /** A large remote edit (e.g. a long paste) is about to be applied / has been applied. */
  | { t: 'remoteBusy'; phase: 'start' | 'end'; author: string; bytes: number }
  /** Autocomplete became available / unavailable, or its source changed (model / the host's dictionary). */
  | { t: 'llm'; available: boolean }
  /** Recording suggestion choices for training was offered / allowed / stopped (docs/autocomplete.md 10). */
  | { t: 'train' }
  /** The host allowed / stopped saving by participants (`session.guestSave`). */
  | { t: 'guestSave' }
  /** This person waits for the host's approval (before the document arrives). */
  | { t: 'waiting' }
  /** Host: the entry requests changed; `added`: names that newly asked. */
  | { t: 'entries'; added: string[] }
  /** Presenter mode: the presenter changed (`session.presenter`). */
  | { t: 'presenter' }
  /** Presenter mode: the presenter's screen moved. */
  | { t: 'view'; spot: ViewSpot };

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();
const KEY_MISSING = '이 창에는 연결에 필요한 보안 키가 없습니다. 받은 참여 링크로 다시 들어오세요.';
const KEY_REFUSED = '보안 키가 맞지 않아 호스트가 연결을 거절했습니다. 새 참여 링크를 받아 다시 들어오세요.';
const BYE_TEXT: Record<string, string> = {
  kicked: '호스트가 연결을 끊었습니다.',
  replaced: '다른 창에서 같은 사용자로 접속했습니다.',
  denied: '호스트가 입장을 거절했습니다.',
  expired: '호스트가 10분 안에 승인하지 않아 입장 요청이 끝났습니다. 참여 링크를 다시 열어 요청하세요.',
};

/** Longest model text kept per request (the editor shows far less). */
const MAX_COMPLETION_TEXT = 4096;

interface PendingCompletion {
  id: string;
  /** Raw text received so far per suggestion (model choice / dictionary rank). */
  raws: string[];
  onText: (raws: readonly string[], src?: 'local') => void;
  onEnd: (ok: boolean, reason?: string, result?: CompletionResult) => void;
}

/** Remote edits larger than this (message length) are announced before the synchronous apply. */
const BIG_REMOTE = 200_000;

/** After the next paint; a hidden window paints nothing, so not later than 250 ms. */
const nextFrame = () =>
  new Promise<void>((r) => {
    const t = setTimeout(r, 250);
    requestAnimationFrame(() => setTimeout(() => (clearTimeout(t), r()), 0));
  });

interface PendingLock {
  id: number;
  target: LockTarget;
  resolve: (r: LockAnswer) => void;
}

export interface LockAnswer {
  ok: boolean;
  holder?: string;
  /** No answer came in time. */
  timedOut?: boolean;
}

/** A lock request without an answer ends after this long (the hub freezes the others for at most 3 s). */
const LOCK_TIMEOUT_MS = 10_000;
/** Nothing heard from the host for this long: ask, ... */
const SILENT_MS = 40_000;
/** ... and without any answer for this long the connection is dead (Windows can take minutes to notice). */
const PROBE_MS = 15_000;
/** A sent edit without an answer, or a resync without a document, for this long: start over. */
const NO_ANSWER_MS = 60_000;
/** A document that cannot be loaded is asked for again this many times. */
const MAX_LOAD_FAILURES = 3;

export class CoworkSession {
  you: UserInfo | null = null;
  doc: DocInfo | null = null;
  users: UserInfo[] = [];
  checkpoints: CheckpointInfo[] = [];
  /** Host only: people waiting for approval, and whether joiners must wait. */
  entries: EntryRequest[] = [];
  approval = false;
  /** Lock table in server coordinates at sync.seq. */
  private serverLocks: LockEntry[] = [];
  sync: ClientSync | null = null;
  frozenBy: string | null = null;
  settings: { idleLockMs: number; maxHoldMs?: number } = { idleLockMs: 60_000 };
  /** Participants may save copies on their own PCs. Stays as it was when the session ends, not when removed from it. */
  guestSave = false;
  /** Presenter mode: user id of the presenter, null when nobody presents (or offline). */
  presenter: string | null = null;

  private ws: WebSocket | null = null;
  /** Encryption of the current connection, set once the server's hello arrived. */
  private channel: ClientChannel | null = null;
  private key: Uint8Array | null;
  private port: EditorPort;
  private listeners: Array<(e: SessionEvent) => void> = [];
  private blobs = new Map<string, Uint8Array>();
  private welcome: Extract<ServerMsg, { t: 'welcome' }> | null = null;
  private lockQueue: PendingLock[] = [];
  private lockSeq = 0;
  /** Locks given back that the host's list still shows: no longer ours to edit under. */
  private givenBack = new Set<LockTarget['t']>();
  private heardAt = 0;
  private probedAt = 0;
  /** When the edit on its way was sent / the document was asked for again (0: not waiting). */
  private sentAt = 0;
  private resyncAt = 0;
  private loadFailures = 0;
  private retry = 0;
  private stopped = false;
  private loading = false;
  /** The editor holds the shared document with all edits it was sent; stays true when the connection ends. */
  private whole = false;
  private backlog: Array<string | Uint8Array> = [];
  private timers: number[] = [];
  private llmAvailable = false;
  /** Where suggestions come from now, and whether the host's dictionary learns this session. */
  private llmSource: CompletionSource = 'off';
  private llmLearn = false;
  private train = { offered: false, on: false };
  /** LLM suggestions turned on (after the warning) in this session; off at every start (0.9.3). */
  private modelOptIn = false;
  /** The warning that was accepted said the choices are recorded (training record on at that time). */
  private optInRecorded = false;
  private completion: PendingCompletion | null = null;
  private completionSeq = 0;

  /** Autocomplete through the host and its relay (docs/autocomplete.md): one request at a time. */
  readonly completions: CompletionProvider = {
    available: () => this.llmAvailable && this.online,
    request: (ctx, onText, onEnd, opts) => {
      this.dropCompletion(true);
      const c: PendingCompletion = { id: `c${++this.completionSeq}`, raws: [], onText, onEnd };
      this.completion = c;
      this.send({
        t: 'complete',
        id: c.id,
        prefix: ctx.prefix,
        suffix: ctx.suffix,
        ...(opts?.explicit ? { explicit: true } : {}),
        ...(this.modelOptIn ? { model: true } : {}),
      });
      return {
        id: c.id,
        cancel: () => {
          if (this.completion !== c) return;
          this.completion = null;
          this.send({ t: 'completeCancel', id: c.id });
        },
      };
    },
    recording: () => this.train.on && this.online,
    feedback: (id, fb) => {
      if (this.train.on && this.online) this.send({ t: 'completeFeedback', id, ...fb });
    },
  };

  /** The relay keeps a training record and this is not a DRM document: the host may allow recording. */
  get trainOffered(): boolean {
    return this.train.offered;
  }

  /** Suggestion choices of this session are recorded for training (the host has not turned it off). */
  get trainRecording(): boolean {
    return this.train.on;
  }

  /** Host: allow or stop recording suggestion choices in this session. */
  setTrainConsent(on: boolean): void {
    this.send({ t: 'trainConsent', on });
  }

  /** Host: let participants save copies on their own PCs, or stop it. */
  allowGuestSave(on: boolean): void {
    this.send({ t: 'guestSave', on });
  }

  /** The document on the screen is not (or no longer) the shared one: loading, or to be loaded again. */
  get fetching(): boolean {
    return !this.whole;
  }

  /** Presenter mode: take the presenter role (`true`) or end my own (`false`). */
  setPresenting(on: boolean): void {
    if (this.online) this.send({ t: 'present', on });
  }

  /** Presenter mode: tell the others where my screen is (presenter only; the hub drops it otherwise). */
  sendView(spot: ViewSpot): void {
    if (this.online && this.presenter === this.you?.id) this.send({ t: 'view', ...spot });
  }

  /** LLM suggestions are on in this session (the user accepted the warning, docs/autocomplete.md 14). */
  get llmOn(): boolean {
    return this.modelOptIn;
  }

  /** Turn LLM suggestions on (after the share panel's warning) or off for this session. */
  setLlmOn(on: boolean): void {
    if (this.modelOptIn === on) return;
    this.modelOptIn = on;
    this.optInRecorded = on && this.train.on;
    this.emit({ t: 'llm', available: this.llmAvailable });
  }

  get autocompleteAvailable(): boolean {
    return this.llmAvailable;
  }

  /** 'model', 'local' (the host PC's word dictionary) or 'off'. */
  get autocompleteSource(): CompletionSource {
    return this.llmAvailable ? this.llmSource : 'off';
  }

  /** The host's word dictionary learns from this session (the host editor then sends the document's text). */
  get dictionaryLearns(): boolean {
    return this.llmAvailable && this.llmLearn;
  }

  /** Paragraph texts of the opened document for the host's word dictionary (host editor only). */
  sendLexiconSeed(texts: string[]): boolean {
    if (!this.online || !texts.length) return false;
    this.send({ t: 'lexiconSeed', texts });
    return true;
  }

  /** Forget the running request; `tell`: ask the host to cancel it, else report it as failed. */
  private dropCompletion(tell: boolean): void {
    const c = this.completion;
    if (!c) return;
    this.completion = null;
    if (tell) this.send({ t: 'completeCancel', id: c.id });
    else c.onEnd(false, 'offline');
  }

  /** `key`: the session key of this tab (secure-channel.ts takeSessionKey), null when the link had none. */
  constructor(port: EditorPort, key: Uint8Array | null) {
    this.port = port;
    this.key = key;
  }

  on(l: (e: SessionEvent) => void): () => void {
    this.listeners.push(l);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== l);
    };
  }

  private emit(e: SessionEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        console.error('[cowork] listener', err);
      }
    }
  }

  // -------------------------------------------------------------- transport

  connect(): void {
    if (this.stopped) return;
    const key = this.key;
    if (!key) {
      this.stopped = true;
      this.emit({ t: 'status', state: 'ended', detail: KEY_MISSING });
      return;
    }
    this.emit({ t: 'status', state: 'connecting' });
    // on a relay the session lives under /s/<room>/ (0.9.0); directly at the root
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${roomBase(location.pathname)}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.channel = null;
    const clientNonce = ClientChannel.nonce();
    ws.onopen = () => {
      this.retry = 0;
      ws.send(helloText(clientNonce));
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.heardAt = Date.now();
      this.probedAt = 0;
      if (!this.channel) {
        const serverNonce = typeof ev.data === 'string' ? parseHello(ev.data) : null;
        if (!serverNonce) {
          ws.close();
          return;
        }
        this.channel = new ClientChannel(key, clientNonce, serverNonce);
        ws.send(this.channel.seal(KIND_TEXT, utf8.encode(AUTH_TEXT)) as Uint8Array<ArrayBuffer>);
        return;
      }
      let data: string | Uint8Array;
      try {
        if (typeof ev.data === 'string') throw new Error('plain message');
        const plain = this.channel.open(new Uint8Array(ev.data as ArrayBuffer));
        data = plain.kind === KIND_BINARY ? plain.payload : utf8d.decode(plain.payload);
      } catch (err) {
        console.error('[cowork] refused a frame from the host', err);
        ws.close();
        return;
      }
      if (this.loading) this.backlog.push(data);
      else this.receive(data);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.channel = null;
      this.probedAt = 0;
      this.resyncAt = 0;
      this.welcome = null;
      this.backlog = [];
      this.loseSync();
      this.dropCompletion(false);
      if (this.presenter) {
        this.presenter = null;
        this.emit({ t: 'presenter' });
      }
      if (this.train.offered) {
        this.train = { offered: false, on: false };
        this.emit({ t: 'train' });
      }
      if (this.llmAvailable) {
        this.llmAvailable = false;
        this.llmSource = 'off';
        this.emit({ t: 'llm', available: false });
      }
      if (ev.code === CLOSE_BAD_KEY) {
        this.stopped = true;
        this.emit({ t: 'status', state: 'ended', detail: KEY_REFUSED });
        return;
      }
      this.emit({ t: 'status', state: this.stopped ? 'ended' : 'offline' });
      if (this.stopped) return;
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      window.setTimeout(() => this.connect(), delay);
    };
    if (!this.timers.length) {
      this.timers.push(window.setInterval(() => this.send({ t: 'ping' }), 20_000));
      this.timers.push(window.setInterval(() => void this.sendDigest(), 30_000));
      this.timers.push(window.setInterval(() => this.watch(), 5_000));
    }
  }

  /**
   * Nothing may stay stuck: a connection that died without closing, an edit the host never answers
   * (every later edit and lock request waits behind it) and a resync without a document all end here.
   */
  private watch(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.channel || this.stopped) return;
    const now = Date.now();
    if (this.probedAt) {
      if (now - this.probedAt < PROBE_MS) return;
      // the page itself may have been busy: messages that arrived meanwhile are delivered first
      const probed = this.probedAt;
      window.setTimeout(() => {
        if (this.ws === ws && this.probedAt === probed) this.abandon(ws, 'no answer from the host');
      }, 1_000);
      return;
    }
    if (now - this.heardAt > SILENT_MS) {
      this.probedAt = now;
      this.send({ t: 'ping' });
      return;
    }
    if (this.loading || ws.bufferedAmount > 0) return;
    if (this.sync?.sending && this.sentAt && now - this.sentAt > NO_ANSWER_MS) {
      console.warn('[cowork] an edit was never answered');
      this.sentAt = 0;
      this.askAgain('편집이 전달되지 않아 문서를 다시 동기화합니다.');
    } else if (!this.sync && this.resyncAt && now - this.resyncAt > NO_ANSWER_MS) {
      this.abandon(ws, 'no document after a resync');
    }
  }

  /** Treat a connection as closed now (close() alone waits for the other side) and connect again. */
  private abandon(ws: WebSocket, why: string): void {
    if (this.ws !== ws) return;
    console.warn('[cowork] reconnecting:', why);
    const closed = ws.onclose as ((ev: { code: number }) => void) | null;
    ws.close();
    closed?.({ code: 1006 });
  }

  /** The document in this window is no longer in step with the host's: requests waiting on it end. */
  private loseSync(): void {
    const sync = this.sync;
    this.sync = null;
    this.sentAt = 0;
    sync?.close();
    this.givenBack.clear();
    for (const q of this.lockQueue.splice(0)) q.resolve({ ok: false });
  }

  /** Load the shared document again from the host. */
  private askAgain(text: string, level: 'info' | 'warn' = 'warn'): void {
    this.emit({ t: 'notice', level, text });
    this.loseSync();
    this.whole = false;
    this.resyncAt = Date.now();
    this.send({ t: 'resync' });
    this.emit({ t: 'locks' }); // input stops until the document is back
  }

  /** Load the shared document again once my edits so far arrived (after `maxWaitMs` at the latest). */
  reload(text: string, maxWaitMs = 5_000): void {
    const sync = this.sync;
    if (!sync) return; // not connected, or being loaded again already
    let done = false;
    const go = () => {
      if (done || this.sync !== sync) return;
      done = true;
      this.askAgain(text, 'info');
    };
    window.setTimeout(go, maxWaitMs);
    // (not from inside the acknowledgement being handled)
    sync.control(() => window.setTimeout(go, 0));
  }

  private send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.channel) {
      this.ws.send(this.channel.seal(KIND_TEXT, utf8.encode(JSON.stringify(msg))) as Uint8Array<ArrayBuffer>);
    }
  }

  private sendFrame(bytes: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.channel) {
      this.ws.send(this.channel.seal(KIND_BINARY, bytes) as Uint8Array<ArrayBuffer>);
    }
  }

  private receive(data: string | Uint8Array): void {
    if (typeof data !== 'string') {
      const { header, payload } = decodeFrame(data);
      if (header.kind === 'blob') this.blobs.set(header.id, new Uint8Array(payload));
      else if (header.kind === 'doc' && this.welcome) void this.start(this.welcome, new Uint8Array(payload));
      return;
    }
    const msg = JSON.parse(data) as ServerMsg;
    if (msg.t === 'welcome') {
      this.welcome = msg;
      return;
    }
    if (!this.sync && msg.t !== 'bye' && msg.t !== 'notice' && msg.t !== 'pong' && msg.t !== 'entry' && msg.t !== 'entryRequests') return;
    if (msg.t === 'op' && data.length > BIG_REMOTE && msg.entry.batch.author !== this.you?.id) {
      void this.handleBig(msg, data.length);
      return;
    }
    this.handle(msg);
  }

  /**
   * Applying a large remote edit blocks the page for a while (rhwp replays it synchronously):
   * let the UI show a progress notice first. Later messages wait in the backlog meanwhile.
   */
  private async handleBig(msg: Extract<ServerMsg, { t: 'op' }>, bytes: number): Promise<void> {
    const author = msg.entry.batch.author;
    this.loading = true;
    try {
      this.emit({ t: 'remoteBusy', phase: 'start', author, bytes });
      await nextFrame();
      await nextFrame();
      if (this.sync) this.handle(msg);
    } finally {
      this.emit({ t: 'remoteBusy', phase: 'end', author, bytes });
      this.drainBacklog();
    }
  }

  /** Messages that arrived while a document or a large edit was being loaded, in their order. */
  private drainBacklog(): void {
    this.loading = false;
    const queued = this.backlog.splice(0);
    for (const d of queued) {
      if (this.loading) this.backlog.push(d); // one of them started loading again: the rest waits
      else this.receive(d);
    }
  }

  /** Bytes queued on the WebSocket (progress of sending a large edit). */
  bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  blob(id: string): Uint8Array | undefined {
    return this.blobs.get(id) ?? this.port.localBlob(id);
  }

  /** Base document arrived after a welcome: load, replay the log, go live. */
  private async start(w: Extract<ServerMsg, { t: 'welcome' }>, base: Uint8Array): Promise<void> {
    this.welcome = null;
    this.loading = true;
    this.whole = false;
    const ws = this.ws;
    try {
      this.you = w.you;
      this.doc = w.doc;
      this.users = w.users;
      this.checkpoints = w.checkpoints;
      this.settings = w.settings;
      this.guestSave = w.guestSave === true;
      this.serverLocks = w.locks;
      this.loseSync();
      await this.port.loadDocument(base, w.doc);
      if (this.ws !== ws) return; // the connection ended meanwhile: the next one brings the document again
      this.port.replay(w.log);
      this.sync = new ClientSync(w.you.id, w.seq, AttributionLayer.fromJSON(w.attribution), {
        send: (baseSeq, batch) => this.sendBatch(baseSeq, batch),
        applyRemote: (steps, author) => {
          try {
            this.port.applyRemote(steps, author);
          } catch (err) {
            // the local document is now in an unknown state: reload it from the server
            console.error('[cowork] remote apply failed', err);
            this.askAgain('다른 사용자의 편집을 반영하지 못해 문서를 다시 동기화합니다.');
          }
        },
        resync: (reason) => {
          console.warn('[cowork] resync:', reason);
          this.askAgain('동기화를 복구합니다. 잠시 기다려 주세요.');
        },
        onConfirmed: (steps) => {
          this.serverLocks = mapLockEntries(this.serverLocks, deltasOfSteps(steps));
          if (steps.some((s) => s.effects.some((e) => e.t === 'reset'))) this.emit({ t: 'checkpoints' });
          this.emit({ t: 'attribution' });
        },
        // typing goes out when it pauses (HOLD_IDLE_MS, at most HOLD_MAX_MS): fewer messages for everyone
        schedule: (fn, ms) => {
          const t = window.setTimeout(fn, ms);
          return () => window.clearTimeout(t);
        },
      });
      this.whole = true;
      this.resyncAt = 0;
      this.loadFailures = 0;
      this.frozenBy = w.freeze?.holder ?? null;
      this.emit({ t: 'status', state: 'online' });
      this.emit(w.freeze ? { t: 'freeze', holderName: w.freeze.holderName } : { t: 'unfreeze' });
      this.emit({ t: 'ready', you: w.you, doc: w.doc });
      this.emit({ t: 'users' });
      this.emit({ t: 'locks' });
      this.emit({ t: 'checkpoints' });
      this.emit({ t: 'attribution' });
    } catch (err) {
      console.error('[cowork] load failed', err);
      this.emit({ t: 'notice', level: 'error', text: `문서를 불러오지 못했습니다: ${(err as Error).message}` });
      // without a document nothing can be edited: ask for it again (a new connection), a few times
      if (++this.loadFailures < MAX_LOAD_FAILURES) window.setTimeout(() => this.ws && !this.sync && this.abandon(this.ws, 'load failed'), 1_000);
    } finally {
      this.drainBacklog();
    }
  }

  private sendBatch(baseSeq: number, batch: Batch): void {
    for (const id of blobRefs(batch.steps)) {
      const bytes = this.blob(id);
      if (bytes) this.sendFrame(encodeFrame({ kind: 'blob', id }, bytes));
    }
    this.sentAt = Date.now();
    this.send({ t: 'op', baseSeq, batch });
  }

  private handle(msg: ServerMsg): void {
    const sync = this.sync;
    switch (msg.t) {
      case 'ack':
        sync?.onAck(msg.id, msg.seq, msg.ts);
        return;
      case 'op':
        sync?.onRemote(msg.entry);
        return;
      case 'reject':
        sync?.onReject(msg.id, msg.reason);
        return;
      case 'locks':
        this.serverLocks = msg.list;
        for (const k of [...this.givenBack]) if (!msg.list.some((e) => e.owner === this.you?.id && e.target.t === k)) this.givenBack.delete(k);
        this.emit({ t: 'locks' });
        return;
      case 'lockResult': {
        if (msg.ok && this.you) {
          // ours from now on (the list with it comes right after)
          const me = this.you.id;
          this.givenBack.delete(msg.target.t);
          this.serverLocks = [...this.serverLocks.filter((e) => !(e.owner === me && e.target.t === msg.target.t)), { owner: me, target: msg.target, active: Date.now() }];
        }
        const i = this.lockQueue.findIndex((q) => (msg.id === undefined ? q.target.t === msg.target.t : q.id === msg.id));
        if (i >= 0) this.lockQueue.splice(i, 1)[0]!.resolve({ ok: msg.ok, holder: msg.holder });
        return;
      }
      case 'yield':
        if (Array.isArray(msg.kinds)) this.emit({ t: 'yield', kinds: msg.kinds, toName: String(msg.toName ?? '') });
        return;
      case 'users':
        this.users = msg.list;
        this.emit({ t: 'users' });
        return;
      case 'checkpoints':
        this.checkpoints = msg.list;
        this.emit({ t: 'checkpoints' });
        return;
      case 'freeze':
        this.frozenBy = msg.holder;
        this.emit({ t: 'freeze', holderName: msg.holderName });
        // flush our edits, then confirm
        sync?.control(() => this.send({ t: 'frozen' }));
        return;
      case 'unfreeze':
        this.frozenBy = null;
        this.emit({ t: 'unfreeze' });
        return;
      case 'flush':
        // a save is coming: send held-back typing, answer once it is acknowledged
        if (sync) sync.control(() => this.send({ t: 'flushed' }));
        else this.send({ t: 'flushed' });
        return;
      case 'snapshotRequest':
        if (!sync) return;
        sync.control((seq) => {
          try {
            const bytes = this.port.exportDocument(msg.format);
            this.sendFrame(encodeFrame({ kind: 'doc', id: msg.reqId, seq }, bytes));
          } catch (err) {
            this.send({ t: 'snapshotError', reqId: msg.reqId, error: String((err as Error).message ?? err) });
          }
        });
        return;
      case 'desync':
        this.askAgain('문서 불일치가 감지되어 다시 동기화합니다.');
        return;
      case 'notice':
        this.emit({ t: 'notice', level: msg.level, text: msg.text });
        return;
      case 'entry':
        this.emit({ t: 'waiting' });
        return;
      case 'entryRequests': {
        const known = new Set(this.entries.map((e) => e.id));
        this.entries = Array.isArray(msg.list) ? msg.list : [];
        this.approval = msg.approval === true;
        this.emit({ t: 'entries', added: this.entries.filter((e) => !known.has(e.id)).map((e) => e.name) });
        return;
      }
      case 'guestSave':
        this.guestSave = msg.on === true;
        this.emit({ t: 'guestSave' });
        return;
      case 'bye':
        if (msg.reason === 'kicked' && this.guestSave) {
          this.guestSave = false;
          this.emit({ t: 'guestSave' });
        }
        this.stopped = msg.reason !== 'replaced' ? true : this.stopped;
        this.emit({
          t: 'status',
          state: 'ended',
          detail: BYE_TEXT[msg.reason] ?? '공동편집 세션이 끝났습니다.',
        });
        if (msg.reason === 'replaced') this.stopped = true;
        return;
      case 'llm': {
        const source: CompletionSource = msg.available ? (msg.source ?? 'model') : 'off';
        this.llmLearn = msg.learn === true;
        if (this.llmAvailable === msg.available && this.llmSource === source) return;
        this.llmAvailable = msg.available;
        this.llmSource = source;
        if (!msg.available) this.dropCompletion(false);
        this.emit({ t: 'llm', available: msg.available });
        return;
      }
      case 'train': {
        this.train = { offered: msg.offered === true, on: msg.offered === true && msg.on === true };
        // the warning was accepted while nothing was recorded: ask again now that it is
        if (this.modelOptIn && !this.optInRecorded && this.train.on) {
          this.modelOptIn = false;
          this.emit({ t: 'notice', level: 'warn', text: '학습용 기록이 켜져 LLM 추천을 껐습니다. 다시 켜려면 공유 패널에서 켜세요.' });
          this.emit({ t: 'llm', available: this.llmAvailable });
        }
        this.emit({ t: 'train' });
        return;
      }
      case 'completeChunk': {
        const c = this.completion;
        if (!c || c.id !== msg.id || typeof msg.text !== 'string') return;
        const i = msg.i ?? 0;
        if (!Number.isInteger(i) || i < 0 || i >= COMPLETE_CANDIDATES) return;
        c.raws[i] = ((c.raws[i] ?? '') + msg.text).slice(0, MAX_COMPLETION_TEXT);
        c.onText(Array.from(c.raws, (x) => x ?? ''), msg.src === 'local' ? 'local' : undefined);
        return;
      }
      case 'completeEnd': {
        const c = this.completion;
        if (!c || c.id !== msg.id) return;
        this.completion = null;
        const final = msg.ok === true ? checkFinalList(msg.final) : null;
        const local = final && Array.isArray(msg.local) ? msg.local.filter((i) => Number.isInteger(i) && i >= 0 && i < final.length) : [];
        c.onEnd(msg.ok === true, msg.reason, final ? { final, local } : undefined);
        return;
      }
      case 'presenter':
        this.presenter = typeof msg.id === 'string' ? msg.id : null;
        this.emit({ t: 'presenter' });
        return;
      case 'view':
        if (Number.isInteger(msg.page) && Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
          this.emit({ t: 'view', spot: { page: msg.page, x: msg.x, y: msg.y } });
        }
        return;
      case 'pong':
      case 'welcome':
        return;
    }
  }

  // ---------------------------------------------------------------- editing

  /** A local command was applied to the document. */
  local(steps: Step[], cls: OpClass): void {
    this.sync?.local(steps, cls);
    if (steps.length) this.emit({ t: 'attribution' });
  }

  get online(): boolean {
    return this.sync !== null;
  }

  /** Lock table in local document coordinates. */
  locks(): LockEntry[] {
    return this.sync ? this.sync.localLocks(this.serverLocks) : [];
  }

  /**
   * Ask for a lock. The target is evaluated when the request is actually sent —
   * after every local edit is acknowledged — so it is in the coordinates the
   * server maps from (a function lets the caller read the caret at that moment). The promise always
   * ends: with the host's answer, when the connection or the document is lost, or after 10 s.
   */
  requestLock(target: LockTarget | (() => LockTarget | null)): Promise<LockAnswer> {
    const sync = this.sync;
    if (!sync) return Promise.resolve({ ok: false });
    return new Promise((done) => {
      const id = ++this.lockSeq;
      let ended = false;
      const resolve = (r: LockAnswer) => {
        if (ended) return;
        ended = true;
        window.clearTimeout(timer);
        done(r);
      };
      const timer = window.setTimeout(() => {
        this.lockQueue = this.lockQueue.filter((q) => q.id !== id);
        console.warn('[cowork] a lock request was not answered');
        resolve({ ok: false, timedOut: true });
      }, LOCK_TIMEOUT_MS);
      sync.control(
        (seq) => {
          const t = ended ? null : typeof target === 'function' ? target() : target;
          if (!t || this.sync !== sync) {
            resolve({ ok: false });
            return;
          }
          this.lockQueue.push({ id, target: t, resolve });
          this.send({ t: 'lock', target: t, seq, id });
        },
        () => resolve({ ok: false }),
      );
    });
  }

  /** My own lock of a kind (local coordinates); one being given back does not count. */
  myLock(kind: LockTarget['t']): LockEntry | undefined {
    if (this.givenBack.has(kind)) return undefined;
    const me = this.you?.id;
    return this.locks().find((e) => e.owner === me && e.target.t === kind);
  }

  release(kind: LockTarget['t']): void {
    if (!this.sync) return;
    this.givenBack.add(kind);
    this.sync.control(() => this.send({ t: 'unlock', kind }));
  }

  /** Nobody else is connected: nobody to keep out, so no lock is needed for anything. */
  alone(): boolean {
    const me = this.you?.id;
    return this.sync !== null && !this.users.some((u) => u.connected && u.id !== me);
  }

  checkpoint(memo?: string): void {
    this.afterEdits(() => this.send({ t: 'checkpoint', ...(memo ? { memo } : {}) }));
  }

  save(): void {
    this.afterEdits(() => this.send({ t: 'save' }));
  }

  /** Run `f` once my edits so far (held-back typing included) are acknowledged. */
  private afterEdits(f: () => void): void {
    if (this.sync) this.sync.control(f);
    else f();
  }

  /** Change my display name and / or colour (the server answers with a users list, or a notice). */
  setProfile(change: { name?: string; color?: string }): void {
    this.send({ t: 'profile', ...change });
  }

  attribution(): AttributionLayer | null {
    return this.sync ? this.sync.displayLayer() : null;
  }

  userName(id: string): string {
    return this.users.find((u) => u.id === id)?.name ?? '알 수 없음';
  }

  userColor(id: string): string {
    return this.users.find((u) => u.id === id)?.color ?? '#e5e7eb';
  }

  private async sendDigest(): Promise<void> {
    const sync = this.sync;
    // secure contexts only, as before (insecure pages get a digest shim for the studio's fonts: rhwp-adapter.ts)
    if (!sync || sync.pending || !window.isSecureContext || !crypto.subtle) return;
    const seq = sync.seq;
    const src = this.port.digestSource();
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (this.sync === sync && sync.seq === seq) this.send({ t: 'digest', seq, hash: hex });
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) window.clearInterval(t);
    this.ws?.close();
  }
}
