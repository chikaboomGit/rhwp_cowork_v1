// Model server access for autocomplete (docs/autocomplete.md), run by the relay ("우체부"): an
// OpenAI-compatible /v1/chat/completions (vLLM serving Gemma), streamed, cancellable.
//
// The relay builds the prompt itself from the text around a caret (complete.ts); hosts cannot send
// free-form prompts. The log gets sizes, times and outcomes only: never the document text, the
// model's text or the key.

import {
  checkCompletionContext,
  COMPLETE_CANDIDATES,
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
  /** Suggestions sampled per request (vLLM `n`, default COMPLETE_CANDIDATES). */
  candidates?: number;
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
}

export type LogLevel = 'error' | 'info' | 'debug';
export type LevelLog = (level: LogLevel, line: string) => void;

/** Largest model output read per request (bytes of the event stream). */
const MAX_STREAM_BYTES = 256 * 1024;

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
  complete(host: string, raw: unknown, onDelta: (text: string, i: number) => void, onEnd: (ok: boolean, reason?: LlmEndReason, done?: LlmDone) => void): () => void {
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
    return `llm: ${t.requests} request(s): ok ${t.ok}, cancelled ${t.cancelled}, timeout ${t.timeout}, error ${t.error}; refused busy ${t.busy}${avg}; running ${this.active}`;
  }

  private async run(id: number, host: string, ctx: CompletionContext, ctrl: AbortController, onDelta: (text: string, i: number) => void): Promise<{ ok: boolean; reason?: LlmEndReason; done?: LlmDone }> {
    const t0 = Date.now();
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs ?? 8_000);
    const signal = AbortSignal.any([ctrl.signal, timeout]);
    let first = 0;
    let chars = 0;
    let bytes = 0;
    let finish = '';
    const n = Math.max(1, Math.min(COMPLETE_CANDIDATES, this.cfg.candidates ?? COMPLETE_CANDIDATES));
    const ended = new Set<number>();
    const sizes = `prefix ${[...ctx.prefix].length}, suffix ${[...ctx.suffix].length}`;
    const info = (): LlmDone => ({ model: this.model!, totalMs: Date.now() - t0, ...(first ? { firstMs: first - t0 } : {}), ...(finish ? { finish } : {}) });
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
        body: JSON.stringify(completionRequestBody(this.model!, ctx, this.cfg.maxTokens ?? 64, n)),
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
            if (c.text) {
              if (!first) first = Date.now();
              chars += [...c.text].length;
              onDelta(c.text, c.i);
            }
            if (c.finish) {
              ended.add(c.i);
              if (!finish) finish = c.finish;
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
