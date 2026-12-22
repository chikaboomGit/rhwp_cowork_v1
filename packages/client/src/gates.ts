// Lock gates: which lock an editor operation / command needs, acquiring it
// before the document is touched (hold, request, re-run) and following the
// caret with the paragraph lock (Etherpad-style "line" lock).
//
//   A  paragraph edits     -> the caret paragraph must not be locked by someone else
//   B  tables / objects    -> region lock (the whole table / object), or a range lock
//                             over the selected paragraphs for multi-paragraph edits
//   C  document-wide edits -> document lock (everyone else is frozen briefly)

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
import type { RemoteApplier } from './remote-apply.ts';
import type { CoworkSession } from './session.ts';
import {
  caretAddr,
  historyTopType,
  isHfAddr,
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
  'changeZOrder',
  'setCellBorderFill',
]);

const DOC_COMMANDS = new Set(['setSectionProps']);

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
  'equationEdit',
  'formatCopyCellProps',
  'insertTableColumn',
  'insertTableRow',
  'mergeTableCells',
  'mergeTableWithNext',
  'objectProps',
  'pasteTableCellsTransposed',
  'relocatePicture',
  'resizeTableCells',
  'resizeTableProportional',
  'splitTable',
  'splitTableCell',
  'tableBlockCalc',
  'tableFormula',
  'toggleTableCaption',
]);

/** Snapshot operations that change the document as a whole (page / section / styles / headers ...). */
const DOC_SNAPSHOTS =
  /^(applyHfTemplate|columnSettings|createHeaderFooter|createStyle|deleteHeaderFooter|deleteStyle|updateStyle|endnoteShape|pageBorder|pageHide|pageMargin|pageSetup|replaceAll|setColumnDef|document-agent:|plugin:|cowork:)/;

type Need =
  | { k: 'none' }
  | { k: 'para' }
  | { k: 'range'; target: () => LockTarget | null }
  | { k: 'region'; target: () => LockTarget | null }
  | { k: 'doc' };

const RELEASE_AFTER_MS = { region: 1500, range: 1500, doc: 800 } as const;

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

export class Gates {
  private session: CoworkSession;
  private applier: RemoteApplier;
  private pending: LockTarget['t'] | null = null;
  private paraPending = false;
  private lastUse: Record<'region' | 'range' | 'doc', number> = { region: 0, range: 0, doc: 0 };
  private caretTimer = 0;

  constructor(session: CoworkSession, applier: RemoteApplier) {
    this.session = session;
    this.applier = applier;
    window.setInterval(() => this.releaseIdle(), 400);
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
    return null;
  }

  // -------------------------------------------------------------- needs

  private needOf(desc: OperationDescriptor): Need {
    if (desc.kind === 'command' || desc.kind === 'record') {
      const type = String((desc.command as { type?: string }).type ?? '');
      if (DOC_COMMANDS.has(type)) return { k: 'doc' };
      if (REGION_COMMANDS.has(type)) return { k: 'region', target: regionTarget };
      if (type === 'deleteSelection' && rangeTarget()) return { k: 'range', target: rangeTarget };
      return { k: 'para' };
    }
    const op = desc.operationType;
    if (DOC_SNAPSHOTS.test(op)) return { k: 'doc' };
    if (REGION_SNAPSHOTS.has(op)) return { k: 'region', target: regionTarget };
    if (rangeTarget()) return { k: 'range', target: rangeTarget };
    return { k: 'para' };
  }

  /** Make sure the lock is held; otherwise request it and re-run `rerun` once granted. */
  private ensure(need: Need, rerun: () => void): boolean {
    if (need.k === 'none') return true;
    if (need.k === 'para') {
      const why = this.blockReason();
      if (why) {
        toast(why);
        return false;
      }
      this.followCaret(); // (re)acquire after an idle expiry; typing goes on optimistically
      return true;
    }
    const target: LockTarget | null = need.k === 'doc' ? { t: 'doc' } : need.target();
    if (!target) return true; // nothing to lock (e.g. no table around): the edit is local to the caret
    if (this.holds(target)) {
      this.lastUse[target.t as 'region' | 'range' | 'doc'] = Date.now();
      return true;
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
        toast(r.holder ? `${this.session.userName(r.holder)}님이 편집 중이라 지금은 할 수 없습니다.` : '편집 권한을 받지 못했습니다.');
        return;
      }
      if (this.applier.structGen !== gen) {
        // positions inside the held operation may be stale now
        toast('다른 사용자의 편집이 반영되어 명령을 취소했습니다. 다시 실행해 주세요.');
        return;
      }
      rerun();
    });
    return false;
  }

  // ------------------------------------------------------------- hooks

  beforeOperation(desc: OperationDescriptor, rerun: () => void): boolean {
    if (desc.kind === 'record') return true; // IME: the document already changed
    return this.ensure(this.blockReason() ? { k: 'para' } : this.needOf(desc), rerun);
  }

  beforeCommand(id: string, rerun: () => void): boolean {
    if (id !== 'edit:undo' && id !== 'edit:redo') return true;
    if (!this.session.online || this.frozenByOther()) {
      toast(this.blockReason() ?? '지금은 되돌릴 수 없습니다.');
      return false;
    }
    const type = historyTopType(id === 'edit:undo' ? 'undo' : 'redo');
    if (!type || PARA_COMMANDS.has(type)) return true;
    // undoing a structural / snapshot command restores fragments or the whole document
    return this.ensure({ k: 'doc' }, rerun);
  }

  /** Safety net in the HwpDocument wrapper (after the UI gates). */
  allowed(addrs: ParaAddr[], cls: OpClass): boolean {
    if (!this.session.online || this.frozenByOther()) return false;
    if (cls === 'C' && !this.session.myLock('doc')) {
      toast('문서 전체에 영향을 주는 편집입니다. 권한을 받은 뒤 다시 실행해 주세요.');
      if (!this.pending) {
        this.pending = 'doc';
        void this.session.requestLock({ t: 'doc' }).then(() => {
          this.pending = null;
          this.lastUse.doc = Date.now();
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

  /** The caret moved: take the lock of its paragraph (and of a selected object). */
  onCaretMove(): void {
    window.clearTimeout(this.caretTimer);
    this.caretTimer = window.setTimeout(() => {
      this.followCaret();
      const o = selectedObject();
      if (o && !this.pending) {
        const t: LockTarget = { t: 'region', anchor: o.anchor, ctrl: o.ctrl };
        if (!this.holds(t)) {
          this.pending = 'region';
          void this.session.requestLock(() => regionTarget()).then(() => {
            this.pending = null;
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
    if (this.coveredBy(a)) {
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
        if (now && !this.holds({ t: 'para', addr: now }) && !this.coveredBy(now)) this.onCaretMove();
      });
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
