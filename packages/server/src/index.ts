// Starting a co-editing session on the host (used by the Electron main process
// and by the standalone CLI).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { DocInfo } from '../../protocol/src/index.ts';
import { Auth } from './auth.ts';
import { CoworkHttp } from './http.ts';
import { CoworkHub, looksLikeDoc, type HubOptions } from './hub.ts';
import { decodeSaved, SAVED_EXT } from './saved-file.ts';
import { DocStore, stamp, type LoadedSession, type SessionMeta } from './store.ts';

export { Auth } from './auth.ts';
export { CoworkHttp } from './http.ts';
export { CoworkHub } from './hub.ts';
export { DocStore } from './store.ts';
export { listLanAddresses, primaryLanAddress } from './lan.ts';

export interface HostOptions {
  /** New session from this document ... */
  docPath?: string;
  /**
   * ... whose content was obtained elsewhere: a DRM-encrypted file taken from the Hangul program
   * (packages/desktop/src/hangul-import.ts). The format follows these bytes, not the file name.
   */
  docBytes?: Uint8Array;
  /** ... or resume the session stored in this directory ... */
  resumeDir?: string;
  /**
   * ... or start from a blank document (for PCs whose documents are DRM-encrypted and cannot be
   * opened). `template` is rhwp's own blank document (kept in memory: no HWP file is written on the
   * host until the final save); the working copy (JSON) is written to `savePath` itself, which must not
   * exist yet (nothing is ever overwritten).
   */
  blank?: { template: Uint8Array; savePath: string };
  /** Root of the session directories (%LOCALAPPDATA%\rhwp-cowork\sessions). */
  sessionsRoot: string;
  /** Where the working copy and confirmed versions go (default: the document's folder). */
  outputDir?: string;
  editorDir: string;
  joinDir: string;
  appExePath?: string;
  port?: number;
  bind?: string;
  hostName?: string;
  tokenTtlMs?: number;
  maxParticipants?: number;
  lanAddress?: string;
  hub?: Partial<HubOptions>;
  log?: (line: string) => void;
}

export interface HostSession {
  hub: CoworkHub;
  http: CoworkHttp;
  auth: Auth;
  port: number;
  sessionDir: string;
  /** Opens the host editor (loopback only). */
  hostUrl: string;
  inviteUrl(): string;
  close(): Promise<void>;
}

export function docFormatOf(path: string, bytes: Uint8Array): DocInfo['format'] {
  const ext = extname(path).toLowerCase();
  // .cowork/.coworkx: plain HWP/HWPX copies written by v0.2.0
  const named = ext === '.hwpx' || ext === '.coworkx' ? 'hwpx' : ext === '.hwp' || ext === '.cowork' ? 'hwp' : null;
  const format = named ?? (looksLikeDoc(bytes, 'hwpx') ? 'hwpx' : 'hwp');
  if (!looksLikeDoc(bytes, format)) {
    throw new Error(`${basename(path)}: HWP/HWPX 문서가 아니거나 보안(DRM)으로 암호화된 문서라서 열 수 없습니다. 보안 문서는 [빈 문서로 시작]을 이용하세요.`);
  }
  return format;
}

function newId(now: number): string {
  return `${stamp(now)}-${randomBytes(3).toString('hex')}`;
}

/** Format of document bytes that did not come from the named file (Hangul import): by content only. */
export function bytesFormatOf(name: string, bytes: Uint8Array): DocInfo['format'] {
  if (looksLikeDoc(bytes, 'hwp')) return 'hwp';
  if (looksLikeDoc(bytes, 'hwpx')) return 'hwpx';
  throw new Error(`${basename(name)}: 한글에서 가져온 내용이 HWP/HWPX 문서가 아닙니다.`);
}

export function openSession(opts: Pick<HostOptions, 'docPath' | 'docBytes' | 'resumeDir' | 'blank' | 'sessionsRoot' | 'outputDir'>): LoadedSession {
  if (opts.resumeDir) return DocStore.open(opts.resumeDir);
  if (opts.blank) return openBlankSession(opts.blank, opts.sessionsRoot);
  if (!opts.docPath) throw new Error('docPath, resumeDir or blank is required');
  const path = opts.docPath;
  const now = Date.now();
  let meta: SessionMeta;
  let bytes: Uint8Array;
  if (opts.docBytes) {
    bytes = opts.docBytes;
    meta = {
      id: newId(now),
      doc: { name: basename(path), format: bytesFormatOf(path, bytes) },
      sourcePath: path,
      outputDir: opts.outputDir ?? dirname(path),
      createdAt: now,
    };
  } else if (extname(path).toLowerCase() === `.${SAVED_EXT}`) {
    // our own intermediate file: the shared document keeps its original name; an opened working copy
    // is continued in place (backups and confirmed copies start a working copy next to them)
    const saved = decodeSaved(readFileSync(path, 'utf8'), basename(path));
    bytes = saved.bytes;
    meta = {
      id: newId(now),
      doc: { name: saved.file.doc.name, format: saved.file.doc.format },
      sourcePath: path,
      outputDir: dirname(path),
      ...(saved.file.kind === 'work' ? { workFile: basename(path) } : {}),
      createdAt: now,
    };
  } else {
    bytes = new Uint8Array(readFileSync(path));
    meta = {
      id: newId(now),
      doc: { name: basename(path), format: docFormatOf(path, bytes) },
      sourcePath: path,
      outputDir: opts.outputDir ?? dirname(path),
      createdAt: now,
    };
  }
  DocStore.create(opts.sessionsRoot, meta, bytes);
  return DocStore.open(join(opts.sessionsRoot, meta.id));
}

function openBlankSession(blank: NonNullable<HostOptions['blank']>, sessionsRoot: string): LoadedSession {
  const save = blank.savePath;
  if (extname(save).toLowerCase() !== `.${SAVED_EXT}`) throw new Error(`${basename(save)}: 새 문서는 .${SAVED_EXT} 파일로 저장합니다.`);
  if (existsSync(save)) throw new Error(`${basename(save)}: 이미 있는 파일입니다. 덮어쓰지 않도록 다른 이름을 골라 주세요.`);
  const now = Date.now();
  const meta: SessionMeta = {
    id: newId(now),
    doc: { name: basename(save), format: docFormatOf('blank.hwp', blank.template) },
    outputDir: dirname(save),
    workFile: basename(save),
    createdAt: now,
  };
  DocStore.create(sessionsRoot, meta, blank.template);
  return DocStore.open(join(sessionsRoot, meta.id));
}

export async function startHost(opts: HostOptions): Promise<HostSession> {
  const session = openSession(opts);
  const auth = new Auth({
    tokenTtlMs: opts.tokenTtlMs ?? 2 * 60 * 60_000,
    maxParticipants: opts.maxParticipants ?? 50,
    joinAttemptsPerMinute: 20,
  });
  const hub = new CoworkHub(auth, session, opts.hub);
  const http = new CoworkHttp(hub, {
    editorDir: opts.editorDir,
    joinDir: opts.joinDir,
    appExePath: opts.appExePath,
    hostName: opts.hostName,
    lanAddress: opts.lanAddress,
    log: opts.log,
  });
  hub.on((e) => {
    if (e.t === 'saved') opts.log?.(`saved ${e.path} (seq ${e.seq})`);
    else if (e.t === 'finalSaved') opts.log?.(`final ${e.path} (seq ${e.seq})`);
    else if (e.t === 'checkpoint') opts.log?.(`checkpoint v${e.info.n} ${e.path ?? ''}`);
    else if (e.t === 'error') opts.log?.(`error: ${e.text}`);
  });
  let port: number;
  try {
    port = await http.listen(opts.port ?? 7700, opts.bind ?? '0.0.0.0');
  } catch (err) {
    hub.dispose();
    throw err;
  }
  return {
    hub,
    http,
    auth,
    port,
    sessionDir: session.store.dir,
    hostUrl: http.hostUrl(),
    inviteUrl: () => http.inviteUrl(),
    close: async () => {
      hub.dispose();
      await http.close();
    },
  };
}
