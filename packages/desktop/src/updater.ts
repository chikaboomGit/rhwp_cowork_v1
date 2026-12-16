// Updating the desktop app from a relay (docs/relay-server.md, "자동 업데이트" — the middle way):
// when this program is older than the relay, ask; on yes download the relay's exe, check it against
// the trust server's hash (exe.sha256, size), keep it next to the current exe as
// rhwp-cowork-<version>.exe (so it reads the same rhwp-cowork.json), then [새 버전으로 열기] starts it
// with the same arguments and this program quits. The running exe is never replaced.
// Everything that touches the outside (fetch, spawn, process checks, folders) is injected for the tests.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, createReadStream } from 'node:fs';
import { basename, join } from 'node:path';
import { APP_VERSION_RE, compareVersions } from '../../protocol/src/index.ts';
import type { ManifestSource } from '../../server/src/manifest-source.ts';
import { urlLikeArg } from '../../server/src/relay-config.ts';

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
  /** Version -> time [건너뛰기] was chosen. */
  skipped?: Record<string, number>;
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
  | { ok: false; error: 'unverifiable' | 'hash' | 'download' | 'not-writable' };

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
 * Download `version` from `relayOrigin`/relay/app and keep it as rhwp-cowork-<version>.exe once its hash
 * matches the trust server's. A file already downloaded (same version, matching hash) is reused.
 */
export async function prepareUpdate(deps: UpdaterDeps, relayOrigin: string, version: string): Promise<Prepared> {
  if (!APP_VERSION_RE.test(version) || !deps.source) return { ok: false, error: 'unverifiable' };
  const found = await deps.source.get(version);
  if (!found.ok || !found.manifest.exe) return { ok: false, error: 'unverifiable' };
  const want = found.manifest.exe;

  const state = readState(deps.stateFile);
  if (state.version === version && state.path && (await matches(state.path, want))) {
    return { ok: true, path: state.path, reused: true, inDownloads: !deps.exeDir || !state.path.startsWith(deps.exeDir) };
  }

  const inExeDir = writable(deps.exeDir);
  const dir = inExeDir ? deps.exeDir! : deps.downloadsDir;
  if (!writable(dir)) return { ok: false, error: 'not-writable' };
  let target = join(dir, `rhwp-cowork-${version}.exe`);
  for (let i = 2; existsSync(target); i++) {
    if (await matches(target, want)) {
      writeState(deps.stateFile, { ...state, version, path: target, sha256: want.sha256, from: deps.exePath, noticeShown: false });
      return { ok: true, path: target, reused: true, inDownloads: !inExeDir };
    }
    target = join(dir, `rhwp-cowork-${version} (${i}).exe`); // never overwrite a file that differs
  }

  const part = `${target}.part`;
  let fd: number | null = null;
  try {
    const res = await deps.fetch(`${relayOrigin}/relay/app`, { signal: AbortSignal.timeout(30 * 60_000) });
    if (res.status !== 200 || !res.body) return { ok: false, error: 'download' };
    fd = openSync(part, 'w');
    const h = createHash('sha256');
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > want.size) {
        await reader.cancel();
        throw new Error('too large');
      }
      h.update(value);
      writeSync(fd, value);
    }
    closeSync(fd);
    fd = null;
    if (size !== want.size || h.digest('hex') !== want.sha256) {
      rmSync(part, { force: true });
      return { ok: false, error: 'hash' };
    }
    renameSync(part, target);
  } catch (err) {
    if (fd !== null) closeSync(fd);
    rmSync(part, { force: true });
    return { ok: false, error: (err as Error).message === 'too large' ? 'hash' : 'download' };
  }
  writeState(deps.stateFile, { ...state, version, path: target, sha256: want.sha256, from: deps.exePath, noticeShown: false });
  return { ok: true, path: target, reused: false, inDownloads: !inExeDir };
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
