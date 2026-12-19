// Phrases of the open document (packages/protocol/src/phrases.ts) and the keystroke-saving check
// that chose their settings (scripts/suggest-eval.ts), docs/autocomplete.md 15.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentPhrases, phraseCorpus } from '../../packages/protocol/src/index.ts';
import { emptyStats, keystrokes, writeAgain } from '../../scripts/suggest-eval.ts';

const corpus = phraseCorpus([
  '정기 검사 결과 특이사항 없음.',
  '수시 검사 결과 특이사항 없음.',
  '정기 검사 결과 지적사항 2건이 있었음. 조치 예정',
  '점검사 결과 양호',
  '연간 보고서 작성  기준에 따라   처리함',
  '올해 향후 추진 계획 하나 둘 셋 넷 다섯 여섯 일곱',
]);

test('phrases: the longest match first, sentence ends, short forms, a second sighting for two words', () => {
  assert.deepEqual(documentPhrases(corpus, '이번 정기 검사 결과 ', ''), ['특이사항 없음.', '지적사항 2건이 있었음.', '지적사항 2건이']);
  // three words match only "수시 ..."; two words ("검사 결과 ") add what followed them twice, not once,
  // and never the inside of "점검사"
  assert.deepEqual(documentPhrases(corpus, '수시 검사 결과 ', ''), ['특이사항 없음.']);
  assert.deepEqual(documentPhrases(corpus, '그 검사 결과 ', ''), ['특이사항 없음.']);
  assert.deepEqual(documentPhrases(corpus, '정기 검사 결', ''), ['과 특이사항 없음.', '과 특이사항', '과 지적사항 2건이 있었음.'], 'in a word');
  assert.deepEqual(documentPhrases(corpus, '연간 보고서 작성 ', ''), ['기준에 따라 처리함', '기준에 따라'], 'runs of spaces as one');
  assert.deepEqual(documentPhrases(corpus, '올해 향후 추진 ', '', 1), ['계획 하나 둘 셋 넷 다섯'], 'six words at most');
  assert.deepEqual(documentPhrases(corpus, '첫 문단.\n정기 검사 결과 ', '', 1), ['특이사항 없음.'], 'the caret paragraph only');
  assert.deepEqual(documentPhrases(corpus, '검사 결과 없음. ', ''), [], 'a new sentence');
  assert.deepEqual(documentPhrases(corpus, '결과 ', ''), [], 'one word is too little');
  assert.deepEqual(documentPhrases('', '정기 검사 결과 ', ''), []);
});

test('phrases: not what already follows the caret (its own place included)', () => {
  const own = phraseCorpus(['수시 검사 결과 특이사항 없음.', '수시 검사 결과 지적사항 있음.']);
  assert.deepEqual(documentPhrases(own, '수시 검사 결과 ', '특이사항 없음.\n다음 문단'), ['지적사항 있음.']);
  assert.deepEqual(documentPhrases(own, '수시 검사 결과 ', '\n지적사항'), ['특이사항 없음.', '지적사항 있음.'], 'the next paragraph does not count');
});

test('suggest-eval: keys on the 2-set keyboard, writing a document again', () => {
  assert.equal(keystrokes('가'), 2);
  assert.equal(keystrokes('와'), 3, 'ㅘ is two keys');
  assert.equal(keystrokes('닭'), 4, 'ㄺ is two keys');
  assert.equal(keystrokes('a1 .'), 4);

  const para = '정기 검사 결과 특이사항 없음.';
  const st = emptyStats();
  writeAgain([para, para], null, true, st);
  // the second time, after three matching words, the rest comes with one Tab
  assert.deepEqual(
    { keys: st.keys, saved: st.saved, asked: st.asked, shown: st.shown, taken: st.taken, top: st.top, phrases: st.phrases },
    { keys: 2 * keystrokes(para), saved: keystrokes('특이사항 없음.') - 1, asked: 7, shown: 1, taken: 1, top: 1, phrases: 1 },
  );
});
