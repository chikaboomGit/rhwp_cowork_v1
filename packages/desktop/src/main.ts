// rhwp-cowork desktop app (Electron main process). One exe, two modes:
//   host:        runs the co-editing server and opens the host editor window
//   participant: opens a host's link in an app window (no browser needed; Hancom
//                shortcuts reach the editor because the app has no menu accelerators)
//
//   rhwp-cowork.exe                      start screen
//   rhwp-cowork.exe 문서.hwp              host mode with that document (.hwp/.hwpx, or a saved .json)
//   rhwp-cowork.exe rhwp-cowork://join?u=http%3A%2F%2F192.168.0.10%3A7700%2Fj%2F...
//   rhwp-cowork.exe http://192.168.0.10:7700/j/<token>
//   rhwp-cowork.exe --firewall           add an inbound firewall rule (run as administrator)

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  session as electronSession,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type SaveDialogOptions,
  type WebContents,
} from 'electron';
import { DocStore, startHost, type HostSession } from '../../server/src/index.ts';
import { joinUrlOf, PROTOCOL } from './links.ts';
import { fontFile, fontNames, listFonts } from './fonts.ts';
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
  devTools: boolean;
  /** Where the working copy goes; default: next to the document. */
  outputDir?: string;
  /** Default of "also save as a Hangul file (.hwp/.hwpx)" when the session ends. */
  finalOnEnd: boolean;
}

const DEFAULTS: Settings = { port: 7700, inviteMinutes: 120, maxParticipants: 50, disableGpu: false, devTools: false, finalOnEnd: true };

/** Folder of the portable exe (settings file lives next to it), else the user data folder. */
function settingsPath(): string {
  const dir = process.env.PORTABLE_EXECUTABLE_DIR ?? (app.isPackaged ? dirname(process.execPath) : process.cwd());
  return join(dir, 'rhwp-cowork.json');
}

function loadSettings(): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf8')) as Partial<Settings>;
    const s = { ...DEFAULTS, ...raw };
    const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
    s.port = num(s.port, DEFAULTS.port, 1024, 65535);
    s.inviteMinutes = num(s.inviteMinutes, DEFAULTS.inviteMinutes, 30, 1440);
    s.maxParticipants = num(s.maxParticipants, DEFAULTS.maxParticipants, 1, 200);
    s.finalOnEnd = s.finalOnEnd !== false;
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

const settings = loadSettings();
if (settings.disableGpu) app.disableHardwareAcceleration();

// ---------------------------------------------------------------- paths

function resourcePath(...p: string[]): string {
  return DEV ? join(app.getAppPath(), '..', ...p) : join(process.resourcesPath, ...p);
}

const editorDir = () => (DEV ? resourcePath('client', 'dist') : resourcePath('editor'));
const joinDir = () => resourcePath('join-page');
const startPage = () => join(app.getAppPath(), 'start', 'start.html');
const sessionsRoot = () => join(app.getPath('userData'), 'sessions');
const recentFile = () => join(app.getPath('userData'), 'recent.json');
/** The exe participants download from the join page (the portable exe itself). */
const appExe = () => process.env.PORTABLE_EXECUTABLE_FILE ?? (app.isPackaged ? process.execPath : undefined);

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

type Launch = { t: 'start' } | { t: 'host'; doc: string } | { t: 'blank' } | { t: 'join'; url: string } | { t: 'firewall' };

function parseLaunch(argv: string[]): Launch {
  const args = argv.slice(app.isPackaged ? 1 : 2);
  if (args.includes('--firewall')) return { t: 'firewall' };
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
/** "Also save as a Hangul file" when the session ends (the close dialog's checkbox; the tray and quitting use it too). */
let finalOnEnd = settings.finalOnEnd;
let closeAsked = false;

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
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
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
  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
    if (code === -3) return; // aborted (navigation replaced)
    void dialog.showMessageBox(win, {
      type: 'error',
      title: 'rhwp 공동편집',
      message: '호스트에 연결하지 못했습니다.',
      detail: `${failedUrl}\n${desc}\n\n호스트 PC에서 공동편집이 실행 중인지, 같은 네트워크에 있는지, 방화벽이 허용되어 있는지 확인해 주세요.`,
    });
  });
  void win.loadURL(url);
  return win;
}

function showStart(): void {
  if (startWin) {
    startWin.show();
    startWin.focus();
    return;
  }
  startWin = new BrowserWindow({
    width: 720,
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
  void startWin.loadFile(startPage());
}

// ------------------------------------------------------------ host mode

async function startHosting(opts: { doc?: string; resumeDir?: string; blankSavePath?: string }): Promise<void> {
  if (host) {
    hostWin?.show();
    hostWin?.focus();
    if (opts.doc || opts.blankSavePath) void dialog.showMessageBox({ type: 'info', message: '이미 공동편집을 진행 중입니다. 먼저 세션을 끝내 주세요.' });
    return;
  }
  try {
    host = await startHost({
      docPath: opts.doc,
      resumeDir: opts.resumeDir,
      blank: opts.blankSavePath ? { template: BLANK_TEMPLATE, savePath: opts.blankSavePath } : undefined,
      sessionsRoot: sessionsRoot(),
      outputDir: settings.outputDir,
      editorDir: editorDir(),
      joinDir: joinDir(),
      appExePath: appExe(),
      port: settings.port,
      tokenTtlMs: settings.inviteMinutes * 60_000,
      maxParticipants: settings.maxParticipants,
      log: (line) => console.log(`[host] ${line}`),
    });
  } catch (err) {
    host = null;
    await dialog.showMessageBox({ type: 'error', title: 'rhwp 공동편집', message: '공동편집을 시작하지 못했습니다.', detail: String((err as Error).message ?? err) });
    showStart();
    return;
  }
  const name = host.hub.doc.name;
  if (opts.doc) remember({ kind: 'doc', target: opts.doc, label: basename(opts.doc) });
  startWin?.close();
  hostWin = editorWindow(host.hostUrl, `${name} — rhwp 공동편집 (호스트)`);
  hostWin.on('close', (e) => {
    if (quitting || !host) return;
    e.preventDefault();
    if (closeAsked) return;
    closeAsked = true;
    void dialog
      .showMessageBox(hostWin!, {
        type: 'question',
        title: 'rhwp 공동편집',
        message: '공동편집 창을 닫습니다.',
        detail: '세션을 끝내면 문서를 저장하고 모든 참여자의 연결이 끊어집니다.\n트레이로 보내면 다른 사람들은 계속 편집할 수 있습니다.',
        buttons: ['세션 종료(저장)', '트레이로 계속 실행', '취소'],
        defaultId: 0,
        cancelId: 2,
        checkboxLabel: `최종본을 한글 파일(.${host.hub.doc.format})로도 저장`,
        checkboxChecked: finalOnEnd,
      })
      .then(({ response, checkboxChecked }) => {
        closeAsked = false;
        finalOnEnd = checkboxChecked;
        if (response === 0) void endHosting();
        else if (response === 1) toTray();
      });
  });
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
        { label: '초대 링크 복사', click: () => host && clipboard.writeText(host.inviteUrl()) },
        { type: 'separator' },
        { label: '세션 종료(저장)', click: () => void endHosting() },
      ]),
    );
  }
}

async function endHosting(): Promise<void> {
  const h = host;
  if (!h) return;
  let result: { path?: string; finalPath?: string; error?: string } = {};
  try {
    result = await h.hub.end({ final: finalOnEnd });
  } catch (err) {
    result = { error: (err as Error).message };
  }
  await h.close();
  host = null;
  tray?.destroy();
  tray = null;
  const win = hostWin;
  hostWin = null;
  await dialog.showMessageBox({
    type: result.error ? 'warning' : 'info',
    title: 'rhwp 공동편집',
    message: result.error ? '세션을 끝냈지만 저장에 실패했습니다.' : '공동편집을 끝냈습니다.',
    detail: [
      result.path ? `저장(중간 저장 파일): ${result.path}` : '',
      result.finalPath ? `한글 파일: ${result.finalPath}` : '',
      result.error ? `${result.error}\n\n이전 세션 복구로 다시 열 수 있습니다.` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  });
  win?.destroy();
  const shown = result.finalPath ?? result.path;
  if (shown) shell.showItemInFolder(shown);
  showStart();
}

/**
 * Where a session started from a blank document is saved. Used on PCs whose documents are
 * DRM-encrypted (rhwp cannot read them). Existing files are never chosen: nothing is overwritten.
 * The file is JSON (the document base64 inside), not .hwp: DRM agents encrypt documents when they are written.
 */
async function chooseBlankSavePath(): Promise<string | null> {
  const day = new Date();
  const ymd = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
  const dir = settings.outputDir ?? app.getPath('documents');
  let suggestion = join(dir, `공동편집 문서_${ymd}.json`);
  for (let i = 2; existsSync(suggestion); i++) suggestion = join(dir, `공동편집 문서_${ymd} (${i}).json`);
  for (;;) {
    const parent = startWin && !startWin.isDestroyed() ? startWin : undefined;
    const options: SaveDialogOptions = {
      title: '빈 문서로 시작 — 저장할 위치와 이름',
      defaultPath: suggestion,
      buttonLabel: '시작',
      filters: [{ name: '공동편집 저장 파일', extensions: ['json'] }],
      properties: ['showOverwriteConfirmation'],
    };
    const r = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (r.canceled || !r.filePath) return null;
    const ext = extname(r.filePath).toLowerCase();
    const path = ext === '.json' ? r.filePath : ext === '.hwp' ? `${r.filePath.slice(0, -4)}.json` : `${r.filePath}.json`;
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
  const path = await chooseBlankSavePath();
  if (!path) return false;
  void startHosting({ blankSavePath: path });
  return true;
}

// ------------------------------------------------------ participant mode

function joinSession(url: string): void {
  remember({ kind: 'link', target: url, label: new URL(url).host });
  startWin?.close();
  const win = editorWindow(url, 'rhwp 공동편집');
  win.on('closed', () => {
    if (!BrowserWindow.getAllWindows().length) showStart();
  });
}

// ---------------------------------------------------------- firewall

function addFirewallRule(): number {
  try {
    execFileSync('netsh', ['advfirewall', 'firewall', 'delete', 'rule', 'name=rhwp-cowork'], { stdio: 'ignore' });
  } catch {
    /* no previous rule */
  }
  try {
    const program = process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath;
    execFileSync('netsh', ['advfirewall', 'firewall', 'add', 'rule', 'name=rhwp-cowork', 'dir=in', 'action=allow', `program=${program}`, 'enable=yes', 'profile=domain,private'], { stdio: 'inherit' });
    dialog.showMessageBoxSync({ type: 'info', message: '방화벽 규칙(rhwp-cowork)을 추가했습니다.' });
    return 0;
  } catch (err) {
    dialog.showMessageBoxSync({ type: 'error', message: '방화벽 규칙을 추가하지 못했습니다. 관리자 권한으로 실행해 주세요.', detail: String(err) });
    return 1;
  }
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
      recent: recentList(),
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
        { name: '한글 문서, 공동편집 저장 파일', extensions: ['hwp', 'hwpx', 'json'] },
        { name: '공동편집 저장 파일(이전 버전)', extensions: ['cowork', 'coworkx'] },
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
  ipcMain.handle('shell:title', (e, title: unknown) => {
    const win = fromEditor(e);
    if (win && typeof title === 'string') win.setTitle(title.slice(0, 200));
  });
  // installed fonts for the editor (fonts.ts): the list, and the faces of that list by number
  const fontId = (id: unknown) => (typeof id === 'number' && Number.isInteger(id) && id >= 0 ? id : -1);
  ipcMain.handle('fonts:list', (e) => (fromEditor(e) && !fromStartPage(e) ? listFonts() : []));
  ipcMain.handle('fonts:names', (e, id: unknown) => (fromEditor(e) && !fromStartPage(e) ? fontNames(fontId(id)) : null));
  ipcMain.handle('fonts:file', (e, id: unknown) => (fromEditor(e) && !fromStartPage(e) ? fontFile(fontId(id)) : null));
}

// ------------------------------------------------------------------ boot

const launch = parseLaunch(process.argv);

if (launch.t === 'firewall') {
  app.whenReady().then(() => app.exit(addFirewallRule()));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const l = parseLaunch(argv);
    if (l.t === 'join') joinSession(l.url);
    else if (l.t === 'host') void startHosting({ doc: l.doc });
    else if (l.t === 'blank' && !host) void startBlank();
    else if (hostWin) hostWin.show();
    else showStart();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null); // no accelerators: Ctrl+N/T/W, F5, F7 ... reach the editor
    // rhwp-cowork:// links (per user, no administrator rights needed)
    if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL, process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath, []);
    // Installed fonts reach the editor through the preload (fonts.ts), not Chromium's 'local-fonts' permission.
    electronSession.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
    registerIpc();
    if (launch.t === 'host') void startHosting({ doc: launch.doc });
    else if (launch.t === 'blank') void startBlank().then((ok) => ok || showStart());
    else if (launch.t === 'join') joinSession(launch.url);
    else showStart();
  });

  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => {
    if (!host) app.quit();
  });
  app.on('will-quit', (e) => {
    if (host) {
      // closing the app while hosting: save first
      e.preventDefault();
      const h = host;
      host = null;
      void h.hub
        .end({ final: finalOnEnd })
        .catch(() => undefined)
        .then(() => h.close())
        .finally(() => app.exit(0));
    }
  });
}
