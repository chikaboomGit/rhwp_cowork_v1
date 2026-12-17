// Zoom out / zoom in buttons at the bottom right of the editor (user request 2026-12-17:
// the view menu's zoom is hard to reach, above all on tablets). A control of its own,
// separate from the [공동편집] chip (user decision): it only sits to the chip's left.
// The buttons run rhwp-studio's own commands (view:zoom-out / view:zoom-in, 10 % steps;
// the percentage runs view:zoom-100), so limits and the zoom anchor stay rhwp's.

import { dispatchCommand, onZoomChange, viewZoom } from './rhwp-adapter.ts';

const GAP_PX = 8;

function magnifier(plus: boolean): string {
  return (
    '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">' +
    '<circle cx="8.5" cy="8.5" r="5.6" fill="none" stroke="currentColor" stroke-width="1.8"/>' +
    '<path d="M12.7 12.7 17.2 17.2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
    '<path d="M6 8.5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' +
    (plus ? '<path d="M8.5 6v5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' : '') +
    '</svg>'
  );
}

export function installZoomButtons(): void {
  const root = document.createElement('div');
  root.id = 'rc-zoom';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', '확대·축소');

  const out = document.createElement('button');
  out.type = 'button';
  out.className = 'rc-zoom-btn';
  out.title = '축소 (Ctrl+-)';
  out.setAttribute('aria-label', '축소');
  out.innerHTML = magnifier(false);

  const pct = document.createElement('button');
  pct.type = 'button';
  pct.className = 'rc-zoom-pct';
  pct.title = '100%로 보기';

  const inn = document.createElement('button');
  inn.type = 'button';
  inn.className = 'rc-zoom-btn';
  inn.title = '확대 (Ctrl++)';
  inn.setAttribute('aria-label', '확대');
  inn.innerHTML = magnifier(true);

  root.append(out, pct, inn);
  // keep the caret (and the IME) in the document: the buttons never take the focus
  root.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  out.addEventListener('click', () => dispatchCommand('view:zoom-out'));
  inn.addEventListener('click', () => dispatchCommand('view:zoom-in'));
  pct.addEventListener('click', () => dispatchCommand('view:zoom-100'));
  document.body.appendChild(root);

  const show = (zoom: number) => {
    pct.textContent = `${Math.round(zoom * 100)}%`;
  };
  show(viewZoom());
  onZoomChange(show);

  // to the left of the [공동편집] chip, whose width changes with its text
  const place = () => {
    const chip = document.querySelector('.rc-chip');
    const r = chip?.getBoundingClientRect();
    root.style.right = r && r.width ? `${Math.max(12, window.innerWidth - r.left + GAP_PX)}px` : '12px';
    if (r && r.height) root.style.bottom = `${Math.max(0, window.innerHeight - r.bottom)}px`;
  };
  place();
  window.addEventListener('resize', place);
  const chip = document.querySelector('.rc-chip');
  if (chip && 'ResizeObserver' in window) new ResizeObserver(place).observe(chip);
}
