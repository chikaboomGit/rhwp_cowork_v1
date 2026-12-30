// Server-side ordering. The server never runs the document engine: it orders
// batches, transforms late batches past concurrent ones, validates them against
// the lock table and maintains the authorship layer.

import { AttributionLayer } from './attribution.ts';
import { LockTable } from './locks.ts';
import { changesNothing, deltasOfStep, deltasOfSteps, touchedAddrs, type Batch, type Step } from './ops.ts';
import type { StructureDelta } from './structure.ts';
import { TransformConflict, transformSteps } from './transform.ts';

export interface SequencedBatch {
  seq: number;
  ts: number;
  batch: Batch;
}

export type SubmitResult =
  | { ok: true; entry: SequencedBatch }
  | { ok: false; reason: 'stale' | 'future' | 'conflict' | 'locked'; holder?: string; detail?: string };

export class Sequencer {
  /** Sequence number of the latest accepted batch. */
  seq: number;
  /**
   * Batches after `logStart`. Entries up to `baseSeq` are already in the base
   * snapshot; the ones between `logStart` and `baseSeq` are kept only so that
   * slow clients can still have their batches transformed after a compaction.
   */
  log: SequencedBatch[] = [];
  /** Sequence the current base snapshot reflects. */
  baseSeq: number;
  /** Oldest client sequence a batch may be based on. */
  logStart: number;
  locks = new LockTable();
  /** Authorship at `seq`. */
  attribution: AttributionLayer;
  /** Authorship at `baseSeq` (persisted next to the base snapshot for crash recovery). */
  baseAttribution: AttributionLayer;

  constructor(baseSeq = 0, baseAttribution: AttributionLayer = new AttributionLayer()) {
    this.seq = baseSeq;
    this.baseSeq = baseSeq;
    this.logStart = baseSeq;
    this.baseAttribution = baseAttribution;
    this.attribution = baseAttribution.clone();
  }

  /** Rebuild state from a persisted base and log (crash recovery). */
  static restore(baseSeq: number, baseAttribution: AttributionLayer, log: SequencedBatch[]): Sequencer {
    const s = new Sequencer(baseSeq, baseAttribution);
    for (const e of log) {
      if (e.seq !== s.seq + 1) throw new Error(`log gap at ${e.seq}`);
      s.log.push(e);
      s.seq = e.seq;
      s.locks.applyDeltas(deltasOfSteps(e.batch.steps));
      s.attribution.applySteps(e.batch.steps, e.batch.author, e.ts);
    }
    return s;
  }

  /**
   * Accept a batch the client produced on top of `clientSeq`.
   * Batches from one client arrive one at a time (the client waits for the ack),
   * so every logged batch after `clientSeq` is a concurrent one.
   */
  submit(clientSeq: number, batch: Batch, now: number): SubmitResult {
    if (clientSeq < this.logStart) return { ok: false, reason: 'stale' };
    if (clientSeq > this.seq) return { ok: false, reason: 'future' };
    let steps: Step[] = batch.steps;
    try {
      for (const e of this.log) {
        if (e.seq <= clientSeq) continue;
        [steps] = transformSteps(steps, e.batch.steps, true);
      }
    } catch (err) {
      if (err instanceof TransformConflict) return { ok: false, reason: 'conflict', detail: err.message };
      throw err;
    }

    // Validate each step against the lock table as it will look right before that step.
    const probe = this.locks.clone();
    for (const s of changesNothing(steps) ? [] : steps) {
      const check = probe.canEdit(batch.author, touchedAddrs([s]));
      if (!check.ok) return { ok: false, reason: 'locked', holder: check.holder };
      probe.applyDeltas(deltasOfStep(s));
    }

    this.seq += 1;
    const entry: SequencedBatch = { seq: this.seq, ts: now, batch: { ...batch, steps } };
    this.log.push(entry);
    this.locks = probe;
    this.locks.touch(batch.author, now);
    this.attribution.applySteps(steps, batch.author, now);
    return { ok: true, entry };
  }

  /** Entries a client at `fromSeq` still needs. */
  since(fromSeq: number): SequencedBatch[] {
    return this.log.filter((e) => e.seq > fromSeq);
  }

  /** Structure deltas of every batch after `fromSeq` (to map client coordinates to the current state). */
  deltasSince(fromSeq: number): StructureDelta[] | null {
    if (fromSeq < this.logStart || fromSeq > this.seq) return null;
    return deltasOfSteps(this.since(fromSeq).flatMap((e) => e.batch.steps));
  }

  /**
   * A snapshot reflecting `snapshotSeq` was stored: it becomes the base.
   * The last `retain` entries before it stay in the log for slow clients.
   */
  compact(snapshotSeq: number, retain = 0): void {
    if (snapshotSeq < this.baseSeq || snapshotSeq > this.seq) throw new Error(`bad snapshot seq ${snapshotSeq}`);
    for (const e of this.log) {
      if (e.seq > this.baseSeq && e.seq <= snapshotSeq) this.baseAttribution.applySteps(e.batch.steps, e.batch.author, e.ts);
    }
    this.baseSeq = snapshotSeq;
    this.logStart = Math.max(this.logStart, snapshotSeq - retain);
    this.log = this.log.filter((e) => e.seq > this.logStart);
  }
}
