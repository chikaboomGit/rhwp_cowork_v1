// Updating the desktop app from a relay (docs/relay-server.md 3.7). A new version's exe comes from the relay and
// counts only when it matches the trust server's hash list (exe.sha256, size). That list must come straight from the
// trust server over https, whose certificate is what the update rests on (user decision 2026-12-30: no key to keep);
// a list kept on this PC or put into the manifests folder does not count. A build with update keys (site-defaults.json
// "updateKeys", off by default) asks for the build PC's signature instead (update-signature.ts), wherever the list was.
// The exe is kept next to the current one as rhwp-cowork-<version>.exe (so it reads the same rhwp-cowork.json) and
// started with the same arguments; the running exe is never replaced.
//   - asked (since 0.7): this program is older than the relay a link or a host session needs -> [업데이트]
//   - automatic (user decision 2026-12-30): checkAuto() looks at the relay at start and every few hours and fetches a
//     newer release by itself; it is used when the user agrees on the start page, or at the next start (readyUpdate()).
//     Test builds only where a test build runs already (user decision 2026-12-30), or with "autoUpdate": "test".
// Everything that touches the outside (fetch, spawn, process checks, folders) is injected for the tests.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, createReadStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { APP_VERSION_RE, compareVersions } from '../../protocol/src/index.ts';
import type { ManifestSource } from '../../server/src/manifest-source.ts';
import { urlLikeArg } from '../../server/src/relay-config.ts';
import { manifestSigned } from '../../server/src/update-signature.ts';

export interface StreamResponse {
  status: number;
  body: ReadableStream<Uint8Array> | null;
}

export type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<StreamResponse>;

export interface SpawnedProcess {
  once(event: 'spawn', fn: () => void): unknown;
  once(event: 'error', fn: (err: Error) => void): unknown;
  unref(): void;
}

export type Spawn = (cmd: string, args: string[], opts: { detached: boolean; stdio: 'ignore'; env: NodeJS.ProcessEnv }) => SpawnedProcess;

export interface UpdaterDeps {
  /** This program's version (app.getVersion()). */
  current: string;
  /** The portable exe that is running (PORTABLE_EXECUTABLE_FILE); undefined in development. */
  exePath?: string;
  /** Its folder (PORTABLE_EXECUTABLE_DIR). */
  exeDir?: string;
  /** Fallback when the exe folder is not writable. */
  downloadsDir: string;
  /** userData/update.json */
  stateFile: string;
  /** Trust server lookups; null = no trust server in this build (no updates). */
  source: ManifestSource | null;
  /** Public keys a version's hash list must be signed with (site-defaults.json updateKeys); none = the trust server's certificate decides. */
  updateKeys?: readonly string[];
  fetch: Fetch;
  spawn?: Spawn;
  now?: () => number;
}

export interface UpdateState {
  /** Version downloaded last. */
  version?: string;
  path?: string;
  sha256?: string;
  /** The exe that downloaded it (shown as "the old file" when the new version first starts). */
  from?: string;
  noticeShown?: boolean;
  /** The downloaded version has run on this PC (confirmStart). */
  started?: boolean;
  /** Starts of the downloaded version since it last ran: an exe that never comes up is given up (MAX_TRIES). */
  tries?: number;
  /** Version -> time [건너뛰기] was chosen. */
  skipped?: Record<string, number>;
  /** Version -> time its download did not match the hash list (not fetched again by itself for a day). */
  mismatched?: Record<string, number>;
}

export function readState(file: string): UpdateState {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as UpdateState) : {};
  } catch {
    return {};
  }
}

function writeState(file: string, s: UpdateState): void {
  try {
    writeFileSync(file, JSON.stringify(s, null, 1));
  } catch {
    /* not important */
  }
}

// ----------------------------------------------------------- what to do

export interface RelayVersion {
  app: string;
  /** The relay offers its exe (confirmed by the trust server). */
  exe: boolean;
}

/** GET <origin>/relay/version; null when the origin is not a relay (a direct link) or does not answer. */
export async function relayVersionOf(origin: string, fetchImpl: Fetch, timeoutMs = 5000): Promise<RelayVersion | null> {
  try {
    const res = await fetchImpl(`${origin}/relay/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200 || !res.body) return null;
    const text = await new Response(res.body).text();
    if (text.length > 4096) return null;
    const v = JSON.parse(text) as { app?: unknown; exe?: unknown };
    return typeof v.app === 'string' && APP_VERSION_RE.test(v.app) ? { app: v.app, exe: v.exe === true } : null;
  } catch {
    return null;
  }
}

export type Comparison = 'same' | 'older' | 'newer';

/** How this program (`current`) stands against the relay's version. */
export function compareWithRelay(current: string, relay: string): Comparison {
  const c = compareVersions(current, relay);
  return c === 0 ? 'same' : c < 0 ? 'older' : 'newer';
}

const SKIP_MS = 24 * 60 * 60_000;

export function isSkipped(deps: Pick<UpdaterDeps, 'stateFile' | 'now'>, version: string): boolean {
  const at = readState(deps.stateFile).skipped?.[version];
  return at !== undefined && (deps.now ?? Date.now)() - at < SKIP_MS;
}

export function skip(deps: Pick<UpdaterDeps, 'stateFile' | 'now'>, version: string): void {
  const s = readState(deps.stateFile);
  writeState(deps.stateFile, { ...s, skipped: { ...s.skipped, [version]: (deps.now ?? Date.now)() } });
}

// --------------------------------------------------------- downloading

export type Prepared =
  | { ok: true; path: string; reused: boolean; inDownloads: boolean }
  | { ok: false; error: 'unverifiable' | 'signature' | 'hash' | 'download' | 'busy' | 'not-writable' };

function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  return new Promise((done, fail) => {
    const h = createHash('sha256');
    let size = 0;
    createReadStream(path)
      .on('data', (c) => {
        size += (c as Buffer).length;
        h.update(c as Buffer);
      })
      .on('error', fail)
      .on('end', () => done({ sha256: h.digest('hex'), size }));
  });
}

async function matches(path: string, want: { sha256: string; size: number }): Promise<boolean> {
  try {
    if (!statSync(path).isFile() || statSync(path).size !== want.size) return false;
    return (await hashFile(path)).sha256 === want.sha256;
  } catch {
    return false;
  }
}

function writable(dir: string | undefined): boolean {
  if (!dir) return false;
  const probe = join(dir, `.rhwp-cowork-write-test-${process.pid}`);
  try {
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * May this build take updates by itself? Its hash lists must prove where they come from: by a signature, or by the
 * certificate of the trust server (not over plain http, which "manifestAllowHttp" permits for updates a person asks for).
 */
export function updatesByItself(deps: Pick<UpdaterDeps, 'source' | 'updateKeys'>): boolean {
  return !!deps.source && (!!deps.updateKeys?.length || deps.source.overHttps);
}

/** What an exe of `version` must be, from the trust server's list. */
async function confirmed(deps: UpdaterDeps, version: string): Promise<{ ok: true; exe: { sha256: string; size: number } } | { ok: false; error: 'unverifiable' | 'signature' }> {
  if (!APP_VERSION_RE.test(version) || !deps.source) return { ok: false, error: 'unverifiable' };
  // the trust server first: a list kept earlier may be from before a re-upload (not signed yet, another build).
  // Only a signed list proves itself when it was kept; without keys nothing but the server's own answer counts
  const fresh = await deps.source.fromTrust(version);
  const found = fresh.ok || !deps.updateKeys?.length ? fresh : await deps.source.get(version);
  if (!found.ok || !found.manifest.exe) return { ok: false, error: 'unverifiable' };
  if (deps.updateKeys?.length && !manifestSigned(found.manifest, deps.updateKeys)) return { ok: false, error: 'signature' };
  return { ok: true, exe: found.manifest.exe };
}

const PART_RE = /^rhwp-cowork-.+\.exe(\.[0-9a-f]{8})?\.part$/;
/** Files being written right now. */
const parts = new Map<string, number>();

/** The program ends: no half-written download stays next to the exe. */
export function cancelDownloads(): void {
  for (const [part, fd] of parts) {
    try {
      closeSync(fd);
    } catch {
      /* closed already */
    }
    rmSync(part, { force: true });
  }
  parts.clear();
}

/** Downloads that were cut off (power loss, a killed program). */
function removeStaleParts(dir: string, now: number): void {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (PART_RE.test(name) && !parts.has(p) && now - statSync(p).mtimeMs > 60 * 60_000) rmSync(p, { force: true });
    }
  } catch {
    /* not important */
  }
}

/** A version that was downloaded but never started, and is not wanted any more now that a newer one is here. */
async function dropSuperseded(deps: UpdaterDeps, state: UpdateState, version: string): Promise<void> {
  if (!state.path || !state.sha256 || !state.version || state.version === version) return;
  if (state.started || state.noticeShown || state.path === deps.exePath) return;
  try {
    if ((await hashFile(state.path)).sha256 === state.sha256) rmSync(state.path, { force: true });
  } catch {
    /* gone already */
  }
}

export interface PrepareOptions {
  /** By itself, nobody waits: only a few slots on the relay, and only into the exe's folder (its settings are there). */
  auto?: boolean;
}

/** An automatic download goes slowly: the program may be hosting a session on this very thread. */
const AUTO_BYTES_PER_MS = 10_000; // 10 MB/s, the exe in about 15 s

const running = new Map<string, Promise<Prepared>>();
/** Automatic downloads somebody waits for by now: they go on at full speed. */
const hurried = new Set<string>();

/**
 * Download `version` from `relayOrigin`/relay/app and keep it as rhwp-cowork-<version>.exe once its hash
 * matches the list. A file already downloaded (same version, matching hash) is reused, and a download
 * that is already running is shared.
 */
export async function prepareUpdate(deps: UpdaterDeps, relayOrigin: string, version: string, opts: PrepareOptions = {}): Promise<Prepared> {
  const key = `${deps.stateFile}|${version}`;
  const other = running.get(key);
  if (other) {
    if (!opts.auto) hurried.add(key);
    const r = await other;
    if (r.ok || opts.auto) return r; // a person who asked gets a try of their own
  }
  const mine = download(deps, relayOrigin, version, opts).finally(() => {
    running.delete(key);
    hurried.delete(key);
  });
  running.set(key, mine);
  return mine;
}

async function download(deps: UpdaterDeps, relayOrigin: string, version: string, opts: PrepareOptions): Promise<Prepared> {
  const list = await confirmed(deps, version);
  if (!list.ok) return list;
  const want = list.exe;

  const state = readState(deps.stateFile);
  if (state.version === version && state.path && (await matches(state.path, want))) {
    const inDownloads = !deps.exeDir || !state.path.startsWith(deps.exeDir);
    if (!opts.auto || !inDownloads) return { ok: true, path: state.path, reused: true, inDownloads };
  }

  const inExeDir = writable(deps.exeDir);
  if (opts.auto && !inExeDir) return { ok: false, error: 'not-writable' };
  const dir = inExeDir ? deps.exeDir! : deps.downloadsDir;
  if (!writable(dir)) return { ok: false, error: 'not-writable' };
  removeStaleParts(dir, Date.now());
  const keep = async (path: string, reused: boolean): Promise<Prepared> => {
    const s = readState(deps.stateFile);
    await dropSuperseded(deps, s, version);
    const same = s.version === version;
    writeState(deps.stateFile, { ...s, version, path, sha256: want.sha256, from: deps.exePath, noticeShown: false, started: same && s.started === true, tries: same ? (s.tries ?? 0) : 0 });
    return { ok: true, path, reused, inDownloads: !inExeDir };
  };
  let target = join(dir, `rhwp-cowork-${version}.exe`);
  for (let i = 2; existsSync(target); i++) {
    if (await matches(target, want)) return keep(target, true);
    target = join(dir, `rhwp-cowork-${version} (${i}).exe`); // never overwrite a file that differs
  }

  const part = `${target}.${randomBytes(4).toString('hex')}.part`;
  const close = () => {
    const fd = parts.get(part);
    if (fd === undefined) return;
    parts.delete(part);
    closeSync(fd);
  };
  try {
    const res = await deps.fetch(`${relayOrigin}/relay/app${opts.auto ? '?auto=1' : ''}`, { signal: AbortSignal.timeout(30 * 60_000) });
    if (res.status === 503 || res.status === 429) return { ok: false, error: 'busy' };
    if (res.status !== 200 || !res.body) return { ok: false, error: 'download' };
    parts.set(part, openSync(part, 'wx'));
    const h = createHash('sha256');
    let size = 0;
    const reader = res.body.getReader();
    const t0 = Date.now();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > want.size) {
        await reader.cancel();
        throw new Error('too large');
      }
      h.update(value);
      const fd = parts.get(part);
      if (fd === undefined) throw new Error('cancelled'); // cancelDownloads()
      writeSync(fd, value);
      const ahead = opts.auto && !hurried.has(`${deps.stateFile}|${version}`) ? t0 + size / AUTO_BYTES_PER_MS - Date.now() : 0;
      if (ahead > 5) await new Promise((r) => setTimeout(r, ahead));
    }
    close();
    if (size !== want.size || h.digest('hex') !== want.sha256) {
      rmSync(part, { force: true });
      return { ok: false, error: 'hash' };
    }
    renameSync(part, target);
  } catch (err) {
    close();
    rmSync(part, { force: true });
    return { ok: false, error: (err as Error).message === 'too large' ? 'hash' : 'download' };
  }
  return keep(target, false);
}

// ----------------------------------------------------------- automatic

/**
 * Is `version` one this program takes by itself? Newer, and a release; a test build only when this program is one too
 * (a tester's PC, user decision 2026-12-30: no settings file needed) or when `test`.
 */
export function takesByItself(current: string, version: string, test = false): boolean {
  return APP_VERSION_RE.test(version) && compareVersions(version, current) > 0 && (test || current.includes('-dev') || !version.includes('-dev'));
}

export type AutoResult =
  | { t: 'ready'; version: string; path: string }
  /** Nothing newer to take. */
  | { t: 'current' }
  /** No relay, or it does not answer. */
  | { t: 'offline' }
  /** The relay has a newer version but does not offer its exe (not confirmed by the trust server yet). */
  | { t: 'not-offered'; version: string }
  | { t: 'failed'; version: string; error: Extract<Prepared, { ok: false }>['error'] };

const MISMATCH_MS = 24 * 60 * 60_000;

/**
 * One look at the relay: fetch and check a newer version when there is one. Never asks, never starts anything.
 * `onFound` hears of that version before its download, so that a person about to edit can be asked right away.
 */
export async function checkAuto(deps: UpdaterDeps, relayOrigin: string | null, test = false, onFound?: (version: string) => void): Promise<AutoResult> {
  const rv = relayOrigin ? await relayVersionOf(relayOrigin, deps.fetch) : null;
  if (!rv || !relayOrigin) return { t: 'offline' };
  const version = rv.app;
  if (!updatesByItself(deps) || !takesByItself(deps.current, version, test)) return { t: 'current' };
  if (!rv.exe) return { t: 'not-offered', version };
  const now = (deps.now ?? Date.now)();
  const bad = readState(deps.stateFile).mismatched?.[version];
  if (bad !== undefined && now - bad < MISMATCH_MS) return { t: 'failed', version, error: 'hash' };
  onFound?.(version);
  const r = await prepareUpdate(deps, relayOrigin, version, { auto: true });
  if (r.ok) return { t: 'ready', version, path: r.path };
  if (r.error === 'hash') {
    const s = readState(deps.stateFile);
    writeState(deps.stateFile, { ...s, mismatched: { [version]: now } });
  }
  return { t: 'failed', version, error: r.error };
}

const MIN = 60_000;

/** After this look, is the version found worth asking about? Not when its file was refused or cannot be kept here. */
export function worthAsking(r: AutoResult): boolean {
  return r.t === 'ready' || (r.t === 'failed' && (r.error === 'busy' || r.error === 'download'));
}

/** When to look again (spread by `random`, so the PCs of a building do not ask together). */
export function nextCheckMs(r: AutoResult, random: () => number = Math.random): number {
  const between = (lo: number, hi: number) => Math.round((lo + (hi - lo) * random()) * MIN);
  if (r.t === 'failed' && r.error === 'busy') return between(3, 10);
  if (r.t === 'not-offered' || r.t === 'offline') return between(20, 40);
  if (r.t === 'failed' && (r.error === 'download' || r.error === 'unverifiable')) return between(30, 60);
  return between(240, 270);
}

/** Starts of a downloaded version that never came up before it is given up (a security program may block it). */
export const MAX_TRIES = 2;

/**
 * A newer version downloaded earlier that may be started now, checked again: the file's hash against the trust
 * server's answer of this moment (no answer, or the list was taken back: not now), or with update keys against the
 * kept list and its signature, without the network. `stuck`: it was started before and never came up.
 */
export async function readyUpdate(deps: UpdaterDeps, test = false): Promise<{ version: string; path: string; stuck: boolean } | null> {
  const s = readState(deps.stateFile);
  if (!s.version || !s.path || !deps.exeDir || s.path === deps.exePath || !updatesByItself(deps)) return null;
  if (!takesByItself(deps.current, s.version, test) || dirname(s.path) !== deps.exeDir) return null;
  let exe: { sha256: string; size: number } | undefined;
  if (deps.updateKeys?.length) {
    const list = deps.source?.cached(s.version);
    if (list && manifestSigned(list, deps.updateKeys)) exe = list.exe;
  } else {
    const list = await confirmed(deps, s.version);
    if (list.ok) exe = list.exe;
  }
  if (!exe || !(await matches(s.path, exe))) return null;
  return { version: s.version, path: s.path, stuck: (s.tries ?? 0) >= MAX_TRIES };
}

/** The downloaded version is about to be started. */
export function noteTry(stateFile: string): void {
  const s = readState(stateFile);
  writeState(stateFile, { ...s, tries: (s.tries ?? 0) + 1 });
}

/** This program is running: if it is the downloaded version, it works on this PC. */
export function confirmStart(stateFile: string, current: string): void {
  const s = readState(stateFile);
  if (s.version === current && (!s.started || s.tries)) writeState(stateFile, { ...s, started: true, tries: 0 });
}

// ------------------------------------------------------------ starting

export const AFTER_UPDATE = '--after-update';

/**
 * Start the new exe with `--after-update <pid>` (it waits for this process to end before taking the
 * single-instance lock) plus this program's arguments. A link goes last: Electron ends an exe at once
 * when anything follows a URL-like argument (electronRefusesArgs), and only the first link is kept.
 * Resolves false when it could not start.
 */
export function launchUpdate(deps: Pick<UpdaterDeps, 'spawn'>, path: string, args: string[], pid: number): Promise<boolean> {
  const spawn = deps.spawn;
  if (!spawn) return Promise.resolve(false);
  const env = { ...process.env };
  // the new portable launcher sets these for itself
  delete env.PORTABLE_EXECUTABLE_FILE;
  delete env.PORTABLE_EXECUTABLE_DIR;
  delete env.PORTABLE_EXECUTABLE_APP_FILENAME;
  const clean = args.filter((a, i) => a !== AFTER_UPDATE && args[i - 1] !== AFTER_UPDATE);
  const link = clean.find(urlLikeArg);
  const ordered = [AFTER_UPDATE, String(pid), ...clean.filter((a) => !urlLikeArg(a)), ...(link ? [link] : [])];
  return new Promise((done) => {
    let child: SpawnedProcess;
    try {
      child = spawn(path, ordered, { detached: true, stdio: 'ignore', env });
    } catch {
      done(false);
      return;
    }
    child.once('error', () => done(false));
    child.once('spawn', () => {
      child.unref();
      done(true);
    });
  });
}

/** The pid after --after-update in `args`, if any. */
export function afterUpdatePid(args: readonly string[]): number | null {
  const i = args.indexOf(AFTER_UPDATE);
  const n = i >= 0 ? Number(args[i + 1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Wait until process `pid` has ended (or `timeoutMs` passed). */
export async function waitForExit(pid: number, alive: (pid: number) => boolean, timeoutMs = 30_000, stepMs = 200): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, stepMs));
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Shown once when the downloaded version first runs: the old file may be deleted and shortcuts
 * should point to the new one. Returns null when there is nothing to say.
 */
export function firstRunNotice(stateFile: string, current: string, exePath: string | undefined): { previous: string; newFile: string } | null {
  const s = readState(stateFile);
  if (s.noticeShown || s.version !== current || !s.from || !exePath || s.from === exePath) return null;
  writeState(stateFile, { ...s, noticeShown: true });
  return { previous: s.from, newFile: exePath };
}

export function exeFileName(path: string): string {
  return basename(path);
}
