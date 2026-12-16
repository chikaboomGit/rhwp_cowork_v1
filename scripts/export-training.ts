// Training data from the relay's training record (autocomplete phase C, docs/autocomplete-data.md,
// docs/자동완성-모델-학습.md): reads the SQLite file written with --train-db (read-only, view v_events)
// and writes JSONL in the conversational formats of TRL's trainers (which Unsloth uses):
//
//   kto   {prompt, completion, label}   suggestions kept (true) or turned down (false)
//   dpo   {prompt, chosen, rejected}    what the user wrote instead vs. the suggestion, and the
//                                       suggestion picked from several vs. the others shown with it
//   sft   {messages}                    kept suggestions and what the user wrote instead
//   stats                               acceptance per model (no document text), for comparing models
//
// The prompt is rebuilt with the recorded prompt version (promptMessages), so training sees what the
// model saw. Not part of the product: run it with Node 24 from this repository, e.g.
//   node scripts/export-training.ts train.sqlite --format kto --since 2027-01-01 --out kto.jsonl
// The output holds document text: keep it where the training record itself may be kept.

import { createHash } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cleanCompletion, codePoints, promptMessages, type ChatMessage } from '../packages/protocol/src/complete.ts';

export type Format = 'kto' | 'dpo' | 'sft';

/** A row of v_events (schema 1 files have no candidates / rank). */
export interface EventRow {
  id: number;
  ts: number;
  session: string;
  user: string;
  model: string;
  prompt_version: number;
  prefix: string;
  suffix: string;
  raw: string;
  shown: string;
  outcome: string;
  kept: number | null;
  undone: number | null;
  typed_match: number | null;
  followup: string | null;
  first_ms: number | null;
  total_ms: number | null;
  finish: string | null;
  candidates?: string | null;
  rank?: number | null;
  /** Schema 3 (0.8.4): JSON array of CandidateScore aligned with candidates, and the samples drawn. */
  scores?: string | null;
  samples?: number | null;
}

/** One shown suggestion's scores (train-store.ts CandidateScore). */
interface Score {
  k?: string;
  s?: number;
  p?: number;
  q?: number;
  f?: string;
}

function parseScores(s: string | null | undefined): Score[] {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? (x as Score) : {})) : [];
  } catch {
    return [];
  }
}

export interface ExportOptions {
  format: Format;
  /** KTO: suggestions passed over without Esc count as unwanted too (weak signal, off by default). */
  ignoredAsNegative?: boolean;
  /** KTO: the other suggestions shown next to a kept or turned-down one count as unwanted (off by default). */
  unchosenAsNegative?: boolean;
}

type Turn = ChatMessage | { role: 'assistant'; content: string };
export type Example =
  | { prompt: Turn[]; completion: Turn[]; label: boolean }
  | { prompt: Turn[]; chosen: Turn[]; rejected: Turn[] }
  | { messages: Turn[] };

/** What one record says: texts the user wanted and texts they did not (both relative to the prompt). */
export interface Signals {
  prompt: ChatMessage[];
  /** The suggestion was right: accepted and kept, or typed by hand as suggested. */
  goodShown: boolean;
  /** The suggestion was turned down: Esc, accepted then undone, or (optionally) passed over. */
  badShown: boolean;
  /** What the user wrote at the caret instead (cleaned like a suggestion), if it differs from the suggestion. */
  written: string | null;
  /** The other suggestions shown with this one. */
  others: string[];
}

const assistant = (content: string): Turn[] => [{ role: 'assistant', content }];

function parseCandidates(s: string | null | undefined): string[] {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
  } catch {
    return [];
  }
}

/** One text is the start of the other (a suggestion may have been taken before it was complete). */
const overlaps = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** The signals in a record, or null when it holds none (unknown prompt version, expired, nothing known). */
export function signals(row: EventRow, opts: Pick<ExportOptions, 'ignoredAsNegative'> = {}): Signals | null {
  const prompt = promptMessages(row.prompt_version, { prefix: row.prefix, suffix: row.suffix });
  if (!prompt || !row.shown || row.outcome === 'expired') return null;
  const shown = row.shown;
  const others = parseCandidates(row.candidates).filter((c) => !overlaps(c, shown));
  let goodShown = false;
  let badShown = false;
  let written: string | null = null;
  if (row.outcome === 'accepted') {
    if (row.undone === 1) badShown = true;
    else if (row.kept !== 0) goodShown = true; // kept === 0 without undo: changed afterwards, no clear signal
  } else {
    const typed = row.followup ? cleanCompletion(row.followup, row.prefix, row.suffix) : '';
    if (typed && typed.startsWith(shown)) goodShown = true; // typed the suggestion by hand
    else if (typed && codePoints(typed) >= 2 && !shown.startsWith(typed)) written = typed;
    if (!goodShown) badShown = row.outcome === 'dismissed' || (row.outcome === 'ignored' && !!opts.ignoredAsNegative);
  }
  if (!goodShown && !badShown && !written) return null;
  return { prompt, goodShown, badShown, written, others };
}

/** The training examples one record gives in `format` (none, one or several). */
export function examplesFor(row: EventRow, opts: ExportOptions): Example[] {
  const s = signals(row, opts);
  if (!s) return [];
  const { prompt } = s;
  const out: Example[] = [];
  if (opts.format === 'kto') {
    if (s.goodShown) out.push({ prompt, completion: assistant(row.shown), label: true });
    if (s.badShown) out.push({ prompt, completion: assistant(row.shown), label: false });
    if (opts.unchosenAsNegative && (s.goodShown || s.badShown || s.written)) {
      for (const o of s.others) out.push({ prompt, completion: assistant(o), label: false });
    }
  } else if (opts.format === 'dpo') {
    if (s.written) out.push({ prompt, chosen: assistant(s.written), rejected: assistant(row.shown) });
    if (s.goodShown) for (const o of s.others) out.push({ prompt, chosen: assistant(row.shown), rejected: assistant(o) });
  } else {
    const target = s.goodShown ? row.shown : s.written;
    if (target) out.push({ messages: [...prompt, ...assistant(target)] });
  }
  return out;
}

/** Records in the file between `since` and `until` (ms) for `model`, oldest first. */
export function* readEvents(db: DatabaseSync, f: { since?: number; until?: number; model?: string } = {}): Generator<EventRow> {
  const where = ['ts >= ?', 'ts < ?'];
  const args: Array<string | number> = [f.since ?? 0, f.until ?? Number.MAX_SAFE_INTEGER];
  if (f.model) {
    where.push('model = ?');
    args.push(f.model);
  }
  const st = db.prepare(`SELECT * FROM v_events WHERE ${where.join(' AND ')} ORDER BY id`);
  for (const r of st.iterate(...args)) yield r as unknown as EventRow;
}

/** Whether a session goes to the evaluation set (by its tag, so a session never lands in both). */
export function inEvalSet(session: string, share: number): boolean {
  if (!(share > 0)) return false;
  const h = createHash('sha256').update(session).digest();
  return h.readUInt32BE(0) / 2 ** 32 < share;
}

interface ModelStats {
  shown: number;
  accepted: number;
  kept: number;
  undone: number;
  dismissed: number;
  ignored: number;
  expired: number;
  typed: number;
  pickedLower: number;
  firstMs: number[];
}

/** Shown / taken counters of one group of suggestions. */
type Tally = { shown: number; taken: number };
const tally = (m: Map<string, Tally>, key: string, taken: boolean) => {
  const t = m.get(key) ?? { shown: 0, taken: 0 };
  t.shown++;
  if (taken) t.taken++;
  m.set(key, t);
};
const PROB_BUCKETS = ['0.0-0.2', '0.2-0.4', '0.4-0.6', '0.6-0.8', '0.8-1.0'];

/**
 * Acceptance per model (no text), one line each: for comparing a base model with a trained one.
 * With several suggestions per box (0.8.3+), how often each position was taken; with scores (0.8.4+),
 * how often suggestions were taken per agreement and per probability: where the quality bar
 * (--suggest-min-support / --suggest-min-prob) should go (docs/autocomplete-data.md 4).
 */
export function statsReport(rows: Iterable<EventRow>): string {
  const by = new Map<string, ModelStats>();
  const lists = new Map<string, Tally>(); // how many lines the box had
  const position = new Map<string, Tally>();
  const support = new Map<string, Tally>();
  const prob = new Map<string, Tally>();
  const kind = new Map<string, Tally>();
  for (const r of rows) {
    const cands = parseCandidates(r.candidates);
    if (cands.length && r.outcome !== 'expired') {
      const takenAt = r.outcome === 'accepted' && r.undone !== 1 && r.kept !== 0 ? (r.rank ?? 0) : -1;
      tally(lists, String(cands.length), takenAt >= 0);
      const scores = parseScores(r.scores);
      cands.forEach((_, i) => {
        const taken = i === takenAt;
        tally(position, String(i + 1), taken);
        const sc = scores[i];
        if (!sc) return;
        if (typeof sc.s === 'number') tally(support, sc.s >= 6 ? '6+' : String(sc.s), taken);
        if (typeof sc.p === 'number') tally(prob, PROB_BUCKETS[Math.min(4, Math.floor(sc.p * 5))]!, taken);
        tally(kind, sc.k === 'v' ? 'short variant' : 'model', taken);
      });
    }
    let m = by.get(r.model);
    if (!m) by.set(r.model, (m = { shown: 0, accepted: 0, kept: 0, undone: 0, dismissed: 0, ignored: 0, expired: 0, typed: 0, pickedLower: 0, firstMs: [] }));
    if (r.outcome === 'expired') {
      m.expired++;
      continue;
    }
    m.shown++;
    if (r.first_ms !== null) m.firstMs.push(r.first_ms);
    if (r.outcome === 'accepted') {
      m.accepted++;
      if (r.undone === 1) m.undone++;
      else if (r.kept !== 0) m.kept++;
      if ((r.rank ?? 0) > 0) m.pickedLower++;
    } else {
      if (r.outcome === 'dismissed') m.dismissed++;
      else m.ignored++;
      const typed = r.followup ? cleanCompletion(r.followup, r.prefix, r.suffix) : '';
      if (typed && typed.startsWith(r.shown)) m.typed++;
    }
  }
  if (!by.size) return 'no records\n';
  const pct = (a: number, b: number) => (b ? `${Math.round((1000 * a) / b) / 10}%` : '-');
  const lines = ['model\tshown\taccepted\tkept\tundone\tdismissed\tignored\ttyped-as-suggested\tpicked-below-top\texpired\tkept/shown\tmedian-first-ms'];
  for (const [model, m] of [...by].sort((a, b) => a[0].localeCompare(b[0]))) {
    const f = m.firstMs.sort((a, b) => a - b);
    const med = f.length ? String(f[Math.floor(f.length / 2)]) : '-';
    lines.push([model, m.shown, m.accepted, m.kept, m.undone, m.dismissed, m.ignored, m.typed, m.pickedLower, m.expired, pct(m.kept, m.shown), med].join('\t'));
  }
  const section = (title: string, m: Map<string, Tally>, order?: string[]) => {
    if (!m.size) return;
    lines.push('', `${title}\tshown\ttaken\ttaken/shown`);
    const keys = order ? order.filter((k) => m.has(k)) : [...m.keys()].sort((a, b) => parseInt(a) - parseInt(b) || a.localeCompare(b));
    for (const k of keys) {
      const t = m.get(k)!;
      lines.push([k, t.shown, t.taken, pct(t.taken, t.shown)].join('\t'));
    }
  };
  section('lines in box', lists);
  section('position', position);
  section('agreement (samples)', support);
  section('probability', prob, PROB_BUCKETS);
  section('kind', kind, ['model', 'short variant']);
  return lines.join('\n') + '\n';
}

// --------------------------------------------------------------------------- command line

const USAGE = `usage: node scripts/export-training.ts <train.sqlite> --format kto|dpo|sft|stats
       [--out <file.jsonl>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--model <name>]
       [--eval-share 0.1 --eval-out <eval.jsonl>]
       [--ignored-as-negative] [--unchosen-as-negative]   (kto only)
       [--no-dedupe]`;

export interface Cli {
  db: string;
  format: Format | 'stats';
  out?: string;
  since?: number;
  until?: number;
  model?: string;
  evalShare: number;
  evalOut?: string;
  ignoredAsNegative: boolean;
  unchosenAsNegative: boolean;
  dedupe: boolean;
}

/** A local calendar day (YYYY-MM-DD) as ms. */
function day(s: string, flag: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const t = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : NaN;
  if (!Number.isFinite(t)) throw new Error(`${flag}: expected YYYY-MM-DD, got ${s}`);
  return t;
}

export function parseCli(argv: string[]): Cli {
  const c: Partial<Cli> & { evalShare: number; ignoredAsNegative: boolean; unchosenAsNegative: boolean; dedupe: boolean } = {
    evalShare: 0,
    ignoredAsNegative: false,
    unchosenAsNegative: false,
    dedupe: true,
  };
  const rest = [...argv];
  const value = (flag: string): string => {
    const v = rest.shift();
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  while (rest.length) {
    let a = rest.shift()!;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0) {
      rest.unshift(a.slice(eq + 1));
      a = a.slice(0, eq);
    }
    switch (a) {
      case '--format': {
        const f = value(a);
        if (!['kto', 'dpo', 'sft', 'stats'].includes(f)) throw new Error(`--format: kto, dpo, sft or stats, not ${f}`);
        c.format = f as Cli['format'];
        break;
      }
      case '--out': c.out = value(a); break;
      case '--since': c.since = day(value(a), a); break;
      case '--until': c.until = day(value(a), a) + 86_400_000; break; // through that day
      case '--model': c.model = value(a); break;
      case '--eval-share': {
        const v = Number(value(a));
        if (!(v >= 0 && v < 1)) throw new Error('--eval-share: a number from 0 to below 1');
        c.evalShare = v;
        break;
      }
      case '--eval-out': c.evalOut = value(a); break;
      case '--ignored-as-negative': c.ignoredAsNegative = true; break;
      case '--unchosen-as-negative': c.unchosenAsNegative = true; break;
      case '--no-dedupe': c.dedupe = false; break;
      default:
        if (a.startsWith('--') || c.db) throw new Error(`unknown argument: ${a}`);
        c.db = a;
    }
  }
  if (!c.db) throw new Error('the training record file is missing');
  if (!c.format) throw new Error('--format is missing');
  if (c.evalShare > 0 && !c.evalOut) throw new Error('--eval-share needs --eval-out');
  if (c.evalOut && !(c.evalShare > 0)) throw new Error('--eval-out needs --eval-share');
  if (c.format === 'stats' && (c.out || c.evalOut)) throw new Error('--format stats prints to the screen (no --out)');
  if (c.format !== 'kto' && (c.ignoredAsNegative || c.unchosenAsNegative)) throw new Error('--ignored-as-negative / --unchosen-as-negative are for --format kto');
  return c as Cli;
}

/** Runs the export; returns the summary printed on stderr. */
export function run(c: Cli, stdout: (s: string) => void = (s) => process.stdout.write(s)): string {
  const db = new DatabaseSync(c.db, { readOnly: true });
  try {
    const rows = readEvents(db, c);
    if (c.format === 'stats') {
      stdout(statsReport(rows));
      return '';
    }
    const opts: ExportOptions = { format: c.format, ignoredAsNegative: c.ignoredAsNegative, unchosenAsNegative: c.unchosenAsNegative };
    const fd = c.out ? openSync(c.out, 'w') : null;
    const evalFd = c.evalOut ? openSync(c.evalOut, 'w') : null;
    const seen = new Set<string>();
    let records = 0;
    let used = 0;
    let unknownPrompt = 0;
    let train = 0;
    let evalN = 0;
    let dup = 0;
    const labels = { true: 0, false: 0 };
    try {
      for (const r of rows) {
        records++;
        if (!promptMessages(r.prompt_version, { prefix: '', suffix: '' })) {
          unknownPrompt++;
          continue;
        }
        const ex = examplesFor(r, opts);
        if (ex.length) used++;
        const toEval = inEvalSet(r.session, c.evalShare);
        for (const e of ex) {
          const line = JSON.stringify(e) + '\n';
          if (c.dedupe) {
            const h = createHash('sha256').update(line).digest('base64');
            if (seen.has(h)) {
              dup++;
              continue;
            }
            seen.add(h);
          }
          if ('label' in e) labels[e.label ? 'true' : 'false']++;
          if (toEval) {
            evalN++;
            writeSync(evalFd!, line);
          } else {
            train++;
            if (fd !== null) writeSync(fd, line);
            else stdout(line);
          }
        }
      }
    } finally {
      if (fd !== null) closeSync(fd);
      if (evalFd !== null) closeSync(evalFd);
    }
    const parts = [`${records} record(s), ${used} with a signal`, `${train} example(s)${c.evalOut ? ` + ${evalN} for evaluation` : ''}`];
    if (c.format === 'kto') parts.push(`label true ${labels.true} / false ${labels.false}`);
    if (dup) parts.push(`${dup} duplicate(s) left out`);
    if (unknownPrompt) parts.push(`${unknownPrompt} with an unknown prompt version left out`);
    return parts.join(', ');
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let cli: Cli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n${USAGE}\n`);
    process.exit(2);
  }
  try {
    const summary = run(cli);
    if (summary) process.stderr.write(`${summary}\n`);
  } catch (err) {
    process.stderr.write(`export failed: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
