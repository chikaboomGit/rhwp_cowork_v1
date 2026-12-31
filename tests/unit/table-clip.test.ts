// Tables on the clipboard: the model for rhwp's Hangul paste, blocks of cells, the HTML's sizes (table-clip.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClip, cellCss, cellsInRange, cellsText, colorRef, cropShare, cutRect, cutSizes, findZones, hasMore, modelComment, paraMarks, pastedLook, readClip, readComment, trackSizes,
  uprightSize,
  type ClipCell, type ClipMark, type ClipPlace, type ClipSource, type ClipZone,
} from '../../packages/client/src/table-clip.ts';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface FakePara { text: string; marks?: ClipMark[]; tables?: Record<number, FakeTable>; char?: Any; para?: Any; runs?: Array<[number, number, number]> }
interface FakeTable { cells: Array<ClipCell & { props?: Any; paras: FakePara[] }>; props?: Any; zones?: ClipZone[] }

const cell = (cellIdx: number, row: number, col: number, text: string, more: Any = {}) =>
  ({ cellIdx, row, col, rowSpan: 1, colSpan: 1, paras: [{ text }], ...more });
/** r x c cells of 1000 x 300, "r0c0" … */
const plain = (rows: number, cols: number): FakeTable => ({
  cells: Array.from({ length: rows * cols }, (_, i) => cell(i, Math.floor(i / cols), i % cols, `r${Math.floor(i / cols)}c${i % cols}`)),
});

function source(body: FakePara[]): ClipSource {
  const para = (p: ClipPlace): FakePara => {
    let at = body[p.ppi]!;
    for (const s of p.path) at = at.tables![s.controlIndex]!.cells[s.cellIndex]!.paras[s.cellParaIndex]!;
    return at;
  };
  const table = (p: ClipPlace, c: number) => para(p).tables![c]!;
  return {
    text: (p) => para(p).text,
    runs: (p) => (para(p).runs ?? (para(p).text ? [[0, [...para(p).text].length, 1]] : [])).map(([startOffset, endOffset, charShapeId]) => ({ startOffset, endOffset, charShapeId })),
    charProps: (p, o) => ({ charShapeId: para(p).runs?.find(([a, b]) => o >= a && o < b)?.[2] ?? 1, fontSize: 1000, fontFamily: '바탕', ...para(p).char }),
    paraProps: (p) => ({ paraShapeId: 5, alignment: 'justify', headType: 'None', lineSpacingType: 'Percent', lineSpacing: 160, ...para(p).para }),
    style: () => null,
    marks: (p) => para(p).marks ?? [],
    fields: () => [],
    tableProps: (p, c) => ({ tableWidth: 2000, tableHeight: 600, pageBreak: 2, treatAsChar: true, ...table(p, c).props }),
    cells: (p, c) => table(p, c).cells.map(({ cellIdx, row, col, rowSpan, colSpan }) => ({ cellIdx, row, col, rowSpan, colSpan })),
    cellProps: (p, c, i) => ({ width: 1000, height: 300, fillType: 'none', borderFillId: 7, ...table(p, c).cells[i]!.props }),
    zones: (p, c) => table(p, c).zones ?? [],
    paraCount: (p, c, i) => table(p, c).cells[i]!.paras.length,
    page: () => ({ width: 59528, height: 84188, marginLeft: 8504, landscape: false }),
    numbering: () => null,
    bullet: () => null,
    picture: () => ({ props: { width: 100, height: 50, treatAsChar: true }, mime: 'image/png', base64: 'QUJD' }),
  };
}
const mark = (kind: string, control: number, at = 0, offset = at): ClipMark => ({ kind, control, at, offset, wide: true });
const withTable = (t: FakeTable, text = ''): FakePara => ({ text, marks: [mark('표', 0)], tables: { 0: t } });
const at: ClipPlace = { sec: 0, ppi: 0, path: [] };
const tableOf = (json: string) => Object.values(JSON.parse(json).cs as Record<string, Any>).find((c) => c.tr) as Any;
const textOf = (root: Any, table: Any) => table.tr.map((row: Any[]) => row.map((c) => {
  let key = root.sl[c.so].hp as string;
  const out: string[] = [];
  while (key) {
    out.push(root.sl[key].ru.flatMap((r: Any) => r.ch.map((x: Any) => x.t ?? '')).join(''));
    key = root.sl[key].np;
  }
  return out.join('¶');
}));

test('a table keeps the sizes, spans and texts of the original', () => {
  const t = plain(2, 2);
  t.cells = [cell(0, 0, 0, 'wide', { colSpan: 2, props: { width: 2000 } }), cell(1, 1, 0, 'a', { props: { width: 700 }, paras: [{ text: 'a' }, { text: 'b' }] }), cell(2, 1, 1, 'c', { props: { width: 1300 } })];
  const { json, dropped } = buildClip(source([withTable(t)]), { kind: 'table', at, control: 0 });
  const root = JSON.parse(json);
  const m = tableOf(json);
  assert.deepEqual([m.rc, m.cco, m.swi, m.she, m.pta], [2, 2, 2000, 600, true]);
  assert.deepEqual(m.tr.flat().map((c: Any) => { const q = root.sl[c.so].tc; return [q.ar, q.ac, q.sr, q.sc, q.sw, q.sh]; }), [[0, 0, 1, 2, 2000, 300], [1, 0, 1, 1, 700, 300], [1, 1, 1, 1, 1300, 300]]);
  assert.deepEqual(textOf(root, m), [['wide'], ['a¶b', 'c']]);
  assert.deepEqual(dropped, []);
});

test('a block of cells becomes a table of its own, cut merged cells with the size inside it', () => {
  const all: ClipCell[] = [
    { cellIdx: 0, row: 0, col: 0, rowSpan: 1, colSpan: 3 },
    { cellIdx: 1, row: 1, col: 0, rowSpan: 1, colSpan: 1 }, { cellIdx: 2, row: 1, col: 1, rowSpan: 1, colSpan: 1 }, { cellIdx: 3, row: 1, col: 2, rowSpan: 1, colSpan: 1 },
  ];
  const part = cellsInRange(all, { startRow: 0, startCol: 1, endRow: 1, endCol: 2 });
  assert.deepEqual(part.map((c) => [c.cellIdx, c.row, c.col, c.colSpan]), [[0, 0, 0, 2], [2, 1, 0, 1], [3, 1, 1, 1]]);
  assert.equal(cutSizes(all, part, (i) => ({ width: i ? 500 : 1500, height: 300 })).get(0)!.width, 1000);

  const { json } = buildClip(source([withTable(plain(3, 3))]), { kind: 'table', at, control: 0, range: { startRow: 1, startCol: 1, endRow: 2, endCol: 2, without: new Set([8]) } });
  const m = tableOf(json);
  assert.deepEqual([m.rc, m.cco, m.swi, m.she], [2, 2, 2000, 600]);
  assert.deepEqual(textOf(JSON.parse(json), m), [['r1c1', 'r1c2'], ['r2c1', '']]);
});

test('text is copied by characters, tabs apart, with the shapes of its runs', () => {
  const t = plain(1, 1);
  t.cells[0]!.paras = [{ text: '가😀\t나', runs: [[0, 2, 1], [2, 4, 9]] }];
  const { json } = buildClip(source([withTable(t)]), { kind: 'table', at, control: 0 });
  const root = JSON.parse(json);
  const p = root.sl[root.sl[tableOf(json).tr[0][0].so].hp];
  assert.deepEqual(p.ru.map((r: Any) => r.ch), [[{ t: '가😀' }], [{ cc: 9, wi: 4000, le: 0, ty: 1 }, { t: '나' }]]);
  assert.deepEqual(root.rhwp.paras[0].inner[0].table.cells[0].paras[0].chars, [[0, 2, 1], [2, 4, 9]]);
});

test('nested tables and pictures come along; other objects are named', () => {
  const t = plain(1, 1);
  t.cells[0]!.paras = [{ ...withTable(plain(1, 2), 'ab'), marks: paraMarks([{ kind: '글상자', control: 2, offset: 0, width: 0 }, { kind: '표', control: 0, offset: 1, width: 1 }, { kind: '그림', control: 1, offset: 2, width: 1 }], 2) }];
  const { json, dropped } = buildClip(source([withTable(t)]), { kind: 'table', at, control: 0 });
  const root = JSON.parse(json);
  assert.deepEqual(dropped, ['글상자']);
  const p = root.sl[root.sl[root.cs[root.ro[root.ro.hp].ru.at(-1).ch.at(-1).co].tr[0][0].so].hp];
  assert.deepEqual(p.ru[0].ch.map((c: Any) => c.t ?? (root.cs[c.co].tr ? 'table' : root.cs[c.co].rc.img.bi)), ['a', 'table', 'b', 'image1.png']);
  assert.equal(root.bidt['image1.png'], 'QUJD');
});

test('objects in the line count for carets, not for the text', () => {
  const pics = [{ kind: '그림', control: 0, offset: 0, width: 0 }, { kind: '그림', control: 1, offset: 1, width: 1 }, { kind: '표', control: 2, offset: 2, width: 1 }];
  assert.deepEqual(paraMarks(pics, 9).map((m) => [m.at, m.offset]), [[0, 0], [1, 1], [3, 2]]);
  assert.deepEqual(paraMarks(pics, 0).map((m) => [m.at, m.offset]), [[0, 0], [0, 0], [1, 0]]); // an empty paragraph counts the objects
  const src = source([{ text: 'abcd', marks: [mark('표', 0, 1), mark('표', 1, 4, 3)], tables: { 0: plain(1, 1), 1: plain(1, 1) } }]);
  const parts = (from: number, to: number) => {
    const root = JSON.parse(buildClip(src, { kind: 'body', sec: 0, from: { para: 0, offset: from }, to: { para: 0, offset: to } }).json);
    return root.ro[root.ro.hp].ru.flatMap((r: Any) => r.ch.map((c: Any) => c.t ?? (root.cs[c.co].tr ? '[t]' : ''))).join('');
  };
  assert.deepEqual([parts(0, 6), parts(0, 1), parts(1, 3), parts(2, 5), parts(5, 6)], ['a[t]bc[t]d', 'a', '[t]b', 'bc[t]', 'd']);
});

test('what is cut off a picture is counted from its original size', () => {
  const src = { ...source([withTable({ cells: [cell(0, 0, 0, '', { paras: [{ text: '', marks: [mark('그림', 0)] }] })] })]), picture: () => ({ props: { width: 500, height: 400, originalWidth: 1000, originalHeight: 800, cropLeft: 100, cropRight: 200, cropTop: 0, cropBottom: 50 }, mime: 'image/jpeg', base64: 'QQ==' }) };
  const pic = (Object.values(JSON.parse(buildClip(src, { kind: 'table', at, control: 0 }).json).cs) as Any[]).find((c) => c.rc?.img)!.rc;
  assert.deepEqual([pic.il, pic.ir, pic.it, pic.ib, pic.img.bi], [100, 800, 0, 750, 'image1.jpg']);
  const share = (originalWidth: number, originalHeight: number, cropLeft: number, cropTop: number, cropRight: number, cropBottom: number) =>
    Object.values(cropShare({ originalWidth, originalHeight, cropLeft, cropTop, cropRight, cropBottom }) ?? {}).map((v) => Math.round(v * 100) / 100);
  assert.deepEqual(share(1000, 800, 0, 0, 0, 0), []);
  assert.deepEqual(share(302400, 403200, 0, 0, 75600, 100800), []); // whole: the size counts 100 to the pixel, the cut 75
  assert.deepEqual(share(1000, 800, 0, 0, 200, 0), [0, 0, 0.2, 0]);
  assert.deepEqual(share(1000, 800, 100, 0, 0, 80), [0.1, 0, 0, 0.1]);
  const full = { originalWidth: 302400, originalHeight: 403200, fullWidth: 226800, fullHeight: 302400 };
  assert.equal(cropShare({ ...full, cropLeft: 0, cropTop: 0, cropRight: 75600, cropBottom: 100800 }), null);
  assert.deepEqual(cropShare({ ...full, cropLeft: 22680, cropTop: 0, cropRight: 189000, cropBottom: 100800 }), { left: 0.1, top: 0, right: 0.5, bottom: 0 });
});

test('a selection of body text carries the tables between its ends', () => {
  const src = source([{ text: 'front' }, withTable(plain(1, 1)), { text: 'behind' }]);
  const { json } = buildClip(src, { kind: 'body', sec: 0, from: { para: 0, offset: 2 }, to: { para: 2, offset: 3 } });
  const root = JSON.parse(json);
  const out: string[] = [];
  for (let key = root.ro.hp; key; key = root.ro[key].np) out.push(root.ro[key].ru.flatMap((r: Any) => r.ch.map((c: Any) => c.t ?? (root.cs[c.co].tr ? '[table]' : ''))).join(''));
  assert.deepEqual(out, ['ont', '[table]', 'beh']);
});

test('what the model has no word for is noted with the ids of the open document', () => {
  const t = plain(1, 2);
  t.cells[0]!.props = { fillType: 'gradient', borderFillId: 12 };
  t.cells[1]!.paras = [{ text: 'x', para: { headType: 'Number', paraShapeId: 33, numberingId: 1 } }];
  const { json } = buildClip(source([withTable(t)]), { kind: 'table', at, control: 0 }, 'doc-1');
  const { clip, model } = readClip(json, { width: 100, height: 200 });
  const look = clip.paras[0]!.inner[0]!.table!;
  assert.deepEqual([clip.doc, look.cells[0]!.rich, look.cells[0]!.border, look.cells[1]!.paras[0]!.head, look.cells[1]!.paras[0]!.shape], ['doc-1', true, 12, true, 33]);
  assert.ok(hasMore(clip.paras));
  assert.equal(JSON.parse(model).rhwp, undefined);
  assert.ok(!hasMore(readClip(buildClip(source([withTable(plain(1, 2))]), { kind: 'table', at, control: 0 }).json, {}).clip.paras));
});

test('a paste keeps the paper of the document it goes into', () => {
  const { json } = buildClip(source([withTable(plain(1, 1))]), { kind: 'table', at, control: 0 });
  const page = (s: string) => (Object.values(JSON.parse(s).cs) as Any[]).find((c) => c.pp && !c.tr).pp;
  assert.deepEqual([page(json).wi, page(json).ls], [59528, true]);
  const { model } = readClip(json, { width: 84188, height: 59528, landscape: true });
  assert.deepEqual([page(model).wi, page(model).ls], [84188, false]);
});

test('no text ends the comment early', () => {
  const json = JSON.stringify({ t: 'a --> b <!-- c --', u: '-- >' });
  const html = `<p>x</p>${modelComment('data-rhwp-model', json)}<p>y</p>`;
  assert.equal(html.match(/-->/g)!.length, 1);
  assert.deepEqual(JSON.parse(readComment('data-rhwp-model', html)!), JSON.parse(json));
  assert.equal(readComment('data-rhwp-model', '<p>nothing</p>'), null);
});

test('plain text is tab-separated, cells with breaks quoted', () => {
  const cells = cellsInRange(source([withTable(plain(2, 2))]).cells(at, 0), undefined);
  assert.equal(cellsText(cells, (i) => ['a', 'say "b"\nc', '', 'd'][i]!), 'a\t"say ""b""\nc"\n\td');
});

test('columns and rows are worked out from the cells, merged ones too', () => {
  const c = (row: number, col: number, colSpan: number, width: number, rowSpan = 1, height = 300) => ({ row, col, colSpan, rowSpan, width, height }) as Any;
  assert.deepEqual(trackSizes([c(0, 0, 2, 900), c(0, 2, 1, 400), c(1, 0, 1, 300), c(1, 1, 2, 1000)]), { cols: [300, 600, 400], rows: [300, 300] });
  assert.deepEqual(trackSizes([c(0, 0, 3, 900)]).cols, [300, 300, 300]);
});

test('the HTML of a cell carries its size, margins and lines', () => {
  const line = { type: 1, width: 1, color: '#112233' };
  const css = cellCss(
    { applyInnerMargin: false, verticalAlign: 1, borderLeft: line, borderRight: { type: 8, width: 7, color: '#000000' }, borderTop: { type: 0 }, borderBottom: line },
    { paddingLeft: 510, paddingRight: 510, paddingTop: 141, paddingBottom: 141 }, { width: 7200, height: 3600 },
  );
  assert.deepEqual([css.width, css.height, css.padding, css['vertical-align']], ['72.00pt', '36.00pt', '1.41pt 5.10pt 1.41pt 5.10pt', 'middle']);
  assert.deepEqual([css['border-left'], css['border-right'], css['border-top']], ['0.34pt solid #112233', '1.42pt double #000000', 'none']);
  assert.equal(colorRef('#112233'), 0x332211);
});

test('the size of a turned picture before it was turned', () => {
  const box = (w: number, h: number, angle: number) => {
    const [c, s] = [Math.abs(Math.cos((angle * Math.PI) / 180)), Math.abs(Math.sin((angle * Math.PI) / 180))];
    return { width: Math.round(w * c + h * s), height: Math.round(w * s + h * c), rotationAngle: angle, originalWidth: 40000, originalHeight: 20000 };
  };
  for (const angle of [0, 30, 45, 50, 90, 135, 180, 200, 270, -90, -30]) {
    const [w, h] = uprightSize(box(4000, 2000, angle));
    assert.ok(Math.abs(w - 4000) < 4 && Math.abs(h - 2000) < 4, `${angle}: ${w} x ${h}`);
  }
  assert.deepEqual(uprightSize({ width: 100, height: 5000, rotationAngle: 30 }), [100, 5000]); // no such box: left as it is
});

const rect = (startRow: number, startCol: number, endRow: number, endCol: number) => ({ startRow, startCol, endRow, endCol });
/** What the engine can tell of zones (the lowest first): the one uppermost on each cell, and whether there is one of these cells. */
const engine = (cells: readonly ClipCell[], zones: Array<[number, ReturnType<typeof rect>]>) => ({
  top: new Map(cells.flatMap((c) => {
    const z = zones.filter(([, r]) => c.row >= r.startRow && c.row <= r.endRow && c.col >= r.startCol && c.col <= r.endCol).at(-1);
    return z ? [[c.cellIdx, z[0]] as const] : [];
  })),
  exists: (r: Any) => zones.some(([, z]) => JSON.stringify(z) === JSON.stringify({ startRow: r.startRow, startCol: r.startCol, endRow: r.endRow, endCol: r.endCol })),
});

test('colours over several cells are found again from what each cell shows', () => {
  const { cells } = plain(4, 4);
  const find = (zones: Array<[number, ReturnType<typeof rect>]>) => {
    const { top, exists } = engine(cells, zones);
    return findZones(cells, top, exists).map(({ border, ...r }) => [border, r]);
  };
  assert.deepEqual(find([]), []);
  assert.deepEqual(find([[9, rect(1, 0, 2, 3)]]), [[9, rect(1, 0, 2, 3)]]);
  assert.deepEqual(find([[9, rect(0, 0, 0, 1)], [9, rect(2, 2, 3, 3)]]), [[9, rect(0, 0, 0, 1)], [9, rect(2, 2, 3, 3)]], 'the same look twice');
  assert.deepEqual(find([[9, rect(0, 0, 3, 3)], [8, rect(1, 1, 2, 2)]]), [[9, rect(0, 0, 3, 3)], [8, rect(1, 1, 2, 2)]], 'the lower one first');
  // the lower one's first cell is covered: what can be seen of it is kept
  const seen = find([[9, rect(0, 0, 1, 3)], [8, rect(0, 0, 0, 0)]]);
  const shown = (zones: Any[], r: number, c: number) => zones.filter(([, z]) => r >= z.startRow && r <= z.endRow && c >= z.startCol && c <= z.endCol).at(-1)?.[0];
  for (const c of cells) assert.equal(shown(seen, c.row, c.col), c.row === 0 && c.col === 0 ? 8 : c.row < 2 ? 9 : undefined, `cell ${c.row},${c.col}`);
});

test('colours over several cells come along with a table and with a part of it', () => {
  const t = plain(3, 3);
  t.zones = [{ ...rect(1, 0, 2, 1), border: 9, props: { width: 1000, borderFillId: 9, fillType: 'solid', fillColor: '#00ccff', borderLeft: { type: 1 }, verticalAlign: 1 } }];
  const clipOf = (range?: Any) => readClip(buildClip(source([withTable(t)]), { kind: 'table', at, control: 0, ...(range ? { range } : {}) }).json, {}).clip;
  const whole = clipOf();
  const zones = whole.paras[0]!.inner[0]!.table!.zones!;
  assert.deepEqual(zones.map(({ props: _p, ...z }) => z), [{ ...rect(1, 0, 2, 1), border: 9 }]);
  assert.deepEqual(whole.pool[zones[0]!.props], { fillType: 'solid', fillColor: '#00ccff', borderLeft: { type: 1 } }, 'only how it is painted');
  assert.equal(hasMore(whole.paras), true);
  const part = clipOf(rect(0, 1, 1, 2)).paras[0]!.inner[0]!.table!;
  assert.deepEqual(part.zones!.map(({ props: _p, ...z }) => z), [{ ...rect(1, 0, 1, 0), border: 9 }], 'counted from the first cell of the block');
  const rest = clipOf(rect(0, 0, 0, 2));
  assert.equal(rest.paras[0]!.inner[0]!.table!.zones, undefined);
  assert.equal(hasMore(rest.paras), false);
  assert.equal(cutRect(rect(0, 0, 1, 1), rect(2, 2, 3, 3)), null);
});

test('cells pasted over others give them colour, lines and margins, not their size', () => {
  const props = {
    width: 1000, height: 300, fillType: 'solid', fillColor: '#ffcc00', patternType: -1, borderLeft: { type: 1 }, diagonalLine: 1, centerLine: 'NONE',
    verticalAlign: 1, applyInnerMargin: true, paddingLeft: 141, isHeader: true, cellProtect: true, textDirection: 1,
  };
  assert.deepEqual(pastedLook(props), {
    fillType: 'solid', fillColor: '#ffcc00', patternType: -1, borderLeft: { type: 1 }, diagonalLine: 1, centerLine: 'NONE', verticalAlign: 1, applyInnerMargin: true, paddingLeft: 141,
  });
});

test('the HTML of a cell without a colour of its own shows the one it lies in', () => {
  const size = { width: 1000, height: 300 };
  const zone = { fillType: 'solid', fillColor: '#00ccff' };
  assert.equal(cellCss({ fillType: 'none' }, {}, size, zone)['background-color'], '#00ccff');
  assert.equal(cellCss({ fillType: 'solid', fillColor: '#ffcc00' }, {}, size, zone)['background-color'], undefined, 'rhwp writes the cell\'s own');
  assert.equal(cellCss({ fillType: 'none' }, {}, size)['background-color'], undefined);
});
