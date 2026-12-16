// Hancom Hangul style chord shortcuts (Ctrl+N, x) mapped to rhwp-studio commands.
// Browsers reserve Ctrl+N (new window), so rhwp-studio moved its chords to Ctrl+M, x but
// handles only A, Z, N, S and M there. We take both Ctrl+N (desktop app: no menu
// accelerators, the key reaches the page) and Ctrl+M (browsers) before rhwp sees them, so
// the same second keys work with either prefix. rhwp never sees the first key, so its own
// pending-chord state cannot leak into the next keystroke.
// Keys are matched by physical key (KeyboardEvent.code), so the Korean IME state
// does not matter.

import { dispatchCommand, textarea, toast } from './rhwp-adapter.ts';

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
  if (composing) ta.addEventListener('compositionend', () => window.setTimeout(put, 0), { once: true });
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

const CHORD_TIMEOUT_MS = 2000;

/** Autocomplete's keys (Tab accepts, Esc closes, anything else cancels); true = the key was used. */
let suggestionKeys: ((e: KeyboardEvent) => boolean) | null = null;

export function setSuggestionKeys(fn: (e: KeyboardEvent) => boolean): void {
  suggestionKeys = fn;
}
const MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta', 'Process'];

export function installHwpKeymap(opts: { desktop: boolean; onShellKey?: (cb: (key: string) => void) => void }): void {
  let pending = 0;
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
        window.clearTimeout(pending);
        pending = 0;
        // the chord owns its second key, mapped or not (as in Hangul)
        e.preventDefault();
        e.stopImmediatePropagation();
        const hit = HANCOM_CTRL_N[e.code];
        if (hit && !dispatchCommand(hit.cmd)) toast(`${hit.label}: 지금은 실행할 수 없습니다.`);
        return;
      }
      const space = spaceKey(e);
      if (space && typeSpecialSpace(space, e.isComposing)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      // Ctrl+[ / Ctrl+] by physical key: rhwp matches the character, which an IME (or a composing
      // syllable, key "Process") can change. Only in the document; a syllable is committed first.
      const size = fontSizeCommand(e);
      const ta = textarea();
      if (size && ta && document.activeElement === ta) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.isComposing) ta.addEventListener('compositionend', () => window.setTimeout(() => dispatchCommand(size), 0), { once: true });
        else dispatchCommand(size);
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && (e.code === 'KeyN' || e.code === 'KeyM')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pending = window.setTimeout(() => (pending = 0), CHORD_TIMEOUT_MS);
      }
    },
    { capture: true },
  );
  if (!opts.desktop) {
    console.info('[cowork] Ctrl+N 연속 키는 전용 프로그램에서 동작합니다. 브라우저에서는 Ctrl+M 연속 키를 쓰세요.');
  }
}
