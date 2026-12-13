// Starting a co-editing session on the host (used by the Electron main process
// and by the standalone CLI).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { DocInfo } from '../../protocol/src/index.ts';
import { Auth } from './auth.ts';
import { CoworkHttp } from './http.ts';
import { CoworkHub, looksLikeDoc, type HubOptions } from './hub.ts';
import { DocStore, stamp, type LoadedSession, type SessionMeta } from './store.ts';

export { Auth } from './auth.ts';
export { CoworkHttp } from './http.ts';
export { CoworkHub } from './hub.ts';
export { DocStore } from './store.ts';
export { listLanAddresses, primaryLanAddress } from './lan.ts';

export interface HostOptions {
  /** New session from this document ... */
  docPath?: string;
  /** ... or resume the session stored in this directory. */
  resumeDir?: string;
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
  const format = ext === '.hwpx' ? 'hwpx' : ext === '.hwp' ? 'hwp' : looksLikeDoc(bytes, 'hwpx') ? 'hwpx' : 'hwp';
  if (!looksLikeDoc(bytes, format)) throw new Error(`${basename(path)}: HWP/HWPX 문서가 아닙니다.`);
  return format;
}

export function openSession(opts: Pick<HostOptions, 'docPath' | 'resumeDir' | 'sessionsRoot' | 'outputDir'>): LoadedSession {
  if (opts.resumeDir) return DocStore.open(opts.resumeDir);
  if (!opts.docPath) throw new Error('docPath or resumeDir is required');
  const bytes = new Uint8Array(readFileSync(opts.docPath));
  const now = Date.now();
  const meta: SessionMeta = {
    id: `${stamp(now)}-${randomBytes(3).toString('hex')}`,
    doc: { name: basename(opts.docPath), format: docFormatOf(opts.docPath, bytes) },
    sourcePath: opts.docPath,
    outputDir: opts.outputDir ?? dirname(opts.docPath),
    createdAt: now,
  };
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
