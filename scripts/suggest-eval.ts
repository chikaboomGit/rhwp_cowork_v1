// Word-suggestion check (docs/autocomplete.md 15): how many keystrokes the host PC's own suggestions
// (word dictionary, phrases of the open document) would save on given documents. Nothing is sent or
// written; prints numbers only.
//
//   node scripts/suggest-eval.ts <file|folder>... [--no-phrases] [--no-dictionary]
//
// Files: .txt (one paragraph per line) or .hwp/.hwpx (body paragraphs, read with vendor/rhwp/pkg).
// Leave one out: each document is written again from its first paragraph, with a dictionary learnt
// from the other documents and, as the hub does, from what was typed before each request; phrases
// come from its paragraphs written so far. Where the editor asks (after a space or punctuation, two
// characters into the paragraph) the user takes the suggestion the text really goes on with that
// saves the most keys (Tab, plus one ↓ per place down the list): an upper bound, as keystroke-saving
// studies measure it. Keys: a Hangul syllable costs its jamo on the 2-set keyboard (ㅘ, ㄳ ... two),
// anything else one.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codePoints,
  COMPLETE_CANDIDATES,
  COMPLETE_MAX_PREFIX,
  COMPLETE_MIN_PREFIX,
  documentPhrases,
  phraseCorpus,
  rankCompletions,
  tailChars,
} from '../packages/protocol/src/index.ts';
import { LocalSuggest } from '../packages/server/src/local-suggest.ts';

/** ㅘ ㅙ ㅚ ㅝ ㅞ ㅟ ㅢ (medial index) and ㄳ ㄵ ㄶ ㄺ ㄻ ㄼ ㄽ ㄾ ㄿ ㅀ ㅄ (final index): two keys each. */
const TWO_KEY_MEDIAL = new Set([9, 10, 11, 14, 15, 16, 19]);
const TWO_KEY_FINAL = new Set([3, 5, 6, 9, 10, 11, 12, 13, 14, 15, 18]);

/** Keys pressed to type `s` (2-set Hangul keyboard; shift not counted). */
export function keystrokes(s: string): number {
  let k = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)! - 0xac00;
    if (c < 0 || c >= 11172) {
      k++;
      continue;
    }
    const medial = Math.floor(c / 28) % 21;
    const final = c % 28;
    k += 1 + (TWO_KEY_MEDIAL.has(medial) ? 2 : 1) + (final === 0 ? 0 : TWO_KEY_FINAL.has(final) ? 2 : 1);
  }
  return k;
}

export interface EvalStats {
  /** Keys to type everything by hand. */
  keys: number;
  /** Keys saved by taken suggestions (their keys minus Tab and ↓ presses). */
  saved: number;
  asked: number;
  /** Requests with at least one suggestion. */
  shown: number;
  taken: number;
  /** Taken suggestions that were first in the box. */
  top: number;
  /** Taken suggestions that were document phrases. */
  phrases: number;
}

export const emptyStats = (): EvalStats => ({ keys: 0, saved: 0, asked: 0, shown: 0, taken: 0, top: 0, phrases: 0 });

/** The text before the caret at the end of `text`, after the paragraphs `written` (as caretContext builds it). */
function before(written: readonly string[], text: string): string {
  let s = text;
  for (let i = written.length - 1; i >= 0 && s.length < COMPLETE_MAX_PREFIX; i--) s = written[i] + '\n' + s;
  return tailChars(s, COMPLETE_MAX_PREFIX);
}

/** Writes `paras` again one character at a time, taking suggestions where they fit (adds to `st`). */
export function writeAgain(paras: readonly string[], dict: LocalSuggest | null, phrases: boolean, st: EvalStats): void {
  const written: string[] = [];
  let corpus = '';
  for (const para of paras) {
    const chars = [...para];
    st.keys += keystrokes(para);
    let text = '';
    let i = 0;
    while (i < chars.length) {
      if (i > 0 && /[^\p{L}\p{N}]/u.test(chars[i - 1]!) && codePoints(text.replace(/\s+/g, '')) >= COMPLETE_MIN_PREFIX) {
        st.asked++;
        const prefix = before(written, text);
        dict?.learnTyping('u', prefix);
        const doc = phrases ? documentPhrases(corpus, prefix, '') : [];
        const words = dict ? dict.suggestions(prefix, '', COMPLETE_CANDIDATES) : [];
        const list = rankCompletions([...doc, ...words], prefix, '');
        if (list.length) {
          st.shown++;
          const rest = chars.slice(i).join('');
          let best = -1;
          let gain = 0;
          list.forEach((t, k) => {
            const g = keystrokes(t) - 1 - k;
            if (rest.startsWith(t) && g > gain) [best, gain] = [k, g];
          });
          if (best >= 0) {
            const t = list[best]!;
            st.taken++;
            st.saved += gain;
            if (best === 0) st.top++;
            if (doc.includes(t)) st.phrases++;
            text += t;
            i += codePoints(t);
            continue;
          }
        }
      }
      text += chars[i];
      i++;
    }
    written.push(para);
    if (phrases) corpus = corpus ? `${corpus}\n${phraseCorpus([para])}` : phraseCorpus([para]);
  }
}

async function readDocument(path: string): Promise<string[]> {
  if (extname(path).toLowerCase() === '.txt') {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
  const pkg = new URL('../vendor/rhwp/pkg/', import.meta.url);
  const rhwp = await import(new URL('rhwp.js', pkg).href);
  rhwp.initSync({ module: readFileSync(new URL('rhwp_bg.wasm', pkg)) });
  const doc = new rhwp.HwpDocument(new Uint8Array(readFileSync(path)));
  const out: string[] = [];
  for (let s = 0; s < doc.getSectionCount(); s++) {
    for (let p = 0; p < doc.getParagraphCount(s); p++) {
      const len = doc.getParagraphLength(s, p);
      const t = len > 0 ? String(doc.getTextRange(s, p, 0, len)).trim() : '';
      if (t) out.push(t);
    }
  }
  return out;
}

function documentsIn(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (!statSync(a).isDirectory()) out.push(a);
    else for (const f of readdirSync(a).sort()) if (/\.(txt|hwpx?)$/i.test(f)) out.push(join(a, f));
  }
  return out;
}

const pct = (a: number, b: number): string => (b ? ((100 * a) / b).toFixed(1) : '0.0') + '%';

async function main(argv: string[]): Promise<number> {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const unknown = [...flags].filter((f) => f !== '--no-phrases' && f !== '--no-dictionary');
  const files = documentsIn(argv.filter((a) => !a.startsWith('--')));
  if (unknown.length || files.length < 2) {
    console.error('usage: node scripts/suggest-eval.ts <file|folder>... [--no-phrases] [--no-dictionary]  (two documents or more)');
    return 2;
  }
  const docs = await Promise.all(files.map(readDocument));
  const total = emptyStats();
  for (let d = 0; d < docs.length; d++) {
    const dict = flags.has('--no-dictionary') ? null : LocalSuggest.open(':memory:');
    dict?.learnTexts(docs.filter((_, o) => o !== d).flat());
    const st = emptyStats();
    writeAgain(docs[d]!, dict, !flags.has('--no-phrases'), st);
    dict?.close();
    for (const k of Object.keys(st) as Array<keyof EvalStats>) total[k] += st[k];
    console.log(`doc ${d + 1}/${docs.length}: keys ${st.keys}, saved ${pct(st.saved, st.keys)}, taken ${st.taken}/${st.shown} boxes`);
  }
  const t = total;
  console.log(
    `total: ${docs.length} documents, ${t.keys} keys | saved ${t.saved} (${pct(t.saved, t.keys)}) | asked ${t.asked}, ` +
      `box ${t.shown} (${pct(t.shown, t.asked)}), taken ${t.taken} (${pct(t.taken, t.shown)} of boxes, first line ${pct(t.top, t.taken)}, phrases ${t.phrases})`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
