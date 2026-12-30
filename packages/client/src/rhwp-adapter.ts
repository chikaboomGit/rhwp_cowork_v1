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
import { CommandHistory } from '@/engine/history';
import { CommandDispatcher } from '@/command/dispatcher';
import { CanvasView } from '@/view/canvas-view';
import { AutosaveManager } from '@/recovery/autosave-manager';
import { LocalFontsModal } from '@/ui/local-fonts-modal';
import { ModalDialog } from '@/ui/dialog';
import { MemoDialog } from '@/ui/memo-dialog';
import { CharShapeDialog } from '@/ui/char-shape-dialog';
import { ParaShapeDialog } from '@/ui/para-shape-dialog';
import { CellSplitDialog } from '@/ui/cell-split-dialog';
import { SymbolsDialog } from '@/ui/symbols-dialog';
import { FieldInsertDialog } from '@/ui/field-insert-dialog';
import { FieldEditDialog } from '@/ui/field-edit-dialog';
import { TableCellPropsDialog } from '@/ui/table-cell-props-dialog';
import { PageSetupDialog } from '@/ui/page-setup-dialog';
import { MemoEditError, requireMemoSuccess } from '@/core/memo-editor';
import {
  changedLocalFontNames,
  detectLocalFonts,
  getLocalFontRecords,
  getLocalFontState,
  isLocalFontAccessSupported,
  loadStoredLocalFonts,
} from '@/core/local-fonts';
import type { DocumentPosition, SelectionRect } from '@/core/types';
import type { OperationDescriptor } from '@/engine/command';
import { cellPathForEdit } from '@/engine/command';
import { defaultShortcuts, matchShortcut } from '@/command/shortcut-map';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  bodyAddr,
  containerOf,
  decodeRhwpPath,
  encodeRhwpPath,
  fromRhwpPath,
  headChars,
  HF_SEC_BASE,
  HF_SEC_STRIDE,
  tailChars,
  toRhwpPath,
  type ContainerAddr,
  type ParaAddr,
} from '../../protocol/src/index.ts';
import type { MemoEntry } from './memo-ref.ts';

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
  /** An edit, undo or redo is tried now ... */
  beginEdit(): void;
  /** ... and was refused by us before it changed the document. */
  refusedCleanly(): boolean;
  /** The refused operation only lacked a wider lock: true = run it again (its lock is asked for then). */
  retryRefused(desc: OperationDescriptor): boolean;
  /** An edit failed half way, or the studio stopped accepting edits: the document must be loaded again. */
  onStuck(operation: string): void;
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

/**
 * crypto.subtle exists only in secure contexts, and participants load the editor from http://<host LAN
 * address> (also through the relay). The studio names every installed font program it loads by the
 * SHA-256 of its bytes (core/declared-font-environment.ts, core/declared-host-font-programs.ts), so there
 * the call threw, the failure was swallowed and installed faces the browser does not know by name (HY울릉도M
 * from Hancom Office's own folder) were drawn with a thin substitute on participants only. Supply SHA-256
 * digest only (pure JS, @noble/hashes); every other SubtleCrypto method stays missing and fails as before.
 */
export function installDigestOnInsecurePages(): void {
  const c = globalThis.crypto as Crypto | undefined;
  if (!c || c.subtle) return;
  const digest = async (alg: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> => {
    const name = typeof alg === 'string' ? alg : alg?.name;
    if (String(name).toUpperCase() !== 'SHA-256') throw new DOMException(`${String(name)} is not supported`, 'NotSupportedError');
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    return sha256(bytes).slice().buffer;
  };
  Object.defineProperty(c, 'subtle', { value: Object.freeze({ digest }), configurable: true });
}

/** Installed fonts listed by the desktop app (packages/desktop/src/fonts.ts, exposed by its preload). */
export interface ShellFonts {
  list(): Promise<Array<{ id: number; family: string; fullName: string; postscriptName: string; style: string }>>;
  names(id: number): Promise<Uint8Array | null>;
  file(id: number): Promise<Uint8Array | null>;
}

/**
 * Desktop app: a queryLocalFonts() built on the app's font list. Chromium offers the real one only in
 * secure contexts (participants load the editor from http://<host LAN address>) and only while the
 * window is visible, so the studio could not see installed faces it does not bundle (HY울릉도M, 휴먼명조 …).
 * Enumeration hands out small fonts with just the name tables (the studio reads every face's names);
 * a query by PostScript name hands out the whole file, as the studio uses it to draw and measure.
 */
function installShellFontAccess(api: ShellFonts): void {
  const query = async (opts?: { postscriptNames?: string[] }) => {
    const list = await api.list();
    const want = opts?.postscriptNames?.length ? new Set(opts.postscriptNames) : null;
    return list
      .filter((f) => !want || want.has(f.postscriptName))
      .map((f) => ({
        family: f.family,
        fullName: f.fullName,
        postscriptName: f.postscriptName,
        style: f.style,
        blob: async () => {
          const bytes = want ? await api.file(f.id) : await api.names(f.id);
          return new Blob(bytes ? [bytes as BlobPart] : []);
        },
      }));
  };
  Object.defineProperty(window, 'queryLocalFonts', { value: query, configurable: true, writable: true });
}

/**
 * Desktop app only: read the installed fonts once, before the studio boots (the studio stores the result,
 * as with its own "로컬 글꼴 감지", so later starts skip the scan). Without it the studio draws faces it
 * does not bundle with a regular gothic/myeongjo substitute, e.g. HY울릉도M is not bold. If the scan
 * outlasts `timeoutMs` the editor starts anyway and redraws the document when the scan is done.
 */
export async function detectInstalledFonts(fonts: ShellFonts | undefined, timeoutMs = 15_000): Promise<void> {
  if (fonts) installShellFontAccess(fonts);
  const run = (async () => {
    if (!isLocalFontAccessSupported()) return false;
    if (!getLocalFontState().loaded) await loadStoredLocalFonts();
    if (getLocalFontState().source === 'local-font-access') {
      if (fonts) void redetectIfListChanged(fonts);
      return false;
    }
    await detectLocalFonts({ force: true });
    console.info('[cowork] local fonts:', getLocalFontState().count);
    if (fonts) localStorage.setItem(FONT_LIST_KEY, await fontListSignature(fonts));
    return true;
  })().catch((err) => {
    console.warn('[cowork] local fonts not available', err);
    return false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([run.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), timeoutMs)))]);
  clearTimeout(timer);
  if (late) {
    void run.then(async (detected) => {
      if (detected) (await studioReady).bus.emit('local-fonts-changed', { source: 'cowork' });
    });
  }
}

const FONT_LIST_KEY = 'rhwp-cowork-font-list';

/** The app's font list in short (FNV-1a of the PostScript names): tells when the stored detection is out of date. */
async function fontListSignature(fonts: ShellFonts): Promise<string> {
  const list = await fonts.list();
  let h = 0x811c9dc5;
  for (const f of list) for (const c of `${f.postscriptName}\n`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return `${list.length}:${h.toString(16)}`;
}

/**
 * The stored detection may predate fonts the app reads now (installed later, or Hancom Office's own folder,
 * read since 0.6.1): detect again in the background when the app's list differs, then redraw the way the
 * studio's own "로컬 글꼴 재감지" does (that source also drops the substitutes registered before).
 */
async function redetectIfListChanged(fonts: ShellFonts): Promise<void> {
  try {
    const sig = await fontListSignature(fonts);
    if (localStorage.getItem(FONT_LIST_KEY) === sig) return;
    const before = getLocalFontRecords({ includeRegistered: true });
    const found = await detectLocalFonts({ force: true });
    localStorage.setItem(FONT_LIST_KEY, sig);
    const changedNames = changedLocalFontNames(before, getLocalFontRecords({ includeRegistered: true }));
    console.info('[cowork] local fonts changed:', getLocalFontState().count, changedNames.length);
    (await studioReady).bus.emit('local-fonts-changed', { fonts: found, changedNames, source: 'options-dialog' });
  } catch (err) {
    console.warn('[cowork] local fonts not refreshed', err);
  }
}

// ------------------------------------------------- canvas metrics while editing

/** Edits closer than this follow each other (typing, a held key): their metric passes wait for a pause. */
const METRIC_QUIET_MS = 300;
/** Longest stretch of skipped passes while edits go on (new glyphs get their measured widths). */
const METRIC_MAX_SKIP_MS = 2000;
let lastMutationAt = -Infinity;
/** Document change events so far (documentMutations). */
let mutations = 0;
/**
 * Creation times of the last two key/input events (event.timeStamp, not when they were handled:
 * a held key repeats every ~33 ms even when each repeat waits behind a slow paint), and when the
 * last one was handled.
 */
let inputAt = -Infinity;
let prevInputAt = -Infinity;
let inputSeen = -Infinity;
function noteInput(e: Event): void {
  prevInputAt = inputAt;
  inputAt = e.timeStamp;
  inputSeen = performance.now();
}
const metricStats = { run: 0, runAfterEdit: 0, skipped: 0 };
/** Canvas metric passes run and skipped since the page loaded (tests and diagnostics). */
export function canvasMetricStats(): { run: number; runAfterEdit: number; skipped: number } {
  return { ...metricStats };
}

/**
 * After every edit rhwp prepares the canvas text metrics again, and the first step
 * (HwpDocument.collectCanvasMetricRequests) walks every paragraph of the document: ~55 ms per
 * key on a 30-page report on a PC, 0.3 s and more on a tablet, so holding Backspace fell
 * seconds behind (plain rhwp-studio too). The edited page is laid out and painted without it;
 * the pass only refines the widths of newly used glyphs. While edits follow each other, a pass
 * caused by an edit is answered "nothing changed" at once (the state rhwp already handles when
 * a pass is superseded), and one real pass runs when the edits pause (a view refresh), or at
 * least every METRIC_MAX_SKIP_MS. Passes not caused by edits (opening, fonts) run as before.
 */
function coalesceCanvasMetrics(W: Any): void {
  const orig = W.prepareCanvasMetrics;
  if (typeof orig !== 'function') return;
  let running = 0; // a pass awaits fonts before its heavy step: edits meanwhile must not start another
  let skippingSince = 0;
  let trailing: ReturnType<typeof setTimeout> | undefined;
  for (const type of ['keydown', 'beforeinput', 'compositionupdate']) window.addEventListener(type, noteInput, true);
  W.prepareCanvasMetrics = function (this: Any, ...args: unknown[]) {
    if (this !== partial.wasm) return orig.apply(this, args);
    const now = performance.now();
    const fromEdit = now - lastMutationAt < 200;
    const typing = now - inputSeen < 1000 && inputAt - prevInputAt < METRIC_QUIET_MS;
    if (fromEdit && (running > 0 || typing) && (!skippingSince || now - skippingSince < METRIC_MAX_SKIP_MS)) {
      if (!skippingSince) skippingSince = now;
      metricStats.skipped++;
      clearTimeout(trailing);
      // the timer may come due while queued keys still wait behind a long paint: fire only
      // once no edit has come for METRIC_QUIET_MS
      const settle = () => {
        const quiet = performance.now() - lastMutationAt;
        if (quiet < METRIC_QUIET_MS) {
          trailing = setTimeout(settle, METRIC_QUIET_MS - quiet);
          return;
        }
        trailing = undefined;
        skippingSince = 0;
        (studio?.bus ?? partial.bus)?.emit('document-view-changed');
      };
      trailing = setTimeout(settle, METRIC_QUIET_MS);
      return Promise.resolve(false);
    }
    skippingSince = 0;
    clearTimeout(trailing);
    trailing = undefined;
    metricStats.run++;
    if (fromEdit) metricStats.runAfterEdit++;
    running++;
    const done = () => {
      running--;
    };
    const p = orig.apply(this, args) as Promise<boolean>;
    p.then(done, done);
    return p;
  };
}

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

  coalesceCanvasMetrics(W);

  const E = EventBus.prototype as Any;
  const origEmit = E.emit;
  E.emit = function (this: Any, event: string, ...args: Any[]) {
    if (event === 'document-page-invalidated' || event === 'document-changed') {
      lastMutationAt = performance.now();
      mutations++;
    }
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

  // Enter pressed while a Hangul syllable is being composed: rhwp-studio only commits the
  // syllable ("조합 확정 Enter는 줄바꿈을 추가하지 않는다"), so Windows users had to press Enter
  // twice. Like Hancom Office, commit and then break the paragraph. A key the IME forwards
  // again after compositionend (fcitx) stays suppressed by rhwp's own navigation guard.
  const origCompositionEnd = I.onCompositionEnd;
  I.onCompositionEnd = function (this: Any, ...args: unknown[]) {
    const nav = this._pendingNavAfterIME as { code?: string; key?: string; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } | null;
    const enter = nav && (nav.code || nav.key) === 'Enter' && !nav.ctrlKey && !nav.altKey && !nav.metaKey ? nav : null;
    const r = origCompositionEnd.apply(this, args);
    if (enter && this === studio?.ih && this.textarea) {
      const guard = this._imeNavigationGuard as Any;
      const replayed = guard?.replayed;
      if (guard) guard.replayed = false; // our Enter must not be taken for the forwarded key
      try {
        this.textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: Boolean(enter.shiftKey), bubbles: true, cancelable: true }),
        );
      } finally {
        if (guard) guard.replayed = replayed;
      }
    }
    return r;
  };

  // Hancom Hangul: a character format chosen on an empty paragraph without a block (Ctrl+[ / Ctrl+],
  // the font size box, ...) goes onto the paragraph itself, so the empty line's height follows the new
  // size at once. rhwp-studio only keeps it for the next typing (#4162), so the line did not move.
  const origApplyChar = I.applyCharFormat;
  I.applyCharFormat = function (this: Any, props: Record<string, unknown>) {
    if (this === studio?.ih && applyToEmptyParagraph(this, props)) return undefined;
    return origApplyChar.call(this, props);
  };
  // Repeated Ctrl+] / Ctrl+[ without a block: count from the size kept for the next typing (upstream
  // reads the character before the caret again, so the size went up by one step only).
  const origAdjustSize = I.adjustFontSize;
  I.adjustFontSize = function (this: Any, delta: number) {
    const pending = this === studio?.ih && !this.getNonEmptySelection?.() ? this.getPendingCharShape?.() : undefined;
    if (typeof pending?.fontSize === 'number') return this.applyCharFormat({ fontSize: Math.max(100, pending.fontSize + delta) });
    return origAdjustSize.call(this, delta);
  };
  // The same for Alt+Shift+N / Alt+Shift+W (자간) without a block (user report 2026-12-30).
  const origAdjustSpacing = I.adjustCharSpacing;
  I.adjustCharSpacing = function (this: Any, delta: number) {
    const pending = this === studio?.ih && !this.getNonEmptySelection?.() ? this.getPendingCharShape?.() : undefined;
    const kept = pending?.spacings?.[0];
    if (typeof kept === 'number') return this.applyCharFormat({ spacings: Array(7).fill(Math.max(-50, Math.min(50, Math.round(kept + delta)))) });
    return origAdjustSpacing.call(this, delta);
  };
  // ... and for Alt+Shift+J / Alt+Shift+K (장평).
  const origAdjustRatio = I.adjustCharRatio;
  I.adjustCharRatio = function (this: Any, delta: number) {
    const pending = this === studio?.ih && !this.getNonEmptySelection?.() ? this.getPendingCharShape?.() : undefined;
    const kept = pending?.ratios?.[0];
    if (typeof kept === 'number') return this.applyCharFormat({ ratios: Array(7).fill(Math.max(50, Math.min(200, Math.round(kept + delta)))) });
    return origAdjustRatio.call(this, delta);
  };

  installEditRecovery(hooks);
  installDialogFocus();

  const origExec = I.executeOperation;
  I.executeOperation = function (this: Any, desc: OperationDescriptor) {
    if (this !== studio?.ih) return origExec.call(this, desc);
    if (opDepth === 0 && !hooks.beforeOperation(desc, () => this.executeOperation(desc))) return undefined;
    opDepth++;
    try {
      return origExec.call(this, desc);
    } catch (err) {
      if (opDepth > 1 || !hooks.retryRefused(desc)) throw err;
      // held like an operation whose lock is still asked for: it runs again once the studio is ready
      const again = () => window.setTimeout(() => this.executeOperation(desc), 0);
      void Promise.resolve((err as Any)?.report).then(again, again);
      return undefined;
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
    if (this === studio?.dispatcher && id === 'format:char-shape' && charShapeWithoutBlock()) return { ok: true };
    if (this === studio?.dispatcher && LINE_SPACING_STEPS[id] && stepFixedLineSpacing(LINE_SPACING_STEPS[id])) return { ok: true };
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

  // 글자 모양 (Alt+L): a value its lists have no item for (밑줄 모양 15 in Hangul files) showed blank, counted as
  // changed on [설정] (rhwp collectMods: NaN), and that turned 밑줄 and 취소선 on with any other change (위 첨자).
  const CS = CharShapeDialog.prototype as Any;
  const origPopulate = CS.populateFromProps;
  CS.populateFromProps = function (this: Any, ...args: unknown[]) {
    origPopulate.apply(this, args);
    keepCharShapeValues(this);
  };

  // 문단 모양 (Alt+T): 고정 값 / 여백만 지정 / 최소 were applied as half of what was typed (20 pt became 10 pt):
  // rhwp's dialog writes the line spacing as pt x 100, the document keeps pt x 200 (as for the margins).
  const PS = ParaShapeDialog.prototype as Any;
  const origCollect = PS.collectMods;
  PS.collectMods = function (this: Any, ...args: unknown[]) {
    const mods = origCollect.apply(this, args);
    const type = this.lineSpacingTypeSelect?.value;
    if (!type || (mods.lineSpacing === undefined && mods.lineSpacingType === undefined)) return mods;
    const typed = Number.parseFloat(this.lineSpacingInput.value);
    if (type !== 'Percent') mods.lineSpacing = Math.round(Math.min(9999, Math.max(0, typed || 0)) * LINE_SPACING_RAW_PER_PT);
    else if (mods.lineSpacing === undefined) mods.lineSpacing = Math.round(typed) || 160; // the same number in another unit
    return mods;
  };

  const H = HwpDocument.prototype as Any;
  const origHasClip = H.hasInternalClipboard;
  if (typeof origHasClip === 'function') {
    H.hasInternalClipboard = function (this: Any, ...args: unknown[]) {
      return hooks.allowInternalClipboard() ? origHasClip.apply(this, args) : false;
    };
  }
}

/**
 * rhwp-studio stops accepting edits for good when one fails and it cannot prove the document intact
 * ("편집 상태를 확인할 수 없습니다. 문서를 다시 열어 주세요.", core/command-error.ts): every later key, Enter and undo then
 * does nothing, without a word. In a shared document a refused edit is ordinary (someone else's
 * paragraph, a missing document lock), so (user report 2026-12-30: "혼자 편집하는데 더 이상 편집이 안 됨"):
 *  - refused before anything changed, or taken back by its own snapshot: the stop is lifted at once;
 *  - anything else: hooks.onStuck loads the document again from the host, which starts a new session there.
 * A refused undo / redo also keeps its history entry (upstream drops it).
 */
function installEditRecovery(hooks: StudioHooks): void {
  const I = InputHandler.prototype as Any;
  let depth = 0;
  /** The failure being reported was handled here: the studio's own notice would only confuse. */
  let quiet = false;

  const origConfigure = I.configureCommandErrors;
  I.configureCommandErrors = function (this: Any, options: Any) {
    return origConfigure.call(this, {
      ...options,
      publish: (payload: Any) => {
        if (payload?.recovery === 'succeeded' && !quiet) return options.publish(payload);
        console.warn(`[cowork] edit not done: ${payload?.operation} (${payload?.code})`);
      },
    });
  };

  const origBoundary = I.withCommandErrorBoundary;
  I.withCommandErrorBoundary = function (this: Any, operation: string, run: () => void) {
    if (this !== studio?.ih || depth > 0) return origBoundary.call(this, operation, run);
    depth++;
    hooks.beginEdit();
    if (this.history) this.history.lastFailureRecovery = 'unknown';
    try {
      return origBoundary.call(this, operation, run);
    } catch (err) {
      const report = (err as Any)?.report as Promise<Any> | undefined;
      const trap = (err as Any)?.cause instanceof WebAssembly.RuntimeError;
      const back = this.history?.lastFailureRecovery;
      const intact = !trap && (hooks.refusedCleanly() || back === 'rejected' || back === 'restored');
      quiet = hooks.refusedCleanly();
      void report?.then((r) => {
        quiet = false;
        if (r.recovery === 'succeeded') return;
        const errors = this.commandErrors as Any;
        if (intact && errors) {
          if (errors.blockedSession === r.documentSessionId) errors.blockedSession = null;
        } else hooks.onStuck(operation);
      });
      throw err;
    } finally {
      depth--;
    }
  };

  const H = CommandHistory.prototype as Any;
  for (const [name, stack] of [['undo', 'undoStack'], ['redo', 'redoStack']] as const) {
    const orig = H[name];
    H[name] = function (this: Any, wasm: Any) {
      const top = this[stack]?.[this[stack].length - 1];
      if (!top || this !== studio?.ih.history) return orig.call(this, wasm);
      // upstream frees a failed entry's resources right away: wait until it is clear that it goes
      let freed = false;
      const own = typeof top.discard === 'function';
      if (own) top.discard = () => (freed = true);
      try {
        return orig.call(this, wasm);
      } catch (err) {
        if (hooks.refusedCleanly()) {
          freed = false;
          if (this[stack][this[stack].length - 1] !== top) this[stack].push(top);
        }
        throw err;
      } finally {
        if (own) delete top.discard;
        if (freed) top.discard(wasm);
      }
    };
  }
}

/**
 * 글자 모양 (Alt+L) without a block (user report 2026-12-30): rhwp-studio's command ends without a dialog when
 * nothing is selected. As in Hangul, the dialog opens with the format the next typing will get, and [설정]
 * goes the way of the toolbar and the shortcuts (kept for the next typing; an empty paragraph, a cell block
 * or a header/footer block takes it at once). False = a block in the body: rhwp's own command.
 */
function charShapeWithoutBlock(): boolean {
  const s = studio;
  if (!s || s.ih.getNonEmptySelection?.()) return false;
  const ih = s.ih;
  const dialog = new CharShapeDialog(s.wasm, s.bus) as Any;
  dialog.onApply = (mods: Record<string, unknown>) => {
    // as rhwp's command: the document takes font ids only
    if (mods.fontName) {
      const fontId = s.wasm.findOrCreateFontId(mods.fontName);
      if (fontId >= 0) mods.fontId = fontId;
      delete mods.fontName;
    }
    ih.applyCharFormat(mods);
  };
  dialog.onClose = () => ih.focus();
  dialog.show({ ...ih.getCharProperties(), ...ih.getPendingCharShape?.() });
  return true;
}

/** Alt+Shift+Z / Alt+Shift+A (줄 간격 늘리기 / 줄이기). */
const LINE_SPACING_STEPS: Record<string, number> = { 'format:line-spacing-increase': 1, 'format:line-spacing-decrease': -1 };
/** Line spacing in points (고정 값 ...) as the document keeps it. */
const LINE_SPACING_RAW_PER_PT = 200;

/**
 * One step of line spacing where it is not a percentage: rhwp's commands took the points for a percentage
 * (20 pt became 23 %, the lines fell onto each other). The kind stays and the value changes by 1 pt.
 * False = a percentage: rhwp's own command (10 % a step).
 */
function stepFixedLineSpacing(dir: number): boolean {
  const ih = studio?.ih;
  const p = ih?.getParaProperties?.();
  const type = p?.lineSpacingType;
  if (!type || type === 'Percent') return false;
  const pt = (Number(p.lineSpacing ?? 0) * 72) / 96; // getParaProperties gives px at 96 dpi
  const next = Math.max(type === 'SpaceOnly' ? 0 : 1, Math.round(pt * 10) / 10 + dir);
  ih.applyParaFormat({ lineSpacing: Math.round(next * LINE_SPACING_RAW_PER_PT), lineSpacingType: type });
  return true;
}

/**
 * The studio's command for a shortcut, by physical key (`key`: the key's own character); null = none.
 * The studio itself compares the typed character, which is a jamo or "Process" with the Korean IME.
 */
export function shortcutCommand(e: KeyboardEvent, key: string): string | null {
  return matchShortcut({ key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey } as KeyboardEvent, defaultShortcuts);
}

/**
 * Header / footer / footnote editing passes only undo, redo, goto and select all, and an F5 cell block is
 * given up before any shortcut runs, though the format commands work in all of them (from the toolbar).
 */
export function formatShortcutsHeldBack(): boolean {
  const cur = studio?.ih.cursor as Any;
  if (!cur || cur.isProtectedCellSelectionMode?.()) return false;
  return Boolean(cur.isInHeaderFooter?.() || cur.isInFootnote?.() || cur.isInCellSelectionMode?.());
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
export { HF_SEC_BASE };

export function hfAddr(sec: number, isHeader: boolean, applyTo: number, para: number): ParaAddr {
  return { sec: HF_SEC_BASE + sec * HF_SEC_STRIDE + (isHeader ? 0 : 500) + applyTo, path: [], para };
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

/**
 * The command undo (or redo) would run next puts back whole paragraphs kept as a fragment (undo of
 * overtyping in 수정 mode, of characters deleted in a hyperlink or at a memo): a document-wide edit,
 * unlike the other undos of typing.
 */
export function historyTopRestoresParagraphs(which: 'undo' | 'redo'): boolean {
  const h = studio?.ih.history as Any;
  const top = which === 'undo' ? h?.peekUndoTop?.() : h?.peekRedoTop?.();
  return which === 'undo' && Boolean(top && ((top.fragmentIds?.length ?? 0) > 0 || (top.fragmentId ?? null) !== null));
}

/** 'ready', or 'blocked' / 'recovering' while the studio accepts no edits (installEditRecovery). */
export function editorState(): string {
  return String(studio?.ih.getCommandErrorState?.()?.status ?? 'ready');
}

/** Line spacing of the caret's paragraph: kind and value (% or px), for tests. */
export function lineSpacingAtCaret(): { type: string; value: number } | null {
  const p = studio?.ih.getParaProperties?.();
  return p ? { type: String(p.lineSpacingType ?? 'Percent'), value: Number(p.lineSpacing ?? 0) } : null;
}

/** Commit the Hangul syllable being composed (its text is recorded like any typing). */
export function commitComposition(): void {
  const ta = textarea();
  if (!ta || !studio?.ih.isComposing || document.activeElement !== ta) return;
  ta.blur();
  ta.focus({ preventScroll: true });
}

/** Where the user is in the document, to come back to after it was loaded again. */
export interface ViewState {
  addr: ParaAddr | null;
  offset: number;
  top: number;
  left: number;
  focused: boolean;
}

export function viewState(): ViewState | null {
  if (!studio) return null;
  const box = viewScroll();
  const cur = studio.ih.cursor as Any;
  // header / footer / footnote editing ends with the load: only the screen comes back
  const body = !cur?.isInHeaderFooter?.() && !cur?.isInFootnote?.();
  let addr: ParaAddr | null = null;
  let offset = 0;
  try {
    const pos = studio.ih.getCursorPosition() as DocumentPosition;
    if (body) addr = positionToAddr(pos);
    offset = pos.charOffset;
  } catch {
    /* no caret */
  }
  return { addr, offset, top: box?.top ?? 0, left: box?.left ?? 0, focused: document.activeElement === textarea() };
}

export function restoreViewState(v: ViewState): void {
  const doc = mainDoc();
  if (!studio || !doc) return;
  const ih = studio.ih;
  try {
    if (v.addr) {
      const last = paraCount(doc, containerOf(v.addr)) - 1;
      if (last < 0) return;
      const addr = { ...v.addr, para: Math.min(v.addr.para, last) };
      const offset = Math.min(v.offset, paraLength(doc, addr));
      ih.cursor.moveTo({ ...addrToPosition(addr, ih.getCursorPosition()), charOffset: offset });
      ih.active = true;
      ih.updateCaret?.();
    }
  } catch (err) {
    console.warn('[cowork] caret not restored', err); // its table is gone, for example
  }
  setViewScroll(v.top, v.left);
  if (v.focused) textarea()?.focus({ preventScroll: true });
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

/**
 * The paragraphs of a footnote / endnote, which op-catalog addresses like a table cell ('footnote':
 * `path: [{ para, ctrl, cell: 0 }]`) but rhwp's cell APIs refuse ("…가 표/글상자/그림 캡션이 아닙니다"):
 * read through getFootnoteInfo instead. Null when the path is not a note of the body.
 */
function noteTexts(doc: Any, c: ContainerAddr): string[] | null {
  const step = c.path.length === 1 ? c.path[0] : undefined;
  if (!step || step.cell !== 0) return null;
  try {
    // rhwp escapes only \ and " in these texts: a tab or line break would break the JSON
    const raw = String(doc.getFootnoteInfo(c.sec, step.para, step.ctrl)).replace(
      /[\u0000-\u001f]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    const info = JSON.parse(raw);
    return info?.ok && Array.isArray(info.texts) ? info.texts.map((t: unknown) => String(t)) : null;
  } catch {
    return null;
  }
}

/** Tests: the paragraphs of every footnote / endnote in the body, in document order. */
export function bodyNoteTexts(): string[][] {
  const doc = mainDoc();
  if (!doc) return [];
  let ctrls: Array<{ list?: number; para?: number; controlIndex?: number }>;
  try {
    ctrls = JSON.parse(String(doc.getControls()));
  } catch {
    return [];
  }
  const out: string[][] = [];
  for (const c of ctrls) {
    if (c.list !== 0 || typeof c.para !== 'number' || typeof c.controlIndex !== 'number') continue;
    for (let sec = 0; sec < Number(doc.getSectionCount()); sec++) {
      const texts = noteTexts(doc, { sec, path: [{ para: c.para, ctrl: c.controlIndex, cell: 0 }] });
      if (texts) out.push(texts);
    }
  }
  return out;
}

/** A cell API call, or `note(texts)` when the container is a footnote (typing in footnotes, 2026-12-22). */
function cellOrNote<T>(doc: Any, c: ContainerAddr, cell: () => T, note: (texts: string[]) => T): T {
  try {
    return cell();
  } catch (err) {
    const texts = noteTexts(doc, c);
    if (texts) return note(texts);
    throw err;
  }
}

export function paraCount(doc: Any, c: ContainerAddr): number {
  if (c.sec >= HF_SEC_BASE) return -1; // not measured
  if (c.path.length === 0) return Number(doc.getParagraphCount(c.sec));
  const [sec, ppi, path] = pathArgs({ ...c, para: 0 });
  return cellOrNote(doc, c, () => Number(doc.getCellParagraphCountByPath(sec, ppi, path)), (texts) => texts.length);
}

export function paraLength(doc: Any, a: ParaAddr): number {
  if (isHfAddr(a)) return -1;
  if (a.path.length === 0) return Number(doc.getParagraphLength(a.sec, a.para));
  const [sec, ppi, path] = pathArgs(a);
  return cellOrNote(doc, a, () => Number(doc.getCellParagraphLengthByPath(sec, ppi, path)), (texts) => {
    const t = texts[a.para];
    if (t === undefined) throw new Error(`no paragraph ${a.para} in the note`);
    return [...t].length; // rhwp counts characters (Rust chars), as getParagraphLength
  });
}

export function paraText(doc: Any, a: ParaAddr): string {
  const len = paraLength(doc, a);
  if (len <= 0) return '';
  if (a.path.length === 0) return textOf(doc.getTextRange(a.sec, a.para, 0, len));
  const [sec, ppi, path] = pathArgs(a);
  return cellOrNote(doc, a, () => textOf(doc.getTextInCellByPath(sec, ppi, path, 0, len)), (texts) => texts[a.para] ?? '');
}

/** The text of paragraph `a` now, or null when it cannot be read (gone, header / footer). */
export function paraTextAt(a: ParaAddr): string | null {
  const doc = mainDoc();
  if (!doc || isHfAddr(a)) return null;
  try {
    return paraText(doc, a);
  } catch {
    return null;
  }
}

/** Grows whenever the document changes (local or remote edits): texts read since are stale. */
export function documentMutations(): number {
  return mutations;
}

/**
 * Texts of the open document's paragraphs, for the host's word dictionary and the document's phrases
 * (docs/autocomplete.md 9, 15): body paragraphs of every section and the paragraphs of tables in them
 * (not nested deeper, not headers, footers or footnotes). Read only; stops quietly when the document
 * changes under it.
 */
export function* documentTexts(): Generator<string> {
  const doc = mainDoc();
  if (!doc) return;
  const sections = Number(doc.getSectionCount?.() ?? 0);
  for (let sec = 0; sec < sections; sec++) {
    const n = paraCount(doc, { sec, path: [] });
    for (let para = 0; para < n; para++) {
      const a = bodyAddr(sec, para);
      let text: string;
      try {
        text = paraText(doc, a);
      } catch {
        return;
      }
      if (text.trim()) yield text;
      const ctrls = ctrlPositions(doc, a) ?? [];
      for (let ctrl = 0; ctrl < ctrls.length; ctrl++) {
        const cells = tableCellCount(doc, a, ctrl);
        for (let cell = 0; cell < cells; cell++) {
          const c = { sec, path: [{ para, ctrl, cell }] };
          try {
            const m = paraCount(doc, c);
            for (let p = 0; p < m; p++) {
              const t = paraText(doc, { ...c, para: p });
              if (t.trim()) yield t;
            }
          } catch {
            /* a cell that cannot be read */
          }
        }
      }
    }
  }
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

/** Where the caret is and the text around it, for autocomplete. */
export interface CaretContext {
  addr: ParaAddr;
  /** Caret offset in the paragraph (code points). */
  offset: number;
  /** The caret paragraph's text (to notice later changes). */
  para: string;
  /** Text before / after the caret, neighbouring paragraphs of the same container joined with "\n". */
  prefix: string;
  suffix: string;
}

/**
 * The caret's context when plain text may be suggested there: the editor has focus, nothing is
 * being composed or selected, insert (not overwrite) mode, a body / cell / text box paragraph.
 * Null otherwise (headers, footers, footnotes, forms, selected objects).
 */
export function caretContext(maxBefore: number, maxAfter: number): CaretContext | null {
  if (!studio) return null;
  const ih = studio.ih;
  const cur = ih.cursor as Any;
  const ta = textarea();
  if (!ta || document.activeElement !== ta || ta.readOnly) return null;
  if (ih.isComposing || ih.insertMode === false || ih.isFormMode?.()) return null;
  if (cur?.isInHeaderFooter?.() || cur?.isInFootnote?.() || cur?.hasSelection?.()) return null;
  if (ih.isInTableObjectSelection?.() || ih.isInPictureObjectSelection?.()) return null;
  const doc = mainDoc();
  if (!doc) return null;
  try {
    const pos = ih.getCursorPosition() as DocumentPosition;
    const addr = positionToAddr(pos);
    const para = paraText(doc, addr);
    const chars = [...para];
    const offset = pos.charOffset;
    if (!(offset >= 0 && offset <= chars.length)) return null;
    let prefix = chars.slice(0, offset).join('');
    let suffix = chars.slice(offset).join('');
    for (let p = addr.para - 1; p >= 0 && prefix.length < maxBefore; p--) prefix = paraText(doc, { ...addr, para: p }) + '\n' + prefix;
    const n = paraCount(doc, containerOf(addr));
    for (let p = addr.para + 1; p < n && suffix.length < maxAfter; p++) suffix += '\n' + paraText(doc, { ...addr, para: p });
    return { addr, offset, para, prefix: tailChars(prefix, maxBefore), suffix: headChars(suffix, maxAfter) };
  } catch {
    return null;
  }
}

// ------------------------------------------------------- format copy (Alt+C)
// "모양 복사" like Hangul (docs/모양-복사-계획.md): upstream copies silently and forgets the format after
// one paste; format-copy.ts keeps it and asks what to copy. These use InputHandler internals
// (copyFormatAtCursor, formatCopyState, performFormatPaste; docs/rhwp-internals.md).

/** Where an empty caret paragraph lives: a body paragraph or a cell paragraph (by cell path). */
type EmptyPara = { pos: DocumentPosition; sec: number; para: number; path?: string };

/** The caret paragraph when it has no characters and no block is selected (body or cell), else null. */
function emptyCaretParagraph(ih: Any): EmptyPara | null {
  const cur = ih.cursor;
  if (!cur || cur.isInHeaderFooter?.() || cur.isInFootnote?.()) return null;
  if (ih.getSelectedCellBlock?.() || ih.getNonEmptySelection?.()) return null;
  const wasm = studio!.wasm;
  const pos = cur.getPosition() as DocumentPosition;
  if (pos.parentParaIndex !== undefined) {
    const path = JSON.stringify(cellPathForEdit(pos));
    return wasm.getCellParagraphLengthByPath(pos.sectionIndex, pos.parentParaIndex, path) === 0
      ? { pos, sec: pos.sectionIndex, para: pos.parentParaIndex, path }
      : null;
  }
  return wasm.getParagraphLength(pos.sectionIndex, pos.paragraphIndex) === 0 ? { pos, sec: pos.sectionIndex, para: pos.paragraphIndex } : null;
}

/**
 * A character format applied to an empty paragraph: the engine changes its paragraph-end shape
 * (range 0..0 means the whole paragraph when it has no text) and lays the line out again. Undo
 * and redo put the shape id back. Typed `applyCharFormat` so locks and the undo policy treat it like
 * upstream's format command (gates.ts PARA_COMMANDS).
 */
class EmptyParagraphCharFormat {
  readonly type = 'applyCharFormat';
  readonly timestamp = Date.now();
  private readonly at: EmptyPara;
  private readonly props: Record<string, unknown>;
  private before = -1;
  private after = -1;

  constructor(at: EmptyPara, props: Record<string, unknown>) {
    this.at = at;
    this.props = props;
  }

  private shapeId(wasm: Any): number {
    const { sec, para, path } = this.at;
    const p = path === undefined ? wasm.getCharPropertiesAt(sec, para, 0) : wasm.getCellCharPropertiesAtByPath(sec, para, path, 0);
    return Number(p?.charShapeId ?? -1);
  }

  private setShape(wasm: Any, id: number): void {
    const { sec, para, path } = this.at;
    if (path === undefined) wasm.setCharShapeId(sec, para, 0, 0, id);
    else wasm.runInBatch(() => wasm.setCharShapeIdInCellByPath(sec, para, path, 0, 0, id));
  }

  execute(wasm: Any): DocumentPosition {
    if (this.after >= 0) {
      this.setShape(wasm, this.after);
      return { ...this.at.pos };
    }
    const { sec, para, path } = this.at;
    this.before = this.shapeId(wasm);
    const json = JSON.stringify(this.props);
    if (path === undefined) wasm.applyCharFormat(sec, para, 0, 0, json);
    else wasm.runInBatch(() => wasm.applyCharFormatInCellByPath(sec, para, path, 0, 0, json));
    this.after = this.shapeId(wasm);
    return { ...this.at.pos };
  }

  undo(wasm: Any): DocumentPosition {
    if (this.before >= 0) this.setShape(wasm, this.before);
    return { ...this.at.pos };
  }

  mergeWith(): null {
    return null;
  }

  isNoOp(): boolean {
    return this.before === this.after;
  }
}

/** Apply `props` to the empty caret paragraph as one undoable edit; false when the caret is not in one. */
function applyToEmptyParagraph(ih: Any, props: Record<string, unknown>): boolean {
  let at: EmptyPara | null;
  try {
    at = emptyCaretParagraph(ih);
  } catch {
    return false;
  }
  if (!at) return false;
  ih.pendingCharShape = null; // the paragraph itself now carries the format typing will inherit
  ih.pendingCharShapeAnchor = null;
  ih.executeOperation({ kind: 'command', command: new EmptyParagraphCharFormat(at, props) });
  return true;
}

/** rhwp's modal dialog base, for dialogs of our own (format-copy.ts). */
export { ModalDialog };

/** A copied format: character / paragraph properties, and the cell's when copied in a table cell. */
export interface CopiedFormat {
  charProps: Record<string, unknown>;
  paraProps: Record<string, unknown>;
  cellProps?: Record<string, unknown>;
}

const cloneFormat = (f: CopiedFormat): CopiedFormat => JSON.parse(JSON.stringify(f)) as CopiedFormat;

/** The format at the caret (all of it; the caller keeps what was chosen), or null. */
export function formatAtCaret(): CopiedFormat | null {
  const ih = studio?.ih as Any;
  if (!ih?.copyFormatAtCursor) return null;
  try {
    ih.copyFormatAtCursor();
    const f = ih.formatCopyState as CopiedFormat | null;
    return f ? cloneFormat(f) : null;
  } catch {
    return null;
  }
}

/** What upstream knows as copied (its paste command and menu state read it). */
export function setCopiedFormat(f: CopiedFormat | null): void {
  const ih = studio?.ih as Any;
  if (ih) ih.formatCopyState = f ? cloneFormat(f) : null;
}

/**
 * Apply `f` to the block (text block: character / paragraph properties; F5 cell block: cell
 * properties) through upstream's paste path (executeOperation: locks, capture, undo). The format
 * stays copied afterwards. False when nothing was applied.
 */
export function applyCopiedFormat(f: CopiedFormat): boolean {
  const ih = studio?.ih as Any;
  if (!ih?.performFormatPaste) return false;
  ih.formatCopyState = cloneFormat(f);
  try {
    ih.performFormatPaste();
    return ih.formatCopyState === null; // upstream forgets it once applied
  } finally {
    ih.formatCopyState = cloneFormat(f);
  }
}

/** The kind of block selected: text, an F5 cell block, or none. */
export function blockKind(): 'text' | 'cells' | null {
  const cur = (studio?.ih as Any)?.cursor;
  if (!cur) return null;
  if (cur.isInCellSelectionMode?.()) return 'cells';
  return cur.hasSelection?.() ? 'text' : null;
}

/** The caret is in a table cell. */
export function caretInCell(): boolean {
  try {
    return (studio?.ih as Any)?.cursor?.getPosition?.().parentParaIndex !== undefined;
  } catch {
    return false;
  }
}

/** Character properties of a body paragraph at `off` (diagnostics; cells use a mutating getter). */
export function bodyCharProps(a: ParaAddr, off: number): Record<string, unknown> | null {
  const doc = mainDoc();
  if (!doc || a.path.length || isHfAddr(a)) return null;
  try {
    return parseMaybe(doc.getCharPropertiesAt(a.sec, a.para, off));
  } catch {
    return null;
  }
}

/** Character properties at `off` of a body or table-cell paragraph (tests; the cell getter is upstream's own). */
export function charPropsAt(a: ParaAddr, off: number): Record<string, unknown> | null {
  if (!a.path.length) return bodyCharProps(a, off);
  const doc = mainDoc();
  if (!doc || isHfAddr(a)) return null;
  try {
    const [sec, ppi, path] = pathArgs(a);
    return parseMaybe(doc.getCellCharPropertiesAtByPath(sec, ppi, path, off));
  } catch {
    return null;
  }
}

/** The caret as a box in #scroll-content pixels (scrolls with the pages), or null. */
export function caretScreenRect(): { left: number; top: number; height: number } | null {
  const r = (studio?.ih.cursor as Any)?.getRect?.() as { pageIndex: number; x: number; y: number; height: number } | null;
  if (!r) return null;
  const b = pageRectToScreen({ pageIndex: r.pageIndex, x: r.x, y: r.y, width: 0, height: r.height } as SelectionRect);
  return b ? { left: b.left, top: b.top, height: b.height } : null;
}

/**
 * Type `text` at the caret through the editor's own (non-IME) input path: one InsertTextCommand,
 * so it is gated by paragraph locks, recorded for the other editors, takes the caret's character
 * format and is undone in one step. False when the editor is not focused or read-only.
 */
export function insertAtCaret(text: string): boolean {
  const ta = textarea();
  if (!studio || !ta || !text || document.activeElement !== ta || ta.readOnly || studio.ih.isComposing) return false;
  // rhwp drops an input equal to the syllable just composed (a ghost event after compositionend)
  (studio.ih as Any)._lastComposedText = '';
  ta.value = text;
  ta.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
  return true;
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
  if (cur?.headerFooterMode && cur.headerFooterMode !== 'none') {
    // hf paragraphs only move with hf edits, and with their section when sections are split or merged
    const a = map(hfAddr(cur.hfSectionIdx, cur.headerFooterMode === 'header', cur.hfApplyTo, cur.hfParaIdx));
    if (a && isHfAddr(a)) cur.hfSectionIdx = Math.floor((a.sec - HF_SEC_BASE) / HF_SEC_STRIDE);
    return;
  }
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

export function pageCount(): number {
  try {
    return studio ? Number(studio.wasm.pageCount) || 0 : 0;
  } catch {
    return 0;
  }
}

/** Every page's section and size (px at zoom 1), for tests. */
export function pageSizes(): Array<{ sec: number; w: number; h: number }> {
  const doc = mainDoc();
  const out: Array<{ sec: number; w: number; h: number }> = [];
  for (let p = 0; p < pageCount(); p++) {
    const i = parseMaybe(doc?.getPageInfo(p));
    out.push({ sec: Number(i?.sectionIndex ?? -1), w: Number(i?.width), h: Number(i?.height) });
  }
  return out;
}

/** Body position as a comparable number (section-major). */
const bodyKey = (sec: number, para: number) => sec * 1e7 + para;

/**
 * Body paragraphs that can appear on the visible pages (one page of margin on each side), as
 * section-major keys, or null when unknown. Overlays use it to skip rhwp geometry queries for
 * off-screen paragraphs: getSelectionRects costs milliseconds each on large documents.
 */
export function visibleBodyWindow(): { from: number; to: number } | null {
  if (!studio) return null;
  try {
    const vm = studio.canvas.getViewportManager();
    const size = vm.getViewportSize();
    const pages: number[] = studio.canvas.getVirtualScroll().getVisiblePages(vm.getScrollY(), size.height, vm.getScrollX?.() ?? 0, size.width);
    if (!pages.length) return null;
    const w = studio.wasm;
    const first = Math.max(0, Math.min(...pages) - 1);
    const last = Math.max(...pages) + 2; // first paragraph of the page after the margin page
    const a = w.getPositionOfPage(first);
    if (!a?.ok) return null;
    // past the last page rhwp throws instead of answering ok:false: near the end of a document the
    // window was lost and every paragraph measured (tens of seconds per key in a 2000-paragraph document)
    const b = last < pageCount() ? w.getPositionOfPage(last) : null;
    return { from: bodyKey(a.sec ?? 0, a.para ?? 0), to: b?.ok ? bodyKey(b.sec ?? 0, b.para ?? 0) : Infinity };
  } catch {
    return null;
  }
}

/**
 * Vertical positions (scroll-content pixels) of body paragraphs, for the change strip next to
 * the scroll bar; null in the horizontal page view or before a layout. Each page's first
 * paragraph is read once (getPositionOfPage); paragraphs are placed between their page's first
 * paragraph and the next page's by index, and the first `precise` ones are measured exactly
 * (getCursorRect costs milliseconds on large documents, so it is rationed).
 */
export function bodyParaOffsets(
  paras: ReadonlyArray<{ sec: number; para: number }>,
  precise: number,
): { total: number; y: Array<number | null> } | null {
  if (!studio) return null;
  try {
    const vs = studio.canvas.getVirtualScroll();
    if (vs.isHorizontalMode?.()) return null;
    const total = Number(vs.getTotalHeight()) || 0;
    const pages = pageCount();
    if (!total || !pages) return null;
    const zoom = studio.canvas.getViewportManager().getZoom();
    const w = studio.wasm;
    const starts: number[] = [];
    for (let p = 0; p < pages; p++) {
      const r = w.getPositionOfPage(p);
      starts.push(r?.ok ? bodyKey(r.sec ?? 0, r.para ?? 0) : (starts[p - 1] ?? 0));
    }
    let budget = precise;
    const y = paras.map(({ sec, para }) => {
      if (budget > 0) {
        budget--;
        try {
          const r = w.getCursorRect(sec, para, 0);
          if (r && Number.isFinite(r.y) && r.pageIndex >= 0 && r.pageIndex < pages) return vs.getPageOffset(r.pageIndex) + r.y * zoom;
        } catch {
          /* estimate below */
        }
      }
      const key = bodyKey(sec, para);
      let lo = 0;
      let hi = pages - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= key) lo = mid;
        else hi = mid - 1;
      }
      const from = starts[lo]!;
      const next = starts.slice(lo + 1).find((k) => k > from);
      // only within one section: keys of different sections are not comparable by distance
      const frac = next !== undefined && Math.floor(next / 1e7) === Math.floor(from / 1e7) && key >= from ? Math.min(0.95, (key - from) / (next - from)) : 0;
      return vs.getPageOffset(lo) + frac * vs.getPageHeight(lo);
    });
    return { total, y };
  } catch {
    return null;
  }
}

/** Key of the body paragraph that holds (or anchors) an address; null for headers/footers. */
export function bodyKeyOf(a: ParaAddr): number | null {
  if (isHfAddr(a)) return null;
  return bodyKey(a.sec, a.path.length ? a.path[0]!.para : a.para);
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

/** Current zoom of the editor view (1 = 100 %). */
export function viewZoom(): number {
  return studio ? Number(studio.canvas.getViewportManager().getZoom()) || 1 : 1;
}

/** `cb` runs whenever the zoom changes (also during a smooth zoom). */
export function onZoomChange(cb: (zoom: number) => void): void {
  getStudio().bus.on('zoom-changed', () => cb(viewZoom()));
}

/**
 * Presenter mode: the spot at the centre of the editor's screen as page index + position in the page
 * at zoom 1 (rhwp's document coordinates are the scroll container's: page offset + y × zoom).
 */
export function viewSpot(): { page: number; x: number; y: number } | null {
  const box = document.getElementById('scroll-container');
  if (!studio || !box || !pageCount()) return null;
  try {
    const vs = studio.canvas.getVirtualScroll();
    const zoom = Number(studio.canvas.getViewportManager().getZoom()) || 1;
    const cx = box.scrollLeft + box.clientWidth / 2;
    const cy = box.scrollTop + box.clientHeight / 2;
    const page = Number(vs.getPageAtPoint(cx, cy)) || 0;
    const left = vs.getPageLeftResolved(page, box.scrollWidth);
    return { page, x: Math.round(((cx - left) / zoom) * 10) / 10, y: Math.round(((cy - vs.getPageOffset(page)) / zoom) * 10) / 10 };
  } catch {
    return null;
  }
}

/**
 * Presenter mode: the scroll position (scrollTop / scrollLeft of the editor) that brings `spot` to the
 * centre of this PC's screen at its own zoom, clamped; null before a layout.
 */
export function scrollForSpot(spot: { page: number; x: number; y: number }): { top: number; left: number } | null {
  const box = document.getElementById('scroll-container');
  const pages = pageCount();
  if (!studio || !box || !pages) return null;
  try {
    const vs = studio.canvas.getVirtualScroll();
    const zoom = Number(studio.canvas.getViewportManager().getZoom()) || 1;
    const page = Math.min(Math.max(0, spot.page), pages - 1);
    const top = vs.getPageOffset(page) + spot.y * zoom - box.clientHeight / 2;
    const left = vs.getPageLeftResolved(page, box.scrollWidth) + spot.x * zoom - box.clientWidth / 2;
    const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(0, v), Math.max(0, max)));
    return { top: clamp(top, box.scrollHeight - box.clientHeight), left: clamp(left, box.scrollWidth - box.clientWidth) };
  } catch {
    return null;
  }
}

/** The editor's scroll position and screen height (presenter mode glides from here). */
export function viewScroll(): { top: number; left: number; height: number } | null {
  const box = document.getElementById('scroll-container');
  return box ? { top: box.scrollTop, left: box.scrollLeft, height: box.clientHeight } : null;
}

/** Scroll the editor through rhwp's viewport (it keeps its own copy of the position). */
export function setViewScroll(top: number, left: number): void {
  if (!studio) return;
  const vm = studio.canvas.getViewportManager();
  vm.setScrollTop(top);
  vm.setScrollLeft(left);
}

/** `cb` runs when the editor's screen may show another part of the document (scroll, zoom, window size). */
export function onViewMove(cb: () => void): void {
  const s = getStudio();
  for (const ev of ['zoom-changed', 'document-view-changed']) s.bus.on(ev, cb);
  document.getElementById('scroll-container')?.addEventListener('scroll', cb, { passive: true });
  window.addEventListener('resize', cb);
}

export function onCaretMove(cb: () => void): void {
  const s = getStudio();
  for (const ev of ['cursor-rect-updated', 'cursor-para-changed', 'table-object-selection-changed', 'picture-object-selection-changed', 'headerFooterModeChanged', 'footnoteModeChanged']) {
    s.bus.on(ev, cb);
  }
}

/**
 * Hide rhwp-studio's menu items and toolbar buttons of these commands (`data-cmd`). A style rule, so
 * items rhwp builds later (dropdowns, re-rendered toolbars) stay hidden too.
 */
export function hideCommands(ids: readonly string[]): void {
  const style = document.createElement('style');
  style.textContent = ids.map((id) => `[data-cmd="${id}"]`).join(',\n') + ' { display: none !important; }';
  document.head.appendChild(style);
}

/**
 * Show another shortcut for a command (Hangul's keys where rhwp chose others). The key itself is taken in
 * hwp-keymap.ts. Changes the registry entry (context menu, command palette read it when they open) and the
 * menu item and toolbar tooltip rhwp already built (index.html and syncMenuShortcutLabels run once).
 */
export function relabelShortcut(id: string, from: string, to: string): void {
  void studioReady.then((s) => {
    const def = s.dispatcher?.registry?.get?.(id);
    if (def && def.shortcutLabel === from) def.shortcutLabel = to;
    for (const el of document.querySelectorAll<HTMLElement>(`[data-cmd="${id}"]`)) {
      const label = el.querySelector<HTMLElement>('.md-shortcut');
      if (label?.textContent?.includes(from)) label.textContent = label.textContent.replace(from, to);
      if (el.title.includes(from)) el.title = el.title.replace(from, to);
    }
  });
}

/** A drop-down item of rhwp's menu bar (index.html markup) running command `cmd`. */
function menuItem(cmd: string, text: string, shortcut?: string): HTMLElement {
  const item = document.createElement('div');
  item.className = 'md-item disabled';
  item.dataset.cmd = cmd;
  const icon = document.createElement('span');
  icon.className = 'md-icon';
  const label = document.createElement('span');
  label.className = 'md-label';
  label.textContent = text;
  item.append(icon, label);
  if (shortcut) {
    const keys = document.createElement('span');
    keys.className = 'md-shortcut';
    keys.textContent = shortcut;
    item.append(keys);
  }
  return item;
}

/**
 * A top-level menu of ours in rhwp's menu bar (e.g. 양식), before the menu `before` ('tool' = 도구). Call it
 * before the studio boots: rhwp's MenuBar binds the menu titles once, when it is built (ui/menu-bar.ts), and
 * then opens, enables and dispatches these items like its own. Items name rhwp's commands (their shortcut label
 * comes from rhwp's registry) or ours, registered later with addMenuCommand.
 */
export function addTopMenu(def: { id: string; label: string; before: string; items: Array<{ cmd: string; label: string }> }): void {
  const bar = document.getElementById('menu-bar');
  if (!bar || bar.querySelector(`.menu-item[data-menu="${def.id}"]`)) return;
  const menu = document.createElement('div');
  menu.className = 'menu-item';
  menu.dataset.menu = def.id;
  const title = document.createElement('span');
  title.className = 'menu-title';
  title.textContent = def.label;
  const dropdown = document.createElement('div');
  dropdown.className = 'menu-dropdown';
  dropdown.append(...def.items.map((i) => menuItem(i.cmd, i.label)));
  menu.append(title, dropdown);
  const next = bar.querySelector(`.menu-item[data-menu="${def.before}"]`);
  if (next) next.before(menu);
  else bar.querySelector('.menu-item:last-of-type')?.after(menu);
}

/**
 * A command of ours in rhwp's menus, right after the item of `after` (e.g. 'file:save-as'); without `after`,
 * for an item addTopMenu already placed. It is registered in rhwp's command registry, so the menu enables it
 * (`enabled`) and dispatches it like its own items.
 */
export function addMenuCommand(def: { id: string; label: string; after?: string; shortcut?: string; enabled: () => boolean; run: () => void }): void {
  void studioReady.then((s) => {
    s.dispatcher?.registry?.register?.({ id: def.id, label: def.label, shortcutLabel: def.shortcut, canExecute: () => def.enabled(), execute: () => def.run() });
    const anchor = def.after ? document.querySelector(`.md-item[data-cmd="${def.after}"]`) : null;
    if (!anchor || document.querySelector(`.md-item[data-cmd="${def.id}"]`)) return;
    anchor.after(menuItem(def.id, def.label, def.shortcut));
  });
}

/**
 * Unicode blocks Hangul's 문자표 offers and rhwp's list (ui/symbols-dialog.ts UNICODE_BLOCKS) lacks: ① ⑴ ⒜ Ⓐ
 * and ㉠ ㈀ ㈜ ㊀. Placed among rhwp's blocks by code point.
 */
const EXTRA_SYMBOL_BLOCKS: Array<{ name: string; start: number; end: number }> = [
  { name: '괄호·원문자 (숫자·영문)', start: 0x2460, end: 0x24ff },
  { name: '괄호·원문자 (한글·한자)', start: 0x3200, end: 0x32ff },
];

/** The one character selected in a paragraph (Hangul: a block of one character, then 문자표), or null. */
function selectedCharacter(): { ch: string; cp: number } | null {
  const r = selectionRange();
  const doc = mainDoc();
  if (!r || !doc || isHfAddr(r.from) || JSON.stringify(r.from) !== JSON.stringify(r.to)) return null;
  const n = r.toOff - r.fromOff;
  if (n < 1 || n > 2) return null;
  try {
    const a = r.from;
    let text: string;
    if (a.path.length === 0) text = textOf(doc.getTextRange(a.sec, a.para, r.fromOff, n));
    else {
      const [sec, ppi, path] = pathArgs(a);
      text = textOf(doc.getTextInCellByPath(sec, ppi, path, r.fromOff, n));
    }
    const cp = text.codePointAt(0);
    return cp !== undefined && String.fromCodePoint(cp) === text ? { ch: text, cp } : null;
  } catch {
    return null;
  }
}

/**
 * 문자표 (Ctrl+F10 / Alt+F10) as in Hangul (user request 2026-12-22): it also lists the blocks above, opens at
 * the block of a selected character with that character chosen, [넣기] replaces the selection (rhwp inserts
 * next to it) and closes the dialog. The arrow keys move the chosen character and Enter is [넣기]; `extend` adds rows under 최근 사용한
 * 문자 (자주 쓰는 문자; user requests 2026-12-22). Uses the dialog's private members by name (_open, dialog,
 * blockList, charGrid, recentGrid, currentBlock, selectBlock, renderGrid, selectChar, selectedChar, doInsert,
 * addToRecent, updateRecent): re-check them on rhwp upgrades.
 */
/** What 문자표 hands to its extra parts (symbol-favorites.ts: 자주 쓰는 문자). */
export interface SymbolsParts {
  /** rhwp's 최근 사용한 문자 row: ours go after it. */
  recent: HTMLElement;
  /** The chosen character (null: none). */
  selected(): string | null;
  /** Chooses `ch` (shown with its code and preview; not in the grid unless it is in the shown block). */
  choose(ch: string): void;
  /** [넣기] with the chosen character. */
  insert(): void;
  /** Called after the chosen character or the shown block changes. */
  onChange(fn: () => void): void;
}

export function installSymbolsDialog(extend?: (parts: SymbolsParts) => void): void {
  const P = SymbolsDialog.prototype as Any;
  const keyHandlers = new WeakMap<object, (e: KeyboardEvent) => void>();
  const origShow = P.show;
  P.show = function (this: Any, ...args: unknown[]) {
    const wasOpen = this._open;
    const picked = wasOpen ? null : selectedCharacter(); // before the dialog takes the focus
    origShow.apply(this, args);
    if (wasOpen || !this._open) return;
    // rhwp's capture handler on the document stops every key but Esc; one added after it on the same node
    // still runs (stopPropagation does not stop listeners of the node it is called on)
    let keys = keyHandlers.get(this);
    if (!keys) {
      keys = (e: KeyboardEvent) => symbolsKey(this, e);
      keyHandlers.set(this, keys);
    }
    document.addEventListener('keydown', keys, true);
    if (!this.blockList) return;
    const blocks = addSymbolBlocks(this);
    if (extend && this.recentGrid instanceof HTMLElement) {
      try {
        extend(symbolsParts(this));
      } catch (e) {
        console.warn('[cowork] 문자표', e);
      }
    }
    const hit = picked && blocks.find((b) => picked.cp >= b.start && picked.cp <= b.end);
    if (!picked || !hit) return;
    hit.item.click();
    this.selectChar(picked.ch, picked.cp);
    this.charGrid?.querySelector('.sym-cell.selected')?.scrollIntoView({ block: 'center' });
  };
  const origHide = P.hide;
  P.hide = function (this: Any, ...args: unknown[]) {
    const keys = keyHandlers.get(this);
    if (keys) document.removeEventListener('keydown', keys, true);
    return origHide.apply(this, args);
  };
  const origInsert = P.doInsert;
  P.doInsert = function (this: Any, ...args: unknown[]) {
    const ch: string | null = this.selectedChar;
    if (!ch) return origInsert.apply(this, args);
    if (!studio || !studio.ih.cursor?.hasSelection?.()) {
      origInsert.apply(this, args);
    } else {
      // typed over the selection: the editor's own input path replaces it (locks, recorded, one undo step).
      // Focus the text box itself: rhwp's ih.focus() does nothing while a dialog is open, and a character
      // picked with the mouse has taken the focus away from it (user report 2026-12-22: [넣기] did nothing).
      textarea()?.focus({ preventScroll: true });
      if (!insertAtCaret(ch)) return;
      this.addToRecent(ch);
      this.updateRecent();
    }
    // as in Hangul, [넣기] (also double click, Enter) closes 문자표 (user request 2026-12-22; rhwp keeps it open)
    this.hide();
  };
}

/** The parts of an open 문자표 for `extend`; the change listeners ride on its selectChar / selectBlock. */
function symbolsParts(dlg: Any): SymbolsParts {
  const listeners: Array<() => void> = [];
  const changed = () => listeners.forEach((fn) => fn());
  for (const name of ['selectChar', 'selectBlock'] as const) {
    const orig = (SymbolsDialog.prototype as Any)[name];
    dlg[name] = function (this: Any, ...args: unknown[]) {
      const r = orig.apply(this, args);
      changed();
      return r;
    };
  }
  return {
    recent: dlg.recentGrid,
    selected: () => (typeof dlg.selectedChar === 'string' ? dlg.selectedChar : null),
    choose: (ch) => dlg.selectChar(ch, ch.codePointAt(0) ?? 0),
    insert: () => dlg.doInsert(),
    onChange: (fn) => listeners.push(fn),
  };
}

/**
 * 문자표 keys as in Hangul: ←/→ move the chosen character by one, ↑/↓ by one row, within the shown block
 * (nothing chosen yet: its first character); Enter = [넣기], except on a button of the dialog (its own Enter).
 */
function symbolsKey(dlg: Any, e: KeyboardEvent): void {
  if (!dlg._open || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  const wrap = dlg.dialog as HTMLElement | undefined;
  if (!wrap || topDialog() !== wrap) return; // a dialog over it owns the keys
  const onButton = e.target instanceof HTMLButtonElement && wrap.contains(e.target);
  if (e.key === 'Enter') {
    if (onButton) return; // the button's own Enter ([등록], [취소], …)
    e.preventDefault();
    if (!e.repeat && dlg.selectedChar) wrap.querySelector<HTMLButtonElement>('.dialog-btn-primary')?.click();
    return;
  }
  const grid = dlg.charGrid as HTMLElement | undefined;
  const block = dlg.currentBlock;
  if (!grid || !block) return;
  const cols = gridColumns(grid);
  const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols } as Record<string, number>)[e.key];
  if (!step) return;
  e.preventDefault(); // not the editor's hidden text box
  const start = Number(block.start);
  const end = Number(block.end);
  const cp = typeof dlg.selectedChar === 'string' ? dlg.selectedChar.codePointAt(0) : undefined;
  const next = cp !== undefined && cp >= start && cp <= end ? cp + step : start;
  if (next < start || next > end) return;
  dlg.selectChar(String.fromCodePoint(next), next);
  grid.querySelector('.sym-cell.selected')?.scrollIntoView({ block: 'nearest' });
}

/** Characters per row of the 문자표 grid, counted from the first row as laid out (rhwp: 16). */
function gridColumns(grid: HTMLElement): number {
  const cells = [...grid.children] as HTMLElement[];
  const top = cells[0]?.offsetTop;
  let n = 0;
  while (n < cells.length && cells[n].offsetTop === top) n++;
  return n || 16;
}

/** Adds EXTRA_SYMBOL_BLOCKS to an open 문자표 and returns every block's list item with its code point range. */
function addSymbolBlocks(dlg: Any): Array<{ item: HTMLElement; start: number; end: number }> {
  const list = dlg.blockList as HTMLElement;
  const items = [...list.querySelectorAll<HTMLElement>('.sym-block-item')];
  // rhwp's blocks are reachable only through their items' click handlers: read each range without drawing
  const shown = dlg.currentBlock;
  dlg.renderGrid = () => {};
  const blocks = items.map((item) => {
    item.click();
    return { item, start: Number(dlg.currentBlock?.start), end: Number(dlg.currentBlock?.end) };
  });
  delete dlg.renderGrid;
  dlg.selectBlock(shown);
  // ours: highlighted by hand (rhwp highlights its own items by index); any click clears that first
  list.addEventListener('click', () => list.querySelectorAll('.rc-sym-extra').forEach((el) => el.classList.remove('selected')), true);
  for (const b of EXTRA_SYMBOL_BLOCKS) {
    const item = document.createElement('div');
    item.className = 'sym-block-item rc-sym-extra';
    item.textContent = b.name;
    item.addEventListener('click', () => {
      dlg.selectBlock(b);
      items.forEach((el) => el.classList.remove('selected'));
      item.classList.add('selected');
      item.scrollIntoView({ block: 'nearest' });
    });
    const next = blocks.find((x) => x.start > b.start);
    if (next) next.item.before(item);
    else list.appendChild(item);
    blocks.push({ item, start: b.start, end: b.end });
    if (shown === b) item.click(); // the last block used was one of ours
  }
  return blocks;
}

/**
 * Calls `attach` with the 필드 이름 box of 필드 입력 (insert:field), 누름틀 고치기 (field:edit) and 표/셀 속성 each
 * time one opens, after rhwp has put the name in it (field-picker.ts: the "자동 채우기" drop-downs). Uses the
 * dialogs' private members by name (nameInput, cellFieldNameInput): re-check them on rhwp upgrades.
 */
export function installFieldNamePicker(attach: (input: HTMLInputElement) => void): void {
  const hook = (proto: Any, method: string, field: string) => {
    const orig = proto[method];
    if (typeof orig !== 'function') return;
    proto[method] = function (this: Any, ...args: unknown[]) {
      const r = orig.apply(this, args);
      const input = this[field];
      if (input instanceof HTMLInputElement && input.isConnected) attach(input);
      return r;
    };
  };
  hook(FieldInsertDialog.prototype, 'show', 'nameInput');
  hook(FieldEditDialog.prototype, 'showWith', 'nameInput');
  hook(TableCellPropsDialog.prototype, 'show', 'cellFieldNameInput');
}

/**
 * 필드 입력 that rhwp refuses says why (user report 2026-12-22: only "명령을 완료하지 못했습니다" showed). With
 * patches/0003 the engine takes paragraphs with 새 번호 지정 and 자동 번호; it still refuses next to a number and in
 * paragraphs whose control slots it cannot place (하이퍼링크, 덧말, 글자 겹치기, unknown controls). Our own
 * refusals (CaptureBlocked: someone else's lock) have their notice already.
 */
export function installFieldInsertReasons(): void {
  const P = WasmBridge.prototype as Any;
  const orig = P.insertClickHereField;
  if (typeof orig !== 'function') return;
  P.insertClickHereField = function (this: Any, ...args: unknown[]) {
    try {
      return orig.apply(this, args);
    } catch (err) {
      if (!(err instanceof Error && err.name === 'CaptureBlocked')) toast(fieldInsertReason(err));
      throw err;
    }
  };
}

export function fieldInsertReason(err: unknown): string {
  const msg = String((err as Error)?.message ?? err).replace(/^필드 오류:\s*/, '');
  if (msg.includes('자동 번호 바로 뒤')) return msg;
  if (msg.includes('원시 슬롯')) {
    return '이 문단에는 누름틀을 넣을 수 없습니다. 하이퍼링크·덧말·글자 겹치기가 있는 문단입니다. 다른 문단에 넣어 주세요.';
  }
  return `누름틀을 넣지 못했습니다: ${msg}`;
}

export type MarginKey = 'top' | 'header' | 'left' | 'right' | 'gutter' | 'footer' | 'bottom';

/** What 편집 용지 (F7) hands to its margin layout (page-margins.ts). */
export interface PageSetupParts {
  /** The dialog body: every box of the dialog sends its input/change events through it. */
  body: HTMLElement;
  /** rhwp's margin grid: each margin box sits between its label and its unit. */
  grid: HTMLElement;
  margins: Record<MarginKey, HTMLInputElement>;
  /** Paper width and length as shown (orientation applied), mm. */
  width: HTMLInputElement;
  height: HTMLInputElement;
  /** 0 한쪽, 1 맞쪽, 2 위로. */
  binding(): number;
  /** The picture spots of the 제본 choices (한쪽, 맞쪽, 위로): rhwp's own pictures there come out empty. */
  bindingIcons: HTMLElement[];
}

/**
 * Lets `arrange` lay out the margins of 편집 용지 (page:setup, file:page-setup; F7) when the dialog builds
 * its body; the `refresh` it returns runs once rhwp has filled the boxes. The boxes stay rhwp's own (it reads
 * them on [설정]), only moved. Uses the dialog's private members by name (marginInputs, widthInput,
 * heightInput, bindingRadios) and its markup (.icon-radio-card, .icon-radio-icon): re-check them on rhwp upgrades.
 */
export function installPageSetupLayout(arrange: (parts: PageSetupParts) => (() => void) | void): void {
  const P = PageSetupDialog.prototype as Any;
  const refreshers = new WeakMap<object, () => void>();
  const origBody = P.createBody;
  P.createBody = function (this: Any, ...args: unknown[]) {
    const body: HTMLElement = origBody.apply(this, args);
    try {
      const m = this.marginInputs ?? {};
      const margins: Record<MarginKey, HTMLInputElement> = {
        top: m.marginTop, header: m.marginHeader, left: m.marginLeft, right: m.marginRight,
        gutter: m.marginGutter, footer: m.marginFooter, bottom: m.marginBottom,
      };
      const grid = margins.top?.parentElement;
      const boxes = [...Object.values(margins), this.widthInput, this.heightInput];
      if (!grid || !boxes.every((b) => b instanceof HTMLInputElement)) return body; // rhwp changed: keep its grid
      const radios = (this.bindingRadios ?? []) as HTMLInputElement[];
      const refresh = arrange({
        body, grid, margins, width: this.widthInput, height: this.heightInput,
        binding: () => Number(radios.find((r) => r.checked)?.value ?? 0) || 0,
        bindingIcons: radios.map((r) => r.closest('.icon-radio-card')?.querySelector<HTMLElement>('.icon-radio-icon'))
          .filter((x): x is HTMLElement => x instanceof HTMLElement),
      });
      if (refresh) refreshers.set(this, refresh);
    } catch (e) {
      console.warn('[cowork] page setup layout', e);
    }
    return body;
  };
  const origShow = P.show;
  P.show = function (this: Any, ...args: unknown[]) {
    const r = origShow.apply(this, args);
    refreshers.get(this)?.();
    return r;
  };
}

/** Section of the caret (body, cell, note, header / footer). */
function caretSection(): number {
  const a = caretAddr();
  if (!a) return 0;
  return isHfAddr(a) ? Math.floor((a.sec - HF_SEC_BASE) / HF_SEC_STRIDE) : a.sec;
}

/**
 * Where "새 구역으로" cuts the section: at the caret in the body, else before the body paragraph holding
 * the table / text box / note the caret is in; null in a header / footer.
 */
function sectionBreakPoint(): { sec: number; para: number; off: number } | null {
  const a = caretAddr();
  if (!studio || !a || isHfAddr(a)) return null;
  if (a.path.length) return { sec: a.sec, para: a.path[0]!.para, off: 0 };
  return { sec: a.sec, para: a.para, off: Number(studio.ih.getCursorPosition().charOffset) || 0 };
}

const PAGE_SCOPES: Array<[string, string]> = [['section', '현재 구역'], ['all', '문서 전체'], ['new-section', '새 구역으로']];

/**
 * 편집 용지 (F7) as in Hangul (user report 2026-12-23): it opens the caret's section (rhwp's F7 always opened
 * the first one), and its 적용 범위 works: 현재 구역, 문서 전체, or 새 구역으로 (the section is cut at the caret
 * and the new one gets the paper; how a landscape page goes into a portrait document). rhwp builds and checks
 * the page definition ([설정] with its own warning on margins that leave no body); it is then applied here as
 * one snapshot edit (one undo step, document lock: gates.ts DOC_SNAPSHOTS "pageSetup"). Uses the dialog's
 * private members by name (sectionIdx, scopeSelect, wasm, services): re-check them on rhwp upgrades.
 */
export function installPageSetupScope(): void {
  const P = PageSetupDialog.prototype as Any;
  const origBody = P.createBody;
  P.createBody = function (this: Any, ...args: unknown[]) {
    const body = origBody.apply(this, args);
    const sel = this.scopeSelect as HTMLSelectElement | undefined;
    if (sel instanceof HTMLSelectElement) {
      sel.replaceChildren(...PAGE_SCOPES.map(([value, text]) => new Option(text, value)));
    }
    return body;
  };
  const origShow = P.show;
  P.show = function (this: Any, ...args: unknown[]) {
    this.sectionIdx = caretSection();
    const r = origShow.apply(this, args);
    const sel = this.scopeSelect as HTMLSelectElement | undefined;
    if (sel instanceof HTMLSelectElement) sel.value = Number(mainDoc()?.getSectionCount() ?? 1) > 1 ? 'section' : 'all';
    return r;
  };
  const origConfirm = P.onConfirm;
  P.onConfirm = function (this: Any, ...args: unknown[]): boolean {
    const scope = String(this.scopeSelect?.value ?? 'section');
    const { wasm, services } = this;
    // rhwp's own [설정] with stand-ins: no router, so its fallback hands us the checked definition
    let def: unknown = null;
    this.wasm = {
      setPageDef: (_sec: number, d: unknown) => {
        def = d;
        return { ok: false, pageCount: 0 };
      },
    };
    this.services = undefined;
    let ok: boolean;
    try {
      ok = origConfirm.apply(this, args);
    } finally {
      this.wasm = wasm;
      this.services = services;
    }
    if (!ok) return false; // rhwp refused the values and said why
    if (!def || !studio) {
      console.warn('[cowork] 편집 용지: rhwp did not hand over the page definition, applied its own way');
      return origConfirm.apply(this, args);
    }
    if (scope === 'new-section' && !sectionBreakPoint()) {
      alert('머리말·꼬리말에서는 새 구역으로 나눌 수 없습니다. 본문에 커서를 두고 다시 하세요.');
      return false;
    }
    const ih = studio.ih as Any;
    ih.executeOperation({
      kind: 'snapshot',
      operationType: 'pageSetup',
      operation: (bridge: Any) => {
        if (scope === 'all') {
          const n = Number(bridge.getSectionCount());
          for (let s = 0; s < n; s++) bridge.setPageDef(s, def);
          return ih.getCursorPosition();
        }
        if (scope === 'new-section') {
          const at = sectionBreakPoint();
          if (!at) throw new Error('새 구역으로 나눌 자리가 없습니다');
          const r = JSON.parse(String(mainDoc().splitSection(at.sec, at.para, at.off))) as { section: number };
          bridge.setPageDef(r.section, def);
          return { sectionIndex: r.section, paragraphIndex: 0, charOffset: 0 };
        }
        bridge.setPageDef(caretSection(), def);
        return ih.getCursorPosition();
      },
    });
    return true;
  };
}

/** Named fields (누름틀 and named table cells) in document order, one per name, with their current values. */
export function documentFields(): Array<{ name: string; value: string }> {
  const doc = mainDoc();
  if (!doc) return [];
  let list: Array<{ name?: unknown; value?: unknown }>;
  try {
    list = JSON.parse(String(doc.getFieldList()));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: Array<{ name: string; value: string }> = [];
  for (const f of Array.isArray(list) ? list : []) {
    const name = typeof f.name === 'string' ? f.name : '';
    if (!name.trim() || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, value: typeof f.value === 'string' ? f.value : '' });
  }
  return out;
}

/**
 * Sets fields by name (the first field of each name; rhwp has no "n-th" call) as one snapshot edit: one undo
 * step, the document lock (gates.ts DOC_SNAPSHOTS "cowork:"), replayed by name on the other PCs (op-catalog).
 */
export function fillFields(values: Array<{ name: string; value: string }>): void {
  if (!studio || !values.length) return;
  const ih = studio.ih as Any;
  ih.executeOperation({
    kind: 'snapshot',
    operationType: 'cowork:fill-fields',
    operation: (wasm: Any) => {
      for (const v of values) {
        try {
          wasm.setFieldValueByName(v.name, v.value);
        } catch (err) {
          console.warn(`[cowork] 양식 칸을 채우지 못했습니다: ${v.name}`, err);
        }
      }
      return ih.getCursorPosition();
    },
  });
}

/** 글자 모양 (Alt+L) attribute buttons by their tooltip (rhwp ui/char-shape-dialog.ts ATTR_ICONS, ko locale). */
const CHAR_SHAPE_ATTR_TITLES: Record<string, string> = { superscript: '위 첨자', subscript: '아래 첨자' };

/**
 * Press an attribute button (위 첨자 …) of the open 글자 모양 dialog, as Hangul's Alt+<letter> does in its
 * dialog. rhwp's own click handler toggles it (and turns the opposite 첨자 off). False if no such dialog.
 */
export function toggleCharShapeAttr(id: string): boolean {
  const title = CHAR_SHAPE_ATTR_TITLES[id];
  const top = topDialog();
  const dialog = top?.classList.contains('cs-dialog') ? top : null;
  if (!title || !dialog) return false;
  const btn = [...dialog.querySelectorAll<HTMLButtonElement>('.cs-icon-btn')].find((b) => b.title === title);
  if (!btn) return false;
  btn.click();
  return true;
}

/**
 * 글자 모양 lists and the document value [설정] compares them with (rhwp char-shape-dialog.ts collectMods; fields
 * are private there, so by name). Re-check both on rhwp upgrades.
 */
const CHAR_SHAPE_LISTS: Array<[field: string, value: (p: Any) => unknown]> = [
  ['ulPosSelect', (p) => p.underlineType || 'None'],
  ['ulShapeSelect', (p) => p.underlineShape ?? 0],
  ['strikeShapeSelect', (p) => p.strikeShape ?? 0],
  ['outlineTypeSelect', (p) => p.outlineType || 0],
  ['emphasisSelect', (p) => p.emphasisDot ?? 0],
  ['borderTypeSelect', (p) => p.borderLeft?.type ?? 0],
  ['borderWidthSelect', (p) => p.borderLeft?.width ?? 0],
  ['patShapeSelect', (p) => p.patternType ?? -1],
];

/** Show the document's value in each 글자 모양 list (an item "문서 값(n)" where rhwp has none), so [설정] keeps it. */
function keepCharShapeValues(dialog: Any): void {
  const p = dialog.initialProps;
  if (!p) return;
  for (const [field, value] of CHAR_SHAPE_LISTS) {
    const list = dialog[field] as HTMLSelectElement | undefined;
    const v = String(value(p));
    if (!list || list.value === v) continue;
    if (![...list.options].some((o) => o.value === v)) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = `문서 값(${v})`;
      list.appendChild(o);
    }
    list.value = v;
  }
}

/** Inputs whose Enter is not a confirmation (a colour input opens its picker). */
const NO_ENTER_INPUTS = new Set(['button', 'submit', 'reset', 'file', 'color', 'image']);

/**
 * Hangul's Enter in a dialog field = [설정]. rhwp's dialogs confirm on Enter only outside input fields
 * (ModalDialog) or not at all (글자 모양, 문단 모양 …). Called for every keydown before rhwp sees it: when nothing
 * handled the Enter (no preventDefault: dialogs with their own Enter, such as 찾기 or 쪽 번호 바꾸기, keep theirs),
 * the top dialog's primary button is pressed. Text areas and buttons keep Enter.
 */
export function confirmDialogOnEnter(e: KeyboardEvent): void {
  if (e.key !== 'Enter' || e.isComposing || e.repeat || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
  const dialog = topDialog();
  const field = e.target;
  const isField = field instanceof HTMLSelectElement || (field instanceof HTMLInputElement && !NO_ENTER_INPUTS.has(field.type));
  if (!dialog || !isField || !dialog.contains(field)) return;
  const ok = dialog.querySelector<HTMLButtonElement>('.dialog-btn-primary');
  if (!ok) return;
  window.setTimeout(() => {
    if (e.defaultPrevented || ok.disabled || topDialog() !== dialog) return;
    field.blur(); // the field's change handlers run before [설정] reads it, as with a click
    ok.click();
  }, 0);
}

/** The top rhwp dialog (`.modal-overlay` > `.dialog-wrap`); a nested one owns the keys. */
function topDialog(): HTMLElement | null {
  const overlays = document.querySelectorAll('.modal-overlay');
  return overlays[overlays.length - 1]?.querySelector<HTMLElement>('.dialog-wrap') ?? null;
}

/**
 * The keyboard belongs to the dialog that just opened, and to the document again once the last one closed.
 * rhwp's 문단 모양 (Alt+T) and 셀 나누기 left the focus in the document: Esc or Tab did nothing to the dialog, and
 * what was typed went into the text behind it. [설정] gets the focus, as rhwp's other dialogs do it; in 셀 나누기
 * the number of rows. (문자표 leaves it in the document on purpose: typing goes on between the characters.)
 */
function installDialogFocus(): void {
  const split = CellSplitDialog.prototype as Any;
  const showSplit = split.show;
  split.show = function (this: Any) {
    showSplit.call(this);
    goToField(this.dialog, this.rowInput.disabled ? this.colInput : this.rowInput);
  };
  const isDialog = (n: Node): n is HTMLElement => n instanceof HTMLElement && n.classList.contains('modal-overlay');
  const lost = () => !document.activeElement || document.activeElement === document.body || document.activeElement === textarea();
  new MutationObserver((records) => {
    const dialog = topDialog();
    if (dialog) {
      if (!records.some((r) => [...r.addedNodes].some(isDialog)) || !lost() || dialog.classList.contains('sym-dialog')) return;
      (dialog.querySelector<HTMLElement>('.dialog-btn-primary') ?? dialog.querySelector<HTMLElement>('.dialog-close'))?.focus();
    } else if (records.some((r) => [...r.removedNodes].some(isDialog)) && lost()) {
      textarea()?.focus({ preventScroll: true });
    }
  }).observe(document.body, { childList: true });
}

const FIELD = 'input:not([type=hidden]), select, textarea';

function visible(el: Element): boolean {
  return (el as HTMLElement).offsetParent !== null;
}

/**
 * Hangul's dialog keys: Alt+<letter> goes to the item whose label ends in "(<letter>)" — rhwp writes these
 * letters into its labels ("자간(P):", "커닝(K)", "설정(D)") but binds none of them. A field label moves the
 * focus to its field (and selects the number in it), a check box or radio label toggles it, a button is
 * pressed. Items on the visible tab win over the rest of the dialog. False if the top dialog has no such item.
 */
export function dialogMnemonic(letter: string): boolean {
  const dialog = topDialog();
  if (!dialog || !/^[A-Z]$/.test(letter)) return false;
  const mark = `(${letter})`;
  const marked = [...dialog.querySelectorAll<HTMLElement>('.dialog-label, label, button')].filter(
    (el) => visible(el) && (el.textContent ?? '').trim().replace(/:$/, '').endsWith(mark),
  );
  const target = marked.find((el) => el.closest('.dialog-tab-panel')) ?? marked[0];
  if (!target) return false;
  if (target instanceof HTMLButtonElement) {
    target.click();
    return true;
  }
  const own = target.querySelector<HTMLInputElement>('input[type=checkbox], input[type=radio]');
  if (own) {
    own.click();
    own.focus();
    return true;
  }
  // a radio button or check box right before its label (문단 모양's "들여쓰기(A)"): choose it first, that is what
  // opens the number field after the label
  const before = target.previousElementSibling;
  const choice = isChoice(before) && visible(before) && !before.disabled ? before : null;
  if (choice) {
    choice.click();
    choice.focus();
  }
  // the field next to the label (rhwp: label span, then the input or a box holding it)
  for (let el = target.nextElementSibling; el; el = el.nextElementSibling) {
    const field = el.matches(FIELD) ? (el as HTMLInputElement) : el.querySelector<HTMLInputElement>(FIELD);
    if (!field || !visible(field)) continue;
    if (choice && isChoice(field)) break; // the next choice of the same row
    if (field.disabled) break;
    goToField(dialog, field);
    return true;
  }
  return choice !== null;
}

const isChoice = (el: Element | null): el is HTMLInputElement => el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox');

/** Fields whose focus() / select() do nothing for a moment (goToField). */
let muted: HTMLElement[] = [];
let mutedTimer = 0;

/**
 * Focus a dialog field and select what is in it. rhwp's dialogs put the focus on their first field a
 * moment after they opened (글자 모양 50 ms, 개체 속성 50 ms, 계산식 100 ms): a letter pressed right after Alt+L
 * lost to that, and the number went into 기준 크기. Only the scripts' own focus() / select() wait, not the user's.
 */
function goToField(dialog: HTMLElement, field: HTMLElement): void {
  const unmute = () => {
    for (const el of muted.splice(0)) {
      delete (el as Partial<HTMLElement>).focus;
      delete (el as Partial<HTMLInputElement>).select;
    }
  };
  window.clearTimeout(mutedTimer);
  unmute();
  field.focus();
  if (field instanceof HTMLInputElement && field.type !== 'checkbox' && field.type !== 'radio') field.select();
  muted = [...dialog.querySelectorAll<HTMLElement>(FIELD)].filter((el) => el !== field);
  for (const el of muted) {
    el.focus = () => {};
    if (el instanceof HTMLInputElement) el.select = () => {};
  }
  mutedTimer = window.setTimeout(unmute, 150);
}

const isNumberField = (el: Element | null): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === 'number';

/** A choice of this list begins with the letter / digit: the key selects it (the browser's own way). */
const listTakes = (el: HTMLSelectElement, ch: string): boolean => [...el.options].some((o) => (o.textContent ?? '').trim().toUpperCase().startsWith(ch));

/**
 * A letter without Alt in a dialog, as in Hangul: where no text can be typed (number fields, lists, check
 * boxes, buttons) it goes to the item with that letter, like Alt+<letter>. False: the key keeps its meaning.
 */
export function dialogPlainLetter(letter: string): boolean {
  const dialog = topDialog();
  const at = document.activeElement;
  if (!dialog || !at) return false;
  if (dialog.contains(at)) {
    if (at instanceof HTMLTextAreaElement || (at as HTMLElement).isContentEditable) return false;
    if (at instanceof HTMLInputElement && !['number', 'checkbox', 'radio', 'button', 'range'].includes(at.type)) return false;
    if (at instanceof HTMLSelectElement && listTakes(at, letter)) return false;
  } else if (at !== document.body && at !== textarea()) return false; // (a dialog that has not taken the focus)
  const left = isNumberField(at) ? at : null;
  if (!dialogMnemonic(letter)) return false;
  // with the Korean IME the same key still composes a jamo into a number field, which empties it
  for (const f of [left, document.activeElement]) if (isNumberField(f)) keepNumber(f);
  return true;
}

/** Put a number field back when the key that brought the focus there leaves a jamo in it. */
function keepNumber(field: HTMLInputElement): void {
  const value = field.value;
  const check = (e: Event) => {
    // (a jamo is refused by the field, or replaces the selected number with nothing)
    const emptied = field.value === '' && String((e as InputEvent).inputType).startsWith('insert');
    if (e.type === 'input' && !(e as InputEvent).isComposing && !emptied) return stop(); // a digit, or deleted
    if (e.type === 'compositionend' || emptied) {
      window.setTimeout(() => {
        if (!field.validity.badInput && field.value === value) return;
        if (!field.validity.badInput && field.value !== '') return; // typed meanwhile
        field.value = '';
        field.value = value;
        if (document.activeElement === field) field.select();
      }, 0);
      if (e.type === 'compositionend') stop();
    }
  };
  const stop = () => {
    window.clearTimeout(timer);
    for (const t of ['input', 'compositionend']) field.removeEventListener(t, check);
  };
  for (const t of ['input', 'compositionend']) field.addEventListener(t, check);
  const timer = window.setTimeout(stop, 1_000);
}

/**
 * A digit pressed on a list right before a number field ("줄 간격(S): [글자에 따라] [160] %"), or on a radio button
 * whose group has one ("내어쓰기(B)"): the number is meant, so the focus moves on and the digit lands there.
 * Never takes the key.
 */
export function dialogDigit(digit: string): void {
  const dialog = topDialog();
  const at = document.activeElement;
  if (!dialog || !at || !dialog.contains(at)) return;
  let next: Element | null = null;
  if (at instanceof HTMLSelectElement) next = listTakes(at, digit) ? null : at.nextElementSibling;
  else if (at instanceof HTMLInputElement && at.type === 'radio' && at.name) {
    const group = [...dialog.querySelectorAll<HTMLInputElement>('input[type=radio]')].filter((r) => r.name === at.name);
    let box: Element | null = at.parentElement;
    while (box && box !== dialog && !group.every((r) => box!.contains(r))) box = box.parentElement;
    const fields = box && box !== dialog ? [...box.querySelectorAll<HTMLInputElement>('input[type=number]')] : [];
    if (fields.length === 1) next = fields[0]!;
  }
  if (isNumberField(next) && visible(next) && !next.disabled) goToField(dialog, next);
}

/** Where memo authors come from (main.ts, memo-author.ts). */
export interface MemoAuthorSource {
  /** The name memos are written under; null while the host has not given one. */
  name(): string | null;
  /** The host's first memo: keep the name typed in the author field. */
  remember(name: string): void;
  /** Same rule as co-editing names. */
  clean(raw: unknown): string | null;
}

const MEMO_NAME_HINT = '메모에 쓸 이름 (한 번 입력하면 기억합니다)';
const MEMO_NAME_MISSING = '메모에 쓸 이름을 입력해 주세요. 한 번 입력하면 다음부터는 그 이름으로 씁니다.';

/**
 * Memos (new ones and replies) are written under the co-editing name instead of the author rhwp-studio's
 * memo forms ask for: WasmBridge.insertMemo / insertMemoReply take it, so the recorded edit carries it to
 * everyone, and both forms (the memo dialog, the margin's inline editor) show it read-only. Without a
 * name yet (the host's first memo) the author field stays open and what is typed there becomes the name.
 * Call before the studio starts, like installStudioHooks.
 */
export function installMemoAuthor(src: MemoAuthorSource): void {
  const missing = (what: string) => console.warn(`[cowork] rhwp-studio: ${what} is missing, memo authors are not fixed there`);
  const W = WasmBridge.prototype as Any;
  for (const [method, at] of [['insertMemo', 3], ['insertMemoReply', 1]] as const) {
    const orig = W[method];
    if (typeof orig !== 'function') {
      missing(`WasmBridge.${method}`);
      continue;
    }
    W[method] = function (this: Any, ...args: unknown[]) {
      const fixed = src.name();
      const author = fixed ?? src.clean(args[at]);
      if (!author) throw new MemoEditError(MEMO_NAME_MISSING);
      args[at] = author;
      let result: unknown;
      try {
        result = orig.apply(this, args);
      } catch (err) {
        // the WASM throws its {"ok":false,"code"} answer, which rhwp-studio's requireMemoSuccess never
        // sees: give the form rhwp's own message ("선택한 범위에 이미 메모가 있습니다." ...)
        if (typeof err === 'string' && err.startsWith('{"ok":false')) requireMemoSuccess(err);
        throw err;
      }
      if (fixed === null) src.remember(author);
      return result;
    };
  }

  const showAuthor = (input: HTMLInputElement | null | undefined): void => {
    if (!input || input.disabled || input.hidden) return; // an existing memo shows its own author
    const name = src.name();
    input.readOnly = name !== null;
    input.title = name !== null ? '공동편집 이름으로 씁니다' : '';
    if (name !== null) {
      input.value = name;
    } else {
      input.placeholder = MEMO_NAME_HINT;
      input.maxLength = 20;
    }
  };

  // the dialog (입력 > 메모): its author field is set up again whenever a memo is chosen or a reply begins
  const M = MemoDialog.prototype as Any;
  for (const method of ['select', 'beginReply']) {
    const orig = M[method];
    if (typeof orig !== 'function') {
      missing(`MemoDialog.${method}`);
      continue;
    }
    M[method] = function (this: Any, ...args: unknown[]) {
      const result = orig.apply(this, args);
      showAuthor(this.author as HTMLInputElement | undefined);
      return result;
    };
  }

  // the margin's inline editor is built from the 'memo-compose' request, synchronously
  const E = EventBus.prototype as Any;
  const origEmit = E.emit;
  E.emit = function (this: Any, event: string, ...args: Any[]) {
    const request = event === 'memo-compose' ? args[0] : null;
    const writes = request?.kind === 'insert' || request?.kind === 'reply';
    const name = writes ? src.name() : null;
    if (name !== null) request.author = name; // also what the margin compares to see unsaved changes
    const result = origEmit.call(this, event, ...args);
    if (writes) {
      const forms = document.querySelectorAll<HTMLFormElement>('form.memo-inline-editor');
      showAuthor(forms[forms.length - 1]?.querySelector('input'));
    }
    return result;
  };
}

/** The memos of `doc` in document order (`getMemoList`), for memo references (memo-ref.ts). */
export function memoEntries(doc: Any): MemoEntry[] {
  return JSON.parse(doc.getMemoList()) as MemoEntry[];
}

/** Tests: the document's memos (author, text, whether it is a reply) in document order. */
export function memoList(): Array<{ author: string; text: string; reply: boolean }> {
  const doc = mainDoc();
  if (!doc) return [];
  return (JSON.parse(doc.getMemoList()) as Array<{ author: string; text: string; parentId: number | null }>).map(({ author, text, parentId }) => ({
    author,
    text,
    reply: parentId !== null,
  }));
}

export function toast(text: string): void {
  // rhwp-studio has no public toast API; main.ts renders cowork notices itself.
  window.dispatchEvent(new CustomEvent('cowork-toast', { detail: text }));
}
