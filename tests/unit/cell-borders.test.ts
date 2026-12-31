// Lines of a block of cells (셀 테두리/배경 > 테두리): outside and inside, what the buttons do, what changes (cell-borders.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockLines, blockSides, INSIDE, leastWidth, LINE_WIDTHS, LineChoice, NO_LINE, OUTSIDE, planLines, sameLine,
  type BorderBlock, type BorderCell, type BorderTable, type BorderZone, type Line, type Lines,
} from '../../packages/client/src/cell-borders.ts';

const THIN: Line = { type: 1, width: 1, color: '#000000' };
const THICK: Line = { type: 1, width: 9, color: '#000000' };
const DASH: Line = { type: 2, width: 6, color: '#0000ff' };
const four = (l: Line): Lines => [l, l, l, l];
const cell = (cellIdx: number, row: number, col: number, more: Partial<BorderCell> = {}): BorderCell => ({ cellIdx, row, col, rowSpan: 1, colSpan: 1, lines: four(THIN), ...more });
const grid = (rows: number, cols: number): BorderCell[] => Array.from({ length: rows * cols }, (_, i) => cell(i, Math.floor(i / cols), i % cols));
const block = (startRow: number, startCol: number, endRow: number, endCol: number, cells: number[]): BorderBlock => ({ range: { startRow, startCol, endRow, endCol }, cells: new Set(cells) });

/** The table after a plan: cells and their neighbours as rhwp does it (a line is stored by both of its cells). */
function apply(t: BorderTable, plan: ReturnType<typeof planLines>): BorderTable {
  const cells = t.cells.map((c) => ({ ...c, lines: [...c.lines] as [Line, Line, Line, Line] }));
  for (const lines of [plan.keep, plan.cells]) {
    for (const [i, own] of lines) {
      const c = cells.find((x) => x.cellIdx === i)!;
      own.forEach((l, side) => {
        if (!l) return;
        c.lines[side] = l;
        for (const n of cells) {
          const rows = n.row < c.row + c.rowSpan && n.row + n.rowSpan > c.row;
          const cols = n.col < c.col + c.colSpan && n.col + n.colSpan > c.col;
          if (side === 0 && rows && n.col + n.colSpan === c.col) n.lines[1] = l;
          if (side === 1 && rows && n.col === c.col + c.colSpan) n.lines[0] = l;
          if (side === 2 && cols && n.row + n.rowSpan === c.row) n.lines[3] = l;
          if (side === 3 && cols && n.row === c.row + c.rowSpan) n.lines[2] = l;
        }
      });
    }
  }
  const zones = t.zones.map((z) => {
    const off = plan.zones.find((x) => x.zone === z)?.sides ?? [];
    return { ...z, lines: z.lines.map((l, i) => (off.includes(i) ? NO_LINE : l)) as unknown as Lines };
  });
  return { cells, zones };
}

test('the sides of a cell belong to the outside or the inside of the block', () => {
  const r = { startRow: 0, startCol: 0, endRow: 2, endCol: 2 };
  assert.deepEqual(blockSides(cell(0, 0, 0), r), ['left', 'vertical', 'top', 'horizontal']);
  assert.deepEqual(blockSides(cell(4, 1, 1), r), ['vertical', 'vertical', 'horizontal', 'horizontal']);
  assert.deepEqual(blockSides(cell(0, 0, 0, { colSpan: 3 }), r), ['left', 'right', 'top', 'horizontal']); // merged across the block
  assert.deepEqual(blockSides(cell(4, 1, 1), { startRow: 1, startCol: 1, endRow: 1, endCol: 1 }), OUTSIDE);
});

test('바깥쪽 and 안쪽 change their own lines only, and those of the cells next to them', () => {
  const t: BorderTable = { cells: grid(3, 3), zones: [] };
  const b = block(0, 0, 1, 1, [0, 1, 3, 4]);
  const outer = apply(t, planLines(t, b, Object.fromEntries(OUTSIDE.map((s) => [s, THICK]))));
  assert.deepEqual(blockLines(outer, b), { left: THICK, right: THICK, top: THICK, bottom: THICK, vertical: THIN, horizontal: THIN });
  assert.equal(outer.cells[2]!.lines[0], THICK); // right of the block: the same line
  assert.equal(outer.cells[2]!.lines[1], THIN);
  const inner = apply(t, planLines(t, b, Object.fromEntries(INSIDE.map((s) => [s, DASH]))));
  assert.deepEqual(blockLines(inner, b), { left: THIN, right: THIN, top: THIN, bottom: THIN, vertical: DASH, horizontal: DASH });
  assert.equal(planLines(t, b, { vertical: DASH }).cells.size, 4);
  assert.equal(planLines(t, b, {}).cells.size, 0);
});

test('one cell, one row, a merged cell: only the lines there are', () => {
  const t: BorderTable = { cells: grid(2, 3), zones: [] };
  assert.deepEqual(Object.keys(blockLines(t, block(0, 0, 0, 0, [0]))).sort(), [...OUTSIDE].sort());
  assert.equal('horizontal' in blockLines(t, block(0, 0, 0, 2, [0, 1, 2])), false);
  assert.equal('vertical' in blockLines(t, block(0, 0, 0, 2, [0, 1, 2])), true);
  const merged: BorderTable = { cells: [cell(0, 0, 0, { colSpan: 2 }), cell(1, 1, 0), cell(2, 1, 1)], zones: [] };
  const plan = planLines(merged, block(0, 0, 1, 1, [0, 1, 2]), { vertical: DASH });
  assert.deepEqual([...plan.cells.keys()], [1, 2]); // the merged one has no line in its middle
});

test('what is shown: lines that differ are null, the wider of two neighbours wins, a zone is drawn over its cells', () => {
  const cells = grid(2, 2);
  cells[0] = cell(0, 0, 0, { lines: [THICK, THIN, THIN, THIN] });
  assert.equal(blockLines({ cells, zones: [] }, block(0, 0, 1, 1, [0, 1, 2, 3])).left, null);
  cells[1] = cell(1, 0, 1, { lines: [THICK, THIN, THIN, THIN] });
  assert.deepEqual(blockLines({ cells, zones: [] }, block(0, 0, 0, 0, [0])).right, THICK);
  const zone: BorderZone = { startRow: 0, startCol: 0, endRow: 1, endCol: 1, border: 5, lines: [DASH, NO_LINE, DASH, DASH] };
  const seen = blockLines({ cells, zones: [zone] }, block(0, 0, 1, 1, [0, 1, 2, 3]));
  assert.deepEqual([seen.left, seen.right, seen.top], [DASH, THIN, DASH]);
});

test('a line set for the cells is not hidden by a zone: the zone gives up that side, the rest keeps its look', () => {
  const zone: BorderZone = { startRow: 1, startCol: 1, endRow: 2, endCol: 2, border: 5, lines: four(DASH) };
  const t: BorderTable = { cells: grid(3, 3), zones: [zone] };
  const b = block(0, 1, 1, 1, [1, 4]); // over the left side of the zone, half of it
  const plan = planLines(t, b, { left: THICK });
  assert.deepEqual(plan.zones, [{ zone, sides: [0] }]);
  assert.deepEqual([...plan.keep], [[7, [DASH]]]); // the other half
  const after = apply(t, plan);
  assert.deepEqual(blockLines(after, b).left, THICK);
  assert.deepEqual(blockLines(after, block(2, 1, 2, 1, [7])).left, DASH);
  assert.deepEqual(blockLines(after, block(1, 1, 2, 2, [4, 5, 7, 8])).top, DASH);
  assert.equal(planLines(t, b, { left: THICK }, zone).zones.length, 0); // the zone itself is being set
  assert.equal(planLines(t, block(0, 0, 0, 0, [0]), { left: THICK }).zones.length, 0); // elsewhere
});

test('cells taken out with Ctrl+click are left alone', () => {
  const t: BorderTable = { cells: grid(3, 3), zones: [] };
  assert.equal(planLines(t, block(0, 0, 2, 2, [0, 1, 2, 3, 5, 6, 7, 8]), { horizontal: DASH }).cells.has(4), false);
});

test('a button puts the line on, pressed again it gives the old one back (현재 모양↔이전 모양)', () => {
  const c = new LineChoice({ left: THIN, right: THIN, top: null, bottom: THIN, vertical: THIN });
  assert.deepEqual(c.style, THIN);
  c.restyle({ type: 1, width: 9 });
  assert.deepEqual(c.chosen(), {}); // no button is down: nothing changes
  c.press(['left']);
  assert.deepEqual(c.shown('left'), THICK);
  assert.equal(c.isDown(['left']), true);
  c.press(OUTSIDE); // the rest of them
  assert.deepEqual(Object.keys(c.chosen()).sort(), ['bottom', 'left', 'right', 'top']);
  assert.equal(c.isDown(OUTSIDE), true);
  assert.equal(c.isDown([...OUTSIDE, ...INSIDE]), false);
  c.press(OUTSIDE);
  assert.deepEqual(c.chosen(), {});
  assert.equal(c.shown('top'), null);
  assert.equal(c.shown('horizontal'), undefined);
  assert.equal(c.has(['horizontal']), false);
  c.press(['horizontal']);
  assert.deepEqual(c.chosen(), {});
});

test('선 모양 바로 적용: another line goes to the buttons that are down; without it they have to be pressed again', () => {
  const c = new LineChoice({ left: THIN, right: THIN, top: THIN, bottom: THIN });
  c.press(['left']);
  c.restyle(DASH);
  assert.deepEqual(c.chosen(), { left: DASH });
  c.immediate = false;
  c.restyle(THICK);
  assert.deepEqual(c.chosen(), { left: DASH });
  c.press(['left']);
  assert.deepEqual(c.chosen(), { left: THICK });
  c.press(['left']);
  assert.deepEqual(c.chosen(), {});
});

test('적용 범위: the buttons stay down where the other cells have such a line', () => {
  const c = new LineChoice({ left: THIN, vertical: THIN });
  c.press(['left', 'vertical']);
  c.reset({ left: DASH });
  assert.deepEqual(c.chosen(), { left: THIN });
  c.press(['left']);
  assert.deepEqual(c.shown('left'), DASH);
});

test('lines made of several are not thinner than they can be told apart', () => {
  assert.deepEqual([1, 7, 8, 9, 10, 11].map((t) => LINE_WIDTHS[leastWidth(t)]), [0.1, 0.1, 0.5, 0.7, 0.7, 2]);
  assert.equal(sameLine({ ...NO_LINE, width: 3 }, NO_LINE), true);
  assert.equal(sameLine({ ...THIN, color: '#ABCDEF' }, { ...THIN, color: '#abcdef' }), true);
  assert.equal(sameLine(null, null), false);
});
