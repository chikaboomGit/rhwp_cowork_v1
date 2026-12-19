// Memos travel by place, not by id (docs/rhwp-internals.md 5): rhwp numbers a new memo
// "largest field id + 1", so memos added at the same time by two users get different ids
// on different PCs. A memo argument is sent as `{ $memo: k }`, memo k (document order) of
// the step's paragraph (`step.addrs[0]`, moved by transforms like every address). Nobody
// else changes that paragraph in between: concurrent edits of one paragraph are refused.

import { fromRhwpPath, sameAddr, type ParaAddr } from '../../protocol/src/index.ts';

/** The fields of a `getMemoList()` entry used here. */
export interface MemoEntry {
  id: number;
  sectionIndex: number;
  /** null for memos in headers, footers and notes (no paragraph address) */
  paraIndex: number | null;
  startCharIdx: number | null;
  path: Array<{ controlIndex: number; cellIndex?: number; paraIndex: number }> | null;
}

export interface MemoRef {
  $memo: number;
}

export function isMemoRef(v: unknown): v is MemoRef {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const k = (v as { $memo?: unknown }).$memo;
  return Number.isInteger(k) && (k as number) >= 0 && Object.keys(v).length === 1;
}

/** The paragraph of a memo; null when it has none (header, footer, note). */
export function memoAddr(m: MemoEntry): ParaAddr | null {
  if (m.paraIndex === null || m.startCharIdx === null) return null;
  // text boxes have no cell number: cell 0, as in rhwp's path calls
  const steps = (m.path ?? []).map((e) => ({ controlIndex: e.controlIndex, cellIndex: e.cellIndex ?? 0, cellParaIndex: e.paraIndex }));
  return fromRhwpPath(m.sectionIndex, m.paraIndex, steps);
}

function memosOf(list: readonly MemoEntry[], a: ParaAddr): MemoEntry[] {
  return list.filter((m) => {
    const b = memoAddr(m);
    return b !== null && sameAddr(a, b);
  });
}

/** Where memo `id` is: its paragraph, its place among that paragraph's memos and its first character. */
export function memoPlace(list: readonly MemoEntry[], id: number): { addr: ParaAddr; k: number; start: number } | null {
  const m = list.find((x) => x.id === id);
  const addr = m ? memoAddr(m) : null;
  if (!m || !addr) return null;
  return { addr, k: memosOf(list, addr).indexOf(m), start: m.startCharIdx! };
}

/** The id memo `k` of paragraph `a` has in this document, or null. */
export function memoIdAt(list: readonly MemoEntry[], a: ParaAddr, k: number): number | null {
  return memosOf(list, a)[k]?.id ?? null;
}
