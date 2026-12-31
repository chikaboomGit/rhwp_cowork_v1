// Which key a shortcut was when the Korean IME hides it (pure: unit tests run it in Node, hwp-keymap.ts uses it).

const PUNCTUATION: Record<string, string> = { Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', NumpadAdd: '+', NumpadSubtract: '-' };

/** The character of a physical key without the IME's or Shift's part in it (as shortcuts name it); null for others. */
export function physicalKey(code: string): string | null {
  const m = /^(?:Key([A-Z])|Digit([0-9])|(F[0-9]{1,2})|(Enter|Delete|Backspace))$/.exec(code);
  if (m) return m[1]?.toLowerCase() ?? m[2] ?? m[3] ?? m[4] ?? null;
  return PUNCTUATION[code] ?? null;
}

/**
 * Hangul's shortcuts for characters and paragraphs that rhwp has a command for but no key (user report 2026-12-31:
 * Alt+Shift+B did nothing), or only another one: it aligns with Alt+Shift+H / C / D because browsers use Ctrl+Shift+R / C / T
 * (Ctrl+Shift+T never reaches the page there). Not taken: Alt+Shift+C (보통 모양), which is rhwp's 가운데 정렬.
 */
export const HANCOM_FORMAT_KEYS: ReadonlyArray<readonly [{ key: string; code: string; alt?: boolean; ctrl?: boolean; shift: true }, string]> = [
  [{ key: 'b', code: 'KeyB', alt: true, shift: true }, 'format:bold'],
  [{ key: 'i', code: 'KeyI', alt: true, shift: true }, 'format:italic'],
  [{ key: 'u', code: 'KeyU', alt: true, shift: true }, 'format:underline'],
  [{ key: 'p', code: 'KeyP', alt: true, shift: true }, 'format:superscript'],
  [{ key: 's', code: 'KeyS', alt: true, shift: true }, 'format:subscript'],
  [{ key: 'c', code: 'KeyC', ctrl: true, shift: true }, 'format:align-center'],
  [{ key: 'r', code: 'KeyR', ctrl: true, shift: true }, 'format:align-right'],
  [{ key: 't', code: 'KeyT', ctrl: true, shift: true }, 'format:align-distribute'],
];

/** Ctrl+C / X / V belong to the browser: a repeated key event would not copy. */
const CLIPBOARD_KEYS = new Set(['KeyC', 'KeyX', 'KeyV']);

/**
 * A shortcut the Korean IME hides (key "Process", or a syllable being composed): rhwp takes only Ctrl
 * shortcuts then, and those in the middle of the syllable, so Alt+Shift+Z, Alt+L, F7 ... did nothing. The key
 * whose event has to be sent again as an ordinary one after the syllable is committed; null = leave it.
 */
export function hiddenShortcutKey(e: Pick<KeyboardEvent, 'key' | 'code' | 'isComposing' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>): string | null {
  if (!e.isComposing && e.key !== 'Process') return null;
  const mod = e.ctrlKey || e.altKey || e.metaKey;
  if (!mod && !/^F[0-9]/.test(e.code)) return null;
  if (e.ctrlKey && !e.altKey && !e.shiftKey && CLIPBOARD_KEYS.has(e.code)) return null;
  return physicalKey(e.code);
}
