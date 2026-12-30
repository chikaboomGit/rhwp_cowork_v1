// Progress dialog for long operations that block the page: large pastes on this PC
// and large remote edits from others. rhwp applies a paste in one synchronous call,
// so the bar moves by stages (its animation runs on the compositor while the page
// is busy); sending shows the real WebSocket progress and the end shows page counts.

import { pageCount, textarea } from './rhwp-adapter.ts';

/** Pastes larger than this (characters of HTML or text) get the progress dialog. */
const BIG_PASTE = 100_000;

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class BusyDialog {
  private el: HTMLDivElement | null = null;
  private hideTimer = 0;

  /** `steps`: stage names; `active`: index of the current one; `percent`: determinate bar. */
  show(title: string, detail: string, steps: string[] = [], active = -1, percent?: number): void {
    window.clearTimeout(this.hideTimer);
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.id = 'rc-busy';
      this.el.setAttribute('role', 'alertdialog');
      this.el.setAttribute('aria-live', 'polite');
      document.body.appendChild(this.el);
    }
    const box = document.createElement('div');
    box.className = 'rc-busy-box';
    const h = document.createElement('div');
    h.className = 'rc-busy-title';
    h.textContent = title;
    const bar = document.createElement('div');
    bar.className = 'rc-busy-bar';
    const fill = document.createElement('div');
    if (percent === undefined) fill.className = 'rc-busy-fill rc-busy-indeterminate';
    else {
      fill.className = 'rc-busy-fill';
      fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    }
    bar.appendChild(fill);
    const list = document.createElement('ol');
    list.className = 'rc-busy-steps';
    steps.forEach((s, i) => {
      const li = document.createElement('li');
      li.textContent = s;
      li.dataset.state = i < active ? 'done' : i === active ? 'active' : 'todo';
      list.appendChild(li);
    });
    const p = document.createElement('div');
    p.className = 'rc-busy-detail';
    p.textContent = detail;
    box.append(h, bar);
    if (steps.length) box.appendChild(list);
    box.appendChild(p);
    this.el.replaceChildren(box);
  }

  hide(afterMs = 0): void {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.el?.remove();
      this.el = null;
    }, afterMs);
  }
}

export interface PasteProgressDeps {
  busy: BusyDialog;
  /** Co-editing is running (sending stage is shown only then). */
  online(): boolean;
  /** Local edits not yet acknowledged by the host. */
  pending(): boolean;
  bufferedAmount(): number;
}

const STEPS = ['내용 확인', '문서에 넣고 쪽 나누기', '다른 참여자에게 보내기', '완료'];

/** Rough paragraph count of clipboard HTML / text, for the message only. */
function paragraphsOf(html: string, text: string): number {
  if (html) return (html.match(/<(p|li|tr|h[1-6])\b/gi) ?? []).length || 1;
  return text.split(/\r?\n/).length;
}

/**
 * Large pastes: show the dialog first, then hand the same clipboard data to rhwp-studio's own
 * paste handler (re-dispatched as a synthetic event, so its paste logic is unchanged).
 */
export function installPasteProgress(deps: PasteProgressDeps): void {
  let replaying = false;
  document.addEventListener(
    'paste',
    (e) => {
      if (replaying || e.target !== textarea() || !e.clipboardData) return;
      const dt = e.clipboardData;
      if ([...dt.items].some((i) => i.kind === 'file')) return; // pictures: unchanged
      const html = dt.getData('text/html');
      const text = dt.getData('text/plain');
      // our own copies carry a table's looks in a comment: that is no text to paste
      const size = Math.max(html.replace(/<!--[\s\S]*?-->/g, '').length, text.length);
      if (size < BIG_PASTE) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const copy = new DataTransfer();
      for (const type of dt.types) if (type !== 'Files') copy.setData(type, dt.getData(type));
      void run(copy, paragraphsOf(html, text), size);
    },
    true,
  );

  async function run(copy: DataTransfer, paras: number, size: number): Promise<void> {
    const { busy } = deps;
    const kb = Math.round(size / 1024).toLocaleString();
    const before = pageCount();
    busy.show('붙여넣는 중', `문단 약 ${paras.toLocaleString()}개 (${kb} KB)를 확인했습니다.`, STEPS, 0);
    await frame();
    busy.show(
      '붙여넣는 중',
      `문단 약 ${paras.toLocaleString()}개를 문서에 넣고 쪽을 나누고 있습니다. 분량이 많으면 수십 초 걸리며, 그동안 화면이 멈춘 것처럼 보일 수 있습니다.`,
      STEPS,
      1,
    );
    await frame();
    await frame();
    const ta = textarea();
    replaying = true;
    try {
      ta?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: copy, bubbles: true, cancelable: true }));
    } finally {
      replaying = false;
    }
    await frame();
    const after = () => pageCount();
    if (deps.online()) {
      // sending: real progress from the WebSocket buffer, then the host's acknowledgement
      let total = deps.bufferedAmount();
      const started = Date.now();
      while (deps.pending() && Date.now() - started < 10 * 60_000) {
        const left = deps.bufferedAmount();
        total = Math.max(total, left);
        const pct = total > 0 ? Math.round(((total - left) / total) * 100) : 100;
        busy.show(
          '붙여넣는 중',
          left > 0 ? `현재 ${after().toLocaleString()}쪽까지 붙여넣었습니다. 다른 참여자에게 보내는 중… ${pct}%` : `현재 ${after().toLocaleString()}쪽까지 붙여넣었습니다. 호스트의 확인을 기다리는 중…`,
          STEPS,
          2,
          left > 0 ? pct : 100,
        );
        await sleep(150);
      }
    }
    const n = after();
    busy.show('붙여넣기 완료', before && n > before ? `${n.toLocaleString()}쪽까지 붙여넣었습니다 (${(n - before).toLocaleString()}쪽 늘어남).` : `${n.toLocaleString()}쪽 문서에 붙여넣었습니다.`, STEPS, 4, 100);
    busy.hide(2500);
  }
}

/** Progress of a large edit from another user (announced by the session before the apply). */
export function showRemoteBusy(busy: BusyDialog, phase: 'start' | 'end', who: string, bytes: number): void {
  if (phase === 'start') {
    busy.show(
      '다른 사용자의 편집 반영 중',
      `${who}님이 붙여넣은 큰 내용(${Math.round(bytes / 1024).toLocaleString()} KB)을 이 화면에 반영하고 있습니다. 잠시 기다려 주세요.`,
    );
  } else {
    busy.show('반영 완료', `${who}님의 편집을 반영했습니다. 현재 ${pageCount().toLocaleString()}쪽입니다.`, [], -1, 100);
    busy.hide(1500);
  }
}
