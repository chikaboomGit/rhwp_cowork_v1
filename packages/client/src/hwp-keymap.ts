// Hancom Hangul style chord shortcuts (Ctrl+N, x) mapped to rhwp-studio commands.
// Browsers reserve Ctrl+N (new window), so rhwp-studio moved its chords to Ctrl+M, x but
// handles only A, Z, N, S and M there. We take both Ctrl+N (desktop app: no menu
// accelerators, the key reaches the page) and Ctrl+M (browsers) before rhwp sees them, so
// the same second keys work with either prefix. rhwp never sees the first key, so its own
// pending-chord state cannot leak into the next keystroke.
// Keys are matched by physical key (KeyboardEvent.code), so the Korean IME state
// does not matter.

import { dispatchCommand, toast } from './rhwp-adapter.ts';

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
const MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta', 'Process'];

export function installHwpKeymap(opts: { desktop: boolean }): void {
  let pending = 0;
  window.addEventListener(
    'keydown',
    (e) => {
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
