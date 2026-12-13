// Connection to the host: WebSocket transport, ClientSync (ordering / transforms),
// locks, freeze protocol, snapshot requests and digests. Editor access goes
// through the EditorPort implemented by main.ts on top of rhwp-adapter.ts.

import {
  AttributionLayer,
  blobRefs,
  ClientSync,
  decodeFrame,
  deltasOfSteps,
  encodeFrame,
  mapLockEntries,
  type Batch,
  type CheckpointInfo,
  type ClientMsg,
  type DocInfo,
  type LockEntry,
  type LockTarget,
  type OpClass,
  type SequencedBatch,
  type ServerMsg,
  type Step,
  type UserInfo,
} from '../../protocol/src/index.ts';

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
  | { t: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  /** A large remote edit (e.g. a long paste) is about to be applied / has been applied. */
  | { t: 'remoteBusy'; phase: 'start' | 'end'; author: string; bytes: number };

/** Remote edits larger than this (message length) are announced before the synchronous apply. */
const BIG_REMOTE = 200_000;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

interface PendingLock {
  target: LockTarget;
  resolve: (r: { ok: boolean; holder?: string }) => void;
}

export class CoworkSession {
  you: UserInfo | null = null;
  doc: DocInfo | null = null;
  users: UserInfo[] = [];
  checkpoints: CheckpointInfo[] = [];
  /** Lock table in server coordinates at sync.seq. */
  private serverLocks: LockEntry[] = [];
  sync: ClientSync | null = null;
  frozenBy: string | null = null;
  settings = { idleLockMs: 60_000 };

  private ws: WebSocket | null = null;
  private port: EditorPort;
  private listeners: Array<(e: SessionEvent) => void> = [];
  private blobs = new Map<string, Uint8Array>();
  private welcome: Extract<ServerMsg, { t: 'welcome' }> | null = null;
  private lockQueue: PendingLock[] = [];
  private retry = 0;
  private stopped = false;
  private loading = false;
  private backlog: Array<string | ArrayBuffer> = [];
  private timers: number[] = [];

  constructor(port: EditorPort) {
    this.port = port;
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
    this.emit({ t: 'status', state: 'connecting' });
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
    };
    ws.onmessage = (ev) => {
      if (this.loading) this.backlog.push(ev.data as string | ArrayBuffer);
      else this.receive(ev.data as string | ArrayBuffer);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.sync = null;
      this.emit({ t: 'status', state: this.stopped ? 'ended' : 'offline' });
      if (this.stopped) return;
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      window.setTimeout(() => this.connect(), delay);
    };
    if (!this.timers.length) {
      this.timers.push(window.setInterval(() => this.send({ t: 'ping' }), 20_000));
      this.timers.push(window.setInterval(() => void this.sendDigest(), 30_000));
    }
  }

  private send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendFrame(bytes: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(bytes as Uint8Array<ArrayBuffer>);
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') {
      const { header, payload } = decodeFrame(new Uint8Array(data));
      if (header.kind === 'blob') this.blobs.set(header.id, new Uint8Array(payload));
      else if (header.kind === 'doc' && this.welcome) void this.start(this.welcome, new Uint8Array(payload));
      return;
    }
    const msg = JSON.parse(data) as ServerMsg;
    if (msg.t === 'welcome') {
      this.welcome = msg;
      return;
    }
    if (!this.sync && msg.t !== 'bye' && msg.t !== 'notice' && msg.t !== 'pong') return;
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
      this.loading = false;
      const queued = this.backlog.splice(0);
      for (const d of queued) {
        if (this.loading) this.backlog.push(d); // another large edit started: keep the order
        else this.receive(d);
      }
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
    try {
      this.you = w.you;
      this.doc = w.doc;
      this.users = w.users;
      this.checkpoints = w.checkpoints;
      this.settings = w.settings;
      this.serverLocks = w.locks;
      await this.port.loadDocument(base, w.doc);
      this.port.replay(w.log);
      this.sync = new ClientSync(w.you.id, w.seq, AttributionLayer.fromJSON(w.attribution), {
        send: (baseSeq, batch) => this.sendBatch(baseSeq, batch),
        applyRemote: (steps, author) => {
          try {
            this.port.applyRemote(steps, author);
          } catch (err) {
            // the local document is now in an unknown state: reload it from the server
            console.error('[cowork] remote apply failed', err);
            this.emit({ t: 'notice', level: 'warn', text: '다른 사용자의 편집을 반영하지 못해 문서를 다시 동기화합니다.' });
            this.sync = null;
            this.send({ t: 'resync' });
          }
        },
        resync: (reason) => {
          console.warn('[cowork] resync:', reason);
          this.emit({ t: 'notice', level: 'warn', text: '동기화를 복구합니다. 잠시 기다려 주세요.' });
          this.sync = null;
          this.send({ t: 'resync' });
        },
        onConfirmed: (steps) => {
          this.serverLocks = mapLockEntries(this.serverLocks, deltasOfSteps(steps));
          if (steps.some((s) => s.effects.some((e) => e.t === 'reset'))) this.emit({ t: 'checkpoints' });
          this.emit({ t: 'attribution' });
        },
      });
      // lock requests made before a resync are void
      for (const q of this.lockQueue.splice(0)) q.resolve({ ok: false });
      this.emit({ t: 'status', state: 'online' });
      this.emit({ t: 'ready', you: w.you, doc: w.doc });
      this.emit({ t: 'users' });
      this.emit({ t: 'locks' });
      this.emit({ t: 'checkpoints' });
      this.emit({ t: 'attribution' });
    } catch (err) {
      console.error('[cowork] load failed', err);
      this.emit({ t: 'notice', level: 'error', text: `문서를 불러오지 못했습니다: ${(err as Error).message}` });
    } finally {
      this.loading = false;
      const queued = this.backlog.splice(0);
      for (const d of queued) this.receive(d);
    }
  }

  private sendBatch(baseSeq: number, batch: Batch): void {
    for (const id of blobRefs(batch.steps)) {
      const bytes = this.blob(id);
      if (bytes) this.sendFrame(encodeFrame({ kind: 'blob', id }, bytes));
    }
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
        this.emit({ t: 'locks' });
        return;
      case 'lockResult': {
        const i = this.lockQueue.findIndex((q) => q.target.t === msg.target.t);
        if (i >= 0) this.lockQueue.splice(i, 1)[0]!.resolve({ ok: msg.ok, holder: msg.holder });
        return;
      }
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
        this.emit({ t: 'notice', level: 'warn', text: '문서 불일치가 감지되어 다시 동기화합니다.' });
        this.sync = null;
        this.send({ t: 'resync' });
        return;
      case 'notice':
        this.emit({ t: 'notice', level: msg.level, text: msg.text });
        return;
      case 'bye':
        this.stopped = msg.reason !== 'replaced' ? true : this.stopped;
        this.emit({
          t: 'status',
          state: 'ended',
          detail: msg.reason === 'kicked' ? '호스트가 연결을 끊었습니다.' : msg.reason === 'replaced' ? '다른 창에서 같은 사용자로 접속했습니다.' : '공동편집 세션이 끝났습니다.',
        });
        if (msg.reason === 'replaced') this.stopped = true;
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
   * server maps from (a function lets the caller read the caret at that moment).
   */
  requestLock(target: LockTarget | (() => LockTarget | null)): Promise<{ ok: boolean; holder?: string }> {
    const sync = this.sync;
    if (!sync) return Promise.resolve({ ok: false });
    return new Promise((resolve) => {
      sync.control((seq) => {
        const t = typeof target === 'function' ? target() : target;
        if (!t || this.sync !== sync) {
          resolve({ ok: false });
          return;
        }
        this.lockQueue.push({ target: t, resolve });
        this.send({ t: 'lock', target: t, seq });
      });
    });
  }

  /** My own lock of a kind (local coordinates). */
  myLock(kind: LockTarget['t']): LockEntry | undefined {
    const me = this.you?.id;
    return this.locks().find((e) => e.owner === me && e.target.t === kind);
  }

  release(kind?: LockTarget['t']): void {
    this.sync?.control(() => this.send({ t: 'unlock', ...(kind ? { kind } : {}) }));
  }

  checkpoint(memo?: string): void {
    this.send({ t: 'checkpoint', ...(memo ? { memo } : {}) });
  }

  save(): void {
    this.send({ t: 'save' });
  }

  /** Admins: write the final .hwp/.hwpx on the host (intermediate saves are JSON). */
  saveFinal(): void {
    this.send({ t: 'saveFinal' });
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
    if (!sync || sync.pending || !crypto.subtle) return;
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
