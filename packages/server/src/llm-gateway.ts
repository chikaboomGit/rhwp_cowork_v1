// Model server access for autocomplete (docs/autocomplete.md), run by the relay ("우체부"): an
// OpenAI-compatible /v1/chat/completions (vLLM serving Gemma), streamed, cancellable.
//
// The relay builds the prompt itself from the text around a caret (complete.ts); hosts cannot send
// free-form prompts. The log gets sizes, times and outcomes only: never the document text, the
// model's text or the key.

import {
  checkCompletionContext,
  COMPLETE_MAX_SAMPLES,
  completionRequestBody,
  parseStreamChoices,
  SseReader,
  type CompletionContext,
  type LlmEndReason,
} from '../../protocol/src/index.ts';

export interface LlmConfig {
  /** Model server, e.g. http://10.0.0.5:8000 or http://10.0.0.5:8000/v1. */
  url: string;
  key?: string;
  /** Model name; when absent, the first one /v1/models lists. */
  model?: string;
  /** Per request, from start to the last token. */
  timeoutMs?: number;
  /** Requests at one time, overall and per host session. */
  maxConcurrency?: number;
  maxPerHost?: number;
  maxTokens?: number;
  /** Continuations sampled per request (vLLM `n`, 1..COMPLETE_MAX_SAMPLES, default DEFAULT_SAMPLES). */
  candidates?: number;
  /** Sampling (unset: 0.7 / 0.95 with several samples, min_p off). */
  temperature?: number;
  topP?: number;
  minP?: number;
  /** Ask the model server for token log probabilities (quality scores; check that it supports them). */
  logprobs?: boolean;
  /** What the editor gets (docs/autocomplete.md 13); thresholds unset = record scores only (shadow). */
  suggest?: SuggestPolicy;
}

/** Quality bars for picking suggestions (relay --suggest-*). */
export interface SuggestPolicy {
  /** Places beyond COMPLETE_MIN_SHOWN: at least this many samples start with the same word. */
  minSupport?: number;
  /** Places beyond COMPLETE_MIN_SHOWN: geometric mean token probability at least this (needs logprobs). */
  minProb?: number;
  /** Automatic requests (not Ctrl+Space) show anything only once a sample reaches this (needs logprobs). */
  floorProb?: number;
}

/** vLLM `n` when not set (user decision 2026-12-16: start with 8, adjust in operation). */
export const DEFAULT_SAMPLES = 8;

/** A sampled continuation ended: why, and its tokens' log probabilities (when asked for). */
export interface SampleEnd {
  finish?: string;
  lpSum?: number;
  lpN?: number;
  lpMin?: number;
}

export interface LlmResponse {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

/** fetch() as far as it is used here (Electron net.fetch in the packaged relay, Node fetch otherwise). */
export type LlmFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<LlmResponse>;

/** How an answered request went (the training record keeps it, train-store.ts). */
export interface LlmDone {
  model: string;
  firstMs?: number;
  totalMs: number;
  finish?: string;
  /** Samples that produced text. */
  samples?: number;
}

export type LogLevel = 'error' | 'info' | 'debug';
export type LevelLog = (level: LogLevel, line: string) => void;

/** Largest model output read per request (bytes of the event stream). */
const MAX_STREAM_BYTES = 2 * 1024 * 1024; // n samples with log probabilities

/** `http://h:8000`, `http://h:8000/`, `http://h:8000/v1` -> `http://h:8000/v1`; null when not http(s). */
export function llmBaseUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.origin}${path.endsWith('/v1') ? path : `${path}/v1`}`;
}

/** Key as shown in logs and the tray: whether one is set, never its value. */
export function maskKey(key: string | undefined): string {
  return key ? `set (${key.length} chars)` : 'none';
}

export class LlmGateway {
  readonly base: string;
  private cfg: LlmConfig;
  private fetch: LlmFetch;
  private log: LevelLog;
  private model: string | null;
  private active = 0;
  private perHost = new Map<string, number>();
  private seq = 0;
  private stats = { requests: 0, ok: 0, cancelled: 0, timeout: 0, error: 0, busy: 0, firstMs: 0, firstN: 0 };
  /** What the relay showed per answered request (notePick): how many suggestions, gated, variants used. */
  private picks = { shown: [0, 0, 0, 0, 0, 0], gated: 0, variants: 0, samples: 0, distinct: 0, n: 0 };

  constructor(cfg: LlmConfig, fetch: LlmFetch, log: LevelLog = () => {}) {
    const base = llmBaseUrl(cfg.url);
    if (!base) throw new Error(`모델 서버 주소가 올바르지 않습니다: ${cfg.url}`);
    this.base = base;
    this.cfg = cfg;
    this.fetch = fetch;
    this.log = log;
    this.model = cfg.model || null;
  }

  get modelName(): string | null {
    return this.model;
  }

  /** Continuations sampled per request. */
  get samples(): number {
    return Math.max(1, Math.min(COMPLETE_MAX_SAMPLES, Math.floor(this.cfg.candidates ?? DEFAULT_SAMPLES)));
  }

  get policy(): SuggestPolicy {
    return this.cfg.suggest ?? {};
  }

  /** Settings as one log line (never the key's value). */
  describe(): string {
    const c = this.cfg;
    const p = this.policy;
    const bar = [p.minSupport !== undefined ? `min support ${p.minSupport}` : '', p.minProb !== undefined ? `min prob ${p.minProb}` : '', p.floorProb !== undefined ? `floor prob ${p.floorProb}` : ''].filter(Boolean);
    return (
      `llm ${this.base}, model ${c.model ?? '(first one the server lists)'}, key ${maskKey(c.key)}, timeout ${(c.timeoutMs ?? 8000) / 1000} s, ${c.maxConcurrency ?? 8} at once; ` +
      `n ${this.samples}, temperature ${c.temperature ?? (this.samples > 1 ? 0.7 : 0.2)}, top_p ${c.topP ?? (this.samples > 1 ? 0.95 : 0.9)}, min_p ${c.minP ?? 0}, logprobs ${c.logprobs ? 'on' : 'off'}; ` +
      `quality bar ${bar.length ? bar.join(', ') : 'none (scores recorded only)'}`
    );
  }

  /** The relay showed `shown` suggestions for an answered request (counts for the summary line, no text). */
  notePick(p: { shown: number; gated?: boolean; variants?: number; samples: number; distinct: number }): void {
    const k = this.picks;
    k.shown[Math.max(0, Math.min(5, p.shown))]!++;
    if (p.gated) k.gated++;
    k.variants += p.variants ?? 0;
    k.samples += p.samples;
    k.distinct += p.distinct;
    k.n++;
  }

  private headers(json: boolean): Record<string, string> {
    return {
      Accept: json ? 'application/json' : 'text/event-stream',
      ...(json ? {} : { 'Content-Type': 'application/json' }),
      ...(this.cfg.key ? { Authorization: `Bearer ${this.cfg.key}` } : {}),
    };
  }

  /** Ask the model server for its models (and take the first when none was given). */
  async check(): Promise<{ ok: boolean; detail: string }> {
    const t0 = Date.now();
    try {
      const res = await this.fetch(`${this.base}/models`, { method: 'GET', headers: this.headers(true), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        const detail = `HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' (키 확인 필요)' : ''}`;
        this.log('error', `llm check ${this.base}: ${detail}`);
        return { ok: false, detail };
      }
      const body = JSON.parse(await res.text()) as { data?: Array<{ id?: unknown }> };
      const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
      if (!this.model && ids[0]) this.model = ids[0];
      const listed = this.model ? ids.includes(this.model) : false;
      const detail = `model ${this.model ?? '(none)'}${listed ? '' : ' (not listed by the server)'}, ${ids.length} model(s), ${Date.now() - t0} ms`;
      this.log(this.model ? 'info' : 'error', `llm check ${this.base}: ok, ${detail}`);
      return { ok: Boolean(this.model), detail };
    } catch (err) {
      const detail = (err as Error).message;
      this.log('error', `llm check ${this.base}: failed, ${detail}`);
      return { ok: false, detail };
    }
  }

  /**
   * Stream completions for `ctx` (unchecked input from a host). `onDelta` gets each new piece of
   * text of suggestion `i` (the model's choice index, < candidates); `onEnd` is called once unless
   * cancelled. Returns the cancel function.
   */
  complete(host: string, raw: unknown, onDelta: (text: string, i: number, end?: SampleEnd) => void, onEnd: (ok: boolean, reason?: LlmEndReason, done?: LlmDone) => void): () => void {
    const id = ++this.seq;
    const ctx = checkCompletionContext(raw);
    const later = (ok: boolean, reason?: LlmEndReason) => queueMicrotask(() => onEnd(ok, reason));
    if (!ctx) {
      this.log('info', `llm #${id} ${host}: bad request`);
      later(false, 'bad-request');
      return () => {};
    }
    const mine = this.perHost.get(host) ?? 0;
    if (this.active >= (this.cfg.maxConcurrency ?? 8) || mine >= (this.cfg.maxPerHost ?? 4)) {
      this.stats.busy++;
      this.log('info', `llm #${id} ${host}: busy (${this.active} running, ${mine} for this host)`);
      later(false, 'busy');
      return () => {};
    }
    if (!this.model) {
      later(false, 'unavailable');
      return () => {};
    }
    this.active++;
    this.stats.requests++;
    this.perHost.set(host, mine + 1);
    const ctrl = new AbortController();
    let cancelled = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.active--;
      const n = (this.perHost.get(host) ?? 1) - 1;
      if (n > 0) this.perHost.set(host, n);
      else this.perHost.delete(host);
    };
    void this.run(id, host, ctx, ctrl, onDelta).then(
      (r) => {
        finish();
        if (!cancelled) onEnd(r.ok, r.reason, r.done);
      },
      () => {
        finish();
        if (!cancelled) onEnd(false, 'error');
      },
    );
    return () => {
      if (cancelled || finished) return;
      cancelled = true;
      ctrl.abort();
    };
  }

  /** Counts since the last call, as one log line (null when nothing happened). */
  summary(): string | null {
    const t = this.stats;
    if (!t.requests && !t.busy) return null;
    this.stats = { requests: 0, ok: 0, cancelled: 0, timeout: 0, error: 0, busy: 0, firstMs: 0, firstN: 0 };
    const avg = t.firstN ? `, first token avg ${Math.round(t.firstMs / t.firstN)} ms` : '';
    const k = this.picks;
    this.picks = { shown: [0, 0, 0, 0, 0, 0], gated: 0, variants: 0, samples: 0, distinct: 0, n: 0 };
    const picks = k.n
      ? `; shown 0-5: ${k.shown.join('/')}, under floor ${k.gated}, variants ${k.variants}, samples avg ${(k.samples / k.n).toFixed(1)}, distinct avg ${(k.distinct / k.n).toFixed(1)}`
      : '';
    return `llm: ${t.requests} request(s): ok ${t.ok}, cancelled ${t.cancelled}, timeout ${t.timeout}, error ${t.error}; refused busy ${t.busy}${avg}; running ${this.active}${picks}`;
  }

  private async run(id: number, host: string, ctx: CompletionContext, ctrl: AbortController, onDelta: (text: string, i: number, end?: SampleEnd) => void): Promise<{ ok: boolean; reason?: LlmEndReason; done?: LlmDone }> {
    const t0 = Date.now();
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs ?? 8_000);
    const signal = AbortSignal.any([ctrl.signal, timeout]);
    let first = 0;
    let chars = 0;
    let bytes = 0;
    let finish = '';
    const n = this.samples;
    const ended = new Set<number>();
    const lp = new Map<number, { sum: number; n: number; min: number }>();
    const produced = new Set<number>();
    const sizes = `prefix ${[...ctx.prefix].length}, suffix ${[...ctx.suffix].length}`;
    const info = (): LlmDone => ({ model: this.model!, totalMs: Date.now() - t0, ...(first ? { firstMs: first - t0 } : {}), ...(finish ? { finish } : {}), samples: produced.size });
    const done = (outcome: string, kind: 'ok' | 'cancelled' | 'timeout' | 'error') => {
      this.stats[kind]++;
      if (first) {
        this.stats.firstMs += first - t0;
        this.stats.firstN++;
      }
      const line = `llm #${id} ${host}: ${outcome}, ${sizes}, first ${first ? `${first - t0} ms` : '-'}, total ${Date.now() - t0} ms, ${chars} chars${finish ? `, finish ${finish}` : ''}`;
      this.log(kind === 'timeout' || kind === 'error' ? 'error' : 'debug', line);
    };
    try {
      const res = await this.fetch(`${this.base}/chat/completions`, {
        method: 'POST',
        headers: this.headers(false),
        body: JSON.stringify(
          completionRequestBody(this.model!, ctx, this.cfg.maxTokens ?? 64, {
            n,
            ...(this.cfg.temperature !== undefined ? { temperature: this.cfg.temperature } : {}),
            ...(this.cfg.topP !== undefined ? { topP: this.cfg.topP } : {}),
            ...(this.cfg.minP ? { minP: this.cfg.minP } : {}),
            ...(this.cfg.logprobs ? { logprobs: true } : {}),
          }),
        ),
        signal,
      });
      if (!res.ok || !res.body) {
        done(`HTTP ${res.status}`, 'error');
        return { ok: false, reason: 'error' };
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      const sse = new SseReader();
      for (;;) {
        const { done: end, value } = await reader.read();
        const payloads = end ? [...sse.push(dec.decode()), ...sse.end()] : sse.push(dec.decode(value, { stream: true }));
        if (value) bytes += value.byteLength;
        for (const data of payloads) {
          const d = parseStreamChoices(data);
          if (!d) continue;
          for (const c of d.deltas) {
            if (c.i >= n || ended.has(c.i)) continue;
            if (c.lp) {
              const a = lp.get(c.i) ?? { sum: 0, n: 0, min: 0 };
              for (const x of c.lp) {
                a.sum += x;
                a.n++;
                a.min = Math.min(a.min, x);
              }
              lp.set(c.i, a);
            }
            if (c.text) {
              if (!first) first = Date.now();
              chars += [...c.text].length;
              produced.add(c.i);
              onDelta(c.text, c.i);
            }
            if (c.finish) {
              ended.add(c.i);
              if (!finish) finish = c.finish;
              const a = lp.get(c.i);
              onDelta('', c.i, { finish: c.finish, ...(a && a.n ? { lpSum: a.sum, lpN: a.n, lpMin: a.min } : {}) });
            }
          }
          // [DONE], or every requested choice finished (a server that ignores `n` sends one and [DONE])
          if (d.done || ended.size >= n) {
            if (!finish) finish = 'done';
            await reader.cancel().catch(() => {});
            done('ok', 'ok');
            return { ok: true, done: info() };
          }
        }
        if (end) {
          done('ok (stream closed)', 'ok');
          return { ok: true, done: info() };
        }
        if (bytes > MAX_STREAM_BYTES) {
          await reader.cancel().catch(() => {});
          done('stopped (too long)', 'ok');
          return { ok: true, done: info() };
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) {
        done('cancelled', 'cancelled');
        return { ok: false };
      }
      if (timeout.aborted) {
        done('timeout', 'timeout');
        return { ok: false, reason: 'timeout' };
      }
      done(`failed (${(err as Error).message})`, 'error');
      return { ok: false, reason: 'error' };
    }
  }
}
