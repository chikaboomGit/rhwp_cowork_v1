// The host PC's word dictionary (docs/autocomplete.md 9): words and sequences (lexicon.ts), the
// SQLite dictionary (local-suggest.ts) and the hub using it when no model answers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { caretWords, gramsOf, stemForms, stemOf, tokenize, typedSince, type ClientMsg, type CompletionContext, type ServerMsg } from '../../packages/protocol/src/index.ts';
import { Auth } from '../../packages/server/src/auth.ts';
import { CoworkHub, type HubConn } from '../../packages/server/src/hub.ts';
import { LocalSuggest, type LocalSuggester } from '../../packages/server/src/local-suggest.ts';
import type { LlmUpstream } from '../../packages/server/src/relay-client.ts';
import { DocStore } from '../../packages/server/src/store.ts';

const DAY = 86_400_000;

test('words and sequences: sentence breaks, digits, what was typed since the last request, the caret', () => {
  assert.deepEqual(
    tokenize('검토 결과를 보고드립니다. 다음, 일정은').map((t) => [t.w, t.seg]),
    [
      ['검토', 0],
      ['결과를', 0],
      ['보고드립니다', 0],
      ['다음', 1],
      ['일정은', 1],
    ],
  );
  // digits are not learned and break a sequence; so does a bracket
  assert.deepEqual(
    tokenize('2026년 사업 계획(안) 보고').map((t) => [t.w, t.seg]),
    [
      ['사업', 1],
      ['계획', 1],
      ['안', 2],
      ['보고', 3],
    ],
  );

  const g = gramsOf('회의 결과를 보고드립니다');
  assert.deepEqual(g.words, ['회의', '결과를', '보고드립니다']);
  assert.deepEqual(g.next, [
    ['', '회의', '결과를'],
    ['', '결과를', '보고드립니다'],
    ['회의', '결과를', '보고드립니다'],
  ]);
  // while typing, the word at the end may still grow; words before `from` were counted already
  assert.deepEqual(gramsOf('회의 결과를 보고', 0, false).words, ['회의', '결과를']);
  assert.deepEqual(gramsOf('회의 결과를 보고드립니다. ', 7, false).words, ['보고드립니다']);

  const prev = '첫 문단입니다.\n회의 결과를 보고';
  assert.equal(typedSince(prev, prev + '드립니다. '), prev.length);
  assert.equal(typedSince(prev, '다른 곳의 글'), -1, 'the caret moved');
  assert.equal(typedSince(undefined, prev), -1);
  assert.equal(typedSince('x'.repeat(300) + 'abc', 'x'.repeat(250) + 'abcdef'), 253, 'the context window slid');

  const cw = (prefix: string) => {
    const { sentence, ...rest } = caretWords(prefix);
    return { ...rest, sentence: sentence.map((t) => prefix.slice(-300).slice(t.start, t.end)) };
  };
  assert.deepEqual(cw('이번 회의 결과를 보고드'), { ctx: ['회의', '결과를'], partial: '보고드', needSpace: false, sentence: ['이번', '회의', '결과를', '보고드'] });
  assert.deepEqual(cw('끝. 이번 회의 결과를 '), { ctx: ['회의', '결과를'], partial: '', needSpace: false, sentence: ['이번', '회의', '결과를'] });
  assert.deepEqual(cw('이번 회의 결과를,'), { ctx: ['회의', '결과를'], partial: '', needSpace: true, sentence: ['이번', '회의', '결과를'] });
  assert.deepEqual(cw('보고드립니다. '), { ctx: [], partial: '', needSpace: false, sentence: [] }, 'a new sentence');
  assert.deepEqual(cw('예산 2026'), { ctx: [], partial: '', needSpace: false, sentence: [] }, 'digits');
});

test('dictionary: completes a word, continues with likely words, learns typing once, skips known paragraphs', () => {
  let now = 1_000 * DAY;
  const d = LocalSuggest.open(':memory:', { now: () => now })!;
  assert.ok(d);
  try {
    assert.equal(d.suggest('회의 결과를 보고드', ''), '', 'empty dictionary: nothing');
    const report = ['회의 결과를 보고드립니다', '검토 결과를 보고드립니다', '점검 결과를 보고드립니다', '보고서를 제출합니다'];
    assert.equal(d.learnTexts(report), 4);
    assert.equal(d.learnTexts(report), 0, 'the same paragraphs again: not counted twice');

    assert.equal(d.suggest('이번 회의 결과를 보고드', ''), '립니다');
    assert.equal(d.suggest('이번 회의 결과를 ', ''), '보고드립니다', 'the next word after a space');
    assert.equal(d.suggest('이번 회의 결과를,', ''), ' 보고드립니다', 'after a comma: with a space');
    assert.equal(d.suggest('보', ''), '', 'one letter is too little');
    assert.equal(d.suggest('보고드립니다. ', ''), '', 'no guess at a new sentence');
    assert.equal(d.suggest('보고서를 ', ''), '', 'a pair seen once is not enough');

    // several: the first is the one above, then other words that complete / follow
    d.learnTexts(['결과를 보고합니다', '결과를 보고합니다 그리고', '결과를 정리합니다', '결과를 정리합니다 다시']);
    const many = d.suggestions('이번 회의 결과를 보고', '', 5);
    assert.equal(many[0], d.suggest('이번 회의 결과를 보고', ''));
    assert.ok(many.includes('합니다'), `another completion of the word: ${JSON.stringify(many)}`);
    assert.equal(new Set(many).size, many.length, 'no repeats');
    const next = d.suggestions('이번 회의 결과를 ', '', 5);
    assert.equal(next[0], '보고드립니다');
    assert.ok(next.includes('정리합니다'), `another next word: ${JSON.stringify(next)}`);
    assert.deepEqual(d.suggestions('결과를,', '', 5).map((t) => t.startsWith(' ')), d.suggestions('결과를,', '', 5).map(() => true), 'after a comma: all with a space');
    assert.equal(d.suggestions('이번 회의 결과를 ', '', 1).length, 1);

    // the word whose neighbour matches wins over the more frequent one
    d.learnTexts(['예산 보고서 작성', '예산 보고서 검토', '연간 보고서 작성']);
    assert.equal(d.suggest('회의 결과를 보고', ''), '드립니다');

    // typing: only finished words typed since the same user's previous request
    const e = LocalSuggest.open(':memory:', { now: () => now })!;
    let text = '제목\n';
    for (const piece of ['향후 추진 ', '일정을 ', '안내드립니다. ', '향후 추진 ', '일정을 ', '안내드']) {
      text += piece;
      e.learnTyping('u1', text);
    }
    assert.equal(e.suggest('그래서 향후 추진 일정을 안내', ''), '드립니다');
    assert.equal(e.suggest('그래서 향후 추진 ', ''), '일정을', '"일정을 안내드립니다" was finished once: not enough to go on');
    e.learnTyping('u2', '다른 사람 글'); // another user: separate
    e.forget('u1');
    e.close();

    // old rarely seen words go after 60 days (at most once a day)
    const dir = mkdtempSync(join(tmpdir(), 'cowork-dict-'));
    try {
      const path = join(dir, 'autocomplete-local.sqlite');
      const f = LocalSuggest.open(path, { now: () => now })!;
      f.learnTexts(['한 번 나온 낱말들', '자주 쓰는 말 자주 쓰는 말']);
      f.close();
      // another program reads it while it is open (WAL)
      const g = LocalSuggest.open(path, { now: () => now })!;
      const reader = new DatabaseSync(path, { readOnly: true });
      assert.equal((reader.prepare('SELECT n FROM words WHERE w = ?').get('자주') as { n: number }).n, 2);
      g.learnTexts(['읽는 동안 쓰기']);
      assert.equal((reader.prepare('SELECT COUNT(*) AS c FROM words WHERE w = ?').get('쓰기') as { c: number }).c, 1);
      reader.close();
      g.close();
      now += 61 * DAY;
      const h = LocalSuggest.open(path, { now: () => now })!;
      h.close();
      const r = new DatabaseSync(path, { readOnly: true });
      const words = (r.prepare('SELECT w FROM words ORDER BY w').all() as Array<{ w: string }>).map((x) => x.w);
      r.close();
      assert.ok(words.includes('자주') && !words.includes('낱말들'), words.join(','));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    d.close();
  }
  assert.equal(LocalSuggest.open(join(tmpdir(), 'no-such-dir-\u0000', 'x.sqlite')), null, 'cannot open: no dictionary, no throw');
});

test('dictionary: stupid backoff, sure chains only, other forms of the word at the caret (docs/autocomplete.md 15)', () => {
  assert.equal(stemOf('보고서를'), '보고서');
  assert.equal(stemOf('기준이'), '기준');
  assert.equal(stemOf('사업에서는'), '사업', 'the longest particle');
  assert.equal(stemOf('서울로'), '서울', '로 also follows ㄹ');
  assert.equal(stemOf('사람를'), '사람를', '를 does not follow a consonant');
  assert.equal(stemOf('결과'), '결과', 'the stem keeps two syllables');
  const forms = stemForms('보고서');
  assert.ok(forms[0] === '보고서' && forms.includes('보고서를') && forms.includes('보고서의') && !forms.includes('보고서을'), JSON.stringify(forms));

  const d = LocalSuggest.open(':memory:')!;
  try {
    // the last two words win over the last one, which still offers its own
    d.learnTexts(['예산 보고서 작성', '예산 보고서 작성 완료', '연간 보고서 검토', '분기 보고서 검토', '월간 보고서 검토']);
    assert.deepEqual(d.suggestions('올해 예산 보고서 ', '', 5), ['작성', '검토']);
    assert.deepEqual(d.suggestions('이 보고서 ', '', 5), ['검토', '작성'], 'only the last word: most often first');

    // words are added after the first only when nearly always so
    d.learnTexts(['향후 추진 일정을 안내드립니다', '향후 추진 일정을 안내드립니다.', '추진 일정을 안내드립니다 다시']);
    assert.equal(d.suggest('그리고 향후 ', ''), '추진 일정을 안내드립니다');
    d.learnTexts(['향후 추진 방향을 검토함', '향후 추진 방향을 검토할 것']);
    assert.equal(d.suggest('그리고 향후 ', ''), '추진', 'two ways on after "향후 추진": only the sure word');

    // "계획서를" was never followed by anything; its other forms were
    assert.equal(d.suggest('새 계획서를 ', ''), '');
    d.learnTexts(['계획서의 수립 기준', '계획서는 수립 중입니다']);
    assert.equal(d.suggest('새 계획서를 ', ''), '수립');
  } finally {
    d.close();
  }
});

// ------------------------------------------------------------------ hub

class FakeConn implements HubConn {
  texts: ServerMsg[] = [];
  sendText(text: string): void {
    this.texts.push(JSON.parse(text) as ServerMsg);
  }
  sendBinary(): void {}
  close(): void {}
  all<T extends ServerMsg['t']>(t: T): Array<Extract<ServerMsg, { t: T }>> {
    return this.texts.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t);
  }
}

class FakeModel implements LlmUpstream {
  up = false;
  calls = 0;
  answer: { text?: string; ok: boolean; reason?: 'unavailable' | 'busy' | 'timeout' | 'error' | 'bad-request' } = { text: '모델 글', ok: true };
  available(): boolean {
    return this.up;
  }
  complete(_ctx: CompletionContext, onDelta: (t: string, i: number) => void, onEnd: (ok: boolean, reason?: 'unavailable' | 'busy' | 'timeout' | 'error' | 'bad-request') => void): () => void {
    this.calls++;
    queueMicrotask(() => {
      if (this.answer.text) onDelta(this.answer.text, 0);
      onEnd(this.answer.ok, this.answer.reason);
    });
    return () => {};
  }
}

class FakeDict implements LocalSuggester {
  learned: string[] = [];
  seeds: string[] = [];
  suggest(prefix: string): string {
    return prefix.endsWith('보고드') ? '립니다' : '';
  }
  suggestions(prefix: string): string[] {
    return prefix.endsWith('보고드') ? ['립니다'] : [];
  }
  learnTyping(key: string, prefix: string): void {
    this.learned.push(`${key}:${prefix}`);
  }
  learnTexts(texts: readonly string[]): number {
    this.seeds.push(...texts);
    return texts.length;
  }
  forget(): void {}
}

function hubSetup(drm = false) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-dict-hub-'));
  DocStore.create(join(root, 's'), { id: 's1', doc: { name: '보고서.hwp', format: 'hwp' }, outputDir: root, createdAt: 1, ...(drm ? { drm: true } : {}) }, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1]));
  const session = DocStore.open(join(root, 's', 's1'));
  const auth = new Auth({ tokenTtlMs: 60_000, maxParticipants: 10, joinAttemptsPerMinute: 10 });
  let now = 10_000;
  const hub = new CoworkHub(auth, session, { compactAfterMs: 1e9, flushTimeoutMs: 0, now: () => now });
  const peer = (p: ReturnType<Auth['joinHost']>) => {
    const c = new FakeConn();
    hub.attach(p, c);
    return { p, c, send: (m: ClientMsg) => hub.handleText(p.id, c, JSON.stringify(m)) };
  };
  const host = peer(auth.joinHost('호스트', '127.0.0.1'));
  const r = auth.join(auth.inviteInfo().token, '김민수', '10.0.0.2');
  assert.ok(r.ok);
  const guest = peer(r.participant);
  return { hub, host, guest, session, tick: (ms = 1000) => (now += ms), close: () => (hub.dispose(), rmSync(root, { recursive: true, force: true })) };
}

const settle = () => new Promise((r) => setImmediate(r));

test('hub: the dictionary answers when no model does, for every editor; learning and seeds; DRM sessions do not learn', async () => {
  const s = hubSetup();
  try {
    const model = new FakeModel();
    const dict = new FakeDict();
    s.hub.setLlm(model);
    assert.equal(s.guest.c.all('llm').length, 0, 'nothing to offer yet');
    s.hub.setLocal(dict, { learn: true });
    assert.deepEqual(s.guest.c.all('llm').at(-1), { t: 'llm', available: true, source: 'local', learn: true });

    // no model: the dictionary, marked as such
    s.guest.send({ t: 'complete', id: 'a1', prefix: '회의 결과를 보고드', suffix: '' });
    await settle();
    assert.deepEqual(s.guest.c.all('completeChunk'), [{ t: 'completeChunk', id: 'a1', text: '립니다', src: 'local' }]);
    assert.deepEqual(s.guest.c.all('completeEnd').at(-1), { t: 'completeEnd', id: 'a1', ok: true });
    assert.equal(model.calls, 0);
    assert.ok(dict.learned.some((l) => l.endsWith(':회의 결과를 보고드')), 'it learns from every editor');

    // the model comes: still the dictionary for those who did not turn LLM suggestions on (0.9.3) ...
    model.up = true;
    s.hub.llmChanged();
    assert.equal(s.guest.c.all('llm').at(-1)?.source, 'model');
    s.tick();
    s.guest.send({ t: 'complete', id: 'a2off', prefix: '회의 결과를 보고드', suffix: '' });
    await settle();
    assert.equal(model.calls, 0, 'the model is not asked');
    assert.deepEqual(s.guest.c.all('completeChunk').at(-1), { t: 'completeChunk', id: 'a2off', text: '립니다', src: 'local' });
    // ... and the model answers first for those who did
    s.tick();
    s.guest.send({ t: 'complete', id: 'a2', prefix: '회의 결과를 보고드', suffix: '', model: true });
    await settle();
    assert.equal(model.calls, 1);
    assert.deepEqual(s.guest.c.all('completeChunk').at(-1), { t: 'completeChunk', id: 'a2', text: '모델 글' });

    // the model fails before any text: the dictionary answers the same request
    model.answer = { ok: false, reason: 'timeout' };
    s.tick();
    s.guest.send({ t: 'complete', id: 'a3', prefix: '회의 결과를 보고드', suffix: '', model: true });
    await settle();
    assert.deepEqual(s.guest.c.all('completeChunk').at(-1), { t: 'completeChunk', id: 'a3', text: '립니다', src: 'local' });
    assert.deepEqual(s.guest.c.all('completeEnd').at(-1), { t: 'completeEnd', id: 'a3', ok: true });
    // ... but not a request the model refused as malformed
    model.answer = { ok: false, reason: 'bad-request' };
    s.tick();
    s.guest.send({ t: 'complete', id: 'a4', prefix: '회의 결과를 보고드', suffix: '', model: true });
    await settle();
    assert.deepEqual(s.guest.c.all('completeEnd').at(-1), { t: 'completeEnd', id: 'a4', ok: false, reason: 'bad-request' });

    // the document seed: only from the host
    s.guest.send({ t: 'lexiconSeed', texts: ['참여자가 보낸 글'] });
    s.host.send({ t: 'lexiconSeed', texts: ['호스트 문서의 문단', 42 as unknown as string] });
    assert.deepEqual(dict.seeds, ['호스트 문서의 문단']);
  } finally {
    s.close();
  }

  const d = hubSetup(true);
  try {
    const dict = new FakeDict();
    d.hub.setLocal(dict, { learn: true });
    assert.deepEqual(d.guest.c.all('llm').at(-1), { t: 'llm', available: true, source: 'local' }, 'no learn flag: the host editor sends no seed');
    d.guest.send({ t: 'complete', id: 'b1', prefix: '회의 결과를 보고드', suffix: '' });
    d.host.send({ t: 'lexiconSeed', texts: ['보안 문서의 문단'] });
    await settle();
    assert.equal(d.guest.c.all('completeChunk').at(-1)?.text, '립니다', 'a DRM session still gets suggestions');
    assert.deepEqual(dict.learned, []);
    assert.deepEqual(dict.seeds, []);
  } finally {
    d.close();
  }
});
