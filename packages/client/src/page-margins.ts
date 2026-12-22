// 편집 용지 (F7) margins laid out as in Hangul (user request 2026-12-22): a page preview in the middle,
// 위쪽/머리말 above it, 왼쪽/제본 on its left, 오른쪽 on its right, 꼬리말/아래쪽 below. The boxes are
// rhwp's own (moved, not copied: [설정] reads them), each with ▲▼ buttons. They are placed in reading
// order (top to bottom, left to right) so Tab follows it: 위쪽, 머리말, 왼쪽, 오른쪽, 제본, 꼬리말, 아래쪽.

import type { MarginKey, PageSetupParts } from './rhwp-adapter.ts';

const SVG = 'http://www.w3.org/2000/svg';
/** The preview's drawing area (CSS keeps the box this size) and the room the page may take in it. */
const VIEW = 150;
const PAGE_MAX_W = 100;
const PAGE_MAX_H = 124;
/** Text lines in the preview: a paragraph is three long lines and a short one, then a blank line. */
const LINE_GAP = 3; // whole pixels: even lines
const PARAGRAPH = [1, 1, 1, 0.55, 0];

/** Moves rhwp's margin boxes into the Hangul layout and returns the preview's redraw. */
export function arrangePageMargins(parts: PageSetupParts): () => void {
  // label and unit first: moving a box changes its neighbours
  const pieces = new Map<MarginKey, { label: HTMLElement; box: HTMLElement }>();
  for (const key of Object.keys(parts.margins) as MarginKey[]) {
    const input = parts.margins[key];
    const label = input.previousElementSibling instanceof HTMLElement ? input.previousElementSibling : document.createElement('span');
    const unit = input.nextElementSibling;
    label.classList.add('rc-mg-label');
    label.addEventListener('click', () => { input.focus(); input.select(); });
    pieces.set(key, { label, box: spinBox(input, unit) });
  }
  const get = (key: MarginKey) => pieces.get(key)!;
  const row = (key: MarginKey) => {
    const r = document.createElement('div');
    r.className = `rc-mg-row rc-mg-${key}`;
    r.append(get(key).label, get(key).box);
    return r;
  };
  const place = (key: MarginKey) => {
    get(key).label.classList.add(`rc-mg-${key}-label`);
    get(key).box.classList.add(`rc-mg-${key}`);
    return [get(key).label, get(key).box];
  };

  const preview = document.createElement('div');
  preview.className = 'rc-mg-preview';
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${VIEW} ${VIEW}`);
  svg.setAttribute('aria-hidden', 'true');
  preview.appendChild(svg);

  const root = document.createElement('div');
  root.className = 'rc-margins';
  root.append(row('top'), row('header'), preview, ...place('left'), ...place('right'), ...place('gutter'), row('footer'), row('bottom'));
  parts.grid.replaceWith(root);

  let queued = false;
  const redraw = () => {
    queued = false;
    drawPreview(svg, parts);
  };
  // paper, orientation, binding and margins: rhwp updates its boxes before the event reaches the body
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(redraw);
  };
  parts.body.addEventListener('input', later);
  parts.body.addEventListener('change', later);
  fillBindingIcons(parts.bindingIcons);
  return redraw;
}

type Shape = [tag: string, attrs: Record<string, string | number>];
const PAGE = { fill: '#fff', stroke: '#748bc9', 'stroke-width': 1.2 };
const TEXT = { stroke: '#bbc', 'stroke-width': 1 };
const FOLD = { stroke: '#335095', 'stroke-width': 1.5, 'stroke-dasharray': '2,2' };
/**
 * rhwp's own 제본 pictures (BINDING_ICONS in page-setup-dialog.ts), drawn here: their markup has no xmlns, so
 * rhwp's SVG parser drops them and the three choices show no picture (user request 2026-12-22).
 */
const BINDING_PICTURES: Array<{ w: number; shapes: Shape[] }> = [
  { w: 24, shapes: [ // 한쪽
    ['rect', { x: 1, y: 1, width: 22, height: 30, rx: 1.5, ...PAGE }],
    ['line', { x1: 5, y1: 7, x2: 19, y2: 7, ...TEXT }],
    ['line', { x1: 5, y1: 10, x2: 19, y2: 10, ...TEXT }],
    ['line', { x1: 5, y1: 13, x2: 15, y2: 13, ...TEXT }],
  ] },
  { w: 32, shapes: [ // 맞쪽
    ['rect', { x: 1, y: 1, width: 13, height: 30, rx: 1.5, ...PAGE }],
    ['rect', { x: 18, y: 1, width: 13, height: 30, rx: 1.5, ...PAGE }],
    ['line', { x1: 14, y1: 4, x2: 14, y2: 28, ...FOLD }],
  ] },
  { w: 24, shapes: [ // 위로
    ['rect', { x: 1, y: 1, width: 22, height: 13, rx: 1.5, ...PAGE }],
    ['rect', { x: 1, y: 18, width: 22, height: 13, rx: 1.5, ...PAGE }],
    ['line', { x1: 4, y1: 15, x2: 20, y2: 15, ...FOLD }],
  ] },
];

/**
 * Draws the 제본 pictures, replacing what rhwp left there: an `svg` element outside the SVG namespace, which
 * draws nothing. A spot holding a real SVG (an rhwp that draws them itself) is left alone.
 */
function fillBindingIcons(spots: HTMLElement[]): void {
  spots.forEach((spot, i) => {
    const pic = BINDING_PICTURES[i];
    if (!pic || [...spot.children].some((c) => c instanceof SVGSVGElement)) return;
    spot.replaceChildren();
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('width', String(pic.w));
    svg.setAttribute('height', '32');
    svg.setAttribute('viewBox', `0 0 ${pic.w} 32`);
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of pic.shapes) {
      const el = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      svg.appendChild(el);
    }
    spot.appendChild(svg);
  });
}

/** A Hangul-style number box: the value, its unit and ▲▼ (hold to repeat), all inside one border. */
function spinBox(input: HTMLInputElement, unit: Element | null): HTMLElement {
  // typed values shown as rhwp shows them (one decimal), after rhwp's own clamp on change
  input.addEventListener('change', () => {
    const v = parseFloat(input.value);
    if (input.value !== '' && Number.isFinite(v)) input.value = v.toFixed(decimals(input));
  });
  const box = document.createElement('span');
  box.className = 'rc-spin';
  box.append(input);
  if (unit) box.append(unit);
  const buttons = document.createElement('span');
  buttons.className = 'rc-spin-btns';
  buttons.append(spinButton(input, 1), spinButton(input, -1));
  box.append(buttons);
  return box;
}

function spinButton(input: HTMLInputElement, dir: 1 | -1): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.tabIndex = -1;
  b.className = dir > 0 ? 'rc-spin-up' : 'rc-spin-down';
  b.setAttribute('aria-label', dir > 0 ? '늘리기' : '줄이기');
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 8 5');
  svg.setAttribute('width', '8');
  svg.setAttribute('height', '5');
  const p = document.createElementNS(SVG, 'polyline');
  p.setAttribute('points', dir > 0 ? '0.5,4.5 4,1 7.5,4.5' : '0.5,0.5 4,4 7.5,0.5');
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.2');
  svg.appendChild(p);
  b.appendChild(svg);
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); // the focus stays in (or moves to) the box, not the button
    input.focus();
    stepBox(input, dir);
    let timer = window.setTimeout(function again() {
      stepBox(input, dir);
      timer = window.setTimeout(again, 60);
    }, 400);
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      b.removeEventListener('pointerleave', stop);
    };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    b.addEventListener('pointerleave', stop);
  });
  return b;
}

/** One step of the box's own `step` (rhwp: 0.1 mm), kept within min/max, shown with rhwp's one decimal. */
function stepBox(input: HTMLInputElement, dir: 1 | -1): void {
  const step = Number(input.step) > 0 ? Number(input.step) : 1;
  const min = input.min === '' ? -Infinity : Number(input.min);
  const max = input.max === '' ? Infinity : Number(input.max);
  const next = Math.round(((parseFloat(input.value) || 0) + dir * step) / step) * step;
  input.value = Math.min(max, Math.max(min, next)).toFixed(decimals(input));
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function decimals(input: HTMLInputElement): number {
  return Math.max(1, (input.step.split('.')[1] ?? '').length);
}

/** The page at the paper's proportions, its text where the body goes (margins, header, footer, binding). */
function drawPreview(svg: SVGSVGElement, parts: PageSetupParts): void {
  const mm = (input: HTMLInputElement) => Math.max(0, parseFloat(input.value) || 0);
  const w = mm(parts.width);
  const h = mm(parts.height);
  svg.replaceChildren();
  if (!(w > 0 && h > 0)) return;
  const s = Math.min(PAGE_MAX_W / w, PAGE_MAX_H / h);
  const pw = w * s;
  const ph = h * s;
  const x0 = Math.round((VIEW - pw) / 2) + 0.5;
  const y0 = Math.round((VIEW - ph) / 2) + 0.5;
  const rect = (x: number, y: number, rw: number, rh: number, cls: string) => {
    const r = document.createElementNS(SVG, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(rw));
    r.setAttribute('height', String(rh));
    r.setAttribute('class', cls);
    svg.appendChild(r);
  };
  rect(x0 + 2, y0 + 2, pw, ph, 'rc-mg-shadow');
  rect(x0, y0, pw, ph, 'rc-mg-page');

  const m = parts.margins;
  const top = parts.binding() === 2 ? mm(m.gutter) : 0; // 위로: the binding is at the top
  const left = x0 + (mm(m.left) + (top ? 0 : mm(m.gutter))) * s;
  const right = x0 + pw - mm(m.right) * s;
  const first = y0 + (mm(m.top) + mm(m.header) + top) * s;
  const last = y0 + ph - (mm(m.bottom) + mm(m.footer)) * s;
  if (right - left < 4 || last - first < 2) return;
  let d = '';
  for (let i = 0, y = Math.ceil(first) + 1.5; y <= last; i++, y += LINE_GAP) {
    const part = PARAGRAPH[i % PARAGRAPH.length];
    if (part) d += `M${left.toFixed(1)} ${y}H${(left + (right - left) * part).toFixed(1)}`;
  }
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  path.setAttribute('class', 'rc-mg-lines');
  svg.appendChild(path);
}
