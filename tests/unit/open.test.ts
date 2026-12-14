import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { docFormatOf, openSession } from '../../packages/server/src/index.ts';
import { decodeSaved } from '../../packages/server/src/saved-file.ts';

// minimal OLE compound file signature: enough for looksLikeDoc('hwp')
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

/** An intermediate file as written by 0.4 and earlier. */
function oldSaved(kind: 'work' | 'backup' | 'confirmed', doc: { name: string; format: 'hwp' | 'hwpx' }, bytes: Uint8Array): string {
  return JSON.stringify({ rhwpCowork: 1, kind, doc, seq: 9, savedAt: '2026-12-01T00:00:00.000Z', note: '', document: Buffer.from(bytes).toString('base64') });
}

test('a document is saved next to the original as <name>_공동편집.hwpx; the original is left alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-open-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const original = join(root, '보고서.hwpx');
    writeFileSync(original, ZIP);
    const s = openSession({ docPath: original, sessionsRoot });
    assert.deepEqual(s.meta.doc, { name: '보고서.hwpx', format: 'hwpx' });
    const saved = s.store.saveWork(new Uint8Array([...ZIP, 7]));
    assert.equal(saved, join(root, '보고서_공동편집.hwpx'));
    assert.deepEqual(new Uint8Array(readFileSync(saved)), new Uint8Array([...ZIP, 7]), 'a plain Hangul file');
    assert.deepEqual(new Uint8Array(readFileSync(original)), ZIP);

    // the saved file opened again is saved to itself (no _공동편집_공동편집)
    const again = openSession({ docPath: saved, sessionsRoot });
    assert.equal(again.store.saveWork(ZIP), saved);

    // an HWP original is saved as HWPX too (also a file saved as .hwp by 0.5.x)
    for (const name of ['회의록.hwp', '회의록_공동편집.hwp']) {
      writeFileSync(join(root, name), HWP);
      const h = openSession({ docPath: join(root, name), sessionsRoot });
      assert.deepEqual(h.meta.doc, { name, format: 'hwp' }, 'the session base keeps the original format');
      assert.equal(h.store.saveWork(ZIP), join(root, '회의록_공동편집.hwpx'));
      assert.match(h.store.saveConfirmed(ZIP, 1, Date.now()), /확인본[\\/]회의록(_공동편집)?_확인v1_\d{8}-\d{4}\.hwpx$/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('intermediate files of older versions (.json) still open; they are saved as a Hangul file next to them', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-json-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const work = join(root, '보고서_공동편집.json');
    writeFileSync(work, oldSaved('work', { name: '보고서.hwpx', format: 'hwpx' }, ZIP));
    const s = openSession({ docPath: work, sessionsRoot, outputDir: join(root, 'elsewhere') });
    assert.deepEqual(s.meta.doc, { name: '보고서.hwpx', format: 'hwpx' }, 'the original name and format are kept');
    assert.deepEqual(s.baseBytes, ZIP);
    assert.equal(s.store.saveWork(ZIP), join(root, '보고서_공동편집.hwpx'));

    const junk = join(root, 'package.json');
    writeFileSync(junk, '{"name":"x"}');
    assert.throws(() => openSession({ docPath: junk, sessionsRoot }), /공동편집 저장 파일이 아닙니다/);
    // a damaged document inside is refused
    assert.throws(() => decodeSaved(oldSaved('work', { name: 'x.hwp', format: 'hwp' }, new Uint8Array([1, 2, 3])), 'x.json'), /손상/);
    // v0.2.0 copies (.cowork/.coworkx) are plain documents and still open
    assert.equal(docFormatOf('회의록_공동편집.cowork', HWP), 'hwp');
    assert.equal(docFormatOf('회의록_공동편집.coworkx', ZIP), 'hwpx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a DRM document taken from Hangul starts a session from those bytes (HWP even for .hwpx)', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-import-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const encrypted = join(root, '보안문서.hwpx');
    writeFileSync(encrypted, new Uint8Array([0x9b, 0x20, 0x44, 0x52, 0x4d, 0x4f, 0x4e, 0x45, 1, 2]));
    const s = openSession({ docPath: encrypted, docBytes: HWP, sessionsRoot });
    assert.deepEqual(s.meta.doc, { name: '보안문서.hwpx', format: 'hwp' });
    assert.deepEqual(s.baseBytes, HWP);
    assert.equal(s.meta.sourcePath, encrypted);
    // saved next to the original, which is left alone
    assert.equal(s.store.saveWork(ZIP), join(root, '보안문서_공동편집.hwpx'));
    assert.deepEqual([...readFileSync(encrypted)].slice(0, 2), [0x9b, 0x20]);
    assert.throws(() => openSession({ docPath: encrypted, docBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), sessionsRoot }), /HWP\/HWPX 문서가 아닙니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('documents that cannot be read point to the Hangul import (DRM)', () => {
  assert.throws(() => docFormatOf('보안문서.hwp', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /DRM.*한글 프로그램으로 열어 가져오세요/);
});

test('a blank start begins from the template and saves to the chosen .hwpx file itself', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-blank-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const blank = (savePath: string) => openSession({ blank: { template: HWP, savePath }, sessionsRoot });

    // never overwrite: an existing file is refused
    const taken = join(root, '회의록.hwpx');
    writeFileSync(taken, ZIP);
    assert.throws(() => blank(taken), /이미 있는 파일/);
    rmSync(taken);
    for (const name of ['새 문서.hwp', '새 문서.json']) assert.throws(() => blank(join(root, name)), /\.hwpx 파일로 저장/);

    const savePath = join(root, '회의록.hwpx');
    const s = blank(savePath);
    assert.deepEqual(s.meta.doc, { name: '회의록.hwpx', format: 'hwp' }, 'the base is the HWP template');
    assert.deepEqual(s.baseBytes, HWP);
    assert.equal(existsSync(savePath), false, 'nothing is written before the first save');
    assert.equal(s.store.saveWork(ZIP), savePath, 'no _공동편집 suffix: the chosen file itself');
    assert.match(s.store.saveConfirmed(ZIP, 1, Date.now()), /확인본[\\/]회의록_확인v1_\d{8}-\d{4}\.hwpx$/);

    // resuming keeps the file (it now exists, which is fine for our own session)
    const again = openSession({ resumeDir: s.store.dir, sessionsRoot });
    assert.equal(again.store.saveWork(ZIP), savePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
