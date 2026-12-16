// Inline autocomplete (docs/autocomplete.md): after typing pauses, ask for a continuation of the
// text at the caret and show it in a small box under the caret line. Tab puts it into the document
// (through the editor's own typing path), Esc or any other key closes it.
//
// Rules (user requirements, 2026-12-15):
// - nothing is requested or shown while the IME composes (compositionstart..compositionend);
// - a request starts only after DEBOUNCE_MS without input, and any new key cancels the pending
//   request at once (the provider aborts it upstream);
// - a suggestion is shown or inserted only while the caret, its paragraph text and the editor
//   state are exactly what the request was made for.

import {
  cleanCompletion,
  codePoints,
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
import { caretContext, caretScreenRect, insertAtCaret, isComposing, onCaretMove, onRelayout, paraTextAt, scrollContent, textarea, type CaretContext } from './rhwp-adapter.ts';

export const DEBOUNCE_MS = 400;
/** How long what happens after a suggestion is watched (docs/autocomplete.md 10). */
export const OBSERVE_MS = 10_000;

/** A started request: how to cancel it, and its id for feedback. */
export interface CompletionCall {
  cancel(): void;
  id?: string;
}

export interface CompletionProvider {
  /** Requests can be made now (e.g. the host reaches a model). */
  available(): boolean;
  /**
   * Start a request. `onText` gets the whole raw text received so far (`src` 'local': from the
   * host PC's word dictionary, not a model), `onEnd` is called once (not after cancel). Returns the
   * cancel function.
   */
  request(ctx: CompletionContext, onText: (raw: string, src?: 'local') => void, onEnd: (ok: boolean, reason?: string) => void): CompletionCall;
  /** Suggestion choices are recorded for training now (the host allowed it, docs/autocomplete.md 10). */
  recording?(): boolean;
  /** What became of a shown suggestion of request `id`. */
  feedback?(id: string, fb: CompletionFeedback): void;
}

/**
 * Test provider (localStorage rc_autocomplete=dummy): streams a fixed sentence after a short delay,
 * starting with the last word before the caret so the echo clean-up is exercised too.
 */
export class DummyProvider implements CompletionProvider {
  requests = 0;
  cancels = 0;
  constructor(private readonly delayMs = 250) {}
  available(): boolean {
    return true;
  }
  request(ctx: CompletionContext, onText: (raw: string) => void, onEnd: (ok: boolean) => void): CompletionCall {
    this.requests++;
    const last = /(\S+)$/.exec(ctx.prefix)?.[1] ?? '';
    const raw = (last ? last + ' ' : '') + '검토 결과를 보고드립니다.';
    // every piece is scheduled now: chained timers are throttled hard in background tabs
    const timers: number[] = [];
    for (let sent = 4, i = 0; ; sent += 4, i++) {
      const upTo = Math.min(raw.length, sent);
      const last = upTo === raw.length;
      timers.push(
        window.setTimeout(() => {
          onText(raw.slice(0, upTo));
          if (last) onEnd(true);
        }, this.delayMs + i * 30),
      );
      if (last) break;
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
  text: string;
  /** The text came from the host's word dictionary. */
  local: boolean;
}

export interface AutocompleteOptions {
  provider: () => CompletionProvider | null;
  /** Why editing is not possible right now (someone else's lock, offline, frozen), or null. */
  blocked: () => string | null;
  /** The user's on/off switch. */
  enabled: () => boolean;
  debounceMs?: number;
}

export class Autocomplete {
  private timer = 0;
  private pending: Pending | null = null;
  private composing = false;
  /** A suggestion that was shown and closed: what happens next at its place is watched (feedback). */
  private observed: { p: Pending; outcome: FeedbackOutcome; timer: number } | null = null;
  private inserting = false;
  private box: HTMLDivElement | null = null;
  /** Diagnostics for tests (window.__rhwpCowork.autocomplete). */
  readonly stats = { requests: 0, cancels: 0, shown: 0, accepted: 0, duringComposition: 0, feedback: 0 };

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

  /** Visible suggestion text ('' when none). */
  get suggestion(): string {
    return this.pending?.text ?? '';
  }

  /**
   * Keydown, before rhwp and the other shortcuts (hwp-keymap, window capture phase).
   * True when the key was used here (Tab accepts, Esc closes a visible suggestion).
   */
  handleKey(e: KeyboardEvent): boolean {
    if (MODIFIER_KEYS.has(e.key)) return false;
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    const composingKey = e.isComposing || e.keyCode === 229;
    if (this.pending?.text && plain && !composingKey && (e.key === 'Tab' || e.key === 'Escape')) {
      if (e.key === 'Escape') {
        this.reset('dismissed');
        return true;
      }
      return this.accept();
    }
    this.reset(); // any other key: the next input decides whether to ask again
    return false;
  }

  /** Put the visible suggestion into the document. */
  accept(): boolean {
    const p = this.pending;
    if (!p?.text || !this.stillValid(p.ctx)) {
      this.reset();
      return false;
    }
    const text = p.text;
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
    if (p?.text && outcome) this.observe(p, outcome);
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
    const fb: CompletionFeedback = { outcome, shown: p.text };
    if (outcome === 'accepted') {
      fb.kept = written !== null && written.startsWith(p.text);
      fb.undone = written === '';
    } else if (written !== null) {
      fb.followup = headChars(written, FEEDBACK_MAX_FOLLOWUP);
      fb.typedMatch = commonStart(written, p.text);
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

  private fire(): void {
    this.timer = 0;
    if (this.composing || isComposing() || this.opts.blocked()) return;
    const provider = this.opts.provider();
    if (!provider?.available()) return;
    const ctx = caretContext(COMPLETE_MAX_PREFIX, COMPLETE_MAX_SUFFIX);
    if (!ctx) return;
    const line = [...ctx.para].slice(0, ctx.offset).join('');
    if (codePoints(line.replace(/\s+/g, '')) < COMPLETE_MIN_PREFIX) return;
    // not inside a word ("보|고서")
    const after = ctx.suffix[0];
    if (after && /[\p{L}\p{N}]/u.test(after) && /[\p{L}\p{N}]$/u.test(line)) return;

    const p: Pending = { ctx, provider, cancel: null, text: '', local: false };
    this.pending = p;
    this.stats.requests++;
    const req = { prefix: ctx.prefix, suffix: ctx.suffix };
    let raw = '';
    let ended = false;
    const call = provider.request(
      req,
      (text, src) => {
        raw = text;
        p.local = src === 'local';
        this.update(p, cleanCompletion(raw, req.prefix, req.suffix, { partial: true }), false);
      },
      (ok) => {
        ended = true;
        p.cancel = null;
        if (this.pending !== p) return;
        if (!ok) return this.reset();
        this.update(p, cleanCompletion(raw, req.prefix, req.suffix), true);
      },
    );
    p.id = call.id;
    if (!ended) p.cancel = () => call.cancel();
  }

  /** New text for request `p`; `final` when the stream ended (an empty result closes the box). */
  private update(p: Pending, text: string, final: boolean): void {
    if (this.pending !== p) return;
    if (this.composing || isComposing()) {
      this.stats.duringComposition++;
      return this.reset();
    }
    if (!this.stillValid(p.ctx)) return this.reset();
    if (!text) {
      if (final) this.reset();
      return;
    }
    if (!p.text) {
      this.stats.shown++;
      this.endObservation(); // a new suggestion: the previous one's watch ends here
    }
    p.text = text;
    this.show(text, p.local, !p.local && Boolean(p.provider.recording?.()));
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
    if (this.pending?.text) this.place();
  }

  // ------------------------------------------------------------------ box

  private show(text: string, local: boolean, recording: boolean): void {
    const host = scrollContent();
    if (!host) return;
    if (!this.box) {
      this.box = document.createElement('div');
      this.box.id = 'rc-suggest';
      this.box.innerHTML = '<span class="rc-suggest-text"></span><span class="rc-suggest-hint">Tab 넣기 · Esc 닫기</span>';
    }
    if (this.box.parentElement !== host) {
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(this.box);
    }
    (this.box.firstElementChild as HTMLElement).textContent = text;
    // suggestions from the host PC's word dictionary (no model reachable) say so
    (this.box.lastElementChild as HTMLElement).textContent = (local ? '단어 추천 · ' : '') + 'Tab 넣기 · Esc 닫기' + (recording ? ' · 기록 중' : '');
    this.box.classList.toggle('rc-suggest-local', local);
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
