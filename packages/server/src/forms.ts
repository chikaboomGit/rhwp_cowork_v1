// Forms (양식): a Hangul document kept as one JSON file in a "forms" folder, to start new sessions from
// ("양식으로 시작"). The host saves them ("양식으로 저장", never from DRM sessions); the desktop app keeps them
// next to its exe (<exe folder>\forms) and may take more from a relay's forms folder (download only).
//
//   { "format": "rhwp-cowork-form", "version": 1, "name": "주간 보고", "createdAt": 1766000000000,
//     "docFormat": "hwpx", "size": 12345, "sha256": "<hex of the document>", "data": "<base64 of the document>" }
//
// The file name is the cleaned form name plus ".json" (the form's id). Every read checks the size, the hash
// and that the document is an HWPX package; anything else is skipped.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { looksLikeDoc } from './hub.ts';

export const FORM_FORMAT = 'rhwp-cowork-form';
/** Largest form document (bytes); the JSON is about 4/3 of it. */
export const MAX_FORM_BYTES = 50 * 1024 * 1024;
const MAX_NAME = 60;

export interface FormInfo {
  /** File name without ".json". */
  id: string;
  name: string;
  createdAt: number;
  size: number;
}

export interface Form extends FormInfo {
  bytes: Uint8Array;
}

/** A name that is also a usable Windows file name; null when nothing is left. */
export function cleanFormName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME)
    .replace(/[. ]+$/, '');
  return name || null;
}

/** The form's file stem: its cleaned name (Windows device names get a "_"). */
export function formId(name: string): string {
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? `${name}_` : name;
}

/** The JSON text of a form. */
export function encodeForm(name: string, bytes: Uint8Array, createdAt: number): string {
  return `${JSON.stringify({
    format: FORM_FORMAT,
    version: 1,
    name,
    createdAt,
    docFormat: 'hwpx',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    data: Buffer.from(bytes).toString('base64'),
  })}\n`;
}

/** A form file's content, checked; null when it is not a form or does not match its own size and hash. */
export function parseForm(text: string, id = ''): Form | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!o || o.format !== FORM_FORMAT || o.version !== 1 || o.docFormat !== 'hwpx') return null;
  const name = cleanFormName(o.name);
  const size = o.size;
  if (!name || typeof o.data !== 'string' || typeof o.sha256 !== 'string' || !Number.isInteger(size)) return null;
  if ((size as number) <= 0 || (size as number) > MAX_FORM_BYTES) return null;
  const bytes = new Uint8Array(Buffer.from(o.data, 'base64'));
  if (bytes.length !== size || !looksLikeDoc(bytes, 'hwpx')) return null;
  if (createHash('sha256').update(bytes).digest('hex') !== o.sha256.toLowerCase()) return null;
  const createdAt = typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0;
  return { id: id || formId(name), name, createdAt, size: bytes.length, bytes };
}

/** Readable forms in `dir`, by name; files that are not valid forms are left out. */
export function listForms(dir: string): FormInfo[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  const out: FormInfo[] = [];
  for (const f of files) {
    const form = readForm(dir, f.slice(0, -'.json'.length));
    if (form) out.push({ id: form.id, name: form.name, createdAt: form.createdAt, size: form.size });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
}

/** The form `<dir>/<id>.json`; null when missing, too large or not valid. */
export function readForm(dir: string, id: unknown): Form | null {
  if (typeof id !== 'string' || !id || id.length > MAX_NAME + 1 || /[\\/:*?"<>|\u0000-\u001f]/.test(id) || id.startsWith('.')) return null;
  const path = join(dir, `${id}.json`);
  try {
    if (statSync(path).size > MAX_FORM_BYTES * 1.4 + 4096) return null;
    return parseForm(readFileSync(path, 'utf8'), id);
  } catch {
    return null;
  }
}

export type SaveFormResult = { ok: true; id: string; path: string } | { ok: false; reason: 'name' | 'exists' | 'size' | 'write'; error?: string };

/** Write a form into `dir` (created when missing); an existing form of the same name is replaced only with `replace`. */
export function saveForm(dir: string, rawName: unknown, bytes: Uint8Array, opts: { replace?: boolean; createdAt?: number } = {}): SaveFormResult {
  const name = cleanFormName(rawName);
  if (!name) return { ok: false, reason: 'name' };
  if (bytes.length === 0 || bytes.length > MAX_FORM_BYTES || !looksLikeDoc(bytes, 'hwpx')) return { ok: false, reason: 'size' };
  const id = formId(name);
  const path = join(dir, `${id}.json`);
  if (existsSync(path) && !opts.replace) return { ok: false, reason: 'exists' };
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, encodeForm(name, bytes, opts.createdAt ?? Date.now()));
    renameSync(tmp, path);
    return { ok: true, id, path };
  } catch (err) {
    return { ok: false, reason: 'write', error: (err as Error).message };
  }
}
