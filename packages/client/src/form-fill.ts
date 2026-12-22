// "양식 채우기" (user requests 2026-12-22): the host's editor, in a session started from a form (SessionMeta.form),
// asks once for the values of the form's named fields: the automatic ones (field-format.ts) computed from a base
// day that can be changed, the others typed. [채우기] sets them as one edit (one undo step, recorded for everyone);
// [그대로 시작] leaves the form as it is. Either answer is kept by the host (admin `form/filled`).

import { admin } from './admin-api.ts';
import { fieldValue, kindInfo, parseFieldName, today, type Day } from './field-format.ts';

export interface FormFillPort {
  /** Named fields in document order, one per name, with their current values. */
  fields(): Array<{ name: string; value: string }>;
  /** Sets the values as one edit. */
  fill(values: Array<{ name: string; value: string }>): void;
  /** The host's shared name (작성자). */
  author(): string;
}

let asked = false;

/** Host only, once the document is there: offers "양식 채우기" when the session started from a form. */
export async function offerFormFill(port: FormFillPort): Promise<void> {
  if (asked) return;
  asked = true;
  let form: string | undefined;
  try {
    const st = await admin('state');
    form = st.ok ? (st.formFill as { form?: string } | null)?.form : undefined;
  } catch {
    asked = false; // asked again at the next 'ready'
    return;
  }
  if (!form) return;
  const fields = port.fields();
  if (!fields.length) {
    void admin('form/filled', {});
    return;
  }
  showFormFill(form, fields, port);
}

const iso = (d: Day) => `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;

function dayOf(value: string): Day | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function showFormFill(form: string, fields: Array<{ name: string; value: string }>, port: FormFillPort): void {
  const overlay = el('div', '');
  overlay.id = 'rc-form-fill';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', '양식 채우기');
  const box = el('div', 'rc-dialog-box rc-fill-box');
  const base = el('input', '');
  base.type = 'date';
  base.value = iso(today());
  const baseRow = el('label', 'rc-fill-base', '기준일 ');
  baseRow.append(base, el('small', '', '바꾸면 날짜 칸을 다시 계산합니다.'));
  const table = el('div', 'rc-fill-rows');
  const rows = fields.map((f) => {
    const auto = parseFieldName(f.name);
    const input = el('input', '');
    input.type = 'text';
    input.value = f.value;
    const label = el('label', 'rc-fill-row');
    const name = el('span', 'rc-fill-name', auto ? kindInfo(auto.kind)!.label : f.name);
    if (auto) name.append(el('small', '', f.name));
    label.append(name, input);
    table.append(label);
    const row = { field: f, auto: Boolean(auto), input, edited: false };
    input.addEventListener('input', () => (row.edited = true));
    return row;
  });
  const compute = () => {
    const day = dayOf(base.value) ?? today();
    for (const r of rows) if (r.auto && !r.edited) r.input.value = fieldValue(r.field.name, day, port.author()) ?? '';
  };
  base.addEventListener('change', compute);
  compute();

  const ok = el('button', 'rc-primary', '채우기');
  ok.type = 'button';
  const skip = el('button', '', '그대로 시작');
  skip.type = 'button';
  const buttons = el('div', 'rc-dialog-buttons');
  buttons.append(ok, skip);
  box.append(
    el('div', 'rc-dialog-title', `양식 채우기 — ${form}`),
    el('p', 'rc-dialog-note', '양식의 이름 붙은 칸에 넣을 값입니다. 고칠 수 있고, 비워 둔 칸과 바꾸지 않은 칸은 그대로 둡니다.'),
    baseRow,
    table,
    buttons,
  );
  overlay.append(box);

  const close = () => {
    overlay.remove();
    void admin('form/filled', {}).catch(() => {});
  };
  const fill = () => {
    const values = rows.filter((r) => r.input.value !== r.field.value && (r.auto || r.input.value !== '')).map((r) => ({ name: r.field.name, value: r.input.value }));
    close();
    if (!values.length) return;
    port.fill(values);
    window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `양식 칸 ${values.length}개를 채웠습니다. 되돌리려면 Ctrl+Z를 누르세요.` }));
  };
  ok.addEventListener('click', fill);
  skip.addEventListener('click', close);
  // the editor listens to keys on the document: keep typing (and the IME) in this box
  overlay.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && !e.isComposing && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      fill();
    }
  });
  overlay.addEventListener('mousedown', (e) => e.stopPropagation());
  document.body.append(overlay);
  ok.focus();
}
