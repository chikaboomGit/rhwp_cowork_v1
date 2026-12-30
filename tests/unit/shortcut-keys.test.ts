// Shortcuts pressed while the Korean IME is on (user report 2026-12-30: Alt+Shift+Z / A did nothing).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiddenShortcutKey, physicalKey } from '../../packages/client/src/shortcut-keys.ts';

const ev = (code: string, mods = '', over: Partial<{ key: string; isComposing: boolean }> = {}) => ({
  key: 'Process',
  code,
  isComposing: false,
  ctrlKey: mods.includes('c'),
  altKey: mods.includes('a'),
  shiftKey: mods.includes('s'),
  metaKey: mods.includes('m'),
  ...over,
});

test('physical keys are named the way shortcuts name them', () => {
  assert.deepEqual(['KeyZ', 'Digit0', 'F7', 'Enter', 'BracketLeft', 'NumpadAdd'].map(physicalKey), ['z', '0', 'F7', 'Enter', '[', '+']);
  assert.deepEqual(['Space', 'ArrowUp', 'ShiftLeft', 'Tab', ''].map(physicalKey), [null, null, null, null, null]);
});

test('shortcuts hidden by the IME are recognised; typing and the browser clipboard are left alone', () => {
  assert.equal(hiddenShortcutKey(ev('KeyZ', 'as')), 'z');
  assert.equal(hiddenShortcutKey(ev('KeyL', 'a')), 'l');
  assert.equal(hiddenShortcutKey(ev('KeyA', 'as', { key: 'A', isComposing: true })), 'a');
  assert.equal(hiddenShortcutKey(ev('F7')), 'F7');
  assert.equal(hiddenShortcutKey(ev('KeyZ', 'as', { key: 'Z' })), null, 'an ordinary key event goes its ordinary way');
  assert.equal(hiddenShortcutKey(ev('KeyR')), null, 'a letter being composed');
  assert.equal(hiddenShortcutKey(ev('KeyR', 's')), null, 'a double consonant being composed');
  assert.equal(hiddenShortcutKey(ev('KeyC', 'c')), null);
  assert.equal(hiddenShortcutKey(ev('KeyV', 'c')), null);
  assert.equal(hiddenShortcutKey(ev('KeyC', 'cs')), 'c');
});
