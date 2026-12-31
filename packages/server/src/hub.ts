// CoworkHub: the transport-agnostic heart of the host server.
//
// It orders batches (Sequencer), keeps the lock table and presence, runs the
// freeze protocol for document-wide operations and admin checkpoints, asks a
// connected editor for snapshots (compaction, saving, confirmed versions) and
// persists everything through DocStore. The server never runs the document
// engine itself.

import { createHash } from 'node:crypto';
import {
  AttributionLayer,
  checkFeedback,
  blobRefs,
  checkCompletionContext,
  COMPLETE_CANDIDATES,
  COMPLETE_MIN_SHOWN,
  decodeFrame,
  deltasOfSteps,
  encodeFrame,
  isLockTarget,
  mapLockTarget,
  Sequencer,
  validateBatch,
  type Batch,
  type CheckpointInfo,
  type ClientMsg,
  type CompletionContext,
  type CompletionSource,
  type DocInfo,
  type EntryRequest,
  type LockEntry,
  type LockKind,
  type LockTarget,
  type SequencedBatch,
  type ServerMsg,
  type UserInfo,
  type ViewSpot,
} from '../../protocol/src/index.ts';
import { Auth, newSecret, type Participant, type ProfileResult } from './auth.ts';
import type { LocalSuggester } from './local-suggest.ts';
import type { LlmUpstream } from './relay-client.ts';
import { SAVE_FORMAT, type DocStore, type LoadedSession } from './store.ts';

export interface HubConn {
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  close(): void;
}

export interface HubOptions {
  /** Paragraph locks without activity are released after this long. */
  idleLockMs: number;
  /** Ask for a snapshot once the log holds this many entries. */
  compactEveryOps: number;
  /** ... or this long after the last change (also the autosave interval). */
  compactAfterMs: number;
  /** Entries kept in the log after a compaction, for slow clients. */
  retainEntries: number;
  /** Time a snapshot provider gets to export the document. */
  snapshotTimeoutMs: number;
  /** Time other editors get to flush their edits before a document lock / checkpoint. */
  freezeTimeoutMs: number;
  /** Time editors get to send held-back typing before a save (0: do not ask). */
  flushTimeoutMs: number;
  /** A document lock is released after this long even if its holder never unlocks. */
  docLockMaxMs: number;
  /**
   * Longest hold of a paragraph / table while somebody else waits for it (user request 2026-12-30): its
   * holder is asked to send what they typed and give it up (0: no limit). Nobody waiting: no limit.
   */
  maxHoldMs: number;
  /** ... and it is taken from a holder that does not answer within this time. */
  yieldMs: number;
  maxDocBytes: number;
  maxBlobBytes: number;
  now?: () => number;
}

const PROFILE_REFUSED: Record<Extract<ProfileResult, { ok: false }>['reason'], string> = {
  'bad-name': '표시 이름을 입력하세요.',
  'name-taken': '같은 이름의 참여자가 있습니다. 다른 이름을 쓰세요.',
  'name-locked': '호스트가 승인한 이름은 바꿀 수 없습니다(색은 바꿀 수 있음).',
  'bad-color': '고를 수 없는 색입니다.',
  'color-taken': '다른 참여자가 쓰는 색입니다. 다른 색을 고르세요.',
  unknown: '참여자 정보를 찾지 못했습니다.',
};

export const DEFAULT_HUB_OPTIONS: HubOptions = {
  idleLockMs: 60_000,
  compactEveryOps: 300,
  compactAfterMs: 60_000,
  retainEntries: 1000,
  snapshotTimeoutMs: 20_000,
  freezeTimeoutMs: 3_000,
  flushTimeoutMs: 2_000,
  docLockMaxMs: 120_000,
  maxHoldMs: 180_000,
  yieldMs: 5_000,
  maxDocBytes: 200 * 1024 * 1024,
  maxBlobBytes: 64 * 1024 * 1024,
};

export type HubEvent =
  | { t: 'users' }
  /** Entry requests changed; `added`: someone new asks to come in (the host may want a notice). */
  | { t: 'entry'; added?: string }
  | { t: 'saved'; path: string; seq: number }
  | { t: 'checkpoint'; info: CheckpointInfo; path?: string }
  | { t: 'error'; text: string };

type SnapshotPurpose = 'compact' | 'save' | 'checkpoint' | 'end';

interface SnapshotJob {
  /** The session base's format (compaction), or SAVE_FORMAT for files written next to the document. */
  format: DocInfo['format'];
  reqId: string;
  provider: string;
  tried: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
  waiters: Array<{ resolve: (r: { bytes: Uint8Array; seq: number }) => void; reject: (e: Error) => void }>;
}

/** A lock request that waits for its turn (one per user, first come first served). */
interface LockWant {
  /** Coordinates of the current sequence. */
  target: LockTarget;
  id?: number;
  /** The asker was told "not now" already; otherwise the answer comes with the hand-over. */
  answered: boolean;
}

/** After somebody joins, edits of the person who was alone may still be on their way without a document lock. */
const ALONE_GRACE_MS = 10_000;
/** A paragraph handed over to someone who waited is free again after this long unless they use it. */
const HANDED_IDLE_MS = 15_000;

interface FreezeState {
  holder: string;
  /** Id of the lock request (doc) to answer. */
  reqId?: number;
  purpose: 'doc' | 'checkpoint';
  waiting: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  locked: boolean;
  memo?: string;
}

const HWP_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

export function looksLikeDoc(bytes: Uint8Array, format: DocInfo['format']): boolean {
  const magic = format === 'hwp' ? HWP_MAGIC : ZIP_MAGIC;
  return bytes.length > magic.length && magic.every((b, i) => bytes[i] === b);
}

export class CoworkHub {
  readonly auth: Auth;
  readonly store: DocStore;
  readonly doc: DocInfo;
  private opts: HubOptions;
  private seqr: Sequencer;
  private baseBytes: Uint8Array;
  private checkpoints: CheckpointInfo[];
  private conns = new Map<string, HubConn>();
  /** Connections of people waiting for the host's approval (not in `conns`: they see nothing). */
  private waiting = new Map<string, HubConn>();
  /** Autocomplete (docs/autocomplete.md): where requests go, what editors were told, one request per user. */
  private llm: LlmUpstream | null = null;
  /** The host PC's word dictionary (local-suggest.ts): answers when no model can; learns unless `localLearn` is off. */
  private local: LocalSuggester | null = null;
  private localLearn = false;
  /** Paragraphs taken from lexiconSeed in this session (a cap). */
  private seeded = 0;
  private llmShown: CompletionSource = 'off';
  /** Training record (docs/autocomplete.md 10): the host's consent (on unless the host turns it off, user decision
   *  2026-12-16), what editors were told, answered requests. */
  private trainOn = true;
  private trainShown = { offered: false, on: false };
  private answered = new Map<string, { ref: number; at: number }>();
  private feedbackRate = new Map<string, { n: number; since: number }>();
  /** Users appear in the record only as hash(salt, id): no names, not linkable across sessions. */
  private readonly trainSalt = newSecret(16);
  private completions = new Map<string, { id: string; cancel: () => void }>();
  /** Participants may save copies on their own PCs (the host's switch, not kept over a restart). */
  private guestSave = false;
  /** Presenter mode (0.9.5): who presents and where their screen is; ends when they leave. */
  private presenter: { id: string; view?: ViewSpot; at: number } | null = null;
  private completionAt = new Map<string, number>();
  private freeze: FreezeState | null = null;
  /** Who waits for a lock somebody else holds, and who was asked to give theirs up (until when). */
  private wants = new Map<string, LockWant>();
  private yielding = new Map<string, number>();
  /** The person who edited alone until someone joined (ALONE_GRACE_MS). */
  private wasAlone: { id: string; until: number } | null = null;
  /** Saves waiting for editors to send their held-back typing (flushEditors). */
  private flushing = new Set<{ waiting: Set<string>; done: () => void }>();
  /** A checkpoint asked for while a short document lock was running; started when it ends. */
  private queuedCheckpoint: { by: string; memo?: string } | null = null;
  private snap: SnapshotJob | null = null;
  private compactTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private digests = new Map<number, Map<string, string>>();
  private lastSaved: { path: string; seq: number; ts: number } | null = null;
  /** Sequence the document was last saved at (or opened at, for a new session); -1: not saved yet. */
  private savedSeq: number;
  private ended = false;
  private listeners: Array<(e: HubEvent) => void> = [];
  /** Instance-local handle (`author:kind:id`) -> sequence of the batch that produced it. */
  private handleSeq = new Map<string, number>();
  /**
   * The log after the base cannot be replayed by a newcomer before this sequence is in
   * the base: an entry uses a handle produced before the base (an undo journal entry
   * that only lives inside the WASM instances that saw it being produced).
   */
  private needBaseAt = 0;
  /** Connected users that still wait for a welcome (they cannot provide snapshots). */
  private awaitingBase = new Set<string>();

  constructor(auth: Auth, session: LoadedSession, opts: Partial<HubOptions> = {}) {
    this.auth = auth;
    // names and colours count as taken while their owner is connected (the host always)
    auth.setActiveCheck((p) => p.role === 'host' || this.conns.has(p.id));
    this.store = session.store;
    this.doc = session.meta.doc;
    this.opts = { ...DEFAULT_HUB_OPTIONS, ...opts };
    this.seqr = Sequencer.restore(session.baseSeq, AttributionLayer.fromJSON(session.baseAttribution), session.log);
    this.baseBytes = session.baseBytes;
    this.checkpoints = session.checkpoints;
    for (const e of session.log) this.trackHandles(e);
    // a new session holds the opened document; a resumed one has edits that were never saved
    this.savedSeq = session.baseSeq === 0 && session.log.length === 0 ? 0 : -1;
    this.idleTimer = setInterval(() => {
      this.expireIdleLocks();
      this.settleWants();
      this.expireEntries();
    }, Math.min(1_000, this.opts.idleLockMs));
    this.idleTimer.unref?.();
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  on(listener: (e: HubEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private emit(e: HubEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* listeners must not break the hub */
      }
    }
  }

  // ---------------------------------------------------------------- state

  get seq(): number {
    return this.seqr.seq;
  }

  get baseSeq(): number {
    return this.seqr.baseSeq;
  }

  lockList(): LockEntry[] {
    return this.seqr.locks.list();
  }

  attribution(): AttributionLayer {
    return this.seqr.attribution;
  }

  checkpointList(): CheckpointInfo[] {
    return this.checkpoints.map((c) => ({ ...c }));
  }

  /** Edits that are not in a saved Hangul file yet. */
  get dirty(): boolean {
    return this.savedSeq !== this.seqr.seq;
  }

  savedInfo(): { path: string; seq: number; ts: number } | null {
    return this.lastSaved && { ...this.lastSaved };
  }

  isConnected(userId: string): boolean {
    return this.conns.has(userId);
  }

  users(): UserInfo[] {
    const paraLocks = new Map<string, LockEntry>();
    for (const e of this.seqr.locks.list()) if (e.target.t === 'para') paraLocks.set(e.owner, e);
    // people who left stay listed (not connected), so their text keeps its name and colour; kick removes them
    return this.auth
      .all()
      .filter((p) => p.approved)
      .map((p) => {
        const u = this.auth.toUserInfo(p, this.conns.has(p.id));
        const l = paraLocks.get(p.id);
        if (l && l.target.t === 'para') u.caret = l.target.addr;
        return u;
      });
  }

  // ---------------------------------------------------------- connections

  /**
   * An encrypted connection proved its key: approved people come in (attach), others wait for
   * the host (a `entry` message, nothing of the document) until approve() or deny().
   */
  admit(p: Participant, conn: HubConn): void {
    if (p.approved || this.ended) return this.attach(p, conn);
    const old = this.waiting.get(p.id);
    if (old && old !== conn) {
      this.sendTo(old, { t: 'bye', reason: 'replaced' });
      old.close();
    }
    this.waiting.set(p.id, conn);
    this.sendTo(conn, { t: 'entry', state: 'waiting' });
    this.entryChanged(old ? undefined : p.name);
  }

  /** Requests the host can answer: people waiting on an open connection, oldest first. */
  entryRequests(): EntryRequest[] {
    return this.auth
      .pending()
      .filter((p) => this.waiting.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, ip: p.ip, at: p.joinedAt }));
  }

  /** Turn waiting for approval on or off; off lets everybody waiting in. */
  setApproval(on: boolean): void {
    this.auth.approval = on;
    if (!on) for (const p of this.auth.pending()) this.approve(p.id);
    this.entryChanged();
  }

  approve(userId: string): boolean {
    const p = this.auth.approve(userId);
    if (!p) return false;
    const conn = this.waiting.get(userId);
    this.waiting.delete(userId);
    if (conn) this.attach(p, conn);
    this.entryChanged();
    return true;
  }

  /** Refuse a request: the person is told and cannot ask again under that name in this session. */
  deny(userId: string): boolean {
    const p = this.auth.get(userId);
    if (!p || p.approved || !this.auth.ban(userId)) return false;
    this.closeWaiting(userId, 'denied');
    this.entryChanged();
    return true;
  }

  private closeWaiting(userId: string, reason: 'denied' | 'expired' | 'kicked' | 'session-ended'): void {
    const c = this.waiting.get(userId);
    if (!c) return;
    this.waiting.delete(userId);
    this.sendTo(c, { t: 'bye', reason });
    c.close();
  }

  private expireEntries(): void {
    const gone = this.auth.expirePending();
    for (const p of gone) this.closeWaiting(p.id, 'expired');
    if (gone.length) this.entryChanged();
  }

  /** Tell the host's editor (and the shell) who is waiting. */
  private entryChanged(added?: string): void {
    const msg: ServerMsg = { t: 'entryRequests', approval: this.auth.approval, list: this.entryRequests() };
    for (const p of this.auth.all()) if (p.role === 'host') this.send(p.id, msg);
    this.emit(added ? { t: 'entry', added } : { t: 'entry' });
  }

  /** A participant's WebSocket connected (already authenticated by its session cookie). */
  attach(p: Participant, conn: HubConn): void {
    if (this.ended) {
      this.sendTo(conn, { t: 'bye', reason: 'session-ended' });
      conn.close();
      return;
    }
    const old = this.conns.get(p.id);
    if (old && old !== conn) {
      this.sendTo(old, { t: 'bye', reason: 'replaced' });
      old.close();
      // what the old window held (a document lock freezes everybody) ends with it
      this.conns.delete(p.id);
      this.dropUserState(p.id);
    }
    const before = [...this.conns.keys()].filter((id) => id !== p.id);
    if (before.length === 1) this.wasAlone = { id: before[0]!, until: this.now() + ALONE_GRACE_MS };
    this.conns.set(p.id, conn);
    this.welcome(p, conn);
    if (p.role === 'host') this.sendTo(conn, { t: 'entryRequests', approval: this.auth.approval, list: this.entryRequests() });
    this.broadcast({ t: 'users', list: this.users() });
    this.emit({ t: 'users' });
  }

  /** The connection closed. */
  detach(userId: string, conn: HubConn): void {
    if (this.waiting.get(userId) === conn) {
      // the request stays until it expires: a reload of the waiting page asks again
      this.waiting.delete(userId);
      this.entryChanged();
      return;
    }
    if (this.conns.get(userId) !== conn) return;
    this.conns.delete(userId);
    this.dropUserState(userId);
    this.broadcast({ t: 'users', list: this.users() });
    this.emit({ t: 'users' });
  }

  private dropUserState(userId: string): void {
    this.cancelCompletion(userId);
    this.local?.forget(userId);
    this.feedbackRate.delete(userId);
    this.completionAt.delete(userId);
    const hadLocks = this.seqr.locks.held(userId).length > 0;
    this.seqr.locks.release(userId);
    this.wants.delete(userId);
    this.yielding.delete(userId);
    if (this.freeze) {
      if (this.freeze.holder === userId) this.endFreeze();
      else if (this.freeze.waiting.delete(userId)) this.maybeFrozen();
    }
    if (this.snap && this.snap.provider === userId) this.nextProvider();
    if (this.presenter?.id === userId) this.setPresenter(null);
    this.flushedBy(userId);
    if (hadLocks) {
      this.broadcastLocks();
      this.settleWants();
    }
  }

  private welcome(p: Participant, conn: HubConn): void {
    if (this.needBaseAt <= this.seqr.baseSeq) {
      this.sendWelcome(p, conn);
      return;
    }
    // Bring the base past the unreplayable entry first.
    this.awaitingBase.add(p.id);
    const done = () => {
      this.awaitingBase.delete(p.id);
      if (this.conns.get(p.id) === conn) this.sendWelcome(p, conn);
    };
    const attempt = (left: number): Promise<void> =>
      this.requestSnapshot().then((r) => (r.seq < this.needBaseAt && left > 0 ? attempt(left - 1) : undefined));
    attempt(2).then(done, (e: Error) => {
      this.emit({ t: 'error', text: `새 참여자용 스냅샷 실패: ${e.message}` });
      done();
    });
  }

  private sendWelcome(p: Participant, conn: HubConn): void {
    const log = this.seqr.since(this.seqr.baseSeq);
    for (const id of blobRefs(log.flatMap((e) => e.batch.steps))) this.sendBlob(conn, id);
    this.sendTo(conn, {
      t: 'welcome',
      you: this.auth.toUserInfo(p, true),
      doc: this.doc,
      baseSeq: this.seqr.baseSeq,
      seq: this.seqr.seq,
      log,
      attribution: this.seqr.attribution.toJSON(),
      locks: this.seqr.locks.list(),
      users: this.users(),
      checkpoints: this.checkpointList(),
      settings: { idleLockMs: this.opts.idleLockMs, maxHoldMs: this.opts.maxHoldMs },
      // no edits while someone else's document lock / checkpoint runs (part of the welcome: a message of its
      // own could arrive before the document and be missed, or its end could)
      ...(this.freeze && this.freeze.holder !== p.id
        ? { freeze: { holder: this.freeze.holder, holderName: this.auth.get(this.freeze.holder)?.name ?? '' } }
        : {}),
      guestSave: this.guestSave,
    });
    conn.sendBinary(encodeFrame({ kind: 'doc', id: 'base', seq: this.seqr.baseSeq }, this.baseBytes));
    if (this.llmShown !== 'off') this.sendTo(conn, this.llmMsg());
    if (this.trainShown.offered) this.sendTo(conn, { t: 'train', ...this.trainShown });
    if (this.presenter) {
      this.sendTo(conn, { t: 'presenter', id: this.presenter.id });
      if (this.presenter.view && this.presenter.id !== p.id) this.sendTo(conn, { t: 'view', ...this.presenter.view });
    }
  }

  private sendTo(conn: HubConn, msg: ServerMsg): void {
    try {
      conn.sendText(JSON.stringify(msg));
    } catch {
      /* a dead socket is cleaned up by detach */
    }
  }

  private send(userId: string, msg: ServerMsg): void {
    const c = this.conns.get(userId);
    if (c) this.sendTo(c, msg);
  }

  private broadcast(msg: ServerMsg, except?: string): void {
    const text = JSON.stringify(msg);
    for (const [id, c] of this.conns) {
      if (id === except) continue;
      try {
        c.sendText(text);
      } catch {
        /* ignore */
      }
    }
  }

  private broadcastLocks(): void {
    this.broadcast({ t: 'locks', seq: this.seqr.seq, list: this.seqr.locks.list() });
  }

  private sendBlob(conn: HubConn, id: string): void {
    const bytes = this.store.getBlob(id);
    if (bytes) conn.sendBinary(encodeFrame({ kind: 'blob', id }, bytes));
  }

  private notice(userId: string, level: 'info' | 'warn' | 'error', text: string): void {
    this.send(userId, { t: 'notice', level, text });
  }

  // ------------------------------------------------------------- messages

  /** A text frame from `conn` (ignored unless it is the participant's current connection). */
  handleText(userId: string, conn: HubConn, raw: string): void {
    if (this.conns.get(userId) !== conn) return;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw) as ClientMsg;
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || typeof (msg as { t?: unknown }).t !== 'string') return;
    try {
      this.dispatch(userId, msg);
    } catch (err) {
      this.emit({ t: 'error', text: `message ${msg.t} from ${userId}: ${(err as Error).message}` });
      this.notice(userId, 'error', '서버에서 요청을 처리하지 못했습니다.');
    }
  }

  private dispatch(userId: string, msg: ClientMsg): void {
    switch (msg.t) {
      case 'op':
        this.onOp(userId, msg.baseSeq, msg.batch);
        return;
      case 'lock':
        this.onLock(userId, msg);
        return;
      case 'unlock':
        this.onUnlock(userId, msg.kind);
        return;
      case 'frozen':
        if (this.freeze?.waiting.delete(userId)) this.maybeFrozen();
        return;
      case 'flushed':
        this.flushedBy(userId);
        return;
      case 'digest':
        if (Number.isInteger(msg.seq) && typeof msg.hash === 'string' && msg.hash.length <= 128) this.onDigest(userId, msg.seq, msg.hash);
        return;
      case 'resync': {
        const p = this.auth.get(userId);
        const c = this.conns.get(userId);
        if (p && c) this.welcome(p, c);
        // asked for the document while they lost theirs: the next editor gives it
        if (this.snap?.provider === userId) this.nextProvider();
        // their edits on the way are void: a freeze need not wait for them
        if (this.freeze?.waiting.delete(userId)) this.maybeFrozen();
        return;
      }
      case 'checkpoint':
        if (!this.isAdmin(userId)) return this.notice(userId, 'warn', '관리자만 현재 버전을 확인할 수 있습니다.');
        void this.checkpoint(userId, typeof msg.memo === 'string' ? msg.memo.slice(0, 200) : undefined);
        return;
      case 'save':
        if (!this.isAdmin(userId)) return this.notice(userId, 'warn', '관리자만 저장할 수 있습니다.');
        this.save().then(
          (r) => this.notice(userId, 'info', `저장했습니다: ${r.path}`),
          (e: Error) => this.notice(userId, 'error', `저장하지 못했습니다: ${e.message}`),
        );
        return;
      case 'snapshotError':
        if (this.snap && this.snap.reqId === msg.reqId && this.snap.provider === userId) this.nextProvider();
        return;
      case 'profile': {
        const r = this.auth.setProfile(userId, { name: msg.name, color: msg.color });
        if (!r.ok) return this.notice(userId, 'warn', PROFILE_REFUSED[r.reason]);
        this.broadcast({ t: 'users', list: this.users() });
        this.emit({ t: 'users' });
        return;
      }
      case 'complete':
        this.onComplete(userId, msg);
        return;
      case 'completeCancel': {
        const c = this.completions.get(userId);
        if (c && c.id === msg.id) this.cancelCompletion(userId);
        return;
      }
      case 'lexiconSeed':
        this.onLexiconSeed(userId, msg.texts);
        return;
      case 'completeFeedback':
        this.onFeedback(userId, msg);
        return;
      case 'trainConsent':
        if (this.auth.get(userId)?.role !== 'host') return;
        this.setTrainConsent(msg.on === true);
        return;
      case 'guestSave':
        if (this.auth.get(userId)?.role !== 'host') return;
        this.setGuestSave(msg.on === true);
        return;
      case 'present':
        if (msg.on === true) this.setPresenter(userId);
        else if (this.presenter?.id === userId) this.setPresenter(null);
        return;
      case 'view':
        this.onView(userId, msg);
        return;
      case 'ping':
        this.send(userId, { t: 'pong' });
        return;
    }
  }

  /** The host lets participants save copies on their own PCs, or stops it (off at every start). */
  private setGuestSave(on: boolean): void {
    if (this.guestSave === on) return;
    this.guestSave = on;
    this.broadcast({ t: 'guestSave', on });
  }

  /** The document came from a DRM-protected file. */
  get drm(): boolean {
    return this.store.meta.drm === true;
  }

  // -------------------------------------------------------- presenter mode

  /** Anyone may take the presenter role; everyone hears who has it. */
  private setPresenter(id: string | null): void {
    if ((this.presenter?.id ?? null) === id) return;
    this.presenter = id ? { id, at: 0 } : null;
    this.broadcast({ t: 'presenter', id });
  }

  /** The presenter's screen moved: pass it on to everyone else (at most one every 40 ms). */
  private onView(userId: string, msg: ViewSpot): void {
    const p = this.presenter;
    if (!p || p.id !== userId) return;
    const { page, x, y } = msg;
    if (!Number.isInteger(page) || page < 0 || page > 1e6) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return;
    const now = Date.now();
    if (now - p.at < 40) return;
    p.at = now;
    p.view = { page, x, y };
    this.broadcast({ t: 'view', page, x, y }, userId);
  }

  // ---------------------------------------------------------- autocomplete

  /** Where autocomplete requests go (the relay link); editors hear when it comes and goes. */
  setLlm(upstream: LlmUpstream | null): void {
    this.llm = upstream;
    this.llmChanged();
  }

  /**
   * The host PC's word dictionary (docs/autocomplete.md 9): suggestions when no model answers, for
   * every editor. `learn`: it learns from this session's typing and document (off for DRM documents).
   */
  setLocal(local: LocalSuggester | null, opts: { learn: boolean }): void {
    this.local = local;
    this.localLearn = Boolean(local) && opts.learn && !this.store.meta.drm;
    this.llmChanged();
  }

  private llmMsg(): Extract<ServerMsg, { t: 'llm' }> {
    return { t: 'llm', available: this.llmShown !== 'off', source: this.llmShown, ...(this.localLearn ? { learn: true } : {}) };
  }

  /** Re-read where suggestions come from and tell the editors when it changed. */
  llmChanged(): void {
    this.trainChanged();
    const source: CompletionSource = this.llm?.available() ? 'model' : this.local ? 'local' : 'off';
    if (source === this.llmShown) return;
    this.llmShown = source;
    this.broadcast(this.llmMsg());
  }

  /** The host allows (or stops) recording suggestion choices for training in this session. */
  setTrainConsent(on: boolean): void {
    this.trainOn = on;
    this.trainChanged();
  }

  /** Recording is offered (the relay keeps a record, not a DRM document) / on (the host has not turned it off). */
  get training(): { offered: boolean; on: boolean } {
    return { ...this.trainShown };
  }

  private trainChanged(): void {
    const offered = Boolean(this.llm?.trains?.()) && !this.store.meta.drm;
    const on = offered && this.trainOn;
    if (offered === this.trainShown.offered && on === this.trainShown.on) return;
    this.trainShown = { offered, on };
    this.broadcast({ t: 'train', offered, on });
  }

  /** An editor's feedback on a suggestion the model gave it: to the relay's record, if allowed. */
  private onFeedback(userId: string, msg: Extract<ClientMsg, { t: 'completeFeedback' }>): void {
    if (typeof msg.id !== 'string') return;
    const key = `${userId}\u0000${msg.id}`;
    const a = this.answered.get(key);
    this.answered.delete(key);
    if (!a || !this.trainShown.on || !this.llm?.feedback) return;
    const now = this.now();
    if (now - a.at > 60_000) return;
    const r = this.feedbackRate.get(userId);
    if (!r || now - r.since > 60_000) this.feedbackRate.set(userId, { n: 1, since: now });
    else if (++r.n > 60) return;
    const fb = checkFeedback(msg);
    if (!fb) return;
    const user = createHash('sha256').update(`${this.trainSalt}:${userId}`).digest('hex').slice(0, 12);
    this.llm.feedback(a.ref, { ...fb, user });
  }

  private rememberAnswer(userId: string, id: string, ref: number): void {
    const now = this.now();
    for (const [k, v] of this.answered) {
      if (now - v.at <= 60_000 && this.answered.size < 2000) break;
      this.answered.delete(k);
    }
    this.answered.set(`${userId}\u0000${id}`, { ref, at: now });
  }

  private onComplete(userId: string, msg: Extract<ClientMsg, { t: 'complete' }>): void {
    if (typeof msg.id !== 'string' || !/^[\w-]{1,32}$/.test(msg.id)) return;
    const id = msg.id;
    this.cancelCompletion(userId);
    const end = (ok: boolean, reason?: string) => this.send(userId, { t: 'completeEnd', id, ok, ...(reason ? { reason } : {}) });
    const ctx = checkCompletionContext(msg);
    if (!ctx) return end(false, 'bad-request');
    // the model only for those who turned LLM suggestions on in this session (0.9.3, docs/autocomplete.md 14)
    const modelUp = Boolean(this.llm?.available());
    const model = modelUp && msg.model === true ? this.llm : null;
    if (!model && !this.local) return end(false, modelUp ? 'model-off' : 'unavailable');
    const now = this.now();
    // editors wait for a pause in typing; anything faster is not a person typing
    if (now - (this.completionAt.get(userId) ?? -Infinity) < 150) return end(false, 'busy');
    this.completionAt.set(userId, now);
    if (this.localLearn) this.local!.learnTyping(userId, ctx.prefix);
    if (!model) return this.answerLocally(userId, id, ctx);
    const entry = { id, cancel: () => {} };
    let sent = false;
    this.completions.set(userId, entry);
    entry.cancel = model.complete(
      ctx,
      (text, i) => {
        if (this.completions.get(userId) !== entry) return;
        sent = true;
        this.send(userId, { t: 'completeChunk', id, text, ...(i ? { i } : {}) });
      },
      (ok, reason, ref, result) => {
        if (this.completions.get(userId) !== entry) return;
        this.completions.delete(userId);
        if (ok && ref !== undefined) this.rememberAnswer(userId, id, ref);
        // the model could not answer: the dictionary does, in the same request
        if (!ok && !sent && this.local && reason !== 'bad-request') return this.answerLocally(userId, id, ctx);
        if (!ok || !result?.final) return end(ok, reason);
        // the relay's pick; fewer than COMPLETE_MIN_SHOWN (and not under the floor): the dictionary fills up
        const final = [...result.final];
        const local: number[] = [];
        if (!result.gated && final.length < COMPLETE_MIN_SHOWN && this.local) {
          for (const t of this.local.suggestions(ctx.prefix, ctx.suffix, COMPLETE_CANDIDATES)) {
            if (final.length >= COMPLETE_MIN_SHOWN) break;
            if (final.includes(t)) continue;
            local.push(final.length);
            final.push(t);
          }
        }
        this.send(userId, { t: 'completeEnd', id, ok: true, final, ...(local.length ? { local } : {}) });
      },
      msg.explicit === true ? { explicit: true } : {},
    );
  }

  /** Answers from the host PC's word dictionary (possibly none), the likeliest first. */
  private answerLocally(userId: string, id: string, ctx: CompletionContext): void {
    const list = this.local?.suggestions(ctx.prefix, ctx.suffix, COMPLETE_CANDIDATES) ?? [];
    list.forEach((text, i) => this.send(userId, { t: 'completeChunk', id, text, ...(i ? { i } : {}), src: 'local' }));
    this.send(userId, { t: 'completeEnd', id, ok: true });
  }

  /** Paragraphs of the opened document from the host's own editor, for the dictionary. */
  private onLexiconSeed(userId: string, texts: unknown): void {
    if (!this.localLearn || this.auth.get(userId)?.role !== 'host' || !Array.isArray(texts)) return;
    const MAX_PARAS = 20_000;
    const list = texts
      .slice(0, 500)
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.slice(0, 4000))
      .slice(0, Math.max(0, MAX_PARAS - this.seeded));
    if (!list.length) return;
    this.seeded += list.length;
    this.local!.learnTexts(list);
  }

  private cancelCompletion(userId: string): void {
    const c = this.completions.get(userId);
    if (!c) return;
    this.completions.delete(userId);
    c.cancel();
  }

  handleBinary(userId: string, conn: HubConn, data: Uint8Array): void {
    if (this.conns.get(userId) !== conn) return;
    let frame: ReturnType<typeof decodeFrame>;
    try {
      frame = decodeFrame(data);
    } catch {
      return;
    }
    const { header, payload } = frame;
    if (header.kind === 'blob') {
      if (payload.length > this.opts.maxBlobBytes) return this.notice(userId, 'error', '첨부 데이터가 너무 큽니다.');
      try {
        this.store.putBlob(header.id, payload);
      } catch {
        /* bad id */
      }
      return;
    }
    if (header.kind === 'doc') this.onSnapshot(userId, header.id, header.seq, payload);
  }

  private isAdmin(userId: string): boolean {
    const r = this.auth.get(userId)?.role;
    return r === 'host' || r === 'admin';
  }

  // ------------------------------------------------------------------ ops

  private onOp(userId: string, baseSeq: unknown, batch: Batch): void {
    const id = typeof (batch as { id?: unknown })?.id === 'string' ? batch.id.slice(0, 200) : '';
    const reject = (reason: string, holder?: string) => this.send(userId, { t: 'reject', id, reason, ...(holder ? { holder } : {}) });
    if (!Number.isInteger(baseSeq)) return reject('invalid');
    const problem = validateBatch(batch);
    if (problem) {
      this.emit({ t: 'error', text: `invalid batch from ${userId}: ${problem}` });
      return reject('invalid');
    }
    if (batch.author !== userId) return reject('invalid');
    if (batch.cls === 'C' && !this.mayEditAll(userId)) return reject('locked', this.seqr.locks.docHolder());
    for (const b of blobRefs(batch.steps)) if (!this.store.getBlob(b)) return reject('missing-blob');

    const now = this.now();
    const r = this.seqr.submit(baseSeq as number, batch, now);
    if (!r.ok) return reject(r.reason, r.holder);
    this.persist(r.entry);
    this.shiftWants(r.entry);
    this.send(userId, { t: 'ack', id: batch.id, seq: r.entry.seq, ts: r.entry.ts });
    this.broadcastEntry(r.entry, userId);
    if (this.trackHandles(r.entry)) this.compactNow();
    else this.scheduleCompaction();
  }

  /** Document-wide edits need the document lock, unless the person edits alone (nobody to freeze). */
  private mayEditAll(userId: string): boolean {
    if (this.seqr.locks.docHolder() === userId) return true;
    if (this.freeze && this.freeze.holder !== userId) return false;
    if (this.conns.size === 1 && this.conns.has(userId)) return true;
    return this.wasAlone?.id === userId && this.now() < this.wasAlone.until;
  }

  private persistFailedAt = 0;

  /**
   * Append an accepted entry to the session's log. A write error (disk full ...) must not keep the entry
   * from its author and the others: it is part of the document already, and an edit without an answer
   * would leave its author waiting for ever.
   */
  private persist(entry: SequencedBatch): void {
    try {
      this.store.appendLog(entry);
    } catch (err) {
      this.emit({ t: 'error', text: `autosave failed: ${(err as Error).message}` });
      if (this.now() - this.persistFailedAt < 60_000) return;
      this.persistFailedAt = this.now();
      for (const p of this.auth.all()) {
        if (p.role === 'host') this.notice(p.id, 'error', '자동 저장 파일을 쓰지 못했습니다. 디스크 공간을 확인하고 [저장]을 눌러 주세요.');
      }
    }
  }

  /**
   * Record the handles an entry produces; returns true when it uses a handle that a
   * newcomer replaying from the current base would not have, or did something another PC may do
   * otherwise (`expect`): who loads the document again must get it from an editor, not do it again.
   */
  private trackHandles(entry: SequencedBatch): boolean {
    let stale = false;
    for (const s of entry.batch.steps) {
      const call = s.call;
      if (!call) continue;
      if (call.expect !== undefined) stale = true;
      for (const i of call.inHandles ?? []) {
        const h = String(call.a[i]);
        const at = this.handleSeq.get(h);
        if (at === undefined || at <= this.seqr.baseSeq) {
          if (!call.m.startsWith('discard')) stale = true;
        }
      }
      if (call.outHandle) this.handleSeq.set(call.outHandle, entry.seq);
    }
    if (stale) this.needBaseAt = Math.max(this.needBaseAt, entry.seq);
    return stale;
  }

  private broadcastEntry(entry: SequencedBatch, except?: string): void {
    const blobs = blobRefs(entry.batch.steps);
    const text = JSON.stringify({ t: 'op', entry } satisfies ServerMsg);
    for (const [id, c] of this.conns) {
      if (id === except) continue;
      for (const b of blobs) this.sendBlob(c, b);
      try {
        c.sendText(text);
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------- locks

  private onLock(userId: string, msg: Extract<ClientMsg, { t: 'lock' }>): void {
    // every request gets an answer: the editor holds a command back until it comes
    const id = Number.isInteger(msg.id) ? msg.id : undefined;
    const answer = (target: LockTarget, ok: boolean, holder?: string) => this.answerLock(userId, target, ok, id, holder);
    this.wants.delete(userId); // a new request replaces the one that waits
    if (!isLockTarget(msg.target) || !Number.isInteger(msg.seq)) {
      const t = (msg.target as { t?: unknown } | undefined)?.t;
      if (t === 'para' || t === 'region' || t === 'range' || t === 'doc') answer(msg.target, false);
      return;
    }
    const ds = this.seqr.deltasSince(msg.seq);
    const target = ds && mapLockTarget(msg.target, ds);
    if (!target) return answer(msg.target, false);
    if (this.freeze && this.freeze.holder !== userId) return answer(target, false, this.freeze.holder);
    const blockers = this.seqr.locks.blocking(userId, target);
    if (blockers.length) {
      // held for too long already: the answer comes once the holder gave it up (settleWants)
      const overdue = blockers.every((e) => this.overdue(e));
      if (overdue || target.t === 'para') this.wants.set(userId, { target, id, answered: !overdue });
      if (overdue) this.settleWants();
      else answer(target, false, blockers[0]!.owner);
      return;
    }
    if (target.t === 'doc') return this.requestDocLock(userId, target, id);
    this.seqr.locks.acquire(userId, target, this.now());
    answer(target, true);
    this.locksChanged();
    this.settleWants(); // the paragraph just left may be what somebody waits for
  }

  private answerLock(userId: string, target: LockTarget, ok: boolean, id?: number, holder?: string): void {
    this.send(userId, { t: 'lockResult', seq: this.seqr.seq, target, ok, ...(holder ? { holder } : {}), ...(id !== undefined ? { id } : {}) });
  }

  private locksChanged(): void {
    this.broadcastLocks();
    this.broadcast({ t: 'users', list: this.users() });
  }

  // ------------------------------------- longest hold: handing a line over

  private overdue(e: LockEntry): boolean {
    return this.opts.maxHoldMs > 0 && e.target.t !== 'doc' && this.now() - (e.since ?? e.active) >= this.opts.maxHoldMs;
  }

  /** Requests that wait follow the document's structure like the locks do. */
  private shiftWants(entry: SequencedBatch): void {
    if (!this.wants.size) return;
    const ds = deltasOfSteps(entry.batch.steps);
    if (!ds.length) return;
    for (const [id, w] of [...this.wants]) {
      const target = mapLockTarget(w.target, ds);
      if (target) w.target = target;
      else {
        this.wants.delete(id);
        if (!w.answered) this.answerLock(id, w.target, false, w.id);
      }
    }
  }

  /**
   * Give waiting people their turn: at once when the place is free, and when it was held for `maxHoldMs`
   * after its holder sent what they typed and gave it up ({t:'yield'}, at most `yieldMs`). The place goes
   * straight from one to the other, so the holder's next keystroke cannot take it back in between.
   */
  private settleWants(): void {
    if (!this.wants.size) {
      this.yielding.clear();
      return;
    }
    if (this.freeze) return;
    const now = this.now();
    let changed = false;
    const asked = new Set<string>();
    for (const [userId, w] of [...this.wants]) {
      let blockers = this.seqr.locks.blocking(userId, w.target);
      if (blockers.length && blockers.every((e) => this.overdue(e))) {
        for (const owner of new Set(blockers.map((e) => e.owner))) {
          asked.add(owner);
          const until = this.yielding.get(owner);
          const kinds = blockers.filter((e) => e.owner === owner).map((e) => e.target.t);
          if (until === undefined) {
            this.yielding.set(owner, now + this.opts.yieldMs);
            this.send(owner, { t: 'yield', kinds, toName: this.auth.get(userId)?.name ?? '' });
          } else if (now >= until) {
            for (const k of kinds) this.seqr.locks.release(owner, k);
            this.yielding.delete(owner);
            changed = true;
          }
        }
        blockers = this.seqr.locks.blocking(userId, w.target);
      }
      if (blockers.length) continue;
      this.wants.delete(userId);
      changed = true;
      if (w.target.t === 'doc') {
        this.locksChanged();
        this.requestDocLock(userId, w.target, w.id);
        return; // the rest waits for the end of the document lock
      }
      this.seqr.locks.acquire(userId, w.target, now);
      if (!w.answered) this.answerLock(userId, w.target, true, w.id);
      else {
        this.seqr.locks.setActive(userId, w.target.t, now - Math.max(0, this.opts.idleLockMs - HANDED_IDLE_MS));
        this.notice(userId, 'info', '기다리던 곳을 이제 편집할 수 있습니다.');
      }
    }
    for (const owner of [...this.yielding.keys()]) if (!asked.has(owner)) this.yielding.delete(owner);
    if (changed) this.locksChanged();
  }

  private onUnlock(userId: string, kind: unknown): void {
    const k = typeof kind === 'string' && ['para', 'region', 'range', 'doc'].includes(kind) ? (kind as LockKind) : undefined;
    if (this.freeze?.holder === userId && this.freeze.purpose === 'doc' && (k === undefined || k === 'doc')) {
      this.endFreeze();
    }
    if ((k ?? 'para') === 'para') this.wants.delete(userId); // the caret left the place it waited for
    if (this.seqr.locks.held(userId, k).length === 0) {
      // nothing to give back (it expired): the editor still waits for a list without it
      this.send(userId, { t: 'locks', seq: this.seqr.seq, list: this.seqr.locks.list() });
      return;
    }
    this.seqr.locks.release(userId, k);
    this.locksChanged();
    this.settleWants();
  }

  private expireIdleLocks(): void {
    const expired = this.seqr.locks.expireIdle(this.now(), this.opts.idleLockMs);
    if (expired.length) this.locksChanged();
  }

  // ------------------------------------------------- freeze / document lock

  private requestDocLock(userId: string, target: { t: 'doc' }, id?: number): void {
    const f = this.freeze;
    if (f) {
      if (f.holder === userId && f.purpose === 'doc' && !f.locked) {
        // asked again while everybody is being frozen: this request gets the answer
        if (f.reqId !== undefined) this.answerLock(userId, target, false, f.reqId);
        f.reqId = id;
        return;
      }
      const ok = f.holder === userId && f.locked && f.purpose === 'doc';
      return this.answerLock(userId, target, ok, id, ok ? undefined : f.holder);
    }
    // Region / range locks of others block a document lock (their structural edit is in progress).
    const blocker = this.seqr.locks.blocking(userId, target)[0];
    if (blocker) return this.answerLock(userId, target, false, id, blocker.owner);
    this.startFreeze(userId, 'doc', undefined, id);
  }

  private startFreeze(holder: string, purpose: FreezeState['purpose'], memo?: string, reqId?: number): void {
    const holderName = this.auth.get(holder)?.name ?? '';
    const waiting = new Set([...this.conns.keys()].filter((id) => purpose === 'checkpoint' || id !== holder));
    this.freeze = { holder, purpose, waiting, timer: null, locked: false, memo, reqId };
    for (const id of waiting) this.send(id, { t: 'freeze', holder, holderName });
    this.freeze.timer = setTimeout(() => this.onFrozen(), this.opts.freezeTimeoutMs);
    this.maybeFrozen();
  }

  private maybeFrozen(): void {
    if (this.freeze && !this.freeze.locked && this.freeze.waiting.size === 0) this.onFrozen();
  }

  /** Everybody flushed their edits (or the timeout passed): take the document lock. */
  private onFrozen(): void {
    const f = this.freeze;
    if (!f || f.locked) return;
    if (f.timer) clearTimeout(f.timer);
    f.timer = null;
    f.locked = true;
    // Paragraph locks of others stay (they come back after unfreeze); the doc lock refuses their edits.
    const r = this.seqr.locks.acquire(f.holder, { t: 'doc' }, this.now());
    if (!r.ok) {
      // A region lock was taken while freezing.
      if (f.purpose === 'doc') this.answerLock(f.holder, { t: 'doc' }, false, f.reqId, r.holder);
      else this.notice(f.holder, 'warn', '다른 사용자가 표나 개체를 편집 중이어서 확인하지 못했습니다.');
      this.endFreeze();
      return;
    }
    this.broadcastLocks();
    if (f.purpose === 'doc') {
      this.answerLock(f.holder, { t: 'doc' }, true, f.reqId);
      f.timer = setTimeout(() => {
        if (this.freeze === f) {
          this.notice(f.holder, 'warn', '문서 잠금 시간이 지나 잠금을 해제했습니다.');
          this.endFreeze();
        }
      }, this.opts.docLockMaxMs);
    } else {
      void this.finishCheckpoint(f);
    }
  }

  private endFreeze(): void {
    const f = this.freeze;
    if (!f) return;
    if (f.timer) clearTimeout(f.timer);
    this.freeze = null;
    if (!f.locked && f.purpose === 'doc') this.answerLock(f.holder, { t: 'doc' }, false, f.reqId);
    this.seqr.locks.release(f.holder, 'doc');
    this.broadcast({ t: 'unfreeze' });
    this.broadcastLocks();
    this.settleWants();
    const q = this.queuedCheckpoint;
    this.queuedCheckpoint = null;
    if (q && !this.ended && this.conns.has(q.by)) void this.checkpoint(q.by, q.memo);
  }

  // ------------------------------------------------------------- snapshots

  /**
   * Ask a connected editor to export the document at its (fully acknowledged) state. Only a snapshot in
   * the base's format becomes the new base.
   */
  requestSnapshot(format: DocInfo['format'] = this.doc.format): Promise<{ bytes: Uint8Array; seq: number }> {
    return new Promise((resolve, reject) => {
      const job = this.snap;
      if (job && job.format === format) {
        job.waiters.push({ resolve, reject });
        return;
      }
      if (job) {
        // one export at a time: ask in the other format once this one is done
        const again = () => this.requestSnapshot(format).then(resolve, reject);
        job.waiters.push({ resolve: again, reject: again });
        return;
      }
      this.snap = {
        format,
        reqId: newSecret(9),
        provider: '',
        tried: new Set(),
        timer: undefined,
        waiters: [{ resolve, reject }],
      };
      this.nextProvider();
    });
  }

  /** Host first, then admins, then the longest-connected editors. */
  private providers(): string[] {
    const rank = (p: Participant) => (p.role === 'host' ? 0 : p.role === 'admin' ? 1 : 2);
    return this.auth
      .all()
      .filter((p) => this.conns.has(p.id) && !this.awaitingBase.has(p.id))
      .sort((a, b) => rank(a) - rank(b) || a.joinedAt - b.joinedAt)
      .map((p) => p.id);
  }

  private nextProvider(): void {
    const job = this.snap;
    if (!job) return;
    clearTimeout(job.timer);
    const next = this.providers().find((id) => !job.tried.has(id));
    if (!next) {
      this.snap = null;
      for (const w of job.waiters) w.reject(new Error('문서를 내보낼 수 있는 편집기가 연결되어 있지 않습니다.'));
      return;
    }
    job.tried.add(next);
    job.provider = next;
    job.reqId = newSecret(9);
    job.timer = setTimeout(() => this.nextProvider(), this.opts.snapshotTimeoutMs);
    this.send(next, { t: 'snapshotRequest', reqId: job.reqId, format: job.format });
  }

  private onSnapshot(userId: string, reqId: string, seq: number | undefined, bytes: Uint8Array): void {
    const job = this.snap;
    if (!job || job.reqId !== reqId || job.provider !== userId) return;
    const valid =
      Number.isInteger(seq) &&
      (seq as number) >= this.seqr.baseSeq &&
      (seq as number) <= this.seqr.seq &&
      bytes.length <= this.opts.maxDocBytes &&
      looksLikeDoc(bytes, job.format);
    if (!valid) {
      this.emit({ t: 'error', text: `invalid snapshot from ${userId} (seq ${seq}, ${bytes.length} bytes)` });
      this.nextProvider();
      return;
    }
    clearTimeout(job.timer);
    this.snap = null;
    const copy = new Uint8Array(bytes); // detach from the socket buffer
    if (job.format === this.doc.format) this.adoptBase(copy, seq as number);
    for (const w of job.waiters) w.resolve({ bytes: copy, seq: seq as number });
  }

  /** A snapshot becomes the new base in the session directory (autosave for recovery; no file next to the document). */
  private adoptBase(bytes: Uint8Array, seq: number): void {
    if (seq < this.seqr.baseSeq) return;
    this.seqr.compact(seq, this.opts.retainEntries);
    this.baseBytes = bytes;
    this.store.writeBase(seq, bytes, this.seqr.baseAttribution.toJSON(), this.seqr.since(seq));
  }

  private scheduleCompaction(): void {
    if (this.seqr.seq - this.seqr.baseSeq >= this.opts.compactEveryOps) {
      this.compactNow();
      return;
    }
    if (this.compactTimer) clearTimeout(this.compactTimer);
    this.compactTimer = setTimeout(() => this.compactNow(), this.opts.compactAfterMs);
    this.compactTimer.unref?.();
  }

  private compactNow(): void {
    if (this.compactTimer) clearTimeout(this.compactTimer);
    this.compactTimer = null;
    if (this.seqr.seq === this.seqr.baseSeq) return;
    this.requestSnapshot().catch((e: Error) => this.emit({ t: 'error', text: `자동 저장 실패: ${e.message}` }));
  }

  /**
   * Ask every connected editor to send the typing it holds back (ClientSync, at most a second) and
   * wait until each has it acknowledged, left, or `flushTimeoutMs` passed.
   */
  private flushEditors(): Promise<void> {
    const waiting = new Set(this.conns.keys());
    if (!waiting.size) return Promise.resolve();
    return new Promise((resolve) => {
      const w = {
        waiting,
        done: () => {
          clearTimeout(timer);
          this.flushing.delete(w);
          resolve();
        },
      };
      const timer = setTimeout(w.done, this.opts.flushTimeoutMs);
      this.flushing.add(w);
      for (const id of waiting) this.send(id, { t: 'flush' });
    });
  }

  private flushedBy(userId: string): void {
    for (const w of [...this.flushing]) if (w.waiting.delete(userId) && !w.waiting.size) w.done();
  }

  /** "저장": export the current document as HWPX and write it next to the original (DocStore.saveWork). */
  async save(): Promise<{ path: string; seq: number }> {
    if (this.opts.flushTimeoutMs > 0) await this.flushEditors(); // nobody's last second of typing is left out
    if (this.lastSaved && !this.dirty) return { path: this.lastSaved.path, seq: this.lastSaved.seq };
    const { bytes, seq } = await this.exportCurrent();
    const ts = this.now();
    const path = this.store.saveWork(bytes);
    this.lastSaved = { path, seq, ts };
    this.savedSeq = seq;
    this.emit({ t: 'saved', path, seq });
    return { path, seq };
  }

  /** The current document as HWPX (SAVE_FORMAT), for "양식으로 저장" (forms.ts); written nowhere here. */
  async exportHwpx(): Promise<Uint8Array> {
    if (this.opts.flushTimeoutMs > 0) await this.flushEditors();
    return (await this.exportCurrent()).bytes;
  }

  private async exportCurrent(): Promise<{ bytes: Uint8Array; seq: number }> {
    const target = this.seqr.seq;
    if (this.seqr.baseSeq === target && this.doc.format === SAVE_FORMAT) return { bytes: this.baseBytes, seq: target };
    const r = await this.requestSnapshot(SAVE_FORMAT);
    // A compaction snapshot that was already in flight may be older: ask again.
    return r.seq < target ? this.requestSnapshot(SAVE_FORMAT) : r;
  }

  // ----------------------------------------------------------- checkpoint

  /**
   * "현재 버전 확인": freeze everybody, export the document, write the confirmed
   * copy, then sequence an attribution reset so that only later edits stay highlighted.
   */
  async checkpoint(byUserId: string, memo?: string): Promise<void> {
    if (this.freeze) {
      // document locks are short (a command and its release); run the checkpoint right after
      if (this.freeze.purpose === 'doc' && !this.queuedCheckpoint) {
        this.queuedCheckpoint = { by: byUserId, ...(memo ? { memo } : {}) };
        this.notice(byUserId, 'info', '진행 중인 문서 작업이 끝나면 현재 버전을 확인합니다.');
      } else {
        this.notice(byUserId, 'warn', '다른 문서 작업이 진행 중입니다. 잠시 후 다시 시도하세요.');
      }
      return;
    }
    if (this.seqr.locks.list().some((e) => e.owner !== byUserId && (e.target.t === 'region' || e.target.t === 'range'))) {
      this.notice(byUserId, 'warn', '다른 사용자가 표나 개체를 편집 중입니다. 잠시 후 다시 시도하세요.');
      return;
    }
    this.startFreeze(byUserId, 'checkpoint', memo);
  }

  private async finishCheckpoint(f: FreezeState): Promise<void> {
    const by = f.holder;
    const byName = this.auth.get(by)?.name ?? '';
    try {
      let r = await this.requestSnapshot(SAVE_FORMAT);
      if (r.seq !== this.seqr.seq) r = await this.requestSnapshot(SAVE_FORMAT);
      if (r.seq !== this.seqr.seq) throw new Error('문서가 확인 도중 바뀌었습니다.');
      const n = (this.checkpoints[this.checkpoints.length - 1]?.n ?? 0) + 1;
      const ts = this.now();
      let path: string | undefined;
      try {
        path = this.store.saveConfirmed(r.bytes, n, ts);
      } catch (err) {
        this.notice(by, 'error', `확인본 파일을 쓰지 못했습니다: ${(err as Error).message}`);
      }
      // The reset is a sequenced batch so that clients clear highlights at exactly this point.
      const batch: Batch = {
        id: `checkpoint:${n}:${newSecret(6)}`,
        author: by,
        cls: 'C',
        steps: [{ addrs: [], bind: [], effects: [{ t: 'reset' }] }],
      };
      const sub = this.seqr.submit(this.seqr.seq, batch, ts);
      if (!sub.ok) throw new Error(`reset refused: ${sub.reason}`);
      this.persist(sub.entry);
      this.broadcastEntry(sub.entry);
      const info: CheckpointInfo = { n, seq: sub.entry.seq, ts, by, byName, ...(f.memo ? { memo: f.memo } : {}), ...(path ? { file: path.split(/[\\/]/).pop()! } : {}) };
      this.checkpoints.push(info);
      this.store.writeCheckpoints(this.checkpoints);
      this.broadcast({ t: 'checkpoints', list: this.checkpointList() });
      this.emit({ t: 'checkpoint', info, ...(path ? { path } : {}) });
      this.notice(by, 'info', `확인 v${n}을(를) 기록했습니다. 이후 편집만 하이라이트됩니다.`);
    } catch (err) {
      this.notice(by, 'error', `현재 버전 확인에 실패했습니다: ${(err as Error).message}`);
      this.emit({ t: 'error', text: `checkpoint failed: ${(err as Error).message}` });
    } finally {
      if (this.freeze === f) this.endFreeze();
    }
  }

  // ---------------------------------------------------------------- digests

  /**
   * Clients report a hash of their document at a sequence. The host's hash is
   * the reference; without a connected host the majority of at least three wins.
   */
  private onDigest(userId: string, seq: number, hash: string): void {
    if (seq < this.seqr.baseSeq || seq > this.seqr.seq) return;
    let m = this.digests.get(seq);
    if (!m) {
      m = new Map();
      this.digests.set(seq, m);
      if (this.digests.size > 32) this.digests.delete(Math.min(...this.digests.keys()));
    }
    m.set(userId, hash);
    const host = this.auth.all().find((p) => p.role === 'host' && m.has(p.id));
    let ref: string | undefined = host ? m.get(host.id) : undefined;
    if (!ref && m.size >= 3) {
      const count = new Map<string, number>();
      for (const h of m.values()) count.set(h, (count.get(h) ?? 0) + 1);
      const [best, n] = [...count.entries()].sort((a, b) => b[1] - a[1])[0]!;
      if (n * 2 > m.size) ref = best;
    }
    if (!ref) return;
    for (const [u, h] of m) {
      if (h !== ref) {
        m.delete(u);
        this.emit({ t: 'error', text: `digest mismatch: ${u} at seq ${seq}` });
        this.send(u, { t: 'desync', seq });
      }
    }
  }

  // ------------------------------------------------------------------ admin

  /** Remove someone; while approval is on, their name cannot ask to come back in this session. */
  kick(userId: string): boolean {
    const p = this.auth.get(userId);
    if (!p || p.role === 'host') return false;
    if (this.auth.approval) this.auth.ban(userId);
    else this.auth.remove(userId);
    this.closeWaiting(userId, 'kicked');
    this.disconnect(userId, 'kicked');
    if (!p.approved) this.entryChanged();
    return true;
  }

  /** New invite token; optionally disconnects everybody but the host. */
  reissue(ttlMs: number, dropParticipants: boolean): ReturnType<Auth['reissue']> {
    const r = this.auth.reissue(ttlMs, dropParticipants);
    for (const p of r.dropped) {
      this.closeWaiting(p.id, 'kicked');
      this.disconnect(p.id, 'kicked');
    }
    if (r.dropped.some((p) => !p.approved)) this.entryChanged();
    return r;
  }

  setRole(userId: string, role: 'admin' | 'editor'): boolean {
    const p = this.auth.setRole(userId, role);
    if (!p) return false;
    this.broadcast({ t: 'users', list: this.users() });
    this.emit({ t: 'users' });
    return true;
  }

  private disconnect(userId: string, reason: 'kicked' | 'session-ended'): void {
    const c = this.conns.get(userId);
    this.conns.delete(userId);
    if (c) {
      this.sendTo(c, { t: 'bye', reason });
      c.close();
    }
    this.dropUserState(userId);
    this.broadcast({ t: 'users', list: this.users() });
    this.emit({ t: 'users' });
  }

  /**
   * Close every connection. `save` (default): first save the edits that are not in a Hangul file yet.
   * `save: false`: discard them; the session record is deleted (nothing to recover).
   */
  async end(opts: { save?: boolean } = {}): Promise<{ path?: string; error?: string }> {
    if (this.ended) return {}; // e.g. ended from the share panel, then the host window is closed
    const save = opts.save !== false;
    let out: { path?: string; error?: string } = {};
    if (save && this.dirty) {
      try {
        out = { path: (await this.save()).path };
      } catch (err) {
        out = { error: (err as Error).message };
      }
    } else if (save && this.lastSaved) {
      out = { path: this.lastSaved.path };
    }
    this.ended = true;
    if (!out.error) this.store.markEnded(this.now());
    for (const id of [...this.waiting.keys()]) this.closeWaiting(id, 'session-ended');
    for (const id of [...this.conns.keys()]) this.disconnect(id, 'session-ended');
    this.dispose();
    if (!save) this.store.remove();
    return out;
  }

  dispose(): void {
    for (const id of [...this.completions.keys()]) this.cancelCompletion(id);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.compactTimer) clearTimeout(this.compactTimer);
    if (this.freeze?.timer) clearTimeout(this.freeze.timer);
    for (const w of [...this.flushing]) w.done();
    if (this.snap) {
      clearTimeout(this.snap.timer);
      for (const w of this.snap.waiters) w.reject(new Error('session ended'));
      this.snap = null;
    }
  }
}
