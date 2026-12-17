// QR code of an invite link (user request 2026-12-17: passing a URL to a phone or tablet is
// often awkward). The host's share panel shows one next to each link; a camera app opens the
// join page. The code carries the whole link, #k= key included, exactly like the copied text:
// it is drawn here on a canvas (qrcode-generator, bundled: nothing is fetched) and never sent
// anywhere.

import qrcode from 'qrcode-generator';

let open: { el: HTMLElement; close: () => void } | null = null;

/** Modules of the QR code for `text` (error correction M, smallest version that fits). */
export function qrModules(text: string): boolean[][] {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => qr.isDark(r, c)));
}

function drawQr(text: string, cssSize: number): HTMLCanvasElement {
  const modules = qrModules(text);
  const quiet = 4; // the white border readers need
  const cells = modules.length + quiet * 2;
  const cell = Math.max(2, Math.floor(cssSize / cells));
  const px = cell * cells;
  const ratio = Math.max(1, Math.ceil(window.devicePixelRatio || 1));
  const canvas = document.createElement('canvas');
  canvas.width = px * ratio;
  canvas.height = px * ratio;
  canvas.style.width = `${px}px`;
  canvas.style.height = `${px}px`;
  canvas.className = 'rc-qr-code';
  const ctx = canvas.getContext('2d')!;
  ctx.scale(ratio, ratio);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#000';
  modules.forEach((row, r) => row.forEach((dark, c) => dark && ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell)));
  return canvas;
}

/** Show `url` as a QR code over the editor; Esc, [닫기] or a click outside closes it. */
export function showLinkQr(url: string, title: string, note: string): void {
  closeLinkQr();
  const overlay = document.createElement('div');
  overlay.id = 'rc-qr';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', title);
  const box = document.createElement('div');
  box.className = 'rc-qr-box';
  const head = document.createElement('div');
  head.className = 'rc-qr-title';
  head.textContent = title;
  const size = Math.min(360, Math.floor(Math.min(window.innerWidth, window.innerHeight) * 0.6));
  const code = drawQr(url, size);
  const how = document.createElement('p');
  how.className = 'rc-qr-note';
  how.textContent = '휴대폰·태블릿의 카메라로 찍으면 참여 페이지가 열립니다.';
  const warn = document.createElement('p');
  warn.className = 'rc-qr-note';
  warn.textContent = note;
  const link = document.createElement('div');
  link.className = 'rc-qr-link';
  link.textContent = url;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '닫기';
  box.append(head, code, how, warn, link, close);
  overlay.appendChild(box);

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeLinkQr();
  };
  const done = () => {
    window.removeEventListener('keydown', onKey, true);
    overlay.remove();
    open = null;
  };
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeLinkQr();
  });
  close.addEventListener('click', () => closeLinkQr());
  window.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  open = { el: overlay, close: done };
  close.focus();
}

export function closeLinkQr(): void {
  open?.close();
}
