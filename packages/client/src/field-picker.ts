// "자동 채우기" above the 필드 이름 box of 필드 입력, 누름틀 고치기 and 표/셀 속성 (user request 2026-12-22: typing
// "이번주:m. d.(aaa) ~ m. d.(aaa)" is too hard for most people): two drop-downs, what to fill and how it looks
// (today's value as the example), write the field name (field-format.ts). The name box stays editable; typing in
// it moves the drop-downs along. The adapter calls attachFieldPicker with the dialog's name box.

import { FIELD_KINDS, fieldNameFor, formatDay, fieldValue, kindInfo, parseFieldName, today, type FieldKind } from './field-format.ts';

const CUSTOM = '__custom__';
const pickers = new WeakMap<HTMLInputElement, () => void>();

/** The example a format shows in the list (today's value; the week kinds show this week). */
function example(kind: FieldKind, format: string): string {
  return (kindInfo(kind)?.range || kind === '주차' ? fieldValue(fieldNameFor(kind, format), today(), '') : formatDay(format, today())) ?? format;
}

/** Adds the drop-downs above `input` once, and (each time the dialog opens) sets them from the name in it. */
export function attachFieldPicker(input: HTMLInputElement): void {
  const known = pickers.get(input);
  if (known) return known();

  const box = document.createElement('div');
  box.className = 'rc-autofill';
  const title = document.createElement('div');
  title.className = 'rc-autofill-title';
  title.textContent = '자동 채우기 (양식으로 시작할 때 채움)';
  const kindSel = document.createElement('select');
  kindSel.className = 'rc-autofill-kind';
  kindSel.append(new Option('없음 (필드 이름을 직접 입력)', ''));
  for (const k of FIELD_KINDS) kindSel.append(new Option(k.label, k.kind));
  const formatSel = document.createElement('select');
  formatSel.className = 'rc-autofill-format';
  const row = (text: string, sel: HTMLSelectElement) => {
    const l = document.createElement('label');
    l.className = 'rc-autofill-row';
    const s = document.createElement('span');
    s.textContent = text;
    l.append(s, sel);
    return l;
  };
  const formatRow = row('모양', formatSel);
  box.append(title, row('채울 내용', kindSel), formatRow);

  const fillFormats = (kind: FieldKind, current: string) => {
    const presets = kindInfo(kind)?.presets ?? [];
    formatSel.replaceChildren(...presets.map((f) => new Option(example(kind, f), f)), new Option('직접 입력 (필드 이름에 서식 글자)', CUSTOM));
    formatSel.value = presets.includes(current) ? current : CUSTOM;
    formatRow.hidden = presets.length === 0;
  };
  /** Drop-downs from the name in the box. */
  const sync = () => {
    const p = parseFieldName(input.value);
    kindSel.value = p?.kind ?? '';
    if (p) fillFormats(p.kind, p.format);
    else formatRow.hidden = true;
  };
  const setName = (name: string) => {
    input.value = name;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  kindSel.addEventListener('change', () => {
    const kind = kindSel.value as FieldKind | '';
    if (!kind) {
      if (parseFieldName(input.value)) setName(''); // an automatic name is cleared, a typed one is kept
      formatRow.hidden = true;
      input.focus();
      return;
    }
    const before = parseFieldName(input.value);
    const presets = kindInfo(kind)?.presets ?? [];
    // the same look carries over between the week kinds
    const format = before && presets.includes(before.format) ? before.format : (presets[0] ?? '');
    fillFormats(kind, format);
    setName(fieldNameFor(kind, format));
  });
  formatSel.addEventListener('change', () => {
    const kind = kindSel.value as FieldKind;
    if (formatSel.value === CUSTOM) {
      const p = parseFieldName(input.value);
      setName(`${kind}:${p?.format ?? ''}`);
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    setName(fieldNameFor(kind, formatSel.value));
  });
  input.addEventListener('input', sync);

  // above the name's label (field dialogs) or the name's row (표/셀 속성)
  const prev = input.previousElementSibling;
  const anchor = prev instanceof HTMLLabelElement ? prev : input.parentElement;
  anchor?.parentElement?.insertBefore(box, anchor);
  pickers.set(input, sync);
  sync();
}
