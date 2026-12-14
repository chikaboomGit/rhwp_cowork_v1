import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { docFormatOf, openSession } from '../../packages/server/src/index.ts';
import { decodeSaved, encodeSaved } from '../../packages/server/src/saved-file.ts';

// minimal OLE compound file signature: enough for looksLikeDoc('hwp')
const HWP = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 5, 5, 5]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

test('blank sessions start from the template and save under the chosen name (JSON)', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-blank-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const blank = (savePath: string) => openSession({ blank: { template: HWP, savePath }, sessionsRoot });

    // never overwrite: an existing file is refused
    const taken = join(root, '회의록.json');
    writeFileSync(taken, 'x');
    assert.throws(() => blank(taken), /이미 있는 파일/);
    rmSync(taken);
    // document extensions are refused: DRM agents encrypt documents when they are written
    for (const name of ['새 문서.hwp', '새 문서.hwpx', '새 문서.cowork']) assert.throws(() => blank(join(root, name)), /\.json/);

    const savePath = join(root, '회의록.json');
    const s = blank(savePath);
    assert.equal(s.meta.doc.name, '회의록.json');
    assert.equal(s.meta.doc.format, 'hwp');
    assert.deepEqual(s.baseBytes, HWP);
    assert.equal(existsSync(savePath), false, 'nothing is written before the first save');

    const written = s.store.saveWorkingCopy(new Uint8Array([...HWP, 7]), Date.now(), 3);
    assert.equal(written, savePath, 'the working copy is the chosen file itself');
    assert.equal(decodeSaved(readFileSync(savePath, 'utf8'), 'x').bytes.at(-1), 7);

    // resuming keeps the file name (the file now exists, which is fine for our own session)
    const again = openSession({ resumeDir: s.store.dir, sessionsRoot });
    assert.equal(again.store.saveWorkingCopy(HWP, Date.now()), savePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an opened working copy (.json) is continued in place; other saved files start a new one', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-json-'));
  try {
    const sessionsRoot = join(root, 'sessions');
    const work = join(root, '보고서_공동편집.json');
    writeFileSync(work, encodeSaved('work', { name: '보고서.hwpx', format: 'hwpx' }, 9, Date.now(), ZIP));
    const s = openSession({ docPath: work, sessionsRoot, outputDir: join(root, 'elsewhere') });
    assert.deepEqual(s.meta.doc, { name: '보고서.hwpx', format: 'hwpx' }, 'the original name and format are kept');
    assert.deepEqual(s.baseBytes, ZIP);
    assert.equal(s.store.saveWorkingCopy(ZIP, Date.now()), work);

    const confirmed = join(root, '보고서_확인v1_20261214-1000.json');
    writeFileSync(confirmed, encodeSaved('confirmed', { name: '보고서.hwpx', format: 'hwpx' }, 9, Date.now(), ZIP, { n: 1, byName: '김' }));
    const c = openSession({ docPath: confirmed, sessionsRoot });
    assert.equal(c.store.saveWorkingCopy(ZIP, Date.now()), join(root, '보고서_공동편집.json'));

    const junk = join(root, 'package.json');
    writeFileSync(junk, '{"name":"x"}');
    assert.throws(() => openSession({ docPath: junk, sessionsRoot }), /공동편집 저장 파일이 아닙니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('saved files hold the document base64 inside JSON, never raw document bytes', () => {
  const text = encodeSaved('work', { name: '회의록.hwp', format: 'hwp' }, 1, 0, HWP);
  assert.ok(text.startsWith('{'));
  assert.ok(!text.includes('ÐÏ'), 'no OLE signature');
  const back = decodeSaved(text, 'x.json');
  assert.deepEqual(back.bytes, HWP);
  assert.equal(back.file.doc.format, 'hwp');
  // a damaged document inside is refused
  assert.throws(() => decodeSaved(text.replace(/"document": "[^"]+"/, '"document": "AAAA"'), 'x.json'), /손상/);
  // v0.2.0 copies (.cowork/.coworkx) are plain documents and still open
  assert.equal(docFormatOf('회의록_공동편집.cowork', HWP), 'hwp');
  assert.equal(docFormatOf('회의록_공동편집.coworkx', ZIP), 'hwpx');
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
    // working copy: JSON next to the original, which is left alone
    assert.equal(s.store.saveWorkingCopy(HWP, Date.now()), join(root, '보안문서_공동편집.json'));
    assert.deepEqual([...readFileSync(encrypted)].slice(0, 2), [0x9b, 0x20]);
    assert.throws(() => openSession({ docPath: encrypted, docBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), sessionsRoot }), /HWP\/HWPX 문서가 아닙니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('documents that cannot be read point to the blank start (DRM)', () => {
  assert.throws(() => docFormatOf('보안문서.hwp', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /DRM.*빈 문서로 시작/);
});
