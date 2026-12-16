// Autocomplete phase C (docs/autocomplete-data.md): training data from the relay's training record.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildCompletionMessages, promptMessages } from '../../packages/protocol/src/index.ts';
import { TrainStore, type TrainRow } from '../../packages/server/src/train-store.ts';
import { examplesFor, inEvalSet, parseCli, readEvents, signals, statsReport, type EventRow } from '../../scripts/export-training.ts';

const repo = resolve(import.meta.dirname, '../..');
const SCRIPT = join(repo, 'scripts/export-training.ts');
const PREFIX = '검토 결과를 ';
const SUFFIX = '';

/** A record as v_events gives it. */
function ev(over: Partial<EventRow>): EventRow {
  return {
    id: 1, ts: 1, session: 's1', user: 'u1', model: 'base', prompt_version: 1, prefix: PREFIX, suffix: SUFFIX,
    raw: '보고드립니다.', shown: '보고드립니다.', outcome: 'accepted', kept: 1, undone: 0, typed_match: null,
    followup: null, first_ms: 100, total_ms: 300, finish: 'stop', candidates: null, rank: null, ...over,
  };
}

const prompt = buildCompletionMessages({ prefix: PREFIX, suffix: SUFFIX });
const a = (content: string) => [{ role: 'assistant', content }];

test('prompt versions: version 1 is the current prompt, unknown versions are refused', () => {
  assert.deepEqual(promptMessages(1, { prefix: 'x', suffix: 'y' }), buildCompletionMessages({ prefix: 'x', suffix: 'y' }));
  assert.equal(promptMessages(99, { prefix: 'x', suffix: 'y' }), null);
});

test('signals: kept, undone, turned down, passed over, typed by hand, written instead', () => {
  assert.equal(signals(ev({}))!.goodShown, true, 'accepted and kept');
  assert.equal(signals(ev({ kept: null, undone: null }))!.goodShown, true, 'accepted, nothing observed against it');
  assert.equal(signals(ev({ undone: 1, kept: 0 }))!.badShown, true, 'accepted, then Ctrl+Z');
  assert.equal(signals(ev({ kept: 0, undone: 0 })), null, 'accepted, then changed: no clear signal');
  assert.equal(signals(ev({ outcome: 'dismissed', kept: null, undone: null }))!.badShown, true, 'Esc');
  assert.equal(signals(ev({ outcome: 'ignored', kept: null, undone: null })), null, 'passed over: weak, left out');
  assert.equal(signals(ev({ outcome: 'ignored', kept: null, undone: null }), { ignoredAsNegative: true })!.badShown, true);
  assert.equal(signals(ev({ outcome: 'expired' })), null);
  assert.equal(signals(ev({ prompt_version: 7 })), null, 'unknown prompt version');

  const typed = signals(ev({ outcome: 'ignored', kept: null, undone: null, followup: '보고드립니다. 다음', typed_match: 7 }))!;
  assert.equal(typed.goodShown, true, 'the suggestion typed by hand');
  assert.equal(typed.written, null);

  const instead = signals(ev({ outcome: 'ignored', kept: null, undone: null, followup: '  보고함.', typed_match: 2 }))!;
  assert.equal(instead.written, '보고함.', 'cleaned like a suggestion');
  assert.equal(instead.badShown, false);
  assert.equal(signals(ev({ outcome: 'ignored', kept: null, undone: null, followup: '보고' })), null, 'only the start of the suggestion');
  assert.equal(signals(ev({ outcome: 'ignored', kept: null, undone: null, followup: '음' })), null, 'too short');
});

test('kto / dpo / sft examples', () => {
  const cands = JSON.stringify(['보고드립니다.', '보고함.', '보고드림.']);
  const kept = ev({ candidates: cands, rank: 0 });
  assert.deepEqual(examplesFor(kept, { format: 'kto' }), [{ prompt, completion: a('보고드립니다.'), label: true }]);
  assert.deepEqual(examplesFor(kept, { format: 'kto', unchosenAsNegative: true }), [
    { prompt, completion: a('보고드립니다.'), label: true },
    { prompt, completion: a('보고함.'), label: false },
    { prompt, completion: a('보고드림.'), label: false },
  ]);
  assert.deepEqual(examplesFor(ev({ undone: 1 }), { format: 'kto' }), [{ prompt, completion: a('보고드립니다.'), label: false }]);

  // the one picked from several (taken before it was complete) beats the others shown with it
  const picked = ev({ shown: '보고드', raw: '보고드림.', candidates: cands, rank: 2 });
  assert.deepEqual(examplesFor(picked, { format: 'dpo' }), [
    { prompt, chosen: a('보고드'), rejected: a('보고함.') },
  ], 'candidates overlapping the picked one are not rejected');
  const instead = ev({ outcome: 'dismissed', kept: null, undone: null, followup: '보고함.' });
  assert.deepEqual(examplesFor(instead, { format: 'dpo' }), [{ prompt, chosen: a('보고함.'), rejected: a('보고드립니다.') }]);
  assert.deepEqual(examplesFor(ev({ outcome: 'dismissed', kept: null, undone: null }), { format: 'dpo' }), [], 'no better text known');

  assert.deepEqual(examplesFor(kept, { format: 'sft' }), [{ messages: [...prompt, ...a('보고드립니다.')] }]);
  assert.deepEqual(examplesFor(instead, { format: 'sft' }), [{ messages: [...prompt, ...a('보고함.')] }]);
  assert.deepEqual(examplesFor(ev({ undone: 1 }), { format: 'sft' }), []);
  assert.deepEqual(examplesFor(ev({ candidates: '{bad json' }), { format: 'dpo' }), [], 'broken candidates are ignored');
});

test('evaluation split goes by session', () => {
  assert.equal(inEvalSet('abc', 0), false);
  const n = Array.from({ length: 2000 }, (_, i) => inEvalSet(`s${i}`, 0.1)).filter(Boolean).length;
  assert.ok(n > 120 && n < 280, `about a tenth (${n})`);
  assert.equal(inEvalSet('s5', 0.3), inEvalSet('s5', 0.3));
});

test('command line', () => {
  assert.equal(parseCli(['x.sqlite', '--format', 'kto']).format, 'kto');
  assert.equal(parseCli(['x.sqlite', '--format=dpo', '--model=m']).model, 'm');
  const c = parseCli(['x.sqlite', '--format', 'sft', '--since', '2027-01-02', '--until', '2027-01-02']);
  assert.equal(c.until! - c.since!, 86_400_000, '--until takes in the whole day');
  assert.throws(() => parseCli(['x.sqlite']), /--format is missing/);
  assert.throws(() => parseCli(['--format', 'kto']), /record file is missing/);
  assert.throws(() => parseCli(['x', '--format', 'csv']), /--format/);
  assert.throws(() => parseCli(['x', '--format', 'kto', '--since', '1/2/2027']), /YYYY-MM-DD/);
  assert.throws(() => parseCli(['x', '--format', 'kto', '--eval-share', '0.1']), /--eval-out/);
  assert.throws(() => parseCli(['x', '--format', 'dpo', '--ignored-as-negative']), /for --format kto/);
  assert.throws(() => parseCli(['x', '--format', 'stats', '--out', 'y']), /no --out/);
  assert.throws(() => parseCli(['x', 'y', '--format', 'kto']), /unknown argument: y/);
});

test('export from a record written by the relay: JSONL, filters, duplicates, evaluation set, stats without text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-export-'));
  try {
    const path = join(dir, 'train.sqlite');
    const t = TrainStore.open(path)!;
    const day = (d: number) => new Date(2027, 0, d, 12).getTime();
    const base: Omit<TrainRow, 'ts' | 'outcome'> = { session: 'sA', user: 'u', model: 'base', promptVersion: 1, prefix: '비밀 문단 ', suffix: '', raw: '보고드립니다.', shown: '보고드립니다.' };
    t.add({ ...base, ts: day(1), outcome: 'accepted', kept: true, undone: false, firstMs: 90 });
    t.add({ ...base, ts: day(1), outcome: 'accepted', kept: true, undone: false, firstMs: 110 }); // same example again
    t.add({ ...base, ts: day(2), outcome: 'dismissed', firstMs: 100 });
    t.add({ ...base, ts: day(2), outcome: 'ignored', followup: '보고함.', typedMatch: 2 });
    t.add({ ...base, ts: day(3), outcome: 'expired' });
    t.add({ ...base, ts: day(3), model: 'report-ko', outcome: 'accepted', kept: true, undone: false, candidates: ['보고드립니다.', '보고함.'], rank: 0 });
    t.add({ ...base, ts: day(3), promptVersion: 9, outcome: 'accepted', kept: true, undone: false });
    t.close();

    const node = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, path, ...args], { encoding: 'utf8' });
    const lines = (f: string) => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

    const kto = join(dir, 'kto.jsonl');
    let r = node('--format', 'kto', '--out', kto);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lines(kto).map((x) => x.label), [true, false]);
    assert.match(r.stderr, /7 record\(s\).*label true 1 \/ false 1.*2 duplicate.*1 with an unknown prompt version/);
    assert.equal(lines(kto)[0].prompt[0].content, buildCompletionMessages({ prefix: '비밀 문단 ', suffix: '' })[0]!.content);

    r = node('--format', 'dpo', '--model', 'report-ko');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((x) => [x.chosen[0].content, x.rejected[0].content]), [['보고드립니다.', '보고함.']]);

    r = node('--format', 'sft', '--since', '2027-01-02', '--until', '2027-01-02', '--no-dedupe');
    assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l).messages.at(-1).content), ['보고함.']);

    const train = join(dir, 'train.jsonl');
    const evalF = join(dir, 'eval.jsonl');
    r = node('--format', 'sft', '--out', train, '--eval-share', '0.999', '--eval-out', evalF);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(train, 'utf8'), '', 'the one session went to the evaluation set');
    assert.equal(lines(evalF).length, 2);

    r = node('--format', 'stats');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^base\t5\t3\t3\t0\t1\t1\t0\t0\t1\t60%\t100$/m);
    assert.match(r.stdout, /^report-ko\t1\t1\t1\t/m);
    assert.doesNotMatch(r.stdout + r.stderr, /비밀|보고/, 'stats hold no document text');

    assert.equal(node('--format', 'kto', '--bogus').status, 2);
    assert.equal(spawnSync(process.execPath, [SCRIPT, join(dir, 'none.sqlite'), '--format', 'kto'], { encoding: 'utf8' }).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema 1 records (before 0.8.3, no candidates) still export', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER, session TEXT, user TEXT, model TEXT, prompt_version INTEGER,
    prefix TEXT, suffix TEXT, raw TEXT, shown TEXT, outcome TEXT, kept INTEGER, undone INTEGER, typed_match INTEGER,
    followup TEXT, first_ms INTEGER, total_ms INTEGER, finish TEXT);
    CREATE VIEW v_events AS SELECT * FROM events;
    INSERT INTO events VALUES (1, 5, 's', 'u', 'm', 1, '${PREFIX}', '', 'x', '보고드립니다.', 'accepted', 1, 0, NULL, NULL, 1, 2, 'stop');`);
  const rows = [...readEvents(db)];
  assert.equal(rows.length, 1);
  assert.deepEqual(examplesFor(rows[0]!, { format: 'dpo' }), []);
  assert.deepEqual(examplesFor(rows[0]!, { format: 'kto' }), [{ prompt, completion: a('보고드립니다.'), label: true }]);
  assert.match(statsReport(rows), /^m\t1\t1\t1\t/m);
  db.close();
});

test('stats with scores (0.8.4): lines in the box, position, agreement, probability, kind; schema 2 files move to 3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-export3-'));
  try {
    const path = join(dir, 'train.sqlite');
    // a schema 2 file (0.8.3): no scores / samples columns yet
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); INSERT INTO meta VALUES ('schema', '2');
      CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, session TEXT NOT NULL, user TEXT NOT NULL, model TEXT NOT NULL,
        prompt_version INTEGER NOT NULL, prefix TEXT NOT NULL, suffix TEXT NOT NULL, raw TEXT NOT NULL, shown TEXT NOT NULL,
        outcome TEXT NOT NULL, kept INTEGER, undone INTEGER, typed_match INTEGER, followup TEXT, first_ms INTEGER, total_ms INTEGER,
        finish TEXT, candidates TEXT, rank INTEGER);`);
    old.close();
    const t = TrainStore.open(path)!;
    const base: Omit<TrainRow, 'ts' | 'outcome'> = { session: 's', user: 'u', model: 'm', promptVersion: 1, prefix: '문단 ', suffix: '', raw: '가나다', shown: '가나다' };
    const cands = ['가나다', '라마바', '사아자'];
    const scores = [{ k: 'm' as const, s: 5, p: 0.9 }, { k: 'm' as const, s: 2, p: 0.5 }, { k: 'v' as const, s: 1, p: 0.1 }];
    t.add({ ...base, ts: 1, outcome: 'accepted', kept: true, undone: false, candidates: cands, scores, rank: 0, samples: 8 });
    t.add({ ...base, ts: 2, outcome: 'accepted', kept: true, undone: false, shown: '라마바', candidates: cands, scores, rank: 1, samples: 8 });
    t.add({ ...base, ts: 3, outcome: 'dismissed', candidates: cands, scores, rank: 0, samples: 8 });
    t.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT v FROM meta WHERE k = 'schema'").get() as { v: string }).v, '3');
      const rows = [...readEvents(db)];
      assert.equal(rows[0]!.samples, 8);
      const out = statsReport(rows);
      assert.match(out, /^lines in box\tshown\ttaken\ttaken\/shown\n3\t3\t2\t66\.7%$/m);
      assert.match(out, /^position\tshown\ttaken\ttaken\/shown\n1\t3\t1\t33\.3%\n2\t3\t1\t33\.3%\n3\t3\t0\t0%$/m);
      assert.match(out, /^agreement \(samples\)\tshown\ttaken\ttaken\/shown\n1\t3\t0\t0%\n2\t3\t1\t33\.3%\n5\t3\t1\t33\.3%$/m);
      assert.match(out, /^probability\tshown\ttaken\ttaken\/shown\n0\.0-0\.2\t3\t0\t0%\n0\.4-0\.6\t3\t1\t33\.3%\n0\.8-1\.0\t3\t1\t33\.3%$/m);
      assert.match(out, /^kind\tshown\ttaken\ttaken\/shown\nmodel\t6\t2\t33\.3%\nshort variant\t3\t0\t0%$/m);
      assert.doesNotMatch(out, /가나다|라마바|문단/);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
