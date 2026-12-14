// Overlays drawn on top of the pages: other users' locks (Etherpad-style bars
// with a name tag) and authorship highlights (who typed what). Nothing here
// touches the document; positions come from rhwp's selection geometry.

import type { LockEntry, ParaAddr } from '../../protocol/src/index.ts';
import type { CoworkSession } from './session.ts';
import { bodyKeyOf, mainDoc, pageRectToScreen, paraLength, scrollContent, selectionRects, visibleBodyWindow } from './rhwp-adapter.ts';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MAX_HIGHLIGHT_RUNS = 4000;

/** Dark text on light author colours, white on dark ones (colours can be mixed freely). */
function textOn(color: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return '#111';
  const [r, g, b] = [m[1]!, m[2]!, m[3]!].map((x) => parseInt(x, 16));
  return 0.299 * r! + 0.587 * g! + 0.114 * b! < 140 ? '#fff' : '#111';
}

function layer(id: string, z: number): HTMLDivElement {
  let el = document.getElementById(id) as HTMLDivElement | null;
  const host = scrollContent();
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'rc-layer';
    el.style.zIndex = String(z);
  }
  if (host && el.parentElement !== host) {
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.appendChild(el);
  }
  return el;
}

function paraBoxes(a: ParaAddr, from = 0, to?: number): Box[] {
  const doc = mainDoc();
  if (!doc) return [];
  const end = to ?? Math.max(1, paraLength(doc, a));
  const out: Box[] = [];
  for (const r of selectionRects(a, from, end)) {
    const b = pageRectToScreen(r);
    if (b && b.width >= 0 && b.height > 0) out.push(b);
  }
  return out;
}

function union(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map((b) => b.left));
  const top = Math.min(...boxes.map((b) => b.top));
  const right = Math.max(...boxes.map((b) => b.left + b.width));
  const bottom = Math.max(...boxes.map((b) => b.top + b.height));
  return { left, top, width: right - left, height: bottom - top };
}

/** Visible vertical band of the scroll content (with a margin), to skip off-screen work. */
function viewport(): { top: number; bottom: number } {
  const sc = document.getElementById('scroll-container');
  if (!sc) return { top: -Infinity, bottom: Infinity };
  return { top: sc.scrollTop - 600, bottom: sc.scrollTop + sc.clientHeight + 600 };
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ locks

export class LockOverlay {
  private session: CoworkSession;
  private frame = 0;

  constructor(session: CoworkSession) {
    this.session = session;
  }

  schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  private render(): void {
    const el = layer('rc-locks', 30);
    el.replaceChildren();
    const me = this.session.you?.id;
    for (const e of this.session.locks()) {
      if (e.owner === me) continue;
      const box = this.boxOf(e);
      if (!box) continue;
      const color = this.session.userColor(e.owner);
      const bar = document.createElement('div');
      bar.className = 'rc-lock-bar';
      bar.style.cssText = `left:${box.left - 8}px;top:${box.top}px;height:${box.height}px;background:${color}`;
      const tag = document.createElement('div');
      tag.className = 'rc-lock-tag';
      tag.style.cssText = `left:${box.left - 8}px;top:${box.top - 18}px;background:${color};color:${textOn(color)}`;
      const what = e.target.t === 'region' ? ' (표·개체)' : e.target.t === 'range' ? ' (여러 문단)' : '';
      tag.textContent = `${this.session.userName(e.owner)}${what}`;
      if (e.target.t !== 'para') {
        const outline = document.createElement('div');
        outline.className = 'rc-lock-outline';
        outline.style.cssText = `left:${box.left - 4}px;top:${box.top - 2}px;width:${box.width + 8}px;height:${box.height + 4}px;border-color:${color}`;
        el.appendChild(outline);
      }
      el.append(bar, tag);
    }
  }

  private boxOf(e: LockEntry): Box | null {
    const t = e.target;
    switch (t.t) {
      case 'para':
        return union(paraBoxes(t.addr));
      case 'region': {
        // the control's own geometry is not exposed: mark its first cell and anchor paragraph
        const probe: ParaAddr = { sec: t.anchor.sec, path: [...t.anchor.path, { para: t.anchor.para, ctrl: t.ctrl, cell: 0 }], para: 0 };
        return union([...paraBoxes(probe), ...paraBoxes(t.anchor)]);
      }
      case 'range': {
        const boxes: Box[] = [];
        for (let p = t.from; p <= t.to && p - t.from < 200; p++) boxes.push(...paraBoxes({ ...t.container, para: p }));
        return union(boxes);
      }
      case 'doc':
        return null; // shown as a banner
    }
  }
}

// ------------------------------------------------------------- highlights

interface HitBox extends Box {
  author: string;
  ts: number;
}

export class HighlightOverlay {
  private session: CoworkSession;
  private frame = 0;
  private hits: HitBox[] = [];
  private tip: HTMLDivElement;
  enabled = localStorage.getItem('rc-highlight') !== '0';

  constructor(session: CoworkSession) {
    this.session = session;
    this.tip = document.createElement('div');
    this.tip.className = 'rc-tip';
    document.body.appendChild(this.tip);
    document.addEventListener('mousemove', (ev) => this.hover(ev), { passive: true });
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    localStorage.setItem('rc-highlight', on ? '1' : '0');
    this.schedule();
  }

  schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  private render(): void {
    const el = layer('rc-highlights', 5);
    el.replaceChildren();
    this.hits = [];
    const attr = this.session.attribution();
    if (!this.enabled || !attr) return;
    const vp = viewport();
    // geometry only for paragraphs on (or next to) the visible pages: a large paste attributes
    // thousands of paragraphs, and measuring each one froze the editor for tens of seconds
    const win = visibleBodyWindow();
    const frag = document.createDocumentFragment();
    let n = 0;
    for (const { addr, runs } of attr.entries()) {
      const key = bodyKeyOf(addr);
      if (win && key !== null && (key < win.from - 1 || key > win.to)) continue;
      for (const run of runs) {
        if (++n > MAX_HIGHLIGHT_RUNS) break;
        const color = this.session.userColor(run.author);
        for (const b of paraBoxes(addr, run.start, run.end)) {
          if (b.top + b.height < vp.top || b.top > vp.bottom) continue;
          const d = document.createElement('div');
          d.className = 'rc-hl';
          d.style.cssText = `left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;background:${color}`;
          frag.appendChild(d);
          this.hits.push({ ...b, author: run.author, ts: run.ts });
        }
      }
    }
    el.appendChild(frag);
  }

  private hover(ev: MouseEvent): void {
    const host = scrollContent();
    if (!host || !this.hits.length) {
      this.tip.style.display = 'none';
      return;
    }
    const r = host.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const y = ev.clientY - r.top;
    const hit = this.hits.find((b) => x >= b.left && x <= b.left + b.width && y >= b.top && y <= b.top + b.height);
    if (!hit) {
      this.tip.style.display = 'none';
      return;
    }
    this.tip.textContent = `작성: ${this.session.userName(hit.author)} · ${hhmm(hit.ts)}`;
    this.tip.style.display = 'block';
    this.tip.style.left = `${ev.clientX + 12}px`;
    this.tip.style.top = `${ev.clientY + 14}px`;
  }
}
