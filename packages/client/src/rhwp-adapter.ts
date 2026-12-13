// The ONLY place that touches rhwp-studio / rhwp WASM internals.
// Re-check everything here on every rhwp upgrade (docs/rhwp-internals.md).
//
// installStudioHooks() must run before the studio's main.ts is imported:
// InputHandler binds its handlers in the constructor and the instances we need
// (WasmBridge, InputHandler, dispatcher, EventBus, CanvasView) are not exported.

import { HwpDocument } from '@wasm/rhwp.js';
import { WasmBridge } from '@/core/wasm-bridge';
import { EventBus } from '@/core/event-bus';
import { InputHandler } from '@/engine/input-handler';
import { CommandDispatcher } from '@/command/dispatcher';
import { CanvasView } from '@/view/canvas-view';
import { AutosaveManager } from '@/recovery/autosave-manager';
import { LocalFontsModal } from '@/ui/local-fonts-modal';
import type { DocumentPosition, SelectionRect } from '@/core/types';
import type { OperationDescriptor } from '@/engine/command';
import { decodeRhwpPath, encodeRhwpPath, fromRhwpPath, toRhwpPath, type ContainerAddr, type ParaAddr } from '../../protocol/src/index.ts';

export type { OperationDescriptor, DocumentPosition, SelectionRect };
export { HwpDocument };

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface StudioHooks {
  /** Before an editor operation (every edit funnels through executeOperation). Return false to hold it. */
  beforeOperation(desc: OperationDescriptor, rerun: () => void): boolean;
  /** After the outermost operation finished (batch boundary). */
  afterOperation(desc: OperationDescriptor): void;
  /** Before a menu / toolbar / shortcut command. Return false to hold it. */
  beforeCommand(id: string, rerun: () => void): boolean;
  /** Internal clipboard: false in co-editing (paste goes through portable HTML). */
  allowInternalClipboard(): boolean;
  /** Opening another document (drop, file input, recent list, autosave recovery) replaces the shared one. */
  allowDocumentOpen(fileName: string, ours: boolean): boolean;
}

export interface Studio {
  wasm: Any;
  ih: Any;
  bus: Any;
  dispatcher: Any;
  canvas: Any;
}

let studio: Studio | null = null;
const partial: Partial<Studio> = {};
let resolveReady: (s: Studio) => void = () => {};
export const studioReady: Promise<Studio> = new Promise((r) => {
  resolveReady = r;
});

function maybeReady(): void {
  if (studio || !partial.wasm || !partial.ih || !partial.bus || !partial.dispatcher || !partial.canvas) return;
  studio = partial as Studio;
  resolveReady(studio);
}

let opDepth = 0;
/** > 0 while loadDocumentBytes() replaces the document on purpose. */
let ownLoad = 0;

export function installStudioHooks(hooks: StudioHooks): void {
  const W = WasmBridge.prototype as Any;
  const origInit = W.initialize;
  W.initialize = function (this: Any, ...args: unknown[]) {
    if (!partial.wasm) partial.wasm = this; // the first bridge is main.ts's; compare windows create more
    maybeReady();
    return origInit.apply(this, args);
  };

  // Every way of opening a document (drop, file input, ?url=, recent list, new document)
  // ends in WasmBridge.loadDocument / createNewDocument.
  for (const m of ['loadDocument', 'createNewDocument'] as const) {
    const orig = W[m];
    if (typeof orig !== 'function') continue;
    W[m] = function (this: Any, ...args: unknown[]) {
      if (this === partial.wasm && !hooks.allowDocumentOpen(String(args[1] ?? ''), ownLoad > 0)) {
        throw new Error('공동편집 중에는 다른 문서를 열 수 없습니다.');
      }
      return orig.apply(this, args);
    };
  }

  const E = EventBus.prototype as Any;
  const origEmit = E.emit;
  E.emit = function (this: Any, event: string, ...args: Any[]) {
    if (event === 'open-document-bytes' || event === 'create-new-document') {
      const p = args[0] ?? {};
      const ours = typeof p.requestId === 'string' && p.requestId.startsWith('cowork-');
      if (!hooks.allowDocumentOpen(String(p.fileName ?? ''), ours)) {
        if (p.requestId) origEmit.call(this, 'open-document-bytes:done', { requestId: p.requestId, ok: false, error: 'cowork' });
        return undefined;
      }
    }
    return origEmit.call(this, event, ...args);
  };
  const origOn = E.on;
  E.on = function (this: Any, ...args: unknown[]) {
    if (!partial.bus) partial.bus = this;
    return origOn.apply(this, args);
  };

  const C = CanvasView.prototype as Any;
  const origVs = C.getVirtualScroll;
  C.getVirtualScroll = function (this: Any, ...args: unknown[]) {
    if (!partial.canvas) {
      partial.canvas = this;
      maybeReady();
    }
    return origVs.apply(this, args);
  };

  const I = InputHandler.prototype as Any;
  const origSetDispatcher = I.setDispatcher;
  I.setDispatcher = function (this: Any, d: Any) {
    partial.ih = this;
    partial.dispatcher = d;
    maybeReady();
    return origSetDispatcher.call(this, d);
  };

  const origExec = I.executeOperation;
  I.executeOperation = function (this: Any, desc: OperationDescriptor) {
    if (this !== studio?.ih) return origExec.call(this, desc);
    if (opDepth === 0 && !hooks.beforeOperation(desc, () => this.executeOperation(desc))) return undefined;
    opDepth++;
    try {
      return origExec.call(this, desc);
    } finally {
      opDepth--;
      if (opDepth === 0) hooks.afterOperation(desc);
    }
  };

  const D = CommandDispatcher.prototype as Any;
  const origDispatch = D.dispatchWithResult;
  D.dispatchWithResult = function (this: Any, id: string, params?: Record<string, unknown>) {
    if (this === studio?.dispatcher && !hooks.beforeCommand(id, () => this.dispatchWithResult(id, params))) {
      return { ok: false, reason: 'cowork-lock-pending' };
    }
    return origDispatch.call(this, id, params);
  };

  // Co-edited documents are saved by the host only: no local drafts on participant PCs
  // (and no "recover draft" dialog that would replace the shared document).
  (AutosaveManager.prototype as Any).connect = function () {
    return () => {};
  };

  // The local-fonts question is asked once per page. Later loads of the shared document
  // (resynchronisation) reuse the answer instead of blocking on the modal again.
  const origFontsModal = (LocalFontsModal.prototype as Any).showAsync;
  let fontsAnswer: Promise<unknown> | null = null;
  (LocalFontsModal.prototype as Any).showAsync = function (this: Any, ...args: unknown[]) {
    if (fontsAnswer) return fontsAnswer.then((c) => (c === 'detect' ? 'web-substitute' : c));
    fontsAnswer = origFontsModal.apply(this, args);
    return fontsAnswer;
  };

  const H = HwpDocument.prototype as Any;
  const origHasClip = H.hasInternalClipboard;
  if (typeof origHasClip === 'function') {
    H.hasInternalClipboard = function (this: Any, ...args: unknown[]) {
      return hooks.allowInternalClipboard() ? origHasClip.apply(this, args) : false;
    };
  }
}

export function inOperation(): boolean {
  return opDepth > 0;
}

export function getStudio(): Studio {
  if (!studio) throw new Error('studio is not ready');
  return studio;
}

/** The HwpDocument the editor currently shows (null before a document is loaded). */
export function mainDoc(): Any | null {
  return studio?.wasm.borrowDocumentHandle?.() ?? null;
}

// ------------------------------------------------------------ addresses

/** Pseudo sections for header / footer paragraph lists (rhwp addresses them by section + kind + applyTo). */
export const HF_SEC_BASE = 1_000_000;

export function hfAddr(sec: number, isHeader: boolean, applyTo: number, para: number): ParaAddr {
  return { sec: HF_SEC_BASE + sec * 1000 + (isHeader ? 0 : 500) + applyTo, path: [], para };
}

export function isHfAddr(a: ParaAddr): boolean {
  return a.sec >= HF_SEC_BASE;
}

export function positionToAddr(p: DocumentPosition): ParaAddr {
  if (p.cellPath && p.cellPath.length > 0 && p.parentParaIndex !== undefined) {
    return fromRhwpPath(p.sectionIndex, p.parentParaIndex, p.cellPath);
  }
  if (p.parentParaIndex !== undefined && p.controlIndex !== undefined) {
    return {
      sec: p.sectionIndex,
      path: [{ para: p.parentParaIndex, ctrl: p.controlIndex, cell: p.cellIndex ?? 0 }],
      para: p.cellParaIndex ?? 0,
    };
  }
  return { sec: p.sectionIndex, path: [], para: p.paragraphIndex };
}

/** Same position in another paragraph (used to move the caret after remote structure changes). */
export function addrToPosition(a: ParaAddr, base: DocumentPosition): DocumentPosition {
  if (a.path.length === 0) return { ...base, sectionIndex: a.sec, paragraphIndex: a.para };
  const { ppi, steps } = toRhwpPath(a);
  const first = steps[0]!;
  return {
    ...base,
    sectionIndex: a.sec,
    paragraphIndex: ppi,
    parentParaIndex: ppi,
    controlIndex: first.controlIndex,
    cellIndex: first.cellIndex,
    cellParaIndex: steps.length === 1 ? a.para : first.cellParaIndex,
    cellPath: steps,
  };
}

/** Paragraph that holds the caret, including header/footer and footnote editing modes. */
export function caretAddr(): ParaAddr | null {
  if (!studio) return null;
  const cur = studio.ih.cursor as Any;
  if (cur?.headerFooterMode && cur.headerFooterMode !== 'none') {
    return hfAddr(cur.hfSectionIdx, cur.headerFooterMode === 'header', cur.hfApplyTo, cur.hfParaIdx);
  }
  if (cur?._footnoteMode) {
    return { sec: cur._fnSectionIdx, path: [{ para: cur._fnParaIdx, ctrl: cur._fnControlIdx, cell: 0 }], para: cur._fnInnerParaIdx };
  }
  return positionToAddr(studio.ih.getCursorPosition());
}

/** Selection as two caret addresses with offsets, or null when nothing is selected. */
export function selectionRange(): { from: ParaAddr; fromOff: number; to: ParaAddr; toOff: number } | null {
  if (!studio) return null;
  const sel = (studio.ih.cursor as Any)?.getSelection?.() as { anchor: DocumentPosition; focus: DocumentPosition } | null;
  if (!sel) return null;
  let a = { addr: positionToAddr(sel.anchor), off: sel.anchor.charOffset };
  let b = { addr: positionToAddr(sel.focus), off: sel.focus.charOffset };
  if (a.addr.para > b.addr.para || (a.addr.para === b.addr.para && a.off > b.off)) [a, b] = [b, a];
  return { from: a.addr, fromOff: a.off, to: b.addr, toOff: b.off };
}

/** Type of the command undo (or redo) would revert next. */
export function historyTopType(which: 'undo' | 'redo'): string | null {
  const h = studio?.ih.history as Any;
  const top = which === 'undo' ? h?.peekUndoTop?.() : h?.peekRedoTop?.();
  return top ? String(top.type ?? '') : null;
}

export function dispatchCommand(id: string): boolean {
  return Boolean(studio?.dispatcher.dispatch(id));
}

/** Selected table / object as (anchor paragraph, control index), if any. */
export function selectedObject(): { anchor: ParaAddr; ctrl: number } | null {
  if (!studio) return null;
  const ih = studio.ih;
  const ref = (ih.isInTableObjectSelection?.() ? ih.getSelectedTableRef?.() : null) ?? (ih.isInPictureObjectSelection?.() ? ih.getSelectedPictureRef?.() : null);
  if (!ref || ref.headerFooter || ref.noteRef) return null;
  if (ref.cellPath && ref.cellPath.length) {
    // the control lives inside a cell paragraph: the path leads to that paragraph
    return { anchor: fromRhwpPath(ref.sec, ref.ppi, ref.cellPath), ctrl: ref.ci };
  }
  return { anchor: { sec: ref.sec, path: [], para: ref.ppi }, ctrl: ref.ci };
}

// -------------------------------------------------------------- queries
// Raw reads on the HwpDocument (reads are never captured).

function parseMaybe(x: unknown): Any {
  if (typeof x !== 'string') return x;
  try {
    return JSON.parse(x);
  } catch {
    return x;
  }
}

function textOf(x: unknown): string {
  const v = parseMaybe(x);
  if (typeof v === 'string') return v;
  if (v && typeof v.text === 'string') return v.text;
  return String(x ?? '');
}

function pathArgs(a: ParaAddr): [number, number, string] {
  const { ppi } = toRhwpPath(a);
  return [a.sec, ppi, encodeRhwpPath(a)];
}

export function paraCount(doc: Any, c: ContainerAddr): number {
  if (c.sec >= HF_SEC_BASE) return -1; // not measured
  if (c.path.length === 0) return Number(doc.getParagraphCount(c.sec));
  const [sec, ppi, path] = pathArgs({ ...c, para: 0 });
  return Number(doc.getCellParagraphCountByPath(sec, ppi, path));
}

export function paraLength(doc: Any, a: ParaAddr): number {
  if (isHfAddr(a)) return -1;
  if (a.path.length === 0) return Number(doc.getParagraphLength(a.sec, a.para));
  const [sec, ppi, path] = pathArgs(a);
  return Number(doc.getCellParagraphLengthByPath(sec, ppi, path));
}

export function paraText(doc: Any, a: ParaAddr): string {
  const len = paraLength(doc, a);
  if (len <= 0) return '';
  if (a.path.length === 0) return textOf(doc.getTextRange(a.sec, a.para, 0, len));
  const [sec, ppi, path] = pathArgs(a);
  return textOf(doc.getTextInCellByPath(sec, ppi, path, 0, len));
}

/** Anchor positions of the controls of a body paragraph (one entry per control), or null when unknown. */
export function ctrlPositions(doc: Any, a: ParaAddr): number[] | null {
  if (a.path.length !== 0 || isHfAddr(a)) return null;
  const v = parseMaybe(doc.getControlTextPositions(a.sec, a.para));
  return Array.isArray(v) ? v.map(Number) : null;
}

/** Number of cells of the table that control `ctrl` of `anchor` is, or 0 when it is not a table. */
export function tableCellCount(doc: Any, anchor: ParaAddr, ctrl: number): number {
  try {
    const probe: ParaAddr = { sec: anchor.sec, path: [...anchor.path, { para: anchor.para, ctrl, cell: 0 }], para: 0 };
    const [sec, ppi, path] = pathArgs(probe);
    const v = parseMaybe(doc.getTableDimensionsByPath(sec, ppi, path));
    const n = Number(v?.cellCount ?? v?.cells?.length ?? (v?.rowCount ?? v?.rows ?? 0) * (v?.colCount ?? v?.cols ?? 0));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** Every paragraph inside a table (one level: nested tables stay inside their cell paragraphs). */
export function regionParagraphs(doc: Any, anchor: ParaAddr, ctrl: number): Array<{ addr: ParaAddr; text: string }> {
  const out: Array<{ addr: ParaAddr; text: string }> = [];
  const cells = tableCellCount(doc, anchor, ctrl);
  for (let k = 0; k < cells; k++) {
    const c: ContainerAddr = { sec: anchor.sec, path: [...anchor.path, { para: anchor.para, ctrl, cell: k }] };
    let n = 0;
    try {
      n = paraCount(doc, c);
    } catch {
      n = 0;
    }
    for (let p = 0; p < n; p++) {
      const addr = { ...c, para: p };
      out.push({ addr, text: paraText(doc, addr) });
    }
  }
  return out;
}

export function decodeCellPath(json: string, sec: number, ppi: number): ParaAddr {
  return decodeRhwpPath(json, sec, ppi);
}

// --------------------------------------------------------------- editor ops

export function isComposing(): boolean {
  return Boolean(studio?.ih.isComposing);
}

export function textarea(): HTMLTextAreaElement | null {
  return (studio?.ih.textarea as HTMLTextAreaElement | undefined) ?? null;
}

/** Move the caret (and IME / selection anchors) after remote structure changes. */
export function remapCaret(map: (a: ParaAddr) => ParaAddr | null): void {
  if (!studio) return;
  const ih = studio.ih;
  const cur = ih.cursor as Any;
  const move = (p: DocumentPosition | null | undefined): DocumentPosition | null => {
    if (!p) return null;
    const a = map(positionToAddr(p));
    return a ? addrToPosition(a, p) : null;
  };
  if (cur?.headerFooterMode && cur.headerFooterMode !== 'none') return; // hf paragraphs only move with hf edits
  const pos = move(ih.getCursorPosition());
  if (pos) {
    cur.position = pos;
    if (ih.compositionAnchor) ih.compositionAnchor = move(ih.compositionAnchor) ?? ih.compositionAnchor;
    if (cur.anchor) cur.anchor = move(cur.anchor);
  }
}

/** Re-layout and repaint after a remote change. */
export function refreshAfterRemote(): void {
  if (!studio) return;
  const { ih, bus } = studio;
  ih.flushDeferredPaginationIfNeeded?.('remote', false);
  bus.emit('document-mutated', 'remote');
  bus.emit('document-changed', 'remote');
  try {
    ih.updateCaret?.(true);
  } catch {
    /* caret may sit in a paragraph that is being re-laid out */
  }
}

export function clearUndoHistory(): void {
  if (!studio) return;
  studio.ih.history?.clear?.(studio.wasm);
}

export function undoStackHasSnapshot(): boolean {
  const stack = (studio?.ih.history?.undoStack ?? []) as Array<{ type?: string }>;
  return stack.some((c) => typeof c.type === 'string' && c.type.startsWith('snapshot:'));
}

let loadSeq = 0;

/** Replace the document without reloading the page. */
export function loadDocumentBytes(bytes: Uint8Array, fileName: string): Promise<void> {
  const s = getStudio();
  const requestId = `cowork-${++loadSeq}`;
  ownLoad++;
  return new Promise<void>((resolve, reject) => {
    const off = s.bus.on('open-document-bytes:done', (r: Any) => {
      if (r?.requestId !== requestId) return;
      off?.();
      if (r.ok === false) reject(new Error(String(r.error ?? 'load failed')));
      else resolve();
    });
    s.bus.emit('open-document-bytes', { bytes, fileName, fileHandle: null, skipUnsavedGuard: true, requestId });
  }).finally(() => {
    ownLoad--;
  });
}

export function exportDocumentBytes(format: 'hwp' | 'hwpx'): Uint8Array {
  const s = getStudio();
  return format === 'hwpx' ? s.wasm.exportHwpx() : s.wasm.exportHwp();
}

/** Text + structure dump used for digests (export bytes depend on fonts / DPI). */
export function digestSource(): string {
  const doc = mainDoc();
  if (!doc) return '';
  const parts: string[] = [];
  try {
    parts.push(String(doc.getTextFileUnicode()));
  } catch {
    /* ignore */
  }
  try {
    parts.push(String(doc.getControls()));
  } catch {
    /* ignore */
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------- geometry

export function selectionRects(a: ParaAddr, from: number, to: number): SelectionRect[] {
  if (!studio || to <= from || isHfAddr(a)) return [];
  const w = studio.wasm;
  try {
    if (a.path.length === 0) return w.getSelectionRects(a.sec, a.para, from, a.para, to) ?? [];
    const { ppi } = toRhwpPath(a);
    // (sec, parentPara, pathJson, startCellPara, startOffset, endCellPara, endOffset) — wasm-bridge.ts
    return w.getSelectionRectsInCellByPath?.(a.sec, ppi, encodeRhwpPath(a), a.para, from, a.para, to) ?? [];
  } catch {
    return [];
  }
}

export function scrollContent(): HTMLElement | null {
  return document.getElementById('scroll-content');
}

export function pageRectToScreen(r: SelectionRect): { left: number; top: number; width: number; height: number } | null {
  if (!studio) return null;
  const vs = studio.canvas.getVirtualScroll();
  const zoom = studio.canvas.getViewportManager().getZoom();
  const content = scrollContent();
  if (!content) return null;
  return {
    left: vs.getPageLeftResolved(r.pageIndex, content.clientWidth) + r.x * zoom,
    top: vs.getPageOffset(r.pageIndex) + r.y * zoom,
    width: r.width * zoom,
    height: r.height * zoom,
  };
}

/** Subscribe to events after which overlays must be redrawn. */
export function onRelayout(cb: () => void): void {
  const s = getStudio();
  for (const ev of ['document-changed', 'document-layout-refreshed', 'document-view-changed', 'zoom-changed', 'active-page-changed', 'document-swapped']) {
    s.bus.on(ev, cb);
  }
  document.getElementById('scroll-container')?.addEventListener('scroll', cb, { passive: true });
  window.addEventListener('resize', cb);
}

export function onCaretMove(cb: () => void): void {
  const s = getStudio();
  for (const ev of ['cursor-rect-updated', 'cursor-para-changed', 'table-object-selection-changed', 'picture-object-selection-changed', 'headerFooterModeChanged', 'footnoteModeChanged']) {
    s.bus.on(ev, cb);
  }
}

export function toast(text: string): void {
  // rhwp-studio has no public toast API; main.ts renders cowork notices itself.
  window.dispatchEvent(new CustomEvent('cowork-toast', { detail: text }));
}
