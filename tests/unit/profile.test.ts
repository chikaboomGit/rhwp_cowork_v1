import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanProfile, loadProfile, saveProfile } from '../../packages/desktop/src/profile.ts';
import { AUTHOR_COLORS } from '../../packages/protocol/src/index.ts';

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
