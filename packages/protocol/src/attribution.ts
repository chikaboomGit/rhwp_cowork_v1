// Authorship layer (Etherpad-style author colours) kept outside the document.
//
// For every paragraph that contains text typed during the session we keep a
// sorted list of non-overlapping runs [start, end) -> author. Text that was in
// the document before the session (or before the last admin checkpoint) has no
// run and is not highlighted.

import { addrKey, cloneAddr, isWithinControl, sameAddr, type ParaAddr } from './para-addr.ts';
import type { Effect, Run, Step } from './ops.ts';
import { shiftAddr, type StructureDelta } from './structure.ts';

interface Entry {
  addr: ParaAddr;
  runs: Run[];
}

function normalize(runs: Run[]): Run[] {
  const sorted = runs.filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const out: Run[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.author === r.author && last.end === r.start) {
      last.end = r.end;
      last.ts = Math.max(last.ts, r.ts);
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/** Remove [off, off+len) and close the gap. */
function cut(runs: Run[], off: number, len: number): Run[] {
  const end = off + len;
  const out: Run[] = [];
  for (const r of runs) {
    if (r.end <= off) out.push({ ...r });
    else if (r.start >= end) out.push({ ...r, start: r.start - len, end: r.end - len });
    else {
      // overlap: keep the parts outside [off, end)
      if (r.start < off) out.push({ ...r, end: off });
      if (r.end > end) out.push({ ...r, start: off, end: r.end - len });
    }
  }
  return normalize(out);
}

/** Open a gap of `len` at `off` and fill it with a run of `author`. */
function insert(runs: Run[], off: number, len: number, author: string, ts: number): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    if (r.end <= off) out.push({ ...r });
    else if (r.start >= off) out.push({ ...r, start: r.start + len, end: r.end + len });
    else {
      out.push({ ...r, end: off });
      out.push({ ...r, start: off + len, end: r.end + len });
    }
  }
  out.push({ start: off, end: off + len, author, ts });
  return normalize(out);
}

/** Runs from `off` to the end, re-based to start at 0; and the runs before `off`. */
function splitAt(runs: Run[], off: number): [Run[], Run[]] {
  const head: Run[] = [];
  const tail: Run[] = [];
  for (const r of runs) {
    if (r.end <= off) head.push({ ...r });
    else if (r.start >= off) tail.push({ ...r, start: r.start - off, end: r.end - off });
    else {
      head.push({ ...r, end: off });
      tail.push({ ...r, start: 0, end: r.end - off });
    }
  }
  return [head, tail];
}

function shiftRuns(runs: Run[], by: number): Run[] {
  return runs.map((r) => ({ ...r, start: r.start + by, end: r.end + by }));
}

export class AttributionLayer {
  private map = new Map<string, Entry>();

  get(addr: ParaAddr): Run[] {
    return this.map.get(addrKey(addr))?.runs ?? [];
  }

  private set(addr: ParaAddr, runs: Run[]): void {
    const key = addrKey(addr);
    const n = normalize(runs);
    if (n.length === 0) this.map.delete(key);
    else this.map.set(key, { addr: cloneAddr(addr), runs: n });
  }

  private take(addr: ParaAddr): Run[] {
    const key = addrKey(addr);
    const e = this.map.get(key);
    this.map.delete(key);
    return e?.runs ?? [];
  }

  /** Move every key through a structure delta; content of removed paragraphs is dropped. */
  private rekey(d: StructureDelta): void {
    const next = new Map<string, Entry>();
    for (const e of this.map.values()) {
      const r = shiftAddr(e.addr, d);
      if (r.gone || r.merged) continue;
      next.set(addrKey(r.addr), { addr: r.addr, runs: e.runs });
    }
    this.map = next;
  }

  applyEffect(e: Effect, author: string, ts: number): void {
    switch (e.t) {
      case 'ins':
        this.set(e.addr, insert(this.get(e.addr), e.off, e.len, author, ts));
        return;
      case 'del':
        this.set(e.addr, cut(this.get(e.addr), e.off, e.len));
        return;
      case 'split': {
        const [head, tail] = splitAt(this.take(e.addr), e.off);
        this.set(e.addr, head);
        this.rekey(e.d);
        this.set({ ...cloneAddr(e.addr), para: e.d.at + (e.d.move?.toRel ?? 1) }, tail);
        return;
      }
      case 'merge': {
        const moved = shiftRuns(this.take(e.addr), e.prevLen);
        this.rekey(e.d);
        const prev = { ...cloneAddr(e.addr), para: e.d.at };
        this.set(prev, [...this.get(prev), ...moved]);
        return;
      }
      case 'range': {
        const [head] = splitAt(this.take(e.from), e.fromOff);
        const [, tail] = splitAt(this.take(e.to), e.toOff);
        for (let p = e.from.para + 1; p < e.to.para; p++) this.take({ ...cloneAddr(e.from), para: p });
        this.set(e.from, head);
        for (const d of e.ds) this.rekey(d);
        this.set(e.from, [...this.get(e.from), ...shiftRuns(tail, e.fromOff)]);
        return;
      }
      case 'struct':
        this.rekey(e.d);
        return;
      case 'clearRegion':
        // the anchor paragraph's own text is outside the control
        for (const [k, v] of this.map) if (!sameAddr(v.addr, e.anchor) && isWithinControl(v.addr, e.anchor, e.ctrl)) this.map.delete(k);
        return;
      case 'patch':
        this.set(e.addr, e.runs);
        return;
      case 'reset':
        this.map.clear();
        return;
    }
  }

  applySteps(steps: readonly Step[], author: string, ts: number): void {
    for (const s of steps) for (const e of s.effects) this.applyEffect(e, author, ts);
  }

  clear(): void {
    this.map.clear();
  }

  clone(): AttributionLayer {
    const c = new AttributionLayer();
    for (const [k, e] of this.map) c.map.set(k, { addr: cloneAddr(e.addr), runs: e.runs.map((r) => ({ ...r })) });
    return c;
  }

  entries(): Array<{ addr: ParaAddr; runs: Run[] }> {
    return [...this.map.values()].map((e) => ({ addr: cloneAddr(e.addr), runs: e.runs.map((r) => ({ ...r })) }));
  }

  /** Stable serialisation (sorted keys) for persistence, transfer and equality checks. */
  toJSON(): Array<{ addr: ParaAddr; runs: Run[] }> {
    return [...this.map.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, e]) => ({ addr: e.addr, runs: e.runs }));
  }

  static fromJSON(data: Array<{ addr: ParaAddr; runs: Run[] }>): AttributionLayer {
    const l = new AttributionLayer();
    for (const e of data) l.set(e.addr, e.runs);
    return l;
  }
}
