// Which key a shortcut was when the Korean IME hides it (pure: unit tests run it in Node, hwp-keymap.ts uses it).

const PUNCTUATION: Record<string, string> = { Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', NumpadAdd: '+', NumpadSubtract: '-' };

/** The character of a physical key without the IME's or Shift's part in it (as shortcuts name it); null for others. */
export function physicalKey(code: string): string | null {
  const m = /^(?:Key([A-Z])|Digit([0-9])|(F[0-9]{1,2})|(Enter|Delete|Backspace))$/.exec(code);
  if (m) return m[1]?.toLowerCase() ?? m[2] ?? m[3] ?? m[4] ?? null;
  return PUNCTUATION[code] ?? null;
}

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
