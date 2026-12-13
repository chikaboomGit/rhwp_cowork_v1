import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bodyAddr,
  shiftAddr,
  transformDelta,
  type ParaAddr,
  type ParaDelta,
} from '../../packages/protocol/src/index.ts';

const cell = (host: number, ctrl: number, c: number, para: number): ParaAddr => ({
  sec: 0,
  path: [{ para: host, ctrl, cell: c }],
  para,
});

const split = (p: number, ctrlFrom = 0): ParaDelta => ({
  t: 'para',
  container: { sec: 0, path: [] },
  at: p,
  delta: 1,
  move: { fromRel: 0, ctrlFrom, toRel: 1, ctrlTo: 0 },
});

test('split shifts later paragraphs only', () => {
  assert.equal(shiftAddr(bodyAddr(0, 2), split(3)).addr.para, 2);
  assert.equal(shiftAddr(bodyAddr(0, 3), split(3)).addr.para, 3);
  assert.equal(shiftAddr(bodyAddr(0, 4), split(3)).addr.para, 5);
});

test('split carries controls after the split point into the new paragraph', () => {
  // paragraph 3 has two tables; the split happens after the first one
  const before = shiftAddr(cell(3, 0, 1, 0), split(3, 1));
  assert.deepEqual(before.addr, cell(3, 0, 1, 0));
  const after = shiftAddr(cell(3, 1, 2, 4), split(3, 1));
  assert.deepEqual(after.addr, cell(4, 0, 2, 4));
  // a table in a later paragraph just follows the paragraph shift
  assert.deepEqual(shiftAddr(cell(5, 0, 0, 0), split(3)).addr, cell(6, 0, 0, 0));
});

test('merge moves the removed paragraph and its controls into the previous one', () => {
  const merge: ParaDelta = {
    t: 'para',
    container: { sec: 0, path: [] },
    at: 2,
    delta: -1,
    move: { fromRel: 1, ctrlFrom: 0, toRel: 0, ctrlTo: 2 },
  };
  const merged = shiftAddr(bodyAddr(0, 3), merge);
  assert.equal(merged.merged, true);
  assert.equal(merged.addr.para, 2);
  assert.deepEqual(shiftAddr(cell(3, 0, 1, 0), merge).addr, cell(2, 2, 1, 0));
  assert.equal(shiftAddr(bodyAddr(0, 7), merge).addr.para, 6);
});

test('removal deletes nested content of removed paragraphs that do not move', () => {
  const del: ParaDelta = { t: 'para', container: { sec: 0, path: [] }, at: 1, delta: -3 };
  assert.equal(shiftAddr(cell(2, 0, 0, 0), del).gone, true);
  assert.equal(shiftAddr(bodyAddr(0, 5), del).addr.para, 2);
});

test('control insertion shifts nested addresses of later controls', () => {
  const r = shiftAddr(cell(3, 1, 0, 2), { t: 'ctrl', para: bodyAddr(0, 3), at: 1, delta: 1 });
  assert.deepEqual(r.addr, cell(3, 2, 0, 2));
  const r2 = shiftAddr(cell(3, 0, 0, 2), { t: 'ctrl', para: bodyAddr(0, 3), at: 1, delta: 1 });
  assert.deepEqual(r2.addr, cell(3, 0, 0, 2));
});

test('paragraph deltas inside a cell do not affect the body', () => {
  const d: ParaDelta = { t: 'para', container: { sec: 0, path: [{ para: 3, ctrl: 0, cell: 1 }] }, at: 0, delta: 1 };
  assert.equal(shiftAddr(bodyAddr(0, 5), d).addr.para, 5);
  assert.equal(shiftAddr(cell(3, 0, 1, 1), d).addr.para, 2);
  assert.equal(shiftAddr(cell(3, 0, 0, 1), d).addr.para, 1);
});

test('insertion tie: the later delta lands after the earlier block', () => {
  const a = split(3);
  const b: ParaDelta = { t: 'para', container: { sec: 0, path: [] }, at: 3, delta: 2 };
  assert.equal((transformDelta(a, b, true) as ParaDelta).at, 5);
  assert.equal((transformDelta(a, b, false) as ParaDelta).at, 3);
});

test('a body split shifts the container path of a cell delta', () => {
  const inCell: ParaDelta = { t: 'para', container: { sec: 0, path: [{ para: 4, ctrl: 0, cell: 0 }] }, at: 0, delta: 1 };
  const t = transformDelta(inCell, split(1), true) as ParaDelta;
  assert.equal(t.container.path[0]!.para, 5);
});
