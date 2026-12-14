import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFaces, hancomFontDirs, nameTablesFont, readFaces } from '../../packages/desktop/src/fonts.ts';

/** A name table with Windows Unicode records: [language, nameID, text]. */
function nameTable(recs: Array<[number, number, string]>): Buffer {
  const strs = recs.map(([, , s]) => Buffer.from(s, 'utf16le').swap16());
  const head = Buffer.alloc(6 + recs.length * 12);
  head.writeUInt16BE(recs.length, 2);
  head.writeUInt16BE(head.length, 4);
  let off = 0;
  recs.forEach(([lang, id], i) => {
    const r = 6 + i * 12;
    head.writeUInt16BE(3, r);
    head.writeUInt16BE(1, r + 2);
    head.writeUInt16BE(lang, r + 4);
    head.writeUInt16BE(id, r + 6);
    head.writeUInt16BE(strs[i]!.length, r + 8);
    head.writeUInt16BE(off, r + 10);
    off += strs[i]!.length;
  });
  return Buffer.concat([head, ...strs]);
}

/** One face (offset table + directory + tables) placed at `base` in the file. */
function face(tables: Record<string, Buffer>, base: number): Buffer {
  const tags = Object.keys(tables).sort();
  let at = base + 12 + tags.length * 16;
  const parts: Buffer[] = [];
  const dir = Buffer.alloc(12 + tags.length * 16);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(tags.length, 4);
  tags.forEach((tag, i) => {
    const data = tables[tag]!;
    dir.write(tag.padEnd(4, ' '), 12 + i * 16, 'latin1');
    dir.writeUInt32BE(at, 12 + i * 16 + 8);
    dir.writeUInt32BE(data.length, 12 + i * 16 + 12);
    const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
    parts.push(padded);
    at += padded.length;
  });
  return Buffer.concat([dir, ...parts]);
}

const ulleung = nameTable([
  [0x409, 1, 'HYwulM'],
  [0x409, 2, 'Regular'],
  [0x409, 4, 'HYwulM'],
  [0x409, 6, 'HYwulM'],
  [0x412, 1, 'HY울릉도M'],
  [0x412, 4, 'HY울릉도M'],
]);
const tables = { head: Buffer.alloc(54, 1), name: ulleung, 'OS/2': Buffer.alloc(96, 2), glyf: Buffer.alloc(5000, 3) };

test('installed fonts: names of a face and a small font with its name tables only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fonts-'));
  try {
    const file = join(dir, 'HYWULM.TTF');
    writeFileSync(file, face(tables, 0));
    const faces = await readFaces(file);
    assert.deepEqual(faces, [{ offset: 0, family: 'HYwulM', style: 'Regular', fullName: 'HYwulM', postscriptName: 'HYwulM' }]);

    // the page reads every face's names: the small font keeps head, name and OS/2 (the Korean names too), not the glyphs
    const mini = Buffer.from(await nameTablesFont(file, 0));
    const n = mini.readUInt16BE(4);
    const got: Record<string, Buffer> = {};
    for (let i = 0; i < n; i++) {
      const r = 12 + i * 16;
      got[mini.toString('latin1', r, r + 4)] = mini.subarray(mini.readUInt32BE(r + 8), mini.readUInt32BE(r + 8) + mini.readUInt32BE(r + 12));
    }
    assert.deepEqual(Object.keys(got).sort(), ['OS/2', 'head', 'name']);
    assert.ok(got.name!.equals(ulleung));
    assert.ok(got.head!.equals(tables.head));
    assert.ok(mini.length < 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installed fonts: every face of a collection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fonts-'));
  try {
    const second = nameTable([[0x409, 1, 'Second'], [0x409, 2, 'Bold'], [0x409, 6, 'Second-Bold']]);
    const header = Buffer.alloc(20);
    header.write('ttcf', 0, 'latin1');
    header.writeUInt32BE(0x00010000, 4);
    header.writeUInt32BE(2, 8);
    const a = face({ head: tables.head, name: ulleung }, 20);
    header.writeUInt32BE(20, 12);
    header.writeUInt32BE(20 + a.length, 16);
    const b = face({ head: tables.head, name: second }, 20 + a.length);
    const file = join(dir, 'pair.ttc');
    writeFileSync(file, Buffer.concat([header, a, b]));
    const faces = await readFaces(file);
    assert.deepEqual(
      faces.map((f) => [f.offset, f.family, f.style, f.fullName, f.postscriptName]),
      [
        [20, 'HYwulM', 'Regular', 'HYwulM', 'HYwulM'],
        [20 + a.length, 'Second', 'Bold', 'Second Bold', 'Second-Bold'],
      ],
    );
    const mini = Buffer.from(await nameTablesFont(file, 20 + a.length));
    assert.ok(mini.includes(second));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installed fonts: Hancom Office font folders are found, newest first, and win over the Windows folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fonts-'));
  try {
    const x86 = join(dir, 'Program Files (x86)');
    const ttf = (...p: string[]) => join(x86, 'Hnc', ...p, 'Shared', 'TTF');
    for (const d of [ttf('Office 2022', 'HOffice120'), ttf('Office 2018', 'HOffice100'), ttf('Hwp80'), join(x86, 'Hnc', 'Office 2022', 'HOffice120', 'Bin')]) mkdirSync(d, { recursive: true });
    assert.deepEqual(await hancomFontDirs([x86, join(dir, 'missing')]), [ttf('Office 2022', 'HOffice120'), ttf('Office 2018', 'HOffice100'), ttf('Hwp80')]);

    // the same face in Hancom's folder (Hangul draws with it) and in the Windows folder: the first file wins
    mkdirSync(join(ttf('Office 2022', 'HOffice120'), 'All'));
    const hancom = join(ttf('Office 2022', 'HOffice120'), 'All', 'HYWULM.TTF');
    const windows = join(dir, 'Fonts', 'hywulm.ttf');
    mkdirSync(join(dir, 'Fonts'));
    writeFileSync(hancom, face(tables, 0));
    writeFileSync(windows, face(tables, 0));
    const other = join(dir, 'Fonts', 'other.ttf');
    writeFileSync(other, face({ head: tables.head, name: nameTable([[0x409, 1, 'Other'], [0x409, 6, 'Other-Regular']]) }, 0));
    const faces = await collectFaces([hancom, windows, other, join(dir, 'Fonts', 'broken.ttf')]);
    assert.deepEqual(faces.map((f) => [f.id, f.postscriptName, f.file]), [[0, 'HYwulM', hancom], [1, 'Other-Regular', other]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
