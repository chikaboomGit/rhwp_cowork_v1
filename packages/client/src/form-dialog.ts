// 양식 > 양식으로 저장… (host only, not for DRM documents; user decisions 2026-12-22): asks for the form's
// name over the editor and saves the current document as a form in this PC's forms folder (admin API `form`,
// start screen "양식으로 시작"). It had a name box in the share panel before; it has its own menu now.

import { fieldValue, kindInfo, parseFieldName, today } from './field-format.ts';

/** The admin API's answer: ok + path, or exists (same name) / error. */
export type FormSaveResult = Record<string, unknown>;

/** What the form's named fields will get at "양식으로 시작" (today's values as the example). */
function fieldsPreview(fields: Array<{ name: string }>): HTMLElement | null {
  if (!fields.length) return null;
  const box = document.createElement('div');
  box.className = 'rc-form-fields';
  const auto = fields.filter((f) => parseFieldName(f.name));
  const typed = fields.filter((f) => !parseFieldName(f.name));
  if (auto.length) {
    const head = document.createElement('div');
    head.textContent = `자동으로 채울 칸 ${auto.length}개 (오늘 기준 미리보기)`;
    const list = document.createElement('ul');
    for (const f of auto) {
      const li = document.createElement('li');
      const p = parseFieldName(f.name)!;
      li.textContent = `${kindInfo(p.kind)!.label} → ${p.kind === '작성자' ? '(양식으로 시작한 사람 이름)' : fieldValue(f.name, today(), '')}`;
      list.append(li);
    }
    box.append(head, list);
  }
  if (typed.length) {
    const more = document.createElement('div');
    more.textContent = `시작할 때 적을 칸: ${typed.map((f) => f.name).join(', ')}`;
    box.append(more);
  }
  return box;
}

let open: (() => void) | null = null;

export function showFormSaveDialog(save: (name: string, replace: boolean) => Promise<FormSaveResult>, fields: Array<{ name: string }> = []): void {
  open?.();
  const overlay = document.createElement('div');
  overlay.id = 'rc-form-save';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', '양식으로 저장');
  const box = document.createElement('div');
  box.className = 'rc-dialog-box';
  const title = document.createElement('div');
  title.className = 'rc-dialog-title';
  title.textContent = '양식으로 저장';
  const about = document.createElement('p');
  about.className = 'rc-dialog-note';
  about.textContent = '지금 문서를 이 PC의 양식으로 저장합니다. 시작 화면의 [양식으로 시작]에서 이 양식으로 새 문서를 만들 수 있습니다.';
  const label = document.createElement('label');
  label.className = 'rc-dialog-field';
  label.textContent = '양식 이름';
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'rc-form-name';
  name.maxLength = 60;
  name.placeholder = '예: 주간업무보고';
  label.append(name);
  const error = document.createElement('p');
  error.className = 'rc-dialog-error';
  error.hidden = true;
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'rc-primary';
  ok.textContent = '저장';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '취소';
  const buttons = document.createElement('div');
  buttons.className = 'rc-dialog-buttons';
  buttons.append(ok, cancel);
  const preview = fieldsPreview(fields);
  box.append(title, about, label, ...(preview ? [preview] : []), error, buttons);
  overlay.append(box);

  const fail = (text: string) => {
    error.textContent = text;
    error.hidden = false;
    name.focus();
  };
  let busy = false;
  const submit = async (replace: boolean): Promise<void> => {
    if (busy) return;
    if (!name.value.trim()) return fail('양식 이름을 입력하세요.');
    busy = true;
    ok.disabled = true;
    try {
      const r = await save(name.value, replace);
      if (r.ok) {
        close();
        window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `양식으로 저장했습니다: ${String(r.path)}` }));
      } else if (r.exists && !replace) {
        busy = false;
        if (confirm(`같은 이름의 양식이 있습니다. 바꿀까요?\n${name.value.trim()}`)) return submit(true);
        fail('다른 이름을 쓰거나, 같은 이름의 양식을 바꾸려면 다시 [저장]을 누르세요.');
      } else {
        fail(String(r.error ?? '양식으로 저장하지 못했습니다.'));
      }
    } catch (err) {
      fail(`양식으로 저장하지 못했습니다: ${(err as Error).message}`);
    } finally {
      busy = false;
      ok.disabled = false;
    }
  };

  // the editor listens to keys on the document: keep typing (and the IME) in this box
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && !e.isComposing && e.target === name) {
      e.preventDefault();
      void submit(false);
    }
  };
  overlay.addEventListener('keydown', onKey);
  overlay.addEventListener('mousedown', (e) => e.stopPropagation());
  ok.addEventListener('click', () => void submit(false));
  cancel.addEventListener('click', () => close());
  name.addEventListener('input', () => (error.hidden = true));

  function close(): void {
    overlay.remove();
    if (open === close) open = null;
  }
  open = close;
  document.body.append(overlay);
  name.focus();
}
