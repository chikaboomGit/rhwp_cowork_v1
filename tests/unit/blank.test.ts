import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { docFormatOf, openSession } from '../../packages/server/src/index.ts';
import { savedExt } from '../../packages/server/src/store.ts';

// minimal OLE compound file signature: enough for looksLikeDoc('hwp')
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);

test('blank sessions start from the template and save under the chosen name', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-blank-'));
  try {
    const templatePath = join(root, 'blank2010.hwp');
    writeFileSync(templatePath, HWP);
    const sessionsRoot = join(root, 'sessions');

    // never overwrite: an existing file is refused
    const taken = join(root, '회의록.cowork');
    writeFileSync(taken, 'x');
    assert.throws(() => openSession({ blank: { templatePath, savePath: taken }, sessionsRoot }), /이미 있는 파일/);
    rmSync(taken);
    // document extensions are refused: DRM agents encrypt files saved as .hwp/.hwpx
    for (const name of ['새 문서.hwp', '새 문서.hwpx']) {
      assert.throws(() => openSession({ blank: { templatePath, savePath: join(root, name) }, sessionsRoot }), /\.cowork/);
    }

    const savePath = join(root, '회의록.cowork');
    const s = openSession({ blank: { templatePath, savePath }, sessionsRoot });
    assert.equal(s.meta.doc.name, '회의록.cowork');
    assert.equal(s.meta.doc.format, 'hwp');
    assert.deepEqual(s.baseBytes, HWP);
    assert.equal(existsSync(savePath), false, 'nothing is written before the first save');

    const written = s.store.saveWorkingCopy(new Uint8Array([...HWP, 7]), Date.now());
    assert.equal(written, savePath, 'the working copy is the chosen file itself');
    assert.equal(readFileSync(savePath).at(-1), 7);

    // resuming keeps the file name (the file now exists, which is fine for our own session)
    const again = openSession({ resumeDir: s.store.dir, sessionsRoot });
    assert.equal(again.store.saveWorkingCopy(HWP, Date.now()), savePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('saved copies use .cowork/.coworkx and can be opened again', () => {
  assert.equal(savedExt('hwp'), 'cowork');
  assert.equal(savedExt('hwpx'), 'coworkx');
  assert.equal(docFormatOf('회의록_공동편집.cowork', HWP), 'hwp');
  const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  assert.equal(docFormatOf('회의록_공동편집.coworkx', ZIP), 'hwpx');
});

test('documents that cannot be read point to the blank start (DRM)', () => {
  assert.throws(() => docFormatOf('보안문서.hwp', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /DRM.*빈 문서로 시작/);
});
