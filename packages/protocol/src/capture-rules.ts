// How a recorded call turns into effects, given facts the recording client
// measured around it (paragraph lengths, control anchor positions, texts).
// Pure functions: the browser capture layer measures, these decide.

import type { Effect, Run } from './ops.ts';
import { cloneAddr, containerOf, type ParaAddr } from './para-addr.ts';
import type { StructureDelta } from './structure.ts';

/** Controls anchored before character offset `off` (positions from getControlTextPositions). */
export function ctrlsBefore(positions: readonly number[], off: number): number {
  let n = 0;
  for (const p of positions) if (p < off) n++;
  return n;
}

export function insertEffect(addr: ParaAddr, off: number, len: number): Effect[] {
  return len > 0 ? [{ t: 'ins', addr: cloneAddr(addr), off, len }] : [];
}

export function deleteEffect(addr: ParaAddr, off: number, len: number): Effect[] {
  return len > 0 ? [{ t: 'del', addr: cloneAddr(addr), off, len }] : [];
}

/** Paragraph `addr` split at `off`; `k` controls stay in the first half. */
export function splitEffect(addr: ParaAddr, off: number, k: number): Effect {
  return {
    t: 'split',
    addr: cloneAddr(addr),
    off,
    d: { t: 'para', container: containerOf(addr), at: addr.para, delta: 1, move: { fromRel: 0, ctrlFrom: k, toRel: 1, ctrlTo: 0 } },
  };
}

/** Paragraph `addr` merged into the previous one (length `prevLen`, `prevCtrls` controls). */
export function mergeEffect(addr: ParaAddr, prevLen: number, prevCtrls: number): Effect {
  return {
    t: 'merge',
    addr: cloneAddr(addr),
    prevLen,
    d: { t: 'para', container: containerOf(addr), at: addr.para - 1, delta: -1, move: { fromRel: 1, ctrlFrom: 0, toRel: 0, ctrlTo: prevCtrls } },
  };
}

/**
 * Deletion from (from, fromOff) to (to, toOff) in one container.
 * `kFrom` / `fromCtrls`: controls of `from` before fromOff / in total; `kTo`: controls of `to` before toOff.
 */
export function rangeEffect(from: ParaAddr, fromOff: number, to: ParaAddr, toOff: number, kFrom: number, fromCtrls: number, kTo: number): Effect {
  const ds: StructureDelta[] = [];
  if (to.para === from.para) {
    // within one paragraph: only controls between the offsets disappear
    if (kTo > kFrom) ds.push({ t: 'ctrl', para: cloneAddr(from), at: kFrom, delta: -(kTo - kFrom) });
    return { t: 'range', from: cloneAddr(from), fromOff, to: cloneAddr(to), toOff, ds };
  }
  if (fromCtrls > kFrom) ds.push({ t: 'ctrl', para: cloneAddr(from), at: kFrom, delta: -(fromCtrls - kFrom) });
  const span = to.para - from.para;
  ds.push({
    t: 'para',
    container: containerOf(from),
    at: from.para,
    delta: -span,
    move: { fromRel: span, ctrlFrom: kTo, toRel: 0, ctrlTo: kFrom },
  });
  return { t: 'range', from: cloneAddr(from), fromOff, to: cloneAddr(to), toOff, ds };
}

function slice(runs: readonly Run[], from: number, to: number, shift: number): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    const s = Math.max(r.start, from);
    const e = Math.min(r.end, to);
    if (s < e) out.push({ ...r, start: s + shift, end: e + shift });
  }
  return out;
}

function commonPrefix(a: string[], b: string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function commonSuffix(a: string[], b: string[], limitA: number, limitB: number): number {
  let i = 0;
  while (i < a.length - limitA && i < b.length - limitB && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * Authorship after paragraph `pre` (text + runs) was rewritten into the
 * paragraphs `post` (one or more texts) by `author`: the unchanged prefix of the
 * first and suffix of the last paragraph keep their runs, everything else is new.
 * Offsets count Unicode code points (rhwp char offsets).
 */
export function rewriteRuns(preText: string, preRuns: readonly Run[], post: readonly string[], author: string, ts: number): Run[][] {
  const P = [...preText];
  const Q = post.map((t) => [...t]);
  if (Q.length === 0) return [];
  const first = Q[0]!;
  const last = Q[Q.length - 1]!;
  const a = commonPrefix(P, first);
  const b = Q.length === 1 ? commonSuffix(P, first, a, a) : commonSuffix(P, last, a, 0);
  const own = (start: number, end: number): Run[] => (end > start ? [{ start, end, author, ts }] : []);
  if (Q.length === 1) {
    return [normalizeRuns([...slice(preRuns, 0, a, 0), ...own(a, first.length - b), ...slice(preRuns, P.length - b, P.length, first.length - P.length)])];
  }
  const out: Run[][] = [normalizeRuns([...slice(preRuns, 0, a, 0), ...own(a, first.length)])];
  for (let i = 1; i < Q.length - 1; i++) out.push(own(0, Q[i]!.length));
  out.push(normalizeRuns([...own(0, last.length - b), ...slice(preRuns, P.length - b, P.length, last.length - P.length)]));
  return out;
}

/**
 * Re-attach authorship inside a restructured region (table rows / cells moved):
 * paragraphs whose text is unchanged keep their runs, matched by text in order.
 */
export function remapByText(
  pre: ReadonlyArray<{ text: string; runs: readonly Run[] }>,
  post: ReadonlyArray<{ addr: ParaAddr; text: string }>,
): Effect[] {
  const pool = new Map<string, Array<readonly Run[]>>();
  for (const p of pre) {
    if (!p.runs.length) continue;
    const list = pool.get(p.text) ?? [];
    list.push(p.runs);
    pool.set(p.text, list);
  }
  const out: Effect[] = [];
  for (const q of post) {
    const runs = pool.get(q.text)?.shift();
    if (runs) out.push({ t: 'patch', addr: cloneAddr(q.addr), runs: runs.map((r) => ({ ...r })) });
  }
  return out;
}

function normalizeRuns(runs: Run[]): Run[] {
  const sorted = runs.filter((r) => r.end > r.start).sort((x, y) => x.start - y.start);
  const out: Run[] = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && prev.author === r.author && prev.end === r.start) {
      prev.end = r.end;
      prev.ts = Math.max(prev.ts, r.ts);
    } else out.push({ ...r });
  }
  return out;
}

/** Code point length (rhwp char offsets are Unicode scalar values, not UTF-16 units). */
export function charLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Body paragraphs of every section: texts and control counts (section / column definitions included). */
export interface BodyShape {
  texts: string[][];
  ctrls: number[][];
}

function sameTexts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Where `long` (one section more than `short`) has section s of `short` cut in two: `first` paragraphs stay,
 * the rest is section s+1 of `long`; `joined` when the cut ran through paragraph first-1 (its two halves are
 * paragraph first-1 of section s and paragraph 0 of section s+1 in `long`). Null when nothing else fits.
 */
function sectionCut(short: readonly string[][], long: readonly string[][]): { s: number; first: number; joined: boolean } | null {
  const n = short.length;
  if (long.length !== n + 1 || n === 0) return null;
  let s = 0;
  while (s < n - 1 && sameTexts(short[s]!, long[s]!)) s++;
  for (let i = s + 1; i < n; i++) if (!sameTexts(short[i]!, long[i + 1]!)) return null;
  const X = short[s]!;
  const A = long[s]!;
  const B = long[s + 1]!;
  if (!A.length || !B.length) return null;
  if (sameTexts(X, [...A, ...B])) return { s, first: A.length, joined: false };
  const p = A.length - 1;
  if (
    X.length + 1 === A.length + B.length &&
    sameTexts(X.slice(0, p), A.slice(0, p)) &&
    X[p] === A[p]! + B[0]! &&
    sameTexts(X.slice(p + 1), B.slice(1))
  ) {
    return { s, first: A.length, joined: true };
  }
  return null;
}

/**
 * Effects of splitting a section in two or merging two neighbours (구역 나누기, 편집 용지 "새 구역으로" and
 * their undo / redo), worked out from the body before and after: the paragraph split / merge where the caret
 * was inside a paragraph, the section delta, and the section / column definitions rhwp puts into (or takes
 * out of) the first paragraph of the later section. Null when the change is not of that form.
 */
export function sectionEffects(pre: BodyShape, post: BodyShape): Effect[] | null {
  const ctrls = (b: BodyShape, s: number, p: number) => b.ctrls[s]?.[p] ?? 0;
  const split = sectionCut(pre.texts, post.texts);
  if (split) {
    const { s, first, joined } = split;
    const out: Effect[] = [];
    let moved: number; // controls the new section's first paragraph had before
    if (joined) {
      const p = first - 1;
      const k = ctrls(post, s, p);
      out.push(splitEffect({ sec: s, path: [], para: p }, charLength(post.texts[s]![p]!), k));
      moved = ctrls(pre, s, p) - k;
    } else {
      moved = ctrls(pre, s, first);
    }
    out.push({ t: 'struct', d: { t: 'sec', sec: s, first, delta: 1 } });
    const added = ctrls(post, s + 1, 0) - moved;
    if (added) out.push({ t: 'struct', d: { t: 'ctrl', para: { sec: s + 1, path: [], para: 0 }, at: 0, delta: added } });
    return out;
  }
  const merge = sectionCut(post.texts, pre.texts);
  if (merge) {
    const { s, first, joined } = merge;
    const out: Effect[] = [];
    // definitions rhwp takes off the first paragraph of the later section
    const kept = joined ? ctrls(post, s, first - 1) - ctrls(pre, s, first - 1) : ctrls(post, s, first);
    const dropped = ctrls(pre, s + 1, 0) - kept;
    if (dropped) out.push({ t: 'struct', d: { t: 'ctrl', para: { sec: s + 1, path: [], para: 0 }, at: 0, delta: -dropped } });
    out.push({ t: 'struct', d: { t: 'sec', sec: s, first, delta: -1 } });
    if (joined) {
      out.push(mergeEffect({ sec: s, path: [], para: first }, charLength(pre.texts[s]![first - 1]!), ctrls(pre, s, first - 1)));
    }
    return out;
  }
  return null;
}
