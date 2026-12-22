// Structure deltas: how an edit changes paragraph and control indices.
//
// Every address-bearing thing (pending ops, the lock table, the attribution
// layer, remote carets) is moved through these deltas. Text offsets inside a
// paragraph are never transformed: the paragraph lock guarantees that only one
// user edits the characters of a paragraph at a time.

import {
  cloneAddr,
  cloneContainer,
  HF_SEC_BASE,
  HF_SEC_STRIDE,
  indexInContainer,
  sameContainer,
  type ContainerAddr,
  type ParaAddr,
} from './para-addr.ts';

/**
 * Paragraph-count change inside one container.
 *
 * delta > 0: `delta` paragraphs were inserted right after index `at`.
 * delta < 0: paragraphs at+1 .. at+|delta| were removed (merged into `at`).
 *
 * `move` describes controls (tables, pictures ...) that change their host
 * paragraph, so that addresses nested inside them follow:
 *   controls of paragraph (at + fromRel) with index >= ctrlFrom move to
 *   paragraph (at + toRel) of the post-edit state, index c -> c - ctrlFrom + ctrlTo.
 * Examples
 *   split p at an offset with k controls before it: at=p, delta=+1, move {fromRel 0, ctrlFrom k, toRel 1, ctrlTo 0}
 *   merge p into p-1 that has m controls:          at=p-1, delta=-1, move {fromRel 1, ctrlFrom 0, toRel 0, ctrlTo m}
 */
export interface ParaDelta {
  t: 'para';
  container: ContainerAddr;
  at: number;
  delta: number;
  move?: { fromRel: number; ctrlFrom: number; toRel: number; ctrlTo: number };
}

/**
 * Control-count change inside one paragraph.
 * delta > 0: `delta` controls inserted at index `at` (old indices >= at shift up).
 * delta < 0: controls at .. at+|delta|-1 removed.
 */
export interface CtrlDelta {
  t: 'ctrl';
  para: ParaAddr;
  at: number;
  delta: number;
}

/**
 * Section split / merge (구역 나누기, 편집 용지 "새 구역으로", their undo).
 * delta +1: body paragraphs `first`.. of section `sec` become the new section sec+1 (from paragraph 0);
 *           later sections move up by one.
 * delta -1: section sec+1 is appended to section `sec`, which had `first` body paragraphs (its paragraph
 *           i becomes paragraph first+i); later sections move down by one.
 * Header / footer addresses follow their section; those of a section merged away are gone.
 */
export interface SecDelta {
  t: 'sec';
  sec: number;
  first: number;
  delta: 1 | -1;
}

export type StructureDelta = ParaDelta | CtrlDelta | SecDelta;

export interface ShiftResult {
  addr: ParaAddr;
  /** The paragraph itself was removed (merged); `addr` points at the survivor. */
  merged: boolean;
  /** The address no longer exists at all (nested content was deleted). */
  gone: boolean;
}

/** Index of the path level (0-based) at which `c` sits as a container of `a`, i.e. c.path.length when it matches. */
function matchesContainerPrefix(a: ContainerAddr, c: ContainerAddr): boolean {
  if (a.sec !== c.sec || a.path.length < c.path.length) return false;
  for (let i = 0; i < c.path.length; i++) {
    const x = a.path[i]!;
    const y = c.path[i]!;
    if (x.para !== y.para || x.ctrl !== y.ctrl || x.cell !== y.cell) return false;
  }
  return true;
}

function shiftThroughPara(a: ParaAddr, d: ParaDelta): ShiftResult {
  const idx = indexInContainer(a, d.container);
  if (idx === undefined || d.delta === 0) return { addr: a, merged: false, gone: false };
  const depth = d.container.path.length;
  const nested = a.path.length > depth;
  const out = cloneAddr(a);
  const setIdx = (v: number) => {
    if (nested) out.path[depth]!.para = v;
    else out.para = v;
  };
  const mv = d.move;
  const movesHere = (): boolean =>
    nested && mv !== undefined && idx === d.at + mv.fromRel && out.path[depth]!.ctrl >= mv.ctrlFrom;
  const applyMove = () => {
    const step = out.path[depth]!;
    step.ctrl = step.ctrl - mv!.ctrlFrom + mv!.ctrlTo;
    step.para = d.at + mv!.toRel;
  };

  if (d.delta > 0) {
    if (movesHere()) applyMove();
    else if (idx > d.at) setIdx(idx + d.delta);
    return { addr: out, merged: false, gone: false };
  }

  const n = -d.delta;
  if (idx <= d.at) {
    // A merge can carry controls into `at` itself only from removed paragraphs, handled below.
    return { addr: out, merged: false, gone: false };
  }
  if (idx <= d.at + n) {
    if (movesHere()) {
      applyMove();
      return { addr: out, merged: false, gone: false };
    }
    if (nested) return { addr: out, merged: false, gone: true };
    setIdx(d.at);
    return { addr: out, merged: true, gone: false };
  }
  setIdx(idx - n);
  return { addr: out, merged: false, gone: false };
}

function shiftThroughCtrl(a: ParaAddr, d: CtrlDelta): ShiftResult {
  // `a` is affected only when nested inside a control of paragraph d.para.
  const depth = d.para.path.length;
  if (d.delta === 0 || a.path.length <= depth || !matchesContainerPrefix(a, d.para)) {
    return { addr: a, merged: false, gone: false };
  }
  const step = a.path[depth]!;
  if (step.para !== d.para.para) return { addr: a, merged: false, gone: false };
  const out = cloneAddr(a);
  const s = out.path[depth]!;
  if (d.delta > 0) {
    if (s.ctrl >= d.at) s.ctrl += d.delta;
    return { addr: out, merged: false, gone: false };
  }
  const n = -d.delta;
  if (s.ctrl < d.at) return { addr: out, merged: false, gone: false };
  if (s.ctrl < d.at + n) return { addr: out, merged: false, gone: true };
  s.ctrl -= n;
  return { addr: out, merged: false, gone: false };
}

function shiftThroughSec(a: ParaAddr, d: SecDelta): ShiftResult {
  const out = cloneAddr(a);
  if (a.sec >= HF_SEC_BASE) {
    const sec = Math.floor((a.sec - HF_SEC_BASE) / HF_SEC_STRIDE);
    if (d.delta > 0) {
      if (sec > d.sec) out.sec += HF_SEC_STRIDE;
    } else if (sec === d.sec + 1) {
      return { addr: out, merged: false, gone: true };
    } else if (sec > d.sec + 1) {
      out.sec -= HF_SEC_STRIDE;
    }
    return { addr: out, merged: false, gone: false };
  }
  // body paragraphs, and everything nested in them, move with their body paragraph
  const top = a.path.length ? a.path[0]!.para : a.para;
  const setTop = (v: number) => {
    if (a.path.length) out.path[0]!.para = v;
    else out.para = v;
  };
  if (d.delta > 0) {
    if (a.sec > d.sec) out.sec++;
    else if (a.sec === d.sec && top >= d.first) {
      out.sec++;
      setTop(top - d.first);
    }
  } else if (a.sec === d.sec + 1) {
    out.sec = d.sec;
    setTop(top + d.first);
  } else if (a.sec > d.sec + 1) {
    out.sec--;
  }
  return { addr: out, merged: false, gone: false };
}

export function shiftAddr(a: ParaAddr, d: StructureDelta): ShiftResult {
  if (d.t === 'sec') return shiftThroughSec(a, d);
  return d.t === 'para' ? shiftThroughPara(a, d) : shiftThroughCtrl(a, d);
}

/** Shift through a sequence of deltas (each expressed in the state left by the previous one). */
export function shiftAddrAll(a: ParaAddr, ds: readonly StructureDelta[]): ShiftResult {
  let cur: ShiftResult = { addr: a, merged: false, gone: false };
  for (const d of ds) {
    const r = shiftAddr(cur.addr, d);
    cur = { addr: r.addr, merged: cur.merged || r.merged, gone: cur.gone || r.gone };
    if (cur.gone) break;
  }
  return cur;
}

/** Shift only the path of a container (its own index list is not touched). */
export function shiftContainer(c: ContainerAddr, d: StructureDelta): { container: ContainerAddr; gone: boolean } {
  if (c.path.length === 0 && d.t !== 'sec') return { container: c, gone: false };
  // Shift a probe paragraph inside the container and keep only its path.
  // (Paragraph 0 is never removed or moved by a delta of the container itself, and stays in its
  // section when that section is split.)
  const probe: ParaAddr = { sec: c.sec, path: c.path.map((s) => ({ ...s })), para: 0 };
  const r = shiftAddr(probe, d);
  if (r.gone) return { container: c, gone: true };
  return { container: { sec: r.addr.sec, path: r.addr.path }, gone: false };
}

/**
 * Shift an "insertion point / anchor index" `at` of delta `a` through delta `b`
 * living in the same container. `aLater` breaks ties when both insert after the
 * same index: the later one ends up after the earlier one's block.
 */
function shiftAt(at: number, b: ParaDelta, aLater: boolean): number {
  if (b.delta > 0) {
    if (at > b.at || (at === b.at && aLater)) return at + b.delta;
    return at;
  }
  const n = -b.delta;
  if (at <= b.at) return at;
  if (at <= b.at + n) return b.at;
  return at - n;
}

function paraDelta(container: ContainerAddr, at: number, delta: number, move: ParaDelta['move']): ParaDelta {
  const out: ParaDelta = { t: 'para', container: cloneContainer(container), at, delta };
  if (move) out.move = { ...move };
  return out;
}

/**
 * Transforms with a section split / merge on either side. Those take the document lock, so this only
 * runs on races; changes that cannot be placed give null (the caller rejects / resyncs).
 */
function transformWithSec(a: StructureDelta, b: StructureDelta): StructureDelta | null {
  if (a.t === 'sec') {
    if (b.t === 'sec') return null;
    // paragraphs added to / removed from the body of section a.sec before its boundary move the boundary
    if (b.t !== 'para' || b.container.path.length || b.container.sec !== a.sec) return { ...a };
    if (a.delta < 0) return { ...a, first: a.first + b.delta };
    if (b.delta > 0) return b.at < a.first ? { ...a, first: a.first + b.delta } : { ...a };
    const n = -b.delta;
    if (b.at + n < a.first) return { ...a, first: a.first - n };
    return b.at >= a.first ? { ...a } : null;
  }
  if (b.t !== 'sec') throw new Error('transformWithSec without a section delta');
  if (a.t === 'ctrl') {
    const p = shiftAddr(a.para, b);
    return p.gone ? null : { t: 'ctrl', para: p.addr, at: a.at, delta: a.delta };
  }
  if (a.container.path.length || a.container.sec >= HF_SEC_BASE) {
    const c = shiftContainer(a.container, b);
    return c.gone ? null : paraDelta(c.container, a.at, a.delta, a.move);
  }
  // body paragraphs: the whole change has to land in one section
  const lo = shiftAddr({ sec: a.container.sec, path: [], para: a.at }, b);
  const hi = shiftAddr({ sec: a.container.sec, path: [], para: a.at + Math.max(0, -a.delta) }, b);
  if (lo.addr.sec !== hi.addr.sec) return null;
  return paraDelta({ sec: lo.addr.sec, path: [] }, lo.addr.para, a.delta, a.move);
}

/** Transform delta `a` so it applies after delta `b` (both from the same state). */
export function transformDelta(a: StructureDelta, b: StructureDelta, aLater: boolean): StructureDelta | null {
  if (a.t === 'sec' || b.t === 'sec') return transformWithSec(a, b);
  if (a.t === 'para') {
    const c = shiftContainer(a.container, b);
    if (c.gone) return null;
    const out: ParaDelta = { ...a, container: cloneContainer(c.container), move: a.move ? { ...a.move } : undefined };
    if (out.move === undefined) delete out.move;
    if (b.t === 'para' && sameContainer(a.container, b.container)) {
      out.at = shiftAt(a.at, b, aLater);
    }
    return out;
  }
  const p = shiftAddr(a.para, b);
  if (p.gone) return null;
  const out: CtrlDelta = { t: 'ctrl', para: p.addr, at: a.at, delta: a.delta };
  if (b.t === 'ctrl' && b.para.para === a.para.para && sameContainer(b.para, a.para)) {
    if (b.delta > 0) {
      if (a.at > b.at || (a.at === b.at && aLater)) out.at = a.at + b.delta;
    } else {
      const n = -b.delta;
      if (a.at >= b.at + n) out.at = a.at - n;
      else if (a.at > b.at) out.at = b.at;
    }
  }
  return out;
}

/**
 * Classic list transform: A and B are delta sequences from the same state.
 * Returns [A', B'] with A' applicable after B and B' applicable after A.
 */
export function transformDeltaLists(
  A: readonly StructureDelta[],
  B: readonly StructureDelta[],
  aLater: boolean,
): [StructureDelta[], StructureDelta[]] {
  let bs: StructureDelta[] = [...B];
  const outA: StructureDelta[] = [];
  for (const a0 of A) {
    let a: StructureDelta | null = a0;
    const nextB: StructureDelta[] = [];
    for (const b of bs) {
      if (a === null) {
        nextB.push(b);
        continue;
      }
      const a2: StructureDelta | null = transformDelta(a, b, aLater);
      const b2 = transformDelta(b, a, !aLater);
      if (b2 !== null) nextB.push(b2);
      a = a2;
    }
    bs = nextB;
    if (a !== null) outA.push(a);
  }
  return [outA, bs];
}
