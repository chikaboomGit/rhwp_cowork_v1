// Client-side synchronisation state machine (ot.js style):
//   synced -> awaiting(outstanding) -> awaitingWithBuffer(outstanding, buffer)
// Local edits are applied to the document first (optimistic) and sent one batch
// at a time; remote batches are transformed past the pending local ones.
//
// Typing is held back (user decision 2026-12-16): with a `schedule` hook, edits inside one
// paragraph (class A with only ins / del / patch effects: typing, rhwp's replaceBodyTextLocal,
// character formatting) wait in the buffer until typing pauses for HOLD_IDLE_MS, or at most
// HOLD_MAX_MS, and then go out as one batch. Anything that changes the structure (Enter, paste,
// tables: other effects or class B / C), a control message (lock changes) and flush() send at once.

import { AttributionLayer } from './attribution.ts';
import { mapLockEntries, type LockEntry } from './locks.ts';
import { deltasOfSteps, type Batch, type OpClass, type Step } from './ops.ts';
import type { SequencedBatch } from './sequencer.ts';
import type { StructureDelta } from './structure.ts';
import { TransformConflict, transformSteps } from './transform.ts';

export interface ClientSyncHooks {
  /** Send a batch produced on top of server sequence `baseSeq`. */
  send(baseSeq: number, batch: Batch): void;
  /** Apply (already transformed) remote steps to the local document. */
  applyRemote(steps: Step[], author: string): void;
  /** The local document can no longer be reconciled: reload it from the server. */
  resync(reason: string): void;
  /** Server-state steps that just became confirmed (ours on ack, others on receipt). */
  onConfirmed?(steps: Step[], author: string): void;
  /** Run `fn` after `ms` (returns a cancel function). Without it every edit is sent at once. */
  schedule?(fn: () => void, ms: number): () => void;
}

/** Typing is sent once it pauses this long ... */
export const HOLD_IDLE_MS = 400;
/** ... or after this long while it goes on. */
export const HOLD_MAX_MS = 1000;

/** Edits inside one paragraph (no structure change): may wait for a pause. */
function holdable(steps: Step[], cls: OpClass): boolean {
  return cls === 'A' && steps.every((s) => s.effects.every((e) => e.t === 'ins' || e.t === 'del' || e.t === 'patch'));
}

const CLASS_RANK: Record<OpClass, number> = { A: 0, B: 1, C: 2 };

export class ClientSync {
  readonly author: string;
  seq: number;
  private outstanding: Batch | null = null;
  private buffer: Batch | null = null;
  /** Authorship at `seq` (server state). */
  confirmed: AttributionLayer;
  private display: AttributionLayer | null = null;
  private counter = 0;
  private broken = false;
  private hooks: ClientSyncHooks;
  /** Control messages (lock changes) waiting until the buffered edits are sent. */
  private deferred: Array<{ send: (seq: number) => void; drop?: () => void }> = [];
  /** The buffer goes out as soon as nothing is outstanding (else it waits for a pause). */
  private due = false;
  private idleTimer: (() => void) | null = null;
  private maxTimer: (() => void) | null = null;

  constructor(author: string, seq: number, confirmed: AttributionLayer, hooks: ClientSyncHooks) {
    this.hooks = hooks;
    this.author = author;
    this.seq = seq;
    this.confirmed = confirmed;
  }

  /** Local edits not yet acknowledged (sent or held back). */
  get pending(): boolean {
    return this.outstanding !== null || this.buffer !== null;
  }

  /** A batch is on its way to the server (edits held back do not count). */
  get sending(): boolean {
    return this.outstanding !== null;
  }

  /** Send held-back typing now (leaving the page, before a save). */
  flush(): void {
    if (this.broken || !this.buffer) return;
    this.due = true;
    this.kick();
  }

  /** Structure deltas of not-yet-acknowledged local batches (server state -> local state). */
  pendingDeltas(): StructureDelta[] {
    return deltasOfSteps([...(this.outstanding?.steps ?? []), ...(this.buffer?.steps ?? [])]);
  }

  /** Map server-state lock entries into local document coordinates. */
  localLocks(serverLocks: readonly LockEntry[]): LockEntry[] {
    return mapLockEntries(serverLocks, this.pendingDeltas());
  }

  /**
   * Send a control message (e.g. a lock change) once every local edit made so
   * far has been acknowledged. `send` receives the server sequence the local
   * document then reflects, so the server can map addresses in the message.
   * (A lock must not be released before the edits made under it are sequenced,
   * otherwise the next holder could edit a stale paragraph.)
   * `drop` runs instead when it can never be sent (resync, connection lost), so nobody waits for it.
   */
  control(send: (seq: number) => void, drop?: () => void): void {
    if (this.broken) {
      drop?.();
      return;
    }
    this.flush();
    if (this.outstanding === null) send(this.seq);
    else this.deferred.push({ send, drop });
  }

  /** The connection is gone or the document is loaded again: nothing here is sent any more. */
  close(): void {
    if (this.broken) return;
    for (const c of this.discard()) c.drop?.();
  }

  /** A local command was applied to the document. */
  local(steps: Step[], cls: OpClass): void {
    if (this.broken || steps.length === 0) return;
    this.display = null;
    if (this.buffer === null) {
      this.buffer = this.makeBatch(steps, cls);
    } else {
      this.buffer.steps.push(...steps);
      if (CLASS_RANK[cls] > CLASS_RANK[this.buffer.cls]) this.buffer.cls = cls;
    }
    const schedule = this.hooks.schedule;
    if (!schedule || !holdable(steps, cls) || this.deferred.length) {
      this.due = true; // (a waiting control message must not wait for a pause as well)
    } else if (!this.due) {
      this.idleTimer?.();
      this.idleTimer = schedule(() => this.timeUp(), HOLD_IDLE_MS);
      this.maxTimer ??= schedule(() => this.timeUp(), HOLD_MAX_MS);
    }
    this.kick();
  }

  private timeUp(): void {
    this.stopTimers();
    if (this.broken || !this.buffer) return;
    this.due = true;
    this.kick();
  }

  private stopTimers(): void {
    this.idleTimer?.();
    this.maxTimer?.();
    this.idleTimer = null;
    this.maxTimer = null;
  }

  /** Send the buffer when it is due and nothing is outstanding. */
  private kick(): void {
    if (!this.due || this.outstanding !== null || this.buffer === null) return;
    this.stopTimers();
    this.due = false;
    this.outstanding = this.buffer;
    this.buffer = null;
    this.hooks.send(this.seq, this.outstanding);
  }

  onAck(id: string, seq: number, ts: number): void {
    if (this.broken) return;
    const o = this.outstanding;
    if (!o || o.id !== id) {
      this.fail(`unexpected ack ${id}`);
      return;
    }
    this.confirmed.applySteps(o.steps, this.author, ts);
    this.hooks.onConfirmed?.(o.steps, this.author);
    this.seq = seq;
    this.outstanding = null;
    this.display = null;
    this.kick();
    if (this.outstanding || this.buffer) return; // held typing waits for its pause (no control is waiting then)
    const controls = this.deferred;
    this.deferred = [];
    for (const c of controls) c.send(this.seq);
  }

  onRemote(entry: SequencedBatch): void {
    if (this.broken) return;
    if (entry.seq !== this.seq + 1) {
      this.fail(`sequence gap: have ${this.seq}, got ${entry.seq}`);
      return;
    }
    let steps = entry.batch.steps;
    try {
      if (this.outstanding) {
        const [o2, r2] = transformSteps(this.outstanding.steps, steps, true);
        this.outstanding.steps = o2;
        steps = r2;
      }
      if (this.buffer) {
        const [b2, r3] = transformSteps(this.buffer.steps, steps, true);
        this.buffer.steps = b2;
        steps = r3;
      }
    } catch (err) {
      if (err instanceof TransformConflict) {
        this.fail(err.message);
        return;
      }
      throw err;
    }
    this.hooks.applyRemote(steps, entry.batch.author);
    this.confirmed.applySteps(entry.batch.steps, entry.batch.author, entry.ts);
    this.hooks.onConfirmed?.(entry.batch.steps, entry.batch.author);
    this.seq = entry.seq;
    this.display = null;
  }

  /** The server refused the outstanding batch (lock race / transform conflict). */
  onReject(id: string, reason: string): void {
    if (this.outstanding?.id === id) this.fail(`rejected: ${reason}`);
  }

  /** Authorship for display: confirmed state plus our pending edits. */
  displayLayer(now: number = Date.now()): AttributionLayer {
    if (!this.display) {
      const l = this.confirmed.clone();
      if (this.outstanding) l.applySteps(this.outstanding.steps, this.author, now);
      if (this.buffer) l.applySteps(this.buffer.steps, this.author, now);
      this.display = l;
    }
    return this.display;
  }

  private makeBatch(steps: Step[], cls: OpClass): Batch {
    this.counter += 1;
    return { id: `${this.author}:${Date.now().toString(36)}:${this.counter}`, author: this.author, cls, steps: [...steps] };
  }

  private fail(reason: string): void {
    const dropped = this.discard();
    this.hooks.resync(reason);
    for (const c of dropped) c.drop?.();
  }

  /** Stop for good; returns the control messages that will never be sent. */
  private discard(): Array<{ drop?: () => void }> {
    this.broken = true;
    this.stopTimers();
    this.outstanding = null;
    this.buffer = null;
    this.due = false;
    const dropped = this.deferred;
    this.deferred = [];
    return dropped;
  }
}
