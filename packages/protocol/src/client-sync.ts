// Client-side synchronisation state machine (ot.js style):
//   synced -> awaiting(outstanding) -> awaitingWithBuffer(outstanding, buffer)
// Local edits are applied to the document first (optimistic) and sent one batch
// at a time; remote batches are transformed past the pending local ones.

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
  private deferred: Array<(seq: number) => void> = [];

  constructor(author: string, seq: number, confirmed: AttributionLayer, hooks: ClientSyncHooks) {
    this.hooks = hooks;
    this.author = author;
    this.seq = seq;
    this.confirmed = confirmed;
  }

  get pending(): boolean {
    return this.outstanding !== null;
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
   */
  control(send: (seq: number) => void): void {
    if (this.broken) return;
    if (this.outstanding === null) send(this.seq);
    else this.deferred.push(send);
  }

  /** A local command was applied to the document. */
  local(steps: Step[], cls: OpClass): void {
    if (this.broken || steps.length === 0) return;
    this.display = null;
    if (this.outstanding === null) {
      this.outstanding = this.makeBatch(steps, cls);
      this.hooks.send(this.seq, this.outstanding);
    } else if (this.buffer === null) {
      this.buffer = this.makeBatch(steps, cls);
    } else {
      this.buffer.steps.push(...steps);
      if (CLASS_RANK[cls] > CLASS_RANK[this.buffer.cls]) this.buffer.cls = cls;
    }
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
    this.outstanding = this.buffer;
    this.buffer = null;
    this.display = null;
    if (this.outstanding) {
      this.hooks.send(this.seq, this.outstanding);
      return;
    }
    const controls = this.deferred;
    this.deferred = [];
    for (const c of controls) c(this.seq);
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
    this.broken = true;
    this.outstanding = null;
    this.buffer = null;
    this.deferred = [];
    this.hooks.resync(reason);
  }
}
