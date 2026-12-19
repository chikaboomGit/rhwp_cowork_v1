// The host PC's word dictionary (docs/autocomplete.md 9, user decisions 2026-12-16): an SQLite file
// (userData/autocomplete-local.sqlite) that counts the words people write and which words follow
// which, and suggests from it when no model can be reached (no relay, a relay without a model, the
// model server down or failing). The host's hub answers every editor, so browser participants get
// these suggestions too.
//
// What it holds: word counts and word pairs/triples with counts, and hashes of paragraphs already
// learned (so reopening a document does not count it again). No sentences. It learns from
// - what is typed: each completion request's text before the caret, only the part typed since that
//   user's previous request (lexicon.ts typedSince), only finished words;
// - the opened document: paragraph texts sent once by the host's editor (lexiconSeed).
// Sessions of DRM documents (taken from Hangul) do not learn; they may still use the dictionary.
//
// SQLite is node:sqlite (in Node 24 and in the packaged Electron); WAL mode, so other programs may
// read the file (read-only) while the host runs.

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { caretWords, codePoints, gramsOf, LEX_MIN_PARA, stemForms, stemOf, typedSince, type Grams } from '../../protocol/src/index.ts';

/** What the hub needs from a dictionary (tests may pass a fake). */
export interface LocalSuggester {
  /** A continuation for the caret at the end of `prefix`, or '' (never throws). */
  suggest(prefix: string, suffix: string): string;
  /** Up to `max` different continuations, the likeliest first (never throws). */
  suggestions(prefix: string, suffix: string, max: number): string[];
  /** `key` (a user) asked for a completion with this text before the caret: learn what was typed since. */
  learnTyping(key: string, prefix: string): void;
  /** Paragraph texts of a document; returns how many were new. */
  learnTexts(texts: readonly string[]): number;
  /** `key` left. */
  forget(key: string): void;
}

const DAY = 86_400_000;
/** Longest suggestion (code points), as for the model (COMPLETE_MAX_OUTPUT). */
const MAX_OUT = 80;
/** Words added after the one being completed / after the caret. */
const MAX_NEXT = 3;
/**
 * Next words are scored by "stupid backoff" (Brants et al. 2007; docs/autocomplete.md 15): the share
 * of a word after the last two words, else BACKOFF times its share after the last word, else BACKOFF²
 * times its share after any form of that word's stem. A first word needs FIRST_MIN, each word added
 * after it MORE_MIN (measured with scripts/suggest-eval.ts: longer chains were taken less often, since
 * a suggestion is taken only when all of it is right).
 */
const BACKOFF = 0.4;
const FIRST_MIN = 0.16;
const MORE_MIN = 0.8;
const MAX_TYPED_KEYS = 200;
/** Above this file size, rarely seen entries go first. */
const MAX_BYTES = 50 * 1024 * 1024;

interface Row {
  w: string;
  n: number;
  last: number;
}

export interface LocalSuggestOptions {
  now?: () => number;
  log?: (line: string) => void;
}

export class LocalSuggest implements LocalSuggester {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private typed = new Map<string, string>();
  private q: Record<'word' | 'next' | 'para' | 'touch' | 'prefixWords' | 'nextOf' | 'nextTotal' | 'pair' | 'stemNext' | 'stemTotal', StatementSync>;

  /** Open (or create) the dictionary at `path` (':memory:' for tests); null when it cannot be used. */
  static open(path: string, opts: LocalSuggestOptions = {}): LocalSuggest | null {
    try {
      if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
      return new LocalSuggest(new DatabaseSync(path), opts);
    } catch (err) {
      opts.log?.(`word dictionary not available: ${(err as Error).message}`);
      return null;
    }
  }

  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync, opts: LocalSuggestOptions) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS words (w TEXT PRIMARY KEY, n INTEGER NOT NULL, last INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS next (w1 TEXT NOT NULL, w2 TEXT NOT NULL, w3 TEXT NOT NULL, n INTEGER NOT NULL, last INTEGER NOT NULL,
        PRIMARY KEY (w1, w2, w3)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS paras (h TEXT PRIMARY KEY, last INTEGER NOT NULL) WITHOUT ROWID;
      INSERT OR IGNORE INTO meta VALUES ('schema', '1');
    `);
    this.q = {
      word: db.prepare('INSERT INTO words (w, n, last) VALUES (?, ?, ?) ON CONFLICT (w) DO UPDATE SET n = n + excluded.n, last = excluded.last'),
      next: db.prepare(
        'INSERT INTO next (w1, w2, w3, n, last) VALUES (?, ?, ?, ?, ?) ON CONFLICT (w1, w2, w3) DO UPDATE SET n = n + excluded.n, last = excluded.last',
      ),
      para: db.prepare('INSERT OR IGNORE INTO paras (h, last) VALUES (?, ?)'),
      touch: db.prepare('UPDATE paras SET last = ? WHERE h = ?'),
      prefixWords: db.prepare('SELECT w, n, last FROM words WHERE w > ? AND w < ? ORDER BY n DESC LIMIT 30'),
      nextOf: db.prepare('SELECT w3 AS w, n, last FROM next WHERE w1 = ? AND w2 = ? ORDER BY n DESC LIMIT 5'),
      nextTotal: db.prepare('SELECT COALESCE(SUM(n), 0) AS t FROM next WHERE w1 = ? AND w2 = ?'),
      pair: db.prepare('SELECT n FROM next WHERE w1 = ? AND w2 = ? AND w3 = ?'),
      stemNext: db.prepare(
        "SELECT w3 AS w, SUM(n) AS n, MAX(last) AS last FROM next WHERE w1 = '' AND w2 IN (SELECT value FROM json_each(?)) GROUP BY w3 ORDER BY 2 DESC LIMIT 5",
      ),
      stemTotal: db.prepare("SELECT COALESCE(SUM(n), 0) AS t FROM next WHERE w1 = '' AND w2 IN (SELECT value FROM json_each(?))"),
    };
    this.prune();
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  // ------------------------------------------------------------- learning

  learnTyping(key: string, prefix: string): void {
    const prev = this.typed.get(key);
    this.typed.delete(key);
    this.typed.set(key, prefix.slice(-400));
    if (this.typed.size > MAX_TYPED_KEYS) this.typed.delete(this.typed.keys().next().value!);
    const from = typedSince(prev, prefix);
    if (from < 0) return;
    this.add(gramsOf(prefix, from, false));
  }

  learnTexts(texts: readonly string[]): number {
    const now = this.now();
    let fresh = 0;
    this.tx(() => {
      for (const raw of texts) {
        const text = raw.normalize('NFC').trim();
        if (codePoints(text) < LEX_MIN_PARA) continue;
        const h = createHash('sha256').update(text).digest('base64url').slice(0, 22);
        if (Number(this.q.para.run(h, now).changes) === 0) {
          this.q.touch.run(now, h);
          continue;
        }
        fresh++;
        this.addRows(gramsOf(text), now);
      }
    });
    return fresh;
  }

  forget(key: string): void {
    this.typed.delete(key);
  }

  private add(g: Grams): void {
    if (!g.words.length) return;
    const now = this.now();
    this.tx(() => this.addRows(g, now));
  }

  private addRows(g: Grams, now: number): void {
    const words = new Map<string, number>();
    for (const w of g.words) words.set(w, (words.get(w) ?? 0) + 1);
    for (const [w, n] of words) this.q.word.run(w, n, now);
    const next = new Map<string, number>();
    for (const t of g.next) {
      const k = t.join('\u0000');
      next.set(k, (next.get(k) ?? 0) + 1);
    }
    for (const [k, n] of next) {
      const [w1, w2, w3] = k.split('\u0000') as [string, string, string];
      this.q.next.run(w1, w2, w3, n, now);
    }
  }

  private tx(f: () => void): void {
    try {
      this.db.exec('BEGIN');
      try {
        f();
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      this.log(`word dictionary: ${(err as Error).message}`);
    }
  }

  /** Once a day: drop words seen once long ago; keep the file under MAX_BYTES. */
  private prune(): void {
    const now = this.now();
    try {
      const last = Number((this.db.prepare("SELECT v FROM meta WHERE k = 'pruned'").get() as { v?: string } | undefined)?.v ?? 0);
      if (now - last < DAY) return;
      const old = now - 60 * DAY;
      this.db.prepare('DELETE FROM words WHERE n <= 1 AND last < ?').run(old);
      this.db.prepare('DELETE FROM next WHERE n <= 1 AND last < ?').run(old);
      this.db.prepare('DELETE FROM paras WHERE last < ?').run(now - 365 * DAY);
      const size = (this.db.prepare('SELECT page_count * page_size AS s FROM pragma_page_count(), pragma_page_size()').get() as { s: number }).s;
      if (size > MAX_BYTES) {
        this.db.prepare('DELETE FROM next WHERE n <= 2').run();
        this.db.prepare('DELETE FROM words WHERE n <= 2').run();
        this.db.exec('VACUUM');
      }
      this.db.prepare("INSERT OR REPLACE INTO meta VALUES ('pruned', ?)").run(String(now));
    } catch (err) {
      this.log(`word dictionary: ${(err as Error).message}`);
    }
  }

  // ----------------------------------------------------------- suggesting

  suggest(prefix: string, suffix: string): string {
    return this.suggestions(prefix, suffix, 1)[0] ?? '';
  }

  suggestions(prefix: string, _suffix: string, max: number): string[] {
    try {
      return this.suggestOrThrow(prefix, Math.max(1, max));
    } catch (err) {
      this.log(`word dictionary: ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * The first suggestion is the likeliest word with its likely next words; the others start with
   * the next likeliest first words (completions of the word at the caret, or words seen after the
   * previous ones), each followed by its own likely next words.
   */
  private suggestOrThrow(prefix: string, max: number): string[] {
    const { ctx, partial, needSpace } = caretWords(prefix);
    let firsts: string[];
    if (partial) {
      if (codePoints(partial) < 2) return [];
      firsts = this.completeWords(partial, ctx, max);
    } else if (!ctx.length) {
      return [];
    } else {
      const next = this.nextScored(ctx);
      if (!next.length || next[0]![1] < FIRST_MIN) return [];
      firsts = next.slice(0, max).map(([w]) => w);
    }
    const out: string[] = [];
    for (const first of firsts) {
      // completing a word: only its missing letters (the query takes longer words only)
      let text = partial ? first.slice(partial.length) : first;
      let chain = [...ctx, first].slice(-2);
      const more: string[] = [];
      for (let i = 0; i < (partial ? MAX_NEXT : MAX_NEXT - 1); i++) {
        const [w, score] = this.nextScored(chain)[0] ?? ['', 0];
        if (score < MORE_MIN) break;
        more.push(w);
        chain = [...chain, w].slice(-2);
      }
      if (more.length) text += ' ' + more.join(' ');
      const t = [...text].slice(0, MAX_OUT).join('');
      if (t && !out.includes(t)) out.push(t);
    }
    // a space first when the caret follows punctuation ("결과를," -> " 보고드립니다")
    return !partial && needSpace ? out.map((t) => ' ' + t) : out;
  }

  /** Longer words starting with `partial` (seen twice, or once right after `ctx`), likeliest first. */
  private completeWords(partial: string, ctx: string[], max: number): string[] {
    const rows = this.q.prefixWords.all(partial, `${partial}￿`) as unknown as Row[];
    const now = this.now();
    const scored: Array<{ w: string; score: number }> = [];
    for (const r of rows) {
      const after1 = ctx.length ? this.pairCount('', ctx.at(-1)!, r.w) : 0;
      const after2 = ctx.length === 2 ? this.pairCount(ctx[0]!, ctx[1]!, r.w) : 0;
      if (r.n < 2 && after1 < 1) continue;
      scored.push({ w: r.w, score: r.n * 0.5 ** ((now - r.last) / (90 * DAY)) + 2 * after1 + 4 * after2 });
    }
    // stable: equal scores keep the query's order (most frequent first)
    return scored
      .map((x, i) => ({ ...x, i }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, max)
      .map((x) => x.w);
  }

  /**
   * Words seen at least twice after `ctx`, best first, scored by stupid backoff (BACKOFF): after the
   * last two words, else after the last word, else after any form of its stem ("보고서를" -> "보고서의").
   */
  private nextScored(ctx: string[]): Array<[string, number]> {
    const score = new Map<string, number>();
    const level = (rows: Row[], total: number, weight: number) => {
      for (const r of rows) if (r.n >= 2 && !score.has(r.w)) score.set(r.w, (weight * r.n) / total);
    };
    const total = (st: StatementSync, ...args: string[]) => Number((st.get(...args) as { t: number }).t);
    if (ctx.length === 2) level(this.q.nextOf.all(ctx[0]!, ctx[1]!) as unknown as Row[], total(this.q.nextTotal, ctx[0]!, ctx[1]!), 1);
    const last = ctx.at(-1);
    if (last) {
      level(this.q.nextOf.all('', last) as unknown as Row[], total(this.q.nextTotal, '', last), BACKOFF);
      const forms = JSON.stringify(stemForms(stemOf(last)));
      level(this.q.stemNext.all(forms) as unknown as Row[], total(this.q.stemTotal, forms), BACKOFF ** 2);
    }
    // stable: equal scores keep the longer context first
    return [...score].sort((a, b) => b[1] - a[1]);
  }

  private pairCount(w1: string, w2: string, w3: string): number {
    return Number((this.q.pair.get(w1, w2, w3) as { n?: number } | undefined)?.n ?? 0);
  }
}
