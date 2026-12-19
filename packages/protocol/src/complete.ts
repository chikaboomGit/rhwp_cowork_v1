// Inline autocomplete (docs/autocomplete.md): context limits, the prompt the relay sends to the
// model, OpenAI-style SSE parsing and the clean-up of model output. Pure: the editor cleans what
// it shows, the relay builds the prompt and reads the stream.
//
// Lengths are counted in Unicode code points (rhwp offsets are Rust chars, not UTF-16).

/**
 * Context sent with a request: text before and after the caret (paragraphs joined with "\n"). 2000 and
 * 600 until 0.9.4; cut down so less of the document travels (user decision 2026-12-19).
 */
export const COMPLETE_MAX_PREFIX = 500;
export const COMPLETE_MAX_SUFFIX = 200;
/** Longest suggestion put into the document. */
export const COMPLETE_MAX_OUTPUT = 80;
/** No request before this many non-space characters precede the caret in its paragraph. */
export const COMPLETE_MIN_PREFIX = 2;
/** Suggestions offered at once (↑/↓ to choose, user request 2026-12-16): model samples and dictionary words. */
export const COMPLETE_CANDIDATES = 5;
/** At least this many suggestions when there are any (model, then short variants, then the dictionary; user decision 2026-12-16). */
export const COMPLETE_MIN_SHOWN = 3;
/** Suggestions that stream while the model writes; the others appear whole once scored (docs/autocomplete.md 13). */
export const COMPLETE_STREAM_SLOTS = 3;
/** Most continuations sampled per request (relay --vllm-n). */
export const COMPLETE_MAX_SAMPLES = 10;
/** Where the caret is in the prompt. */
export const CURSOR_MARK = '⟨커서⟩';

export interface CompletionContext {
  prefix: string;
  suffix: string;
}

export function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Last `n` code points of `s`. */
export function tailChars(s: string, n: number): string {
  const a = [...s];
  return a.length <= n ? s : a.slice(a.length - n).join('');
}

/** First `n` code points of `s`. */
export function headChars(s: string, n: number): string {
  const a = [...s];
  return a.length <= n ? s : a.slice(0, n).join('');
}

/** A request's context within the limits; null when it is not a usable request. */
export function checkCompletionContext(o: unknown): CompletionContext | null {
  if (!o || typeof o !== 'object') return null;
  const { prefix, suffix } = o as Record<string, unknown>;
  if (typeof prefix !== 'string' || typeof suffix !== 'string') return null;
  if (codePoints(prefix) > COMPLETE_MAX_PREFIX || codePoints(suffix) > COMPLETE_MAX_SUFFIX) return null;
  if (!prefix.trim()) return null;
  return { prefix, suffix };
}

// ------------------------------------------------------------------ prompt

export interface ChatMessage {
  role: 'user';
  content: string;
}

/**
 * The chat messages for a fill-in at the caret. Gemma's chat template has no system role,
 * so the rules travel in the user turn.
 */
export function buildCompletionMessages(ctx: CompletionContext): ChatMessage[] {
  const rules = [
    `다음은 한국어 보고서의 일부다. ${CURSOR_MARK} 자리에 들어갈 글만 써라.`,
    '규칙:',
    `- ${CURSOR_MARK} 앞뒤에 이미 있는 글은 다시 쓰지 말고, 그 사이에 들어갈 새 글만 출력한다.`,
    '- 앞 문장의 문체(~함, ~임, ~다, ~습니다 등)와 용어를 그대로 따른다.',
    '- 한 줄로, 길어도 한 문장까지만 쓴다. 설명, 따옴표, 머리말 없이 본문만 쓴다.',
    `- ${CURSOR_MARK} 뒤에 글이 있으면 그 글로 자연스럽게 이어지도록 짧게 채운다.`,
    '',
    '[문서]',
    `${ctx.prefix}${CURSOR_MARK}${ctx.suffix}`,
  ];
  return [{ role: 'user', content: rules.join('\n') }];
}

/** Sampling of a request (relay settings --vllm-n, --vllm-temperature, ..., docs/autocomplete.md 13). */
export interface SamplingOptions {
  /** Continuations sampled in one request (vLLM `n`, 1..COMPLETE_MAX_SAMPLES). */
  n?: number;
  temperature?: number;
  topP?: number;
  /** vLLM `min_p`: drops tokens below this share of the likeliest one (0 = off). */
  minP?: number;
  /** Ask for the log probability of each generated token (quality scores, scoreSamples). */
  logprobs?: boolean;
}

/**
 * Request body for an OpenAI-compatible /v1/chat/completions (vLLM). With `n` > 1 the model samples
 * that many continuations in one request (streamed with their choice index); by default they are
 * sampled a little warmer so they differ (temperature 0.7, top_p 0.95; one sample: 0.2 / 0.9).
 * A number for `s` is `n` (older callers).
 */
export function completionRequestBody(model: string, ctx: CompletionContext, maxTokens = 64, s: SamplingOptions | number = {}): Record<string, unknown> {
  const o: SamplingOptions = typeof s === 'number' ? { n: s } : s;
  const n = Math.max(1, Math.min(COMPLETE_MAX_SAMPLES, Math.floor(o.n ?? 1)));
  return {
    model,
    messages: buildCompletionMessages(ctx),
    stream: true,
    ...(n > 1 ? { n } : {}),
    temperature: o.temperature ?? (n > 1 ? 0.7 : 0.2),
    top_p: o.topP ?? (n > 1 ? 0.95 : 0.9),
    ...(o.minP ? { min_p: o.minP } : {}),
    ...(o.logprobs ? { logprobs: true } : {}),
    max_tokens: maxTokens,
    stop: ['\n'],
  };
}

// --------------------------------------------------------------------- SSE

/** Splits a server-sent-event stream into `data:` payloads (chunks may cut lines anywhere). */
export class SseReader {
  private buf = '';

  /** Payloads of the complete `data:` lines in `chunk` (and what was held back before it). */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      if (line.startsWith('data:')) out.push(line.slice(5).trimStart());
    }
    return out;
  }

  /** A last line without a newline. */
  end(): string[] {
    const rest = this.buf;
    this.buf = '';
    return rest.startsWith('data:') ? [rest.slice(5).trimStart()] : [];
  }
}

export interface StreamDelta {
  /** New text of this event ('' when none). */
  text: string;
  /** `[DONE]`, or a finish reason arrived. */
  done: boolean;
  finish?: string;
}

export interface ChoiceDelta {
  /** Choice index (0 when the server gives none). */
  i: number;
  text: string;
  /** This choice ended. */
  finish?: string;
  /** Log probabilities of the tokens in this event (when asked for: `logprobs`). */
  lp?: number[];
}

/**
 * One `data:` payload of a chat completion stream with any number of choices; `done` only for
 * `[DONE]`. Null when it is not one.
 */
export function parseStreamChoices(data: string): { deltas: ChoiceDelta[]; done: boolean } | null {
  if (data === '[DONE]') return { deltas: [], done: true };
  let o: unknown;
  try {
    o = JSON.parse(data);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const choices = (o as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return null;
  const deltas: ChoiceDelta[] = [];
  for (const raw of choices) {
    const c = raw as { index?: unknown; delta?: { content?: unknown }; text?: unknown; finish_reason?: unknown; logprobs?: { content?: unknown } | null } | null;
    if (!c || typeof c !== 'object') continue;
    const i = Number.isInteger(c.index) && (c.index as number) >= 0 ? (c.index as number) : 0;
    const text = typeof c.delta?.content === 'string' ? c.delta.content : typeof c.text === 'string' ? c.text : '';
    const finish = typeof c.finish_reason === 'string' ? c.finish_reason : undefined;
    const d: ChoiceDelta = { i, text };
    if (finish) d.finish = finish;
    const content = c.logprobs?.content;
    if (Array.isArray(content)) {
      const lp = content.map((t) => (t as { logprob?: unknown } | null)?.logprob).filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x <= 0);
      if (lp.length) d.lp = lp;
    }
    deltas.push(d);
  }
  return { deltas, done: false };
}

/** One `data:` payload of a chat completion stream (first choice only); null when it is not one. */
export function parseStreamData(data: string): StreamDelta | null {
  if (data === '[DONE]') return { text: '', done: true };
  let o: unknown;
  try {
    o = JSON.parse(data);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const choices = (o as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return null;
  const c = choices[0] as { delta?: { content?: unknown }; text?: unknown; finish_reason?: unknown } | undefined;
  if (!c) return { text: '', done: false };
  const t = typeof c.delta?.content === 'string' ? c.delta.content : typeof c.text === 'string' ? c.text : '';
  const finish = typeof c.finish_reason === 'string' ? c.finish_reason : undefined;
  return finish ? { text: t, done: true, finish } : { text: t, done: false };
}

// ---------------------------------------------------------------- clean-up

const WORD_CHAR = /[\p{L}\p{N}]/u;
const LABEL = /^\s*(?:답변|답|출력|결과물|이어\s?쓰기|완성(?:문)?|추천(?:\s?문장)?|빈칸|answer|output|completion)\s*[:：]\s*/i;
const SPECIAL_TOKENS = /<start_of_turn>\s*model|<\/?(?:start_of_turn|end_of_turn|bos|eos|pad|s)>|<\|[^|<>]{1,40}\|>/gi;
const QUOTES: Record<string, string> = { '"': '"', '“': '”', "'": "'", '‘': '’', '「': '」', '『': '』' };

const noSpace = (s: string) => s.replace(/\s+/g, '');

function isBoundary(ch: string | undefined): boolean {
  return ch === undefined || !WORD_CHAR.test(ch);
}

/**
 * How many leading characters of `out` repeat the end of `prefix`: exact or ignoring spaces.
 * An overlap of 2 counts only when it is a whole word of the prefix; shorter ones never do
 * (a model may well start with the syllable the prefix ends with).
 */
function prefixEcho(out: string, prefix: string): number {
  const o = [...out];
  const tail = tailChars(prefix, 400);
  const tailNs = noSpace(tail);
  for (let k = o.length; k >= 2; k--) {
    const head = o.slice(0, k).join('');
    const headNs = noSpace(head);
    if (headNs.length < 2) break;
    if (!tailNs.endsWith(headNs)) continue;
    // the space after the repeated words belongs to the new text ("회의" + "회의 검토" -> " 검토")
    const cut = codePoints(head.trimEnd());
    if ([...headNs].length >= 3) return cut;
    // two letters: only a repeated whole word ("결과를 보고" -> "보고드립니다")
    const word = head.trim();
    const t = tail.trimEnd();
    if (t.endsWith(word) && isBoundary(t[t.length - word.length - 1])) return cut;
  }
  return 0;
}

/** How many trailing characters of `out` repeat the start of `suffix` (same rules as prefixEcho). */
function suffixEcho(out: string, suffix: string): number {
  const o = [...out];
  const head = headChars(suffix, 400);
  const headNs = noSpace(head);
  for (let k = o.length; k >= 2; k--) {
    const end = o.slice(o.length - k).join('');
    const endNs = noSpace(end);
    if (endNs.length < 2) break;
    if (!headNs.startsWith(endNs)) continue;
    const cut = codePoints(end.trimStart());
    if ([...endNs].length >= 3) return cut;
    const word = end.trim();
    const lead = head.length - head.trimStart().length;
    if (head.trimStart().startsWith(word) && isBoundary(head[lead + word.length])) return cut;
  }
  return 0;
}

export interface CleanOptions {
  /** The stream has not ended: hold back text that may still turn out to repeat the prefix. */
  partial?: boolean;
  maxChars?: number;
}

/**
 * Model output -> the text to put at the caret ('' = nothing worth showing).
 * Removes chat tokens, labels, quotes and code fences, keeps the first line, and cuts what
 * the model repeated from before (prefix) or after (suffix) the caret.
 */
export function cleanCompletion(raw: string, prefix: string, suffix: string, opts: CleanOptions = {}): string {
  const max = opts.maxChars ?? COMPLETE_MAX_OUTPUT;
  let s = raw.normalize('NFC').replace(/\r\n?/g, '\n').replace(SPECIAL_TOKENS, '');
  s = s.replace(/^\s*```[\w-]*\s*/, '').replace(/```[\s\S]*$/, '');
  s = s.replace(/^\n+/, '');
  const nl = s.indexOf('\n');
  if (nl >= 0) s = s.slice(0, nl);
  s = s.replace(LABEL, '');
  // the model wrote the whole passage back: keep what follows the caret mark
  const mark = s.indexOf(CURSOR_MARK);
  if (mark >= 0) s = s.slice(mark + CURSOR_MARK.length);
  s = s.split(CURSOR_MARK).join('');
  const open = s.trimStart()[0];
  if (open && QUOTES[open]) {
    const t = s.trim();
    if (t.length >= 2 && t.endsWith(QUOTES[open]!)) s = t.slice(1, -1);
    else if (opts.partial) s = t.slice(1); // closing quote not here yet
  }
  s = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, '').replace(/\t/g, ' ');

  // the model repeated text before the caret
  const pk = prefixEcho(s, prefix);
  if (pk > 0) s = [...s].slice(pk).join('');
  else if (opts.partial && s && tailChars(noSpace(prefix), 400).includes(noSpace(s))) return ''; // may still be an echo
  // ...or after it
  if (suffix) {
    const sk = suffixEcho(s, suffix);
    if (sk > 0) s = [...s].slice(0, [...s].length - sk).join('');
    const probe = headChars(suffix.trim(), 6);
    if (codePoints(noSpace(probe)) >= 4) {
      const at = s.indexOf(probe);
      if (at > 0) s = s.slice(0, at);
    }
  }

  // spaces: one between words, none doubled at the caret
  s = s.replace(/ {2,}/g, ' ');
  if (!prefix || /\s$/.test(prefix)) s = s.trimStart();
  if (!suffix || /^\s/.test(suffix)) s = s.trimEnd();
  if (/ $/.test(prefix) && s.startsWith(' ')) s = s.trimStart();

  const chars = [...s];
  if (chars.length > max) {
    // cut after a sentence end, else at a space, in the second half
    let cut = chars.slice(0, max).join('');
    let at = -1;
    for (let i = cut.length - 1; i > cut.length / 2; i--) {
      if ('.?!。'.includes(cut[i]!)) {
        at = i + 1;
        break;
      }
    }
    if (at < 0 && cut.lastIndexOf(' ') > cut.length / 2) at = cut.lastIndexOf(' ');
    if (at > 0) cut = cut.slice(0, at);
    s = cut.trimEnd();
  }
  return /[\p{L}\p{N}]/u.test(s) ? s : '';
}

/**
 * Model outputs (one per sampled choice, in choice order) -> distinct cleaned suggestions, at most
 * COMPLETE_CANDIDATES. While streaming (`partial`) they keep choice order; at the end the text the
 * model gave most often goes first (ties keep choice order). Shared by the editor (what it shows)
 * and the relay (what it records), so both see the same list.
 */
export function rankCompletions(raws: readonly string[], prefix: string, suffix: string, opts: CleanOptions = {}): string[] {
  const seen = new Map<string, { n: number; first: number }>();
  raws.forEach((raw, i) => {
    if (typeof raw !== 'string' || !raw) return;
    const t = cleanCompletion(raw, prefix, suffix, opts);
    if (!t) return;
    const e = seen.get(t);
    if (e) e.n++;
    else seen.set(t, { n: 1, first: i });
  });
  const list = [...seen.entries()];
  if (!opts.partial) list.sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first);
  return list.slice(0, COMPLETE_CANDIDATES).map(([t]) => t);
}

// ------------------------------------------------- picking suggestions (0.8.4)
//
// docs/autocomplete.md 13 (user decisions 2026-12-16): the relay samples n continuations and picks
// what the editor shows. At least COMPLETE_MIN_SHOWN when there are any (count first), beyond that
// only those over the quality bar (quality first), at most COMPLETE_CANDIDATES. Suggestions that
// already streamed stay. Missing ones are filled with short variants here, then from the host's
// dictionary (hub). Scores: agreement among the samples (same first word) and, when the model
// server gives them, token probabilities.

/** One sampled continuation as the relay received it. */
export interface Sample {
  raw: string;
  /** finish_reason of this choice ('stop', 'length'), when it ended normally. */
  finish?: string;
  /** Sum, count and minimum of its tokens' log probabilities (when asked for). */
  lpSum?: number;
  lpN?: number;
  lpMin?: number;
}

export interface Suggestion {
  text: string;
  /** 'model': a sample; 'variant': the start of one, only to fill up to COMPLETE_MIN_SHOWN. */
  kind: 'model' | 'variant';
  /** The sample it comes from. */
  sample: number;
  /** Samples whose suggestion starts with the same word (agreement among the n). */
  support: number;
  /** Geometric mean probability of the sample's tokens (0..1), when log probabilities came. */
  prob?: number;
  /** Probability of its least likely token. */
  minProb?: number;
  finish?: string;
}

export interface PickOptions {
  /** Samples whose suggestions streamed to the editor: they stay (never pushed out). */
  streamed?: readonly number[];
  /** At most (default COMPLETE_CANDIDATES) / at least when possible (default COMPLETE_MIN_SHOWN). */
  max?: number;
  min?: number;
  /** Quality bar for places beyond `min`; unset = none (every distinct sample, up to `max`). */
  minSupport?: number;
  minProb?: number;
}

const BRACKETS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
  ['〈', '〉'],
];

/**
 * Rules on a whole (finished) suggestion: a phrase the model repeated right after itself is kept
 * once, an opening bracket or quote that never closes is cut off with what follows it, and an
 * output that hit the token limit (`finish` 'length') ends at its last sentence end or word.
 */
export function tidyCompletion(text: string, finish?: string): string {
  let s = text;
  const rep = /(\S[^]{2,}?)(?:\s*\1)+/u.exec(s);
  // a repeated unit of letters (not "1,000,000")
  if (rep && codePoints(rep[1]!.replace(/[^\p{L}]/gu, '')) >= 2) s = s.slice(0, rep.index + rep[1]!.length);
  let cut = -1;
  for (const [open, close] of BRACKETS) {
    const stack: number[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === open && open !== close) stack.push(i);
      else if (s[i] === close) stack.pop();
    }
    if (stack.length && (cut < 0 || stack[0]! < cut)) cut = stack[0]!;
  }
  if (cut >= 0) s = s.slice(0, cut);
  if (finish === 'length' && !/[.?!。]$/.test(s.trimEnd())) {
    const t = s.trimEnd();
    let end = -1;
    for (let i = t.length - 1; i > 0; i--) {
      if ('.?!。'.includes(t[i]!) && /\s/.test(t[i + 1] ?? '')) {
        end = i + 1;
        break;
      }
    }
    s = end > 0 ? t.slice(0, end) : t.lastIndexOf(' ') > 0 ? t.slice(0, t.lastIndexOf(' ')) : '';
  }
  s = s.trimEnd();
  return WORD_CHAR.test(s) ? s : '';
}

/** First word of a suggestion without trailing punctuation (agreement among samples). */
export function firstWord(text: string): string {
  return (text.trim().split(/\s+/)[0] ?? '').replace(/[^\p{L}\p{N}]+$/u, '');
}

/** Connective endings and punctuation after which the start of a suggestion stands on its own. */
const VARIANT_CUT = /(?:[.?!。,，]|(?:며|으나|는데|지만|하고|하여|되어|었고|였고|았고))(?=\s)/gu;

/**
 * The start of a long suggestion up to its first clause or sentence end ("검토하였으며, 추가 의견은
 * …" -> "검토하였으며,"), or null. Used only to fill up to COMPLETE_MIN_SHOWN.
 */
export function shortVariant(text: string): string | null {
  if (codePoints(text.trim()) < 12) return null;
  for (const m of text.matchAll(VARIANT_CUT)) {
    const head = text.slice(0, m.index + m[0].length).trimEnd();
    if (codePoints(head.replace(/\s+/g, '')) < 4) continue;
    if (head.trim() === text.trim()) return null;
    return WORD_CHAR.test(head) ? head : null;
  }
  return null;
}

/**
 * Which samples stream to the editor (COMPLETE_STREAM_SLOTS of them): the first ones whose text
 * becomes visible (cleaned, while partial) and differs from those already streaming. The relay and
 * the replay evaluation (scripts/replay-eval.ts) use it alike.
 */
export class StreamSlots {
  /** Model choice index per slot. */
  readonly order: number[] = [];
  private readonly slotOf = new Map<number, number>();
  private readonly ctx: CompletionContext;

  constructor(ctx: CompletionContext) {
    this.ctx = ctx;
  }

  slot(i: number): number | undefined {
    return this.slotOf.get(i);
  }

  /** Sample `i` (raw texts so far: `raws`) gets a slot if it can; returns the new slot or undefined. */
  offer(i: number, raws: readonly (string | undefined)[]): number | undefined {
    if (this.slotOf.has(i) || this.order.length >= COMPLETE_STREAM_SLOTS) return undefined;
    const partial = (j: number) => cleanCompletion(raws[j] ?? '', this.ctx.prefix, this.ctx.suffix, { partial: true });
    const t = partial(i);
    if (!t || this.order.some((j) => partial(j) === t)) return undefined;
    this.slotOf.set(i, this.order.length);
    this.order.push(i);
    return this.order.length - 1;
  }
}

/** Each sample's cleaned and tidied suggestion with its scores ('' text: nothing usable). */
export function scoreSamples(samples: readonly Sample[], prefix: string, suffix: string): Suggestion[] {
  const out: Suggestion[] = samples.map((s, i) => {
    const text = typeof s?.raw === 'string' && s.raw ? tidyCompletion(cleanCompletion(s.raw, prefix, suffix), s.finish) : '';
    const sug: Suggestion = { text, kind: 'model', sample: i, support: 0 };
    if (s?.lpN && s.lpN > 0 && typeof s.lpSum === 'number') sug.prob = Math.exp(s.lpSum / s.lpN);
    if (typeof s?.lpMin === 'number') sug.minProb = Math.exp(s.lpMin);
    if (s?.finish) sug.finish = s.finish;
    return sug;
  });
  const words = new Map<string, number>();
  for (const o of out) if (o.text) words.set(firstWord(o.text), (words.get(firstWord(o.text)) ?? 0) + 1);
  for (const o of out) if (o.text) o.support = words.get(firstWord(o.text)) ?? 1;
  return out;
}

/** Best first: more samples agree, then likelier, then earlier. */
function byScore(a: Suggestion, b: Suggestion): number {
  return b.support - a.support || (b.prob ?? -1) - (a.prob ?? -1) || a.sample - b.sample;
}

/** The suggestion passes the quality bar of `opts` (no bar: passes). */
export function passesBar(s: Suggestion, opts: Pick<PickOptions, 'minSupport' | 'minProb'>): boolean {
  if (opts.minSupport !== undefined && s.support < opts.minSupport) return false;
  if (opts.minProb !== undefined && (s.prob === undefined || s.prob < opts.minProb)) return false;
  return true;
}

/**
 * What the editor shows, in order: the streamed suggestions (best first), then the best others up
 * to `min` whatever their scores, then those over the bar up to `max`, then short variants of the
 * chosen ones while fewer than `min`. Identical texts appear once.
 */
export function pickSuggestions(samples: readonly Sample[], prefix: string, suffix: string, opts: PickOptions = {}): Suggestion[] {
  const max = Math.max(1, Math.min(COMPLETE_CANDIDATES, opts.max ?? COMPLETE_CANDIDATES));
  const min = Math.max(0, Math.min(max, opts.min ?? COMPLETE_MIN_SHOWN));
  const scored = scoreSamples(samples, prefix, suffix);
  const distinct = new Map<string, Suggestion>();
  for (const s of [...scored].sort(byScore)) if (s.text && !distinct.has(s.text)) distinct.set(s.text, s);
  const all = [...distinct.values()];
  const streamed = new Set((opts.streamed ?? []).map((i) => scored[i]?.text).filter(Boolean));
  const out: Suggestion[] = [];
  const has = (t: string) => out.some((o) => o.text === t);
  for (const s of all) if (out.length < max && streamed.has(s.text)) out.push(s);
  for (const s of all) if (out.length < min && !has(s.text)) out.push(s);
  for (const s of all) if (out.length < max && !has(s.text) && passesBar(s, opts)) out.push(s);
  for (const s of [...out]) {
    if (out.length >= min) break;
    const v = shortVariant(s.text);
    if (v && !has(v)) out.push({ ...s, text: v, kind: 'variant' });
  }
  return out;
}

// ---------------------------------------------------------------- feedback
//
// What became of a suggestion that was shown (docs/autocomplete.md 10), recorded by the relay for
// training when it runs with --train-db and the host has not turned it off for the session. The editor
// observes, the host passes it on, the relay joins it with the request it answered itself.

/** Version of buildCompletionMessages: stored with each record so the prompt can be rebuilt. */
export const PROMPT_VERSION = 1;

/**
 * The prompt of a given version (null when unknown), for rebuilding the exact prompt of a recorded
 * suggestion when training (scripts/export-training.ts). When buildCompletionMessages changes, raise
 * PROMPT_VERSION and keep the old wording here under its old number.
 */
export function promptMessages(version: number, ctx: CompletionContext): ChatMessage[] | null {
  if (version === 1) return buildCompletionMessages(ctx);
  return null;
}

/** Longest "written instead" text kept (code points). */
export const FEEDBACK_MAX_FOLLOWUP = 120;

export type FeedbackOutcome = 'accepted' | 'dismissed' | 'ignored' | 'expired';
const OUTCOMES: readonly string[] = ['accepted', 'dismissed', 'ignored', 'expired'];

export interface CompletionFeedback {
  outcome: FeedbackOutcome;
  /** The suggestion as shown (cleaned). */
  shown: string;
  /** What was written at the caret instead (not for accepted ones). */
  followup?: string;
  /** Accepted: still in the paragraph when the observation ended / taken out again (Ctrl+Z). */
  kept?: boolean;
  undone?: boolean;
  /** Not accepted, but this many of its first characters were typed by hand. */
  typedMatch?: number;
  /** Several suggestions were offered: `shown` was number `rank` (0 = the top one) of `offered`. */
  rank?: number;
  offered?: number;
}

/** A feedback message within the limits, or null. */
export function checkFeedback(o: unknown): CompletionFeedback | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (typeof r.outcome !== 'string' || !OUTCOMES.includes(r.outcome)) return null;
  if (typeof r.shown !== 'string' || !r.shown || codePoints(r.shown) > COMPLETE_MAX_OUTPUT) return null;
  const fb: CompletionFeedback = { outcome: r.outcome as FeedbackOutcome, shown: r.shown };
  if (r.followup !== undefined) {
    if (typeof r.followup !== 'string' || codePoints(r.followup) > FEEDBACK_MAX_FOLLOWUP) return null;
    fb.followup = r.followup;
  }
  for (const k of ['kept', 'undone'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'boolean') return null;
    fb[k] = r[k] as boolean;
  }
  if (r.typedMatch !== undefined) {
    if (!Number.isInteger(r.typedMatch) || (r.typedMatch as number) < 0 || (r.typedMatch as number) > COMPLETE_MAX_OUTPUT) return null;
    fb.typedMatch = r.typedMatch as number;
  }
  for (const k of ['rank', 'offered'] as const) {
    if (r[k] === undefined) continue;
    const v = r[k] as number;
    if (!Number.isInteger(v) || v < (k === 'rank' ? 0 : 1) || v > COMPLETE_CANDIDATES) return null;
    fb[k] = v;
  }
  if (fb.rank !== undefined && fb.offered !== undefined && fb.rank >= fb.offered) return null;
  return fb;
}

/**
 * The text written at code-point `offset` of paragraph `before`, now that it reads `after` (both
 * sides of the caret unchanged), or null when the paragraph changed some other way.
 */
export function followupOf(before: string, after: string, offset: number): string | null {
  const b = [...before];
  const a = [...after];
  if (offset < 0 || offset > b.length || a.length < b.length) return null;
  for (let i = 0; i < offset; i++) if (a[i] !== b[i]) return null;
  const tail = b.length - offset;
  for (let j = 0; j < tail; j++) if (a[a.length - tail + j] !== b[offset + j]) return null;
  return a.slice(offset, a.length - tail).join('');
}

/** Code points `a` and `b` share at their start. */
export function commonStart(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}
