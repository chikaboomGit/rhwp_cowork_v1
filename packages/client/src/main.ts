// rhwp-cowork editor entry. Replaces rhwp-studio's /src/main.ts in index.html:
// installs the hooks first, then boots the unmodified studio, then connects.

import './cowork.css';
import type { DocInfo, SequencedBatch, Step } from '../../protocol/src/index.ts';
import { BusyDialog, installPasteProgress, showRemoteBusy } from './busy.ts';
import { flush, installCapture, localBlob, setCaptureSuspended } from './capture.ts';
import { Gates } from './gates.ts';
import { installHwpKeymap } from './hwp-keymap.ts';
import { HighlightOverlay, LockOverlay } from './overlays.ts';
import { RemoteApplier } from './remote-apply.ts';
import {
  digestSource,
  dispatchCommand,
  exportDocumentBytes,
  installStudioHooks,
  detectInstalledFonts,
  installDigestOnInsecurePages,
  type ShellFonts,
  loadDocumentBytes,
  onCaretMove,
  onRelayout,
  studioReady,
  textarea,
  toast,
} from './rhwp-adapter.ts';
import { CoworkSession, type EditorPort } from './session.ts';
import { takeSessionKey } from './secure-channel.ts';
import { loadSavedProfile, saveProfile, type ShellProfile } from './profile-store.ts';
import { SharePanel } from './share-panel.ts';

declare global {
  interface Window {
    /** Exposed by the desktop app's preload script. */
    rhwpCoworkShell?: { version: string; setTitle?(title: string): void; onShellKey?(cb: (key: string) => void): void; fonts?: ShellFonts; profile?: ShellProfile };
  }
}

/** True once the shared document has been loaded at least once (recording starts then). */
let started = false;

const port: EditorPort = {
  async loadDocument(bytes: Uint8Array, doc: DocInfo) {
    await studioReady;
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

// Read-only handle for diagnostics and end-to-end tests (tests/e2e).
(window as unknown as { __rhwpCowork: unknown }).__rhwpCowork = {
  session,
  gates,
  get started() {
    return started;
  },
  digestSource,
};

const BLOCKED_COMMANDS = new Set(['file:new-doc', 'file:open', 'file:open-recent', 'edit:compare-documents']);

installStudioHooks({
  beforeOperation: (desc, rerun) => (started ? gates.beforeOperation(desc, rerun) : true),
  afterOperation: () => flush(),
  beforeCommand: (id, rerun) => {
    if (!started) return true;
    if (BLOCKED_COMMANDS.has(id)) {
      toast('공동편집 중에는 다른 문서를 열 수 없습니다.');
      return false;
    }
    if (id === 'file:save') {
      if (session.you?.role === 'host') {
        session.save();
        toast('저장하는 중입니다…');
      } else {
        toast("문서는 호스트 PC에 저장됩니다. 내 PC에 사본이 필요하면 '다른 이름으로 저장'을 쓰세요.");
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
  allowInternalClipboard: () => !started,
  allowDocumentOpen: (_name, ours) => ours || !started,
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

async function boot(): Promise<void> {
  installHwpKeymap({
    desktop: Boolean(window.rhwpCoworkShell),
    onShellKey: window.rhwpCoworkShell?.onShellKey?.bind(window.rhwpCoworkShell),
  });
  installDigestOnInsecurePages(); // before the studio loads installed font programs
  if (window.rhwpCoworkShell) await detectInstalledFonts(window.rhwpCoworkShell.fonts);
  await import('@/main'); // rhwp-studio boots here (unmodified)
  await studioReady;

  const locks = new LockOverlay(session);
  const highlights = new HighlightOverlay(session);
  const panel = new SharePanel(session, highlights);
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
      if (!started || e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return;
      if (e.target === textarea()) {
        const why = gates.blockReason();
        if (why) toast(why);
      }
    },
    true,
  );

  onRelayout(() => {
    locks.schedule();
    highlights.schedule();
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
        // the first colour given to this PC is kept for next time (a chosen one is saved by the panel)
        void loadSavedProfile().then((saved) => {
          if (!saved.color) saveProfile({ color: e.you.color });
        });
        const title = `${e.doc.name} — rhwp 공동편집`;
        document.title = title;
        window.rhwpCoworkShell?.setTitle?.(title);
        gates.onCaretMove();
        panel.render();
        break;
      }
      case 'users':
      case 'checkpoints':
        panel.render();
        locks.schedule();
        highlights.schedule();
        break;
      case 'locks':
        locks.schedule();
        updateInput();
        break;
      case 'attribution':
        highlights.schedule();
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
      case 'remoteBusy':
        showRemoteBusy(busy, e.phase, session.userName(e.author), e.bytes);
        break;
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    if (session.sync?.pending) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  session.connect();
}

void boot().catch((err) => {
  console.error('[cowork] boot failed', err);
  banner(`편집기를 시작하지 못했습니다: ${(err as Error).message}`, 'ended');
});
