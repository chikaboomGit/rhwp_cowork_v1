// Installed fonts for the editor page, read by the main process.
//
// rhwp-studio uses the Local Font Access API (queryLocalFonts) to find installed faces it does not bundle
// (HY울릉도M, 휴먼명조 …). Chromium offers that API only in secure contexts, and participants open the
// editor from http://<host LAN address> (not secure), so the page never sees it; in the host window it
// also fails while the window is still hidden. The app therefore lists the font files itself and the
// editor page gets a queryLocalFonts() built on these calls (packages/client/src/rhwp-adapter.ts).
//
// Only font files are read (Windows: Hancom Office's own font folders, the system and per-user font folders
// plus the registered font paths); the page can ask for the faces of this list by number and nothing else.
// Hancom's folders come first: Hangul draws with those files, and some faces (HY울릉도M …) exist only there.

import { execFile } from 'node:child_process';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';

export interface FontMeta {
  id: number;
  family: string;
  fullName: string;
  postscriptName: string;
  style: string;
}

export interface FontEntry extends FontMeta {
  file: string;
  /** Start of this face's table directory in the file (0 unless a collection). */
  offset: number;
}

const FONT_EXT = new Set(['.ttf', '.otf', '.ttc', '.otc']);
const NEEDED_TABLES = new Set(['head', 'name', 'OS/2']);

let cache: Promise<FontEntry[]> | null = null;

export function listFonts(): Promise<FontMeta[]> {
  return entries().then((list) => list.map(({ id, family, fullName, postscriptName, style }) => ({ id, family, fullName, postscriptName, style })));
}

/** The whole font file of a listed face (collections included: the reader picks the face). */
export async function fontFile(id: number): Promise<Uint8Array | null> {
  const e = (await entries())[id];
  return e ? new Uint8Array(await readFile(e.file)) : null;
}

/** A small font with only the head, name and OS/2 tables of a listed face: enough to read its names. */
export async function fontNames(id: number): Promise<Uint8Array | null> {
  const e = (await entries())[id];
  return e ? nameTablesFont(e.file, e.offset) : null;
}

/** The head, name and OS/2 tables of the face whose table directory starts at `offset`, as a font. */
export async function nameTablesFont(file: string, offset: number): Promise<Uint8Array> {
  const fh = await open(file, 'r');
  try {
    const head = await readAt(fh, offset, 12);
    const count = head.readUInt16BE(4);
    const dir = await readAt(fh, offset + 12, count * 16);
    const tables: Array<{ tag: string; checksum: number; data: Buffer }> = [];
    for (let i = 0; i < count; i++) {
      const tag = dir.toString('latin1', i * 16, i * 16 + 4);
      if (!NEEDED_TABLES.has(tag)) continue;
      const off = dir.readUInt32BE(i * 16 + 8);
      const len = dir.readUInt32BE(i * 16 + 12);
      if (len > 4 * 1024 * 1024) continue;
      tables.push({ tag, checksum: dir.readUInt32BE(i * 16 + 4), data: await readAt(fh, off, len) });
    }
    tables.sort((a, b) => (a.tag < b.tag ? -1 : 1));
    return sfnt(head.readUInt32BE(0), tables);
  } finally {
    await fh.close();
  }
}

function entries(): Promise<FontEntry[]> {
  cache ??= scan().catch((err) => {
    cache = null;
    throw err;
  });
  return cache;
}

async function scan(): Promise<FontEntry[]> {
  const files = new Set<string>();
  const hancom = process.platform === 'win32' ? await hancomFontDirs(programFilesDirs()) : [];
  for (const dir of [...hancom, ...fontDirs()]) for (const f of await walk(dir, 3)) files.add(f);
  for (const f of await registeredFonts()) files.add(f);
  return collectFaces([...files]);
}

/** The faces of these files in order; a PostScript name met before is skipped (the earlier file wins). */
export async function collectFaces(files: string[]): Promise<FontEntry[]> {
  const out: FontEntry[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    try {
      for (const face of await readFaces(file)) {
        const key = face.postscriptName.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...face, id: out.length, file });
      }
    } catch {
      /* unreadable or not a font: skip */
    }
  }
  return out;
}

function programFilesDirs(): string[] {
  return [...new Set([process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter((d): d is string => Boolean(d)))];
}

/** Hancom Office's font folders, `<base>\Hnc\<product>[\<version>]\Shared\TTF`, newest product first. */
export async function hancomFontDirs(bases: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const base of bases) {
    const hnc = join(base, 'Hnc');
    for (const product of await subdirs(hnc)) {
      const p = join(hnc, product);
      for (const dir of [p, ...(await subdirs(p)).map((v) => join(p, v))]) {
        const ttf = (await subdirs(join(dir, 'Shared'))).find((n) => n.toLowerCase() === 'ttf');
        if (ttf) out.push(join(dir, 'Shared', ttf));
      }
    }
  }
  return out;
}

/** Folder names in `dir`, in reverse name order ("Office 2022" before "Office 2018"); none if unreadable. */
async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function fontDirs(): string[] {
  if (process.platform === 'win32') {
    const dirs = [join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts')];
    if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
    return dirs;
  }
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', join(homedir(), 'Library', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', join(homedir(), '.local', 'share', 'fonts'), join(homedir(), '.fonts')];
}

async function walk(dir: string, depth: number): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const p = join(dir, n);
    if (FONT_EXT.has(extname(n).toLowerCase())) out.push(p);
    else if (depth > 0 && !extname(n)) {
      try {
        if ((await stat(p)).isDirectory()) out.push(...(await walk(p, depth - 1)));
      } catch {
        /* skip */
      }
    }
  }
  return out;
}

/** Windows: fonts registered from other folders (HKLM and HKCU ...\CurrentVersion\Fonts). */
async function registeredFonts(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const out: string[] = [];
  for (const hive of ['HKLM', 'HKCU']) {
    const text = await new Promise<string>((resolve) =>
      execFile('reg', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts`], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) =>
        resolve(err ? '' : String(stdout)),
      ),
    );
    for (const line of text.split(/\r?\n/)) {
      const m = /\sREG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line);
      const value = m?.[1]?.trim().replace(/%([^%]+)%/g, (_s, v: string) => process.env[v] ?? '');
      if (value && isAbsolute(value) && FONT_EXT.has(extname(value).toLowerCase())) out.push(value);
    }
  }
  return out;
}

type Face = Omit<FontEntry, 'id' | 'file'>;

/** The faces of a font file (several for a collection); exported for tests. */
export async function readFaces(file: string): Promise<Face[]> {
  const fh = await open(file, 'r');
  try {
    const head = await readAt(fh, 0, 12);
    if (head.toString('latin1', 0, 4) === 'ttcf') {
      const n = Math.min((await readAt(fh, 8, 4)).readUInt32BE(0), 256);
      const offs = await readAt(fh, 12, n * 4);
      const faces: Face[] = [];
      for (let i = 0; i < n; i++) {
        const f = await readFace(fh, offs.readUInt32BE(i * 4));
        if (f) faces.push(f);
      }
      return faces;
    }
    const f = await readFace(fh, 0);
    return f ? [f] : [];
  } finally {
    await fh.close();
  }
}

async function readFace(fh: Awaited<ReturnType<typeof open>>, offset: number): Promise<Face | null> {
  const head = await readAt(fh, offset, 12);
  const version = head.readUInt32BE(0);
  if (version !== 0x00010000 && version !== 0x4f54544f && version !== 0x74727565) return null;
  const count = head.readUInt16BE(4);
  const dir = await readAt(fh, offset + 12, count * 16);
  for (let i = 0; i < count; i++) {
    if (dir.toString('latin1', i * 16, i * 16 + 4) !== 'name') continue;
    const len = dir.readUInt32BE(i * 16 + 12);
    if (len > 4 * 1024 * 1024) return null;
    const names = parseNames(await readAt(fh, dir.readUInt32BE(i * 16 + 8), len));
    const family = names.get(16) ?? names.get(1);
    if (!family) return null;
    const style = names.get(17) ?? names.get(2) ?? 'Regular';
    return {
      offset,
      family,
      style,
      fullName: names.get(4) ?? `${family} ${style}`,
      postscriptName: names.get(6) ?? `${family}-${style}`.replace(/\s+/g, ''),
    };
  }
  return null;
}

/** English (US) names where present, like Chromium's FontData; otherwise the first Unicode one. */
function parseNames(t: Buffer): Map<number, string> {
  const out = new Map<number, string>();
  const rank = new Map<number, number>();
  if (t.length < 6) return out;
  const count = t.readUInt16BE(2);
  const strings = t.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > t.length) break;
    const platform = t.readUInt16BE(r);
    const encoding = t.readUInt16BE(r + 2);
    const lang = t.readUInt16BE(r + 4);
    const id = t.readUInt16BE(r + 6);
    const len = t.readUInt16BE(r + 8);
    const off = strings + t.readUInt16BE(r + 10);
    if (![1, 2, 4, 6, 16, 17].includes(id) || off + len > t.length) continue;
    let value: string | null = null;
    let score = 0;
    if (platform === 3 && (encoding === 1 || encoding === 10 || encoding === 0)) {
      value = utf16be(t.subarray(off, off + len));
      score = lang === 0x409 ? 3 : 2;
    } else if (platform === 0) {
      value = utf16be(t.subarray(off, off + len));
      score = 1;
    } else if (platform === 1 && encoding === 0 && lang === 0) {
      value = t.toString('latin1', off, off + len);
      score = 1;
    }
    value = value?.replace(/\0/g, '').trim() ?? null;
    if (value && score > (rank.get(id) ?? 0)) {
      rank.set(id, score);
      out.set(id, value);
    }
  }
  return out;
}

function utf16be(b: Buffer): string {
  const s = Buffer.from(b.subarray(0, b.length & ~1));
  return s.swap16().toString('utf16le');
}

async function readAt(fh: Awaited<ReturnType<typeof open>>, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  if (bytesRead < len) throw new Error('short read');
  return buf;
}

function sfnt(version: number, tables: Array<{ tag: string; checksum: number; data: Buffer }>): Uint8Array {
  const n = tables.length;
  const p = n > 0 ? 2 ** Math.floor(Math.log2(n)) : 0;
  let size = 12 + n * 16;
  const offsets = tables.map((t) => {
    const at = size;
    size += (t.data.length + 3) & ~3;
    return at;
  });
  const out = Buffer.alloc(size);
  out.writeUInt32BE(version === 0x74727565 ? 0x00010000 : version, 0);
  out.writeUInt16BE(n, 4);
  out.writeUInt16BE(p * 16, 6);
  out.writeUInt16BE(p > 0 ? Math.log2(p) : 0, 8);
  out.writeUInt16BE(n * 16 - p * 16, 10);
  tables.forEach((t, i) => {
    out.write(t.tag.padEnd(4, ' '), 12 + i * 16, 'latin1');
    out.writeUInt32BE(t.checksum, 12 + i * 16 + 4);
    out.writeUInt32BE(offsets[i]!, 12 + i * 16 + 8);
    out.writeUInt32BE(t.data.length, 12 + i * 16 + 12);
    t.data.copy(out, offsets[i]!);
  });
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}
