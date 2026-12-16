// Picking suggestions (0.8.4, docs/autocomplete.md 13): sampling in the request, token log
// probabilities in the stream, tidy rules, short variants, scores, the pick (at least three, the
// rest over the bar, streamed ones stay), the relay's final list on the tunnel and the settings.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkFinalList,
  COMPLETE_MAX_SAMPLES,
  completionRequestBody,
  firstWord,
  parseLlmEnd,
  parseStreamChoices,
  pickSuggestions,
  scoreSamples,
  shortVariant,
  tidyCompletion,
  type Sample,
} from '../../packages/protocol/src/index.ts';
import { relayConfig } from '../../packages/server/src/relay-config.ts';

const ctx = { prefix: '2026년 정기 회의', suffix: '' };

test('request: n, temperature, top_p, min_p, logprobs; n is capped', () => {
  const b = completionRequestBody('m', ctx, 64, { n: 8, temperature: 0.8, topP: 0.9, minP: 0.05, logprobs: true });
  assert.equal(b.n, 8);
  assert.equal(b.temperature, 0.8);
  assert.equal(b.top_p, 0.9);
  assert.equal(b.min_p, 0.05);
  assert.equal(b.logprobs, true);
  const d = completionRequestBody('m', ctx, 64, { n: 8 });
  assert.equal(d.temperature, 0.7, 'several samples: a little warmer by default');
  assert.equal(d.min_p, undefined);
  assert.equal(d.logprobs, undefined);
  assert.equal(completionRequestBody('m', ctx, 64, { n: 99 }).n, COMPLETE_MAX_SAMPLES);
  assert.equal(completionRequestBody('m', ctx).temperature, 0.2, 'one sample: as before');
});

test('stream: token log probabilities per choice', () => {
  const ev = { choices: [{ index: 3, delta: { content: '보고' }, logprobs: { content: [{ token: '보', logprob: -0.1 }, { token: '고', logprob: -0.5 }, { logprob: 'x' }] } }] };
  assert.deepEqual(parseStreamChoices(JSON.stringify(ev))!.deltas, [{ i: 3, text: '보고', lp: [-0.1, -0.5] }]);
  const none = { choices: [{ index: 0, delta: { content: '가' }, logprobs: null }] };
  assert.deepEqual(parseStreamChoices(JSON.stringify(none))!.deltas, [{ i: 0, text: '가' }]);
});

test('tidy: repeated phrase, unclosed bracket, cut at the token limit; amounts stay', () => {
  assert.equal(tidyCompletion('검토하였으며 검토하였으며 검토하'), '검토하였으며');
  assert.equal(tidyCompletion('사업비 1,000,000원을 집행함.'), '사업비 1,000,000원을 집행함.');
  assert.equal(tidyCompletion('예산을 확보함(세부 내역은'), '예산을 확보함');
  assert.equal(tidyCompletion('예산(안)을 확보함.'), '예산(안)을 확보함.');
  assert.equal(tidyCompletion('「계획」을 수립함.'), '「계획」을 수립함.');
  assert.equal(tidyCompletion('계획을 수립함. 다음으로 세부 일정을 정', 'length'), '계획을 수립함.');
  assert.equal(tidyCompletion('계획을 수립하고 세부 일정을 정', 'length'), '계획을 수립하고 세부 일정을');
  assert.equal(tidyCompletion('계획을수립하고', 'length'), '', 'cut off with no word boundary: nothing');
  assert.equal(tidyCompletion('계획을 수립함.', 'length'), '계획을 수립함.');
  assert.equal(tidyCompletion('(', undefined), '');
});

test('short variants: first clause or sentence of a long suggestion', () => {
  assert.equal(shortVariant(' 검토하였으며, 추가 의견은 다음 주에 보고드릴 예정임.'), ' 검토하였으며,');
  assert.equal(shortVariant('계획을 수립함. 세부 일정은 별도로 보고함.'), '계획을 수립함.');
  assert.equal(shortVariant('예산을 확보하고 집행 계획을 수립함.'), '예산을 확보하고');
  assert.equal(shortVariant('결과를 보고드립니다.'), null, 'short: none');
  assert.equal(shortVariant('현장 점검 결과를 정리하여 보고드립니다'), '현장 점검 결과를 정리하여');
  assert.equal(shortVariant('현장 점검 결과를 모두 보고드립니다'), null, 'no cut point');
  assert.equal(shortVariant('네, 현장 점검 결과를 정리함.'), null, 'head too short');
  assert.equal(firstWord(' 결과를, 보고'), '결과를');
});

const S = (raw: string, extra: Partial<Sample> = {}): Sample => ({ raw, finish: 'stop', ...extra });

test('scores: agreement on the first word, geometric mean probability', () => {
  const sc = scoreSamples([S(' 결과를 보고함.', { lpSum: Math.log(0.5) * 4, lpN: 4, lpMin: Math.log(0.2) }), S(' 결과를 정리함.'), S(' 검토 의견임.'), S('')], ctx.prefix, ctx.suffix);
  assert.deepEqual(sc.map((x) => x.support), [2, 2, 1, 0]);
  assert.ok(Math.abs(sc[0]!.prob! - 0.5) < 1e-9);
  assert.ok(Math.abs(sc[0]!.minProb! - 0.2) < 1e-9);
  assert.equal(sc[1]!.prob, undefined);
  assert.equal(sc[3]!.text, '');
});

test('pick: at least three whatever the scores, the rest over the bar, at most five, streamed ones stay', () => {
  const samples = [
    S(' 결과를 보고함.'),
    S(' 결과를 보고함.'),
    S(' 결과를 정리함.'),
    S(' 검토 의견임.'),
    S(' 관련 자료임.'),
    S(' 추가 사항임.'),
    S(' 기타 내용임.'),
    S(' 결과를 보고함.'),
  ];
  // no bar (shadow period): distinct ones up to five, best first (agreement, then sample order)
  assert.deepEqual(pickSuggestions(samples, ctx.prefix, ctx.suffix).map((x) => x.text), [' 결과를 보고함.', ' 결과를 정리함.', ' 검토 의견임.', ' 관련 자료임.', ' 추가 사항임.']);
  // a bar: three regardless, beyond that only those agreeing with at least one other sample
  assert.deepEqual(pickSuggestions(samples, ctx.prefix, ctx.suffix, { minSupport: 2 }).map((x) => x.text), [' 결과를 보고함.', ' 결과를 정리함.', ' 검토 의견임.']);
  // streamed ones stay even when others score better; they come first, then up to three, then over the bar
  const p = pickSuggestions(samples, ctx.prefix, ctx.suffix, { streamed: [5, 6], minSupport: 2 });
  assert.deepEqual(p.map((x) => x.text), [' 추가 사항임.', ' 기타 내용임.', ' 결과를 보고함.', ' 결과를 정리함.']);
  // probability bar (needs log probabilities: none here, so nothing passes beyond three)
  assert.equal(pickSuggestions(samples, ctx.prefix, ctx.suffix, { minProb: 0.1 }).length, 3);
});

test('pick: fewer than three distinct: short variants fill in, never duplicates', () => {
  const long = ' 검토하였으며, 추가 의견은 다음 주에 보고드릴 예정임.';
  const p = pickSuggestions([S(long), S(long), S(long)], ctx.prefix, ctx.suffix);
  assert.deepEqual(p.map((x) => [x.text, x.kind]), [[long, 'model'], [' 검토하였으며,', 'variant']]);
  assert.deepEqual(pickSuggestions([S(''), S('```')], ctx.prefix, ctx.suffix), [], 'nothing usable');
  // a cut-off sample is tidied before it is shown
  assert.deepEqual(pickSuggestions([S(' 결과를 보고함. 다음 일정', { finish: 'length' })], ctx.prefix, ctx.suffix).map((x) => x.text), [' 결과를 보고함.']);
});

test('tunnel end: the final list within limits, gated only when ok', () => {
  assert.deepEqual(parseLlmEnd({ ok: true, final: ['가', '나'] }), { ok: true, final: ['가', '나'] });
  assert.deepEqual(parseLlmEnd({ ok: true, final: [], gated: true }), { ok: true, final: [], gated: true });
  assert.deepEqual(parseLlmEnd({ ok: false, reason: 'busy', final: ['가'], gated: true }), { ok: false, reason: 'busy' });
  assert.deepEqual(parseLlmEnd({ ok: true, final: ['가', 3] }), { ok: true }, 'a bad list is dropped');
  assert.equal(checkFinalList(['1', '2', '3', '4', '5', '6']), null);
  assert.equal(checkFinalList(['가'.repeat(81)]), null);
  assert.equal(checkFinalList(['']), null);
});

test('relay settings: sampling and quality bars', () => {
  const ok = relayConfig(['--vllm-url=http://h:8000', '--vllm-n', '10', '--vllm-temperature', '0.8', '--vllm-top-p=0.9', '--vllm-min-p', '0.05', '--vllm-logprobs', 'on', '--suggest-min-support', '2', '--suggest-min-prob', '0.3', '--suggest-floor-prob', '0.2']);
  assert.ok(ok.ok);
  assert.deepEqual(
    { ...ok.config.llm, url: undefined, timeoutMs: undefined, maxConcurrency: undefined, maxPerHost: undefined },
    { url: undefined, timeoutMs: undefined, maxConcurrency: undefined, maxPerHost: undefined, candidates: 10, temperature: 0.8, topP: 0.9, minP: 0.05, logprobs: true, suggest: { minSupport: 2, minProb: 0.3, floorProb: 0.2 } },
  );
  const file = relayConfig(['--vllm-url=http://h:8000'], { vllmN: 6, vllmLogprobs: true, suggestFloorProb: 0.25 });
  assert.ok(file.ok && file.config.llm?.candidates === 6 && file.config.llm.logprobs === true && file.config.llm.suggest?.floorProb === 0.25);
  const dflt = relayConfig(['--vllm-url=http://h:8000']);
  assert.ok(dflt.ok && dflt.config.llm?.candidates === 8 && dflt.config.llm.suggest === undefined && !dflt.config.llm.logprobs);
  for (const [args, re] of [
    [['--vllm-n', '11'], /--vllm-n 11/],
    [['--vllm-n', '0'], /--vllm-n 0/],
    [['--vllm-temperature', '3'], /--vllm-temperature/],
    [['--vllm-top-p', '0'], /--vllm-top-p/],
    [['--vllm-logprobs', 'yes'], /on 또는 off/],
    [['--suggest-min-prob', '0.3'], /--vllm-logprobs on과 함께/],
    [['--suggest-floor-prob', '1.5', '--vllm-logprobs', 'on'], /0~1/],
    [['--vllm-n', '4', '--suggest-min-support', '5'], /1~4/],
  ] as const) {
    const r = relayConfig(['--vllm-url=http://h:8000', ...args]);
    assert.ok(!r.ok && re.test(r.error), `${args.join(' ')}: ${r.ok ? 'accepted' : r.error}`);
  }
  const noUrl = relayConfig(['--vllm-n', '8']);
  assert.ok(!noUrl.ok && /--vllm-url과 함께/.test(noUrl.error));
});
