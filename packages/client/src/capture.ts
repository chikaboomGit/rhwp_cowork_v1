// Recording of local edits at the lowest choke point: HwpDocument.prototype.
// Every editor path (commands, undo, IME, paste, plugins) ends up here.

import {
  AttributionLayer,
  charLength,
  containerOf,
  ctrlsBefore,
  deleteEffect,
  insertEffect,
  mergeEffect,
  rangeEffect,
  regionProbe,
  remapByText,
  rewriteRuns,
  sectionEffects,
  splitEffect,
  touchedAddrs,
  type ArgBinding,
  type BodyShape,
  type Effect,
  type Json,
  type OpClass,
  type ParaAddr,
  type Run,
  type Step,
  type StructureDelta,
} from '../../protocol/src/index.ts';
import {
  ctrlPositions,
  decodeCellPath,
  hfAddr,
  HwpDocument,
  inOperation,
  mainDoc,
  memoEntries,
  paraCount,
  paraLength,
  paraText,
  regionParagraphs,
  drawnOutcome,
} from './rhwp-adapter.ts';
import { memoPlace } from './memo-ref.ts';
import { CATALOG, specOf, type OpSpec } from './op-catalog.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface CaptureHost {
  /** Our participant id, or null while not co-editing (nothing is recorded). */
  author(): string | null;
  /** Authorship as the user sees it (confirmed + pending). */
  attribution(): AttributionLayer | null;
  /** May we modify these addresses? (safety net behind the UI gates) */
  allowed(addrs: ParaAddr[], cls: OpClass): boolean;
  /** One command (or micro-task of raw calls) finished. */
  emit(steps: Step[], cls: OpClass): void;
}

export class CaptureBlocked extends Error {
  constructor() {
    super('다른 사용자가 편집 중인 곳입니다.');
    this.name = 'CaptureBlocked';
  }
}

const RANK: Record<OpClass, number> = { A: 0, B: 1, C: 2 };
const originals = new Map<string, (...a: unknown[]) => unknown>();
const blobs = new Map<string, Uint8Array>();
let host: CaptureHost | null = null;
let replaying = 0;
let batch: Step[] = [];
let batchCls: OpClass = 'A';
let work: AttributionLayer | null = null;
let flushScheduled = false;
/** The snapshot last saved in this batch, with the batch as it was right after saving it. */
let saved: { id: unknown; mark: number; cls: OpClass; changed: boolean } | null = null;
/** What became of the edit being tried (beginEdit): refused by us, and whether the document changed before that. */
let outcome = { refused: false, changed: false };

/** An edit (or undo / redo) starts: watch whether it is refused (refusedCleanly). */
export function beginEdit(): void {
  outcome = { refused: false, changed: false };
}

/** The edit was refused before it changed anything (or went back to its own snapshot): the document is intact. */
export function refusedCleanly(): boolean {
  return outcome.refused && !outcome.changed;
}

export function localBlob(id: string): Uint8Array | undefined {
  return blobs.get(id);
}

/** Stop / resume recording while a document is being (re)loaded. */
export function setCaptureSuspended(on: boolean): void {
  replaying += on ? 1 : -1;
}

/** Run `fn` without recording (remote replays). */
export function replaying_<T>(fn: () => T): T {
  replaying++;
  try {
    return fn();
  } finally {
    replaying--;
  }
}

/** Call an original (unwrapped) HwpDocument method. */
export function callOriginal(doc: Any, method: string, args: unknown[]): unknown {
  const f = originals.get(method) ?? (HwpDocument.prototype as Any)[method];
  if (typeof f !== 'function') throw new Error(`rhwp has no method ${method}`);
  return f.apply(doc, args);
}

export function handleKind(method: string): string {
  if (/Snapshot/.test(method)) return 'snap';
  if (/DeleteRange|DeleteFragment/.test(method)) return 'frag';
  if (/SectionRaw/.test(method)) return 'sec';
  if (/PictureTransform/.test(method)) return 'pic';
  return 'h';
}

/** End of a command: hand the recorded steps over. */
export function flush(): void {
  flushScheduled = false;
  saved = null;
  if (!batch.length || !host) {
    batch = [];
    work = null;
    return;
  }
  const steps = batch;
  const cls = batchCls;
  batch = [];
  batchCls = 'A';
  work = null;
  host.emit(steps, cls);
}

function push(step: Step, cls: OpClass, author: string): void {
  batch.push(step);
  if (RANK[cls] > RANK[batchCls]) batchCls = cls;
  work?.applySteps([step], author, Date.now());
  if (!inOperation() && !flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flush);
  }
}

function runsOf(a: ParaAddr): Run[] {
  if (!work) {
    // authorship as of the start of this batch, plus the steps already recorded in it
    work = host?.attribution()?.clone() ?? new AttributionLayer();
    const author = host?.author();
    if (author && batch.length) work.applySteps(batch, author, Date.now());
  }
  return work.get(a);
}

// ------------------------------------------------------------ addressing

interface Target {
  addrs: ParaAddr[];
  bind: ArgBinding[];
  /** For region rules: the control. */
  region?: { anchor: ParaAddr; ctrl: number };
  /** For memo rules: the memo's place among its paragraph's memos and its first character. */
  memo?: { k: number; start: number };
}

function target(doc: Any, spec: OpSpec, a: unknown[]): Target {
  const n = (i: number) => Number(a[i]);
  switch (spec.at) {
    case 'body':
      return { addrs: [{ sec: n(0), path: [], para: n(1) }], bind: [{ arg: 0, addr: 0, field: 'sec' }, { arg: 1, addr: 0, field: 'para' }] };
    case 'cell':
      return {
        addrs: [{ sec: n(0), path: [{ para: n(1), ctrl: n(2), cell: n(3) }], para: n(4) }],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'pathCtrl', level: 0 },
          { arg: 3, addr: 0, field: 'pathCell', level: 0 },
          { arg: 4, addr: 0, field: 'para' },
        ],
      };
    case 'cellPath':
      return {
        addrs: [decodeCellPath(String(a[2]), n(0), n(1))],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'cellPathJson', codec: 'rhwp' },
        ],
      };
    case 'footnote':
      return {
        addrs: [{ sec: n(0), path: [{ para: n(1), ctrl: n(2), cell: 0 }], para: n(3) }],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'pathCtrl', level: 0 },
          { arg: 3, addr: 0, field: 'para' },
        ],
      };
    case 'hf':
      // header/footer lists are addressed by section + kind; only the paragraph index moves
      return { addrs: [hfAddr(n(0), Boolean(a[1]), n(2), n(3))], bind: [{ arg: 3, addr: 0, field: 'para' }] };
    case 'table': {
      const anchor: ParaAddr = { sec: n(0), path: [], para: n(1) };
      return {
        addrs: [regionProbe(anchor, n(2))],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'pathCtrl', level: 0 },
        ],
        region: { anchor, ctrl: n(2) },
      };
    }
    case 'tablePath': {
      const probe = decodeCellPath(String(a[2]), n(0), n(1));
      const last = probe.path[probe.path.length - 1]!;
      return {
        addrs: [regionProbe({ sec: probe.sec, path: probe.path.slice(0, -1), para: last.para }, last.ctrl)],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'cellPathJson', codec: 'rhwp' },
        ],
        region: { anchor: { sec: probe.sec, path: probe.path.slice(0, -1), para: last.para }, ctrl: last.ctrl },
      };
    }
    case 'bodyJson': {
      const v = jsonView(a);
      return {
        addrs: [{ sec: Number(v[0]), path: [], para: Number(v[1]) }],
        bind: [
          { arg: 0, addr: 0, field: 'jsonSec', key: 'sectionIdx' },
          { arg: 0, addr: 0, field: 'jsonPara', key: 'paraIdx' },
        ],
      };
    }
    case 'cellCtrl': {
      const anchor = decodeCellPath(String(a[2]), n(0), n(1));
      return {
        addrs: [regionProbe(anchor, n(3))],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 2, addr: 0, field: 'cellPathJson', codec: 'rhwp' },
        ],
        region: { anchor, ctrl: n(3) },
      };
    }
    case 'picture': {
      const path = typeof a[3] === 'string' ? a[3] : '';
      if (!path || path === '[]') {
        return { addrs: [{ sec: n(0), path: [], para: n(1) }], bind: [{ arg: 0, addr: 0, field: 'sec' }, { arg: 1, addr: 0, field: 'para' }] };
      }
      return {
        addrs: [decodeCellPath(path, n(0), n(1))],
        bind: [
          { arg: 0, addr: 0, field: 'sec' },
          { arg: 1, addr: 0, field: 'pathPara', level: 0 },
          { arg: 3, addr: 0, field: 'cellPathJson', codec: 'rhwp' },
        ],
      };
    }
    case 'memo': {
      const m = memoPlace(memoEntries(doc), n(0));
      if (!m) throw new Error(`memo ${n(0)} has no paragraph`);
      return { addrs: [m.addr], bind: [], memo: { k: m.k, start: m.start } };
    }
    case 'none':
      return { addrs: [], bind: [] };
  }
}

/** Range rules address two paragraphs of one container. */
function rangeTarget(doc: Any, spec: OpSpec, a: unknown[], sp: number, ep: number): Target {
  const base = target(doc, spec, a);
  const first = base.addrs[0]!;
  const from = { ...first, para: Number(a[sp]) };
  const to = { ...first, para: Number(a[ep]) };
  const bind = base.bind.filter((b) => b.field !== 'para');
  bind.push({ arg: sp, addr: 0, field: 'para' }, { arg: ep, addr: 1, field: 'para' });
  return { addrs: [from, to], bind };
}

// ------------------------------------------------------------ wire args

function toWire(method: string, spec: OpSpec, args: unknown[], author: string): Json[] {
  return args.map((v, i) => {
    if (spec.inHandles?.includes(i)) return `${author}:${handleKind(method)}:${String(v)}`;
    if (v instanceof Uint8Array) {
      const id = `b${crypto.getRandomValues(new Uint32Array(4)).join('')}`.slice(0, 40);
      blobs.set(id, new Uint8Array(v));
      return { $blob: id };
    }
    if (v === undefined) return null;
    if (typeof v === 'object' && v !== null) return JSON.parse(JSON.stringify(v)) as Json;
    return v as Json;
  });
}

// ------------------------------------------------------------- measuring

function toCharOffset(doc: Any, a: ParaAddr, off: number, logical: boolean | undefined): number {
  if (!logical || a.path.length) return off;
  try {
    return Number(doc.logicalToTextOffset(a.sec, a.para, off));
  } catch {
    return off;
  }
}

function bodyShape(doc: Any): BodyShape {
  const out: BodyShape = { texts: [], ctrls: [] };
  const sections = Number(doc.getSectionCount());
  for (let s = 0; s < sections; s++) {
    const n = Number(doc.getParagraphCount(s));
    const texts: string[] = [];
    const ctrls: number[] = [];
    for (let p = 0; p < n; p++) {
      const a = { sec: s, path: [], para: p };
      texts.push(paraText(doc, a));
      ctrls.push(ctrlPositions(doc, a)?.length ?? 0);
    }
    out.texts.push(texts);
    out.ctrls.push(ctrls);
  }
  return out;
}

/** Structure deltas and authorship patches from a before / after comparison of body paragraphs. */
function diffBody(preShape: BodyShape, postShape: BodyShape): Effect[] {
  const pre = preShape.texts;
  const post = postShape.texts;
  if (pre.length !== post.length) {
    // a section split in two or two merged (구역 나누기, 편집 용지 "새 구역으로", their undo)
    const fx = sectionEffects(preShape, postShape);
    if (fx) return fx;
    console.warn(`[cowork] section count ${pre.length} -> ${post.length}: not a split or merge, authorship not moved`);
    return [];
  }
  const effects: Effect[] = [];
  for (let s = 0; s < Math.min(pre.length, post.length); s++) {
    const P = pre[s]!;
    const Q = post[s]!;
    let i = 0;
    while (i < P.length && i < Q.length && P[i] === Q[i]) i++;
    let j = 0;
    while (j < P.length - i && j < Q.length - i && P[P.length - 1 - j] === Q[Q.length - 1 - j]) j++;
    const delta = Q.length - P.length;
    if (delta !== 0) {
      const d: StructureDelta = { t: 'para', container: { sec: s, path: [] }, at: Math.max(0, i - 1), delta };
      effects.push({ t: 'struct', d });
    } else {
      for (let p = i; p < P.length - j; p++) {
        const addr = { sec: s, path: [], para: p };
        effects.push({ t: 'patch', addr, runs: rewriteRuns(P[p]!, runsOf(addr), [Q[p]!], host!.author()!, Date.now())[0] ?? [] });
      }
    }
  }
  return effects;
}

interface Recording {
  step: Step;
  finish(result: unknown): void;
}

/** [sectionIdx, paraIdx, charOffset] of an options-object call (addressing 'bodyJson'). */
function jsonView(a: unknown[]): unknown[] {
  const o = JSON.parse(String(a[0])) as Record<string, unknown>;
  return [o.sectionIdx, o.paraIdx, o.charOffset ?? 0];
}

function begin(doc: Any, method: string, spec: OpSpec, callArgs: unknown[], author: string): Recording {
  const rule = spec.rule;
  // rule argument indexes address the call arguments, or the options view for 'bodyJson'
  const args = spec.at === 'bodyJson' ? jsonView(callArgs) : callArgs;
  const t = rule.r === 'range' ? rangeTarget(doc, spec, callArgs, rule.sp, rule.ep) : target(doc, spec, callArgs);
  const step: Step = { call: { m: method, a: toWire(method, spec, callArgs, author) }, addrs: t.addrs, bind: t.bind, effects: [] };
  if (spec.inHandles?.length) step.call!.inHandles = [...spec.inHandles];
  // memo ids differ between PCs: the memo goes as its place in its paragraph (memo-ref.ts)
  if (t.memo) step.call!.a[0] = { $memo: t.memo.k };
  const addr = t.addrs[0];
  const now = Date.now();
  const setOut = (result: unknown) => {
    if (spec.outHandle) step.call!.outHandle = `${author}:${handleKind(method)}:${String(result)}`;
  };

  switch (rule.r) {
    case 'ins': {
      const before = paraLength(doc, addr!);
      const off = toCharOffset(doc, addr!, Number(args[rule.off]), spec.logical);
      return {
        step,
        finish: (r) => {
          const after = paraLength(doc, addr!);
          const len = before >= 0 && after >= 0 ? after - before : charLength(String(args[rule.text] ?? ''));
          step.effects = insertEffect(addr!, off, len);
          setOut(r);
        },
      };
    }
    case 'del': {
      const before = paraLength(doc, addr!);
      const off = Number(args[rule.off]);
      return {
        step,
        finish: () => {
          const after = paraLength(doc, addr!);
          step.effects = deleteEffect(addr!, off, before >= 0 && after >= 0 ? before - after : Number(args[rule.count]));
        },
      };
    }
    case 'rewrite': {
      const preText = paraText(doc, addr!);
      const preRuns = runsOf(addr!);
      return {
        step,
        finish: () => {
          const runs = rewriteRuns(preText, preRuns, [paraText(doc, addr!)], author, now)[0] ?? [];
          step.effects = [{ t: 'patch', addr: addr!, runs }];
        },
      };
    }
    case 'split': {
      const off = Number(args[rule.off]);
      const pos = ctrlPositions(doc, addr!);
      return { step, finish: () => (step.effects = [splitEffect(addr!, off, pos ? ctrlsBefore(pos, off) : 0)]) };
    }
    case 'merge': {
      const prev = { ...addr!, para: addr!.para - 1 };
      const prevLen = Math.max(0, paraLength(doc, prev));
      const prevCtrls = ctrlPositions(doc, prev)?.length ?? 0;
      return { step, finish: () => (step.effects = [mergeEffect(addr!, prevLen, prevCtrls)]) };
    }
    case 'range': {
      const [from, to] = t.addrs as [ParaAddr, ParaAddr];
      const so = toCharOffset(doc, from, Number(args[rule.so]), spec.logical);
      const eo = toCharOffset(doc, to, Number(args[rule.eo]), spec.logical);
      const pf = ctrlPositions(doc, from) ?? [];
      const pt = ctrlPositions(doc, to) ?? [];
      const eff = rangeEffect(from, so, to, eo, ctrlsBefore(pf, so), pf.length, ctrlsBefore(pt, eo));
      return { step, finish: () => (step.effects = [eff]) };
    }
    case 'format':
    case 'handle':
      return { step, finish: setOut };
    case 'struct': {
      const c = containerOf(addr!);
      const count = paraCount(doc, c);
      const preText = paraText(doc, addr!);
      const preRuns = runsOf(addr!);
      const pos = ctrlPositions(doc, addr!);
      const off = rule.off !== undefined ? toCharOffset(doc, addr!, Number(args[rule.off]), spec.logical) : 0;
      return {
        step,
        finish: (r) => {
          setOut(r);
          const delta = count >= 0 ? paraCount(doc, c) - count : 0;
          if (delta < 0) {
            // paragraphs disappeared: fall back to a full comparison of the container's paragraphs
            step.effects = [{ t: 'struct', d: { t: 'para', container: c, at: Math.max(0, addr!.para - 1), delta } }];
            return;
          }
          const effects: Effect[] = [];
          const k = pos ? ctrlsBefore(pos, off) : 0;
          if (delta > 0) {
            const lastPos = ctrlPositions(doc, { ...addr!, para: addr!.para + delta });
            const trailing = pos ? pos.length - k : 0;
            const ctrlTo = lastPos ? Math.max(0, lastPos.length - trailing) : 0;
            effects.push({ t: 'struct', d: { t: 'para', container: c, at: addr!.para, delta, move: { fromRel: 0, ctrlFrom: k, toRel: delta, ctrlTo } } });
          }
          const postPos = ctrlPositions(doc, addr!);
          if (pos && postPos) {
            const added = postPos.length - (delta > 0 ? k : pos.length);
            if (added > 0) effects.push({ t: 'struct', d: { t: 'ctrl', para: addr!, at: k, delta: added } });
          }
          const texts: string[] = [];
          for (let i = 0; i <= delta; i++) texts.push(paraText(doc, { ...addr!, para: addr!.para + i }));
          rewriteRuns(preText, preRuns, texts, author, now).forEach((runs, i) => {
            effects.push({ t: 'patch', addr: { ...addr!, para: addr!.para + i }, runs });
          });
          step.effects = effects;
        },
      };
    }
    case 'region': {
      const { anchor, ctrl } = t.region!;
      const pre = regionParagraphs(doc, anchor, ctrl).map((p) => ({ text: p.text, runs: runsOf(p.addr) }));
      const anchorCtrls = ctrlPositions(doc, anchor)?.length;
      return {
        step,
        finish: (r) => {
          setOut(r);
          const effects: Effect[] = [{ t: 'clearRegion', anchor, ctrl }];
          if (rule.removesCtrl) {
            effects.push({ t: 'struct', d: { t: 'ctrl', para: anchor, at: ctrl, delta: -1 } });
          } else {
            const after = ctrlPositions(doc, anchor)?.length;
            if (anchorCtrls !== undefined && after !== undefined && after !== anchorCtrls) {
              effects.push({ t: 'struct', d: { t: 'ctrl', para: anchor, at: ctrl + 1, delta: after - anchorCtrls } });
            }
            effects.push(...remapByText(pre, regionParagraphs(doc, anchor, ctrl)));
          }
          step.effects = effects;
        },
      };
    }
    case 'memo': {
      // memo fields are controls of their paragraph: a reply adds one, a removal takes the memo
      // and its replies away (all at the memo's first character); the text stays
      const pos = ctrlPositions(doc, addr!);
      const at = pos ? ctrlsBefore(pos, t.memo!.start) : 0;
      return {
        step,
        finish: () => {
          const post = ctrlPositions(doc, addr!);
          const delta = pos && post ? post.length - pos.length : 0;
          step.effects = delta ? [{ t: 'struct', d: { t: 'ctrl', para: addr!, at, delta } }] : [];
        },
      };
    }
    case 'doc': {
      const pre = bodyShape(doc);
      return {
        step,
        finish: (r) => {
          setOut(r);
          step.effects = diffBody(pre, bodyShape(doc));
        },
      };
    }
  }
}

// --------------------------------------------------------------- install

export function installCapture(h: CaptureHost): void {
  host = h;
  const proto = HwpDocument.prototype as Any;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== 'function') continue;
    const spec = specOf(name);
    if (!spec) continue;
    const orig = desc.value as (...a: unknown[]) => unknown;
    originals.set(name, orig);
    let reported = !!CATALOG[name];
    proto[name] = function (this: Any, ...args: unknown[]) {
      const author = host?.author();
      if (replaying || !author || this !== mainDoc()) return orig.apply(this, args);
      if (name === 'restoreSnapshot' && saved && args[0] === saved.id) {
        // going back to the snapshot saved in this batch: a failed snapshot command undoing itself
        // (SnapshotCommand.execute). Nothing since was sent, so those steps are dropped and the
        // document goes back here only. Recorded, it would be a document-wide edit needing the
        // document lock; refused, the editor stops ("rollback도 실패").
        batch.length = saved.mark;
        batchCls = saved.cls;
        outcome.changed = saved.changed;
        work = null;
        saved = null;
        return orig.apply(this, args);
      }
      if (!reported) {
        reported = true;
        // not in op-catalog.ts: recorded as a document-wide edit (see docs/rhwp-internals.md)
        console.info(`[cowork] uncatalogued mutation: ${name}`);
      }
      let rec: Recording;
      let used = spec;
      try {
        rec = begin(this, name, spec, args, author);
      } catch (err) {
        // the arguments could not be mapped to paragraphs: treat it as a document-wide edit
        console.warn(`[cowork] cannot record ${name}`, err);
        used = { ...spec, at: 'none', rule: { r: 'doc' }, cls: 'C' };
        rec = begin(this, name, used, args, author);
      }
      if (used.rule.r !== 'handle' && !host!.allowed(touchedAddrs([rec.step]), used.cls)) {
        outcome.refused = true;
        throw new CaptureBlocked();
      }
      if (used.rule.r !== 'handle') outcome.changed = true; // (also when the engine throws half way)
      const result = orig.apply(this, args);
      try {
        rec.finish(result);
        const did = drawnOutcome(this, name, args, result);
        if (did !== null) rec.step.call!.expect = did;
      } catch (err) {
        // the call went through; send it even without measured effects (digests catch drift)
        console.error(`[cowork] measuring ${name} failed`, err);
        rec.step.effects = [];
      }
      push(rec.step, used.cls, author);
      if (name === 'saveSnapshot') saved = { id: result, mark: batch.length, cls: batchCls, changed: outcome.changed };
      return result;
    };
  }
}
