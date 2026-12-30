// rhwp-cowork desktop app (Electron main process). One exe, two modes:
//   host:        runs the co-editing server and opens the host editor window
//   participant: opens a host's link in an app window (no browser needed; Hancom
//                shortcuts reach the editor because the app has no menu accelerators)
//
//   rhwp-cowork.exe                      start screen
//   rhwp-cowork.exe 문서.hwp              host mode with that document (.hwp/.hwpx, or a .json saved by 0.4 and earlier)
//   rhwp-cowork.exe --new                start from a blank document (asks where to save it, .hwpx)
//   rhwp-cowork.exe rhwp-cowork://join?u=http%3A%2F%2F192.168.0.10%3A7700%2Fj%2F...
//   rhwp-cowork.exe http://192.168.0.10:7700/j/<token>
//   rhwp-cowork.exe --firewall           allow this user's unpacked exe in Windows Firewall (asks for administrator approval)
//   rhwp-cowork.exe --hangul-check 문서.hwp
//                                        check the Hangul import of a DRM document step by step (report only)
//   rhwp-cowork.exe --relay [--port 7800] [--session-port 7801] [--max-sessions 100] ...
//                                        relay server ("우체부", docs/relay-server.md): tray only, no window
//                                        (rhwp-cowork-relay.bat next to the exe starts it)
//   rhwp-cowork.exe --check-trust        fetch this version's manifest from the trust server and report
//   ... --after-update <pid>             started by an update: wait for the old program to end first

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  session as electronSession,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type SaveDialogOptions,
  type WebContents,
} from 'electron';
import {
  createLogFile,
  DocStore,
  listForms,
  LlmGateway,
  LocalSuggest,
  makeFetchText,
  manifestSigned,
  ManifestSource,
  manifestUrlOf,
  parseForm,
  parseManifest,
  parseRelayAddress,
  readForm,
  relayConfig,
  RelayServer,
  saveForm,
  startHost,
  TrainStore,
  type FormInfo,
  type HostSession,
  type LlmFetch,
  type RelayState,
  type TrustConfig,
} from '../../server/src/index.ts';
import {
  afterUpdatePid,
  cancelDownloads,
  checkAuto,
  compareWithRelay,
  confirmStart,
  firstRunNotice,
  isSkipped,
  launchUpdate,
  nextCheckMs,
  noteTry,
  prepareUpdate,
  processAlive,
  readState,
  readyUpdate,
  relayVersionOf,
  skip,
  updatesByItself,
  waitForExit,
  worthAsking,
  type AutoResult,
  type Prepared,
  type StreamResponse,
  type UpdaterDeps,
} from './updater.ts';
import { compareVersions } from '../../protocol/src/index.ts';
import { joinUrlOf, PROTOCOL } from './links.ts';
import { repointShortcuts, shortcutFolders } from './shortcuts.ts';
import { fontFile, fontNames, listFonts } from './fonts.ts';
import { loadProfile, saveProfile } from './profile.ts';
import { headKind, hexHead, importViaHangul, KNOWN_DRM_POPUP, leftOpenReason, needsHangulImport, readHead, stepReport, type HangulImportResult } from './hangul-import.ts';
import {
  checkFirewall,
  firewallDialog,
  firewallGuide,
  firewallInfo,
  firewallVerdict,
  fixFirewall,
  fixMessage,
  type FirewallInfo,
  type FirewallState,
} from './firewall.ts';
// rhwp's own blank document (what rhwp-studio's "new document" uses), bundled into main.cjs:
// no .hwp file is unpacked to disk, where a DRM agent could encrypt it.
import BLANK_TEMPLATE from '../../../vendor/rhwp/saved/blank2010.hwp';

const DEV = !app.isPackaged;

// ------------------------------------------------------------- settings

interface Settings {
  port: number;
  /** Invite link lifetime in minutes (30 .. 1440). */
  inviteMinutes: number;
  maxParticipants: number;
  /** Turn off GPU acceleration (VDI / old graphics drivers). */
  disableGpu: boolean;
  /** Keep Chromium's renderer accessibility (screen readers). Off by default: the institution's security agent
   *  conflicts with it and slows the app down, so --disable-renderer-accessibility is set (user report 2026-12-15). */
  rendererAccessibility: boolean;
  devTools: boolean;
  /** Where the saved document goes; default: next to the original. */
  outputDir?: string;
  /** Offer to take DRM-encrypted documents from the Hangul program (Windows, hangul-import.ts). */
  hangulImport: boolean;
  /** Close the Fasoo popup confirmed to be a DRM bug (KNOWN_DRM_POPUP) during the Hangul import. */
  dismissDrmPopup: boolean;
  /** Relay server a host connects to (`host[:port]`), unless one was chosen in the share panel. */
  relay?: string;
  /** Address put in the share panel's empty relay box ('' for none); connecting stays the host's choice. */
  relayDefault: string;
  /**
   * Take new releases from the relay by themselves and offer the rest (docs/relay-server.md 3.7); false: only say
   * that there is one; "test": a release takes test builds by itself too (a test build always does).
   */
  autoUpdate: boolean | 'test';
  /** Relay mode settings (--relay): port, sessionPort, maxSessions, bind, versionPolicy, allowHosts, ... (relay-config.ts). */
  relayServer?: Record<string, unknown>;
  /** Hosts keep a word dictionary (userData/autocomplete-local.sqlite) and suggest from it when no model answers. */
  localSuggest: boolean;
  /** Joiners wait until the host approves them (user decision 2026-12-16; the share panel can turn it off per session). */
  approveJoins: boolean;
  /** Longest hold of a paragraph / table somebody else waits for, in minutes (user request 2026-12-30; 0: no limit). */
  maxHoldMinutes: number;
}

/** Relay offered in the share panel (site-defaults.json at build time, scripts/site-defaults.mjs); rhwp-cowork.json "relayDefault" changes it on a PC. */
declare const __RHWP_RELAY_DEFAULT__: string;
const DEFAULT_RELAY = typeof __RHWP_RELAY_DEFAULT__ === 'string' ? __RHWP_RELAY_DEFAULT__ : '';
const DEFAULTS: Settings = { port: 7700, inviteMinutes: 120, maxParticipants: 50, disableGpu: false, rendererAccessibility: false, devTools: false, hangulImport: true, dismissDrmPopup: true, autoUpdate: true, relayDefault: DEFAULT_RELAY, localSuggest: true, approveJoins: true, maxHoldMinutes: 3 };

/** Folder of the portable exe (settings file lives next to it), else the user data folder. */
function settingsPath(): string {
  const dir = process.env.PORTABLE_EXECUTABLE_DIR ?? (app.isPackaged ? dirname(process.execPath) : process.cwd());
  return join(dir, 'rhwp-cowork.json');
}

function loadSettings(): Settings {
  try {
    // Notepad's "UTF-8 with BOM" (the only UTF-8 of Windows 10 LTSC 2019) puts a mark in front that JSON.parse refuses
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf8').replace(/^\uFEFF/, '')) as Partial<Settings>;
    const s = { ...DEFAULTS, ...raw };
    const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
    s.port = num(s.port, DEFAULTS.port, 1024, 65535);
    s.inviteMinutes = num(s.inviteMinutes, DEFAULTS.inviteMinutes, 30, 1440);
    s.maxParticipants = num(s.maxParticipants, DEFAULTS.maxParticipants, 1, 200);
    s.maxHoldMinutes = num(s.maxHoldMinutes, DEFAULTS.maxHoldMinutes, 0, 60);
    s.hangulImport = s.hangulImport !== false;
    s.dismissDrmPopup = s.dismissDrmPopup !== false;
    s.autoUpdate = s.autoUpdate === 'test' ? 'test' : s.autoUpdate !== false;
    s.localSuggest = s.localSuggest !== false;
    s.approveJoins = s.approveJoins !== false;
    s.rendererAccessibility = s.rendererAccessibility === true;
    if (typeof s.relay !== 'string') delete s.relay;
    if (typeof s.relayDefault !== 'string') s.relayDefault = DEFAULT_RELAY;
    if (typeof s.relayServer !== 'object' || s.relayServer === null) delete s.relayServer;
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

const settings = loadSettings();
if (settings.disableGpu) app.disableHardwareAcceleration();
// Every mode (host, participant, relay): with renderer accessibility on, the security agent slows the app down.
if (!settings.rendererAccessibility) app.commandLine.appendSwitch('disable-renderer-accessibility');

// ---------------------------------------------------------------- paths

function resourcePath(...p: string[]): string {
  return DEV ? join(app.getAppPath(), '..', ...p) : join(process.resourcesPath, ...p);
}

const editorDir = () => (DEV ? resourcePath('client', 'dist') : resourcePath('editor'));
const joinDir = () => resourcePath('join-page');
const startPage = () => join(app.getAppPath(), 'start', 'start.html');
const sessionsRoot = () => join(app.getPath('userData'), 'sessions');
const recentFile = () => join(app.getPath('userData'), 'recent.json');
/** Display name and author colour used last time (profile.ts). */
const profileFile = () => join(app.getPath('userData'), 'profile.json');
/** The exe participants download from the join page (the portable exe itself). */
const appExe = () => process.env.PORTABLE_EXECUTABLE_FILE ?? (app.isPackaged ? process.execPath : undefined);
/** Folder of the portable exe (updates are saved next to it). */
const appExeDir = () => process.env.PORTABLE_EXECUTABLE_DIR ?? (app.isPackaged ? dirname(process.execPath) : undefined);
/** Forms (양식, forms.ts): <exe folder>\forms on both the host PC and the relay (user decision 2026-12-22). */
const formsDir = () => join(appExeDir() ?? process.cwd(), 'forms');
/** Relay address chosen in the share panel (remembered for the next session). */
const relayAddressFile = () => join(app.getPath('userData'), 'relay.json');
const updateStateFile = () => join(app.getPath('userData'), 'update.json');

// ------------------------------------------------- trust server, updates

// Trust server default baked in at build time (site-defaults.json via scripts/site-defaults.mjs, build-desktop.mjs).
declare const __RHWP_TRUST__: string;
const TRUST: TrustConfig = (() => {
  try {
    const t = JSON.parse(__RHWP_TRUST__) as TrustConfig;
    const updateKeys = Array.isArray(t.updateKeys) ? t.updateKeys.filter((k) => typeof k === 'string') : [];
    return { manifestUrl: typeof t.manifestUrl === 'string' ? t.manifestUrl : '', allowHttp: t.allowHttp === true, updateKeys };
  } catch {
    return { manifestUrl: '', allowHttp: false, updateKeys: [] };
  }
})();

/** Chromium's network stack: Windows certificate store and proxy settings (net.fetch). */
const electronFetch = (url: string, init: { signal: AbortSignal; redirect?: 'error' }) => net.fetch(url, { signal: init.signal, redirect: init.redirect });

/** The relay's model server requests (autocomplete, docs/autocomplete.md): POST with a streamed answer. */
const llmFetch: LlmFetch = (url, init) => net.fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal, redirect: 'error' });

function manifestSource(trust: TrustConfig = TRUST, timeoutMs?: number): ManifestSource {
  const exeDir = appExeDir();
  return new ManifestSource({
    trust,
    fetchText: makeFetchText(electronFetch, timeoutMs),
    cacheDir: join(app.getPath('userData'), 'relay-manifests'),
    folder: exeDir ? join(exeDir, 'manifests') : undefined,
    log: (line) => console.log(`[trust] ${line}`),
  });
}

/** What a new version is checked with (messages): the trust server's hash, plus a signature in builds with update keys. */
const CHECKED_WITH = TRUST.updateKeys?.length ? '해시와 서명으로' : '해시로';
/** Started with Chromium's --ignore-certificate-errors, anybody could answer as the trust server: no updates then. */
const TRUST_USABLE = !!TRUST.updateKeys?.length || !app.commandLine.hasSwitch('ignore-certificate-errors');

let updateSource: ManifestSource | null = null;
function updaterDeps(): UpdaterDeps {
  return {
    current: app.getVersion(),
    exePath: appExe(),
    exeDir: appExeDir(),
    downloadsDir: app.getPath('downloads'),
    stateFile: updateStateFile(),
    source: app.isPackaged && TRUST_USABLE && manifestUrlOf(TRUST, app.getVersion()) ? (updateSource ??= manifestSource()) : null,
    updateKeys: TRUST.updateKeys,
    fetch: (url, init) => electronFetch(url, init) as Promise<StreamResponse>,
    spawn: (cmd, args, opts) => spawn(cmd, args, opts),
  };
}

/** The relay's control origin for a relay address (it serves /relay/app too). */
function relayOriginOf(address: string): string | null {
  const t = parseRelayAddress(address);
  return t ? `http://${t.host}:${t.port}` : null;
}

function prepareFailure(r: Extract<Prepared, { ok: false }>): string {
  switch (r.error) {
    case 'unverifiable':
      return '검증 서버에 연결할 수 없어 새 버전 파일을 확인하지 못했습니다.';
    case 'signature':
      return '새 버전의 서명이 없거나 올바르지 않아 받지 않았습니다. 관리자에게 알려 주세요.';
    case 'hash':
      return '받은 파일이 검증 서버의 해시와 달라 지웠습니다. 관리자에게 알려 주세요.';
    case 'not-writable':
      return '새 버전 파일을 저장할 폴더(프로그램 폴더, 다운로드 폴더)에 쓸 수 없습니다.';
    default:
      return '새 버전 파일을 받지 못했습니다. 잠시 뒤 다시 해 보세요.';
  }
}

/** Offer [새 버전으로 열기]; on yes start it with `args` and quit. False when it did not start. */
async function openNewVersion(r: Extract<Prepared, { ok: true }>, version: string, args: string[]): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: 'rhwp 공동편집',
    message: `새 버전(${version})을 받아 검증했습니다.`,
    detail: [
      `저장한 파일: ${r.path}`,
      r.inDownloads ? '프로그램 폴더에 쓸 수 없어 다운로드 폴더에 저장했습니다. 설정 파일(rhwp-cowork.json)은 원래 폴더에 있습니다.' : '',
      '[새 버전으로 열기]를 누르면 이 프로그램을 닫고 새 버전을 엽니다.',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: ['새 버전으로 열기', '나중에'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) {
    laterVersion = version; // not asked again by the automatic update in this run
    return false;
  }
  return startNewVersion(r.path, args);
}

/** Start the downloaded exe and quit. False (after a message) when it did not start. */
async function startNewVersion(path: string, args: string[]): Promise<boolean> {
  noteTry(updateStateFile());
  if (await launchUpdate(updaterDeps(), path, args, process.pid)) {
    quitting = true;
    cancelDownloads();
    app.exit(0);
    return true;
  }
  await dialog.showMessageBox({ type: 'error', title: 'rhwp 공동편집', message: '새 버전을 열지 못했습니다.', detail: path });
  return false;
}

// Automatic updates (user decision 2026-12-30, docs/relay-server.md 3.7): a newer release on the relay is fetched
// and checked (the trust server's hash list) in the background. It is used when the user agrees, on the start page or
// right before editing starts (updateGate, user decision 2026-12-30), never during a co-editing session, or without a
// question at the next start.

/** A checked newer version next to this exe. */
let ready: { version: string; path: string } | null = null;
/** A newer version on the relay, known before (and while) it is downloaded. */
let found: { version: string; origin: string } | null = null;
/** Resolved once the first look at the relay has said whether there is a newer version. */
let looked: () => void = () => undefined;
const firstLook = new Promise<void>((done) => (looked = done));
/** [다음에 켤 때] or [나중에] was chosen for this version. */
let laterVersion: string | null = null;
let askingUpdate = false;
/** One line about updates in the start page's footer. */
let updateNote = '';
let lastAutoLog = '';

/** The portable exe only: an unpacked exe started directly has no folder of its own to keep a new version in. */
const autoUpdates = () => app.isPackaged && settings.autoUpdate !== false && !!process.env.PORTABLE_EXECUTABLE_FILE && updatesByItself(updaterDeps());
const testUpdates = () => settings.autoUpdate === 'test';

function setUpdateNote(text: string): void {
  updateNote = text;
  if (startWin && !startWin.isDestroyed()) startWin.webContents.send('start:note', text);
}

/** userData\update.log: what the automatic update found, when that changes (versions and reasons only). */
function logUpdate(r: AutoResult): void {
  const line = [r.t, 'version' in r ? r.version : '', 'error' in r ? r.error : ''].filter(Boolean).join(' ');
  if (line === lastAutoLog) return;
  lastAutoLog = line;
  try {
    appendFileSync(join(app.getPath('userData'), 'update.log'), `[${new Date().toISOString()}] ${app.getVersion()}: ${line}\n`);
  } catch {
    /* not important */
  }
}

function watchUpdates(delayMs: number): void {
  if (!autoUpdates()) return;
  setTimeout(() => {
    void (async () => {
      const relay = formsRelay();
      const origin = relay ? relayOriginOf(relay) : null;
      const r = await checkAuto(updaterDeps(), origin, testUpdates(), (version) => {
        found = { version, origin: origin! };
        looked();
      });
      if (r.t !== 'offline' && !worthAsking(r)) found = null;
      looked();
      logUpdate(r);
      if (r.t === 'ready') {
        ready = { version: r.version, path: r.path };
        void offerReadyUpdate();
      } else if (r.t === 'failed' && (r.error === 'signature' || r.error === 'hash')) {
        setUpdateNote(`새 버전(${r.version})을 받지 않았습니다: ${r.error === 'signature' ? '서명을 확인하지 못함' : '파일이 해시와 다름'}. 관리자에게 알려 주세요.`);
      } else if (r.t === 'failed' && r.error === 'not-writable') {
        setUpdateNote(`새 버전(${r.version})이 있지만 프로그램 폴더에 쓸 수 없어 자동으로 받지 못했습니다.`);
      }
      watchUpdates(nextCheckMs(r));
    })().catch(() => {
      looked();
      watchUpdates(60 * 60_000);
    });
  }, delayMs);
}

/** On the start page with nothing going on: no session, no document being opened, no participant window. */
const idle = () => !quitting && !host && !startingHost && !importing && !joining && joinWins.size === 0;

async function offerReadyUpdate(): Promise<void> {
  const r = ready;
  const win = startWin;
  if (!r || r.version === laterVersion || askingUpdate || !win || win.isDestroyed() || !idle()) return;
  askingUpdate = true;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'rhwp 공동편집',
      message: `새 버전(${r.version})이 준비됐습니다.`,
      detail: [
        `지금 버전은 ${app.getVersion()}입니다. 새 버전 파일은 받아서 검증 서버의 ${CHECKED_WITH} 확인했습니다.`,
        '',
        '· 지금 다시 열기: 이 프로그램을 닫고 새 버전을 엽니다. 처음 한 번은 준비에 1분쯤 걸릴 수 있으니 다시 실행하지 말고 기다려 주세요.',
        '· 다음에 켤 때: 지금은 그대로 쓰고, 다음에 프로그램을 켤 때 새 버전으로 열립니다.',
      ].join('\n'),
      buttons: ['지금 다시 열기', '다음에 켤 때'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0 && idle() && (await startNewVersion(r.path, []))) return;
    laterVersion = r.version;
    setUpdateNote(`새 버전(${r.version})은 다음에 켤 때 열립니다.`);
  } finally {
    askingUpdate = false;
  }
}

/** Longest wait for the first look at the relay when somebody starts editing right after the program came up. */
const LOOK_WAIT_MS = 2000;
let gating = false;
/** Somebody is editing here already: nothing asks, and nothing closes this program for an update. */
const editing = () => !!host || startingHost || importing || joinWins.size > 0;

/**
 * Right before editing starts (a document, a blank one, a form, a link): is there a newer version, and does the user
 * want it first? `args` open the same thing in the new version ([]: its start page). False: this program does not go
 * on, because the new version takes over or the question is on the screen already.
 */
async function updateGate(args: string[]): Promise<boolean> {
  if (!autoUpdates() || editing()) return true;
  if (gating) {
    bringToFront(startWin);
    return false; // e.g. a double click
  }
  gating = true;
  try {
    const slow = setTimeout(() => setBusy('새 버전이 있는지 확인하는 중입니다…'), 300);
    await Promise.race([firstLook, new Promise((done) => setTimeout(done, LOOK_WAIT_MS))]);
    clearTimeout(slow);
    if (busyText && !editing()) setBusy(null);
    const f = found;
    if (!f || f.version === laterVersion || askingUpdate) return true;
    askingUpdate = true;
    const box = (o: Electron.MessageBoxOptions) => (startWin && !startWin.isDestroyed() ? dialog.showMessageBox(startWin, o) : dialog.showMessageBox(o));
    const { response } = await box({
      type: 'question',
      title: 'rhwp 공동편집',
      message: `새 버전(${f.version})이 있습니다. 편집을 시작하기 전에 업데이트할까요?`,
      detail: [
        `지금 버전은 ${app.getVersion()}입니다.`,
        '',
        `· 업데이트: 새 버전 파일을 받아 검증 서버의 ${CHECKED_WITH} 확인한 뒤 ${args.length ? '새 버전으로 이어서 엽니다' : '새 버전의 시작 화면을 엽니다. 거기서 다시 골라 주세요'}. 처음 한 번은 1분쯤 걸릴 수 있습니다.`,
        '· 지금 버전으로 편집: 지금은 그대로 쓰고, 다음에 프로그램을 켤 때 새 버전으로 열립니다.',
      ].join('\n'),
      buttons: ['업데이트', '지금 버전으로 편집'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    laterVersion = f.version; // asked once in this run
    if (response !== 0) {
      setUpdateNote(`새 버전(${f.version})은 다음에 켤 때 열립니다.`);
      return true;
    }
    showStart();
    setBusy('새 버전을 받는 중입니다…\n받은 뒤 이 프로그램을 닫고 새 버전을 엽니다.');
    const r = await prepareUpdate(updaterDeps(), f.origin, f.version).finally(() => setBusy(null));
    if (r.ok) return editing() || !(await startNewVersion(r.path, args));
    await box({ type: 'warning', title: 'rhwp 공동편집', message: '업데이트하지 못했습니다. 지금 버전으로 엽니다.', detail: prepareFailure(r) });
    return true;
  } finally {
    askingUpdate = false;
    gating = false;
  }
}

/** Starts that arrive while this one hands over to a new version: the last one's arguments win. */
let handover: { args: string[] } | null = null;

/** At start: a new version downloaded earlier takes over with this start's arguments. True when this program ends. */
async function handOver(args: string[]): Promise<boolean> {
  if (!autoUpdates()) return false;
  // asked with a time limit of its own: a trust server that does not answer must not hold up the start
  const r = await readyUpdate({ ...updaterDeps(), source: manifestSource(TRUST, 3000) }, testUpdates());
  if (!r) return false;
  if (r.stuck) {
    laterVersion = r.version;
    setUpdateNote(`새 버전(${r.version})이 열리지 않아 이 버전으로 열었습니다. 새 버전 파일: ${r.path}`);
    return false;
  }
  // the administrator went back to an older version than the one downloaded: stay on this one
  const relay = formsRelay();
  const origin = relay ? relayOriginOf(relay) : null;
  const rv = origin ? await relayVersionOf(origin, (u, init) => electronFetch(u, init) as Promise<StreamResponse>, 1500) : null;
  if (rv && compareVersions(rv.app, r.version) < 0) return false;
  handover = { args };
  noteTry(updateStateFile());
  // a second start during the notice only adds its arguments; the new version starts when this one is about to end
  await Promise.race([
    dialog.showMessageBox({
      type: 'info',
      title: 'rhwp 공동편집',
      message: `새 버전(${r.version})으로 엽니다.`,
      detail: '처음 한 번은 준비에 1분쯤 걸릴 수 있습니다. 다시 실행하지 않아도 곧 열립니다.',
      buttons: ['확인'],
    }),
    new Promise((done) => setTimeout(done, 4000)),
  ]);
  const last = handover.args;
  handover = null;
  if (!(await launchUpdate(updaterDeps(), r.path, last, process.pid))) {
    laterVersion = r.version;
    setUpdateNote(`새 버전(${r.version})을 열지 못했습니다. 새 버전 파일: ${r.path}`);
    return false;
  }
  quitting = true;
  app.exit(0);
  return true;
}

/** The first start of a version (or one that came from an older file): shortcuts and the file it replaced. */
async function afterUpdate(fromOldVersion: boolean): Promise<void> {
  const exe = appExe();
  const file = updateStateFile();
  const notice = firstRunNotice(file, app.getVersion(), exe);
  confirmStart(file, app.getVersion());
  const s = readState(file);
  const from = s.version === app.getVersion() ? s.from : undefined;
  if (!exe || (!notice && !fromOldVersion)) return;
  let moved = 0;
  if (process.platform === 'win32' && process.env.PORTABLE_EXECUTABLE_FILE) {
    const r = repointShortcuts(shortcutFolders(app.getPath('desktop'), app.getPath('appData')), exe, app.getVersion(), from, {
      read: (p) => shell.readShortcutLink(p),
      update: (p, change) => shell.writeShortcutLink(p, 'update', change),
    });
    moved = r.changed.length;
  }
  if (!notice) return;
  const old = existsSync(notice.previous);
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: 'rhwp 공동편집',
    message: `새 버전(${app.getVersion()})으로 시작했습니다.`,
    detail: [
      moved ? `바로 가기 ${moved}개를 새 파일로 바꿨습니다.` : '',
      `새 파일: ${notice.newFile}`,
      moved ? '' : '따로 만든 바로 가기가 있으면 새 파일로 바꾸세요.',
      old ? `\n이전 버전 파일은 이제 필요 없습니다. 휴지통으로 보낼까요?\n${notice.previous}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: old ? ['휴지통으로 보내기', '그대로 두기'] : ['확인'],
    defaultId: 0,
    cancelId: old ? 1 : 0,
    noLink: true,
  });
  if (!old || response !== 0) return;
  try {
    await shell.trashItem(notice.previous);
  } catch {
    await dialog.showMessageBox({ type: 'warning', title: 'rhwp 공동편집', message: '이전 버전 파일을 휴지통으로 보내지 못했습니다.', detail: `아직 실행 중일 수 있습니다. 나중에 직접 지워 주세요.\n${notice.previous}` });
  }
}

// ---------------------------------------------------------------- recent

interface Recent {
  kind: 'doc' | 'link';
  target: string;
  label: string;
  at: number;
}

function recentList(): Recent[] {
  try {
    return (JSON.parse(readFileSync(recentFile(), 'utf8')) as Recent[]).slice(0, 10);
  } catch {
    return [];
  }
}

function remember(r: Omit<Recent, 'at'>): void {
  const list = recentList().filter((x) => !(x.kind === r.kind && x.target === r.target));
  list.unshift({ ...r, at: Date.now() });
  try {
    writeFileSync(recentFile(), JSON.stringify(list.slice(0, 10)));
  } catch {
    /* not important */
  }
}

// ---------------------------------------------------------- argv parsing

type Launch =
  | { t: 'start' }
  | { t: 'host'; doc: string }
  | { t: 'blank' }
  | { t: 'join'; url: string }
  | { t: 'firewall' }
  | { t: 'hangul-check'; doc: string | null }
  | { t: 'relay'; args: string[] }
  | { t: 'check-trust' };

function launchArgs(argv: string[]): string[] {
  return argv.slice(app.isPackaged ? 1 : 2);
}

function parseLaunch(argv: string[]): Launch {
  const args = launchArgs(argv);
  if (args.includes('--firewall')) return { t: 'firewall' };
  if (args.includes('--relay')) return { t: 'relay', args };
  if (args.includes('--check-trust')) return { t: 'check-trust' };
  const check = args.indexOf('--hangul-check');
  if (check >= 0) {
    const doc = args[check + 1];
    return { t: 'hangul-check', doc: doc && !doc.startsWith('--') ? doc : null };
  }
  if (args.includes('--new')) return { t: 'blank' };
  for (const a of args) {
    if (a.startsWith('--')) continue;
    const url = joinUrlOf(a);
    if (url) return { t: 'join', url };
    const ext = extname(a).toLowerCase();
    if (['.hwp', '.hwpx', '.json', '.cowork', '.coworkx'].includes(ext) && existsSync(a)) return { t: 'host', doc: a };
  }
  return { t: 'start' };
}

// -------------------------------------------------------------- windows

const ICON = nativeImage.createFromPath(join(app.getAppPath(), 'start', 'icon.png'));
let startWin: BrowserWindow | null = null;
let hostWin: BrowserWindow | null = null;
let host: HostSession | null = null;
let tray: Tray | null = null;
let quitting = false;
let closeAsked = false;
/** startHosting is on its way (reading the document, starting the server). */
let startingHost = false;
/** Links whose relay is being asked for its version (relayGate). */
let joining = 0;

function baseWebPreferences() {
  return {
    preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: false,
    devTools: DEV || settings.devTools,
  };
}

/** rhwp-studio's print preview window (print-surface.ts: `print.html` next to the editor page). */
function isPrintPreview(url: string, origin: string | null): boolean {
  try {
    const u = new URL(url);
    return origin !== null && u.origin === origin && u.pathname.endsWith('/print.html') && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/** Keep a window on one origin; everything else is refused (links open nowhere). */
function lockToOrigin(wc: WebContents, origin: string | null): void {
  const allowed = (url: string) => {
    if (url.startsWith('file:') && !origin) return true;
    try {
      return origin !== null && new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  wc.on('will-navigate', (e, url) => {
    if (!allowed(url)) e.preventDefault();
  });
  wc.on('will-redirect', (e, url) => {
    if (!allowed(url)) e.preventDefault();
  });
  // The one window the editor may open: rhwp's print preview (file:print, Ctrl+P) is a same-origin popup
  // of print.html that the editor fills in and prints from. Everything else stays refused.
  wc.setWindowOpenHandler(({ url }) => {
    if (!isPrintPreview(url, origin)) return { action: 'deny' };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1000,
        height: 900,
        icon: ICON,
        autoHideMenuBar: true,
        // webPreferences are inherited from the editor window (sandbox, contextIsolation, no Node)
      },
    };
  });
  wc.on('did-create-window', (child) => lockToOrigin(child.webContents, origin));
  if (!DEV && !settings.devTools) {
    wc.on('before-input-event', (e, input) => {
      // no DevTools shortcuts in release builds (all other keys go to the editor)
      if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toUpperCase() === 'I'))) e.preventDefault();
    });
  }
}

function editorWindow(url: string, title: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title,
    icon: ICON,
    autoHideMenuBar: true,
    show: false,
    webPreferences: baseWebPreferences(),
  });
  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });
  lockToOrigin(win.webContents, new URL(url).origin);
  // Hangul's Alt+Space (고정폭 빈칸) / Ctrl+Alt+Space (묶음 빈칸): Windows would open the window menu,
  // so the key is taken here and handed to the editor page (preload: rhwpCoworkShell.onShellKey).
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.code !== 'Space' || !input.alt || input.shift || input.meta) return;
    e.preventDefault();
    win.webContents.send('shell:key', input.control ? 'ctrl+alt+space' : 'alt+space');
  });
  // That is not enough for Alt+Space: Chromium itself opens the window menu for the WM_SYSCHAR that follows
  // (InputMethodWinBase::OnChar), whatever before-input-event did. While an editor window has the focus the
  // key is registered as a shortcut (RegisterHotKey), so Windows hands it over before it becomes a WM_SYSCHAR.
  win.on('focus', () => holdAltSpace(win));
  win.on('blur', () => releaseAltSpace(win));
  win.on('closed', () => releaseAltSpace(win));
  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
    if (code === -3) return; // aborted (navigation replaced)
    void dialog.showMessageBox(win, {
      type: 'error',
      title: 'rhwp 공동편집',
      message: '호스트에 연결하지 못했습니다.',
      detail: `${failedUrl}\n${desc}\n\n호스트 PC에서 공동편집이 실행 중인지, 같은 네트워크에 있는지, 방화벽이 허용되어 있는지 확인해 주세요.`,
    });
  });
  watchEditorRenderer(win, url);
  void win.loadURL(url);
  return win;
}

/** One line per event in userData\editor.log (reasons and codes only, never document text). */
function logEditor(line: string): void {
  try {
    appendFileSync(join(app.getPath('userData'), 'editor.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* not important */
  }
}

/**
 * A white editor window (user report 2026-12-23, not reproduced): when the page's renderer dies or hangs, the window
 * stayed white without a word (no menu, so no Ctrl+R either). Now the host or participant is asked to load the
 * page again (the session goes on in the host's hub, nothing is lost), and editor.log keeps what happened.
 */
function watchEditorRenderer(win: BrowserWindow, url: string): void {
  let asking = false;
  const offer = async (message: string, other: string): Promise<void> => {
    if (asking || win.isDestroyed()) return;
    asking = true;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'error',
        title: 'rhwp 공동편집',
        message,
        detail: '공동편집 세션은 계속 진행 중입니다. [다시 불러오기]를 누르면 편집 화면을 다시 엽니다(편집한 내용은 호스트에 그대로 있습니다).',
        buttons: ['다시 불러오기', other],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0 || win.isDestroyed()) return;
      logEditor('reload');
      if (win.webContents.getURL()) win.webContents.reload();
      else void win.loadURL(url);
    } finally {
      asking = false;
    }
  };
  win.webContents.on('render-process-gone', (_e, d) => {
    logEditor(`render-process-gone reason=${d.reason} exitCode=${d.exitCode}`);
    if (d.reason !== 'clean-exit') void offer('편집 화면이 멈췄습니다.', '닫기');
  });
  win.on('unresponsive', () => {
    logEditor('unresponsive');
    void offer('편집 화면이 응답하지 않습니다.', '기다리기');
  });
  win.on('responsive', () => logEditor('responsive'));
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code !== -3) logEditor(`did-fail-load code=${code} ${desc}`);
  });
}

let altSpaceOwner: BrowserWindow | null = null;

function holdAltSpace(win: BrowserWindow): void {
  if (process.platform !== 'win32' || altSpaceOwner === win) return;
  if (altSpaceOwner) releaseAltSpace(altSpaceOwner);
  // false when another program holds Alt+Space: before-input-event above still handles the key
  const ok = globalShortcut.register('Alt+Space', () => {
    if (!win.isDestroyed() && win.isFocused()) win.webContents.send('shell:key', 'alt+space');
  });
  if (ok) altSpaceOwner = win;
}

function releaseAltSpace(win: BrowserWindow): void {
  if (altSpaceOwner !== win) return;
  globalShortcut.unregister('Alt+Space');
  altSpaceOwner = null;
}

function showStart(): void {
  if (startWin) {
    startWin.show();
    startWin.focus();
    return;
  }
  startWin = new BrowserWindow({
    width: 900,
    height: 560,
    resizable: false,
    title: 'rhwp 공동편집',
    icon: ICON,
    autoHideMenuBar: true,
    webPreferences: baseWebPreferences(),
  });
  lockToOrigin(startWin.webContents, null);
  startWin.on('closed', () => {
    startWin = null;
  });
  // back on the start page after a session: a new version may be waiting
  startWin.webContents.once('did-finish-load', () => void offerReadyUpdate());
  void startWin.loadFile(startPage());
}

// ------------------------------------------------------------ host mode

async function startHosting(opts: { doc?: string; resumeDir?: string; blankSavePath?: string; form?: { name: string; bytes: Uint8Array } }): Promise<void> {
  if (host) {
    hostWin?.show();
    hostWin?.focus();
    if (opts.doc || opts.blankSavePath) void dialog.showMessageBox({ type: 'info', message: '이미 공동편집을 진행 중입니다. 먼저 세션을 끝내 주세요.' });
    return;
  }
  if (importing) {
    bringToFront(startWin);
    return;
  }
  // blank documents and forms were asked before their file was chosen (startBlank, startFromForm)
  if (!opts.blankSavePath && !(await updateGate(opts.doc ? [opts.doc] : []))) return;
  startingHost = true;
  try {
    await openHost(opts);
  } finally {
    startingHost = false;
  }
}

async function openHost(opts: Parameters<typeof startHosting>[0]): Promise<void> {
  let docBytes: Uint8Array | undefined;
  if (opts.doc) {
    importing = true;
    let taken: Uint8Array | null | undefined;
    try {
      taken = await takeFromHangul(opts.doc);
    } finally {
      importing = false;
    }
    if (taken === null) {
      showStart();
      return;
    }
    docBytes = taken;
  }
  try {
    host = await startHost({
      docPath: opts.doc,
      docBytes,
      resumeDir: opts.resumeDir,
      blank: opts.blankSavePath
        ? { template: opts.form?.bytes ?? BLANK_TEMPLATE, savePath: opts.blankSavePath, ...(opts.form ? { form: opts.form.name } : {}) }
        : undefined,
      sessionsRoot: sessionsRoot(),
      outputDir: settings.outputDir,
      editorDir: editorDir(),
      joinDir: joinDir(),
      appExePath: appExe(),
      port: settings.port,
      tokenTtlMs: settings.inviteMinutes * 60_000,
      maxParticipants: settings.maxParticipants,
      approval: settings.approveJoins,
      hub: { maxHoldMs: settings.maxHoldMinutes * 60_000 },
      hostName: loadProfile(profileFile()).name,
      hostColor: loadProfile(profileFile()).color,
      log: (line) => console.log(`[host] ${line}`),
      appVersion: app.getVersion(),
      relay: startRelay(),
      relaySuggest: settings.relayDefault || undefined,
      onRelay: (state) => hostRelayChanged(state),
      onRelayAddress: (address) => rememberRelay(address),
      local: localDictionary(),
      formsDir: formsDir(),
    });
  } catch (err) {
    host = null;
    await dialog.showMessageBox({ type: 'error', title: 'rhwp 공동편집', message: '공동편집을 시작하지 못했습니다.', detail: String((err as Error).message ?? err) });
    showStart();
    return;
  }
  const name = host.hub.doc.name;
  if (opts.doc) remember({ kind: 'doc', target: opts.doc, label: basename(opts.doc) });
  // the Hangul file "저장" writes (blank and form starts included) is what the host opens next time: on top of the
  // start page's recent documents (user report 2026-12-23: saved files were missing there)
  host.hub.on((e) => {
    if (e.t === 'saved') remember({ kind: 'doc', target: e.path, label: basename(e.path) });
  });
  startWin?.close();
  hostWin = editorWindow(host.hostUrl, `${name} — rhwp 공동편집 (호스트)`);
  // an entry request needs the host's answer: bring it to their attention even from the tray
  host.hub.on((e) => {
    if (e.t !== 'entry' || !e.added || !hostWin || hostWin.isDestroyed()) return;
    if (!hostWin.isVisible()) {
      tray?.displayBalloon({ title: 'rhwp 공동편집', content: `${e.added}님이 입장을 요청했습니다. 편집 창의 공동편집 패널에서 승인하세요.` });
    } else if (!hostWin.isFocused()) {
      hostWin.flashFrame(true);
    }
  });
  hostWin.on('close', (e) => {
    if (quitting || !host) return;
    e.preventDefault();
    void askCloseHost(true);
  });
  watchFirewall(); // LAN participants need an inbound allow rule (firewall.ts)
}

/**
 * The host closes the document (window X, 파일 > 문서 닫기, Ctrl+F4): save or not, end the session and go back
 * to the start page (user decision 2026-12-22); the program ends when the start page is closed. The window's X
 * also offers the tray (the session goes on without the window).
 */
async function askCloseHost(offerTray: boolean): Promise<void> {
  if (!host || !hostWin || closeAsked) return;
  closeAsked = true;
  const dirty = host.hub.dirty;
  const buttons = ['저장하고 종료', '저장하지 않고 종료', ...(offerTray ? ['트레이로 계속 실행'] : []), '취소'];
  let response: number;
  try {
    ({ response } = await dialog.showMessageBox(hostWin, {
      type: 'question',
      title: 'rhwp 공동편집',
      message: dirty ? '저장하지 않은 편집이 있습니다. 공동편집을 끝내고 처음 화면으로 돌아갑니다.' : '공동편집을 끝내고 처음 화면으로 돌아갑니다.',
      detail: [
        '세션을 끝내면 모든 참여자의 연결이 끊어집니다.',
        `· 저장하고 종료: ${host.hub.store.meta.workFile ?? '원본 옆의 _공동편집.hwpx 파일'}에 저장합니다(원본은 바꾸지 않음).`,
        '· 저장하지 않고 종료: 저장하지 않은 편집을 버립니다. 복구할 수 없습니다.',
        ...(offerTray ? ['· 트레이로 계속 실행: 창만 닫고 다른 사람들은 계속 편집할 수 있습니다.'] : []),
      ].join('\n'),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    }));
  } finally {
    closeAsked = false;
  }
  if (response === 0) await endHosting(true);
  else if (response === 1) await endHosting(false);
  else if (offerTray && response === 2) toTray();
}

// --------------------------------------------- DRM documents via Hangul

let importing = false;
let busyText: string | null = null;

/** The start page shows `text` over its buttons while a long step runs (null: done). */
function setBusy(text: string | null): void {
  busyText = text;
  if (startWin && !startWin.isDestroyed()) startWin.webContents.send('start:busy', text);
}

function bringToFront(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  // Hangul was in front: Windows lets a background process take the foreground only this way
  win.setAlwaysOnTop(true);
  win.show();
  win.focus();
  win.setAlwaysOnTop(false);
}

/**
 * A DRM-encrypted .hwp/.hwpx (this process reads ciphertext): offer to take it from the Hangul program
 * (hangul-import.ts). Returns the document, null when the user cancelled or it failed (the user has been
 * told), undefined when the import does not apply (not Windows, turned off, a readable file).
 */
function hangulOpts() {
  return { dismissPopup: settings.dismissDrmPopup ? KNOWN_DRM_POPUP : null };
}

async function takeFromHangul(doc: string): Promise<Uint8Array | null | undefined> {
  if (process.platform !== 'win32' || !settings.hangulImport || !needsHangulImport(doc)) return undefined;
  showStart();
  const box = async (o: Parameters<typeof dialog.showMessageBox>[0]) =>
    startWin && !startWin.isDestroyed() ? dialog.showMessageBox(startWin, o) : dialog.showMessageBox(o);
  const { response } = await box({
    type: 'question',
    title: 'rhwp 공동편집',
    message: '보안(DRM)이 적용된 문서입니다.',
    detail: [
      basename(doc),
      '',
      '이 프로그램은 암호화된 파일을 직접 읽을 수 없습니다. 이 PC의 한글 프로그램으로 문서를 열어 내용을 가져올 수 있습니다.',
      '',
      '· 한글 창이 열렸다가 가져온 뒤 닫힙니다. 한글에 이미 열려 있던 문서는 그대로 둡니다.',
      '· 가져오는 동안 뜨는 보안 프로그램의 "사용할 수 없는 기능" 알림 창(보안 프로그램 오류로 확인됨)은 자동으로 닫습니다. 그 밖의 확인 창·암호 입력 창이 뜨면 직접 확인해 주세요.',
      '· 원본 파일은 바뀌지 않습니다. 저장하면 같은 폴더의 _공동편집.hwpx 파일에 씁니다.',
    ].join('\n'),
    buttons: ['한글로 열어 가져오기', '취소'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return null;
  setBusy('한글에서 문서를 가져오는 중입니다…\n한글이나 보안 프로그램의 확인 창이 뜨면 직접 확인해 주세요.');
  let r: HangulImportResult;
  try {
    r = await importViaHangul(doc, hangulOpts());
  } finally {
    setBusy(null);
  }
  bringToFront(startWin);
  const leftOpen = leftOpenReason(r.out);
  if (r.bytes && leftOpen) {
    await box({
      type: 'warning',
      title: 'rhwp 공동편집',
      message: '문서는 가져왔지만 한글에 연 문서를 닫지 못했습니다.',
      detail: `${leftOpen}.\n한글에서 그 문서를 저장하지 말고 닫아 주세요(원본은 바뀌지 않습니다).\n\n진행 기록:\n${stepReport(r.out).join('\n')}`,
    });
  }
  if (r.bytes) return r.bytes;
  await box({
    type: 'error',
    title: 'rhwp 공동편집',
    message: '한글에서 문서를 가져오지 못했습니다.',
    detail: `${r.error ?? ''}\n\n진행 기록:\n${stepReport(r.out).join('\n') || '(없음)'}\n\n보안 문서를 가져올 수 없으면 [빈 문서로 시작]을 이용하세요.`,
  });
  return null;
}

/** `--hangul-check <문서>`: the import step by step, as a report with numbers and flags only (no document text). */
async function hangulCheck(doc: string | null): Promise<number> {
  const title = 'rhwp 공동편집 — 한글 가져오기 점검';
  if (!doc || !existsSync(doc)) {
    await dialog.showMessageBox({ type: 'info', title, message: '사용법: rhwp-cowork.exe --hangul-check <문서.hwp>' });
    return 2;
  }
  const head = readHead(doc);
  const kind = head && head.length ? headKind(head) : null;
  const lines = [
    `rhwp-cowork ${app.getVersion()} / Windows ${process.getSystemVersion()}`,
    `파일: ${basename(doc)}`,
    `이 프로그램이 받은 파일 머리: ${head ? hexHead(head) : '(읽지 못함)'} → ${kind === 'other' ? '암호화(DRM)로 보임' : kind ? `${kind} 문서(직접 열 수 있음)` : '-'}`,
  ];
  let ok = false;
  if (process.platform !== 'win32') {
    lines.push('', '결과: Windows에서만 점검할 수 있습니다.');
  } else {
    const r = await importViaHangul(doc, hangulOpts());
    ok = r.bytes !== null;
    lines.push('', '진행 기록:', ...stepReport(r.out), '');
    const leftOpen = leftOpenReason(r.out);
    if (leftOpen) lines.push(`한글에 연 문서를 닫지 못함: ${leftOpen}`);
    lines.push(r.bytes ? `결과: 성공 — HWP ${r.bytes.length.toLocaleString('ko-KR')}바이트, 머리 ${hexHead(r.bytes)}` : `결과: 실패 — ${r.error}`);
  }
  const { response } = await dialog.showMessageBox({
    type: ok ? 'info' : 'warning',
    title,
    message: ok ? '한글에서 문서를 가져올 수 있습니다.' : '한글에서 문서를 가져오지 못했습니다.',
    detail: lines.join('\n'),
    buttons: ['보고서 복사', '닫기'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) clipboard.writeText(lines.join('\n'));
  return ok ? 0 : 1;
}

function toTray(): void {
  if (!hostWin || !host) return;
  hostWin.hide();
  if (!tray) {
    tray = new Tray(ICON.isEmpty() ? nativeImage.createEmpty() : ICON.resize({ width: 16, height: 16 }));
    tray.setToolTip(`rhwp 공동편집 — ${host.hub.doc.name}`);
    tray.on('click', () => hostWin?.show());
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '편집 창 열기', click: () => hostWin?.show() },
        { label: '초대 링크 복사(같은 망)', click: () => host && clipboard.writeText(host.inviteUrl()) },
        {
          label: '중계 링크 복사(다른 망)',
          click: () => {
            const url = host?.relay.state().url;
            if (typeof url === 'string') clipboard.writeText(url);
            else void dialog.showMessageBox({ type: 'info', title: 'rhwp 공동편집', message: '중계 서버에 연결되어 있지 않습니다.', detail: '공유 패널의 "다른 망(중계 서버)"에서 연결하세요.' });
          },
        },
        { type: 'separator' },
        { label: '세션 종료(저장)', click: () => void endHosting(true) },
      ]),
    );
  }
}

/** `save: false` discards the edits that were not saved (the session record is deleted too). */
async function endHosting(save: boolean): Promise<void> {
  const h = host;
  if (!h) return;
  let result: { path?: string; error?: string } = {};
  try {
    result = await h.hub.end({ save });
  } catch (err) {
    result = { error: (err as Error).message };
  }
  await h.close();
  host = null;
  stopFirewall();
  tray?.destroy();
  tray = null;
  const win = hostWin;
  hostWin = null;
  await dialog.showMessageBox({
    type: result.error ? 'warning' : 'info',
    title: 'rhwp 공동편집',
    message: result.error ? '세션을 끝냈지만 저장에 실패했습니다.' : '공동편집을 끝냈습니다.',
    detail: [
      result.path ? `저장한 한글 파일: ${result.path}` : '',
      save ? '' : '저장하지 않고 끝냈습니다.',
      result.error ? `${result.error}\n\n이전 세션 복구로 다시 열 수 있습니다.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  });
  // The editor window goes last: until the start page (or the new version) is up, it keeps the program from
  // quitting (window-all-closed). A pending update is offered while it is still there.
  win?.hide();
  if (result.path) shell.showItemInFolder(result.path);
  if (pendingUpdate) {
    const u = pendingUpdate;
    pendingUpdate = null;
    if (await updateNow(u.origin, u.version, [])) return;
  }
  showStart();
  win?.destroy();
}

// ------------------------------------------------- word dictionary (host)

/** The host PC's word dictionary (docs/autocomplete.md 9), opened once; null when off or unusable. */
let dictionary: LocalSuggest | null | undefined;
function localDictionary(): LocalSuggest | null {
  if (dictionary !== undefined) return dictionary;
  dictionary = settings.localSuggest ? LocalSuggest.open(join(app.getPath('userData'), 'autocomplete-local.sqlite'), { log: (l) => console.log(`[dictionary] ${l}`) }) : null;
  if (dictionary) app.on('will-quit', () => dictionary?.close());
  return dictionary;
}

// ------------------------------------------------------- relay (host)

let pendingUpdate: { origin: string; version: string } | null = null;
const askedRelayVersions = new Set<string>();

/** The relay chosen in the share panel: an address, null after [끊기], undefined when never chosen. */
function rememberedRelay(): string | null | undefined {
  try {
    const v = (JSON.parse(readFileSync(relayAddressFile(), 'utf8')) as { address?: unknown }).address;
    return typeof v === 'string' ? v || null : undefined;
  } catch {
    return undefined;
  }
}

/** The relay a new host session connects to: the share panel's last choice ([끊기] sticks), else rhwp-cowork.json "relay". */
function startRelay(): string | undefined {
  const r = rememberedRelay();
  return r === undefined ? settings.relay : r ?? undefined;
}

function rememberRelay(address: string | null): void {
  try {
    writeFileSync(relayAddressFile(), JSON.stringify({ address: address ?? '' }));
  } catch {
    /* not important */
  }
}

/** Download and check `version`, then offer to open it. False when nothing was started. */
async function updateNow(origin: string, version: string, args: string[]): Promise<boolean> {
  const r = await prepareUpdate(updaterDeps(), origin, version);
  if (!r.ok) {
    await dialog.showMessageBox({ type: 'warning', title: 'rhwp 공동편집', message: '업데이트하지 못했습니다.', detail: prepareFailure(r) });
    return false;
  }
  return openNewVersion(r, version, args);
}

/** The relay refused this host's version: offer an update (older) or explain (newer). */
function hostRelayChanged(state: RelayState): void {
  if (state.status !== 'refused' || state.reason !== 'version' || !state.relay || askedRelayVersions.has(state.relay)) return;
  askedRelayVersions.add(state.relay);
  void askHostUpdate(state.address, state.relay);
}

async function askHostUpdate(address: string, relayVersion: string): Promise<void> {
  const current = app.getVersion();
  const parent = hostWin && !hostWin.isDestroyed() ? hostWin : undefined;
  const show = (o: Electron.MessageBoxOptions) => (parent ? dialog.showMessageBox(parent, o) : dialog.showMessageBox(o));
  const p2p = '같은 망 참여자는 직접 연결(초대 링크)로 계속 참여할 수 있습니다.';
  if (compareWithRelay(current, relayVersion) === 'newer') {
    await show({ type: 'info', title: 'rhwp 공동편집', message: `중계 서버(${relayVersion})가 이 프로그램(${current})보다 낮은 버전입니다.`, detail: `중계 서버 관리자에게 업데이트를 요청하세요. ${p2p}` });
    return;
  }
  const origin = relayOriginOf(address);
  if (!settings.autoUpdate || !origin) {
    await show({ type: 'info', title: 'rhwp 공동편집', message: `중계 서버와 버전이 다릅니다(이 PC ${current}, 중계 서버 ${relayVersion}).`, detail: `관리자에게 새 버전을 받으세요. ${p2p}` });
    return;
  }
  if (isSkipped(updaterDeps(), relayVersion)) return;
  const { response } = await show({
    type: 'question',
    title: 'rhwp 공동편집',
    message: `중계 서버에 새 버전(${relayVersion})이 있습니다.`,
    detail: `이 프로그램(${current})은 중계 서버와 버전이 달라 다른 망 참여자를 받을 수 없습니다. ${p2p}\n업데이트하면 새 버전 파일을 받아 검증한 뒤 새 버전으로 엽니다.`,
    buttons: ['저장하고 지금 업데이트', '세션이 끝나면 업데이트', '건너뛰기'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 2) return skip(updaterDeps(), relayVersion);
  if (response === 1) {
    pendingUpdate = { origin, version: relayVersion };
    return;
  }
  // download and check first: the session ends only when the new version is ready
  const r = await prepareUpdate(updaterDeps(), origin, relayVersion);
  if (!r.ok) {
    await show({
      type: 'warning',
      title: 'rhwp 공동편집',
      message: '업데이트하지 못했습니다.',
      detail: `${prepareFailure(r)}\n세션은 그대로입니다. ${p2p}`,
    });
    return;
  }
  pendingUpdate = { origin, version: relayVersion };
  await endHosting(true);
}

/**
 * Where a session started from a blank document is saved (HWPX, like every saved document).
 * Existing files are never chosen: nothing is overwritten.
 */
async function chooseBlankSavePath(form?: string): Promise<string | null> {
  const day = new Date();
  const ymd = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
  const dir = settings.outputDir ?? app.getPath('documents');
  const stem = form ?? '공동편집 문서';
  let suggestion = join(dir, `${stem}_${ymd}.hwpx`);
  for (let i = 2; existsSync(suggestion); i++) suggestion = join(dir, `${stem}_${ymd} (${i}).hwpx`);
  for (;;) {
    const parent = startWin && !startWin.isDestroyed() ? startWin : undefined;
    const options: SaveDialogOptions = {
      title: form ? `양식으로 시작(${form}) — 저장할 위치와 이름` : '빈 문서로 시작 — 저장할 위치와 이름',
      defaultPath: suggestion,
      buttonLabel: '시작',
      filters: [{ name: '한글 문서(HWPX)', extensions: ['hwpx'] }],
      properties: ['showOverwriteConfirmation'],
    };
    const r = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (r.canceled || !r.filePath) return null;
    const ext = extname(r.filePath).toLowerCase();
    const path = ext === '.hwpx' ? r.filePath : ext === '.hwp' ? `${r.filePath.slice(0, -4)}.hwpx` : `${r.filePath}.hwpx`;
    if (!existsSync(path)) return path;
    await dialog.showMessageBox({
      type: 'warning',
      title: 'rhwp 공동편집',
      message: '이미 있는 파일은 덮어쓰지 않습니다.',
      detail: `${basename(path)}\n다른 이름을 골라 주세요.`,
    });
    suggestion = path;
  }
}

async function startBlank(): Promise<boolean> {
  if (!host && !(await updateGate(['--new']))) return true;
  const path = await chooseBlankSavePath();
  if (!path) return false;
  void startHosting({ blankSavePath: path });
  return true;
}

// ------------------------------------------------------------------ forms

/** "양식으로 시작": a new document from this PC's form `id`, saved where the host chooses (like a blank one). */
async function startFromForm(id: unknown): Promise<boolean> {
  const form = readForm(formsDir(), id);
  if (!form) {
    await dialog.showMessageBox({ type: 'warning', title: 'rhwp 공동편집', message: '양식을 읽지 못했습니다.', detail: '양식 파일이 없거나 손상되었습니다. 양식 목록을 다시 열어 보세요.' });
    return false;
  }
  if (!host && !(await updateGate([]))) return true;
  const path = await chooseBlankSavePath(form.name);
  if (!path) return false;
  void startHosting({ blankSavePath: path, form: { name: form.name, bytes: form.bytes } });
  return true;
}

/** The relay forms come from: the share panel's last relay, else rhwp-cowork.json "relay", else the default. */
function formsRelay(): string | null {
  return startRelay() ?? (settings.relayDefault || null);
}

const RELAY_FORMS_TIMEOUT_MS = 15_000;

/** The relay's forms (download only, user decision 2026-12-22). */
async function relayForms(): Promise<{ ok: true; relay: string; forms: FormInfo[] } | { ok: false; relay: string | null; error: string }> {
  const relay = formsRelay();
  const origin = relay ? relayOriginOf(relay) : null;
  if (!relay || !origin) return { ok: false, relay, error: '중계 서버 주소가 없습니다. 공동편집 패널에서 중계 서버에 한 번 연결해 두세요.' };
  try {
    const res = await electronFetch(`${origin}/relay/forms`, { signal: AbortSignal.timeout(RELAY_FORMS_TIMEOUT_MS), redirect: 'error' });
    if (res.status === 403) return { ok: false, relay, error: '이 PC는 중계 서버의 양식을 받을 수 없습니다(허용된 호스트 주소가 아님).' };
    if (!res.ok) return { ok: false, relay, error: `중계 서버가 양식 목록을 주지 않았습니다(${res.status}). 중계 서버 버전을 확인하세요.` };
    const body = (await res.json()) as { forms?: unknown };
    const forms = (Array.isArray(body.forms) ? body.forms : []).filter(
      (f): f is FormInfo => !!f && typeof f.id === 'string' && typeof f.name === 'string' && typeof f.size === 'number' && typeof f.createdAt === 'number',
    );
    return { ok: true, relay, forms };
  } catch (err) {
    return { ok: false, relay, error: `중계 서버(${relay})에 연결하지 못했습니다: ${(err as Error).message}` };
  }
}

/** Take form `id` from the relay into this PC's forms folder (checked like every form file). */
async function takeRelayForm(id: unknown): Promise<{ ok: boolean; error?: string; id?: string }> {
  const relay = formsRelay();
  const origin = relay ? relayOriginOf(relay) : null;
  if (!origin || typeof id !== 'string' || id.length > 64) return { ok: false, error: '중계 서버 주소가 없습니다.' };
  let text: string;
  try {
    const res = await electronFetch(`${origin}/relay/forms/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(5 * 60_000), redirect: 'error' });
    if (!res.ok) return { ok: false, error: `중계 서버가 양식을 주지 않았습니다(${res.status}).` };
    text = await res.text();
  } catch (err) {
    return { ok: false, error: `양식을 받지 못했습니다: ${(err as Error).message}` };
  }
  const form = parseForm(text);
  if (!form) return { ok: false, error: '받은 양식이 올바르지 않습니다(크기나 해시가 맞지 않음).' };
  let r = saveForm(formsDir(), form.name, form.bytes, { createdAt: form.createdAt });
  if (!r.ok && r.reason === 'exists') {
    const parent = startWin && !startWin.isDestroyed() ? startWin : undefined;
    const o: Electron.MessageBoxOptions = { type: 'question', title: 'rhwp 공동편집', message: `이 PC에 같은 이름의 양식(${form.name})이 있습니다. 중계 서버의 것으로 바꿀까요?`, buttons: ['바꾸기', '취소'], defaultId: 0, cancelId: 1 };
    const { response } = parent ? await dialog.showMessageBox(parent, o) : await dialog.showMessageBox(o);
    if (response !== 0) return { ok: false };
    r = saveForm(formsDir(), form.name, form.bytes, { createdAt: form.createdAt, replace: true });
  }
  if (!r.ok) return { ok: false, error: r.reason === 'write' ? `양식 폴더(${formsDir()})에 쓰지 못했습니다: ${r.error ?? ''}` : '양식을 저장하지 못했습니다.' };
  return { ok: true, id: r.id };
}

// ------------------------------------------------------ participant mode

/** Links whose "could not check for updates" warning was accepted in this run. */
const approvedLinks = new Set<string>();

/**
 * Before opening a relay link: the relay serves its own version's editor, so this program should be the
 * same version. Older: update (download, check, open the new version); newer: ask for a relay update.
 * Direct links (no /relay/version) pass as before.
 */
async function relayGate(url: string): Promise<boolean> {
  if (approvedLinks.has(url)) return true;
  const origin = new URL(url).origin;
  const rv = await relayVersionOf(origin, (u, init) => electronFetch(u, init) as Promise<StreamResponse>);
  if (!rv) return updateGate([url]); // a direct link: any version may join, but a newer one is offered first
  const current = app.getVersion();
  const cmp = compareWithRelay(current, rv.app);
  if (cmp === 'same') return true;
  if (cmp === 'newer') {
    await dialog.showMessageBox({
      type: 'info',
      title: 'rhwp 공동편집',
      message: `중계 서버(${rv.app})가 이 프로그램(${current})보다 낮은 버전입니다.`,
      detail: '관리자에게 중계 서버 업데이트를 요청하거나, 브라우저(Chrome·Edge)로 참여하세요.',
    });
    return false;
  }
  if (!settings.autoUpdate) {
    await dialog.showMessageBox({ type: 'info', title: 'rhwp 공동편집', message: `중계 서버와 버전이 다릅니다(이 PC ${current}, 중계 서버 ${rv.app}).`, detail: '관리자에게 새 버전을 받거나, 브라우저로 참여하세요.' });
    return false;
  }
  // fetched already by the automatic update: only [새 버전으로 열기] is left to ask
  const have = await readyUpdate(updaterDeps(), true);
  if (have?.version !== rv.app) {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      title: 'rhwp 공동편집',
      message: `중계 서버와 버전이 다릅니다(이 PC ${current}, 중계 서버 ${rv.app}).`,
      detail: `업데이트해야 참여할 수 있습니다. 지금 업데이트할까요?\n새 버전 파일을 받아 검증 서버의 ${CHECKED_WITH} 확인한 뒤 새 버전으로 엽니다.`,
      buttons: ['업데이트', '취소'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return false;
  }
  const r: Prepared = rv.exe ? await prepareUpdate(updaterDeps(), origin, rv.app) : { ok: false, error: 'unverifiable' };
  if (r.ok) {
    await openNewVersion(r, rv.app, [url]);
    return false;
  }
  if (r.error === 'unverifiable' || r.error === 'signature') {
    const warn = await dialog.showMessageBox({
      type: 'warning',
      title: 'rhwp 공동편집',
      message: r.error === 'signature' ? '새 버전의 서명을 확인하지 못해 업데이트하지 않았습니다. 관리자에게 알려 주세요.' : '검증 서버에 연결할 수 없어 업데이트를 확인하지 못했습니다.',
      detail: '지금 버전으로 그대로 접속할까요? 편집기는 중계 서버의 것을 쓰므로 편집은 그대로 됩니다. 확인하지 못한 새 버전 파일은 설치하지 않습니다.',
      buttons: ['그대로 접속', '취소'],
      defaultId: 1,
      cancelId: 1,
    });
    if (warn.response !== 0) return false;
    approvedLinks.add(url);
    return true;
  }
  await dialog.showMessageBox({ type: 'warning', title: 'rhwp 공동편집', message: '업데이트하지 못했습니다.', detail: prepareFailure(r) });
  return false;
}

function joinSession(url: string): void {
  joining++;
  void relayGate(url)
    .finally(() => joining--)
    .then((go) => {
      if (go) openJoin(url);
      else if (!BrowserWindow.getAllWindows().length) showStart();
    });
}

/** Participant editor windows (파일 > 문서 닫기 closes them). */
const joinWins = new Set<BrowserWindow>();

function openJoin(url: string): void {
  remember({ kind: 'link', target: url, label: new URL(url).host });
  startWin?.close();
  const win = editorWindow(url, 'rhwp 공동편집');
  joinWins.add(win);
  win.on('closed', () => {
    joinWins.delete(win);
    if (!BrowserWindow.getAllWindows().length) showStart();
  });
}

// ---------------------------------------------------------- firewall

// Windows Firewall and the direct link (user request 2026-12-23, firewall.ts): checked when hosting starts and
// every minute while it is in the way; the host gets a dialog once per hosting session and the share panel keeps
// a warning with [허용 설정] until the check passes. The rule is for process.execPath, the unpacked exe that
// listens (not the portable launcher); every version is unpacked to the same folder (nsis/portable.nsi), so it is
// given once.

const FIREWALL_TITLE = 'rhwp 공동편집 — 방화벽';
let firewall: FirewallInfo | null = null;
let firewallTimer: ReturnType<typeof setInterval> | null = null;
/** Hosting sessions: a check that ends after its session is dropped. */
let firewallRun = 0;
let firewallFixing: Promise<{ ok: boolean; text: string; info: FirewallInfo | null }> | null = null;

function linkAddress(h: HostSession): string | null {
  try {
    return new URL(h.inviteUrl()).hostname.replace(/^\[|\]$/g, '') || null;
  } catch {
    return null;
  }
}

/** Checks now and tells the host window; null when hosting ended meanwhile. */
async function checkFirewallNow(): Promise<FirewallState | null> {
  const h = host;
  if (!h || process.platform !== 'win32') return null;
  const run = firewallRun;
  const report = await checkFirewall({ exe: process.execPath, address: linkAddress(h) });
  if (run !== firewallRun || host !== h) return null;
  const state = firewallVerdict(report, h.port);
  firewall = firewallInfo(state);
  if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('firewall:state', firewall);
  if (state === 'ok' && firewallTimer) {
    clearInterval(firewallTimer);
    firewallTimer = null;
  }
  return state;
}

function watchFirewall(): void {
  stopFirewall();
  if (process.platform !== 'win32') return;
  const run = firewallRun;
  void (async () => {
    let state = await checkFirewallNow();
    // no rule yet: Windows may be asking about this program right now (its first listen); give that time
    if (state === 'missing' || state === 'public') {
      await new Promise((r) => setTimeout(r, 30_000));
      if (run !== firewallRun) return;
      state = await checkFirewallNow();
    }
    // rules that cannot be read: the share panel's note only
    if (run !== firewallRun || !state || state === 'ok' || state === 'unknown') return;
    firewallTimer = setInterval(() => void checkFirewallNow(), 60_000);
    await askFirewall(state);
  })();
}

function stopFirewall(): void {
  firewallRun++;
  if (firewallTimer) clearInterval(firewallTimer);
  firewallTimer = null;
  firewall = null;
}

async function askFirewall(state: FirewallState): Promise<void> {
  const win = hostWin;
  if (!win || win.isDestroyed()) return;
  const { message, detail } = firewallDialog(state);
  const buttons = firewallInfo(state).canFix ? ['허용 설정', '안내 복사', '나중에'] : ['안내 복사', '닫기'];
  const { response } = await dialog.showMessageBox(win, { type: 'warning', title: FIREWALL_TITLE, message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true });
  if (buttons[response] === '안내 복사') {
    copyFirewallGuide();
  } else if (buttons[response] === '허용 설정') {
    const r = await fixFirewallNow();
    if (hostWin && !hostWin.isDestroyed()) await dialog.showMessageBox(hostWin, { type: r.ok ? 'info' : 'warning', title: FIREWALL_TITLE, message: r.text });
  }
}

/** [허용 설정] (the dialog or the share panel): the fix with UAC, then a check. */
function fixFirewallNow(): Promise<{ ok: boolean; text: string; info: FirewallInfo | null }> {
  firewallFixing ??= (async () => {
    try {
      const result = await fixFirewall(process.execPath);
      const state = result === 'ok' ? await checkFirewallNow() : null;
      return { ...fixMessage(result, state), info: firewall };
    } finally {
      firewallFixing = null;
    }
  })();
  return firewallFixing;
}

/** [안내 복사]: the exe path, the port and the commands for IT staff. */
function copyFirewallGuide(): boolean {
  if (!host) return false;
  clipboard.writeText(firewallGuide(process.execPath, host.port, firewall?.state ?? 'unknown'));
  return true;
}

/** `--firewall`: the rule of [허용 설정] for the exe this user runs (asks for administrator approval). */
async function addFirewallRule(): Promise<number> {
  if (process.platform !== 'win32') return 2;
  const r = await fixFirewall(process.execPath);
  await dialog.showMessageBox({
    type: r === 'ok' ? 'info' : 'warning',
    title: FIREWALL_TITLE,
    message: r === 'ok' ? '방화벽 허용 규칙(rhwp-cowork)을 넣었습니다.' : r === 'cancelled' ? '방화벽 허용을 취소했습니다.' : '방화벽 허용 규칙을 넣지 못했습니다.',
    detail: `프로그램: ${process.execPath}\n이 사용자 계정으로 실행할 때 쓰는 파일입니다. 새 버전도 같은 자리에 풀리므로 한 번 허용하면 됩니다.`,
  });
  return r === 'ok' ? 0 : 1;
}

// ----------------------------------------------------------------- IPC

function fromStartPage(e: IpcMainInvokeEvent): boolean {
  return e.senderFrame?.url.startsWith('file:') === true && startWin?.webContents === e.sender;
}

function fromEditor(e: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(e.sender);
}

function registerIpc(): void {
  ipcMain.handle('start:state', (e) => {
    if (!fromStartPage(e)) return null;
    return {
      version: app.getVersion(),
      busy: busyText,
      note: updateNote,
      // a document that is gone (moved, deleted) cannot be opened from the list
      recent: recentList().filter((r) => r.kind !== 'doc' || existsSync(r.target)),
      recover: DocStore.list(sessionsRoot())
        .filter((m) => !m.endedAt)
        .slice(0, 5)
        .map((m) => ({ id: m.id, name: m.doc.name, createdAt: m.createdAt })),
    };
  });
  ipcMain.handle('start:open', async (e) => {
    if (!fromStartPage(e)) return false;
    const r = await dialog.showOpenDialog(startWin!, {
      title: '공동편집할 문서 열기',
      filters: [
        { name: '한글 문서', extensions: ['hwp', 'hwpx'] },
        { name: '공동편집 저장 파일(0.4.x 이하 버전)', extensions: ['json', 'cowork', 'coworkx'] },
      ],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return false;
    void startHosting({ doc: r.filePaths[0] });
    return true;
  });
  ipcMain.handle('start:blank', (e) => {
    if (!fromStartPage(e)) return false;
    return startBlank();
  });
  ipcMain.handle('start:forms', (e) => (fromStartPage(e) ? { dir: formsDir(), forms: listForms(formsDir()) } : null));
  ipcMain.handle('start:form', (e, id: unknown) => (fromStartPage(e) ? startFromForm(id) : false));
  ipcMain.handle('start:relay-forms', (e) => (fromStartPage(e) ? relayForms() : null));
  ipcMain.handle('start:relay-form', (e, id: unknown) => (fromStartPage(e) ? takeRelayForm(id) : { ok: false }));
  ipcMain.handle('start:forms-folder', (e) => {
    if (!fromStartPage(e)) return false;
    try {
      mkdirSync(formsDir(), { recursive: true });
    } catch {
      /* shown as not found below */
    }
    void shell.openPath(formsDir());
    return true;
  });
  ipcMain.handle('start:host', (e, doc: unknown) => {
    if (!fromStartPage(e) || typeof doc !== 'string' || !existsSync(doc)) return false;
    void startHosting({ doc });
    return true;
  });
  ipcMain.handle('start:resume', (e, id: unknown) => {
    if (!fromStartPage(e) || typeof id !== 'string' || !/^[\w-]+$/.test(id)) return false;
    const dir = join(sessionsRoot(), id);
    if (!existsSync(join(dir, 'meta.json'))) return false;
    void startHosting({ resumeDir: dir });
    return true;
  });
  ipcMain.handle('start:join', (e, link: unknown) => {
    if (!fromStartPage(e) || typeof link !== 'string') return false;
    const url = joinUrlOf(link);
    if (!url) return false;
    joinSession(url);
    return true;
  });
  // 파일 > 문서 닫기 (Ctrl+F4): the host is asked as for the window's X; a participant's window just closes
  ipcMain.handle('shell:close-doc', (e) => {
    const win = fromEditor(e);
    if (win && win === hostWin) void askCloseHost(false);
    else if (win && joinWins.has(win)) win.close();
    else return false;
    return true;
  });
  ipcMain.handle('shell:title', (e, title: unknown) => {
    const win = fromEditor(e);
    if (win && typeof title === 'string') win.setTitle(title.slice(0, 200));
  });
  // installed fonts for the editor (fonts.ts): the list, and the faces of that list by number
  const fontId = (id: unknown) => (typeof id === 'number' && Number.isInteger(id) && id >= 0 ? id : -1);
  // name and colour of this PC, for the join page and the editor (any host)
  ipcMain.handle('profile:get', (e) => (fromEditor(e) && !fromStartPage(e) ? loadProfile(profileFile()) : {}));
  ipcMain.handle('profile:set', (e, change: unknown) => (fromEditor(e) && !fromStartPage(e) ? saveProfile(profileFile(), change) : {}));
  ipcMain.handle('fonts:list', (e) => (fromEditor(e) && !fromStartPage(e) ? listFonts() : []));
  ipcMain.handle('fonts:names', (e, id: unknown) => (fromEditor(e) && !fromStartPage(e) ? fontNames(fontId(id)) : null));
  ipcMain.handle('fonts:file', (e, id: unknown) => (fromEditor(e) && !fromStartPage(e) ? fontFile(fontId(id)) : null));
  // the Windows Firewall warning in the host's share panel (firewall.ts): the host window only
  const fromHostWin = (e: IpcMainInvokeEvent) => hostWin !== null && fromEditor(e) === hostWin;
  ipcMain.handle('firewall:state', (e) => (fromHostWin(e) ? firewall : null));
  ipcMain.handle('firewall:fix', (e) => (fromHostWin(e) ? fixFirewallNow() : null));
  ipcMain.handle('firewall:copy-guide', (e) => (fromHostWin(e) ? copyFirewallGuide() : false));
}

// ------------------------------------------------------------------ boot

// ------------------------------------------------------ relay server mode

const RELAY_TITLE = 'rhwp 공동편집 중계 서버';
/** The relay's log file once known (the default place until then); relayStarted: the tray is up. */
let relayLogPath: string | null = null;
let relayStarted = false;

/** One ERROR line in the relay log, written directly (also before the log is set up); never throws. */
function relayLogError(line: string): string {
  const path = relayLogPath ?? join(app.getPath('userData'), 'relay.log');
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `[${new Date().toISOString()}] ERROR ${line}\n`);
  } catch {
    /* the dialog still says why */
  }
  return path;
}

/** The relay could not start: say why in the log and in a dialog, then end (never a silent exit). */
async function relayStartFailed(err: unknown): Promise<void> {
  const e = err as Error;
  const why = e?.stack ?? String(err);
  const path = relayLogError(`relay start failed: ${why}`);
  try {
    await app.whenReady();
    dialog.showMessageBoxSync({ type: 'error', title: RELAY_TITLE, message: '중계 서버를 시작하지 못했습니다.', detail: `${e?.message ?? String(err)}\n\n자세한 내용: ${path}` });
  } finally {
    app.exit(1);
  }
}

/** rhwp-cowork.exe --relay ...: the relay server, with a tray icon and no window (docs/relay-server.md). */
async function runRelay(args: string[]): Promise<void> {
  // errors outside the start (a callback, a timer): logged, the relay keeps running
  process.on('uncaughtException', (err) => (relayStarted ? relayLogError(`uncaught: ${err.stack ?? err}`) : void relayStartFailed(err)));
  process.on('unhandledRejection', (err) => (relayStarted ? relayLogError(`unhandled: ${(err as Error)?.stack ?? err}`) : void relayStartFailed(err)));
  await app.whenReady();
  const title = RELAY_TITLE;
  const r = relayConfig(args, settings.relayServer ?? {}, process.env);
  if (!r.ok) {
    const path = relayLogError(`relay settings: ${r.error}`);
    dialog.showMessageBoxSync({ type: 'error', title, message: '중계 서버 설정이 올바르지 않습니다.', detail: `${r.error}\n\nrun_config.ini(rhwp-cowork-relay.bat 옆)나 rhwp-cowork.json의 relayServer를 확인하세요.\n(기록: ${path})` });
    app.exit(2);
    return;
  }
  const c = r.config;
  // --relay-log-file: relative to the exe's folder; default relay.log in the app data folder
  const logPath = c.logFile ? (isAbsolute(c.logFile) ? c.logFile : join(appExeDir() ?? process.cwd(), c.logFile)) : join(app.getPath('userData'), 'relay.log');
  relayLogPath = logPath;
  const llog = createLogFile(logPath, { level: c.logLevel, echo: (l) => console.log(l) });
  const log = (line: string) => llog('info', line);
  // autocomplete: the relay asks the model server for hosts (--vllm-url); the key is never logged
  const llm = c.llm ? new LlmGateway(c.llm, llmFetch, llog) : null;
  let llmState = c.llm ? '확인 중' : '꺼짐';
  if (llm && c.llm) {
    log(llm.describe());
  }
  let manifest = null;
  if (app.isPackaged) {
    try {
      manifest = parseManifest(readFileSync(join(app.getAppPath(), 'dist', 'asset-manifest.json'), 'utf8'), app.getVersion());
    } catch {
      manifest = null;
    }
    if (!manifest) {
      llog('error', 'relay start failed: asset-manifest.json missing or not for this version');
      dialog.showMessageBoxSync({ type: 'error', title, message: '중계 서버를 시작하지 못했습니다.', detail: '프로그램 안의 파일 목록(asset-manifest.json)이 없거나 버전이 맞지 않습니다. 프로그램을 다시 받으세요.' });
      app.exit(1);
      return;
    }
  }
  // training record of suggestion choices (--train-db, docs/autocomplete.md 10): relative to the exe's folder
  const train =
    c.train && llm
      ? TrainStore.open(isAbsolute(c.train.path) ? c.train.path : join(appExeDir() ?? process.cwd(), c.train.path), { retentionDays: c.train.retentionDays, maxMb: c.train.maxMb, log })
      : null;
  if (c.train && llm && !train) llog('error', 'train db could not be opened; suggestion choices are not recorded');
  if (train) {
    log(`train db ${train.path}, keep ${c.train!.retentionDays} days, at most ${c.train!.maxMb} MB`);
    app.on('will-quit', () => train.close());
  }
  const trust: TrustConfig = c.manifestUrl !== undefined ? { manifestUrl: c.manifestUrl, allowHttp: TRUST.allowHttp } : TRUST;
  const relay = new RelayServer({
    port: c.port,
    sessionPort: c.sessionPort,
    maxSessions: c.maxSessions,
    bind: c.bind,
    app: app.getVersion(),
    policy: c.policy,
    roots: { edit: editorDir(), join: joinDir() },
    manifest,
    exePath: appExe(),
    source: manifestUrlOf(trust, app.getVersion()) ? manifestSource(trust) : undefined,
    allowHosts: c.allowHosts,
    allowClients: c.allowClients,
    maxSessionsPerHost: c.maxSessionsPerHost,
    llm,
    train,
    formsDir: formsDir(), // forms offered to hosts (download only, user decision 2026-12-22)
    log,
  });
  try {
    await relay.start();
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    llog('error', `relay start failed: ${e.code ?? ''} ${e.message ?? e}`);
    dialog.showMessageBoxSync({
      type: 'error',
      title,
      message: '중계 서버를 시작하지 못했습니다.',
      detail: e.code === 'EADDRINUSE' ? `포트 ${c.port}을(를) 다른 프로그램이 쓰고 있습니다. 이미 중계 서버가 켜져 있는지 확인하거나 run_config.ini의 port 숫자를 바꾸세요.` : String(e.message ?? e),
    });
    await relay.close().catch(() => undefined);
    app.exit(1);
    return;
  }
  const tray = new Tray(ICON.isEmpty() ? nativeImage.createEmpty() : ICON.resize({ width: 16, height: 16 }));
  if (llm) {
    const check = () =>
      void llm.check().then((r) => {
        llmState = r.ok ? `켜짐(${llm.modelName})` : `모델 서버 확인 실패: ${r.detail}`;
        refresh();
      });
    check();
    setInterval(() => {
      const line = llm.summary();
      if (line) log(line);
      const t = train?.summary();
      if (t) log(t);
    }, 60_000).unref?.();
    setInterval(() => {
      if (!llmState.startsWith('켜짐')) check(); // the model server may come up later
    }, 5 * 60_000).unref?.();
  }
  const refresh = () => {
    const list = relay.list();
    tray.setToolTip(`${title} (포트 ${c.sessionPort === c.port ? c.port : `${c.port}·${c.sessionPort}`}, 공동편집 ${list.length}개)`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `${title} ${app.getVersion()}`, enabled: false },
        { label: c.sessionPort === c.port ? `포트 ${c.port} (등록과 공동편집), 최대 ${c.maxSessions}개` : `등록 포트 ${c.port}, 공동편집 포트 ${c.sessionPort}, 최대 ${c.maxSessions}개`, enabled: false },
        { label: `업데이트 제공: ${relay.exeOffered ? '예(검증됨)' : '아니요(검증 서버 확인 전)'}`, enabled: false },
        { label: `자동완성(모델 서버): ${llmState}`, enabled: false },
        { label: `학습 기록: ${train ? '켜짐(호스트가 끄지 않은 공동편집)' : '꺼짐'}`, enabled: false },
        { type: 'separator' },
        ...(list.length
          ? [
              ...list.slice(0, 20).map((s) => ({ label: `공동편집 ${s.room.slice(0, 4)}… — 호스트 ${s.hostIp}${s.connected ? '' : ' (연결 끊김)'}, 참여자 ${s.participants}명`, enabled: false })),
              ...(list.length > 20 ? [{ label: `외 ${list.length - 20}개`, enabled: false }] : []),
            ]
          : [{ label: '진행 중인 공동편집 없음', enabled: false }]),
        { type: 'separator' },
        { label: '로그 폴더 열기', click: () => void shell.openPath(dirname(logPath)) },
        {
          label: '중계 서버 끄기',
          click: () => {
            const n = relay.list().length;
            if (n && dialog.showMessageBoxSync({ type: 'question', title, message: `진행 중인 공동편집 ${n}개의 다른 망 참여자 연결이 끊깁니다.`, buttons: ['끄기', '취소'], defaultId: 1, cancelId: 1 }) !== 0) return;
            void relay.close().finally(() => {
              train?.close(); // app.exit skips will-quit
              app.exit(0);
            });
          },
        },
      ]),
    );
  };
  relay.watch(refresh);
  setInterval(refresh, 10_000).unref?.();
  refresh();
  relayStarted = true;
}

/** rhwp-cowork.exe --check-trust: can this PC fetch its version's manifest from the trust server? */
async function checkTrust(): Promise<number> {
  await app.whenReady();
  const version = app.getVersion();
  const url = manifestUrlOf(TRUST, version);
  const lines = [`프로그램 버전: ${version}`, `검증 서버: ${TRUST.manifestUrl || '(이 빌드에는 없음)'}`];
  let ok = false;
  if (!url) {
    lines.push('이 빌드에는 검증 서버가 없어 업데이트 확인을 하지 않습니다.');
  } else {
    lines.push(`받는 주소: ${url}`);
    const reasons: string[] = [];
    const r = await new ManifestSource({ trust: TRUST, fetchText: makeFetchText(electronFetch), log: (line) => reasons.push(line) }).fromTrust(version);
    if (!r.ok) {
      lines.push(
        r.error === 'not-found'
          ? '받지 못함: 이 버전의 파일이 검증 서버에 없습니다. 담당자에게 업로드를 요청하세요.'
          : r.error === 'invalid'
            ? '받지 못함: 받은 내용이 이 버전의 파일 목록 형식이 아닙니다.'
            : '받지 못함: 검증 서버에 연결할 수 없습니다. https 연결(방화벽, 프록시, 인증서)을 확인하세요.',
        ...reasons,
      );
    } else {
      lines.push(`받음: 파일 ${Object.keys(r.manifest.files).length}개`);
      const signed = !TRUST.updateKeys?.length || manifestSigned(r.manifest, TRUST.updateKeys);
      if (TRUST.updateKeys?.length) lines.push(signed ? '서명: 올바름' : '서명: 없거나 올바르지 않음(다른 PC가 이 버전을 업데이트로 받지 않습니다). 빌드한 PC의 서명 키를 확인하세요.');
      const exe = appExe();
      if (!r.manifest.exe) lines.push('파일 목록에 exe 해시가 없습니다(업데이트에 쓸 수 없음).');
      else if (exe && existsSync(exe)) {
        const { createHash } = await import('node:crypto');
        const h = createHash('sha256').update(readFileSync(exe)).digest('hex');
        const equal = h === r.manifest.exe.sha256;
        ok = equal && signed;
        lines.push(equal ? '이 exe의 해시가 검증 서버와 같습니다.' : '이 exe의 해시가 검증 서버와 다릅니다!');
      } else {
        ok = signed;
        lines.push('(개발 실행: exe 해시는 비교하지 않음)');
      }
    }
  }
  await dialog.showMessageBox({ type: ok ? 'info' : 'warning', title: 'rhwp 공동편집 — 검증 서버 확인', message: ok ? '검증 서버에서 받을 수 있습니다.' : '검증 서버 확인에 문제가 있습니다.', detail: lines.join('\n') });
  return ok ? 0 : 1;
}

// ------------------------------------------------------------------ boot

const launch = parseLaunch(process.argv);

if (launch.t === 'firewall') {
  app.whenReady()
    .then(() => addFirewallRule())
    .then((code) => app.exit(code), () => app.exit(1));
} else if (launch.t === 'hangul-check') {
  const doc = launch.doc;
  app.whenReady()
    .then(() => hangulCheck(doc))
    .then((code) => app.exit(code), () => app.exit(1));
} else if (launch.t === 'relay') {
  // no single-instance lock: a relay and a host may run on the same PC
  runRelay(launch.args).catch(relayStartFailed);
} else if (launch.t === 'check-trust') {
  void checkTrust().then((code) => app.exit(code), () => app.exit(1));
} else {
  void boot();
}

async function boot(): Promise<void> {
  // started by an update: the old program still holds the single-instance lock for a moment
  const oldPid = afterUpdatePid(launchArgs(process.argv));
  if (oldPid) await waitForExit(oldPid, processAlive);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', (_e, argv) => {
    if (handover) {
      if (parseLaunch(argv).t !== 'start') handover.args = launchArgs(argv);
      return;
    }
    const l = parseLaunch(argv);
    if (l.t === 'join') joinSession(l.url);
    else if (l.t === 'host') void startHosting({ doc: l.doc });
    else if (l.t === 'blank' && !host) void startBlank();
    else if (hostWin) hostWin.show();
    else showStart();
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null); // no accelerators: Ctrl+N/T/W, F5, F7 ... reach the editor
    if (!oldPid && (await handOver(launchArgs(process.argv)).catch(() => false))) return;
    // rhwp-cowork:// links (per user, no administrator rights needed); a new version registers itself
    if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL, process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath, []);
    // Installed fonts reach the editor through the preload (fonts.ts), not Chromium's 'local-fonts' permission.
    electronSession.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
    registerIpc();
    void afterUpdate(oldPid !== null).catch(() => undefined);
    watchUpdates(0); // at once: the question comes before editing starts (updateGate)
    if (launch.t === 'host') void startHosting({ doc: launch.doc });
    else if (launch.t === 'blank') void startBlank().then((ok) => ok || showStart());
    else if (launch.t === 'join') joinSession(launch.url);
    else showStart();
  });

  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => {
    // An editor window that closes on its way back to the start page opens it right after (endHosting, a
    // participant's window): quit only when no window came back. Quitting at once left a program on its way
    // out whose next editor window never showed (white when shown by a second start; user report 2026-12-22).
    setImmediate(() => {
      if (!host && !BrowserWindow.getAllWindows().length) app.quit();
    });
  });
  app.on('will-quit', (e) => {
    cancelDownloads();
    if (host) {
      // closing the app while hosting: save first
      e.preventDefault();
      const h = host;
      host = null;
      void h.hub
        .end({ save: true })
        .catch(() => undefined)
        .then(() => h.close())
        .finally(() => app.exit(0));
    }
  });
}
