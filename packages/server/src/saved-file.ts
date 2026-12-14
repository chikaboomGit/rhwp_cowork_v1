// Intermediate files written by versions up to 0.4 (working copy, backups, confirmed copies): JSON with
// the document base64-encoded inside. This version no longer writes them (it saves Hangul files and
// reads DRM-encrypted ones through the Hangul import) but still opens them, so that work can go on.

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
