// Intermediate files written by the host (working copy, backups, confirmed copies).
//
// They are JSON with the document base64-encoded inside, never raw HWP/HWPX bytes:
// DRM agents encrypt files that look like documents (by extension and by content)
// when they are written, and rhwp cannot open encrypted files. The final document
// is written as .hwp/.hwpx only when the host asks for it (DocStore.saveFinal).

import type { DocInfo } from '../../protocol/src/index.ts';
import { looksLikeDoc } from './hub.ts';

export const SAVED_EXT = 'json';

export type SavedKind = 'work' | 'backup' | 'confirmed';

export interface SavedFile {
  rhwpCowork: 1;
  kind: SavedKind;
  /** The shared document's name and format (the name of the original file, or of the blank-start file). */
  doc: DocInfo;
  /** Server sequence of the edits contained. */
  seq: number;
  savedAt: string;
  note: string;
  checkpoint?: { n: number; byName: string; memo?: string };
  /** The HWP/HWPX file, base64. */
  document: string;
}

const NOTE = 'rhwp 공동편집 중간 저장 파일입니다. rhwp-cowork.exe의 [문서 열기…]로 열어 이어서 편집하고, [한글 파일로 저장]으로 .hwp/.hwpx 파일을 만드세요.';

export function encodeSaved(kind: SavedKind, doc: DocInfo, seq: number, ts: number, bytes: Uint8Array, checkpoint?: SavedFile['checkpoint']): string {
  const f: SavedFile = {
    rhwpCowork: 1,
    kind,
    doc: { name: doc.name, format: doc.format },
    seq,
    savedAt: new Date(ts).toISOString(),
    note: NOTE,
    ...(checkpoint ? { checkpoint } : {}),
    document: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
  };
  return JSON.stringify(f, null, 1);
}

/** Parses an intermediate file; throws a user-facing message when it is not one. */
export function decodeSaved(text: string, fileName: string): { file: SavedFile; bytes: Uint8Array } {
  let f: Partial<SavedFile>;
  try {
    f = JSON.parse(text) as Partial<SavedFile>;
  } catch {
    throw new Error(`${fileName}: rhwp 공동편집 저장 파일이 아니거나 손상되었습니다.`);
  }
  const format = f?.doc?.format;
  if (f?.rhwpCowork !== 1 || (format !== 'hwp' && format !== 'hwpx') || typeof f.document !== 'string' || typeof f.doc?.name !== 'string') {
    throw new Error(`${fileName}: rhwp 공동편집 저장 파일이 아닙니다.`);
  }
  const bytes = new Uint8Array(Buffer.from(f.document, 'base64'));
  if (!looksLikeDoc(bytes, format)) throw new Error(`${fileName}: 저장 파일 안의 문서가 손상되었습니다.`);
  return { file: f as SavedFile, bytes };
}
