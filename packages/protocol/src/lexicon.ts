// Word dictionary for the host's fallback suggestions (docs/autocomplete.md 9, user decisions
// 2026-12-16): splitting text into eojeols (Korean words between spaces), finding what was newly
// typed, the word sequences the host's SQLite dictionary counts (server/local-suggest.ts) and the
// words around a caret. Pure: no DOM, no Node APIs.
//
// A sequence never crosses a sentence break: anything between two words other than spaces and one
// comma (".", "?", ")", a line break ...). Words with digits are not learned (dates and amounts
// would be suggested wrong) and break a sequence too, as do overlong ones.

/** Longest word kept (code units). */
export const LEX_MAX_WORD = 30;
/** Shortest paragraph learned from a document (code points). */
export const LEX_MIN_PARA = 4;

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}·'’-]*/gu;
/** What may stand between two words of one sequence. */
const JOIN = /^[^\S\n]*,?[^\S\n]*$/;

export interface Token {
  w: string;
  start: number;
  end: number;
  /** Sequence number: tokens with the same `seg` follow each other in one sentence. */
  seg: number;
}

function learnableWord(w: string): boolean {
  return w.length <= LEX_MAX_WORD && !/\p{N}/u.test(w);
}

/** Words of `text` with their positions; unlearnable words only break sequences. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let seg = 0;
  let prevEnd = -1;
  for (const m of text.matchAll(WORD)) {
    const w = m[0].replace(/['’·-]+$/u, '');
    const start = m.index;
    const end = start + w.length;
    if (prevEnd >= 0 && !JOIN.test(text.slice(prevEnd, start))) seg++;
    prevEnd = start + m[0].length;
    if (!learnableWord(w)) {
      seg++;
      continue;
    }
    out.push({ w: w.normalize('NFC'), start, end, seg });
  }
  return out;
}

export interface Grams {
  words: string[];
  /** [w1, w2, w3]: w3 followed w1 w2; w1 = '' for a pair (w2 then w3). */
  next: Array<[string, string, string]>;
}

/**
 * Words of `text` that end after position `from`, with the pairs and triples ending in them. A
 * word touching the end of `text` counts only when `final` (a whole paragraph): while typing it
 * may still grow.
 */
export function gramsOf(text: string, from = 0, final = true): Grams {
  const toks = tokenize(text);
  const g: Grams = { words: [], next: [] };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.end <= from) continue;
    if (!final && t.end >= text.length) continue;
    g.words.push(t.w);
    const a = toks[i - 1];
    if (a && a.seg === t.seg) {
      g.next.push(['', a.w, t.w]);
      const b = toks[i - 2];
      if (b && b.seg === t.seg) g.next.push([b.w, a.w, t.w]);
    }
  }
  return g;
}

/**
 * Where the newly typed part of `now` starts, given the text before the caret at the previous
 * request (`prev`), or -1 when `now` does not continue it (the caret moved, text was deleted).
 */
export function typedSince(prev: string | undefined, now: string): number {
  if (!prev || prev.length < 4) return -1;
  const anchor = prev.slice(-200);
  const i = now.lastIndexOf(anchor);
  return i < 0 ? -1 : i + anchor.length;
}

export interface CaretWords {
  /** Up to two whole words before the caret in the same sentence (oldest first). */
  ctx: string[];
  /** The word the caret is in, when the caret is right after a letter ('' otherwise). */
  partial: string;
  /** No space before the caret (e.g. right after a comma): a suggestion starts with one. */
  needSpace: boolean;
}

/** The words around the end of `prefix` (the text before the caret). */
export function caretWords(prefix: string): CaretWords {
  const tail = prefix.slice(-300);
  const toks = tokenize(tail);
  const last = toks.at(-1);
  const none: CaretWords = { ctx: [], partial: '', needSpace: false };
  // the caret right after a letter: that word is being typed
  if (/[\p{L}\p{N}\p{M}]$/u.test(tail)) {
    if (!last || last.end !== tail.length) return none; // a word with digits, or overlong
    const ctx = toks.slice(0, -1).filter((t) => t.seg === last.seg).slice(-2).map((t) => t.w);
    return { ctx, partial: last.w, needSpace: false };
  }
  if (!last || !JOIN.test(tail.slice(last.end))) return none; // a new sentence
  const ctx = toks.filter((t) => t.seg === last.seg).slice(-2).map((t) => t.w);
  return { ctx, partial: '', needSpace: !/\s$/u.test(tail) };
}
