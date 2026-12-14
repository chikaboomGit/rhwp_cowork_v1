import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('a document is saved next to the original as <name>_공동편집.<format>; the original is left alone', () => {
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
    assert.equal(s.store.saveWork(HWP), join(root, '보안문서_공동편집.hwp'));
    assert.deepEqual([...readFileSync(encrypted)].slice(0, 2), [0x9b, 0x20]);
    assert.throws(() => openSession({ docPath: encrypted, docBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), sessionsRoot }), /HWP\/HWPX 문서가 아닙니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('documents that cannot be read point to the Hangul import (DRM)', () => {
  assert.throws(() => docFormatOf('보안문서.hwp', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /DRM.*한글 프로그램으로 열어 가져오세요/);
});
