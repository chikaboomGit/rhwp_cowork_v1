// Inline autocomplete (docs/autocomplete.md): after typing pauses, or at once with Ctrl+Space, ask
// for continuations of the text at the caret and show up to COMPLETE_CANDIDATES of them in a small box
// under the caret line. ↑/↓ choose, Tab puts the chosen one into the document (through the editor's
// own typing path), Esc or any other key closes it.
//
// Rules (user requirements, 2026-12-15; several suggestions and Ctrl+Space 2026-12-16):
// - nothing is requested or shown while the IME composes (compositionstart..compositionend);
// - a request starts only after DEBOUNCE_MS without input, and any new key cancels the pending
//   request at once (the provider aborts it upstream);
// - a suggestion is shown or inserted only while the caret, its paragraph text and the editor
//   state are exactly what the request was made for.
// 0.8.4 (docs/autocomplete.md 13): up to three suggestions stream; when the request ends the relay's
// list replaces them (at least three when there are any, the rest over its quality bar; lines from
// the host's dictionary fill up and are marked).

import {
  codePoints,
  COMPLETE_CANDIDATES,
  rankCompletions,
  commonStart,
  FEEDBACK_MAX_FOLLOWUP,
  followupOf,
  headChars,
  type CompletionFeedback,
  type FeedbackOutcome,
  COMPLETE_MAX_PREFIX,
  COMPLETE_MAX_SUFFIX,
  COMPLETE_MIN_PREFIX,
  sameAddr,
  type CompletionContext,
} from '../../protocol/src/index.ts';
import { caretContext, caretScreenRect, insertAtCaret, isComposing, onCaretMove, onRelayout, paraTextAt, scrollContent, textarea, toast, type CaretContext } from './rhwp-adapter.ts';

export const DEBOUNCE_MS = 400;
/** How long what happens after a suggestion is watched (docs/autocomplete.md 10). */
export const OBSERVE_MS = 10_000;

/** How a request ended (0.8.4): the list to show, and which of its lines came from the host's dictionary. */
export interface CompletionResult {
  final: string[];
  local: number[];
}

/** A started request: how to cancel it, and its id for feedback. */
export interface CompletionCall {
  cancel(): void;
  id?: string;
}

export interface CompletionProvider {
  /** Requests can be made now (e.g. the host reaches a model). */
  available(): boolean;
  /**
   * Start a request. `onText` gets the whole raw text received so far of each suggestion (model
   * choices / dictionary ranks, at most COMPLETE_CANDIDATES; `src` 'local': from the host PC's word
   * dictionary, not a model), `onEnd` is called once (not after cancel). Returns the cancel function.
   */
  request(
    ctx: CompletionContext,
    onText: (raws: readonly string[], src?: 'local') => void,
    onEnd: (ok: boolean, reason?: string, result?: CompletionResult) => void,
    opts?: { explicit?: boolean },
  ): CompletionCall;
  /** Suggestion choices are recorded for training now (the host has not turned it off, docs/autocomplete.md 10). */
  recording?(): boolean;
  /** What became of a shown suggestion of request `id`. */
  feedback?(id: string, fb: CompletionFeedback): void;
}

/** The test provider's other suggestions (the first one starts with the last word before the caret). */
export const DUMMY_ALTERNATIVES = ['검토 의견을 정리하였습니다.', '관련 자료를 첨부합니다.'];

/**
 * Test provider (localStorage rc_autocomplete=dummy): streams fixed sentences after a short delay,
 * the first starting with the last word before the caret so the echo clean-up is exercised too.
 */
export class DummyProvider implements CompletionProvider {
  requests = 0;
  cancels = 0;
  constructor(private readonly delayMs = 250) {}
  available(): boolean {
    return true;
  }
  request(ctx: CompletionContext, onText: (raws: readonly string[]) => void, onEnd: (ok: boolean) => void): CompletionCall {
    this.requests++;
    const last = /(\S+)$/.exec(ctx.prefix)?.[1] ?? '';
    const full = [(last ? last + ' ' : '') + '검토 결과를 보고드립니다.', ...DUMMY_ALTERNATIVES];
    const longest = Math.max(...full.map((t) => t.length));
    // every piece is scheduled now: chained timers are throttled hard in background tabs
    const timers: number[] = [];
    for (let sent = 4, i = 0; ; sent += 4, i++) {
      const upTo = Math.min(longest, sent);
      const end = upTo === longest;
      timers.push(
        window.setTimeout(() => {
          onText(full.map((t) => t.slice(0, upTo)));
          if (end) onEnd(true);
        }, this.delayMs + i * 30),
      );
      if (end) break;
    }
    return {
      cancel: () => {
        this.cancels++;
        for (const t of timers) window.clearTimeout(t);
      },
    };
  }
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn']);

interface Pending {
  ctx: CaretContext;
  provider: CompletionProvider;
  /** The request's id (feedback), when the provider gives one. */
  id?: string;
  cancel: (() => void) | null;
  /** The suggestions as shown (cleaned, distinct), and the chosen one (↑/↓). */
  texts: string[];
  sel: number;
  /** All the text came from the host's word dictionary. */
  local: boolean;
  /** Lines (indexes into `texts`) from the dictionary in a list that also has the model's. */
  localLines?: Set<number>;
  /** Asked for with Ctrl+Space: say so when nothing comes. */
  explicit: boolean;
  /** The user chose with ↑/↓ (keep that choice when the list changes). */
  moved?: boolean;
}

const chosen = (p: Pending): string => p.texts[p.sel] ?? '';

export interface AutocompleteOptions {
  provider: () => CompletionProvider | null;
  /** Why editing is not possible right now (someone else's lock, offline, frozen), or null. */
  blocked: () => string | null;
  /** The user's on/off switch. */
  enabled: () => boolean;
  /** Phrases of the open document after the caret's words (docs/autocomplete.md 15), offered with the dictionary's words. */
  phrases?: (prefix: string, suffix: string) => string[];
  debounceMs?: number;
}

export class Autocomplete {
  private timer = 0;
  private pending: Pending | null = null;
  private composing = false;
  /** Ctrl+Space while a syllable was being composed: ask once it is committed. */
  private askAfterComposition = false;
  /** A suggestion that was shown and closed: what happens next at its place is watched (feedback). */
  private observed: { p: Pending; outcome: FeedbackOutcome; timer: number } | null = null;
  private inserting = false;
  private box: HTMLDivElement | null = null;
  /** Diagnostics for tests (window.__rhwpCowork.autocomplete). */
  readonly stats = { requests: 0, cancels: 0, shown: 0, accepted: 0, duringComposition: 0, feedback: 0, explicit: 0 };

  constructor(private readonly opts: AutocompleteOptions) {}

  install(): void {
    const ta = textarea();
    if (!ta) return;
    ta.addEventListener('compositionstart', () => {
      this.composing = true;
      this.reset();
    });
    ta.addEventListener('compositionend', () => {
      this.composing = false;
      if (this.askAfterComposition) {
        this.askAfterComposition = false;
        this.reset();
        window.setTimeout(() => this.askNow(), 0); // after the editor has taken the syllable in
        return;
      }
      this.schedule();
    });
    ta.addEventListener('input', (e) => {
      if (this.inserting || (e as InputEvent).isComposing || this.composing || isComposing()) return;
      this.schedule();
    });
    ta.addEventListener('blur', () => this.reset());
    document.addEventListener('mousedown', () => this.reset(), true);
    onCaretMove(() => {
      this.recheck();
      // the caret left the suggestion's paragraph: what was written there is final enough
      const o = this.observed;
      if (o) {
        const now = caretContext(0, 0);
        if (!now || !sameAddr(now.addr, o.p.ctx.addr)) this.endObservation();
      }
    });
    onRelayout(() => this.recheck());
  }

  /** The chosen visible suggestion ('' when none). */
  get suggestion(): string {
    return this.pending ? chosen(this.pending) : '';
  }

  /** All visible suggestions, top first (tests). */
  get suggestions(): string[] {
    return [...(this.pending?.texts ?? [])];
  }

  /** Index of the chosen one (tests). */
  get selected(): number {
    return this.pending?.sel ?? -1;
  }

  /**
   * Keydown, before rhwp and the other shortcuts (hwp-keymap, window capture phase). True when the
   * key was used here: Ctrl+Space asks now; with suggestions shown, Tab accepts the chosen one, Esc
   * closes them, ↑/↓ choose (when there are several).
   */
  handleKey(e: KeyboardEvent): boolean {
    if (MODIFIER_KEYS.has(e.key)) return false;
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    const composingKey = e.isComposing || e.keyCode === 229;
    if (e.code === 'Space' && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (composingKey) this.askAfterComposition = true;
      else this.askNow();
      return true;
    }
    const p = this.pending;
    if (p?.texts.length && plain && !composingKey) {
      if (e.key === 'Escape') {
        this.reset('dismissed');
        return true;
      }
      if (e.key === 'Tab') return this.accept();
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && p.texts.length > 1) {
        const n = p.texts.length;
        p.sel = (p.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        p.moved = true;
        this.show(p);
        return true;
      }
    }
    this.reset(); // any other key: the next input decides whether to ask again
    return false;
  }

  /**
   * Ctrl+Space: ask now (no pause needed, also when the automatic suggestions are turned off). A
   * request already made for this very place is kept (its suggestions are on the way or shown).
   */
  askNow(): void {
    const p = this.pending;
    if (p && this.stillValid(p.ctx)) return;
    this.reset();
    this.stats.explicit++;
    this.fire(true);
  }

  /** Put the chosen suggestion into the document. */
  accept(): boolean {
    const p = this.pending;
    if (!p?.texts.length || !this.stillValid(p.ctx)) {
      this.reset();
      return false;
    }
    const text = chosen(p);
    this.reset(null);
    this.inserting = true;
    let ok = false;
    try {
      ok = insertAtCaret(text);
    } finally {
      this.inserting = false;
    }
    this.observe(p, ok ? 'accepted' : 'ignored');
    if (!ok) return false;
    this.stats.accepted++;
    return true;
  }

  /**
   * Close the box and cancel the timer and any running request. A shown suggestion closed this way
   * counts as `outcome` for the training record (null: the caller reports it).
   */
  reset(outcome: FeedbackOutcome | null = 'ignored'): void {
    window.clearTimeout(this.timer);
    this.timer = 0;
    const p = this.pending;
    this.pending = null;
    if (p?.cancel) {
      p.cancel();
      this.stats.cancels++;
    }
    this.hide();
    if (p?.texts.length && outcome) this.observe(p, outcome);
  }

  // ------------------------------------------------------------ feedback

  /** Watch what happens at a closed suggestion's place (only while the session records). */
  private observe(p: Pending, outcome: FeedbackOutcome): void {
    this.endObservation();
    // dictionary suggestions are not the model's: nothing to record
    if (!p.id || p.local || !p.provider.recording?.() || !p.provider.feedback) return;
    this.observed = { p, outcome, timer: window.setTimeout(() => this.endObservation(), OBSERVE_MS) };
  }

  /** Report the watched suggestion: kept or undone when accepted, else what was written instead. */
  private endObservation(): void {
    const o = this.observed;
    if (!o) return;
    this.observed = null;
    window.clearTimeout(o.timer);
    const { p, outcome } = o;
    const now = paraTextAt(p.ctx.addr);
    const written = now === null ? null : followupOf(p.ctx.para, now, p.ctx.offset);
    // a dictionary line was chosen in a mixed list: for the model, its own top line was passed over
    // and the dictionary text is what was written instead
    const pickedLocal = p.localLines?.has(p.sel) === true;
    const sel = pickedLocal ? p.texts.findIndex((_, i) => !p.localLines!.has(i)) : p.sel;
    if (sel < 0) return;
    const shown = p.texts[sel]!;
    const fb: CompletionFeedback = { outcome: pickedLocal && outcome === 'accepted' ? 'ignored' : outcome, shown };
    if (p.texts.length > 1) {
      fb.rank = sel;
      fb.offered = p.texts.length;
    }
    if (fb.outcome === 'accepted') {
      fb.kept = written !== null && written.startsWith(shown);
      fb.undone = written === '';
    } else if (written !== null) {
      fb.followup = headChars(written, FEEDBACK_MAX_FOLLOWUP);
      fb.typedMatch = Math.max(...p.texts.map((t) => commonStart(written, t)));
    }
    if (!p.provider.recording?.()) return;
    p.provider.feedback?.(p.id!, fb);
    this.stats.feedback++;
  }

  private schedule(): void {
    this.reset();
    if (!this.opts.enabled()) return;
    this.timer = window.setTimeout(() => this.fire(), this.opts.debounceMs ?? DEBOUNCE_MS);
  }

  /** Start a request at the caret (`explicit`: Ctrl+Space, which says why when it cannot). */
  private fire(explicit = false): void {
    this.timer = 0;
    const tell = (text: string) => {
      if (explicit) toast(text);
    };
    if (this.composing || isComposing()) return;
    const why = this.opts.blocked();
    if (why) return tell(why);
    const provider = this.opts.provider();
    if (!provider?.available()) return tell('지금은 자동완성 추천을 쓸 수 없습니다(호스트가 모델이 있는 중계 서버나 단어 사전을 써야 합니다).');
    const ctx = caretContext(COMPLETE_MAX_PREFIX, COMPLETE_MAX_SUFFIX);
    if (!ctx) return tell('이곳에서는 자동완성 추천을 쓸 수 없습니다.');
    const line = [...ctx.para].slice(0, ctx.offset).join('');
    if (codePoints(line.replace(/\s+/g, '')) < COMPLETE_MIN_PREFIX) return tell('추천을 받으려면 이 줄에 글자를 두 자 이상 쓰세요.');
    // not inside a word ("보|고서"), unless asked for
    const after = ctx.suffix[0];
    if (!explicit && after && /[\p{L}\p{N}]/u.test(after) && /[\p{L}\p{N}]$/u.test(line)) return;

    const p: Pending = { ctx, provider, cancel: null, texts: [], sel: 0, local: false, explicit };
    this.pending = p;
    this.stats.requests++;
    const req = { prefix: ctx.prefix, suffix: ctx.suffix };
    let raws: readonly string[] = [];
    let ended = false;
    // answers without the model: the document's phrases first, then the dictionary's words
    let docLines: string[] | null = null;
    const withPhrases = (lines: readonly string[]) => [...(docLines ??= this.opts.phrases?.(req.prefix, req.suffix) ?? []), ...lines];
    const call = provider.request(
      req,
      (got, src) => {
        raws = got.slice(0, COMPLETE_CANDIDATES);
        p.local = src === 'local';
        this.update(p, rankCompletions(p.local ? withPhrases(raws) : raws, req.prefix, req.suffix, { partial: true }), false);
      },
      (ok, reason, result) => {
        ended = true;
        p.cancel = null;
        if (this.pending !== p) return;
        if (!ok) {
          const own = withPhrases([]);
          if (own.length) {
            p.local = true;
            return this.update(p, rankCompletions(own, req.prefix, req.suffix), true);
          }
          this.reset();
          // a model without a dictionary, and LLM suggestions not turned on in this session (0.9.3)
          if (reason === 'model-off') return tell('LLM 추천이 꺼져 있습니다. 공유 패널에서 켜세요.');
          return tell('추천을 받지 못했습니다. 잠시 후 다시 누르세요.');
        }
        if (result) {
          p.localLines = new Set(result.local);
          p.local = result.final.length > 0 && result.local.length === result.final.length;
          return this.update(p, result.final, true);
        }
        if (!raws.length) p.local = true; // nothing came: the document's phrases, if any
        this.update(p, rankCompletions(p.local ? withPhrases(raws) : raws, req.prefix, req.suffix), true);
      },
      explicit ? { explicit: true } : {},
    );
    p.id = call.id;
    if (!ended) p.cancel = () => call.cancel();
  }

  /**
   * New suggestions for request `p`; `final` when the stream ended (no result closes the box). The
   * chosen one stays chosen while its text grows or the final order moves it.
   */
  private update(p: Pending, texts: string[], final: boolean): void {
    if (this.pending !== p) return;
    if (this.composing || isComposing()) {
      this.stats.duringComposition++;
      return this.reset();
    }
    if (!this.stillValid(p.ctx)) return this.reset();
    if (!texts.length) {
      if (final) {
        this.reset();
        if (p.explicit) toast('추천할 글이 없습니다.');
      }
      return;
    }
    if (!p.texts.length) {
      this.stats.shown++;
      this.endObservation(); // a new suggestion: the previous one's watch ends here
    }
    const was = chosen(p);
    let sel = p.moved && was ? texts.findIndex((t) => t === was || t.startsWith(was) || (final && was.startsWith(t))) : 0;
    if (sel < 0) sel = Math.min(p.sel, texts.length - 1);
    p.texts = texts;
    p.sel = sel;
    this.show(p);
  }

  /** The caret, its paragraph and the editor state are still those of the request. */
  private stillValid(ctx: CaretContext): boolean {
    if (this.opts.blocked()) return false;
    const now = caretContext(0, 0);
    return Boolean(now && now.offset === ctx.offset && now.para === ctx.para && sameAddr(now.addr, ctx.addr));
  }

  private recheck(): void {
    if (this.inserting) return;
    if (this.pending && !this.stillValid(this.pending.ctx)) return this.reset();
    if (this.pending?.texts.length) this.place();
  }

  // ------------------------------------------------------------------ box

  /** The box with `p`'s suggestions, the chosen one marked. */
  private show(p: Pending): void {
    const host = scrollContent();
    if (!host) return;
    if (!this.box) {
      this.box = document.createElement('div');
      this.box.id = 'rc-suggest';
      this.box.innerHTML = '<ol class="rc-suggest-list"></ol><div class="rc-suggest-hint"></div>';
    }
    if (this.box.parentElement !== host) {
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(this.box);
    }
    const list = this.box.firstElementChild as HTMLOListElement;
    list.replaceChildren(
      ...p.texts.map((t, i) => {
        const li = document.createElement('li');
        li.className = 'rc-suggest-text' + (i === p.sel ? ' rc-suggest-sel' : '') + (!p.local && p.localLines?.has(i) ? ' rc-suggest-word' : '');
        li.textContent = t;
        return li;
      }),
    );
    const recording = !p.local && Boolean(p.provider.recording?.());
    // suggestions from the host PC's word dictionary (no model reachable) say so
    (this.box.lastElementChild as HTMLElement).textContent =
      (p.local ? '단어 추천 · ' : '') + (p.texts.length > 1 ? '↑↓ 고르기 · ' : '') + 'Tab 넣기 · Esc 닫기' + (recording ? ' · 기록 중' : '');
    this.box.classList.toggle('rc-suggest-local', p.local);
    this.box.hidden = false;
    this.place();
  }

  private hide(): void {
    if (this.box) this.box.hidden = true;
  }

  /** Under the caret line; above it when that would leave the visible area. */
  private place(): void {
    const box = this.box;
    const host = scrollContent();
    const r = caretScreenRect();
    if (!box || box.hidden || !host || !r) return;
    const gap = 4;
    const maxLeft = Math.max(0, host.clientWidth - box.offsetWidth - 8);
    box.style.left = `${Math.min(Math.max(0, r.left), maxLeft)}px`;
    box.style.top = `${r.top + r.height + gap}px`;
    const view = document.getElementById('scroll-container')?.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (view && b.bottom > view.bottom) box.style.top = `${r.top - box.offsetHeight - gap}px`;
  }
}
