// Table sizes changed with the mouse (rhwp-adapter.ts installTableMouse) and cells of a block made equally high or
// wide (installEqualCells): how much each cell's stored size has to change so that the table on the screen does what
// was asked. Pure arithmetic, no rhwp imports (unit tests).
//
// A row is drawn as high as its content needs, whatever its cells store (Hangul files often store 0), so a height
// is always worked out from what is drawn, applied, measured again and corrected. Lengths are HWPUNIT (1/7200 in).

/** The smallest cell the engine keeps (MIN_RESIZED_CELL_SIZE in table_ops.rs). */
export const MIN_CELL = 200;
/** Half a screen pixel: closer than this counts as reached. */
const CLOSE = 40;
const ROUNDS = 3;

export interface CellPlace {
  cellIdx: number;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

export interface CellSizeUpdate {
  cellIdx: number;
  widthDelta?: number;
  heightDelta?: number;
}

export interface SizedTable {
  cells: readonly CellPlace[];
  /** The size a cell stores. */
  stored(cellIdx: number): { width: number; height: number };
  /** Every cell's height as drawn now (all pages together). */
  drawn(): Map<number, number>;
  /** Every cell's width as drawn now. */
  wide(): Map<number, number>;
  /** The table's own height, which may be more than its stored rows. */
  height?(): number;
  resize(updates: CellSizeUpdate[]): void;
}

export interface CellBox extends CellPlace {
  pageIndex: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Every cell's height over all its pages, in the unit of the boxes. A cell on a page that a later row was already on
 * is the title row repeated there, not a further part of the cell, and does not count.
 */
export function drawnHeights(boxes: readonly CellBox[]): Map<number, number> {
  const from: number[] = []; // the first page with a cell of this row or a later one
  for (const b of boxes) from[b.row] = Math.min(from[b.row] ?? Infinity, b.pageIndex);
  for (let r = from.length - 2; r >= 0; r--) from[r] = Math.min(from[r] ?? Infinity, from[r + 1] ?? Infinity);
  const out = new Map<number, number>();
  for (const b of boxes) {
    if ((from[b.row + b.rowSpan] ?? Infinity) < b.pageIndex) continue;
    out.set(b.cellIdx, (out.get(b.cellIdx) ?? 0) + b.h);
  }
  return out;
}

/** The cells whose right side is the line at the right of `cells` on every page (tables keep one line per column). */
export function columnLineCells(cells: readonly number[], boxes: readonly CellBox[]): number[] {
  const left = new Map<number, number>();
  for (const b of boxes) left.set(b.pageIndex, Math.min(left.get(b.pageIndex) ?? Infinity, b.x));
  const right = (b: CellBox) => b.x + b.w - left.get(b.pageIndex)!; // odd and even pages may have other margins
  const lead = boxes.find((b) => b.cellIdx === cells[0]);
  if (!lead) return [...cells];
  const line = lead.col + lead.colSpan;
  return [...new Set([...cells, ...boxes.filter((b) => b.col + b.colSpan === line && Math.abs(right(b) - right(lead)) <= 1.5).map((b) => b.cellIdx)])];
}

function apply(t: SizedTable, updates: CellSizeUpdate[]): boolean {
  const real = updates.filter((u) => u.widthDelta || u.heightDelta);
  if (real.length) t.resize(real);
  return real.length > 0;
}

/**
 * Store new heights in cells ending at one line. The engine keeps the difference between the table's own height and
 * its stored rows through every resize and shares it out among all rows, so a row that was stored lower than its text
 * (usual in tables made in Hangul) would push the other rows apart once it is stored as high as it is drawn. A change
 * whose cell deltas add up to zero keeps the table's height: two cells of the row take the difference out that way.
 */
function store(t: SizedTable, to: ReadonlyMap<number, number>, drawn: ReadonlyMap<number, number>, others: CellSizeUpdate[] = []): boolean {
  const updates = [...to].map(([cellIdx, height]) => ({ cellIdx, heightDelta: Math.round(height) - t.stored(cellIdx).height }));
  const rows = new Map<number, number[]>();
  for (const c of t.cells) if (c.rowSpan === 1 && to.has(c.cellIdx)) rows.set(c.row, [...(rows.get(c.row) ?? []), c.cellIdx]);
  const pair = [...rows.values()].find((cells) => cells.length > 1);
  const grows = updates.some((u) => u.heightDelta > 0);
  let lift = 0;
  if (grows && pair && t.height) {
    const spare = t.height() - sum(tracks(t.cells, (c) => t.stored(c.cellIdx).height, false));
    const low = sum([...rows.values()].map((cells) => Math.max(0, (drawn.get(cells[0]!) ?? 0) - Math.max(...cells.map((c) => t.stored(c).height)))));
    lift = Math.round(Math.min(spare, low));
  }
  if (lift <= CLOSE) return apply(t, [...updates, ...others]);
  const [one, two] = pair as [number, number];
  apply(t, [...updates.map((u) => ({ ...u, heightDelta: u.heightDelta + lift })), ...others]);
  apply(t, [{ cellIdx: one, heightDelta: lift }, { cellIdx: two, heightDelta: -lift }]);
  apply(t, updates.filter((u) => u.cellIdx !== two).map((u) => ({ cellIdx: u.cellIdx, heightDelta: u.cellIdx === one ? -2 * lift : -lift })));
  return true;
}

/**
 * Move the line under `targets` by `delta`. The cells below it (`neighbours`) give or take the difference as far
 * as their content allows, the rest changes the table's height. False when nothing changed.
 */
export function moveRowBorder(t: SizedTable, targets: readonly number[], neighbours: readonly number[], delta: number): boolean {
  const first = t.drawn();
  const lead = t.cells.find((c) => c.rowSpan === 1 && targets.includes(c.cellIdx)) ?? t.cells.find((c) => targets.includes(c.cellIdx));
  if (!lead || !first.has(lead.cellIdx)) return false;
  const line = () => sum(drawnRows(t), 0, lead.row + lead.rowSpan);
  const start = line();
  const high = first.get(lead.cellIdx)!;
  const moved = Math.max(MIN_CELL, high + delta) - high;
  const want = start + moved;

  const to = new Map<number, number>();
  for (const c of targets) {
    const stored = t.stored(c).height;
    const next = Math.max(MIN_CELL, (first.get(c) ?? stored) + moved);
    if (moved > 0 || next < stored) to.set(c, next);
  }
  const give = moved > 0 ? neighbours.map((c) => {
    const stored = t.stored(c).height;
    return { cellIdx: c, heightDelta: Math.round(Math.min(0, Math.max(MIN_CELL, (first.get(c) ?? stored) - moved) - stored)) };
  }) : [];
  let changed = store(t, to, first, give);

  let now = changed ? line() : start;
  for (let round = 1; round < ROUNDS && Math.abs(want - now) > CLOSE; round++) {
    const off = Math.round(want - now);
    // content keeps the row this high: asking for less changes nothing
    if (!apply(t, targets.map((c) => ({ cellIdx: c, heightDelta: Math.max(off, Math.min(0, MIN_CELL - t.stored(c).height)) })))) break;
    changed = true;
    const next = line();
    if (Math.abs(next - now) < 1) break;
    now = next;
  }

  const shrunk = start - now;
  if (moved < 0 && shrunk > CLOSE && neighbours.length) {
    const heights = t.drawn();
    changed = store(t, new Map(neighbours.map((c) => [c, (heights.get(c) ?? t.stored(c).height) + shrunk])), heights) || changed;
  }
  return changed;
}

/** Sizes of single columns / rows from cells that may span several (0 where nothing tells). */
function tracks(cells: readonly CellPlace[], size: (c: CellPlace) => number, horizontal: boolean): number[] {
  const at = (c: CellPlace) => (horizontal ? c.col : c.row);
  const span = (c: CellPlace) => (horizontal ? c.colSpan : c.rowSpan);
  const out = new Array<number>(Math.max(0, ...cells.map((c) => at(c) + span(c)))).fill(0);
  for (const c of cells) if (span(c) === 1) out[at(c)] = Math.max(out[at(c)]!, size(c));
  for (const c of [...cells].filter((x) => span(x) > 1).sort((a, b) => span(a) - span(b))) {
    const own = out.slice(at(c), at(c) + span(c));
    const missing = size(c) - own.reduce((a, b) => a + b, 0);
    const empty = own.flatMap((v, i) => (v === 0 ? [i] : []));
    if (missing <= 0) continue;
    if (empty.length) for (const i of empty) out[at(c) + i] = missing / empty.length;
    else out[at(c) + span(c) - 1]! += missing;
  }
  return out;
}

const sum = (a: readonly number[], from = 0, to = a.length) => a.slice(from, to).reduce((x, y) => x + y, 0);

/** The table as drawn now. */
export function tableSize(t: SizedTable): { width: number; height: number } {
  return { width: sum(drawnColumns(t)), height: sum(drawnRows(t)) };
}

/** Columns as drawn now. */
function drawnColumns(t: SizedTable): number[] {
  const wide = t.wide();
  return tracks(t.cells, (c) => wide.get(c.cellIdx) ?? t.stored(c.cellIdx).width, true);
}

/** Store the columns as wide as `cols`, stretched to `total`. */
function setColumns(t: SizedTable, cols: readonly number[], total: number): boolean {
  const f = Math.max(MIN_CELL * cols.length, total) / sum(cols);
  const edge = (i: number) => Math.round(sum(cols, 0, i) * f);
  return apply(t, t.cells.map((c) => ({
    cellIdx: c.cellIdx,
    widthDelta: Math.max(MIN_CELL, edge(c.col + c.colSpan) - edge(c.col)) - t.stored(c.cellIdx).width,
  })));
}

/**
 * Move the table's right edge at the cells `targets` by `delta`. A table inside a cell is not drawn wider than the
 * cell: what cannot be shown is not stored either (the next drag to the left would seem to do nothing).
 */
export function moveRightEdge(t: SizedTable, targets: readonly number[], delta: number): boolean {
  const first = t.wide();
  const before = tableSize(t).width;
  const changed = apply(t, targets.map((c) => {
    const stored = t.stored(c).width;
    return { cellIdx: c, widthDelta: Math.round(Math.max(MIN_CELL, (first.get(c) ?? stored) + delta)) - stored };
  }));
  const now = drawnColumns(t);
  if (changed && delta > 0 && sum(now) < before + delta - CLOSE) setColumns(t, now, sum(now));
  return changed;
}

/** Rows as drawn now. */
function drawnRows(t: SizedTable): number[] {
  const drawn = t.drawn();
  return tracks(t.cells, (c) => drawn.get(c.cellIdx) ?? 0, false);
}

/** Make the whole table `dw` wider and `dh` higher, every column and row in proportion. False when nothing changed. */
export function scaleTable(t: SizedTable, dw: number, dh: number): boolean {
  let changed = false;
  const rows = drawnRows(t); // before the columns change: narrower ones wrap their text
  if (dw) {
    const cols = drawnColumns(t);
    changed = setColumns(t, cols, sum(cols) + dw);
    const now = drawnColumns(t);
    // a table inside a cell is not drawn wider than the cell: do not store what cannot be shown
    if (changed && dw > 0 && sum(now) < sum(cols) + dw - CLOSE) setColumns(t, now, sum(now));
  }
  if (dh) {
    const total = sum(rows);
    const f = total > 0 ? Math.max(MIN_CELL * rows.length, total + dh) / total : 1;
    const want = rows.map((h) => h * f);
    changed = apply(t, t.cells.map((c) => ({
      cellIdx: c.cellIdx,
      heightDelta: Math.round(Math.max(MIN_CELL, sum(want, c.row, c.row + c.rowSpan)) - t.stored(c.cellIdx).height),
    }))) || changed;
    // what content or the engine's own share-out (see store) adds or lacks: spread over the rows
    for (let round = 1; round < ROUNDS; round++) {
      const off = sum(want) - sum(drawnRows(t));
      if (Math.abs(off) <= CLOSE) break;
      const part = off / sum(want);
      if (!apply(t, t.cells.map((c) => {
        const stored = t.stored(c.cellIdx).height;
        return { cellIdx: c.cellIdx, heightDelta: Math.round(Math.max(MIN_CELL, stored + sum(want, c.row, c.row + c.rowSpan) * part)) - stored };
      }))) break;
    }
  }
  return changed;
}

// ------------------------------------------------ cells of a block equally high / wide

export type Axis = 'width' | 'height';

/** Grid rows and columns, both ends included. */
export interface CellBlock {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface DividedTable extends SizedTable {
  /**
   * The engine's own way (tables of the body only): it divides the grid anew, so that the block's cells get one size and
   * all others keep their place, which numbers the cells anew (`map[old number]` = new number). Null inside a cell.
   */
  divide: ((block: CellBlock, axis: Axis) => number[]) | null;
}

const from = (c: CellPlace, axis: Axis) => (axis === 'height' ? c.row : c.col);
const spanOf = (c: CellPlace, axis: Axis) => (axis === 'height' ? c.rowSpan : c.colSpan);
const across = (axis: Axis): Axis => (axis === 'height' ? 'width' : 'height');
const range = (b: CellBlock, axis: Axis): [number, number] => (axis === 'height' ? [b.startRow, b.endRow] : [b.startCol, b.endCol]);
const touches = (c: CellPlace, axis: Axis, [a, z]: readonly [number, number]) => from(c, axis) <= z && from(c, axis) + spanOf(c, axis) > a;

export function inBlock(c: CellPlace, b: CellBlock): boolean {
  return touches(c, 'height', range(b, 'height')) && touches(c, 'width', range(b, 'width'));
}

/** Whether the block's rows (columns) are single ones over the whole table: then only their sizes change. */
function alone(cells: readonly CellPlace[], b: CellBlock, axis: Axis): boolean {
  return cells.every((c) => spanOf(c, axis) === 1 || !touches(c, axis, range(b, axis)));
}

/** Why the block's cells cannot be made equally high / wide (shown to the user), or null. */
export function equalRefusal(t: DividedTable, b: CellBlock, axis: Axis): string | null {
  const what = axis === 'height' ? '셀 높이를' : '셀 너비를';
  const cells = t.cells.filter((c) => inBlock(c, b));
  const [a, z] = range(b, axis);
  const [first, last] = range(b, across(axis));
  // every line of the block divided by the number of its cells: a merged cell over several lines must get the same part in each
  const part = new Map<number, string>();
  let most = 0;
  for (let line = first; line <= last; line++) {
    const own = cells.filter((c) => touches(c, across(axis), [line, line])).sort((x, y) => from(x, axis) - from(y, axis));
    most = Math.max(most, own.length);
    for (const [k, c] of own.entries()) {
      const now = `${k}/${own.length}`;
      if ((part.get(c.cellIdx) ?? now) !== now) return `병합한 칸의 자리가 줄마다 달라 ${what} 같게 할 수 없습니다.`;
      part.set(c.cellIdx, now);
    }
  }
  if (most < 2) return `${what} 같게 하려면 ${axis === 'height' ? '위아래로' : '옆으로'} 두 칸 이상을 블록으로 잡아 주세요.`;
  if (cells.some((c) => c.row < b.startRow || c.col < b.startCol || c.row + c.rowSpan - 1 > b.endRow || c.col + c.colSpan - 1 > b.endCol)) return `블록 끝에 걸친 병합 칸이 있어 ${what} 같게 할 수 없습니다.`;
  if (!t.divide && !alone(t.cells, b, axis)) {
    return `칸 안에 든 표에서는 병합한 칸이 있는 ${axis === 'height' ? '행의' : '열의'} ${what} 같게 할 수 없습니다.`;
  }
  return null;
}

/**
 * 셀 너비를 같게 / 셀 높이를 같게 for a block of cells (ask equalRefusal first). As in Hangul the block keeps its size,
 * its cells share it, cells outside stay where they are, and no row gets lower than its text. Gives the cells' new
 * numbers (`map[old]` = new) where the engine divided the table, null where only sizes changed.
 */
export function equalCells(t: DividedTable, b: CellBlock, axis: Axis): number[] | null {
  if (!t.divide) {
    equalTracks(t, b, axis);
    return null;
  }
  if (axis === 'height') {
    // The engine keeps rows as high as they were when the document was loaded, which was not the same moment on every
    // PC, and divides what is drawn. Dividing anything makes it forget that: one cell gets the width it has.
    const c = t.cells[0]!;
    try {
      t.divide({ startRow: c.row, startCol: c.col, endRow: c.row + c.rowSpan - 1, endCol: c.col + c.colSpan - 1 }, 'width');
    } catch {
      // the rows' cells end at different places, so widths cannot be divided; heights can
    }
  }
  return t.divide(b, axis);
}

/** A table inside a cell, whose cells the engine does not divide: the block's rows (columns) get one size over the whole table. */
function equalTracks(t: SizedTable, b: CellBlock, axis: Axis): boolean {
  const [a, z] = range(b, axis);
  const cells = t.cells.filter((c) => touches(c, axis, [a, z]));
  if (axis === 'width') {
    // as stored: a table wider than the cell around it is drawn narrower
    const each = Math.max(MIN_CELL, Math.round(sum(tracks(t.cells, (c) => t.stored(c.cellIdx).width, true), a, z + 1) / (z - a + 1)));
    return apply(t, cells.map((c) => ({ cellIdx: c.cellIdx, widthDelta: each - t.stored(c.cellIdx).width })));
  }
  const each = Math.max(MIN_CELL, Math.round(sum(drawnRows(t), a, z + 1) / (z - a + 1)));
  return store(t, new Map(cells.map((c) => [c.cellIdx, each])), t.drawn());
}

/**
 * 셀 크기 적용 of 표/셀 속성, as in Hangul: the whole columns and rows of the chosen cells get the size, in every row
 * and column of the table, not the cells alone. A cell over several columns (rows) gets it from its last one that no
 * other chosen cell has given a size. Text keeps a row as high as it needs. False when nothing changed.
 */
export function setCellSize(t: SizedTable, chosen: ReadonlySet<number>, size: { width?: number; height?: number }): boolean {
  let changed = false;
  if (size.width !== undefined) {
    const by = trackChanges(t.cells, chosen, tracks(t.cells, (c) => t.stored(c.cellIdx).width, true), size.width, true);
    changed = apply(t, t.cells.filter((c) => touched(by, c.col, c.colSpan)).map((c) => ({
      cellIdx: c.cellIdx,
      // cells of one column may be stored with different widths; those of a single column all get the size itself
      widthDelta: Math.round(c.colSpan === 1 ? by.get(c.col)!.to - t.stored(c.cellIdx).width : growth(by, c.col, c.colSpan)),
    })));
  }
  if (size.height !== undefined) {
    const by = trackChanges(t.cells, chosen, drawnRows(t), size.height, false);
    const now = t.drawn();
    const to = t.cells.filter((c) => touched(by, c.row, c.rowSpan))
      .map((c) => [c.cellIdx, c.rowSpan === 1 ? by.get(c.row)!.to : (now.get(c.cellIdx) ?? t.stored(c.cellIdx).height) + growth(by, c.row, c.rowSpan)] as const);
    changed = store(t, new Map(to), now) || changed;
  }
  return changed;
}

type TrackChanges = ReadonlyMap<number, { from: number; to: number }>;
const touched = (by: TrackChanges, at: number, span: number) => Array.from({ length: span }, (_, i) => at + i).some((i) => by.has(i));
const growth = (by: TrackChanges, at: number, span: number) =>
  Array.from({ length: span }, (_, i) => by.get(at + i)).reduce((a, x) => a + (x ? x.to - x.from : 0), 0);

/** The columns (rows) that change so that each chosen cell is `size` wide (high). */
function trackChanges(cells: readonly CellPlace[], chosen: ReadonlySet<number>, now: readonly number[], size: number, horizontal: boolean): TrackChanges {
  const by = new Map<number, { from: number; to: number }>();
  const own = cells.filter((c) => chosen.has(c.cellIdx)).map((c) => (horizontal ? { at: c.col, span: c.colSpan } : { at: c.row, span: c.rowSpan }));
  for (const { at, span } of own.sort((a, b) => a.span - b.span)) {
    const all = Array.from({ length: span }, (_, i) => at + i);
    const last = all.filter((i) => !by.has(i)).at(-1);
    if (last === undefined) continue;
    const others = all.filter((i) => i !== last).reduce((a, i) => a + (by.get(i)?.to ?? now[i] ?? 0), 0);
    by.set(last, { from: now[last] ?? 0, to: Math.max(MIN_CELL, Math.round(size - others)) });
  }
  return by;
}
