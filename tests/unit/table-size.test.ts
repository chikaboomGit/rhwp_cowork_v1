import { test } from 'node:test';
import assert from 'node:assert/strict';
import { columnLineCells, drawnHeights, equalCells, equalRefusal, MIN_CELL, moveRightEdge, moveRowBorder, scaleTable, setCellSize, tableSize, type CellBox, type CellPlace, type CellSizeUpdate, type DividedTable, type SizedTable } from '../../packages/client/src/table-size.ts';

type Stored = CellPlace & { width: number; height: number; content: number };

/**
 * A table that draws like the engine: a row is as high as its highest stored cell or content; what the table's own
 * height has more than that is shared out in proportion, and every resize keeps that difference (table_ops.rs
 * apply_cell_resize_updates).
 */
function table(cells: Stored[], own?: number, room = Infinity): SizedTable & { rows(): number[]; edits: number } {
  const store = cells.map((c) => ({ ...c }));
  const heights = (size: (c: Stored) => number) => {
    const out = new Array<number>(Math.max(...store.map((c) => c.row + c.rowSpan))).fill(0);
    for (const c of store) if (c.rowSpan === 1) out[c.row] = Math.max(out[c.row]!, size(c));
    for (const c of store) {
      const have = out.slice(c.row, c.row + c.rowSpan).reduce((a, b) => a + b, 0);
      if (size(c) > have) out[c.row + c.rowSpan - 1]! += size(c) - have;
    }
    return out;
  };
  const total = (a: number[]) => a.reduce((x, y) => x + y, 0);
  let height = own ?? total(heights((c) => c.height));
  const rows = () => {
    const out = heights((c) => Math.max(c.height, c.content));
    const f = Math.max(1, height / total(out));
    return out.map((h) => h * f);
  };
  const t = {
    edits: 0,
    cells: store,
    stored: (i: number) => ({ width: store[i]!.width, height: store[i]!.height }),
    height: () => height,
    wide: () => {
      const width = store.filter((c) => c.row === 0).reduce((a, c) => a + c.width, 0);
      return new Map(store.map((c) => [c.cellIdx, c.width * Math.min(1, room / width)]));
    },
    drawn: () => {
      const r = rows();
      return new Map(store.map((c) => [c.cellIdx, total(r.slice(c.row, c.row + c.rowSpan))]));
    },
    resize: (updates: CellSizeUpdate[]) => {
      t.edits++;
      const spare = Math.max(0, height - total(heights((c) => c.height)));
      let applied = 0;
      for (const u of updates) {
        const c = store[u.cellIdx]!;
        if (u.widthDelta) c.width = Math.max(MIN_CELL, c.width + u.widthDelta);
        if (!u.heightDelta) continue;
        const before = c.height;
        c.height = Math.max(MIN_CELL, c.height + u.heightDelta);
        applied += c.height - before;
      }
      if (applied) height = total(heights((c) => c.height)) + spare;
    },
    rows,
  };
  return t;
}

const grid = (rows: number, cols: number, height: number, content: number, width = 5000, own?: number) =>
  table(Array.from({ length: rows * cols }, (_, i) => ({
    cellIdx: i, row: Math.floor(i / cols), col: i % cols, rowSpan: 1, colSpan: 1, width, height, content,
  })), own);

const near = (a: number, b: number, by = 45) => assert.ok(Math.abs(a - b) <= by, `${a} is not about ${b}`);

test('a row drawn higher than it is stored grows by what the mouse moved, the row below keeps its content', () => {
  const t = grid(3, 3, 0, 1280);
  assert.equal(moveRowBorder(t, [3, 4, 5], [6, 7, 8], 2250), true);
  near(t.rows()[0]!, 1280);
  near(t.rows()[1]!, 1280 + 2250);
  near(t.rows()[2]!, 1280);
});

test('the row below gives what it can and the table grows only by the rest', () => {
  const t = grid(3, 2, 6000, 1280);
  moveRowBorder(t, [2, 3], [4, 5], 3000);
  near(t.rows()[1]!, 9000);
  near(t.rows()[2]!, 3000);
  const u = grid(3, 2, 6000, 1280);
  moveRowBorder(u, [2, 3], [4, 5], 5500);
  near(u.rows()[1]!, 11500);
  near(u.rows()[2]!, 1280);
});

test('a shrunk row gives its height to the row below, but not below its content', () => {
  const t = grid(3, 2, 6000, 1280);
  moveRowBorder(t, [2, 3], [4, 5], -3000);
  near(t.rows()[1]!, 3000);
  near(t.rows()[2]!, 9000);
  const u = grid(3, 2, 6000, 5000);
  moveRowBorder(u, [2, 3], [4, 5], -3000);
  near(u.rows()[1]!, 5000);
  near(u.rows()[2]!, 7000);
});

test('the bottom edge has nothing below and only changes the table', () => {
  const t = grid(2, 2, 0, 1500);
  moveRowBorder(t, [2, 3], [], 1000);
  near(t.rows()[0]!, 1500);
  near(t.rows()[1]!, 2500);
});

test('a table made in Hangul (cells stored 1 mm high): the other rows stay as they are', () => {
  const t = grid(4, 2, 282, 1282, 5000, 4 * 1282);
  moveRowBorder(t, [2, 3], [4, 5], 1500);
  t.rows().forEach((h, i) => near(h, i === 1 ? 2782 : 1282));
  assert.deepEqual([2, 3].map((c) => t.stored(c).height), [2782, 2782]);
  moveRowBorder(t, [2, 3], [4, 5], -1000); // back up: the row below takes it
  [1282, 1782, 2282, 1282].forEach((h, i) => near(t.rows()[i]!, h));
});

test('with a single column the line still lands where the mouse was', () => {
  const t = grid(4, 1, 282, 1282, 5000, 4 * 1282);
  moveRowBorder(t, [1], [2], 1500);
  near(t.rows()[0]! + t.rows()[1]!, 2 * 1282 + 1500);
});

test('a table made in Hangul grows as a whole by what its handle moved', () => {
  const t = grid(4, 2, 282, 1282, 5000, 4 * 1282);
  scaleTable(t, 0, 4000);
  near(tableSize(t).height, 4 * 1282 + 4000);
  t.rows().forEach((h) => near(h, 2282));
});

test('a table inside a cell stores no more width than the cell can show', () => {
  const inner = () => table([0, 1].map((i) => ({ cellIdx: i, row: 0, col: i, rowSpan: 1, colSpan: 1, width: 3000, height: 900, content: 900 })), undefined, 7000);
  const t = inner();
  moveRightEdge(t, [1], 5000);
  near(t.stored(0).width + t.stored(1).width, 7000, 400);
  moveRightEdge(t, [1], -500); // and shrinks at once
  near(tableSize(t).width, 6500, 400);
  const u = inner();
  scaleTable(u, 5000, 0);
  assert.deepEqual([0, 1].map((c) => u.stored(c).width), [3500, 3500]);
});

test('nothing to move leaves the document alone', () => {
  const t = grid(2, 2, 0, 1500);
  assert.equal(moveRowBorder(t, [], [], 1000), false);
  assert.equal(scaleTable(t, 0, 0), false);
  assert.equal(t.edits, 0);
});

test('a scaled table keeps its proportions, merged cells included', () => {
  const t = table([
    { cellIdx: 0, row: 0, col: 0, rowSpan: 2, colSpan: 1, width: 3000, height: 4000, content: 900 },
    { cellIdx: 1, row: 0, col: 1, rowSpan: 1, colSpan: 2, width: 9000, height: 2000, content: 900 },
    { cellIdx: 2, row: 1, col: 1, rowSpan: 1, colSpan: 1, width: 3000, height: 2000, content: 900 },
    { cellIdx: 3, row: 1, col: 2, rowSpan: 1, colSpan: 1, width: 6000, height: 2000, content: 900 },
  ]);
  scaleTable(t, 6000, 2000);
  assert.deepEqual(t.cells.map((c) => t.stored(c.cellIdx).width), [4500, 13500, 4500, 9000]);
  near(tableSize(t).height, 6000);
  near(t.rows()[0]!, 3000);
});

test('scaling down stops at the content and at the smallest cell', () => {
  const t = grid(2, 2, 2000, 1500, 3000);
  scaleTable(t, -100_000, -100_000);
  for (const c of t.cells) assert.equal(t.stored(c.cellIdx).width, MIN_CELL);
  assert.deepEqual(t.rows(), [1500, 1500]);
});

const box = (cellIdx: number, row: number, col: number, pageIndex: number, x: number, h: number, rowSpan = 1): CellBox =>
  ({ cellIdx, row, col, rowSpan, colSpan: 1, pageIndex, x, y: 0, w: 50, h });

test('a cell split over pages is as high as its parts, a repeated title row counts once', () => {
  const heights = drawnHeights([
    box(0, 0, 0, 0, 10, 20), box(1, 0, 1, 0, 60, 20), // title row
    box(2, 1, 0, 0, 10, 300), box(3, 1, 1, 0, 60, 300), // starts on page 0 …
    box(0, 0, 0, 1, 10, 20), box(1, 0, 1, 1, 60, 20), // title row again
    box(2, 1, 0, 1, 10, 120), box(3, 1, 1, 1, 60, 120), // … goes on on page 1
  ]);
  assert.deepEqual([...heights], [[0, 20], [1, 20], [2, 420], [3, 420]]);
});

test('a column line takes the cells of every page, also with other margins, but not a line that was moved apart', () => {
  const boxes = [box(0, 0, 0, 0, 10, 20), box(1, 0, 1, 0, 60, 20), box(2, 1, 0, 1, 30, 20), box(3, 1, 1, 1, 80, 20)];
  assert.deepEqual(columnLineCells([0], boxes), [0, 2]);
  boxes[2] = { ...boxes[2]!, w: 40 };
  assert.deepEqual(columnLineCells([0], boxes), [0]);
});

const span = (cellIdx: number, row: number, col: number, rowSpan: number, colSpan: number): Stored =>
  ({ cellIdx, row, col, rowSpan, colSpan, width: 5000 * colSpan, height: 1000 * rowSpan, content: 500 });
const block = (startRow: number, startCol: number, endRow: number, endCol: number) => ({ startRow, startCol, endRow, endCol });
/** As inside a cell: the engine cannot divide it. */
const nested = (t: SizedTable): DividedTable => ({ ...t, divide: null });
const body = (t: SizedTable, calls: unknown[] = [], fail = false): DividedTable => ({
  ...t,
  divide: (b, axis) => {
    calls.push([axis, b.startRow, b.startCol, b.endRow, b.endCol]);
    if (fail && axis === 'width') throw new Error('widths');
    return t.cells.map((c) => c.cellIdx);
  },
});

test('rows of a table inside a cell share the height of the block, text keeps its room', () => {
  const t = grid(3, 2, 0, 1000);
  moveRowBorder(t, [2, 3], [4, 5], 3000); // 1000, 4000, 1000
  equalCells(nested(t), block(0, 0, 2, 1), 'height');
  for (const h of t.rows()) near(h, 2000);
  const text = table([span(0, 0, 0, 1, 1), { ...span(1, 1, 0, 1, 1), content: 9000 }, span(2, 2, 0, 1, 1)]);
  equalCells(nested(text), block(0, 0, 2, 0), 'height');
  assert.equal(text.rows()[1], 9000, 'a row is not lower than its text');
  near(text.rows()[0]!, text.rows()[2]!);
});

test('rows drawn higher than they are stored come out equal too, the others stay', () => {
  const cells = Array.from({ length: 8 }, (_, i) => ({ ...span(i, Math.floor(i / 2), i % 2, 1, 1), height: 0, content: [1200, 3600, 1200, 1200][Math.floor(i / 2)]! }));
  const t = table(cells, 7200);
  equalCells(nested(t), block(0, 0, 1, 1), 'height');
  near(t.rows()[0]!, 2400);
  near(t.rows()[1]!, 3600);
  near(t.rows()[2]!, 1200);
  near(t.rows()[3]!, 1200);
});

test('columns of a table inside a cell share the width of the block as stored', () => {
  const t = table([{ ...span(0, 0, 0, 1, 1), width: 2000 }, { ...span(1, 0, 1, 1, 1), width: 6000 }, { ...span(2, 0, 2, 1, 1), width: 7000 }], undefined, 7500);
  equalCells(nested(t), block(0, 0, 0, 1), 'width');
  assert.deepEqual(t.cells.map((c) => t.stored(c.cellIdx).width), [4000, 4000, 7000]);
});

test('a table of the body is divided by the engine, after it forgot the heights it had kept', () => {
  const calls: unknown[] = [];
  const t = table([span(0, 0, 0, 1, 2), span(1, 1, 0, 1, 1), span(2, 1, 1, 1, 1)]);
  assert.deepEqual(equalCells(body(t, calls), block(0, 0, 1, 1), 'height'), [0, 1, 2]);
  assert.deepEqual(calls, [['width', 0, 0, 0, 1], ['height', 0, 0, 1, 1]]);
  calls.length = 0;
  equalCells(body(t, calls), block(1, 0, 1, 1), 'width');
  assert.deepEqual(calls, [['width', 1, 0, 1, 1]]);
  // rows whose cells end at different places: no widths, but heights
  calls.length = 0;
  equalCells(body(t, calls, true), block(0, 0, 1, 1), 'height');
  assert.equal(calls.length, 2);
  assert.throws(() => equalCells(body(t, calls, true), block(1, 0, 1, 1), 'width'), /widths/);
});

test('what cannot be made equal is told', () => {
  const plain = body(grid(3, 3, 1000, 500));
  assert.equal(equalRefusal(plain, block(0, 0, 2, 0), 'height'), null);
  assert.match(equalRefusal(plain, block(0, 0, 2, 0), 'width')!, /셀 너비를 .* 옆으로 두 칸 이상/);
  assert.match(equalRefusal(plain, block(1, 1, 1, 1), 'height')!, /셀 높이를 .* 위아래로 두 칸 이상/);
  // 0 0 1 / 2 3 1
  const merged = table([span(0, 0, 0, 1, 2), span(1, 0, 2, 2, 1), span(2, 1, 0, 1, 1), span(3, 1, 1, 1, 1)]);
  assert.match(equalRefusal(body(merged), block(0, 0, 0, 2), 'width')!, /걸친 병합 칸/);
  assert.match(equalRefusal(body(merged), block(0, 0, 1, 2), 'width')!, /줄마다 달라/, 'cell 1 is the second of two, then the third of three');
  assert.equal(equalRefusal(body(merged), block(0, 0, 1, 1), 'height'), null);
  assert.match(equalRefusal(nested(merged), block(0, 0, 1, 1), 'height')!, /칸 안에 든 표/);
  assert.equal(equalRefusal(nested(merged), block(1, 0, 1, 1), 'height') === null, false);
  assert.equal(equalRefusal(nested(grid(3, 3, 1000, 500)), block(0, 0, 1, 2), 'height'), null);
});

test('셀 크기: the whole columns and rows of the chosen cells get the size, the others keep theirs', () => {
  const t = grid(3, 3, 1000, 800);
  assert.equal(setCellSize(t, new Set([4, 5]), { width: 3000, height: 2500 }), true);
  assert.deepEqual(t.cells.map((c) => t.stored(c.cellIdx).width), [5000, 3000, 3000, 5000, 3000, 3000, 5000, 3000, 3000]);
  near(t.rows()[0]!, 1000);
  near(t.rows()[1]!, 2500);
  near(t.rows()[2]!, 1000);
});

test('셀 크기: only the width, or only the height, when only that is given; the same size again changes nothing', () => {
  const t = grid(2, 2, 1000, 800);
  assert.equal(setCellSize(t, new Set([0]), { width: 3000 }), true);
  assert.deepEqual(t.cells.map((c) => t.stored(c.cellIdx)), [3000, 5000, 3000, 5000].map((width) => ({ width, height: 1000 })));
  const edits = t.edits;
  assert.equal(setCellSize(t, new Set([0]), { width: 3000 }), false);
  assert.equal(setCellSize(t, new Set([0]), {}), false);
  assert.equal(t.edits, edits);
});

test('셀 크기 of merged cells: the last column makes up the size; a chosen cell of one column says its own', () => {
  const merged = () => table([
    { cellIdx: 0, row: 0, col: 0, rowSpan: 1, colSpan: 2, width: 10000, height: 1000, content: 800 },
    { cellIdx: 1, row: 0, col: 2, rowSpan: 1, colSpan: 1, width: 5000, height: 1000, content: 800 },
    { cellIdx: 2, row: 1, col: 0, rowSpan: 1, colSpan: 1, width: 5000, height: 1000, content: 800 },
    { cellIdx: 3, row: 1, col: 1, rowSpan: 1, colSpan: 1, width: 5000, height: 1000, content: 800 },
    { cellIdx: 4, row: 1, col: 2, rowSpan: 1, colSpan: 1, width: 5000, height: 1000, content: 800 },
  ]);
  const alone = merged();
  setCellSize(alone, new Set([0]), { width: 12000 });
  assert.deepEqual(alone.cells.map((c) => alone.stored(c.cellIdx).width), [12000, 5000, 5000, 7000, 5000]);
  const both = merged();
  setCellSize(both, new Set([0, 2, 3]), { width: 4000 });
  assert.deepEqual(both.cells.map((c) => both.stored(c.cellIdx).width), [8000, 5000, 4000, 4000, 5000]);
});

test('셀 크기: no row goes below its text, no cell below the smallest size', () => {
  const t = grid(2, 2, 2000, 1500);
  setCellSize(t, new Set([0]), { width: 1, height: 100 });
  near(t.rows()[0]!, 1500);
  near(t.rows()[1]!, 2000);
  assert.equal(t.stored(0).width, MIN_CELL);
  assert.equal(t.stored(2).width, MIN_CELL);
});
