// Section split / merge (구역 나누기, 편집 용지 "새 구역으로", their undo): the 'sec' structure delta and the
// rule that works it out from the body before and after.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AttributionLayer,
  bodyAddr,
  HF_SEC_BASE,
  HF_SEC_STRIDE,
  mapLockTarget,
  sectionEffects,
  shiftAddr,
  transformDelta,
  type BodyShape,
  type ParaAddr,
  type SecDelta,
  validateBatch,
} from '../../packages/protocol/src/index.ts';

const cut = (sec: number, first: number): SecDelta => ({ t: 'sec', sec, first, delta: 1 });
const join = (sec: number, first: number): SecDelta => ({ t: 'sec', sec, first, delta: -1 });
const at = (a: ParaAddr, d: SecDelta) => shiftAddr(a, d).addr;
const hf = (sec: number, para: number): ParaAddr => ({ sec: HF_SEC_BASE + sec * HF_SEC_STRIDE + 500, path: [], para });

test('a section split moves the paragraphs from `first` on, and later sections, along', () => {
  assert.deepEqual(at(bodyAddr(0, 2), cut(0, 3)), bodyAddr(0, 2));
  assert.deepEqual(at(bodyAddr(0, 3), cut(0, 3)), bodyAddr(1, 0));
  assert.deepEqual(at(bodyAddr(0, 7), cut(0, 3)), bodyAddr(1, 4));
  assert.deepEqual(at(bodyAddr(1, 5), cut(0, 3)), bodyAddr(2, 5));
  // a cell follows the body paragraph that holds its table
  const inTable: ParaAddr = { sec: 0, path: [{ para: 4, ctrl: 2, cell: 1 }], para: 0 };
  assert.deepEqual(at(inTable, cut(0, 3)), { sec: 1, path: [{ para: 1, ctrl: 2, cell: 1 }], para: 0 });
  // headers / footers follow their section
  assert.deepEqual(at(hf(0, 1), cut(0, 3)), hf(0, 1));
  assert.deepEqual(at(hf(1, 1), cut(0, 3)), hf(2, 1));
});

test('a section merge is the split backwards; the merged-away section loses its headers', () => {
  for (const a of [bodyAddr(0, 2), bodyAddr(0, 7), bodyAddr(1, 5), { sec: 0, path: [{ para: 4, ctrl: 2, cell: 1 }], para: 0 }]) {
    assert.deepEqual(at(at(a, cut(0, 3)), join(0, 3)), a);
  }
  assert.deepEqual(at(hf(2, 0), join(0, 3)), hf(1, 0));
  assert.equal(shiftAddr(hf(1, 0), join(0, 3)).gone, true);
});

test('paragraph changes and a section split transform both ways', () => {
  const ins = (s: number, a: number, n: number) => ({ t: 'para' as const, container: { sec: s, path: [] }, at: a, delta: n });
  // inserted before the boundary: it moves; after it: the change moves into the new section
  assert.deepEqual(transformDelta(cut(0, 3), ins(0, 1, 2), false), cut(0, 5));
  assert.deepEqual(transformDelta(ins(0, 1, 2), cut(0, 3), false), ins(0, 1, 2));
  assert.deepEqual(transformDelta(cut(0, 3), ins(0, 4, 1), false), cut(0, 3));
  assert.deepEqual(transformDelta(ins(0, 4, 1), cut(0, 3), false), ins(1, 1, 1));
  // a removal across the boundary cannot be placed
  assert.equal(transformDelta(cut(0, 3), ins(0, 1, -3), false), null);
  assert.equal(transformDelta(ins(0, 1, -3), cut(0, 3), false), null);
  // two section changes at once are not reconciled
  assert.equal(transformDelta(cut(0, 3), cut(1, 2), false), null);
});

test('range locks follow a split, and are dropped when cut in two', () => {
  const range = (from: number, to: number) => ({ t: 'range' as const, container: { sec: 0, path: [] }, from, to });
  assert.deepEqual(mapLockTarget(range(4, 6), [cut(0, 3)]), { t: 'range', container: { sec: 1, path: [] }, from: 1, to: 3 });
  assert.deepEqual(mapLockTarget(range(0, 1), [cut(0, 3)]), range(0, 1));
  assert.equal(mapLockTarget(range(2, 4), [cut(0, 3)]), null);
});

const shape = (texts: string[][], ctrls?: number[][]): BodyShape => ({ texts, ctrls: ctrls ?? texts.map((s) => s.map(() => 0)) });

test('sectionEffects: a split between paragraphs, with the definitions rhwp adds to the new first paragraph', () => {
  const pre = shape([['a', 'b', 'c', 'd']], [[2, 0, 1, 0]]);
  const post = shape([['a', 'b'], ['c', 'd']], [[2, 0], [3, 0]]);
  assert.deepEqual(sectionEffects(pre, post), [
    { t: 'struct', d: cut(0, 2) },
    { t: 'struct', d: { t: 'ctrl', para: bodyAddr(1, 0), at: 0, delta: 2 } },
  ]);
  // and its undo
  assert.deepEqual(sectionEffects(post, pre), [
    { t: 'struct', d: { t: 'ctrl', para: bodyAddr(1, 0), at: 0, delta: -2 } },
    { t: 'struct', d: join(0, 2) },
  ]);
});

test('sectionEffects: a split inside a paragraph, and authorship that survives it and its undo', () => {
  const pre = shape([['x', 'hello world', 'y'], ['z']], [[0, 1, 0], [2]]);
  const post = shape([['x', 'hello '], ['world', 'y'], ['z']], [[0, 0], [3, 0], [2]]);
  const fx = sectionEffects(pre, post)!;
  assert.deepEqual(fx.map((e) => (e.t === 'struct' ? e.d.t : e.t)), ['split', 'sec', 'ctrl']);
  const layer = new AttributionLayer();
  layer.applyEffect({ t: 'patch', addr: bodyAddr(0, 1), runs: [{ start: 0, end: 11, author: 'kim', ts: 1 }] }, 'kim', 1);
  layer.applyEffect({ t: 'patch', addr: bodyAddr(1, 0), runs: [{ start: 0, end: 1, author: 'lee', ts: 1 }] }, 'lee', 1);
  const before = JSON.stringify(layer.toJSON());
  for (const e of fx) layer.applyEffect(e, 'kim', 2);
  assert.deepEqual(layer.get(bodyAddr(0, 1)), [{ start: 0, end: 6, author: 'kim', ts: 1 }]);
  assert.deepEqual(layer.get(bodyAddr(1, 0)), [{ start: 0, end: 5, author: 'kim', ts: 1 }]);
  assert.deepEqual(layer.get(bodyAddr(2, 0)), [{ start: 0, end: 1, author: 'lee', ts: 1 }]);
  const back = sectionEffects(post, pre)!;
  assert.deepEqual(back.map((e) => (e.t === 'struct' ? e.d.t : e.t)), ['ctrl', 'sec', 'merge']);
  for (const e of back) layer.applyEffect(e, 'kim', 3);
  assert.equal(JSON.stringify(layer.toJSON()), before);
});

test('sectionEffects: a table in the new first paragraph keeps its cells (control indices move past the definitions)', () => {
  const pre = shape([['a', '', 'b']], [[2, 1, 0]]);
  const post = shape([['a'], ['', 'b']], [[2], [3, 0]]);
  const fx = sectionEffects(pre, post)!;
  const cellAddr: ParaAddr = { sec: 0, path: [{ para: 1, ctrl: 0, cell: 3 }], para: 0 };
  let a = cellAddr;
  for (const e of fx) if (e.t === 'struct') a = shiftAddr(a, e.d).addr;
  assert.deepEqual(a, { sec: 1, path: [{ para: 0, ctrl: 2, cell: 3 }], para: 0 });
});

test('sectionEffects: anything but one section more or less is not a split / merge', () => {
  assert.equal(sectionEffects(shape([['a', 'b']]), shape([['a'], ['c']])), null);
  assert.equal(sectionEffects(shape([['a']]), shape([['a'], ['b'], ['c']])), null);
});

test('the server accepts section deltas on the wire', () => {
  const batch = {
    id: 'b1',
    author: 'u1',
    cls: 'C',
    steps: [{ call: { m: 'splitSection', a: [0, 2, 0] }, addrs: [bodyAddr(0, 2)], bind: [], effects: [{ t: 'struct', d: cut(0, 2) }] }],
  };
  assert.equal(validateBatch(batch), null);
  assert.match(validateBatch({ ...batch, steps: [{ ...batch.steps[0]!, effects: [{ t: 'struct', d: { t: 'sec', sec: 0, first: 2, delta: 2 } }] }] }) ?? '', /bad effects/);
});
