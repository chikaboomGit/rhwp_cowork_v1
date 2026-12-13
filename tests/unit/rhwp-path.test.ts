import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bodyAddr,
  decodeRhwpPath,
  encodeRhwpPath,
  regionProbe,
  toRhwpPath,
  transformSteps,
  validateBatch,
  type ParaAddr,
  type Step,
} from '../../packages/protocol/src/index.ts';

// rhwp doc example: body paragraph 3 -> control 1 (outer table) -> cell 2, paragraph 0
// -> control 0 (inner table) -> cell 5, paragraph 1
const nested: ParaAddr = { sec: 0, path: [{ para: 3, ctrl: 1, cell: 2 }, { para: 0, ctrl: 0, cell: 5 }], para: 1 };
const nestedJson = '[{"controlIndex":1,"cellIndex":2,"cellParaIndex":0},{"controlIndex":0,"cellIndex":5,"cellParaIndex":1}]';

test('rhwp cell paths round-trip with ParaAddr', () => {
  assert.equal(encodeRhwpPath(nested), nestedJson);
  assert.equal(toRhwpPath(nested).ppi, 3);
  assert.deepEqual(decodeRhwpPath(nestedJson, 0, 3), nested);
  assert.deepEqual(toRhwpPath(bodyAddr(1, 4)), { ppi: 4, steps: [] });
  assert.deepEqual(decodeRhwpPath('[]', 1, 4), bodyAddr(1, 4));
  // table-targeting paths only carry controlIndex on the last step
  const table = regionProbe({ sec: 0, path: [{ para: 3, ctrl: 1, cell: 2 }], para: 0 }, 0);
  assert.equal(encodeRhwpPath(table), '[{"controlIndex":1,"cellIndex":2,"cellParaIndex":0},{"controlIndex":0,"cellIndex":0,"cellParaIndex":0}]');
  assert.throws(() => decodeRhwpPath('[{"cellIndex":1}]', 0, 0));
});

test('cell path arguments follow concurrent structure changes', () => {
  // insertTextInCellByPath(sec, ppi, path_json, char_offset, text)
  const typing: Step = {
    call: { m: 'insertTextInCellByPath', a: [0, 3, nestedJson, 2, '가나'] },
    addrs: [nested],
    bind: [
      { arg: 0, addr: 0, field: 'sec' },
      { arg: 1, addr: 0, field: 'pathPara', level: 0 },
      { arg: 2, addr: 0, field: 'cellPathJson', codec: 'rhwp' },
    ],
    effects: [{ t: 'ins', addr: nested, off: 2, len: 2 }],
  };
  assert.equal(validateBatch({ id: 'x', author: 'kim', cls: 'A', steps: [typing] }), null);

  // someone splits body paragraph 1 and inserts a picture before the outer table in paragraph 3
  const split: Step = {
    addrs: [bodyAddr(0, 1)],
    bind: [],
    effects: [{ t: 'split', addr: bodyAddr(0, 1), off: 0, d: { t: 'para', container: { sec: 0, path: [] }, at: 1, delta: 1 } }],
  };
  const picture: Step = {
    addrs: [],
    bind: [],
    effects: [{ t: 'struct', d: { t: 'ctrl', para: bodyAddr(0, 4), at: 0, delta: 1 } }],
  };
  const [[moved]] = transformSteps([typing], [split, picture], true);
  assert.deepEqual(moved!.call!.a, [
    0,
    4,
    '[{"controlIndex":2,"cellIndex":2,"cellParaIndex":0},{"controlIndex":0,"cellIndex":5,"cellParaIndex":1}]',
    2,
    '가나',
  ]);
});

test('options-object arguments (createTableEx) follow concurrent structure changes', () => {
  const create: Step = {
    call: { m: 'createTableEx', a: ['{"sectionIdx":0,"paraIdx":5,"charOffset":0,"rowCount":2,"colCount":3}'] },
    addrs: [bodyAddr(0, 5)],
    bind: [
      { arg: 0, addr: 0, field: 'jsonSec', key: 'sectionIdx' },
      { arg: 0, addr: 0, field: 'jsonPara', key: 'paraIdx' },
    ],
    effects: [{ t: 'struct', d: { t: 'para', container: { sec: 0, path: [] }, at: 5, delta: 1 } }],
  };
  assert.equal(validateBatch({ id: 'x', author: 'kim', cls: 'B', steps: [create] }), null);
  const bad = { ...create, bind: [{ arg: 0, addr: 0, field: 'jsonPara', key: '__proto__' }] };
  assert.notEqual(validateBatch({ id: 'x', author: 'kim', cls: 'B', steps: [bad] }), null);

  const split: Step = {
    addrs: [bodyAddr(0, 1)],
    bind: [],
    effects: [{ t: 'split', addr: bodyAddr(0, 1), off: 0, d: { t: 'para', container: { sec: 0, path: [] }, at: 1, delta: 1 } }],
  };
  const [[moved]] = transformSteps([create], [split], true);
  assert.deepEqual(JSON.parse(String(moved!.call!.a[0])), { sectionIdx: 0, paraIdx: 6, charOffset: 0, rowCount: 2, colCount: 3 });
});

test('a large paste (one effect per pasted paragraph) is a valid batch', () => {
  const paras = 20_000;
  const paste: Step = {
    call: { m: 'pasteHtml', a: [0, 3, 0, '<p>…</p>'] },
    addrs: [bodyAddr(0, 3)],
    bind: [],
    effects: [
      { t: 'struct', d: { t: 'para', container: { sec: 0, path: [] }, at: 3, delta: paras } },
      ...Array.from({ length: paras }, (_, i) => ({ t: 'patch' as const, addr: bodyAddr(0, 3 + i), runs: [{ start: 0, end: 10, author: 'kim', ts: 1 }] })),
    ],
  };
  assert.equal(validateBatch({ id: 'x', author: 'kim', cls: 'B', steps: [paste] }), null);
});
