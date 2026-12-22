// Session persistence on the host.
//
//   <sessionDir>/meta.json         document name, format, source path, output dir
//   <sessionDir>/base.b64          base snapshot (document bytes at baseSeq, base64: no raw HWP on disk;
//                                  older sessions have base.bin)
//   <sessionDir>/base.json         { seq, attribution } matching the snapshot
//   <sessionDir>/log.jsonl         sequenced batches after baseSeq (append-only)
//   <sessionDir>/checkpoints.json  admin confirmations
//   <sessionDir>/blobs/<id>        binary call arguments (images ...)
//
// Output files (never the original document), written only when the host asks for them. They are
// Hangul files, always HWPX (SAVE_FORMAT) whatever the original's format: a DRM agent may encrypt them;
// this program reads them again through the Hangul import.
//   <outputDir>/<stem>_공동편집.hwpx                 saved document ("저장"), rewritten on every save
//                                                   (a blank start: the file chosen at the start, `workFile`)
//   <outputDir>/확인본/<stem>_확인v<n>_<stamp>.hwpx   confirmed versions
// Autosaves only go to the session directory (recovery).

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { AttributionJSON, CheckpointInfo, DocInfo, SequencedBatch } from '../../protocol/src/index.ts';

export interface SessionMeta {
  id: string;
  doc: DocInfo;
  sourcePath?: string;
  outputDir: string;
  /** Saved document's file name when it is not `<stem>_공동편집.hwpx` (a blank start: the chosen file). */
  workFile?: string;
  createdAt: number;
  /** Set when the host ended the session normally (nothing to recover). */
  endedAt?: number;
  /** The document was taken from Hangul (DRM): the host's word dictionary does not learn from it. */
  drm?: boolean;
  /** Started from this form (forms.ts): the host's editor offers "양식 채우기" once (form-fill.ts). */
  form?: string;
  /** "양식 채우기" was answered (filled or skipped): not offered again, also after a reload or recovery. */
  formFilled?: boolean;
}

export interface LoadedSession {
  store: DocStore;
  meta: SessionMeta;
  baseSeq: number;
  baseBytes: Uint8Array;
  baseAttribution: AttributionJSON;
  log: SequencedBatch[];
  checkpoints: CheckpointInfo[];
}

function atomicWrite(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

const WORK_SUFFIX = '_공동편집';

/** Format of the files written next to the document (the session base keeps the original's format). */
export const SAVE_FORMAT: DocInfo['format'] = 'hwpx';

export function stamp(ts: number, withSeconds = true): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return withSeconds ? `${s}${p(d.getSeconds())}` : s;
}

/** File-system safe stem of a document name. */
export function safeStem(name: string): string {
  const stem = basename(name, extname(name)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return stem || '문서';
}

export class DocStore {
  readonly dir: string;
  readonly meta: SessionMeta;

  private constructor(dir: string, meta: SessionMeta) {
    this.dir = dir;
    this.meta = meta;
  }

  static create(sessionsRoot: string, meta: SessionMeta, baseBytes: Uint8Array): DocStore {
    const dir = join(sessionsRoot, meta.id);
    mkdirSync(join(dir, 'blobs'), { recursive: true });
    const s = new DocStore(dir, meta);
    atomicWrite(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    s.writeBase(0, baseBytes, [], []);
    s.writeCheckpoints([]);
    return s;
  }

  static open(dir: string): LoadedSession {
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as SessionMeta;
    const base = JSON.parse(readFileSync(join(dir, 'base.json'), 'utf8')) as { seq: number; attribution: AttributionJSON };
    const b64 = join(dir, 'base.b64');
    const baseBytes = existsSync(b64)
      ? new Uint8Array(Buffer.from(readFileSync(b64, 'utf8'), 'base64'))
      : new Uint8Array(readFileSync(join(dir, 'base.bin')));
    const log: SequencedBatch[] = [];
    const logPath = join(dir, 'log.jsonl');
    if (existsSync(logPath)) {
      for (const line of readFileSync(logPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as SequencedBatch;
          if (e.seq > base.seq) log.push(e);
        } catch {
          break; // torn last line after a crash
        }
      }
    }
    const cpPath = join(dir, 'checkpoints.json');
    const checkpoints = existsSync(cpPath) ? (JSON.parse(readFileSync(cpPath, 'utf8')) as CheckpointInfo[]) : [];
    return {
      store: new DocStore(dir, meta),
      meta,
      baseSeq: base.seq,
      baseBytes,
      baseAttribution: base.attribution,
      log,
      checkpoints,
    };
  }

  /** Sessions under `root` that can be resumed, newest first. */
  static list(root: string): SessionMeta[] {
    if (!existsSync(root)) return [];
    const out: SessionMeta[] = [];
    for (const name of readdirSync(root)) {
      const p = join(root, name, 'meta.json');
      if (existsSync(p)) {
        try {
          const meta = JSON.parse(readFileSync(p, 'utf8')) as SessionMeta;
          const ended = join(root, name, 'ended.json');
          if (existsSync(ended)) meta.endedAt = (JSON.parse(readFileSync(ended, 'utf8')) as { at: number }).at;
          out.push(meta);
        } catch {
          /* ignore broken session */
        }
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Writes meta.json again after a change of `meta` (formFilled). */
  writeMeta(): void {
    atomicWrite(join(this.dir, 'meta.json'), JSON.stringify(this.meta, null, 2));
  }

  /** The session ended normally: it is no longer offered for recovery. */
  markEnded(at: number): void {
    atomicWrite(join(this.dir, 'ended.json'), JSON.stringify({ at }));
  }

  /** The host ended without saving: the session record (the document and its edits) is deleted. */
  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  appendLog(entry: SequencedBatch): void {
    appendFileSync(join(this.dir, 'log.jsonl'), `${JSON.stringify(entry)}\n`);
  }

  /** New base snapshot; the log is rewritten to hold only the entries after it. */
  writeBase(seq: number, bytes: Uint8Array, attribution: AttributionJSON, remaining: SequencedBatch[]): void {
    atomicWrite(join(this.dir, 'base.b64'), Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'));
    rmSync(join(this.dir, 'base.bin'), { force: true });
    atomicWrite(join(this.dir, 'base.json'), JSON.stringify({ seq, attribution }));
    atomicWrite(join(this.dir, 'log.jsonl'), remaining.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }

  writeCheckpoints(list: CheckpointInfo[]): void {
    atomicWrite(join(this.dir, 'checkpoints.json'), JSON.stringify(list, null, 2));
  }

  putBlob(id: string, bytes: Uint8Array): void {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw new Error('bad blob id');
    const p = join(this.dir, 'blobs', id);
    if (!existsSync(p)) atomicWrite(p, bytes);
  }

  getBlob(id: string): Uint8Array | undefined {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return undefined;
    const p = join(this.dir, 'blobs', id);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : undefined;
  }

  /**
   * "저장": the document (HWPX bytes) as `<stem>_공동편집.hwpx` next to the original (which is never written),
   * or as the file chosen for a blank start. A document opened from such a file (taken back through the
   * Hangul import) is saved to that file again.
   */
  saveWork(bytes: Uint8Array): string {
    const stem = safeStem(this.meta.doc.name);
    mkdirSync(this.meta.outputDir, { recursive: true });
    const work = join(this.meta.outputDir, this.meta.workFile ?? `${stem.endsWith(WORK_SUFFIX) ? stem : stem + WORK_SUFFIX}.${SAVE_FORMAT}`);
    atomicWrite(work, bytes);
    return work;
  }

  /** Write a confirmed version (HWPX bytes, under 확인본). Returns its path. */
  saveConfirmed(bytes: Uint8Array, n: number, ts: number): string {
    const stem = safeStem(this.meta.doc.name);
    const dir = join(this.meta.outputDir, '확인본');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${stem}_확인v${n}_${stamp(ts, false)}.${SAVE_FORMAT}`);
    atomicWrite(path, bytes);
    return path;
  }
}
