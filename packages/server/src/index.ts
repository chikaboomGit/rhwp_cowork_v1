// Starting a co-editing session on the host (used by the Electron main process
// and by the standalone CLI).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
  /** Root of the session directories (%LOCALAPPDATA%\rhwp-cowork\sessions). */
  sessionsRoot: string;
  /** Where the saved document and confirmed versions go (default: the document's folder). */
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
    throw new Error(`${basename(path)}: HWP/HWPX 문서가 아니거나 보안(DRM)으로 암호화된 문서라서 열 수 없습니다. 보안 문서는 전용 프로그램(Windows)에서 한글 프로그램으로 열어 가져오세요.`);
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

export function openSession(opts: Pick<HostOptions, 'docPath' | 'docBytes' | 'resumeDir' | 'sessionsRoot' | 'outputDir'>): LoadedSession {
  if (opts.resumeDir) return DocStore.open(opts.resumeDir);
  if (!opts.docPath) throw new Error('docPath or resumeDir is required');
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
    // an intermediate file of an older version: the shared document keeps its original name
    // and is saved next to that file (DocStore.saveWork)
    const saved = decodeSaved(readFileSync(path, 'utf8'), basename(path));
    bytes = saved.bytes;
    meta = {
      id: newId(now),
      doc: { name: saved.file.doc.name, format: saved.file.doc.format },
      sourcePath: path,
      outputDir: dirname(path),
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
