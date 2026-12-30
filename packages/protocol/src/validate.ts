// Structural validation of untrusted wire data (server side, before anything
// is mutated). The sequencer and the transforms assume well-formed input.

import { hasCellPathCodec, type Batch, type Json } from './ops.ts';
import type { LockTarget } from './locks.ts';

const MAX_DEPTH = 8;
const MAX_STEPS = 20_000;
const MAX_ARGS = 64;
/** Effects of one step: a large paste records one per pasted paragraph (bounded by the WebSocket payload limit). */
const MAX_EFFECTS = 1_000_000;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function isIdx(x: unknown): x is number {
  return Number.isInteger(x) && (x as number) >= 0 && (x as number) < 2 ** 31;
}

function isInt(x: unknown): x is number {
  return Number.isInteger(x) && Math.abs(x as number) < 2 ** 31;
}

function isStr(x: unknown, max = 256): x is string {
  return typeof x === 'string' && x.length <= max;
}

function isPath(x: unknown): boolean {
  return (
    Array.isArray(x) &&
    x.length <= MAX_DEPTH &&
    x.every((s) => isObj(s) && isIdx(s.para) && isIdx(s.ctrl) && isIdx(s.cell))
  );
}

function isContainer(x: unknown): boolean {
  return isObj(x) && isIdx(x.sec) && isPath(x.path);
}

export function isParaAddr(x: unknown): boolean {
  return isContainer(x) && isIdx((x as Record<string, unknown>).para);
}

function isDelta(x: unknown): boolean {
  if (!isObj(x)) return false;
  if (x.t === 'para') {
    if (!isContainer(x.container) || !isIdx(x.at) || !isInt(x.delta) || x.delta === 0) return false;
    if (x.move === undefined) return true;
    const m = x.move;
    return isObj(m) && isIdx(m.fromRel) && isIdx(m.ctrlFrom) && isIdx(m.toRel) && isIdx(m.ctrlTo);
  }
  if (x.t === 'ctrl') return isParaAddr(x.para) && isIdx(x.at) && isInt(x.delta) && x.delta !== 0;
  if (x.t === 'sec') return isIdx(x.sec) && isIdx(x.first) && (x.delta === 1 || x.delta === -1);
  return false;
}

function isRun(x: unknown): boolean {
  return isObj(x) && isIdx(x.start) && isIdx(x.end) && x.start < x.end && isStr(x.author, 64) && typeof x.ts === 'number';
}

function isEffect(x: unknown): boolean {
  if (!isObj(x)) return false;
  switch (x.t) {
    case 'ins':
    case 'del':
      return isParaAddr(x.addr) && isIdx(x.off) && isIdx(x.len) && (x.len as number) > 0;
    case 'split':
      return isParaAddr(x.addr) && isIdx(x.off) && isDelta(x.d);
    case 'merge':
      return isParaAddr(x.addr) && isIdx(x.prevLen) && isDelta(x.d);
    case 'range':
      return (
        isParaAddr(x.from) &&
        isIdx(x.fromOff) &&
        isParaAddr(x.to) &&
        isIdx(x.toOff) &&
        Array.isArray(x.ds) &&
        x.ds.length <= MAX_EFFECTS &&
        x.ds.every(isDelta)
      );
    case 'struct':
      return isDelta(x.d);
    case 'clearRegion':
      return isParaAddr(x.anchor) && isIdx(x.ctrl);
    case 'patch':
      return isParaAddr(x.addr) && Array.isArray(x.runs) && x.runs.length <= MAX_EFFECTS && x.runs.every(isRun);
    case 'reset':
      // Only the server issues resets (admin checkpoint).
      return false;
    default:
      return false;
  }
}

function isJson(x: unknown, depth = 0): x is Json {
  if (depth > 32) return false;
  if (x === null || typeof x === 'boolean' || typeof x === 'string') return true;
  if (typeof x === 'number') return Number.isFinite(x);
  if (Array.isArray(x)) return x.every((v) => isJson(v, depth + 1));
  if (isObj(x)) return Object.values(x).every((v) => isJson(v, depth + 1));
  return false;
}

function isBinding(b: unknown, nArgs: number, addrs: unknown[]): boolean {
  if (!isObj(b) || !isIdx(b.arg) || (b.arg as number) >= nArgs || !isIdx(b.addr)) return false;
  const a = addrs[b.addr as number] as { path: unknown[] } | undefined;
  if (!a) return false;
  switch (b.field) {
    case 'sec':
    case 'para':
      return true;
    case 'pathPara':
    case 'pathCtrl':
    case 'pathCell':
      return isIdx(b.level) && (b.level as number) < a.path.length;
    case 'cellPathJson':
      return isStr(b.codec, 64) && hasCellPathCodec(b.codec);
    case 'jsonSec':
    case 'jsonPara':
      return isStr(b.key, 64) && /^(?!__proto__$)[A-Za-z_]\w*$/.test(b.key as string);
    default:
      return false;
  }
}

/** Returns an error description, or null when the batch is well-formed. */
export function validateBatch(x: unknown): string | null {
  if (!isObj(x)) return 'batch: not an object';
  if (!isStr(x.id, 200) || !x.id) return 'batch: bad id';
  if (!isStr(x.author, 64) || !x.author) return 'batch: bad author';
  if (x.cls !== 'A' && x.cls !== 'B' && x.cls !== 'C') return 'batch: bad class';
  if (!Array.isArray(x.steps) || x.steps.length === 0 || x.steps.length > MAX_STEPS) return 'batch: bad steps';
  for (let i = 0; i < x.steps.length; i++) {
    const s = x.steps[i] as unknown;
    if (!isObj(s)) return `step ${i}: not an object`;
    if (!Array.isArray(s.addrs) || s.addrs.length > 64 || !s.addrs.every(isParaAddr)) return `step ${i}: bad addrs`;
    if (!Array.isArray(s.effects) || s.effects.length > MAX_EFFECTS || !s.effects.every(isEffect)) return `step ${i}: bad effects`;
    if (!Array.isArray(s.bind)) return `step ${i}: bad bind`;
    if (s.call === undefined) {
      if (s.bind.length) return `step ${i}: bindings without a call`;
      continue;
    }
    const c = s.call;
    if (!isObj(c) || !isStr(c.m, 128) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.m)) return `step ${i}: bad method`;
    if (!Array.isArray(c.a) || c.a.length > MAX_ARGS || !isJson(c.a)) return `step ${i}: bad args`;
    if (c.outHandle !== undefined && !isStr(c.outHandle, 200)) return `step ${i}: bad outHandle`;
    if (c.expect !== undefined && !isStr(c.expect, 1_000_000)) return `step ${i}: bad expect`;
    if (c.inHandles !== undefined) {
      if (!Array.isArray(c.inHandles) || !c.inHandles.every((k) => isIdx(k) && k < (c.a as unknown[]).length)) {
        return `step ${i}: bad inHandles`;
      }
    }
    const nArgs = c.a.length;
    if (!s.bind.every((b) => isBinding(b, nArgs, s.addrs as unknown[]))) return `step ${i}: bad bindings`;
  }
  return null;
}

export function isLockTarget(x: unknown): x is LockTarget {
  if (!isObj(x)) return false;
  switch (x.t) {
    case 'doc':
      return true;
    case 'para':
      return isParaAddr(x.addr);
    case 'region':
      return isParaAddr(x.anchor) && isIdx(x.ctrl);
    case 'range':
      return isContainer(x.container) && isIdx(x.from) && isIdx(x.to) && (x.from as number) <= (x.to as number);
    default:
      return false;
  }
}
