// Autocomplete wire rules (packages/protocol/src/complete.ts): clean-up of model output
// (repeated context, chat tokens, labels, spaces, length), the prompt, and SSE parsing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCompletionMessages,
  checkCompletionContext,
  cleanCompletion,
  completionRequestBody,
  COMPLETE_MAX_PREFIX,
  checkFeedback,
  COMPLETE_CANDIDATES,
  CURSOR_MARK,
  decodeLlmChunk,
  encodeLlmChunk,
  parseStreamChoices,
  parseStreamData,
  rankCompletions,
  SseReader,
} from '../../packages/protocol/src/index.ts';

test('clean-up: plain continuation is kept', () => {
  assert.equal(cleanCompletion('드립니다.', '회의 결과를 보고', ''), '드립니다.');
  assert.equal(cleanCompletion(' 검토 결과를 보고드립니다.', '이번 사업에 대해', ''), ' 검토 결과를 보고드립니다.');
});

test('clean-up: repeated text before the caret is removed', () => {
  // the whole sentence again
  assert.equal(cleanCompletion('회의 결과를 보고드립니다.', '2026년 정기 회의 결과를 보고', ''), '드립니다.');
  // the last word again (two letters, a whole word)
  assert.equal(cleanCompletion('결과에 따라 조치함', '검토 결과', ''), '에 따라 조치함');
  // spaces differ
  assert.equal(cleanCompletion('회의결과를 보고드립니다', '회의 결과를  보고', ''), '드립니다');
  // a syllable that merely matches the prefix end stays
  assert.equal(cleanCompletion('다만 일부 항목은 보완이 필요함', '검토를 완료하였다. ', ''), '다만 일부 항목은 보완이 필요함');
  assert.equal(cleanCompletion('보고서를 제출함', '결과를 ', ''), '보고서를 제출함');
  // the space after the repeated word stays with the new text
  assert.equal(cleanCompletion('회의 검토 결과를 보고드립니다.', '2026년 정기 회의', ''), ' 검토 결과를 보고드립니다.');
  assert.equal(cleanCompletion('회의 검토 결과', '정기 회의 ', ''), '검토 결과');
  // nothing new at all
  assert.equal(cleanCompletion('결과를 보고', '회의 결과를 보고', ''), '');
});

test('clean-up: repeated text after the caret is removed', () => {
  assert.equal(cleanCompletion('추진 계획을 수립하고 예산을', '사업의 ', ' 예산을 확보한다.'), '추진 계획을 수립하고');
  // the model went on past the suffix
  assert.equal(cleanCompletion('세부 일정은 별첨과 같으며 향후 진행 상황을 보고함', '', ' 향후 진행 상황을 보고함.'), '세부 일정은 별첨과 같으며');
  assert.equal(cleanCompletion('관계 부처와 협의하여', '이 사안은 ', ' 결정할 예정임'), '관계 부처와 협의하여');
  // the space before the repeated words stays when the suffix has none
  assert.equal(cleanCompletion('협의하여 결정할', '이 사안은 ', '결정할 예정임'), '협의하여 ');
});

test('clean-up: chat tokens, labels, quotes, fences, extra lines', () => {
  assert.equal(cleanCompletion('<start_of_turn>model\n결과를 보고함<end_of_turn>', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('출력: 결과를 보고함', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('"결과를 보고함"', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('```\n결과를 보고함\n```', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('결과를 보고함\n두 번째 줄', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion(`회의 ${CURSOR_MARK}결과를 보고함`, '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('결과를\t보고함', '회의 ', ''), '결과를 보고함');
});

test('clean-up: spaces at the caret and length', () => {
  assert.equal(cleanCompletion('  결과를  보고함  ', '회의 ', ''), '결과를 보고함');
  assert.equal(cleanCompletion('결과를 ', '회의 ', ' 보고함'), '결과를');
  assert.equal(cleanCompletion('...', '회의 ', ''), '');
  const long = '가나다라마바사아자차 '.repeat(12);
  const out = cleanCompletion(long, '회의 ', '', { maxChars: 40 });
  assert.ok([...out].length <= 40 && !out.endsWith(' '), out);
  const sentence = cleanCompletion('결과를 보고함. 이어서 세부 내용을 설명하는 아주 긴 문장이 계속 이어짐', '회의 ', '', { maxChars: 30 });
  assert.equal(sentence, '결과를 보고함. 이어서 세부 내용을 설명하는 아주 긴'); // cut at a space
  assert.equal(cleanCompletion('결과를 보고함. 이어서 세부 내용을 설명함. 그리고 계속', '회의 ', '', { maxChars: 30 }), '결과를 보고함. 이어서 세부 내용을 설명함.'); // after a sentence
});

test('clean-up while streaming: a possible echo is held back', () => {
  const prefix = '2026년 정기 회의 결과를 보고';
  assert.equal(cleanCompletion('회의 결', prefix, '', { partial: true }), '');
  assert.equal(cleanCompletion('회의 결과를 보고드', prefix, '', { partial: true }), '드');
  assert.equal(cleanCompletion('"결과를', '회의 ', '', { partial: true }), '결과를');
});

test('context check', () => {
  assert.deepEqual(checkCompletionContext({ prefix: '가', suffix: '' }), { prefix: '가', suffix: '' });
  assert.equal(checkCompletionContext({ prefix: '  ', suffix: '' }), null);
  assert.equal(checkCompletionContext({ prefix: 'x'.repeat(COMPLETE_MAX_PREFIX + 1), suffix: '' }), null);
  assert.equal(checkCompletionContext({ prefix: 1, suffix: '' }), null);
  assert.equal(checkCompletionContext(null), null);
});

test('prompt: one user turn with the caret mark, streaming request body', () => {
  const m = buildCompletionMessages({ prefix: '앞 글', suffix: '뒤 글' });
  assert.equal(m.length, 1);
  assert.equal(m[0]!.role, 'user');
  assert.ok(m[0]!.content.endsWith(`앞 글${CURSOR_MARK}뒤 글`));
  const body = completionRequestBody('gemma', { prefix: 'a', suffix: '' });
  assert.equal(body.stream, true);
  assert.equal(body.model, 'gemma');
  assert.deepEqual(body.stop, ['\n']);
});

test('SSE: lines split across chunks, [DONE], finish reasons', () => {
  const r = new SseReader();
  const ev = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;
  const all = ev('결과') + ev('를 보고') + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` + 'data: [DONE]\n\n';
  const payloads: string[] = [];
  for (let i = 0; i < all.length; i += 7) payloads.push(...r.push(all.slice(i, i + 7)));
  payloads.push(...r.end());
  const deltas = payloads.map(parseStreamData);
  assert.equal(deltas.map((d) => d?.text ?? '').join(''), '결과를 보고');
  assert.deepEqual(deltas[2], { text: '', done: true, finish: 'stop' });
  assert.deepEqual(deltas[3], { text: '', done: true });
  assert.equal(parseStreamData('not json'), null);
  assert.deepEqual(parseStreamData(JSON.stringify({ choices: [{ text: '가' }] })), { text: '가', done: false });
  // comments and other fields are ignored, CRLF lines are read
  assert.deepEqual(new SseReader().push(': ping\r\nevent: x\r\ndata: [DONE]\r\n'), ['[DONE]']);
});

test('several suggestions: n in the request, choices by index, ranking, the tunnel chunk, feedback rank', () => {
  // one sample: as before; several: n, a little warmer
  assert.equal(completionRequestBody('gemma', { prefix: 'a', suffix: '' }).n, undefined);
  const b = completionRequestBody('gemma', { prefix: 'a', suffix: '' }, 64, COMPLETE_CANDIDATES);
  assert.equal(b.n, 5);
  assert.ok((b.temperature as number) > 0.2);

  // stream events carry the choice index; several choices in one event are read too
  assert.deepEqual(parseStreamChoices(JSON.stringify({ choices: [{ index: 2, delta: { content: '가' } }] })), { deltas: [{ i: 2, text: '가' }], done: false });
  assert.deepEqual(parseStreamChoices(JSON.stringify({ choices: [{ index: 0, delta: { content: '나' } }, { index: 1, delta: {}, finish_reason: 'stop' }] })), {
    deltas: [{ i: 0, text: '나' }, { i: 1, text: '', finish: 'stop' }],
    done: false,
  });
  assert.deepEqual(parseStreamChoices(JSON.stringify({ choices: [{ delta: { content: '다' } }] })), { deltas: [{ i: 0, text: '다' }], done: false }, 'no index: 0');
  assert.deepEqual(parseStreamChoices('[DONE]'), { deltas: [], done: true });
  assert.equal(parseStreamChoices('nope'), null);

  // ranking: cleaned, distinct, the most frequent first (ties in choice order); while streaming, choice order
  const prefix = '2026년 정기 회의';
  const raws = ['회의 결과를 보고함.', '결과를 정리함.', '회의 결과를 보고함.', '', '회의'];
  assert.deepEqual(rankCompletions(raws, prefix, ''), [' 결과를 보고함.', '결과를 정리함.']);
  assert.deepEqual(rankCompletions(['가 나', '다 라', '다 라'], '앞 ', ''), ['다 라', '가 나']);
  assert.deepEqual(rankCompletions(['가 나', '다 라', '다 라'], '앞 ', '', { partial: true }), ['가 나', '다 라']);
  assert.equal(rankCompletions(Array.from({ length: 8 }, (_, i) => `후보 ${i}번`), '앞 ', '').length, COMPLETE_CANDIDATES);

  // the tunnel chunk: index byte + text; a plain-text chunk (older relay) is not taken for one
  assert.deepEqual(decodeLlmChunk(encodeLlmChunk(3, '보고함')), { i: 3, text: '보고함' });
  assert.equal(decodeLlmChunk(new TextEncoder().encode('보고함')), null);
  assert.equal(decodeLlmChunk(new Uint8Array([1])), null);

  // feedback: rank within what was offered
  assert.deepEqual(checkFeedback({ outcome: 'accepted', shown: '가', rank: 1, offered: 3 }), { outcome: 'accepted', shown: '가', rank: 1, offered: 3 });
  assert.equal(checkFeedback({ outcome: 'accepted', shown: '가', rank: 3, offered: 3 }), null);
  assert.equal(checkFeedback({ outcome: 'accepted', shown: '가', rank: 9 }), null);
  assert.equal(checkFeedback({ outcome: 'accepted', shown: '가', offered: 0 }), null);
});
