// Lock gates: which lock an editor operation / command needs, acquiring it
// before the document is touched (hold, request, re-run) and following the
// caret with the paragraph lock (Etherpad-style "line" lock).
//
//   A  paragraph edits     -> the caret paragraph must not be locked by someone else
//   B  tables / objects    -> region lock (the whole table / object), or a range lock
//                             over the selected paragraphs for multi-paragraph edits
//   C  document-wide edits -> document lock (everyone else is frozen briefly)
//
// Nobody else connected: no lock is needed for anything (the hub agrees, hub.mayEditAll).
// No hold lasts for ever: every request ends (session.requestLock), locks are given back when unused, and
// a place held for `maxHoldMs` goes to whoever waits for it (onYield, hub.settleWants).

import {
  containerOf,
  covers,
  sameAddr,
  sameContainer,
  type LockEntry,
  type LockTarget,
  type OpClass,
  type ParaAddr,
} from '../../protocol/src/index.ts';
import { refusedCleanly } from './capture.ts';
import type { RemoteApplier } from './remote-apply.ts';
import type { CoworkSession } from './session.ts';
import {
  caretAddr,
  commitComposition,
  historyTopRestoresParagraphs,
  historyTopType,
  inOperation,
  isHfAddr,
  operationTable,
  selectedObject,
  selectionRange,
  toast,
  type OperationDescriptor,
} from './rhwp-adapter.ts';

/** EditCommand types that change text / formatting of the caret paragraph only (their undo too). */
export const PARA_COMMANDS = new Set([
  'insertText',
  'deleteText',
  'insertLineBreak',
  'insertTab',
  'splitParagraph',
  'mergeParagraph',
  'mergeNextParagraph',
  'applyCharFormat',
  'applyParaFormat',
  'insertTextInHeaderFooter',
  'insertFieldInHeaderFooter',
  'deleteTextInHeaderFooter',
  'splitParagraphInHeaderFooter',
  'mergeParagraphInHeaderFooter',
  'insertTextInFootnote',
  'deleteTextInFootnote',
  'splitParagraphInFootnote',
  'mergeParagraphInFootnote',
  'splitParagraphInCell',
  'mergeParagraphInCell',
  'mergeNextParagraphInCell',
  'setFormValue',
]);

/** EditCommand types that change a table / object as a whole. */
const REGION_COMMANDS = new Set([
  'moveTable',
  'movePicture',
  'moveShape',
  'resizeObject',
  'moveLineEndpoint',
  'moveConnectorMidpoint',
  'setObjectProps',
  'setCellBorderFill',
]);

/** EditCommand types made of document-wide calls (op-catalog.ts class C). */
const DOC_COMMANDS = new Set(['setSectionProps', 'changeZOrder', 'insertFieldInHeaderFooter']);

/** Snapshot operations on the table / object around the caret or selected. */
const REGION_SNAPSHOTS = new Set([
  'applyCharFormatCellBlock',
  'assignPictureImage',
  'cellNumberFormat',
  'clearCellBlock',
  'cutObject',
  'cutTable',
  'deleteCellBlock',
  'deleteObject',
  'deleteTable',
  'deleteTableColumn',
  'deleteTableRow',
  'equalizeTableCells',
  'equationEdit',
  'formatCopyCellProps',
  'insertTableColumn',
  'insertTableRow',
  'mergeTableCells',
  'objectProps',
  'pasteCellBlock',
  'pasteCellTable',
  'resizeTableCells',
  'resizeTableProportional',
  'splitTableCell',
  'tableBlockCalc',
  'tableFormula',
  'toggleTableCaption',
]);

/**
 * Snapshot operations that change the document as a whole (page / section / styles / headers ...) or use
 * calls recorded as document-wide (op-catalog.ts class C: hyperlinks, bookmarks, splitting a table ...).
 * One that is missing here is refused once and then runs again with the document lock (retryRefused).
 */
const DOC_SNAPSHOTS =
  /^((add|delete|rename)Bookmark$|(edit|delete)Hyperlink$|updateFieldProps$|splitTable$|mergeTableWithNext$|pasteTableCellsTransposed$|relocatePicture$|replaceText$|(replace|delete)SelectionInHeaderFooter$|pastePlainTextInHeaderFooter$|applyHfTemplate|columnSettings|createHeaderFooter|createStyle|deleteHeaderFooter|deleteStyle|updateStyle|endnoteShape|pageBorder|pageHide|pageMargin|pageSetup|replaceAll|setColumnDef|document-agent:|plugin:|cowork:)/;

/** Commands that make a document-wide call outside the operations (a field in a header / footer). */
const HF_DOC_COMMANDS = new Set(['page:insert-field-pagenum', 'page:insert-field-totalpage', 'page:insert-field-filename']);

type Need =
  | { k: 'none' }
  | { k: 'para' }
  | { k: 'range'; target: () => LockTarget | null }
  | { k: 'region'; target: () => LockTarget | null }
  | { k: 'doc' };

const RELEASE_AFTER_MS = { region: 1500, range: 1500, doc: 800 } as const;
/** A document lock the user must use by doing something again stays this long. */
const RETRY_DOC_MS = 5_000;
/** After a place was handed over, input there waits this long for the next holder to show up in the list. */
const YIELD_MS = 3_000;
/** While someone keeps typing at a locked place, the host is asked again this often. */
const ASK_EVERY_MS = 5_000;

/** The table around the caret (innermost), as a region lock target. */
function tableAroundCaret(): LockTarget | null {
  const a = caretAddr();
  if (!a || a.path.length === 0 || isHfAddr(a)) return null;
  const last = a.path[a.path.length - 1]!;
  return { t: 'region', anchor: { sec: a.sec, path: a.path.slice(0, -1).map((s) => ({ ...s })), para: last.para }, ctrl: last.ctrl };
}

function regionTarget(): LockTarget | null {
  const o = selectedObject();
  return o ? { t: 'region', anchor: o.anchor, ctrl: o.ctrl } : tableAroundCaret();
}

/** Multi-paragraph selection inside one container, as a range lock target. */
function rangeTarget(): LockTarget | null {
  const s = selectionRange();
  if (!s || s.from.para === s.to.para || !sameContainer(containerOf(s.from), containerOf(s.to))) return null;
  return { t: 'range', container: containerOf(s.from), from: s.from.para, to: s.to.para };
}

function sameTarget(a: LockTarget, b: LockTarget): boolean {
  if (a.t !== b.t) return false;
  switch (a.t) {
    case 'doc':
      return true;
    case 'para':
      return sameAddr(a.addr, (b as typeof a).addr);
    case 'region':
      return a.ctrl === (b as typeof a).ctrl && sameAddr(a.anchor, (b as typeof a).anchor);
    case 'range': {
      const r = b as typeof a;
      // a held range covers a request inside it
      return sameContainer(a.container, r.container) && a.from <= r.from && a.to >= r.to;
    }
  }
}

/** "3분이" / "45초가". */
function holdText(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}분이` : `${Math.round(ms / 1000)}초가`;
}

const STALE_TEXT = '다른 사용자의 편집이 반영되어 명령을 취소했습니다. 다시 실행해 주세요.';

export class Gates {
  private session: CoworkSession;
  private applier: RemoteApplier;
  private pending: LockTarget['t'] | null = null;
  /** The lock of a selected object, asked for before anything is done with it. */
  private early: Promise<void> | null = null;
  /** An operation waits for `early`. */
  private waiting = false;
  private paraPending = false;
  private lastUse: Record<'region' | 'range' | 'doc', number> = { region: 0, range: 0, doc: 0 };
  private caretTimer = 0;
  /** The operation being tried lacked the document lock; those run again with it. */
  private lackedDoc = false;
  private docOperations = new WeakSet<object>();
  /** A place just handed over to someone who waited. */
  private yielded: { target: LockTarget; to: string; until: number } | null = null;
  private asked: { addr: ParaAddr; at: number } | null = null;
  /** The caret came to its paragraph while someone else had the whole document: its lock is asked for once that ends. */
  private missed = false;
  /** When this PC's user last pressed a key or a button, or gave a command. */
  private lastInput = 0;

  constructor(session: CoworkSession, applier: RemoteApplier) {
    this.session = session;
    this.applier = applier;
    window.setInterval(() => this.releaseIdle(), 400);
    for (const type of ['keydown', 'pointerdown']) window.addEventListener(type, () => (this.lastInput = Date.now()), true);
  }

  // ------------------------------------------------------------ queries

  private me(): string | null {
    return this.session.you?.id ?? null;
  }

  /** Someone else's lock that covers `a`, if any. */
  coveredBy(a: ParaAddr): LockEntry | undefined {
    const me = this.me();
    return this.session.locks().find((e) => e.owner !== me && covers(e.target, a));
  }

  frozenByOther(): boolean {
    const f = this.session.frozenBy;
    return f !== null && f !== this.me();
  }

  private holds(t: LockTarget): boolean {
    const mine = this.session.myLock(t.t);
    return mine !== undefined && sameTarget(mine.target, t);
  }

  /** Why the caret paragraph cannot be edited right now (null: it can). */
  blockReason(): string | null {
    if (!this.session.online) return '호스트와 연결되어 있지 않아 편집할 수 없습니다.';
    if (this.frozenByOther()) return `${this.session.userName(this.session.frozenBy!)}님이 문서 전체 설정을 바꾸는 중입니다.`;
    const a = caretAddr();
    const other = a ? this.coveredBy(a) : undefined;
    if (other) return `${this.session.userName(other.owner)}님이 편집 중인 곳입니다.`;
    if (a && this.yielded && Date.now() < this.yielded.until && covers(this.yielded.target, a)) return `${this.yielded.to}님에게 차례를 넘기는 중입니다.`;
    return null;
  }

  /**
   * The user tried to type at the caret and could not: why, and (someone else's paragraph) ask the host for
   * the next turn there. It comes when the place is free, or once it was held for the longest time allowed.
   */
  blockedTyping(): string | null {
    const why = this.blockReason();
    if (!why) return null;
    const a = caretAddr();
    if (!a || !this.session.online || this.frozenByOther() || !this.coveredBy(a)) return why;
    const now = Date.now();
    if (!this.asked || now - this.asked.at > ASK_EVERY_MS || !sameAddr(this.asked.addr, a)) {
      this.asked = { addr: a, at: now };
      void this.session.requestLock(() => {
        const c = caretAddr();
        return c ? { t: 'para', addr: c } : null;
      });
    }
    const max = this.session.settings.maxHoldMs ?? 0;
    return max > 0 ? `${why} 비거나 ${holdText(max)} 지나면 차례가 넘어옵니다.` : why;
  }

  // -------------------------------------------------------------- needs

  private needOf(desc: OperationDescriptor): Need {
    if (this.docOperations.has(desc)) return { k: 'doc' };
    if (desc.kind === 'command' || desc.kind === 'record') {
      const type = String((desc.command as { type?: string }).type ?? '');
      if (DOC_COMMANDS.has(type)) return { k: 'doc' };
      if (REGION_COMMANDS.has(type)) return { k: 'region', target: regionTarget };
      if (type === 'deleteSelection' && rangeTarget()) return { k: 'range', target: rangeTarget };
      return { k: 'para' };
    }
    const op = desc.operationType;
    if (DOC_SNAPSHOTS.test(op)) return { k: 'doc' };
    if (REGION_SNAPSHOTS.has(op)) {
      const own = operationTable(desc); // a border dragged with the mouse: not always the table around the caret
      return { k: 'region', target: own ? () => ({ t: 'region', ...own }) : regionTarget };
    }
    if (rangeTarget()) return { k: 'range', target: rangeTarget };
    return { k: 'para' };
  }

  /** Make sure the lock is held; otherwise request it and re-run `rerun` once granted. */
  private ensure(need: Need, rerun: () => void): boolean {
    if (need.k === 'none') return true;
    if (need.k === 'para') {
      const why = this.blockedTyping();
      if (why) {
        toast(why);
        return false;
      }
      this.lastInput = Date.now();
      this.followCaret(); // (re)acquire after an idle expiry; typing goes on optimistically
      return true;
    }
    if (this.session.alone()) return true; // nobody to keep out
    const target: LockTarget | null = need.k === 'doc' ? { t: 'doc' } : need.target();
    if (!target) return true; // nothing to lock (e.g. no table around): the edit is local to the caret
    if (this.holds(target)) {
      this.lastUse[target.t as 'region' | 'range' | 'doc'] = Date.now();
      return true;
    }
    if (this.pending && this.early && !this.waiting) {
      // Ctrl+X right after a click on a table: goes on when the answer is there (every request gets one)
      const gen = this.applier.structGen;
      this.waiting = true;
      void this.early.then(() => {
        this.waiting = false;
        if (this.applier.structGen !== gen) toast(STALE_TEXT);
        else if (this.ensure(need, rerun)) rerun();
      });
      return false;
    }
    if (this.pending) {
      toast('편집 권한을 받는 중입니다. 잠시 후 다시 시도해 주세요.');
      return false;
    }
    const kind = target.t as 'region' | 'range' | 'doc';
    const gen = this.applier.structGen;
    this.pending = kind;
    void this.session.requestLock(need.k === 'doc' ? target : () => need.target()).then((r) => {
      this.pending = null;
      this.lastUse[kind] = Date.now();
      if (!r.ok) {
        const other = r.holder && r.holder !== this.me() ? r.holder : null;
        toast(other ? `${this.session.userName(other)}님이 편집 중이라 지금은 할 수 없습니다.` : '편집 권한을 받지 못했습니다. 다시 실행해 주세요.');
        return;
      }
      if (this.applier.structGen !== gen) {
        // positions inside the held operation may be stale now
        toast(STALE_TEXT);
        return;
      }
      rerun();
    });
    return false;
  }

  // ------------------------------------------------------------- hooks

  beforeOperation(desc: OperationDescriptor, rerun: () => void): boolean {
    this.lackedDoc = false;
    if (desc.kind === 'record') return true; // IME: the document already changed
    return this.ensure(this.blockReason() ? { k: 'para' } : this.needOf(desc), rerun);
  }

  /** The operation was refused only because it turned out to be document-wide: run it again with that lock. */
  retryRefused(desc: OperationDescriptor): boolean {
    if (!this.lackedDoc || !refusedCleanly() || this.docOperations.has(desc)) return false;
    this.lackedDoc = false;
    this.docOperations.add(desc);
    return true;
  }

  beforeCommand(id: string, rerun: () => void): boolean {
    if (HF_DOC_COMMANDS.has(id)) {
      const a = caretAddr();
      return a && isHfAddr(a) ? this.ensure(this.blockReason() ? { k: 'para' } : { k: 'doc' }, rerun) : true;
    }
    if (id !== 'edit:undo' && id !== 'edit:redo') return true;
    if (!this.session.online || this.frozenByOther()) {
      toast(this.blockReason() ?? '지금은 되돌릴 수 없습니다.');
      return false;
    }
    const which = id === 'edit:undo' ? 'undo' : 'redo';
    const type = historyTopType(which);
    if (!type) return true;
    if (PARA_COMMANDS.has(type) && !historyTopRestoresParagraphs(which) && !(which === 'redo' && DOC_COMMANDS.has(type))) return true;
    // undoing a structural / snapshot command restores fragments or the whole document
    return this.ensure({ k: 'doc' }, rerun);
  }

  /** Safety net in the HwpDocument wrapper (after the UI gates). */
  allowed(addrs: ParaAddr[], cls: OpClass): boolean {
    if (!this.session.online || this.frozenByOther()) return false;
    if (cls === 'C' && !this.session.myLock('doc') && !this.session.alone()) {
      if (inOperation()) {
        this.lackedDoc = true; // retryRefused
        return false;
      }
      // a call outside the operations: only the user can do it again
      toast('문서 전체에 영향을 주는 편집이라 권한을 받는 중입니다. 잠시 후 다시 실행해 주세요.');
      if (!this.pending) {
        this.pending = 'doc';
        void this.session.requestLock({ t: 'doc' }).then(() => {
          this.pending = null;
          this.lastUse.doc = Date.now() + RETRY_DOC_MS - RELEASE_AFTER_MS.doc;
        });
      }
      return false;
    }
    for (const a of addrs) {
      const other = this.coveredBy(a);
      if (other) {
        toast(`${this.session.userName(other.owner)}님이 편집 중인 곳입니다.`);
        return false;
      }
    }
    // only document-wide edits keep the document lock (and everybody else's freeze) alive
    if (cls === 'C' && this.session.myLock('doc')) this.lastUse.doc = Date.now();
    return true;
  }

  // ------------------------------------------------------- caret locks

  /**
   * The caret moved: take the lock of its paragraph (and of a selected object). The caret is also drawn again after
   * every edit of the others: somebody away for longer than locks last does not take the paragraph again for that.
   */
  onCaretMove(): void {
    window.clearTimeout(this.caretTimer);
    this.caretTimer = window.setTimeout(() => {
      if (Date.now() - this.lastInput > this.session.settings.idleLockMs) return;
      this.followCaret();
      const o = selectedObject();
      if (o && !this.pending && !this.session.alone()) {
        const t: LockTarget = { t: 'region', anchor: o.anchor, ctrl: o.ctrl };
        if (!this.holds(t)) {
          this.pending = 'region';
          this.early = this.session.requestLock(() => regionTarget()).then(() => {
            this.pending = null;
            this.early = null;
            this.lastUse.region = Date.now();
          });
        }
      }
    }, 30);
  }

  private followCaret(): void {
    if (!this.session.online || this.paraPending) return;
    const a = caretAddr();
    if (!a) return;
    if (this.holds({ t: 'para', addr: a })) return;
    if (this.yielded && Date.now() < this.yielded.until && covers(this.yielded.target, a)) return; // someone's turn now
    const other = this.coveredBy(a);
    if (other) {
      this.missed = other.target.t === 'doc';
      // cannot have it: give up the old one so it does not linger
      if (this.session.myLock('para')) this.session.release('para');
      return;
    }
    this.paraPending = true;
    void this.session
      .requestLock(() => {
        const c = caretAddr();
        return c ? { t: 'para', addr: c } : null;
      })
      .then(() => {
        this.paraPending = false;
        const now = caretAddr();
        if (!now || this.holds({ t: 'para', addr: now })) return;
        const other = this.coveredBy(now);
        if (!other) this.onCaretMove();
        else if (other.target.t === 'doc') this.missed = true;
      });
  }

  /** The lock table changed: a turn that came for a place the caret left meanwhile goes back. */
  onLocks(): void {
    if (this.yielded && (Date.now() >= this.yielded.until || this.session.locks().some((e) => e.owner !== this.me() && sameTarget(e.target, this.yielded!.target)))) {
      this.yielded = null;
    }
    if (this.missed && !this.session.locks().some((e) => e.target.t === 'doc' && e.owner !== this.me())) {
      this.missed = false;
      this.onCaretMove();
    }
    const mine = this.session.myLock('para');
    const a = caretAddr();
    if (mine && a && !sameTarget(mine.target, { t: 'para', addr: a })) this.onCaretMove();
  }

  /**
   * Someone waits for a place I held for the longest time allowed: what I typed goes out first, then the
   * lock. The host gives it to them in the same step, so nothing is typed into it in between.
   */
  onYield(kinds: ReadonlyArray<LockTarget['t']>, toName: string): void {
    commitComposition();
    const held = kinds.flatMap((k) => this.session.myLock(k) ?? []);
    for (const e of held) this.session.release(e.target.t);
    const a = caretAddr();
    const here = a && held.find((e) => covers(e.target, a));
    if (here) this.yielded = { target: here.target, to: toName, until: Date.now() + YIELD_MS };
    toast(`${toName}님이 기다리고 있어 오래 편집하던 곳의 차례를 넘깁니다. 입력한 내용은 그대로 있습니다.`);
  }

  /** Region / range / document locks are given back shortly after their last use. */
  private releaseIdle(): void {
    if (!this.session.online) return;
    const now = Date.now();
    for (const kind of ['region', 'range', 'doc'] as const) {
      const mine = this.session.myLock(kind);
      if (!mine || this.pending === kind || now - this.lastUse[kind] < RELEASE_AFTER_MS[kind]) continue;
      if (kind === 'region') {
        const still = regionTarget();
        if (still && sameTarget(mine.target, still) && selectedObject()) continue; // object still selected
      }
      this.lastUse[kind] = now; // one release request per idle period
      this.session.release(kind);
    }
  }
}
