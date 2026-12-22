// Fields a form fills by itself (user requests 2026-12-22, docs/남은-일.md 0-12): a 누름틀 or a table cell named
// "<kind>" or "<kind>:<format>" (오늘, 이번주, 다음주, 지난주, 주차, 이번달, 작성자) gets its value when a
// document is started from the form ("양식 채우기", form-fill.ts). Formats use Excel-like letters (yyyy yy m mm
// d dd aaa aaaa, w / ww = week of the month as 4 / 넷째); anything else, and text in "double quotes", is kept.
// In the week kinds, "~" splits the format into the Monday's and the Friday's part. Pure: no DOM, no rhwp.

export type FieldKind = '오늘' | '이번주' | '다음주' | '지난주' | '주차' | '이번달' | '작성자';

/** A calendar day (local), month 1-12. */
export interface Day {
  y: number;
  m: number;
  d: number;
}

export interface KindInfo {
  kind: FieldKind;
  /** What the drop-down shows. */
  label: string;
  /** Monday to Friday of a week ("~" splits the format). */
  range?: boolean;
  /** Formats offered, the default first (none: the value has no format). */
  presets: string[];
}

const RANGE_PRESETS = ['m. d.(aaa) ~ m. d.(aaa)', 'yyyy. m. d.(aaa) ~ m. d.(aaa)', 'yyyy. m. d. ~ m. d.', 'm월 d일(aaa) ~ d일(aaa)', 'yyyy년 m월 d일 ~ d일', 'm/d ~ m/d', "'yy.mm.dd.~mm.dd."];

export const FIELD_KINDS: KindInfo[] = [
  {
    kind: '오늘',
    label: '오늘 날짜',
    presets: ['yyyy. m. d.', 'yyyy. m. d.(aaa)', 'yyyy년 m월 d일', 'yyyy년 m월 d일(aaa)', 'yyyy년 m월 d일 aaaa', 'm. d.(aaa)', 'm월 d일(aaa)', 'yyyy-mm-dd', "'yy.mm.dd.", "'yy. m. d.", 'yy.mm.dd.', 'yymmdd', 'yyyymmdd'],
  },
  { kind: '이번주', label: '이번 주 (월~금)', range: true, presets: RANGE_PRESETS },
  { kind: '다음주', label: '다음 주 (월~금)', range: true, presets: RANGE_PRESETS },
  { kind: '지난주', label: '지난 주 (월~금)', range: true, presets: RANGE_PRESETS },
  { kind: '주차', label: '주차', presets: ['m월 w주', 'm월 w주차', 'm월 ww 주', 'yyyy년 m월 w주'] },
  { kind: '이번달', label: '이번 달', presets: ['yyyy년 m월', 'yyyy. m.', 'm월'] },
  { kind: '작성자', label: '작성자 (시작한 사람 이름)', presets: [] },
];

export function kindInfo(kind: string): KindInfo | undefined {
  return FIELD_KINDS.find((k) => k.kind === kind);
}

/** "<kind>" or "<kind>:<format>" → the kind and the format (the kind's default when none is given). */
export function parseFieldName(name: string): { kind: FieldKind; format: string } | null {
  const i = name.indexOf(':');
  const info = kindInfo((i < 0 ? name : name.slice(0, i)).trim());
  if (!info) return null;
  const format = i < 0 ? '' : name.slice(i + 1);
  return { kind: info.kind, format: format.trim() ? format : (info.presets[0] ?? '') };
}

/** The field name for a kind and a format (작성자 has none). */
export function fieldNameFor(kind: FieldKind, format: string): string {
  return kindInfo(kind)?.presets.length && format ? `${kind}:${format}` : kind;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const ORDINALS = ['첫째', '둘째', '셋째', '넷째', '다섯째'];
const TOKENS = ['yyyy', 'yy', 'mm', 'm', 'dd', 'd', 'aaaa', 'aaa', 'ww', 'w'];

type Part = { t: 'lit'; s: string } | { t: 'tok'; s: string };

function tokenize(format: string): Part[] {
  const out: Part[] = [];
  const lit = (s: string) => {
    const last = out[out.length - 1];
    if (last?.t === 'lit') last.s += s;
    else out.push({ t: 'lit', s });
  };
  for (let i = 0; i < format.length; ) {
    if (format[i] === '"') {
      const end = format.indexOf('"', i + 1);
      lit(end < 0 ? format.slice(i + 1) : format.slice(i + 1, end));
      i = end < 0 ? format.length : end + 1;
      continue;
    }
    const low = format.slice(i, i + 4).toLowerCase();
    const tok = TOKENS.find((t) => low.startsWith(t));
    if (tok) {
      out.push({ t: 'tok', s: tok });
      i += tok.length;
    } else {
      lit(format[i]!);
      i += 1;
    }
  }
  return out;
}

function addDays(day: Day, n: number): Day {
  const t = new Date(day.y, day.m - 1, day.d + n, 12);
  return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() };
}

function weekday(day: Day): number {
  return new Date(day.y, day.m - 1, day.d, 12).getDay();
}

const pad = (n: number) => String(n).padStart(2, '0');

function render(parts: Part[], day: Day): string {
  const week = Math.ceil(day.d / 7);
  return parts
    .map((p) => {
      if (p.t === 'lit') return p.s;
      switch (p.s) {
        case 'yyyy':
          return String(day.y);
        case 'yy':
          return pad(day.y % 100);
        case 'mm':
          return pad(day.m);
        case 'm':
          return String(day.m);
        case 'dd':
          return pad(day.d);
        case 'd':
          return String(day.d);
        case 'aaaa':
          return `${WEEKDAYS[weekday(day)]}요일`;
        case 'aaa':
          return WEEKDAYS[weekday(day)]!;
        case 'ww':
          return ORDINALS[week - 1] ?? `${week}째`;
        default:
          return String(week); // w
      }
    })
    .join('');
}

/** `format` for one day. */
export function formatDay(format: string, day: Day): string {
  return render(tokenize(format), day);
}

const has = (parts: Part[], ...toks: string[]) => parts.some((p) => p.t === 'tok' && toks.includes(p.s));

/**
 * `format` for Monday to Friday: the part before "~" for the start, after it for the end. A year or month the end
 * part leaves out is written (in the start part's form) when the end falls in another year or month.
 */
export function formatRange(format: string, start: Day, end: Day): string {
  const i = format.indexOf('~');
  if (i < 0) return `${formatDay(format, start)} ~ ${formatDay(format, end)}`;
  const left = format.slice(0, i);
  const right = format.slice(i + 1);
  const l = tokenize(left);
  let r = tokenize(right);
  const yearGap = start.y !== end.y && has(l, 'yyyy', 'yy') && !has(r, 'yyyy', 'yy');
  const monthGap = (start.y !== end.y || start.m !== end.m) && has(l, 'mm', 'm') && !has(r, 'mm', 'm');
  if (yearGap || monthGap) r = tokenize(right.slice(0, right.length - right.trimStart().length) + left.trimEnd());
  return `${render(l, start)}~${render(r, end)}`;
}

/** Monday of the week `day` is in (a Saturday or Sunday belongs to the week that started before it). */
export function mondayOf(day: Day): Day {
  return addDays(day, -((weekday(day) + 6) % 7));
}

/** The value of a field named `name` for the base day, or null when the name is not one of the kinds. */
export function fieldValue(name: string, base: Day, author: string): string | null {
  const p = parseFieldName(name);
  if (!p) return null;
  const monday = mondayOf(base);
  switch (p.kind) {
    case '오늘':
    case '이번달':
      return formatDay(p.format, base);
    case '이번주':
    case '다음주':
    case '지난주': {
      const start = addDays(monday, p.kind === '이번주' ? 0 : p.kind === '다음주' ? 7 : -7);
      return formatRange(p.format, start, addDays(start, 4));
    }
    case '주차':
      // the week belongs to the month of its Thursday (a week across two months is counted once)
      return formatDay(p.format, addDays(monday, 3));
    case '작성자':
      return author;
  }
}

export function today(): Day {
  const t = new Date();
  return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() };
}
