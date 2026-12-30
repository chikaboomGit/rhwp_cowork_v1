// Lock table: paragraph locks (follow the caret, Etherpad-style "line" locks),
// region locks (a whole table / object, or a paragraph range, for structural
// edits) and the document lock (document-wide settings).
//
// Conflict rule between different owners: a lock "covers" an address when
// editing that address could disturb the lock holder. A paragraph lock covers
// the paragraph itself, everything nested inside its controls, and every
// paragraph that contains it (so nobody splits / merges a paragraph that hosts
// a table another user is typing in).

import {
  addrsOverlap,
  indexInContainer,
  isNestedIn,
  isWithinControl,
  sameAddr,
  sameContainer,
  type ContainerAddr,
  type ParaAddr,
} from './para-addr.ts';
import { shiftAddr, shiftContainer, type StructureDelta } from './structure.ts';

export type LockTarget =
  | { t: 'para'; addr: ParaAddr }
  /** Control `ctrl` of paragraph `anchor` (a table / picture) and everything inside it. */
  | { t: 'region'; anchor: ParaAddr; ctrl: number }
  /** Paragraphs from..to (inclusive) of a container, with their nested content. */
  | { t: 'range'; container: ContainerAddr; from: number; to: number }
  | { t: 'doc' };

export type LockKind = LockTarget['t'];

export interface LockEntry {
  owner: string;
  target: LockTarget;
  /** Epoch ms of the last activity (acquire or edit) — used for idle release. */
  active: number;
  /** Epoch ms since when the owner holds this very target without a break — used for the longest hold. */
  since?: number;
}

export type LockCheck = { ok: true } | { ok: false; holder: string };

function containerInside(c: ContainerAddr, host: ParaAddr): boolean {
  const probe: ParaAddr = { sec: c.sec, path: c.path, para: 0 };
  return isNestedIn(probe, host);
}

export function covers(t: LockTarget, x: ParaAddr): boolean {
  switch (t.t) {
    case 'doc':
      return true;
    case 'para':
      return addrsOverlap(x, t.addr);
    case 'region':
      return isWithinControl(x, t.anchor, t.ctrl) || isNestedIn(t.anchor, x);
    case 'range': {
      const i = indexInContainer(x, t.container);
      if (i !== undefined && i >= t.from && i <= t.to) return true;
      return containerInside(t.container, x);
    }
  }
}

function reps(t: LockTarget): ParaAddr[] {
  switch (t.t) {
    case 'doc':
      return [];
    case 'para':
      return [t.addr];
    case 'region':
      return [t.anchor, { sec: t.anchor.sec, path: [...t.anchor.path, { para: t.anchor.para, ctrl: t.ctrl, cell: 0 }], para: 0 }];
    case 'range': {
      const out: ParaAddr[] = [];
      for (let p = t.from; p <= t.to; p++) out.push({ sec: t.container.sec, path: t.container.path, para: p });
      return out;
    }
  }
}

export function targetsConflict(a: LockTarget, b: LockTarget): boolean {
  if (a.t === 'doc' || b.t === 'doc') return true;
  return reps(b).some((x) => covers(a, x)) || reps(a).some((x) => covers(b, x));
}

/** The very same place (a range: the same paragraphs). */
export function sameLockTarget(a: LockTarget, b: LockTarget): boolean {
  switch (a.t) {
    case 'doc':
      return b.t === 'doc';
    case 'para':
      return b.t === 'para' && sameAddr(a.addr, b.addr);
    case 'region':
      return b.t === 'region' && a.ctrl === b.ctrl && sameAddr(a.anchor, b.anchor);
    case 'range':
      return b.t === 'range' && a.from === b.from && a.to === b.to && sameContainer(a.container, b.container);
  }
}

function shiftTarget(t: LockTarget, d: StructureDelta): LockTarget | null {
  switch (t.t) {
    case 'doc':
      return t;
    case 'para': {
      const r = shiftAddr(t.addr, d);
      return r.gone || r.merged ? null : { t: 'para', addr: r.addr };
    }
    case 'region': {
      const probe: ParaAddr = { sec: t.anchor.sec, path: [...t.anchor.path, { para: t.anchor.para, ctrl: t.ctrl, cell: 0 }], para: 0 };
      const r = shiftAddr(probe, d);
      if (r.gone || r.merged) return null;
      const step = r.addr.path[r.addr.path.length - 1]!;
      return { t: 'region', anchor: { sec: r.addr.sec, path: r.addr.path.slice(0, -1), para: step.para }, ctrl: step.ctrl };
    }
    case 'range': {
      const c = shiftContainer(t.container, d);
      if (c.gone) return null;
      const lo = shiftAddr({ sec: t.container.sec, path: t.container.path, para: t.from }, d);
      const hi = shiftAddr({ sec: t.container.sec, path: t.container.path, para: t.to }, d);
      if (lo.gone || hi.gone) return null;
      if (d.t === 'sec') {
        // a section split / merge moves body ranges between sections; one cut in two is dropped
        if (lo.addr.sec !== hi.addr.sec) return null;
        return { t: 'range', container: { sec: lo.addr.sec, path: lo.addr.path }, from: lo.addr.para, to: hi.addr.para };
      }
      return { t: 'range', container: c.container, from: lo.addr.para, to: Math.max(lo.addr.para, hi.addr.para) };
    }
  }
}

export class LockTable {
  private entries: LockEntry[] = [];

  list(): LockEntry[] {
    return this.entries.map((e) => structuredClone(e));
  }

  clone(): LockTable {
    const t = new LockTable();
    t.entries = this.list();
    return t;
  }

  static fromList(list: LockEntry[]): LockTable {
    const t = new LockTable();
    t.entries = list.map((e) => structuredClone(e));
    return t;
  }

  held(owner: string, kind?: LockKind): LockEntry[] {
    return this.entries.filter((e) => e.owner === owner && (kind === undefined || e.target.t === kind));
  }

  docHolder(): string | undefined {
    return this.entries.find((e) => e.target.t === 'doc')?.owner;
  }

  /** Try to take a lock. An owner holds at most one lock of each kind; a new one replaces the old. */
  acquire(owner: string, target: LockTarget, now: number): LockCheck {
    for (const e of this.entries) {
      if (e.owner === owner) continue;
      // A document lock does not wait for paragraph locks: holders of those are frozen instead.
      if (target.t === 'doc' && e.target.t === 'para') continue;
      if (targetsConflict(target, e.target)) return { ok: false, holder: e.owner };
    }
    const held = this.held(owner, target.t)[0];
    const since = held && sameLockTarget(held.target, target) ? (held.since ?? now) : now;
    this.entries = this.entries.filter((e) => !(e.owner === owner && e.target.t === target.t));
    this.entries.push({ owner, target: structuredClone(target), active: now, since });
    return { ok: true };
  }

  /** Locks of others that keep `owner` from taking `target` (the ones acquire() refuses for). */
  blocking(owner: string, target: LockTarget): LockEntry[] {
    return this.entries.filter(
      (e) => e.owner !== owner && !(target.t === 'doc' && e.target.t === 'para') && targetsConflict(target, e.target),
    );
  }

  /** Count the last activity of a lock as `active` (a lock handed over expires sooner until it is used). */
  setActive(owner: string, kind: LockKind, active: number): void {
    for (const e of this.entries) if (e.owner === owner && e.target.t === kind) e.active = active;
  }

  release(owner: string, kind?: LockKind): void {
    this.entries = this.entries.filter((e) => !(e.owner === owner && (kind === undefined || e.target.t === kind)));
  }

  touch(owner: string, now: number): void {
    for (const e of this.entries) if (e.owner === owner) e.active = now;
  }

  /** May `owner` modify these addresses? Only locks of other owners can refuse. */
  canEdit(owner: string, addrs: readonly ParaAddr[]): LockCheck {
    for (const e of this.entries) {
      if (e.owner === owner) continue;
      if (e.target.t === 'doc') return { ok: false, holder: e.owner };
      for (const a of addrs) if (covers(e.target, a)) return { ok: false, holder: e.owner };
    }
    return { ok: true };
  }

  /** Move all locks through structure deltas; locks on removed content are dropped. */
  applyDeltas(ds: readonly StructureDelta[]): void {
    for (const d of ds) {
      const next: LockEntry[] = [];
      for (const e of this.entries) {
        const t = shiftTarget(e.target, d);
        if (t) next.push({ ...e, target: t });
      }
      this.entries = next;
    }
  }

  /**
   * Release locks idle for longer than `idleMs` (paragraphs, tables / objects, ranges; the document
   * lock has its own limit in the hub). Returns the affected owners.
   */
  expireIdle(now: number, idleMs: number): string[] {
    const idle = (e: LockEntry) => e.target.t !== 'doc' && now - e.active > idleMs;
    const expired = this.entries.filter(idle).map((e) => e.owner);
    if (expired.length) this.entries = this.entries.filter((e) => !idle(e));
    return expired;
  }
}

/** Move a lock target through structure deltas; null when its content was removed. */
export function mapLockTarget(t: LockTarget, ds: readonly StructureDelta[]): LockTarget | null {
  let cur: LockTarget | null = t;
  for (const d of ds) {
    if (!cur) return null;
    cur = shiftTarget(cur, d);
  }
  return cur;
}

export function mapLockEntries(list: readonly LockEntry[], ds: readonly StructureDelta[]): LockEntry[] {
  const t = LockTable.fromList([...list]);
  t.applyDeltas(ds);
  return t.list();
}

