// The relay's training record (docs/autocomplete.md 10, user decisions 2026-12-16): one row per shown
// suggestion whose fate an editor reported (accepted, dismissed, ignored, expired), with the text
// around the caret, the model's output and what was written instead. For later training (Unsloth:
// KTO / DPO / SFT, docs/자동완성-학습-수집-계획.md 3.5); other programs read it while the relay
// runs (WAL, open it read-only, use the view v_events).
//
// Written only with --train-db and only for sessions whose host has not turned it off (on by default) (never DRM documents).
// This file holds document text; the relay log never does. Names, host addresses and keys are not
// stored: sessions and users are random per-session tags.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { FeedbackOutcome } from '../../protocol/src/index.ts';

const DAY = 86_400_000;

/**
 * Scores of one shown suggestion (schema 3, 0.8.4; JSON array `scores` aligned with `candidates`):
 * k 'm' a model sample / 'v' a short variant of one, s samples agreeing on its first word, p geometric
 * mean token probability and q its least likely token's (when the model server gave log
 * probabilities), f the sample's finish reason.
 */
export interface CandidateScore {
  k: 'm' | 'v';
  s: number;
  p?: number;
  q?: number;
  f?: string;
}

export interface TrainRow {
  ts: number;
  session: string;
  user: string;
  model: string;
  promptVersion: number;
  prefix: string;
  suffix: string;
  raw: string;
  shown: string;
  outcome: FeedbackOutcome;
  kept?: boolean;
  undone?: boolean;
  typedMatch?: number;
  followup?: string;
  firstMs?: number;
  totalMs?: number;
  finish?: string;
  /** Several suggestions were offered (relay's own ranking, top first) and `shown` was number `rank`. */
  candidates?: string[];
  rank?: number;
  /** Their scores (same order) and how many samples the model gave (schema 3). */
  scores?: CandidateScore[];
  samples?: number;
}

export interface TrainStoreOptions {
  /** Rows older than this go (default 180 days). */
  retentionDays?: number;
  /** Above this file size the oldest rows go (default 2048 MB). */
  maxMb?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export class TrainStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly retentionDays: number;
  private readonly maxBytes: number;
  private queue: TrainRow[] = [];
  private timer: ReturnType<typeof setInterval>;
  private stats = new Map<string, Record<FeedbackOutcome, number>>();
  private closed = false;

  /** Open (or create) the record at `path` (':memory:' for tests); null when it cannot be used. */
  static open(path: string, opts: TrainStoreOptions = {}): TrainStore | null {
    try {
      if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
      return new TrainStore(path, new DatabaseSync(path), opts);
    } catch (err) {
      opts.log?.(`train db not available: ${(err as Error).message}`);
      return null;
    }
  }

  private constructor(path: string, db: DatabaseSync, opts: TrainStoreOptions) {
    this.path = path;
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.retentionDays = opts.retentionDays ?? 180;
    this.maxBytes = (opts.maxMb ?? 2048) * 1024 * 1024;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      INSERT OR IGNORE INTO meta VALUES ('schema', '1');
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        session TEXT NOT NULL,
        user TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_version INTEGER NOT NULL,
        prefix TEXT NOT NULL,
        suffix TEXT NOT NULL,
        raw TEXT NOT NULL,
        shown TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'dismissed', 'ignored', 'expired')),
        kept INTEGER,
        undone INTEGER,
        typed_match INTEGER,
        followup TEXT,
        first_ms INTEGER,
        total_ms INTEGER,
        finish TEXT
      );
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
    `);
    // schema 2 (0.8.3): the offered suggestions (JSON array, top first) and the rank of the shown one
    const cols = new Set((db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('candidates')) db.exec('ALTER TABLE events ADD COLUMN candidates TEXT');
    if (!cols.has('rank')) db.exec('ALTER TABLE events ADD COLUMN rank INTEGER');
    // schema 3 (0.8.4): scores of the offered suggestions (JSON, CandidateScore) and the samples drawn
    if (!cols.has('scores')) db.exec('ALTER TABLE events ADD COLUMN scores TEXT');
    if (!cols.has('samples')) db.exec('ALTER TABLE events ADD COLUMN samples INTEGER');
    db.exec(`
      DROP VIEW IF EXISTS v_events;
      CREATE VIEW v_events AS
        SELECT id, ts, session, user, model, prompt_version, prefix, suffix, raw, shown, outcome,
               kept, undone, typed_match, followup, first_ms, total_ms, finish, candidates, rank, scores, samples FROM events;
      INSERT OR REPLACE INTO meta VALUES ('schema', '3');
    `);
    this.insert = db.prepare(`INSERT INTO events (ts, session, user, model, prompt_version, prefix, suffix, raw, shown, outcome,
      kept, undone, typed_match, followup, first_ms, total_ms, finish, candidates, rank, scores, samples) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.prune();
    this.timer = setInterval(() => this.flush(), 1000);
    this.timer.unref?.();
  }

  /** Queue a row (written within a second, in one transaction with the others). */
  add(row: TrainRow): void {
    if (this.closed) return;
    this.queue.push(row);
    const s = this.stats.get(row.model) ?? { accepted: 0, dismissed: 0, ignored: 0, expired: 0 };
    s[row.outcome]++;
    this.stats.set(row.model, s);
    if (this.queue.length >= 500) this.flush();
  }

  flush(): void {
    if (!this.queue.length || this.closed) return;
    const rows = this.queue;
    this.queue = [];
    const b = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
    try {
      this.db.exec('BEGIN');
      try {
        for (const r of rows) {
          this.insert.run(r.ts, r.session, r.user, r.model, r.promptVersion, r.prefix, r.suffix, r.raw, r.shown, r.outcome, b(r.kept), b(r.undone), r.typedMatch ?? null, r.followup ?? null, r.firstMs ?? null, r.totalMs ?? null, r.finish ?? null, r.candidates ? JSON.stringify(r.candidates) : null, r.rank ?? null, r.scores ? JSON.stringify(r.scores) : null, r.samples ?? null);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } catch (err) {
      this.log(`train db: ${rows.length} row(s) not written: ${(err as Error).message}`);
    }
    const now = this.now();
    if (now - this.prunedAt >= DAY) this.prune();
  }

  /** Acceptance per model since the last call, as one log line (no text); null when nothing happened. */
  summary(): string | null {
    if (!this.stats.size) return null;
    const parts = [...this.stats].map(([model, s]) => {
      const shown = s.accepted + s.dismissed + s.ignored;
      const rate = shown ? Math.round((100 * s.accepted) / shown) : 0;
      return `${model}: accepted ${s.accepted}, dismissed ${s.dismissed}, ignored ${s.ignored}, expired ${s.expired} (${rate}% accepted)`;
    });
    this.stats.clear();
    return `train: ${parts.join('; ')}`;
  }

  /** Rows in the file (tests, the tray). */
  count(): number {
    this.flush();
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n);
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    clearInterval(this.timer);
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  private prunedAt = 0;

  /** Rows past the retention period go; above the size limit the oldest tenth goes until it fits. */
  private prune(): void {
    const now = this.now();
    this.prunedAt = now;
    try {
      this.db.prepare('DELETE FROM events WHERE ts < ?').run(now - this.retentionDays * DAY);
      const size = () => Number((this.db.prepare('SELECT page_count * page_size AS s FROM pragma_page_count(), pragma_page_size()').get() as { s: number }).s);
      let rounds = 0;
      while (size() > this.maxBytes && rounds++ < 10) {
        this.db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT (SELECT MAX(1, COUNT(*) / 10) FROM events))').run();
        this.db.exec('VACUUM');
      }
    } catch (err) {
      this.log(`train db: ${(err as Error).message}`);
    }
  }
}
