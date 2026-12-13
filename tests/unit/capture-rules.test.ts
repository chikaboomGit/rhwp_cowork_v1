import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AttributionLayer,
  bodyAddr,
  charLength,
  ctrlsBefore,
  rangeEffect,
  remapByText,
  rewriteRuns,
  splitEffect,
  type Run,
} from '../../packages/protocol/src/index.ts';
import { capInsertTable, capRange, capSplit, FakeDoc } from './helpers/fake-doc.ts';

const run = (start: number, end: number, author: string): Run => ({ start, end, author, ts: 1 });

test('capture rules match the reference capture of the simulation', () => {
  const doc = FakeDoc.create(['abcdefg', 'xyz', 'qq']);
  doc.applySteps([capInsertTable(doc, bodyAddr(0, 0), 2, 1)]);
  doc.applySteps([capInsertTable(doc, bodyAddr(0, 0), 5, 1)]);
  doc.applySteps([capInsertTable(doc, bodyAddr(0, 1), 1, 1)]);
  const p0 = doc.para(bodyAddr(0, 0));
  const p1 = doc.para(bodyAddr(0, 1));
  assert.equal(p0.ctrls.length, 2);
  assert.equal(ctrlsBefore([2, 4], 3), 1);
  const k = FakeDoc.ctrlsBefore(p0, 4);
  assert.deepEqual(splitEffect(bodyAddr(0, 0), 4, k), capSplit(doc, bodyAddr(0, 0), 4).effects[0]);
  const ref = capRange(doc, bodyAddr(0, 0), 4, bodyAddr(0, 1), 3);
  assert.deepEqual(
    rangeEffect(bodyAddr(0, 0), 4, bodyAddr(0, 1), 3, FakeDoc.ctrlsBefore(p0, 4), p0.ctrls.length, FakeDoc.ctrlsBefore(p1, 3)),
    ref.effects[0],
  );
});

test('rewriteRuns keeps untouched prefix and suffix and attributes the rest', () => {
  // single paragraph: "hello world" -> "hello big world"
  assert.deepEqual(rewriteRuns('hello world', [run(0, 5, 'kim')], ['hello big world'], 'lee', 9), [
    [run(0, 5, 'kim'), { start: 6, end: 10, author: 'lee', ts: 9 }],
  ]);
  // paste of three paragraphs in the middle of "abXYcd": "ab" + "1" | "2" | "3" + "cd"
  const out = rewriteRuns('abcd', [run(0, 4, 'kim')], ['ab1', '2', '3cd'], 'lee', 9);
  assert.deepEqual(out, [
    [run(0, 2, 'kim'), { start: 2, end: 3, author: 'lee', ts: 9 }],
    [{ start: 0, end: 1, author: 'lee', ts: 9 }],
    [{ start: 0, end: 1, author: 'lee', ts: 9 }, run(1, 3, 'kim')],
  ]);
  // repeated characters do not double count prefix and suffix
  assert.deepEqual(rewriteRuns('aa', [], ['aaa'], 'lee', 9), [[{ start: 2, end: 3, author: 'lee', ts: 9 }]]);
  assert.equal(charLength('가😀a'), 3);
});

test('remapByText re-attaches runs of moved table paragraphs', () => {
  const cell = (k: number) => ({ sec: 0, path: [{ para: 1, ctrl: 0, cell: k }], para: 0 });
  const effects = remapByText(
    [
      { text: '이름', runs: [run(0, 2, 'kim')] },
      { text: '', runs: [] },
      { text: '홍길동', runs: [run(0, 3, 'lee')] },
    ],
    [
      { addr: cell(0), text: '이름' },
      { addr: cell(1), text: '' },
      { addr: cell(2), text: '' },
      { addr: cell(3), text: '홍길동' },
    ],
  );
  const l = new AttributionLayer();
  for (const e of effects) l.applyEffect(e, 'x', 0);
  assert.deepEqual(l.get(cell(0)), [run(0, 2, 'kim')]);
  assert.deepEqual(l.get(cell(3)), [run(0, 3, 'lee')]);
  assert.equal(l.entries().length, 2);
});
