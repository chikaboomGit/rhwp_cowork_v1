// Applying sequenced batches of other users to the local document, in place:
// the same HwpDocument methods are called (unwrapped, so nothing is re-sent),
// then the caret is moved past structure changes and the view is refreshed.
// No document reload happens here (that is only the emergency resync path).

import {
  addrKey,
  cloneAddr,
  changesNothing,
  deltasOfSteps,
  shiftAddrAll,
  type Json,
  type ParaAddr,
  type SequencedBatch,
  type Step,
  type StructureDelta,
} from '../../protocol/src/index.ts';
import { callOriginal, flush, replaying_ } from './capture.ts';
import { isMemoRef, memoIdAt } from './memo-ref.ts';
import { clearUndoHistory, drawnOutcome, mainDoc, memoEntries, refreshAfterRemote, remapCaret, undoStackHasSnapshot } from './rhwp-adapter.ts';

export interface RemoteHost {
  blob(id: string): Uint8Array | undefined;
  notice(text: string): void;
}

export class UnknownHandle extends Error {
  constructor(handle: string) {
    super(`unknown handle ${handle}`);
    this.name = 'UnknownHandle';
  }
}

function isBlobRef(v: Json): v is { $blob: string } {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.$blob === 'string' && Object.keys(v).length === 1;
}

/** Where `a` ends up after `ds`; null when it moved or disappeared. */
function unchangedBy(a: ParaAddr, ds: readonly StructureDelta[]): boolean {
  const r = shiftAddrAll(a, ds);
  return !r.gone && !r.merged && addrKey(r.addr) === addrKey(a);
}

const TRACK_LIMIT = 4000;

export class RemoteApplier {
  private host: RemoteHost;
  /** Wire handle (`author:kind:id`) -> handle of this WASM instance. */
  private handles = new Map<string, unknown>();
  /**
   * Paragraphs my undo history refers to, in current document coordinates.
   * A remote structure change that moves any of them makes the history stale.
   */
  private tracked = new Map<string, ParaAddr>();
  /** Bumped whenever paragraph / control indices may have moved under the user. */
  structGen = 0;

  constructor(host: RemoteHost) {
    this.host = host;
  }

  /** A new document instance was loaded: handles and history are gone. */
  reset(): void {
    this.structGen++;
    this.handles.clear();
    this.tracked.clear();
  }

  /** A local batch was recorded: remember what my undo history now refers to. */
  noteLocal(steps: readonly Step[]): void {
    for (const s of steps) {
      const ds = deltasOfSteps([s]);
      const before = [...this.tracked.values()];
      for (const a of s.addrs) before.push(a);
      for (const e of s.effects) {
        if (e.t === 'ins' || e.t === 'del') before.push(e.addr);
        else if (e.t === 'split') before.push(e.addr, { ...cloneAddr(e.addr), para: e.addr.para + 1 });
        else if (e.t === 'merge') before.push(e.addr, { ...cloneAddr(e.addr), para: e.addr.para - 1 });
        else if (e.t === 'range') before.push(e.from, e.to);
        else if (e.t === 'clearRegion') before.push(e.anchor);
      }
      this.tracked.clear();
      for (const a of before) {
        const r = shiftAddrAll(a, ds);
        if (!r.gone) this.tracked.set(addrKey(r.addr), r.addr);
      }
      for (const e of s.effects) {
        // paragraphs created by this step are referenced by its undo as well
        if (e.t === 'struct' && e.d.t === 'para' && e.d.delta > 0) {
          for (let i = 1; i <= e.d.delta; i++) {
            const a = { ...e.d.container, path: e.d.container.path.map((p) => ({ ...p })), para: e.d.at + i };
            this.tracked.set(addrKey(a), a);
          }
        } else if (e.t === 'patch') {
          this.tracked.set(addrKey(e.addr), e.addr);
        }
      }
    }
    if (this.tracked.size > TRACK_LIMIT) {
      // too much history to follow precisely: start over on the next remote structure change
      this.tracked.set('*', { sec: -1, path: [], para: -1 });
    }
  }

  /** Steps of another user, already transformed to the local document state. */
  applyRemote(steps: Step[], author: string): void {
    flush(); // local edits recorded so far belong before the remote ones
    const doc = mainDoc();
    if (!doc) throw new Error('문서가 열려 있지 않습니다.');
    const ds = deltasOfSteps(steps);
    if (ds.length) this.structGen++;
    replaying_(() => {
      for (const s of steps) this.exec(doc, s, author, true);
    });
    if (!changesNothing(steps)) this.afterRemote(ds);
  }

  /** Sequenced log entries on top of a freshly loaded base (server coordinates == local coordinates). */
  replay(entries: readonly SequencedBatch[]): void {
    const doc = mainDoc();
    if (!doc) throw new Error('문서가 열려 있지 않습니다.');
    replaying_(() => {
      for (const e of entries) for (const s of e.batch.steps) this.exec(doc, s, e.batch.author);
    });
    clearUndoHistory();
    this.tracked.clear();
    if (entries.length) refreshAfterRemote();
  }

  /** `live`: the author's PC and others have the document this gave them; otherwise all start from here. */
  private exec(doc: unknown, step: Step, author: string, live = false): void {
    const call = step.call;
    if (!call) return;
    const args: unknown[] = [];
    for (let i = 0; i < call.a.length; i++) {
      const v = call.a[i]!;
      if (call.inHandles?.includes(i)) {
        const key = String(v);
        if (!this.handles.has(key)) {
          // releasing a journal entry this instance never had is harmless
          if (call.m.startsWith('discard')) return;
          throw new UnknownHandle(key);
        }
        args.push(this.handles.get(key));
      } else if (isBlobRef(v)) {
        const bytes = this.host.blob(v.$blob);
        if (!bytes) throw new Error(`missing blob ${v.$blob} (${author})`);
        args.push(bytes);
      } else if (isMemoRef(v)) {
        // memo k of the step's paragraph, under the id this instance gave it (memo-ref.ts)
        const id = step.addrs[0] ? memoIdAt(memoEntries(doc), step.addrs[0], v.$memo) : null;
        if (id === null) throw new Error(`no memo ${v.$memo} in ${step.addrs[0] ? addrKey(step.addrs[0]) : '?'} (${author})`);
        args.push(id);
      } else {
        args.push(v);
      }
    }
    const result = callOriginal(doc, call.m, args);
    if (call.outHandle) this.handles.set(call.outHandle, result);
    if (live && call.expect !== undefined && drawnOutcome(doc, call.m, args, result) !== call.expect) {
      throw new Error(`${call.m} came out otherwise than on the author's PC (${author})`);
    }
  }

  private afterRemote(ds: StructureDelta[]): void {
    // 1. undo history (docs/rhwp-internals.md §6)
    let stale = undoStackHasSnapshot();
    if (!stale && ds.length && this.tracked.size) {
      for (const a of this.tracked.values()) {
        if (a.sec < 0 || !unchangedBy(a, ds)) {
          stale = true;
          break;
        }
      }
    }
    if (stale) {
      clearUndoHistory();
      if (this.tracked.size) this.host.notice('다른 사용자의 편집으로 되돌리기 기록을 비웠습니다.');
      this.tracked.clear();
    }

    // 2. caret, IME anchor and selection anchor follow paragraph moves
    if (ds.length) {
      remapCaret((a) => {
        const r = shiftAddrAll(a, ds);
        if (!r.gone) return r.addr;
        // the container around the caret disappeared: fall back to its body paragraph
        const host: ParaAddr = { sec: a.sec, path: [], para: a.path[0]?.para ?? a.para };
        const h = shiftAddrAll(host, ds);
        return h.gone ? null : h.addr;
      });
    }

    // 3. re-layout and repaint
    refreshAfterRemote();
  }
}
