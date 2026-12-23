import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanProfile, loadProfile, saveProfile } from '../../packages/desktop/src/profile.ts';
import { AUTHOR_COLORS, favoriteSymbols, MAX_FAVORITE_SYMBOLS } from '../../packages/protocol/src/index.ts';

test('the saved name and colour: merged, checked, broken files ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-profile-'));
  const file = join(dir, 'profile.json');
  try {
    assert.deepEqual(loadProfile(file), {}, 'no file yet');
    const c = AUTHOR_COLORS[2]!;
    assert.deepEqual(saveProfile(file, { name: '김민수' }), { name: '김민수' });
    assert.deepEqual(saveProfile(file, { color: c }), { name: '김민수', color: c }, 'merged');
    assert.deepEqual(saveProfile(file, { name: '  ', color: 'black', extra: 1 }), { name: '김민수', color: c }, 'invalid fields are not saved');
    assert.deepEqual(cleanProfile({ color: '#3A7BD5' }), { color: '#3a7bd5' }, 'a mixed colour is kept');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { name: '김민수', color: c });
    assert.deepEqual(cleanProfile({ name: '가'.repeat(30), color: c }), { name: '가'.repeat(20), color: c });
    assert.deepEqual(cleanProfile('x'), {});
    writeFileSync(file, '{broken');
    assert.deepEqual(loadProfile(file), {});
    writeFileSync(file, JSON.stringify({ name: '<b>이영희</b>', color: 'red' }));
    assert.deepEqual(loadProfile(file), { name: 'b이영희/b' });
    // the host's memo name (0.9.4): kept beside the co-editing name, same rule
    assert.deepEqual(saveProfile(file, { memoName: ' 이영희 ' }), { name: 'b이영희/b', memoName: '이영희' });
    assert.deepEqual(saveProfile(file, { memoName: '' }), { name: 'b이영희/b', memoName: '이영희' }, 'an empty one does not clear it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('문자표 자주 쓰는 문자: one string, cleaned, kept with the profile, emptied on purpose', () => {
  assert.equal(favoriteSymbols('①②①㉠'), '①②㉠', 'a repeat is dropped, the order kept');
  assert.equal(favoriteSymbols('① ②\t\n\u0007\u200b③'), '①②③', 'no blanks or control / format characters');
  assert.equal(favoriteSymbols('😀\ud800가'), '😀가', 'a character outside the BMP stays whole; a lone surrogate goes');
  assert.equal(favoriteSymbols(''), '', 'an empty list is a list');
  assert.equal(favoriteSymbols(['①']), null);
  const many = Array.from({ length: 100 }, (_, i) => String.fromCodePoint(0x2460 + i)).join('');
  assert.equal([...favoriteSymbols(many)!].length, MAX_FAVORITE_SYMBOLS, `at most ${MAX_FAVORITE_SYMBOLS}`);

  const dir = mkdtempSync(join(tmpdir(), 'cowork-profile-'));
  const file = join(dir, 'profile.json');
  try {
    assert.deepEqual(saveProfile(file, { name: '김민수', symbols: '①②' }), { name: '김민수', symbols: '①②' });
    assert.deepEqual(saveProfile(file, { color: AUTHOR_COLORS[0] }), { name: '김민수', symbols: '①②', color: AUTHOR_COLORS[0] }, 'other changes keep it');
    assert.deepEqual(saveProfile(file, { symbols: '' }).symbols, '', 'emptied by [빼기] on the last one');
    assert.equal(cleanProfile({ symbols: 5 }).symbols, undefined, 'not a string: not saved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
