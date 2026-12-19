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
  /** The words of the caret's sentence up to the caret, the partial one included (positions in the prefix's last 300 code units). */
  sentence: Token[];
}

/** The words around the end of `prefix` (the text before the caret). */
export function caretWords(prefix: string): CaretWords {
  const tail = prefix.slice(-300);
  const toks = tokenize(tail);
  const last = toks.at(-1);
  const none: CaretWords = { ctx: [], partial: '', needSpace: false, sentence: [] };
  // the caret right after a letter: that word is being typed
  if (/[\p{L}\p{N}\p{M}]$/u.test(tail)) {
    if (!last || last.end !== tail.length) return none; // a word with digits, or overlong
    const sentence = toks.filter((t) => t.seg === last.seg);
    const ctx = sentence.slice(0, -1).slice(-2).map((t) => t.w);
    return { ctx, partial: last.w, needSpace: false, sentence };
  }
  if (!last || !JOIN.test(tail.slice(last.end))) return none; // a new sentence
  const sentence = toks.filter((t) => t.seg === last.seg);
  const ctx = sentence.slice(-2).map((t) => t.w);
  return { ctx, partial: '', needSpace: !/\s$/u.test(tail), sentence };
}

// ------------------------------------------------ stems (docs/autocomplete.md 15)
//
// Korean nouns take particles without a space ("보고서를", "보고서의"), so each form is counted as a
// word of its own and what follows one form is rarely seen. When too little followed the word at the
// caret, the dictionary also looks at what followed its other forms. Only particles are stripped (no
// verb endings, no analyser): which one fits depends on whether the stem ends in a consonant.

/** Particles: [text, after a final consonant (true), after a vowel (false), after either (null)], longest first. */
const PARTICLES: ReadonlyArray<readonly [string, boolean | null]> = [
  ['에서는', null], ['에서도', null], ['에서의', null], ['에게서', null], ['에게는', null], ['에게도', null],
  ['으로서', true], ['으로써', true], ['으로는', true], ['으로도', true], ['으로의', true],
  ['에게', null], ['에서', null], ['에는', null], ['에도', null], ['에의', null], ['까지', null], ['부터', null],
  ['보다', null], ['처럼', null], ['마다', null], ['으로', true], ['과는', true], ['과의', true], ['과도', true],
  ['로서', false], ['로써', false], ['로는', false], ['로도', false], ['로의', false], ['와는', false], ['와의', false], ['와도', false],
  ['에', null], ['의', null], ['도', null], ['만', null], ['이', true], ['을', true], ['은', true], ['과', true],
  ['로', false], ['가', false], ['를', false], ['는', false], ['와', false],
];

/** Final consonant of the last syllable: 0 none, 8 ㄹ, other numbers the rest; -1 not a Hangul syllable. */
function finalOf(s: string): number {
  const c = (s.codePointAt(s.length - 1) ?? 0) - 0xac00;
  return c >= 0 && c < 11172 ? c % 28 : -1;
}

/** Whether particle `p` (PARTICLES entry) can follow `stem`; "로" forms also follow ㄹ. */
function fits(stem: string, p: readonly [string, boolean | null]): boolean {
  const f = finalOf(stem);
  if (f < 0) return false;
  if (p[1] === null) return true;
  if (p[0].startsWith('로') && f === 8) return true;
  return p[1] === (f > 0);
}

/** `w` without its particle (the stem keeps at least two syllables), else `w`. */
export function stemOf(w: string): string {
  for (const p of PARTICLES) {
    if (!w.endsWith(p[0])) continue;
    const stem = w.slice(0, -p[0].length);
    if ([...stem].length >= 2 && fits(stem, p)) return stem;
  }
  return w;
}

/** `stem` and its forms with each particle that fits it. */
export function stemForms(stem: string): string[] {
  return [stem, ...PARTICLES.filter((p) => fits(stem, p)).map((p) => stem + p[0])];
}
