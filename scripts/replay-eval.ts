// Replay evaluation of suggestion settings (docs/autocomplete.md 13, docs/autocomplete-data.md 7):
// sends recorded contexts from the relay's training record to the model server again with given
// sampling settings and quality bars, picks suggestions the way the relay does (StreamSlots,
// pickSuggestions) and measures, without users, how often what the user really wrote was among
// them, how many lines the box would have had, and how long it took.
//
//   RHWP_VLLM_KEY=... node scripts/replay-eval.ts train.sqlite --vllm-url=https://h:8443 [--vllm-model m]
//        [--n 8] [--temperature 0.7] [--top-p 0.95] [--min-p 0] [--logprobs on]
//        [--min-support 2] [--min-prob 0.3] [--limit 200] [--since YYYY-MM-DD] [--concurrency 2] [--timeout 15]
//
// Reference per record: the suggestion when it was kept or typed by hand, else what was written
// instead (signals(), export-training.ts). Prints numbers only, never document text or the key.
// The model server sees the recorded contexts again: run it only where the relay itself may send them.

import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPLETE_MAX_SAMPLES,
  firstWord,
  pickSuggestions,
  StreamSlots,
  type CompletionContext,
  type PickOptions,
  type Sample,
} from '../packages/protocol/src/complete.ts';
import { LlmGateway, type LlmConfig, type LlmFetch } from '../packages/server/src/llm-gateway.ts';
import { readEvents, signals, type EventRow } from './export-training.ts';

export interface Case {
  ctx: CompletionContext;
  /** What the user wanted at the caret. */
  ref: string;
}

/** What one replayed request gave: the samples in arrival order of their slots, and timings. */
export interface Answer {
  samples: Sample[];
  streamed: number[];
  firstMs?: number;
  totalMs: number;
}

/** Records with a reference text (newest `limit` of them). */
export function casesOf(rows: Iterable<EventRow>, limit: number): Case[] {
  const out: Case[] = [];
  for (const r of rows) {
    const s = signals(r);
    if (!s) continue;
    const ref = s.goodShown ? r.shown : s.written;
    if (ref) out.push({ ctx: { prefix: r.prefix, suffix: r.suffix }, ref });
  }
  return out.slice(-limit);
}

/** A suggestion meets the reference: one is the start of the other (spaces at the ends ignored). */
export function hits(suggestion: string, ref: string): boolean {
  const a = suggestion.trim();
  const b = ref.trim();
  return a.length > 0 && b.length > 0 && (a.startsWith(b) || b.startsWith(a));
}

export interface Report {
  cases: number;
  failed: number;
  lines: number[]; // boxes with 0..5 lines
  hit1: number;
  hit3: number;
  hit5: number;
  word1: number; // the top line starts with the reference's first word
  wordAny: number;
  firstMs: number[];
  totalMs: number[];
  distinct: number;
}

/** Score the answers against the references with the relay's pick. */
export function evaluate(cases: readonly Case[], answers: ReadonlyArray<Answer | null>, pick: PickOptions): Report {
  const rep: Report = { cases: cases.length, failed: 0, lines: [0, 0, 0, 0, 0, 0], hit1: 0, hit3: 0, hit5: 0, word1: 0, wordAny: 0, firstMs: [], totalMs: [], distinct: 0 };
  cases.forEach((c, k) => {
    const a = answers[k];
    if (!a) {
      rep.failed++;
      return;
    }
    const list = pickSuggestions(a.samples, c.ctx.prefix, c.ctx.suffix, { ...pick, streamed: a.streamed }).map((x) => x.text);
    rep.lines[Math.min(5, list.length)]!++;
    rep.distinct += new Set(pickSuggestions(a.samples, c.ctx.prefix, c.ctx.suffix, { min: 0, max: 5 }).map((x) => x.text)).size;
    const at = list.findIndex((t) => hits(t, c.ref));
    if (at === 0) rep.hit1++;
    if (at >= 0 && at < 3) rep.hit3++;
    if (at >= 0) rep.hit5++;
    const w = firstWord(c.ref);
    if (w && list[0] && firstWord(list[0]) === w) rep.word1++;
    if (w && list.some((t) => firstWord(t) === w)) rep.wordAny++;
    if (a.firstMs !== undefined) rep.firstMs.push(a.firstMs);
    rep.totalMs.push(a.totalMs);
  });
  return rep;
}

const pct = (a: number, b: number) => (b ? `${Math.round((1000 * a) / b) / 10}%` : '-');
function quantile(xs: number[], q: number): string {
  if (!xs.length) return '-';
  const s = [...xs].sort((a, b) => a - b);
  return String(s[Math.min(s.length - 1, Math.floor(q * s.length))]);
}

/** The report as text (numbers only). */
export function formatReport(r: Report, settings: string): string {
  const ok = r.cases - r.failed;
  return [
    `settings\t${settings}`,
    `cases\t${r.cases} (failed ${r.failed})`,
    `lines in box 0-5\t${r.lines.join('/')}`,
    `distinct suggestions avg\t${ok ? (r.distinct / ok).toFixed(2) : '-'}`,
    `reference in top 1 / 3 / 5\t${pct(r.hit1, ok)} / ${pct(r.hit3, ok)} / ${pct(r.hit5, ok)}`,
    `first word right: top line / any line\t${pct(r.word1, ok)} / ${pct(r.wordAny, ok)}`,
    `first token ms median / p90\t${quantile(r.firstMs, 0.5)} / ${quantile(r.firstMs, 0.9)}`,
    `whole answer ms median / p90\t${quantile(r.totalMs, 0.5)} / ${quantile(r.totalMs, 0.9)}`,
  ].join('\n') + '\n';
}

/** Ask the model server through the relay's own gateway; null when it failed. */
export function ask(g: LlmGateway, ctx: CompletionContext): Promise<Answer | null> {
  return new Promise((done) => {
    const samples: Sample[] = [];
    const slots = new StreamSlots(ctx);
    g.complete(
      'replay',
      ctx,
      (text, i, fin) => {
        const s = (samples[i] ??= { raw: '' });
        if (text) s.raw += text;
        if (fin) Object.assign(s, fin);
        if (text) slots.offer(i, samples.map((x) => x?.raw));
      },
      (ok, _reason, d) => {
        if (!ok || !d) return done(null);
        done({ samples: Array.from(samples, (x) => x ?? { raw: '' }), streamed: slots.order, ...(d.firstMs !== undefined ? { firstMs: d.firstMs } : {}), totalMs: d.totalMs });
      },
    );
  });
}

// --------------------------------------------------------------------------- command line

const USAGE = `usage: RHWP_VLLM_KEY=... node scripts/replay-eval.ts <train.sqlite> --vllm-url=<url> [--vllm-model <name>]
       [--n 8] [--temperature 0.7] [--top-p 0.95] [--min-p 0] [--logprobs on|off]
       [--min-support <n>] [--min-prob <0-1>] [--limit 200] [--since YYYY-MM-DD] [--concurrency 2] [--timeout 15]`;

export interface Cli {
  db: string;
  llm: LlmConfig;
  pick: PickOptions;
  limit: number;
  since?: number;
  concurrency: number;
}

export function parseCli(argv: string[], env: Record<string, string | undefined> = {}): Cli {
  const v: Record<string, string> = {};
  let db = '';
  const rest = [...argv];
  while (rest.length) {
    const a = rest.shift()!;
    if (!a.startsWith('--')) {
      if (db) throw new Error(`unknown argument: ${a}`);
      db = a;
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    const val = eq > 0 ? a.slice(eq + 1) : rest.shift();
    if (val === undefined || val.startsWith('--')) throw new Error(`${name} needs a value`);
    v[name] = val;
  }
  const known = ['--vllm-url', '--vllm-model', '--n', '--temperature', '--top-p', '--min-p', '--logprobs', '--min-support', '--min-prob', '--limit', '--since', '--concurrency', '--timeout'];
  for (const k of Object.keys(v)) if (!known.includes(k)) throw new Error(`unknown argument: ${k}`);
  if (!db) throw new Error('the training record file is missing');
  if (!v['--vllm-url']) throw new Error('--vllm-url is missing');
  const num = (k: string, lo: number, hi: number, int = false): number | undefined => {
    if (v[k] === undefined) return undefined;
    const x = Number(v[k]);
    if (!Number.isFinite(x) || x < lo || x > hi || (int && !Number.isInteger(x))) throw new Error(`${k}: ${lo}..${hi}`);
    return x;
  };
  const logprobs = (v['--logprobs'] ?? 'off') === 'on';
  if (v['--logprobs'] && !['on', 'off'].includes(v['--logprobs'])) throw new Error('--logprobs: on or off');
  const minProb = num('--min-prob', 0, 1);
  if (minProb !== undefined && !logprobs) throw new Error('--min-prob needs --logprobs on');
  const concurrency = num('--concurrency', 1, 16, true) ?? 2;
  const llm: LlmConfig = {
    url: v['--vllm-url'],
    ...(env.RHWP_VLLM_KEY ? { key: env.RHWP_VLLM_KEY } : {}),
    ...(v['--vllm-model'] ? { model: v['--vllm-model'] } : {}),
    candidates: num('--n', 1, COMPLETE_MAX_SAMPLES, true) ?? 8,
    timeoutMs: (num('--timeout', 1, 120) ?? 15) * 1000,
    maxConcurrency: concurrency,
    maxPerHost: concurrency,
    ...(num('--temperature', 0, 2) !== undefined ? { temperature: num('--temperature', 0, 2)! } : {}),
    ...(num('--top-p', 0.01, 1) !== undefined ? { topP: num('--top-p', 0.01, 1)! } : {}),
    ...(num('--min-p', 0, 1) ? { minP: num('--min-p', 0, 1)! } : {}),
    ...(logprobs ? { logprobs: true } : {}),
  };
  const minSupport = num('--min-support', 1, COMPLETE_MAX_SAMPLES, true);
  const pick: PickOptions = { ...(minSupport !== undefined ? { minSupport } : {}), ...(minProb !== undefined ? { minProb } : {}) };
  let since: number | undefined;
  if (v['--since']) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v['--since']);
    if (!m) throw new Error('--since: YYYY-MM-DD');
    since = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  }
  return { db, llm, pick, limit: num('--limit', 1, 100_000, true) ?? 200, ...(since !== undefined ? { since } : {}), concurrency };
}

async function main(c: Cli): Promise<void> {
  const db = new DatabaseSync(c.db, { readOnly: true });
  let cases: Case[];
  try {
    cases = casesOf(readEvents(db, c.since !== undefined ? { since: c.since } : {}), c.limit);
  } finally {
    db.close();
  }
  const g = new LlmGateway(c.llm, ((url, init) => fetch(url, init)) as LlmFetch);
  const check = await g.check();
  if (!check.ok) throw new Error(`model server: ${check.detail}`);
  const answers: Array<Answer | null> = new Array(cases.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: c.concurrency }, async () => {
      while (next < cases.length) {
        const k = next++;
        answers[k] = await ask(g, cases[k]!.ctx);
        if ((k + 1) % 20 === 0) process.stderr.write(`${k + 1}/${cases.length}\n`);
      }
    }),
  );
  const settings = `${g.describe().replace(/^llm \S+, /, '').replace(/, key [^,]+/, '')}; bar ${JSON.stringify(c.pick)}`;
  process.stdout.write(formatReport(evaluate(cases, answers, c.pick), settings));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let cli: Cli;
  try {
    cli = parseCli(process.argv.slice(2), process.env);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n${USAGE}\n`);
    process.exit(2);
  }
  main(cli).catch((err: unknown) => {
    process.stderr.write(`replay failed: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
