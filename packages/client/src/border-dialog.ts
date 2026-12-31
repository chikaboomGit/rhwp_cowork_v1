// 셀 테두리/배경 > 테두리 as in Hangul (user report 2026-12-31, with a picture of its dialog): the line on the left, on the right a
// preview of the block with a button for every direction around it (왼쪽, 가운데 세로선, 오른쪽 above; 위쪽, 가운데 가로선, 아래쪽 beside;
// 모두, 바깥쪽, 안쪽 below). rhwp's tab knew four directions only: 바깥쪽 did the same as 모두, 안쪽 nothing.

import { INSIDE, leastWidth, LINE_WIDTHS, LineChoice, OUTSIDE, type BlockLines, type Line, type Side } from './cell-borders.ts';
import type { BorderTab, BorderTabParts } from './rhwp-adapter.ts';

const SVG = 'http://www.w3.org/2000/svg';
const TYPES = [
  '선 없음', '실선', '파선', '점선', '일점쇄선', '이점쇄선', '긴 파선', '원형 점선', '이중 실선', '얇고 굵은 이중선', '굵고 얇은 이중선', '삼중선',
];
/** The preview: the square of the block in a picture of this size. */
const VIEW = 180;
const EDGE = 8;

type Point = [number, number];
const [A, M, B] = [EDGE, VIEW / 2, VIEW - EDGE];
const PLACE: Record<Side, [Point, Point]> = {
  left: [[A, A], [A, B]],
  vertical: [[M, A], [M, B]],
  right: [[B, A], [B, B]],
  top: [[A, A], [B, A]],
  horizontal: [[A, M], [B, M]],
  bottom: [[A, B], [B, B]],
};

const BUTTONS: Array<{ name: string; sides: readonly Side[]; at: string; label?: boolean }> = [
  { name: '왼쪽', sides: ['left'], at: 'left' },
  { name: '가운데 세로선', sides: ['vertical'], at: 'vertical' },
  { name: '오른쪽', sides: ['right'], at: 'right' },
  { name: '위쪽', sides: ['top'], at: 'top' },
  { name: '가운데 가로선', sides: ['horizontal'], at: 'horizontal' },
  { name: '아래쪽', sides: ['bottom'], at: 'bottom' },
  { name: '모두', sides: [...OUTSIDE, ...INSIDE], at: 'all', label: true },
  { name: '바깥쪽', sides: OUTSIDE, at: 'outside', label: true },
  { name: '안쪽', sides: INSIDE, at: 'inside', label: true },
];

function svg(width: number, height: number, cls: string): SVGSVGElement {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', `0 0 ${width} ${height}`);
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  return s;
}

function stroke(to: SVGElement, a: Point, b: Point, attrs: Record<string, string | number>): void {
  const l = document.createElementNS(SVG, 'line');
  [l.x1, l.y1, l.x2, l.y2].forEach((v, i) => (v.baseVal.value = [...a, ...b][i]!));
  for (const [k, v] of Object.entries(attrs)) l.setAttribute(k, String(v));
  to.appendChild(l);
}

/** Draws a line of the document `px` thick from a to b (across or down), made of several strokes if it is one of those. */
function drawLine(to: SVGElement, a: Point, b: Point, type: number, px: number, color: string): void {
  if (type === 0) return;
  // offset across the line and thickness of its strokes, as shares of the whole
  const parts: Array<[number, number]> =
    type === 8 ? [[-0.33, 0.33], [0.33, 0.33]]
    : type === 9 ? [[-0.4, 0.2], [0.25, 0.5]]
    : type === 10 ? [[-0.25, 0.5], [0.4, 0.2]]
    : type === 11 ? [[-0.42, 0.15], [0, 0.35], [0.42, 0.15]]
    : [[0, 1]];
  const whole = Math.max(px, parts.length === 3 ? 7 : parts.length === 2 ? 4 : 1);
  const w = Math.max(1, px);
  const dash: Record<number, string> = {
    2: `${w * 2 + 3} ${w + 2}`, 3: `${w} ${w + 1}`, 4: `${w * 2 + 6} ${w + 2} ${w} ${w + 2}`,
    5: `${w * 2 + 6} ${w + 2} ${w} ${w + 2} ${w} ${w + 2}`, 6: `${w * 3 + 9} ${w + 3}`, 7: `0 ${w * 2 + 2}`,
  };
  const down = a[0] === b[0];
  for (const [offset, share] of parts) {
    const o = offset * whole;
    const move = ([x, y]: Point): Point => (down ? [x + o, y] : [x, y + o]);
    stroke(to, move(a), move(b), {
      stroke: color, 'stroke-width': type === 7 ? w + 1 : Math.max(0.8, share * whole),
      ...(dash[type] ? { 'stroke-dasharray': dash[type]! } : {}), ...(type === 7 ? { 'stroke-linecap': 'round' } : {}),
    });
  }
}

const thickness = (line: Line, most: number) => Math.min(most, Math.max(1, (LINE_WIDTHS[line.width] ?? 0.1) * 3.4));

function row(name: string, ...fields: HTMLElement[]): HTMLElement {
  const r = document.createElement('div');
  r.className = 'dialog-row rc-bd-row';
  const l = document.createElement('span');
  l.className = 'dialog-label';
  l.textContent = name;
  r.append(l, ...fields);
  return r;
}

let made = 0;

export function buildBorderTab(parts: BorderTabParts): BorderTab {
  const choice = new LineChoice(parts.lines());

  // 종류: every line at a glance, chosen with one click or the arrow keys
  const types = document.createElement('div');
  types.className = 'rc-bd-types';
  types.setAttribute('role', 'radiogroup');
  types.setAttribute('aria-label', '종류');
  const group = `rcBorderType${++made}`;
  const radios = TYPES.map((name, type) => {
    const label = document.createElement('label');
    label.title = name;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = group;
    input.value = String(type);
    input.setAttribute('aria-label', name);
    label.append(input);
    if (type === 0) label.append('없음');
    else {
      const s = svg(44, 12, 'rc-bd-sample');
      drawLine(s, [2, 6], [42, 6], type, type === 11 ? 7 : type >= 8 ? 5 : 1.4, 'currentColor');
      label.append(s);
    }
    types.append(label);
    return input;
  });
  const width = document.createElement('select');
  width.className = 'dialog-select';
  width.append(...LINE_WIDTHS.map((mm, i) => new Option(`${mm}mm`, String(i))));
  const color = document.createElement('input');
  color.type = 'color';
  color.className = 'rc-bd-color';
  const now = document.createElement('label');
  now.className = 'dialog-checkbox rc-bd-now';
  const immediate = document.createElement('input');
  immediate.type = 'checkbox';
  immediate.checked = choice.immediate;
  now.append(immediate, '선 모양 바로 적용(I)');
  now.title = '켜면 종류·굵기·색을 고르는 순간 눌려 있는 단추의 선이 바뀝니다. 끄면 단추를 다시 눌러야 바뀝니다.';
  const line = document.createElement('div');
  line.className = 'rc-bd-line';
  line.append(row('종류', types), row('굵기', width), row('색', color), now);

  const preview = svg(VIEW, VIEW, 'rc-bd-preview');
  const area = document.createElement('div');
  area.className = 'rc-bd-area';
  area.append(preview);
  const buttons = BUTTONS.map(({ name, sides, at, label }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `rc-bd-btn rc-bd-${at}`;
    b.title = name;
    b.setAttribute('aria-label', name);
    const s = svg(VIEW, VIEW, 'rc-bd-icon');
    for (const side of Object.keys(PLACE) as Side[]) if (!sides.includes(side)) stroke(s, ...PLACE[side], { class: 'rc-bd-rest' });
    for (const side of sides) stroke(s, ...PLACE[side], { class: 'rc-bd-own' });
    b.append(s);
    if (label) b.append(name);
    b.addEventListener('click', () => {
      choice.press(sides);
      draw();
    });
    area.append(b);
    return { b, sides };
  });
  const note = document.createElement('div');
  note.className = 'rc-bd-note';

  const draw = () => {
    preview.replaceChildren();
    const single = !choice.has(INSIDE);
    let differ = false;
    // thin lines first: a thick one covers the ends of its neighbours
    const order = (Object.keys(PLACE) as Side[]).sort((a, b) => (choice.shown(a)?.width ?? 0) - (choice.shown(b)?.width ?? 0));
    for (const side of order) {
      const l = choice.shown(side);
      if (l === undefined) continue;
      if (l === null) differ = true;
      if (!l || l.type === 0) stroke(preview, ...PLACE[side], { class: l ? 'rc-bd-none' : 'rc-bd-differ' });
      else drawLine(preview, ...PLACE[side], l.type, thickness(l, 9), l.color);
    }
    for (const { b, sides } of buttons) {
      b.disabled = !choice.has(sides);
      b.setAttribute('aria-pressed', String(choice.isDown(sides)));
    }
    note.textContent = differ ? '회색 선: 칸마다 선이 다름' : single && parts.asOne ? '고른 칸 전체를 하나의 셀로 보고 바깥쪽에만 적용합니다.' : '';
    radios[choice.style.type]!.checked = true;
    width.value = String(choice.style.width);
    color.value = choice.style.color;
    width.disabled = color.disabled = choice.style.type === 0;
  };

  let raised: { from: number; to: number } | null = null; // the width we changed for a line made of several
  for (const input of radios) {
    input.addEventListener('change', () => {
      const type = Number(input.value);
      const least = leastWidth(type);
      let w = choice.style.width;
      if (raised && w === raised.to) w = raised.from;
      raised = w < least ? { from: w, to: least } : null;
      choice.restyle({ type, width: Math.max(w, least) });
      draw();
    });
  }
  width.addEventListener('change', () => {
    raised = null;
    choice.restyle({ width: Number(width.value) });
    draw();
  });
  color.addEventListener('input', () => {
    choice.restyle({ color: color.value });
    draw();
  });
  immediate.addEventListener('change', () => (choice.immediate = immediate.checked));

  const element = document.createElement('div');
  element.className = 'tcp-tab-content';
  const section = document.createElement('div');
  section.className = 'dialog-section rc-bd';
  const right = document.createElement('div');
  right.append(area, note);
  section.append(line, right);
  element.append(section, parts.scope);
  draw();
  return {
    element,
    chosen: () => choice.chosen(),
    refresh: (lines: BlockLines) => {
      choice.reset(lines);
      draw();
    },
  };
}
