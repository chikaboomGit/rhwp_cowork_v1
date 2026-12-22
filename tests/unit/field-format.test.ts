import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIELD_KINDS, fieldNameFor, fieldValue, formatDay, formatRange, mondayOf, parseFieldName, type Day } from '../../packages/client/src/field-format.ts';

const tue: Day = { y: 2026, m: 12, d: 22 }; // a Tuesday
const v = (name: string, base: Day = tue) => fieldValue(name, base, '홍길동');

test('field names: kind, format, default format', () => {
  assert.deepEqual(parseFieldName('오늘'), { kind: '오늘', format: 'yyyy. m. d.' });
  assert.deepEqual(parseFieldName('오늘:yyyy-mm-dd'), { kind: '오늘', format: 'yyyy-mm-dd' });
  assert.deepEqual(parseFieldName(' 이번주 :m/d ~ m/d'), { kind: '이번주', format: 'm/d ~ m/d' });
  assert.equal(parseFieldName('부서'), null);
  assert.equal(parseFieldName('오늘날짜'), null);
  assert.equal(fieldNameFor('오늘', 'yyyy년 m월 d일'), '오늘:yyyy년 m월 d일');
  assert.equal(fieldNameFor('작성자', 'yyyy'), '작성자');
  assert.equal(v('부서'), null);
});

test('today in every offered format', () => {
  const got = FIELD_KINDS.find((k) => k.kind === '오늘')!.presets.map((f) => formatDay(f, tue));
  assert.deepEqual(got, [
    '2026. 12. 22.',
    '2026. 12. 22.(화)',
    '2026년 12월 22일',
    '2026년 12월 22일(화)',
    '2026년 12월 22일 화요일',
    '12. 22.(화)',
    '12월 22일(화)',
    '2026-12-22',
    "'26.12.22.",
    "'26. 12. 22.",
    '26.12.22.',
    '261222',
    '20261222',
  ]);
  assert.equal(formatDay('yyyy-mm-dd', { y: 2027, m: 1, d: 5 }), '2027-01-05');
  assert.equal(formatDay('"Week" d', tue), 'Week 22'); // quoted letters are kept
});

test('weeks: Monday to Friday, weekend belongs to the week before', () => {
  assert.equal(v('이번주'), '12. 21.(월) ~ 12. 25.(금)');
  assert.equal(v('지난주'), '12. 14.(월) ~ 12. 18.(금)');
  assert.equal(v('이번주', { y: 2026, m: 12, d: 27 }), '12. 21.(월) ~ 12. 25.(금)'); // Sunday
  assert.equal(v('이번주', { y: 2026, m: 12, d: 21 }), '12. 21.(월) ~ 12. 25.(금)'); // Monday
  assert.deepEqual(mondayOf({ y: 2026, m: 12, d: 26 }), { y: 2026, m: 12, d: 21 }); // Saturday
});

test('weeks across a month or a year write what the end part leaves out', () => {
  assert.equal(v('다음주'), '12. 28.(월) ~ 1. 1.(금)');
  assert.equal(v('다음주:yyyy. m. d. ~ m. d.'), '2026. 12. 28. ~ 2027. 1. 1.');
  assert.equal(v('다음주:yyyy년 m월 d일 ~ d일'), '2026년 12월 28일 ~ 2027년 1월 1일');
  assert.equal(v('다음주:m월 d일(aaa) ~ d일(aaa)'), '12월 28일(월) ~ 1월 1일(금)');
  assert.equal(v('이번주:m월 d일(aaa) ~ d일(aaa)'), '12월 21일(월) ~ 25일(금)');
  assert.equal(v('이번주:yyyy년 m월 d일 ~ d일'), '2026년 12월 21일 ~ 25일');
  assert.equal(v("다음주:'yy.mm.dd.~mm.dd."), "'26.12.28.~'27.01.01.");
  assert.equal(v("이번주:'yy.mm.dd.~mm.dd."), "'26.12.21.~12.25.");
  assert.equal(v('다음주:m/d ~ m/d'), '12/28 ~ 1/1');
  assert.equal(formatRange('yyyy. m. d.', tue, { y: 2026, m: 12, d: 25 }), '2026. 12. 22. ~ 2026. 12. 25.'); // no "~"
  // a week across two months (Mon 11/30 .. Fri 12/4)
  assert.equal(v('이번주:m월 d일 ~ d일', { y: 2026, m: 12, d: 2 }), '11월 30일 ~ 12월 4일');
});

test('week of the month counts by the Thursday', () => {
  assert.equal(v('주차'), '12월 4주');
  assert.equal(v('주차:m월 ww 주'), '12월 넷째 주');
  assert.equal(v('주차:yyyy년 m월 w주차'), '2026년 12월 4주차');
  // Mon 11/30 .. Thu 12/3: December's first week, also on the Monday in November
  assert.equal(v('주차', { y: 2026, m: 11, d: 30 }), '12월 1주');
  // Mon 12/28 .. Thu 12/31: December's fifth week
  assert.equal(v('주차:m월 ww 주', { y: 2027, m: 1, d: 1 }), '12월 다섯째 주');
});

test('month and author', () => {
  assert.equal(v('이번달'), '2026년 12월');
  assert.equal(v('이번달:yyyy. m.'), '2026. 12.');
  assert.equal(v('작성자'), '홍길동');
  assert.equal(v('작성자:yyyy'), '홍길동');
});
