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
// Output files (never the original document). Intermediate files are JSON (saved-file.ts), never .hwp/.hwpx,
// so that DRM agents do not encrypt them; the final .hwp/.hwpx is written only on request:
//   <outputDir>/<stem>_공동편집.json                     working copy, rewritten on every save
//   <outputDir>/<stem>_공동편집_백업/<stem>_<stamp>.json  rotating backups
//   <outputDir>/확인본/<stem>_확인v<n>_<stamp>.json        confirmed versions
//   <outputDir>/<stem>_최종_<stamp>.<hwp|hwpx>             final document ("한글 파일로 저장")

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { AttributionJSON, CheckpointInfo, DocInfo, SequencedBatch } from '../../protocol/src/index.ts';
import { encodeSaved, SAVED_EXT, type SavedFile } from './saved-file.ts';

export interface SessionMeta {
  id: string;
  doc: DocInfo;
  sourcePath?: string;
  outputDir: string;
  /** Working copy file name when it is not `<stem>_공동편집.json` (blank start, or continuing an opened working copy). */
  workFile?: string;
  createdAt: number;
  /** Set when the host ended the session normally (nothing to recover). */
  endedAt?: number;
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
  private backupsToKeep: number;

  private constructor(dir: string, meta: SessionMeta, backupsToKeep: number) {
    this.dir = dir;
    this.meta = meta;
    this.backupsToKeep = backupsToKeep;
  }

  static create(sessionsRoot: string, meta: SessionMeta, baseBytes: Uint8Array, backupsToKeep = 20): DocStore {
    const dir = join(sessionsRoot, meta.id);
    mkdirSync(join(dir, 'blobs'), { recursive: true });
    const s = new DocStore(dir, meta, backupsToKeep);
    atomicWrite(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    s.writeBase(0, baseBytes, [], []);
    s.writeCheckpoints([]);
    return s;
  }

  static open(dir: string, backupsToKeep = 20): LoadedSession {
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
      store: new DocStore(dir, meta, backupsToKeep),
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

  /** The session ended normally: it is no longer offered for recovery. */
  markEnded(at: number): void {
    atomicWrite(join(this.dir, 'ended.json'), JSON.stringify({ at }));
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

  /** Write the working copy and a rotating backup (JSON, see saved-file.ts). Returns the working copy path. */
  saveWorkingCopy(bytes: Uint8Array, ts: number, seq = 0): string {
    const stem = safeStem(this.meta.doc.name);
    mkdirSync(this.meta.outputDir, { recursive: true });
    const work = join(this.meta.outputDir, this.meta.workFile ? basename(this.meta.workFile) : `${stem}_공동편집.${SAVED_EXT}`);
    atomicWrite(work, encodeSaved('work', this.meta.doc, seq, ts, bytes));
    const backupDir = join(this.meta.outputDir, `${stem}_공동편집_백업`);
    mkdirSync(backupDir, { recursive: true });
    atomicWrite(join(backupDir, `${stem}_${stamp(ts)}.${SAVED_EXT}`), encodeSaved('backup', this.meta.doc, seq, ts, bytes));
    const backups = readdirSync(backupDir)
      .filter((f) => f.startsWith(`${stem}_`) && f.endsWith(`.${SAVED_EXT}`))
      .sort();
    for (const old of backups.slice(0, Math.max(0, backups.length - this.backupsToKeep))) {
      rmSync(join(backupDir, old), { force: true });
    }
    return work;
  }

  /** Write a confirmed version (JSON). Returns its path. */
  saveConfirmed(bytes: Uint8Array, n: number, ts: number, seq = 0, checkpoint?: SavedFile['checkpoint']): string {
    const stem = safeStem(this.meta.doc.name);
    const dir = join(this.meta.outputDir, '확인본');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${stem}_확인v${n}_${stamp(ts, false)}.${SAVED_EXT}`);
    atomicWrite(path, encodeSaved('confirmed', this.meta.doc, seq, ts, bytes, checkpoint ?? { n, byName: '' }));
    return path;
  }

  /**
   * The final document as .hwp/.hwpx, written only when the host asks for it (a DRM agent may encrypt it,
   * which is expected for a finished document). Never overwrites a file: a number is added instead.
   */
  saveFinal(bytes: Uint8Array, ts: number): string {
    const stem = safeStem(this.meta.doc.name);
    mkdirSync(this.meta.outputDir, { recursive: true });
    const base = `${stem}_최종_${stamp(ts, false)}`;
    let path = join(this.meta.outputDir, `${base}.${this.meta.doc.format}`);
    for (let i = 2; existsSync(path); i++) path = join(this.meta.outputDir, `${base} (${i}).${this.meta.doc.format}`);
    writeFileSync(path, bytes, { flag: 'wx' });
    return path;
  }
}
