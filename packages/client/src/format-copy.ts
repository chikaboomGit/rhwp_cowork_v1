// "모양 복사" (Alt+C) like Hangul (docs/모양-복사-계획.md, user decisions 2026-12-15):
// - without a block, Alt+C opens the "모양 복사" dialog and copies the chosen format at the caret;
// - with a block (text, or an F5 cell block), Alt+C applies the copied format;
// - the copied format stays until the next copy, so several blocks can get it one after another.
// The toolbar button and the context menu (edit:format-copy, edit:format-paste) come here too
// (main.ts beforeCommand). Applying goes through upstream's paste path (rhwp-adapter.ts).

import { applyCopiedFormat, blockKind, caretInCell, formatAtCaret, ModalDialog, setCopiedFormat, toast, type CopiedFormat } from './rhwp-adapter.ts';

type BodyChoice = 'char' | 'para' | 'both';
interface Choice {
  body: BodyChoice;
  cell: boolean;
}

const STORE_KEY = 'rhwp-cowork.formatCopy';
let copied: CopiedFormat | null = null;

function loadChoice(): Choice {
  try {
    const c = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Partial<Choice>;
    return { body: c.body === 'para' || c.body === 'both' ? c.body : 'char', cell: c.cell === true };
  } catch {
    return { body: 'char', cell: false };
  }
}

function saveChoice(c: Choice): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(c));
  } catch {
    /* not important */
  }
}

/** edit:format-copy (Alt+C, toolbar, menu). */
export function runFormatCopy(): void {
  if (blockKind()) return applyCopied();
  new FormatCopyDialog(caretInCell()).show();
}

/** edit:format-paste (context menu): apply, and keep the copied format. */
export function runFormatPaste(): void {
  applyCopied();
}

function applyCopied(): void {
  const kind = blockKind();
  if (!copied) {
    toast('복사한 모양이 없습니다. 블록을 풀고 Alt+C로 먼저 모양을 복사하세요.');
    return;
  }
  const applied = applyCopiedFormat(copied);
  if (!applied && kind === 'cells' && !copied.cellProps) toast('셀 블록에는 셀 모양만 적용할 수 있습니다. 표 셀 안에서 "셀 모양"을 함께 복사하세요.');
}

/** What to copy: body character / paragraph format, and the cell's format in a table cell. */
class FormatCopyDialog extends ModalDialog {
  private readonly inCell: boolean;
  private readonly radios: Array<{ value: BodyChoice; input: HTMLInputElement }> = [];
  private cellBox: HTMLInputElement | null = null;

  constructor(inCell: boolean) {
    super('모양 복사', 320);
    this.inCell = inCell;
  }

  override show(): void {
    super.show();
    const ok = this.dialog.querySelector('.dialog-btn-primary');
    if (ok) ok.textContent = '복사';
  }

  protected createBody(): HTMLElement {
    const choice = loadChoice();
    const body = document.createElement('div');
    body.className = 'rc-format-copy';
    const group = document.createElement('fieldset');
    group.className = 'rc-format-copy-group';
    const legend = document.createElement('legend');
    legend.textContent = '본문 모양 복사';
    group.appendChild(legend);
    const options: Array<[BodyChoice, string]> = [
      ['char', '글자 모양'],
      ['para', '문단 모양'],
      ['both', '글자 모양과 문단 모양'],
    ];
    for (const [value, label] of options) {
      const row = document.createElement('label');
      row.className = 'rc-format-copy-row';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'rc-format-copy-body';
      input.value = value;
      input.checked = choice.body === value;
      row.append(input, ` ${label}`);
      group.appendChild(row);
      this.radios.push({ value, input });
    }
    body.appendChild(group);

    const cellRow = document.createElement('label');
    cellRow.className = 'rc-format-copy-row';
    const cell = document.createElement('input');
    cell.type = 'checkbox';
    cell.checked = this.inCell && choice.cell;
    cell.disabled = !this.inCell;
    cellRow.append(cell, ' 표 셀 모양 복사');
    if (!this.inCell) cellRow.title = '커서가 표 셀 안에 있을 때 고를 수 있습니다.';
    body.appendChild(cellRow);
    this.cellBox = cell;

    const hint = document.createElement('p');
    hint.className = 'rc-format-copy-hint';
    hint.textContent = '블록을 잡고 Alt+C를 누르면 복사한 모양이 적용됩니다.';
    body.appendChild(hint);
    return body;
  }

  protected onConfirm(): void {
    const bodyChoice = this.radios.find((r) => r.input.checked)?.value ?? 'char';
    const cell = Boolean(this.inCell && this.cellBox?.checked);
    saveChoice({ body: bodyChoice, cell: this.inCell ? cell : loadChoice().cell });
    const f = formatAtCaret();
    if (!f) {
      setCopiedFormat(copied);
      toast('커서 위치의 모양을 읽지 못했습니다.');
      return;
    }
    copied = {
      charProps: bodyChoice === 'para' ? {} : f.charProps,
      paraProps: bodyChoice === 'char' ? {} : f.paraProps,
      ...(cell && f.cellProps ? { cellProps: f.cellProps } : {}),
    };
    setCopiedFormat(copied);
    toast('모양을 복사했습니다. 블록을 잡고 Alt+C를 누르면 적용됩니다.');
  }
}
