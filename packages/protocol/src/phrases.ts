// Phrases of the open document (docs/autocomplete.md 15, user decision 2026-12-19): when the last
// words before the caret were written elsewhere in the document, what followed them there is offered
// as well, the longest match first (like infini-gram's longest-suffix lookup). Each editor looks in
// its own copy of the document; nothing is stored or sent. Pure: no DOM, no Node APIs.

import { codePoints, COMPLETE_MAX_OUTPUT } from './complete.ts';
import { caretWords } from './lexicon.ts';

/**
 * Words before the caret that must match: the longest tried first, the fewest accepted. A match of
 * only KEY_MIN words must have been followed by the same phrase at least twice. Measured with
 * scripts/suggest-eval.ts (docs/autocomplete.md 15): one sighting gave about 1.5 times the boxes
 * nobody took for little gain.
 */
const KEY_MAX = 6;
const KEY_MIN = 2;
/** Most words in one phrase (it also ends with its sentence or paragraph); its first two words are offered too. */
const PHRASE_WORDS = 6;
const SHORT = /^\s*\S+(?:\s+\S+)?/;
/** Phrases in the box at most; the dictionary's words fill the rest. */
export const PHRASE_MAX = 3;

const squeeze = (s: string): string => s.normalize('NFC').replace(/[^\S\n]+/g, ' ');

/** The text phrases are looked up in: one paragraph per line, runs of spaces as one. */
export function phraseCorpus(texts: Iterable<string>): string {
  const out: string[] = [];
  for (const t of texts) out.push(squeeze(t).trim());
  return out.join('\n');
}

/** What follows position `at` of the corpus, up to the end of its sentence, paragraph or PHRASE_WORDS words. */
function phraseAt(corpus: string, at: number): string {
  const nl = corpus.indexOf('\n', at);
  let s = corpus.slice(at, nl < 0 ? undefined : nl);
  const stop = /[.?!。](?=\s|$)/u.exec(s);
  if (stop) s = s.slice(0, stop.index + 1);
  let n = 0;
  for (const m of s.matchAll(/\S+/g)) {
    if (++n < PHRASE_WORDS) continue;
    s = s.slice(0, m.index + m[0].length);
    break;
  }
  s = [...s].slice(0, COMPLETE_MAX_OUTPUT).join('').trimEnd();
  return /[\p{L}\p{N}]/u.test(s) && codePoints(s.trim()) >= 2 ? s : '';
}

/**
 * Continuations of the caret's sentence found in `corpus` (phraseCorpus), at most `max`: those after
 * the longest matching run of words first (at least KEY_MIN words), then the most frequent, each
 * followed by its first two words when it is longer. A phrase whose first word already
 * follows the caret is left out (that includes the caret's own place).
 */
export function documentPhrases(corpus: string, prefix: string, suffix: string, max = PHRASE_MAX): string[] {
  const line = squeeze(prefix.slice(prefix.lastIndexOf('\n') + 1)).slice(-300);
  const { sentence } = caretWords(line);
  if (sentence.length < KEY_MIN || !corpus) return [];
  const next = /^\S+/.exec(squeeze(suffix.split('\n', 1)[0]!).trimStart())?.[0];
  const out: string[] = [];
  for (let k = Math.min(KEY_MAX, sentence.length); k >= KEY_MIN && out.length < max; k--) {
    const key = line.slice(sentence[sentence.length - k]!.start);
    const found = new Map<string, number>();
    for (let i = corpus.indexOf(key); i >= 0; i = corpus.indexOf(key, i + 1)) {
      if (i > 0 && /[\p{L}\p{N}\p{M}]/u.test(corpus[i - 1]!)) continue; // inside a longer word
      const p = phraseAt(corpus, i + key.length);
      if (!p || (next && p.trimStart().startsWith(next))) continue;
      found.set(p, (found.get(p) ?? 0) + 1);
    }
    // most frequent first; ties keep the order in the document
    for (const [p, n] of [...found].sort((a, b) => b[1] - a[1])) {
      if (k === KEY_MIN && n < 2) continue;
      for (const q of [p, SHORT.exec(p)![0]]) if (out.length < max && !out.includes(q)) out.push(q);
    }
  }
  return out;
}
