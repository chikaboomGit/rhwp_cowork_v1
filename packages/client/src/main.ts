// rhwp-cowork editor entry. Replaces rhwp-studio's /src/main.ts in index.html:
// installs the hooks first, then boots the unmodified studio, then connects.

import './cowork.css';
import { documentPhrases, favoriteSymbols, phraseCorpus, type DocInfo, type ParaAddr, type SequencedBatch, type Step } from '../../protocol/src/index.ts';
import { BusyDialog, installPasteProgress, showRemoteBusy } from './busy.ts';
import { beginEdit, flush, installCapture, localBlob, refusedCleanly, setCaptureSuspended } from './capture.ts';
import { Gates } from './gates.ts';
import { Autocomplete, DummyProvider, type CompletionProvider } from './autocomplete.ts';
import { CLOSE_DOC_COMMAND, installHwpKeymap, setSuggestionKeys } from './hwp-keymap.ts';
import { ChangeStrip, HighlightOverlay, LockOverlay } from './overlays.ts';
import { installZoomButtons } from './zoom-buttons.ts';
import { installPresenter } from './presenter.ts';
import { RemoteApplier } from './remote-apply.ts';
import {
  bodyCharProps,
  canvasMetricStats,
  caretContext,
  caretScreenRect,
  charPropsAt,
  digestSource,
  dispatchCommand,
  documentMutations,
  documentTexts,
  editorState,
  exportDocumentBytes,
  lineSpacingAtCaret,
  addMenuCommand,
  addTopMenu,
  hideCommands,
  installMemoAuthor,
  installStudioHooks,
  installSymbolsDialog,
  installFieldNamePicker,
  installCellBorderDialog,
  installCellPropsDialog,
  installPageSetupLayout,
  installPageSetupScope,
  pageSizes,
  installFieldInsertReasons,
  bodyNoteTexts,
  documentFields,
  fillFields,
  memoList,
  detectInstalledFonts,
  installDigestOnInsecurePages,
  type ShellFonts,
  loadDocumentBytes,
  onCaretMove,
  onRelayout,
  studioReady,
  textarea,
  toast,
  viewSpot,
  restoreViewState,
  viewState,
  type ViewState,
  bodyTables,
} from './rhwp-adapter.ts';
import { CoworkSession, type EditorPort } from './session.ts';
import { takeSessionKey } from './secure-channel.ts';
import { loadSavedProfile, saveProfile, type ShellProfile } from './profile-store.ts';
import { copyName, isTablet } from './guest-save.ts';
import { cleanMemoName, memoAuthorName } from './memo-author.ts';
import { runFormatCopy, runFormatPaste } from './format-copy.ts';
import { autocompleteOn, SharePanel, type ShellFirewall } from './share-panel.ts';
import { showFormSaveDialog } from './form-dialog.ts';
import { attachFieldPicker } from './field-picker.ts';
import { buildBorderTab } from './border-dialog.ts';
import { arrangePageMargins } from './page-margins.ts';
import { addFavoriteSymbols } from './symbol-favorites.ts';
import { offerFormFill } from './form-fill.ts';

declare global {
  interface Window {
    /** Exposed by the desktop app's preload script. */
    rhwpCoworkShell?: {
      version: string;
      setTitle?(title: string): void;
      onShellKey?(cb: (key: string) => void): void;
      /** 파일 > 문서 닫기: back to the start page (the host is asked whether to save first). */
      closeDocument?(): Promise<boolean>;
      fonts?: ShellFonts;
      profile?: ShellProfile;
      /** Windows Firewall warning (host window of the desktop app). */
      firewall?: ShellFirewall;
    };
  }
}

/** True once the shared document has been loaded at least once (recording starts then). */
let started = false;
/** The document is being loaded again (resync): where the user was, to go back there. */
let cameFrom: ViewState | null = null;

const port: EditorPort = {
  async loadDocument(bytes: Uint8Array, doc: DocInfo) {
    await studioReady;
    if (started) cameFrom ??= viewState();
    setCaptureSuspended(true);
    try {
      // The shared name may be the host's .json save file; rhwp expects the real format's extension.
      await loadDocumentBytes(bytes, doc.name.replace(/\.(hwpx?|coworkx?|json)$/i, '') + '.' + doc.format);
    } finally {
      setCaptureSuspended(false);
    }
    applier.reset();
    started = true;
  },
  replay(entries: SequencedBatch[]) {
    applier.replay(entries);
  },
  applyRemote(steps: Step[], author: string) {
    applier.applyRemote(steps, author);
  },
  exportDocument(format) {
    flush();
    setCaptureSuspended(true);
    try {
      return exportDocumentBytes(format);
    } finally {
      setCaptureSuspended(false);
    }
  },
  digestSource,
  localBlob,
};

// the key leaves the address bar right away (it stays in this tab's sessionStorage)
const session = new CoworkSession(port, takeSessionKey());
const applier = new RemoteApplier({ blob: (id) => session.blob(id), notice: toast });
const gates = new Gates(session, applier);

// Autocomplete (docs/autocomplete.md). localStorage rc_autocomplete: "off" turns it off on this PC,
// "dummy" uses a local test provider instead of the host's model. The share panel has the user's
// switch (autocompleteOn).
const acMode = (() => {
  try {
    return localStorage.getItem('rc_autocomplete') ?? '';
  } catch {
    return '';
  }
})();
let dummyProvider: DummyProvider | null = acMode === 'dummy' ? new DummyProvider() : null;

// the open document's phrases (docs/autocomplete.md 15): its text is read again only after it changed
let phraseText = '';
let phraseAt = -1;
function phrases(prefix: string, suffix: string): string[] {
  if (phraseAt !== documentMutations()) {
    phraseAt = documentMutations();
    const texts: string[] = [];
    for (const t of documentTexts()) if (texts.push(t) >= 20_000) break;
    phraseText = phraseCorpus(texts);
  }
  return documentPhrases(phraseText, prefix, suffix);
}

const autocomplete = new Autocomplete({
  provider: (): CompletionProvider | null => dummyProvider ?? session.completions,
  blocked: () => (started ? gates.blockReason() : 'not started'),
  enabled: () => started && acMode !== 'off' && autocompleteOn(),
  phrases,
});

// Read-only handle for diagnostics and end-to-end tests (tests/e2e).
(window as unknown as { __rhwpCowork: unknown }).__rhwpCowork = {
  session,
  gates,
  autocomplete,
  /** Tests: use the local test provider from now on (false: back to the host's model). */
  useDummyAutocomplete(on = true) {
    dummyProvider = on ? (dummyProvider ?? new DummyProvider()) : null;
    return dummyProvider;
  },
  get dummyProvider() {
    return dummyProvider;
  },
  /** Canvas metric passes run and skipped (edits in a row share one pass). */
  canvasMetricStats,
  /** Tests: the spot at the centre of the screen (presenter mode). */
  viewSpot,
  /** Tests: every page's section and size (편집 용지 새 구역으로). */
  pages: () => pageSizes(),
  /** Caret paragraph and offset (and the body character format there), for tests. */
  caret() {
    const c = caretContext(0, 0);
    return c ? { addr: c.addr, offset: c.offset, para: c.para, bold: bodyCharProps(c.addr, Math.max(0, c.offset - 1))?.bold ?? null } : null;
  },
  get started() {
    return started;
  },
  /** Tests: whether the body character at `off` of paragraph `para` (section 0) is bold. */
  boldAt(para: number, off: number) {
    return bodyCharProps({ sec: 0, path: [], para }, off)?.bold ?? null;
  },
  /** Tests: font size (HWPUNIT, 1 pt = 100) of the body character at `off` of paragraph `para` (section 0). */
  fontSizeAt(para: number, off: number) {
    return bodyCharProps({ sec: 0, path: [], para }, off)?.fontSize ?? null;
  },
  /** Tests: letter spacing (자간, %) of the body character at `off` of paragraph `para` (section 0). */
  spacingAt(para: number, off: number) {
    return (bodyCharProps({ sec: 0, path: [], para }, off)?.spacings as number[] | undefined)?.[0] ?? null;
  },
  /** Tests: character width (장평, %) of the body character at `off` of paragraph `para` (section 0). */
  ratioAt(para: number, off: number) {
    return (bodyCharProps({ sec: 0, path: [], para }, off)?.ratios as number[] | undefined)?.[0] ?? null;
  },
  /** Tests: every property of the body character at `off` of paragraph `para` (section 0). */
  charLook: (para: number, off: number) => bodyCharProps({ sec: 0, path: [], para }, off),
  /** Tests: font size of the character at `off` of any body or table-cell paragraph. */
  fontSizeIn(addr: ParaAddr, off: number) {
    return charPropsAt(addr, off)?.fontSize ?? null;
  },
  /** Tests: the caret's top in page pixels (moves when the lines above change height). */
  caretTop: () => caretScreenRect()?.top ?? null,
  /** Tests: whether the studio accepts edits ('ready'). */
  editorState: () => editorState(),
  /** Tests: line spacing of the caret's paragraph. */
  lineSpacing: () => lineSpacingAtCaret(),
  /** Tests: run an editor command as the menus and shortcuts do (true when it ran). */
  command: (id: string) => dispatchCommand(id),
  /** Tests: the document's named fields and their values ("양식 채우기"). */
  fieldList: () => documentFields(),
  /** Tests: the paragraphs of the body's footnotes / endnotes. */
  noteTexts: () => bodyNoteTexts(),
  /** Tests: the document's memos (author, text, reply). */
  memos: () => memoList(),
  /** Tests: the paragraph texts the host's word dictionary would be seeded with. */
  documentTexts: () => [...documentTexts()],
  /** Tests: the document's phrases after `prefix` (docs/autocomplete.md 15). */
  phrases: (prefix: string) => phrases(prefix, ''),
  digestSource,
  /** Tests: the body's tables (text, looks and place of every cell). */
  tables: () => bodyTables(),
};

// edit:document-history keeps whole-document snapshots in this browser's IndexedDB: no local copies of
// the shared document on participant PCs, and a relay's sessions share one origin (0.9.0)
const BLOCKED_COMMANDS = new Set(['file:new-doc', 'file:open', 'file:open-recent', 'edit:compare-documents', 'edit:document-history']);
// Only the host saves, exports or prints (0.9.3, user decision 2026-12-18): no copies on participant PCs
// or tablets. These are all of rhwp-studio's commands that write a file (print: "PDF로 저장").
// The host may let participants save (user decision 2026-12-31, share panel): the commands of
// GUEST_SAVE_COMMANDS then write an HWPX copy on their own PC (`saveCopy`), never on a tablet. The rest stays the host's.
const HOST_ONLY_COMMANDS = ['file:save-as', 'file:save-as-hwp', 'file:save-as-hwpx', 'file:print-to-pdf', 'file:export-html', 'file:export-doc', 'file:print'];
const HOST_ONLY_TEXT = '공동편집 중에는 호스트만 저장·인쇄할 수 있습니다. 문서는 호스트 PC에 저장됩니다.';
const GUEST_SAVE_COMMANDS = ['file:save', 'file:save-as', 'file:save-as-hwpx'];
const ON_TABLET = isTablet(navigator);
/** 양식 > 양식으로 저장… (the host's, not for DRM documents; user decisions 2026-12-22). */
const FORM_SAVE_COMMAND = 'cowork:save-form';
/** This editor joined as a participant: saving and printing stay closed, also after the session ends. */
let participant = false;
/** Shows the save items again; null while they are shown. */
let showSaving: (() => void) | null = null;
/** What this participant was last told about saving. */
let toldSaving = false;

const maySaveCopy = (): boolean => session.guestSave && !ON_TABLET;

function becameParticipant(): void {
  if (!participant) {
    participant = true;
    hideCommands([...HOST_ONLY_COMMANDS.filter((id) => !GUEST_SAVE_COMMANDS.includes(id)), FORM_SAVE_COMMAND]);
    document.documentElement.classList.add('rc-no-print'); // the browser's own print shows nothing (cowork.css)
  }
  updateSaving();
}

/** The host allowed participants to save, or stopped it: the menu items come and go. */
function updateSaving(): void {
  if (!participant) return;
  const may = maySaveCopy();
  if (may) {
    showSaving?.();
    showSaving = null;
  } else {
    showSaving ??= hideCommands(GUEST_SAVE_COMMANDS.filter((id) => id !== 'file:save')); // [저장] explains
  }
  if (may === toldSaving) return;
  toldSaving = may;
  toast(may ? '호스트가 저장을 허용했습니다. [저장](Ctrl+S)을 누르면 이 PC에 사본(.hwpx)을 저장합니다.' : '이제 참여자는 저장할 수 없습니다. 문서는 호스트 PC에 저장됩니다.');
}

/** Why a participant's save, export or print does not run. */
function closedText(id: string): string {
  if (!session.guestSave) return HOST_ONLY_TEXT;
  if (GUEST_SAVE_COMMANDS.includes(id)) return '태블릿과 휴대전화에서는 저장할 수 없습니다. PC에서 참여하면 저장할 수 있습니다.';
  const closed = '인쇄와 다른 형식으로 내보내기는 호스트만 할 수 있습니다.';
  return ON_TABLET ? closed : `${closed} [저장](Ctrl+S)으로 사본(.hwpx)을 저장할 수 있습니다.`;
}

let savingCopy = false;

/**
 * A participant's own copy of the document as it is on this screen. The browser asks for the place where it can
 * (its own address or https only); over the LAN it is a download (the desktop app asks for the place then).
 */
async function saveCopy(): Promise<void> {
  if (savingCopy) return;
  if (session.fetching) {
    toast('문서를 불러오는 중입니다. 잠시 뒤 다시 저장하세요.');
    return;
  }
  savingCopy = true;
  try {
    const name = copyName(session.doc?.name ?? '');
    const pick = (window as unknown as { showSaveFilePicker?(o: object): Promise<FileSystemFileHandle> }).showSaveFilePicker;
    const file = await pick?.call(window, { suggestedName: name, types: [{ description: '한글 문서(HWPX)', accept: { 'application/hwp+zip': ['.hwpx'] } }] });
    // the host may have changed their mind, or the document may be loading again, while the place was chosen
    if (!maySaveCopy() || session.fetching) {
      toast(maySaveCopy() ? '문서를 불러오는 중이라 저장하지 못했습니다. 다시 저장하세요.' : HOST_ONLY_TEXT);
      return;
    }
    const blob = new Blob([port.exportDocument('hwpx') as BlobPart], { type: 'application/hwp+zip' });
    if (file) {
      const out = await file.createWritable();
      await out.write(blob);
      await out.close();
      toast(`이 PC에 사본을 저장했습니다: ${file.name}`);
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    toast(`사본을 이 PC로 내려받습니다: ${name}`);
  } catch (err) {
    if ((err as Error).name === 'AbortError') return; // the user closed the dialog
    console.error('[cowork] saving a copy failed', err);
    toast(`사본을 저장하지 못했습니다: ${(err as Error).message}`);
  } finally {
    savingCopy = false;
  }
}

installStudioHooks({
  beforeOperation: (desc, rerun) => (started ? gates.beforeOperation(desc, rerun) : true),
  afterOperation: () => flush(),
  beforeCommand: (id, rerun) => {
    // "모양 복사" like Hangul: a dialog without a block, apply with one, keep the copied format
    if (id === 'edit:format-copy') {
      runFormatCopy();
      return false;
    }
    if (id === 'edit:format-paste') {
      runFormatPaste();
      return false;
    }
    if (participant && (id === 'file:save' || HOST_ONLY_COMMANDS.includes(id))) {
      if (GUEST_SAVE_COMMANDS.includes(id) && maySaveCopy()) void saveCopy();
      else toast(closedText(id));
      return false;
    }
    if (!started) return true;
    if (BLOCKED_COMMANDS.has(id)) {
      toast(id === 'edit:document-history' ? '공동편집 중에는 문서 이력을 쓸 수 없습니다. 버전은 호스트가 공유 패널의 [현재 버전 확인]으로 남깁니다.' : '공동편집 중에는 다른 문서를 열 수 없습니다.');
      return false;
    }
    if (id === 'file:save') {
      if (session.you?.role === 'host') {
        session.save();
        toast('저장하는 중입니다…');
      } else {
        toast(HOST_ONLY_TEXT);
      }
      return false;
    }
    if (id === 'file:save-as') {
      // rhwp keeps the editor's format (HWP for .hwp originals, the blank template and Hangul imports);
      // saved files are HWPX here. "HWP 형식으로 저장..." in the file menu still writes .hwp.
      dispatchCommand('file:save-as-hwpx');
      return false;
    }
    return gates.beforeCommand(id, rerun);
  },
  beginEdit,
  refusedCleanly,
  retryRefused: (desc) => started && gates.retryRefused(desc),
  // an edit failed half way (or the studio stopped after one): back to the host's document
  onStuck: () => session.reload('편집이 끝까지 되지 않아 문서를 호스트에서 다시 불러왔습니다. 이어서 편집하세요.'),
  allowInternalClipboard: () => !started,
  allowDocumentOpen: (_name, ours) => ours || !started,
});

// Memos are written under the co-editing name; the host gives its memo name once (memo-author.ts, 0.9.4)
let hostMemoName: string | null = null;
installMemoAuthor({
  name: () => memoAuthorName(session.you, session.users, hostMemoName),
  remember: (name) => {
    if (session.you?.role !== 'host') return;
    hostMemoName = name;
    saveProfile({ memoName: name });
  },
  clean: cleanMemoName,
});

installCapture({
  author: () => (started ? (session.you?.id ?? null) : null),
  attribution: () => session.attribution(),
  allowed: (addrs, cls) => gates.allowed(addrs, cls),
  emit: (steps, cls) => {
    applier.noteLocal(steps);
    session.local(steps, cls);
  },
});

// ------------------------------------------------------------------ UI

function toastHost(): HTMLDivElement {
  let el = document.getElementById('rc-toasts') as HTMLDivElement | null;
  if (!el) {
    el = document.createElement('div');
    el.id = 'rc-toasts';
    document.body.appendChild(el);
  }
  return el;
}

let lastToast = { text: '', at: 0 };
window.addEventListener('cowork-toast', (e) => {
  const text = String((e as CustomEvent).detail ?? '');
  const now = Date.now();
  if (!text || (text === lastToast.text && now - lastToast.at < 1500)) return;
  lastToast = { text, at: now };
  const t = document.createElement('div');
  t.className = 'rc-toast';
  t.textContent = text;
  toastHost().appendChild(t);
  window.setTimeout(() => t.remove(), 3500);
});

function banner(text: string | null, kind: 'freeze' | 'offline' | 'ended' = 'freeze'): void {
  let el = document.getElementById('rc-banner');
  if (!text) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'rc-banner';
    document.body.appendChild(el);
  }
  el.dataset.kind = kind;
  el.textContent = text;
}

// The host PC's word dictionary learns the opened document once (docs/autocomplete.md 9): only the
// host's own editor sends it, only when the host says this session learns (not a DRM document).
let seeded = false;
async function seedDictionary(): Promise<void> {
  if (seeded || !started || session.you?.role !== 'host' || !session.dictionaryLearns) return;
  seeded = true;
  let batch: string[] = [];
  let size = 0;
  let read = 0;
  const send = () => {
    if (batch.length) session.sendLexiconSeed(batch);
    batch = [];
    size = 0;
  };
  try {
    for (const t of documentTexts()) {
      batch.push(t);
      size += t.length;
      if (++read >= 20_000) break;
      if (batch.length >= 200 || size >= 100_000) {
        send();
        await new Promise((r) => setTimeout(r, 0)); // keep the editor responsive
      }
    }
    send();
  } catch {
    /* the document changed under the walk: what was sent is enough */
  }
}

async function boot(): Promise<void> {
  installHwpKeymap({
    desktop: Boolean(window.rhwpCoworkShell),
    onShellKey: window.rhwpCoworkShell?.onShellKey?.bind(window.rhwpCoworkShell),
  });
  installDigestOnInsecurePages(); // before the studio loads installed font programs
  // 문자표: the selected character's block, circled numbers, replace the selection, arrow keys, 자주 쓰는 문자
  let favoriteChars = '';
  void loadSavedProfile().then((p) => (favoriteChars = favoriteSymbols(p.symbols) ?? favoriteChars));
  installSymbolsDialog((parts) =>
    addFavoriteSymbols(parts, {
      get: () => favoriteChars,
      set: (symbols) => {
        favoriteChars = symbols;
        saveProfile({ symbols });
      },
    }),
  );
  installCellPropsDialog(); // 표/셀 속성: all cells of the block, only what was changed (before the next one, which reads the name)
  installFieldNamePicker(attachFieldPicker); // "자동 채우기" drop-downs above the field name boxes
  installFieldInsertReasons(); // 필드 입력 refused by the engine says why
  installCellBorderDialog(buildBorderTab); // 셀 테두리/배경: outside and inside of a block, only what was changed
  installPageSetupLayout(arrangePageMargins); // 편집 용지 (F7): margins around a page preview, as in Hangul
  installPageSetupScope(); // 편집 용지: the caret's section, 적용 범위 현재 구역 / 문서 전체 / 새 구역으로
  if (window.rhwpCoworkShell) await detectInstalledFonts(window.rhwpCoworkShell.fonts);
  // 양식 menu (user requests 2026-12-22): 필드 입력 (rhwp's command, also under 입력) and 양식으로 저장…;
  // before the studio boots, which binds the menu bar once
  addTopMenu({
    id: 'cowork-form',
    label: '양식',
    before: 'tool',
    items: [
      { cmd: 'insert:field', label: '필드 입력' },
      { cmd: FORM_SAVE_COMMAND, label: '양식으로 저장…' },
    ],
  });
  await import('@/main'); // rhwp-studio boots here (unmodified)
  await studioReady;

  autocomplete.install();
  setSuggestionKeys((e) => autocomplete.handleKey(e));

  const locks = new LockOverlay(session);
  const highlights = new HighlightOverlay(session);
  const strip = new ChangeStrip(session, highlights);
  highlights.onToggle = () => strip.invalidate();
  Object.assign((window as unknown as { __rhwpCowork: object }).__rhwpCowork, { highlights }); // tests
  const panel = new SharePanel(session, highlights);
  // 양식 > 양식으로 저장… (host only, not for DRM documents): asks for the form's name (form-dialog.ts)
  addMenuCommand({
    id: FORM_SAVE_COMMAND,
    label: '양식으로 저장…',
    enabled: () => panel.canSaveForm(),
    run: () => showFormSaveDialog((name, replace) => panel.saveForm(name, replace), documentFields()),
  });
  // "문서 닫기" (Ctrl+F4, desktop app only; user decision 2026-12-22): end or leave the session, back to the start page
  const shell = window.rhwpCoworkShell;
  if (shell?.closeDocument) {
    addMenuCommand({ id: CLOSE_DOC_COMMAND, label: '문서 닫기', after: 'file:print', shortcut: 'Ctrl+F4', enabled: () => true, run: () => void shell.closeDocument?.() });
  }
  installZoomButtons(); // after the panel: it sits to the left of the [공동편집] chip
  installPresenter(session); // presenter mode button, above the [공동편집] chip
  const busy = new BusyDialog();
  installPasteProgress({
    busy,
    online: () => started && session.online,
    pending: () => Boolean(session.sync?.pending),
    bufferedAmount: () => session.bufferedAmount(),
  });

  const updateInput = () => {
    const ta = textarea();
    if (ta) ta.readOnly = started && gates.blockReason() !== null;
  };
  // typing into a read-only caret gives no feedback by itself
  document.addEventListener(
    'keydown',
    (e) => {
      if (!started || e.ctrlKey || e.altKey || e.metaKey || (e.key.length !== 1 && e.key !== 'Process')) return;
      if (e.target === textarea()) {
        const why = gates.blockedTyping();
        if (why) toast(why);
      }
    },
    true,
  );
  // whatever event was missed: input never stays closed without a reason
  window.setInterval(updateInput, 1_000);

  onRelayout(() => {
    locks.schedule();
    highlights.schedule();
    strip.schedule();
  });
  onCaretMove(() => {
    if (!started) return;
    gates.onCaretMove();
    updateInput();
  });

  session.on((e) => {
    switch (e.t) {
      case 'status':
        if (e.state === 'online') banner(null);
        else if (e.state === 'offline') banner('호스트와 연결이 끊겼습니다. 다시 연결하는 중…', 'offline');
        else if (e.state === 'ended') banner(e.detail ?? '공동편집 세션이 끝났습니다.', 'ended');
        panel.setStatus(e.state === 'connecting' ? '연결 중…' : e.state === 'offline' ? '연결 끊김' : e.state === 'ended' ? '종료됨' : '');
        updateInput();
        break;
      case 'ready': {
        if (e.you.role !== 'host') becameParticipant();
        // the first colour given to this PC is kept for next time (a chosen one is saved by the panel)
        void loadSavedProfile().then((saved) => {
          if (!saved.color) saveProfile({ color: e.you.color });
          if (e.you.role === 'host') hostMemoName ??= saved.memoName ?? null;
        });
        const title = `${e.doc.name} — rhwp 공동편집`;
        document.title = title;
        window.rhwpCoworkShell?.setTitle?.(title);
        if (cameFrom) restoreViewState(cameFrom);
        cameFrom = null;
        gates.onCaretMove();
        updateInput();
        panel.render();
        panel.loadAdmin(); // the host's 양식 menu needs it ("양식으로 저장…")
        // a session started from a form: the host fills its named fields once ("양식 채우기")
        if (e.you.role === 'host') {
          void offerFormFill({ fields: documentFields, fill: fillFields, author: () => session.you?.name ?? '' });
        }
        void seedDictionary();
        break;
      }
      case 'users':
      case 'checkpoints':
        panel.render();
        locks.schedule();
        highlights.schedule();
        strip.invalidate();
        break;
      case 'locks':
        gates.onLocks();
        locks.schedule();
        updateInput();
        break;
      case 'yield':
        gates.onYield(e.kinds, e.toName);
        updateInput();
        break;
      case 'attribution':
        highlights.schedule();
        strip.invalidate();
        break;
      case 'freeze':
        if (e.holderName && session.frozenBy !== session.you?.id) {
          banner(`${e.holderName}님이 문서 전체 설정을 바꾸는 중입니다. 잠시 입력이 멈춥니다.`);
        }
        updateInput();
        break;
      case 'unfreeze':
        banner(null);
        updateInput();
        break;
      case 'notice':
        toast(e.text);
        break;
      case 'llm':
        if (!e.available) autocomplete.reset();
        panel.render();
        void seedDictionary();
        break;
      case 'train':
        panel.render();
        break;
      case 'guestSave':
        updateSaving();
        panel.render();
        break;
      case 'waiting':
        banner('호스트의 입장 승인을 기다리는 중입니다. 호스트가 승인하면 문서가 열립니다.', 'offline');
        panel.setStatus('승인 대기 중');
        break;
      case 'entries':
        for (const name of e.added) toast(`${name}님이 입장을 요청했습니다. 공동편집 패널에서 승인하거나 거절하세요.`);
        if (e.added.length) panel.show();
        else panel.render();
        break;
      case 'remoteBusy':
        showRemoteBusy(busy, e.phase, session.userName(e.author), e.bytes);
        break;
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    // held-back typing goes out now; only a batch already waiting for the host asks to stay
    const sending = session.sync?.sending;
    session.sync?.flush();
    if (sending) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => session.sync?.flush());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') session.sync?.flush();
  });

  session.connect();
}

void boot().catch((err) => {
  console.error('[cowork] boot failed', err);
  banner(`편집기를 시작하지 못했습니다: ${(err as Error).message}`, 'ended');
});
