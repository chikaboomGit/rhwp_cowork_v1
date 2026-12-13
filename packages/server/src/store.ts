// Session persistence on the host.
//
//   <sessionDir>/meta.json         document name, format, source path, output dir
//   <sessionDir>/base.bin          base snapshot (document bytes at baseSeq)
//   <sessionDir>/base.json         { seq, attribution } matching base.bin
//   <sessionDir>/log.jsonl         sequenced batches after baseSeq (append-only)
//   <sessionDir>/checkpoints.json  admin confirmations
//   <sessionDir>/blobs/<id>        binary call arguments (images ...)
//
// Output files (never the original document):
//   <outputDir>/<stem>_공동편집.<ext>                    working copy, rewritten on every save
//   <outputDir>/<stem>_공동편집_백업/<stem>_<stamp>.<ext> rotating backups
//   <outputDir>/확인본/<stem>_확인v<n>_<stamp>.<ext>       confirmed versions

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { AttributionJSON, CheckpointInfo, DocInfo, SequencedBatch } from '../../protocol/src/index.ts';

export interface SessionMeta {
  id: string;
  doc: DocInfo;
  sourcePath?: string;
  outputDir: string;
  /** Working copy file name when it is not `<stem>_공동편집.<ext>` (sessions started from a blank document). */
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

/**
 * Extension of every file the host writes. Never .hwp/.hwpx: DRM agents encrypt files by extension on save,
 * and rhwp cannot open encrypted documents. Users rename to .hwp/.hwpx to open the result in Hancom Office.
 */
export function savedExt(format: DocInfo['format']): 'cowork' | 'coworkx' {
  return format === 'hwpx' ? 'coworkx' : 'cowork';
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
    const baseBytes = new Uint8Array(readFileSync(join(dir, 'base.bin')));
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
    atomicWrite(join(this.dir, 'base.bin'), bytes);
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

  private ext(): string {
    return savedExt(this.meta.doc.format);
  }

  /** Write the working copy and a rotating backup. Returns the working copy path. */
  saveWorkingCopy(bytes: Uint8Array, ts: number): string {
    const stem = safeStem(this.meta.doc.name);
    mkdirSync(this.meta.outputDir, { recursive: true });
    const work = join(this.meta.outputDir, this.meta.workFile ? basename(this.meta.workFile) : `${stem}_공동편집.${this.ext()}`);
    atomicWrite(work, bytes);
    const backupDir = join(this.meta.outputDir, `${stem}_공동편집_백업`);
    mkdirSync(backupDir, { recursive: true });
    atomicWrite(join(backupDir, `${stem}_${stamp(ts)}.${this.ext()}`), bytes);
    const backups = readdirSync(backupDir)
      .filter((f) => f.startsWith(`${stem}_`) && f.endsWith(`.${this.ext()}`))
      .sort();
    for (const old of backups.slice(0, Math.max(0, backups.length - this.backupsToKeep))) {
      rmSync(join(backupDir, old), { force: true });
    }
    return work;
  }

  /** Write a confirmed version. Returns its path. */
  saveConfirmed(bytes: Uint8Array, n: number, ts: number): string {
    const stem = safeStem(this.meta.doc.name);
    const dir = join(this.meta.outputDir, '확인본');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${stem}_확인v${n}_${stamp(ts, false)}.${this.ext()}`);
    atomicWrite(path, bytes);
    return path;
  }
}
