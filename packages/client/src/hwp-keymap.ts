// Hancom Hangul style chord shortcuts (Ctrl+N, x and Ctrl+K, x) mapped to rhwp-studio commands.
// Browsers reserve Ctrl+N (new window), so rhwp-studio moved its chords to Ctrl+M, x but
// handles only A, Z, N, S and M there. We take both Ctrl+N (desktop app: no menu
// accelerators, the key reaches the page) and Ctrl+M (browsers) before rhwp sees them, so
// the same second keys work with either prefix. rhwp's Ctrl+K chord lacks E (누름틀), so Ctrl+K is
// taken here too, in the document only (as rhwp does). rhwp never sees the first key, so its own
// pending-chord state cannot leak into the next keystroke.
// Keys are matched by physical key (KeyboardEvent.code). While a chord waits for its second key, the
// focus rests on a non-editable element: the Korean IME does not compose that key (a jamo in the
// document, or a key event the browser reports only as "Process").

import {
  addShortcuts,
  cellBlockCommand,
  commitComposition,
  confirmDialogOnEnter,
  dialogDigit,
  dialogMnemonic,
  dialogPlainLetter,
  dispatchCommand,
  formatShortcutsHeldBack,
  labelShortcut,
  relabelShortcut,
  shortcutCommand,
  textarea,
  toast,
  toggleCharShapeAttr,
} from './rhwp-adapter.ts';
import { HANCOM_FORMAT_KEYS, hiddenShortcutKey, physicalKey } from './shortcut-keys.ts';

/** Run `fn` with the syllable being composed committed first (its text is recorded before the command). */
function afterComposition(fn: () => void): void {
  commitComposition();
  window.setTimeout(fn, 0);
}

/** Hangul's space shortcuts: Alt+Space = 고정폭 빈칸 (U+2007), Ctrl+Alt+Space = 묶음 빈칸 (U+00A0). */
export const SPACE_KEYS: Record<string, { ch: string; label: string }> = {
  'alt+space': { ch: '\u2007', label: '고정폭 빈칸' },
  'ctrl+alt+space': { ch: '\u00A0', label: '묶음 빈칸' },
};

function spaceKey(e: KeyboardEvent): string | null {
  if (e.code !== 'Space' || !e.altKey || e.shiftKey || e.metaKey) return null;
  return e.ctrlKey ? 'ctrl+alt+space' : 'alt+space';
}

/**
 * Type a special space at the caret through the editor's own text input path, so it is recorded,
 * gated by paragraph locks and undoable like any typed character. False if the editor is not focused.
 */
export function typeSpecialSpace(key: string, composing = false): boolean {
  const hit = SPACE_KEYS[key];
  const ta = textarea();
  if (!hit || !ta || document.activeElement !== ta) return false;
  if (ta.readOnly) return true; // someone else's paragraph: the input gate shows why
  const put = () => {
    ta.value = hit.ch;
    ta.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: hit.ch, bubbles: true }));
  };
  // A Korean syllable still being composed is committed first, then the space follows it.
  if (composing) afterComposition(put);
  else put();
  return true;
}

/** Hangul's font size keys: Ctrl+] one point larger, Ctrl+[ one point smaller (physical keys). */
export const FONT_SIZE_KEYS: Record<string, string> = {
  BracketRight: 'format:font-size-increase',
  BracketLeft: 'format:font-size-decrease',
};

function fontSizeCommand(e: KeyboardEvent): string | null {
  if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return null;
  return FONT_SIZE_KEYS[e.code] ?? null;
}

/**
 * Hangul's function-key shortcuts that rhwp put elsewhere: Ctrl+F10 = 문자표 (rhwp: Alt+F10, which keeps
 * working). Menu and tooltip labels are switched in installHwpKeymap.
 */
export const HANCOM_CTRL_FKEYS: Record<string, { cmd: string; rhwpLabel: string; label: string }> = {
  F10: { cmd: 'insert:symbols', rhwpLabel: 'Alt+F10', label: 'Ctrl+F10' },
};

/**
 * Letters for a block of cells (F5 or the mouse), whatever the IME makes of them, as in Hangul's list of shortcuts ("셀 블록
 * 상태에서"). S (셀 나누기) and M (셀 합치기) are rhwp's own, H and W it only had in the menu (installEqualCells), the others
 * went into the cell as text (user report 2026-12-30). `tab`: where the dialog opens; `label`: for menus that name no key.
 */
export const CELL_BLOCK_KEYS: Record<string, { cmd: string; tab?: string; label?: string }> = {
  KeyH: { cmd: 'table:cell-height-equal' },
  KeyW: { cmd: 'table:cell-width-equal' },
  KeyL: { cmd: 'table:border-each', label: 'L' },
  KeyC: { cmd: 'table:border-each', tab: 'background' },
  KeyB: { cmd: 'table:border-one', label: 'B' },
  KeyF: { cmd: 'table:border-one', tab: 'background' },
  KeyP: { cmd: 'table:cell-props', label: 'P' },
};

/** 파일 > 문서 닫기 (Ctrl+F4 as in Hangul), registered by main.ts in the desktop app only. */
export const CLOSE_DOC_COMMAND = 'cowork:close-doc';

function ctrlFKey(e: KeyboardEvent, desktop: boolean): string | null {
  if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return null;
  if (e.code === 'F4' && desktop) return CLOSE_DOC_COMMAND;
  return HANCOM_CTRL_FKEYS[e.code]?.cmd ?? null;
}

/**
 * Hangul's Alt+<letter> keys inside the 글자 모양 dialog (Alt+L) for buttons without a letter in their label
 * (the 가 icons): Alt+H = 위 첨자 (on/off). Labelled items ("자간(P):") are found by dialogMnemonic.
 */
export const CHAR_SHAPE_DIALOG_KEYS: Record<string, string> = {
  KeyH: 'superscript',
};

/**
 * Alt+<letter>, or the letter alone where no text can be typed (user report 2026-12-30: Alt+L, P, a number),
 * by physical key in any IME state, inside an open rhwp dialog; true = the key was used.
 */
function dialogKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.shiftKey || e.metaKey) return false;
  if (!e.altKey && /^(Digit|Numpad)[0-9]$/.test(e.code)) dialogDigit(e.code.slice(-1));
  if (!/^Key[A-Z]$/.test(e.code)) return false;
  if (!e.altKey) return dialogPlainLetter(e.code.slice(3));
  if (dialogMnemonic(e.code.slice(3))) return true;
  const attr = CHAR_SHAPE_DIALOG_KEYS[e.code];
  return attr !== undefined && toggleCharShapeAttr(attr);
}

/** Ctrl+N (or Ctrl+M), <key>. A superset of rhwp-studio's Ctrl+M chord map. */
export const HANCOM_CTRL_N: Record<string, { cmd: string; label: string }> = {
  KeyT: { cmd: 'table:create', label: '표 만들기' },
  KeyA: { cmd: 'table:split', label: '표 나누기' },
  KeyZ: { cmd: 'table:attach', label: '표 붙이기' },
  KeyF: { cmd: 'table:formula', label: '계산식' },
  KeyN: { cmd: 'insert:footnote', label: '각주' },
  KeyE: { cmd: 'insert:endnote', label: '미주' },
  KeyS: { cmd: 'page:hide', label: '감추기' },
  KeyM: { cmd: 'insert:equation', label: '수식' },
  KeyI: { cmd: 'insert:image', label: '그림 넣기' },
  KeyH: { cmd: 'page:header-create', label: '머리말' },
  KeyK: { cmd: 'field:edit', label: '누름틀 고치기' },
};

/**
 * Ctrl+K, <key>: rhwp-studio's own Ctrl+K chords (engine/input-handler-keyboard.ts chordMapK; re-check on
 * rhwp upgrades) and 누름틀 (E) as in Hangul, which rhwp labels "Ctrl+K+E" but never bound.
 */
export const HANCOM_CTRL_K: Record<string, { cmd: string; label: string }> = {
  KeyH: { cmd: 'insert:hyperlink', label: '하이퍼링크' },
  KeyB: { cmd: 'insert:bookmark', label: '책갈피' },
  KeyN: { cmd: 'format:para-num-shape', label: '문단 번호 모양' },
  KeyE: { cmd: 'insert:field', label: '누름틀' },
};

const CHORD_TIMEOUT_MS = 2000;

/** Where the focus waits for a chord's second key (not editable, so no IME composition). */
let chordSink: HTMLElement | null = null;

function sink(): HTMLElement {
  if (!chordSink) {
    chordSink = document.createElement('div');
    chordSink.id = 'rc-chord-sink';
    chordSink.tabIndex = -1;
    chordSink.setAttribute('aria-hidden', 'true');
    chordSink.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;outline:none';
    document.body.appendChild(chordSink);
  }
  return chordSink;
}

/** Autocomplete's keys (Tab accepts, Esc closes, anything else cancels); true = the key was used. */
let suggestionKeys: ((e: KeyboardEvent) => boolean) | null = null;

export function setSuggestionKeys(fn: (e: KeyboardEvent) => boolean): void {
  suggestionKeys = fn;
}
const MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta', 'Process'];

export function installHwpKeymap(opts: { desktop: boolean; onShellKey?: (cb: (key: string) => void) => void }): void {
  /** A chord waiting for its second key: its map, its timeout, and whether the focus was parked. */
  let pending: { keys: Record<string, { cmd: string; label: string }>; timer: number; parked: boolean } | null = null;
  const endChord = (refocus: boolean): void => {
    if (!pending) return;
    const { timer, parked } = pending;
    pending = null;
    window.clearTimeout(timer);
    if (refocus && parked && document.activeElement === chordSink) textarea()?.focus({ preventScroll: true });
  };
  const startChord = (keys: Record<string, { cmd: string; label: string }>): void => {
    endChord(true);
    const ta = textarea();
    const parked = Boolean(ta && document.activeElement === ta);
    // a syllable being composed is committed by the blur, before the chord's second key
    if (parked) sink().focus({ preventScroll: true });
    pending = { keys, timer: window.setTimeout(() => endChord(true), CHORD_TIMEOUT_MS), parked };
  };
  // a click elsewhere while a chord waits ends it (the second key goes where the click put the focus); when the
  // window loses the focus instead (Alt+Tab), the sink keeps it: give it back to the document for the return
  sink().addEventListener('blur', () => {
    const back = Boolean(pending?.parked) && document.activeElement === chordSink;
    endChord(false);
    if (back) textarea()?.focus({ preventScroll: true });
  });
  addShortcuts(HANCOM_FORMAT_KEYS);
  for (const k of Object.values(HANCOM_CTRL_FKEYS)) relabelShortcut(k.cmd, k.rhwpLabel, k.label);
  for (const k of Object.values(CELL_BLOCK_KEYS)) if (k.label) labelShortcut(k.cmd, k.label);
  // desktop app: Alt+Space is taken in the main process (before Windows' window menu) and arrives here
  opts.onShellKey?.((key) => void typeSpecialSpace(key));
  window.addEventListener(
    'keydown',
    (e) => {
      // a visible suggestion owns Tab and Esc (before rhwp: tab character, next cell, object selection)
      if (suggestionKeys?.(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (pending && !MODIFIERS.includes(e.key)) {
        const hit = pending.keys[e.code];
        endChord(true); // the document gets the focus back before the command runs (caret, dialogs)
        // the chord owns its second key, mapped or not (as in Hangul)
        e.preventDefault();
        e.stopImmediatePropagation();
        if (hit && !dispatchCommand(hit.cmd)) toast(`${hit.label}: 지금은 실행할 수 없습니다.`);
        return;
      }
      // Enter in a dialog field = [설정] (after rhwp had its turn; nothing is taken here)
      confirmDialogOnEnter(e);
      // Alt+L, then Alt+P / Alt+H with Alt still held: the dialog is open by then (only then is the key taken)
      if (dialogKey(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const doc = textarea();
      const inDoc = Boolean(doc && document.activeElement === doc);
      const cellCommand = inDoc && !e.ctrlKey && !e.altKey && !e.metaKey ? CELL_BLOCK_KEYS[e.code] : undefined;
      if (cellCommand && cellBlockCommand(e, cellCommand.cmd, cellCommand.tab)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const hidden = inDoc ? hiddenShortcutKey(e) : null;
      if (doc && hidden) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const { code, ctrlKey, altKey, shiftKey, metaKey } = e;
        afterComposition(() =>
          doc.dispatchEvent(new KeyboardEvent('keydown', { key: hidden, code, ctrlKey, altKey, shiftKey, metaKey, bubbles: true, cancelable: true })),
        );
        return;
      }
      const space = spaceKey(e);
      if (space && typeSpecialSpace(space, e.isComposing)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      // Ctrl+[ / Ctrl+] by physical key: rhwp matches the character, which an IME (or a composing
      // syllable, key "Process") can change. Only in the document (a syllable was committed above).
      const size = fontSizeCommand(e);
      const ta = textarea();
      if (size && ta && document.activeElement === ta) {
        e.preventDefault();
        e.stopImmediatePropagation();
        dispatchCommand(size);
        return;
      }
      // format shortcuts in a header, a footer, a footnote or an F5 cell block
      const plain = inDoc && (e.ctrlKey || e.altKey) ? physicalKey(e.code) : null;
      const held = plain && formatShortcutsHeldBack() ? shortcutCommand(e, plain) : null;
      if (held?.startsWith('format:')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        dispatchCommand(held);
        return;
      }
      const fkey = ctrlFKey(e, opts.desktop);
      if (fkey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        dispatchCommand(fkey);
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && (e.code === 'KeyN' || e.code === 'KeyM')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        startChord(HANCOM_CTRL_N);
        return;
      }
      // Ctrl+K in the document (rhwp takes it only there too; elsewhere it stays the browser's)
      if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.code === 'KeyK' && ta && document.activeElement === ta) {
        e.preventDefault();
        e.stopImmediatePropagation();
        startChord(HANCOM_CTRL_K);
      }
    },
    { capture: true },
  );
  if (!opts.desktop) {
    console.info('[cowork] Ctrl+N 연속 키는 전용 프로그램에서 동작합니다. 브라우저에서는 Ctrl+M 연속 키를 쓰세요.');
  }
}
