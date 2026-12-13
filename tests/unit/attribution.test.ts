import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AttributionLayer, bodyAddr, type ParaDelta, type Run } from '../../packages/protocol/src/index.ts';

const p = (i: number) => bodyAddr(0, i);
const spans = (runs: Run[]) => runs.map((r) => `${r.author}:${r.start}-${r.end}`);

test('typing extends a run, typing inside someone else run splits it', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(0), off: 0, len: 3 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: p(0), off: 3, len: 2 }, 'kim', 2);
  assert.deepEqual(spans(l.get(p(0))), ['kim:0-5']);
  l.applyEffect({ t: 'ins', addr: p(0), off: 2, len: 1 }, 'lee', 3);
  assert.deepEqual(spans(l.get(p(0))), ['kim:0-2', 'lee:2-3', 'kim:3-6']);
});

test('deleting closes the gap and drops empty runs', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(0), off: 5, len: 4 }, 'kim', 1); // original text 0-5 has no run
  l.applyEffect({ t: 'del', addr: p(0), off: 3, len: 4 }, 'lee', 2);
  assert.deepEqual(spans(l.get(p(0))), ['kim:3-5']);
  l.applyEffect({ t: 'del', addr: p(0), off: 3, len: 2 }, 'lee', 3);
  assert.deepEqual(l.get(p(0)), []);
});

test('split moves the tail runs to the new paragraph and re-keys later paragraphs', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(0), off: 0, len: 6 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: p(1), off: 0, len: 2 }, 'lee', 1);
  const d: ParaDelta = { t: 'para', container: { sec: 0, path: [] }, at: 0, delta: 1, move: { fromRel: 0, ctrlFrom: 0, toRel: 1, ctrlTo: 0 } };
  l.applyEffect({ t: 'split', addr: p(0), off: 4, d }, 'kim', 2);
  assert.deepEqual(spans(l.get(p(0))), ['kim:0-4']);
  assert.deepEqual(spans(l.get(p(1))), ['kim:0-2']);
  assert.deepEqual(spans(l.get(p(2))), ['lee:0-2']);
});

test('merge appends the merged paragraph runs after the previous length', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(1), off: 0, len: 2 }, 'lee', 1);
  l.applyEffect({ t: 'ins', addr: p(2), off: 0, len: 1 }, 'kim', 1);
  const d: ParaDelta = { t: 'para', container: { sec: 0, path: [] }, at: 0, delta: -1, move: { fromRel: 1, ctrlFrom: 0, toRel: 0, ctrlTo: 0 } };
  l.applyEffect({ t: 'merge', addr: p(1), prevLen: 10, d }, 'lee', 2);
  assert.deepEqual(spans(l.get(p(0))), ['lee:10-12']);
  assert.deepEqual(spans(l.get(p(1))), ['kim:0-1']);
});

test('reset (admin checkpoint) clears everything; patch replaces one paragraph', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(0), off: 0, len: 2 }, 'kim', 1);
  l.applyEffect({ t: 'reset' }, 'admin', 2);
  assert.deepEqual(l.toJSON(), []);
  l.applyEffect({ t: 'patch', addr: p(3), runs: [{ start: 1, end: 4, author: 'park', ts: 3 }] }, 'park', 3);
  assert.deepEqual(spans(l.get(p(3))), ['park:1-4']);
});

test('JSON round trip is stable', () => {
  const l = new AttributionLayer();
  l.applyEffect({ t: 'ins', addr: p(2), off: 0, len: 2 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: p(1), off: 0, len: 2 }, 'lee', 1);
  assert.deepEqual(AttributionLayer.fromJSON(l.toJSON()).toJSON(), l.toJSON());
});

test('clearRegion forgets authorship inside one table only', async () => {
  const { AttributionLayer, bodyAddr, transformSteps } = await import('../../packages/protocol/src/index.ts');
  const l = new AttributionLayer();
  const inT = (cell: number) => ({ sec: 0, path: [{ para: 2, ctrl: 0, cell }], para: 0 });
  l.applyEffect({ t: 'ins', addr: inT(0), off: 0, len: 2 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: inT(3), off: 0, len: 2 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: { sec: 0, path: [{ para: 2, ctrl: 1, cell: 0 }], para: 0 }, off: 0, len: 1 }, 'kim', 1);
  l.applyEffect({ t: 'ins', addr: bodyAddr(0, 2), off: 0, len: 1 }, 'kim', 1);
  l.applyEffect({ t: 'clearRegion', anchor: bodyAddr(0, 2), ctrl: 0 }, 'lee', 2);
  l.applyEffect({ t: 'patch', addr: inT(4), runs: [{ start: 0, end: 2, author: 'kim', ts: 1 }] }, 'lee', 2);
  assert.deepEqual(
    l.entries().map((e) => e.addr).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    [bodyAddr(0, 2), { sec: 0, path: [{ para: 2, ctrl: 0, cell: 4 }], para: 0 }, { sec: 0, path: [{ para: 2, ctrl: 1, cell: 0 }], para: 0 }]
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );
  // a concurrent body split before the table moves the region
  const [[moved]] = transformSteps(
    [{ addrs: [], bind: [], effects: [{ t: 'clearRegion', anchor: bodyAddr(0, 2), ctrl: 0 }] }],
    [{ addrs: [bodyAddr(0, 0)], bind: [], effects: [{ t: 'split', addr: bodyAddr(0, 0), off: 0, d: { t: 'para', container: { sec: 0, path: [] }, at: 0, delta: 1 } }] }],
    true,
  );
  assert.deepEqual(moved!.effects[0], { t: 'clearRegion', anchor: bodyAddr(0, 3), ctrl: 0 });
});
