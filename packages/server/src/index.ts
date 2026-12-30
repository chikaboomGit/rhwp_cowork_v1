// Starting a co-editing session on the host (used by the Electron main process
// and by the standalone CLI).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { DocInfo } from '../../protocol/src/index.ts';
import { Auth } from './auth.ts';
import { CoworkHttp } from './http.ts';
import { CoworkHub, looksLikeDoc, type HubOptions } from './hub.ts';
import type { LocalSuggester } from './local-suggest.ts';
import { RelayLink, type RelayState } from './relay-client.ts';
import { decodeSaved, SAVED_EXT } from './saved-file.ts';
import { DocStore, SAVE_FORMAT, stamp, type LoadedSession, type SessionMeta } from './store.ts';

export { Auth } from './auth.ts';
export { CoworkHttp } from './http.ts';
export { CoworkHub } from './hub.ts';
export { DocStore } from './store.ts';
export { listLanAddresses, primaryLanAddress } from './lan.ts';
export { RelayClient, RelayLink, parseRelayAddress, type LlmUpstream, type RelayState } from './relay-client.ts';
export { LlmGateway, llmBaseUrl, maskKey, type LevelLog, type LlmConfig, type LlmFetch, type LogLevel } from './llm-gateway.ts';
export { createLogFile } from './log-file.ts';
export { RelayServer } from './relay-server.ts';
export { LocalSuggest, type LocalSuggester } from './local-suggest.ts';
export { TrainStore, type TrainRow } from './train-store.ts';
export { electronRefusesArgs, relayConfig, urlLikeArg, type RelayConfig } from './relay-config.ts';
export { ManifestSource, makeFetchText, manifestUrlOf, type TrustConfig } from './manifest-source.ts';
export { parseManifest, buildManifest, type Manifest } from './asset-manifest.ts';
export { manifestSigned } from './update-signature.ts';
export { cleanFormName, encodeForm, listForms, parseForm, readForm, saveForm, MAX_FORM_BYTES, type Form, type FormInfo } from './forms.ts';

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
   * ... or start from a blank document (when a document cannot be opened or taken from Hangul).
   * `template` is rhwp's own blank document (kept in memory); "저장" writes `savePath` itself (HWPX),
   * which must not exist yet (nothing is ever overwritten).
   */
  blank?: { template: Uint8Array; savePath: string; /** A form (forms.ts) instead of rhwp's blank document: its name. */ form?: string };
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
  /** The host's author colour (#rrggbb; otherwise picked automatically from the palette). */
  hostColor?: string;
  tokenTtlMs?: number;
  maxParticipants?: number;
  /** Joiners wait until the host approves them (auth.ts; the desktop host's default is on). */
  approval?: boolean;
  lanAddress?: string;
  hub?: Partial<HubOptions>;
  log?: (line: string) => void;
  /** This program's app version (the relay registers only its own version by default). */
  appVersion?: string;
  /** Relay server to connect to at start (`host[:port]`, docs/relay-server.md). */
  relay?: string;
  /** Relay address put in the share panel's empty address box (the host still presses [연결]). */
  relaySuggest?: string;
  /** Relay connection changes (status, link, the relay's version). */
  onRelay?: (state: RelayState) => void;
  /** The relay address chosen in the share panel (null = disconnected), to remember it. */
  onRelayAddress?: (address: string | null) => void;
  /**
   * The host PC's word dictionary (local-suggest.ts): suggestions when no model answers. It learns
   * from the session unless the document was taken from Hangul (DRM).
   */
  local?: LocalSuggester | null;
  /** Folder of the host's forms (forms.ts): "양식으로 저장" writes here (absent: no form saving). */
  formsDir?: string;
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
  /** Relay connection (switchable from the share panel). */
  relay: RelayLink;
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

export function openSession(opts: Pick<HostOptions, 'docPath' | 'docBytes' | 'resumeDir' | 'blank' | 'sessionsRoot' | 'outputDir'>): LoadedSession {
  if (opts.resumeDir) return DocStore.open(opts.resumeDir);
  if (opts.blank) return openBlankSession(opts.blank, opts.sessionsRoot);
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
      drm: true,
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

function openBlankSession(blank: NonNullable<HostOptions['blank']>, sessionsRoot: string): LoadedSession {
  const save = blank.savePath;
  if (extname(save).toLowerCase() !== `.${SAVE_FORMAT}`) throw new Error(`${basename(save)}: 새 문서는 .${SAVE_FORMAT} 파일로 저장합니다.`);
  if (existsSync(save)) throw new Error(`${basename(save)}: 이미 있는 파일입니다. 덮어쓰지 않도록 다른 이름을 골라 주세요.`);
  const now = Date.now();
  const meta: SessionMeta = {
    id: newId(now),
    doc: { name: basename(save), format: docFormatOf(blank.form ? `${blank.form}.hwpx` : 'blank.hwp', blank.template) },
    outputDir: dirname(save),
    workFile: basename(save),
    createdAt: now,
    ...(blank.form ? { form: blank.form } : {}),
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
    approval: opts.approval === true,
  });
  const hub = new CoworkHub(auth, session, opts.hub);
  const http = new CoworkHttp(hub, {
    editorDir: opts.editorDir,
    joinDir: opts.joinDir,
    appExePath: opts.appExePath,
    hostName: opts.hostName,
    hostColor: opts.hostColor,
    lanAddress: opts.lanAddress,
    log: opts.log,
    formsDir: session.meta.drm ? undefined : opts.formsDir, // never from DRM documents (user decision 2026-12-22)
  });
  hub.on((e) => {
    if (e.t === 'saved') opts.log?.(`saved ${e.path} (seq ${e.seq})`);
    else if (e.t === 'checkpoint') opts.log?.(`checkpoint v${e.info.n} ${e.path ?? ''}`);
    else if (e.t === 'error') opts.log?.(`error: ${e.text}`);
    else if (e.t === 'entry' && e.added) opts.log?.(`entry request ${e.added}`);
  });
  let port: number;
  try {
    port = await http.listen(opts.port ?? 7700, opts.bind ?? '0.0.0.0');
  } catch (err) {
    hub.dispose();
    throw err;
  }
  const relay = new RelayLink({
    app: opts.appVersion ?? '0.0.0-dev',
    http,
    log: opts.log,
    onChange: (state) => {
      hub.llmChanged();
      opts.onRelay?.(state);
    },
    onAddress: (address) => opts.onRelayAddress?.(address),
    suggest: opts.relaySuggest,
  });
  http.setRelay(relay);
  hub.setLlm(relay); // autocomplete goes through the relay when it has a model (docs/autocomplete.md)
  hub.setLocal(opts.local ?? null, { learn: !session.meta.drm }); // ... else the host PC's word dictionary
  if (opts.relay) relay.connect(opts.relay);
  return {
    hub,
    http,
    auth,
    relay,
    port,
    sessionDir: session.store.dir,
    hostUrl: http.hostUrl(),
    inviteUrl: () => http.inviteUrl(),
    close: async () => {
      relay.close();
      hub.dispose();
      await http.close();
    },
  };
}
