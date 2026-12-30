// Operations on the wire.
//
// A Step is one recorded HwpDocument method call plus the semantic facts the
// recording client measured around it. A Batch is the list of steps produced by
// one editor command (or one IME micro-task) and is applied atomically.

import { cloneAddr, type ParaAddr } from './para-addr.ts';
import type { ParaDelta, StructureDelta } from './structure.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Where an address lives inside the call arguments, so transforms can rewrite them. */
export type ArgBinding =
  | { arg: number; addr: number; field: 'sec' | 'para' }
  /** path step `level` of address `addr`: its host paragraph / control / cell index. */
  | { arg: number; addr: number; field: 'pathPara' | 'pathCtrl' | 'pathCell'; level: number }
  /** the argument is a JSON-encoded cell path; `codec` names the encoder in the catalog. */
  | { arg: number; addr: number; field: 'cellPathJson'; codec: string }
  /** the argument is a JSON object (options); its `key` holds the section / paragraph index. */
  | { arg: number; addr: number; field: 'jsonSec' | 'jsonPara'; key: string };

/** Placeholder for a binary argument transported out of band (image bytes ...). */
export interface BlobRef {
  $blob: string;
}

export interface WireCall {
  /** HwpDocument method name. */
  m: string;
  /** Arguments, JSON-safe. Binary arguments are replaced with BlobRef. */
  a: Json[];
  /** Handle produced by this call (e.g. a delete-fragment id), as `${author}:${localId}`. */
  outHandle?: string;
  /** Argument indexes that carry a handle produced earlier (remapped per client). */
  inHandles?: number[];
  /**
   * What the call did on the author's PC, for the few edits worked out from what is drawn (row heights). Text can take
   * another line where a font is missing: a PC that gets something else loads the document again.
   */
  expect?: string;
}

export interface Run {
  start: number;
  end: number;
  author: string;
  /** Epoch ms of the latest edit in this run (for "작성: 홍길동 · 14:32"). */
  ts: number;
}

/** Attribution / structure effects. Addresses are in the pre-step state unless noted. */
export type Effect =
  | { t: 'ins'; addr: ParaAddr; off: number; len: number }
  | { t: 'del'; addr: ParaAddr; off: number; len: number }
  /** Paragraph split at `off`; `d` is the matching +1 ParaDelta. */
  | { t: 'split'; addr: ParaAddr; off: number; d: ParaDelta }
  /** Paragraph `addr` merged into the previous one whose length was `prevLen`; `d` is the -1 ParaDelta. */
  | { t: 'merge'; addr: ParaAddr; prevLen: number; d: ParaDelta }
  /**
   * Deletion from (from, fromOff) to (to, toOff) across paragraphs. `ds` are the
   * structure deltas (control removals, then the paragraph removal).
   */
  | { t: 'range'; from: ParaAddr; fromOff: number; to: ParaAddr; toOff: number; ds: StructureDelta[] }
  /** A pure structure change measured by the client (tables, pasted paragraphs ...). */
  | { t: 'struct'; d: StructureDelta }
  /**
   * Forget the authorship of everything inside control `ctrl` of paragraph `anchor`
   * (pre-step address). Structural table edits renumber cells; the recording client
   * follows with `patch` effects that re-attach runs in post-step terms.
   */
  | { t: 'clearRegion'; anchor: ParaAddr; ctrl: number }
  /** Replace the runs of one paragraph. Address in the POST-step state. */
  | { t: 'patch'; addr: ParaAddr; runs: Run[] }
  /** Clear all attribution (admin checkpoint). */
  | { t: 'reset' };

export interface Step {
  call?: WireCall;
  /** Addresses referenced by `call.a`, rewritten through `bind` after transforms. */
  addrs: ParaAddr[];
  bind: ArgBinding[];
  effects: Effect[];
}

export type OpClass = 'A' | 'B' | 'C';

export interface Batch {
  /** Unique id chosen by the sending client. */
  id: string;
  author: string;
  cls: OpClass;
  steps: Step[];
}

/** Structure deltas of one step, in application order. */
export function deltasOfStep(s: Step): StructureDelta[] {
  const out: StructureDelta[] = [];
  for (const e of s.effects) {
    if (e.t === 'split' || e.t === 'merge') out.push(e.d);
    else if (e.t === 'range') out.push(...e.ds);
    else if (e.t === 'struct') out.push(e.d);
  }
  return out;
}

export function deltasOfSteps(steps: readonly Step[]): StructureDelta[] {
  return steps.flatMap(deltasOfStep);
}

/**
 * Only the engine's own notes are kept or dropped, and nothing in the document changes: the 누름틀 the caret is in (a plain
 * click sends it), snapshots and fragments for undo (an emptied undo history gives them back). No lock refuses such a
 * batch, and nobody's undo history gets stale by it.
 */
export function changesNothing(steps: readonly Step[]): boolean {
  return steps.every((s) => !s.effects.length && /^((set|clear)ActiveField|saveSnapshot$|capture|discard)/.test(s.call?.m ?? ''));
}

/** Every paragraph address a batch touches (for lock validation), in pre-step terms of each step. */
export function touchedAddrs(steps: readonly Step[]): ParaAddr[] {
  const out: ParaAddr[] = [];
  for (const s of steps) {
    out.push(...s.addrs);
    for (const e of s.effects) {
      if (e.t === 'ins' || e.t === 'del' || e.t === 'split') out.push(e.addr);
      else if (e.t === 'merge') {
        out.push(e.addr);
        out.push({ ...cloneAddr(e.addr), para: e.addr.para - 1 });
      } else if (e.t === 'range') {
        for (let p = e.from.para; p <= e.to.para; p++) out.push({ ...cloneAddr(e.from), para: p });
      } else if (e.t === 'clearRegion') {
        out.push(e.anchor);
      }
    }
  }
  return out;
}

export type CellPathCodec = {
  encode(addr: ParaAddr, fromLevel: number): string;
  decode(json: string, sec: number, parentPara: number): ParaAddr;
};

const codecs = new Map<string, CellPathCodec>();

export function registerCellPathCodec(name: string, codec: CellPathCodec): void {
  codecs.set(name, codec);
}

export function hasCellPathCodec(name: string): boolean {
  return codecs.has(name);
}

/** Write addresses back into the call arguments according to `bind`. */
export function rewriteArgs(step: Step): void {
  const call = step.call;
  if (!call) return;
  for (const b of step.bind) {
    const a = step.addrs[b.addr];
    if (!a) throw new Error(`binding refers to missing addr ${b.addr}`);
    switch (b.field) {
      case 'sec':
        call.a[b.arg] = a.sec;
        break;
      case 'para':
        call.a[b.arg] = a.para;
        break;
      case 'pathPara':
        call.a[b.arg] = a.path[b.level]!.para;
        break;
      case 'pathCtrl':
        call.a[b.arg] = a.path[b.level]!.ctrl;
        break;
      case 'pathCell':
        call.a[b.arg] = a.path[b.level]!.cell;
        break;
      case 'cellPathJson': {
        const codec = codecs.get(b.codec);
        if (!codec) throw new Error(`unknown cell path codec ${b.codec}`);
        call.a[b.arg] = codec.encode(a, 0);
        break;
      }
      case 'jsonSec':
      case 'jsonPara': {
        const o = JSON.parse(String(call.a[b.arg])) as Record<string, Json>;
        o[b.key] = b.field === 'jsonSec' ? a.sec : a.para;
        call.a[b.arg] = JSON.stringify(o);
        break;
      }
    }
  }
}

export function cloneStep(s: Step): Step {
  return structuredClone(s);
}

function collectBlobs(x: Json, out: Set<string>): void {
  if (Array.isArray(x)) {
    for (const v of x) collectBlobs(v, out);
  } else if (x !== null && typeof x === 'object') {
    if (typeof x.$blob === 'string' && Object.keys(x).length === 1) out.add(x.$blob);
    else for (const v of Object.values(x)) collectBlobs(v, out);
  }
}

/** Ids of the binary arguments (BlobRef) used by these steps. */
export function blobRefs(steps: readonly Step[]): string[] {
  const out = new Set<string>();
  for (const s of steps) if (s.call) collectBlobs(s.call.a, out);
  return [...out];
}
