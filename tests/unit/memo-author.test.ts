// Memo authors (packages/client/src/memo-author.ts): participants write memos under their co-editing name,
// the host under the memo name it gave once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanMemoName, memoAuthorName } from '../../packages/client/src/memo-author.ts';
import type { UserInfo } from '../../packages/protocol/src/index.ts';
import { Auth } from '../../packages/server/src/auth.ts';

const user = (id: string, name: string, role: UserInfo['role']): UserInfo => ({ id, name, color: '#3a7bd5', role, connected: true });

test('memo author: a participant writes under the name others see, also after renaming', () => {
  const you = user('u2', '김민수', 'editor');
  assert.equal(memoAuthorName(you, [user('u1', '호스트', 'host'), you], null), '김민수');
  assert.equal(memoAuthorName(you, [user('u1', '호스트', 'host'), user('u2', '김민수(기획)', 'editor')], '다른 이름'), '김민수(기획)');
  assert.equal(memoAuthorName(user('u3', '관리자 박', 'admin'), [], null), '관리자 박', 'not in the list yet: the name it joined with');
});

test('memo author: the host writes under its remembered memo name, none until it gives one', () => {
  const host = user('u1', '호스트', 'host');
  assert.equal(memoAuthorName(host, [host], null), null);
  assert.equal(memoAuthorName(host, [host], '이영희'), '이영희');
  assert.equal(memoAuthorName(null, [], '이영희'), null, 'not connected yet');
});

test('memo author: a typed memo name is cleaned like co-editing names', () => {
  for (const raw of ['  이영희 ', '<b>이영희</b>', '가'.repeat(30), 'a\u0000b\tc', '   ', '', 7, null]) {
    assert.equal(cleanMemoName(raw), Auth.cleanName(raw), JSON.stringify(raw));
  }
});
