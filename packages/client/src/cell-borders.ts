// The lines of a block of cells, as 셀 테두리/배경 of Hangul sees them (user report 2026-12-31): left, right, top, bottom,
// and the lines between its cells (가운데 세로선 / 가로선). What each direction shows now, what the buttons of the dialog do,
// and which cells have to change. Pure: no DOM, no rhwp (border-dialog.ts draws it, rhwp-adapter.ts reads and writes it).
//
// A line between two cells is stored by both of them, and "하나의 셀처럼 적용" (a zone) keeps lines of its own on the table that are
// drawn over those of the cells (docs/rhwp-internals.md 12-11).

import type { CellRect } from './table-clip.ts';
import type { CellPlace } from './table-size.ts';

/** `type` 0 = no line, 1 solid … 11 triple; `width` = index into LINE_WIDTHS; `color` = #rrggbb. */
export interface Line {
  type: number;
  width: number;
  color: string;
}

/** Of a cell or a zone: left, right, top, bottom (rhwp's order). */
export type Lines = readonly [Line, Line, Line, Line];

export type Side = 'left' | 'right' | 'top' | 'bottom' | 'vertical' | 'horizontal';
export const OUTSIDE: readonly Side[] = ['left', 'right', 'top', 'bottom'];
export const INSIDE: readonly Side[] = ['vertical', 'horizontal'];

/** Line per direction; null = its lines differ. A direction the block does not have is missing. */
export type BlockLines = Partial<Record<Side, Line | null>>;

export const NO_LINE: Line = { type: 0, width: 0, color: '#000000' };

/** What the document can store, in mm. */
export const LINE_WIDTHS = [0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 1, 1.5, 2, 3, 4, 5];

/**
 * The thinnest useful width of a line made of several: Hangul sets 2 mm for the triple line by itself (its help), and its
 * files have double lines at 0.5 mm and thin-thick ones at 0.7 mm. 0 for a single line.
 */
export function leastWidth(type: number): number {
  return LINE_WIDTHS.indexOf(type === 8 ? 0.5 : type === 9 || type === 10 ? 0.7 : type === 11 ? 2 : 0.1);
}

export function sameLine(a: Line | null | undefined, b: Line | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.type === 0 || b.type === 0) return a.type === b.type;
  return a.type === b.type && a.width === b.width && a.color.toLowerCase() === b.color.toLowerCase();
}

export interface BorderCell extends CellPlace {
  lines: Lines;
}

export interface BorderZone extends CellRect {
  /** Its border fill in the document. */
  border: number;
  lines: Lines;
}

export interface BorderTable {
  cells: readonly BorderCell[];
  /** Later ones are drawn over earlier ones. */
  zones: readonly BorderZone[];
}

export interface BorderBlock {
  /** cellIdx of its cells (cells taken out with Ctrl+click are missing). */
  cells: ReadonlySet<number>;
  range: CellRect;
}

/** Pieces of the grid a side runs along: `v<line>,<row>` and `h<line>,<column>`. */
function sideEdges(r0: number, c0: number, r1: number, c1: number, side: number): string[] {
  const out: string[] = [];
  if (side < 2) for (let r = r0; r < r1; r++) out.push(`v${side ? c1 : c0},${r}`);
  else for (let c = c0; c < c1; c++) out.push(`h${side === 3 ? r1 : r0},${c}`);
  return out;
}
const cellEdges = (c: CellPlace, side: number) => sideEdges(c.row, c.col, c.row + c.rowSpan, c.col + c.colSpan, side);

/** First and last row / column of a zone, the end exclusive: its end names a cell, which may be a merged one. */
function zoneBox(z: CellRect, cells: readonly CellPlace[]): [number, number, number, number] {
  const end = cells.find((c) => c.row === z.endRow && c.col === z.endCol);
  return [z.startRow, z.startCol, end ? end.row + end.rowSpan : z.endRow + 1, end ? end.col + end.colSpan : z.endCol + 1];
}

/** Which of two lines on the same edge is drawn (rhwp's merge_border, checked against Hangul's prints there). */
function upper(before: Line | undefined, after: Line | undefined): Line {
  if (!before || before.type === 0) return after ?? before ?? NO_LINE;
  if (!after || after.type === 0) return before;
  if (before.width !== after.width) return before.width > after.width ? before : after;
  if (before.type === after.type) return after; // the right / lower cell owns it
  const rank = (t: number) => (t === 11 ? 4 : t >= 8 && t <= 10 ? 3 : t === 12 || t === 13 ? 2 : 1);
  return rank(before.type) >= rank(after.type) ? before : after;
}

/** The line seen on every piece of the grid. */
function drawnLines(t: BorderTable): Map<string, Line> {
  const before = new Map<string, Line>(); // of the cell left of / above the line
  const after = new Map<string, Line>();
  for (const c of t.cells) {
    for (let side = 0; side < 4; side++) {
      for (const e of cellEdges(c, side)) (side % 2 ? before : after).set(e, c.lines[side]!);
    }
  }
  const out = new Map<string, Line>();
  for (const e of new Set([...before.keys(), ...after.keys()])) out.set(e, upper(before.get(e), after.get(e)));
  for (const z of t.zones) {
    const box = zoneBox(z, t.cells);
    z.lines.forEach((line, side) => {
      if (line.type !== 0) for (const e of sideEdges(...box, side)) out.set(e, line);
    });
  }
  return out;
}

/** The direction each side of a cell belongs to in the block. */
export function blockSides(c: CellPlace, r: CellRect): [Side, Side, Side, Side] {
  return [
    c.col <= r.startCol ? 'left' : 'vertical',
    c.col + c.colSpan - 1 >= r.endCol ? 'right' : 'vertical',
    c.row <= r.startRow ? 'top' : 'horizontal',
    c.row + c.rowSpan - 1 >= r.endRow ? 'bottom' : 'horizontal',
  ];
}

export function blockLines(t: BorderTable, block: BorderBlock): BlockLines {
  const drawn = drawnLines(t);
  const out: BlockLines = {};
  for (const c of t.cells) {
    if (!block.cells.has(c.cellIdx)) continue;
    blockSides(c, block.range).forEach((dir, side) => {
      for (const e of cellEdges(c, side)) {
        const line = drawn.get(e) ?? NO_LINE;
        out[dir] = !(dir in out) ? line : sameLine(out[dir], line) ? out[dir]! : null;
      }
    });
  }
  return out;
}

/** New lines of one cell: left, right, top, bottom; undefined = stays. */
export type CellLines = [Line?, Line?, Line?, Line?];

export interface LinePlan {
  /** Zones that give up a side (0 left … 3 bottom), because their line would hide the new one. */
  zones: Array<{ zone: BorderZone; sides: number[] }>;
  /** Where such a side is not changed, the cells take over the line it had. Before `cells`. */
  keep: Map<number, CellLines>;
  cells: Map<number, CellLines>;
}

/** What to change so that the directions in `set` show those lines and everything else stays as it looks. */
export function planLines(t: BorderTable, block: BorderBlock, set: Partial<Record<Side, Line>>, except?: BorderZone): LinePlan {
  const plan: LinePlan = { zones: [], keep: new Map(), cells: new Map() };
  const put = (to: Map<number, CellLines>, cellIdx: number, side: number, line: Line) => {
    if (!to.has(cellIdx)) to.set(cellIdx, []);
    to.get(cellIdx)![side] = line;
  };
  const changed = new Set<string>();
  for (const c of t.cells) {
    if (!block.cells.has(c.cellIdx)) continue;
    blockSides(c, block.range).forEach((dir, side) => {
      const line = set[dir];
      if (!line) return;
      put(plan.cells, c.cellIdx, side, line);
      for (const e of cellEdges(c, side)) changed.add(e);
    });
  }
  if (!changed.size) return plan;
  for (const zone of t.zones) {
    if (zone === except) continue;
    const box = zoneBox(zone, t.cells);
    const [r0, c0, r1, c1] = box;
    const sides: number[] = [];
    zone.lines.forEach((line, side) => {
      if (line.type === 0) return;
      const own = new Set(sideEdges(...box, side));
      if (![...own].some((e) => changed.has(e))) return;
      sides.push(side);
      for (const c of t.cells) {
        if (c.row < r0 || c.row >= r1 || c.col < c0 || c.col >= c1) continue;
        if (cellEdges(c, side).some((e) => own.has(e) && !changed.has(e))) put(plan.keep, c.cellIdx, side, line);
      }
    });
    if (sides.length) plan.zones.push({ zone, sides });
  }
  return plan;
}

/**
 * The buttons of the preview (Hangul's help, "셀 테두리/배경: 테두리"): a button puts the chosen line on its directions, pressed
 * again it gives them back the line they had ("현재 모양↔이전 모양"). With 선 모양 바로 적용, choosing another line changes the
 * directions whose buttons are down at once; without it they change when pressed again.
 */
export class LineChoice {
  /** The line for the next button. */
  style: Line;
  immediate = true;
  private was: BlockLines;
  private readonly down = new Map<Side, Line>();

  constructor(was: BlockLines) {
    this.was = was;
    this.style = [...OUTSIDE, ...INSIDE].map((s) => was[s]).find((l) => l && l.type >= 1 && l.type <= 11) ?? { type: 1, width: 1, color: '#000000' };
  }

  /** Another set of cells (적용 범위): the buttons stay down where they still mean something. */
  reset(was: BlockLines): void {
    this.was = was;
    for (const s of [...this.down.keys()]) if (!(s in was)) this.down.delete(s);
  }

  has(sides: readonly Side[]): boolean {
    return sides.some((s) => s in this.was);
  }

  press(sides: readonly Side[]): void {
    const own = sides.filter((s) => s in this.was);
    const off = own.every((s) => sameLine(this.down.get(s), this.style));
    for (const s of own) {
      if (off) this.down.delete(s);
      else this.down.set(s, this.style);
    }
  }

  isDown(sides: readonly Side[]): boolean {
    const own = sides.filter((s) => s in this.was);
    return own.length > 0 && own.every((s) => this.down.has(s));
  }

  restyle(change: Partial<Line>): void {
    this.style = { ...this.style, ...change };
    if (this.immediate) for (const s of this.down.keys()) this.down.set(s, this.style);
  }

  /** What the preview draws: null = the lines differ, undefined = the block has none there. */
  shown(side: Side): Line | null | undefined {
    return this.down.get(side) ?? this.was[side];
  }

  /** The directions to change. */
  chosen(): Partial<Record<Side, Line>> {
    return Object.fromEntries(this.down);
  }
}
