// Memo references (packages/client/src/memo-ref.ts): a memo travels as its paragraph and its place
// among that paragraph's memos, because rhwp numbers memos per PC.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMemoRef, memoAddr, memoIdAt, memoPlace, type MemoEntry } from '../../packages/client/src/memo-ref.ts';

const body = (id: number, para: number, start: number): MemoEntry => ({ id, sectionIndex: 0, paraIndex: para, startCharIdx: start, path: null });

test('memo paragraphs: body, table cell, text box; none in headers and notes', () => {
  assert.deepEqual(memoAddr(body(1, 3, 0)), { sec: 0, path: [], para: 3 });
  const cell: MemoEntry = { id: 2, sectionIndex: 1, paraIndex: 4, startCharIdx: 0, path: [{ controlIndex: 2, cellIndex: 5, paraIndex: 1 }] };
  assert.deepEqual(memoAddr(cell), { sec: 1, path: [{ para: 4, ctrl: 2, cell: 5 }], para: 1 });
  const box: MemoEntry = { id: 3, sectionIndex: 0, paraIndex: 7, startCharIdx: 2, path: [{ controlIndex: 0, paraIndex: 2 }] };
  assert.deepEqual(memoAddr(box), { sec: 0, path: [{ para: 7, ctrl: 0, cell: 0 }], para: 2 });
  assert.equal(memoAddr({ id: 4, sectionIndex: 0, paraIndex: null, startCharIdx: null, path: null }), null);
});

test('a memo is found again on a PC that numbered it differently', () => {
  // the recording PC: two memos in paragraph 2 (the second is a reply), one in paragraph 5
  const here = [body(10, 2, 0), body(11, 2, 0), body(12, 5, 3)];
  assert.deepEqual(memoPlace(here, 11), { addr: { sec: 0, path: [], para: 2 }, k: 1, start: 0 });
  assert.deepEqual(memoPlace(here, 12), { addr: { sec: 0, path: [], para: 5 }, k: 0, start: 3 });
  // another PC got the same memos with other ids (memos added at the same time elsewhere)
  const there = [body(20, 2, 0), body(22, 2, 0), body(21, 5, 3)];
  assert.equal(memoIdAt(there, { sec: 0, path: [], para: 2 }, 1), 22);
  assert.equal(memoIdAt(there, { sec: 0, path: [], para: 5 }, 0), 21);
  assert.equal(memoIdAt(there, { sec: 0, path: [], para: 5 }, 1), null);
  assert.equal(memoIdAt(there, { sec: 0, path: [], para: 9 }, 0), null);
});

test('memos without a paragraph and unknown ids have no place', () => {
  const list = [body(1, 0, 0), { id: 2, sectionIndex: 0, paraIndex: null, startCharIdx: null, path: null }];
  assert.equal(memoPlace(list, 2), null);
  assert.equal(memoPlace(list, 3), null);
});

test('wire form of a memo argument', () => {
  assert.equal(isMemoRef({ $memo: 0 }), true);
  assert.equal(isMemoRef({ $memo: 1, x: 1 }), false);
  assert.equal(isMemoRef({ $memo: -1 }), false);
  assert.equal(isMemoRef({ $blob: 'b1' }), false);
  assert.equal(isMemoRef(3), false);
  assert.equal(isMemoRef(null), false);
});
