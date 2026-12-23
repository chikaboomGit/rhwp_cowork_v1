// 문자표 자주 쓰는 문자 (user request 2026-12-22): a row under 최근 사용한 문자 with the characters this PC
// registered, in their order. [등록] adds the chosen character, [빼기] takes it out; a click chooses one, a
// double click inserts it (as in 최근 사용한 문자). Kept on the PC (profile-store.ts: profile.json in the
// desktop app, localStorage in a browser), cleaned by favoriteSymbols (protocol).

import { favoriteSymbols, MAX_FAVORITE_SYMBOLS } from '../../protocol/src/index.ts';
import type { SymbolsParts } from './rhwp-adapter.ts';

export interface FavoriteStore {
  /** The characters as stored (favoriteSymbols' string). */
  get(): string;
  set(symbols: string): void;
}

/** The list as single characters. */
export function favoriteList(symbols: string): string[] {
  return [...(favoriteSymbols(symbols) ?? '')];
}

/** Adds the 자주 쓰는 문자 row to an open 문자표. */
export function addFavoriteSymbols(parts: SymbolsParts, store: FavoriteStore): void {
  const head = document.createElement('div');
  head.className = 'rc-sym-fav-head';
  const label = document.createElement('span');
  label.className = 'sym-label';
  label.textContent = '자주 쓰는 문자';
  const add = button('등록', '고른 문자를 자주 쓰는 문자에 넣습니다.');
  const remove = button('빼기', '고른 문자를 자주 쓰는 문자에서 뺍니다.');
  head.append(label, add, remove);
  const grid = document.createElement('div');
  grid.className = 'sym-recent-grid rc-sym-fav-grid';
  parts.recent.after(head, grid);

  const save = (list: string[]) => {
    store.set(favoriteSymbols(list.join('')) ?? '');
    rebuild();
  };
  add.addEventListener('click', () => {
    const ch = parts.selected();
    const list = favoriteList(store.get());
    if (ch && !list.includes(ch) && list.length < MAX_FAVORITE_SYMBOLS) save([...list, ch]);
  });
  remove.addEventListener('click', () => {
    const ch = parts.selected();
    if (ch) save(favoriteList(store.get()).filter((c) => c !== ch));
  });

  /** The cells, when the list changes (not on a click: a double click needs the same cell twice). */
  function rebuild(): void {
    const list = favoriteList(store.get());
    grid.replaceChildren();
    if (!list.length) {
      const msg = document.createElement('span');
      msg.className = 'sym-recent-empty';
      msg.textContent = '문자를 고른 뒤 [등록]을 누르면 여기에 남습니다.';
      grid.appendChild(msg);
    }
    for (const ch of list) {
      const cell = document.createElement('div');
      cell.className = 'sym-cell sym-recent-cell';
      cell.textContent = ch;
      cell.dataset.ch = ch;
      cell.title = `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
      cell.addEventListener('click', () => parts.choose(ch));
      cell.addEventListener('dblclick', () => {
        parts.choose(ch);
        parts.insert();
      });
      grid.appendChild(cell);
    }
    mark();
  }

  /** The chosen character's cell and what the buttons can do with it. */
  function mark(): void {
    const list = favoriteList(store.get());
    const chosen = parts.selected();
    for (const cell of grid.querySelectorAll<HTMLElement>('.sym-cell')) cell.classList.toggle('selected', cell.dataset.ch === chosen);
    const listed = chosen !== null && list.includes(chosen);
    const full = list.length >= MAX_FAVORITE_SYMBOLS;
    add.disabled = !chosen || listed || full;
    add.title = full && !listed ? `자주 쓰는 문자는 ${MAX_FAVORITE_SYMBOLS}개까지입니다.` : '고른 문자를 자주 쓰는 문자에 넣습니다.';
    remove.disabled = !listed;
  }
  parts.onChange(mark);
  rebuild();
}

function button(text: string, title: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'dialog-btn rc-sym-fav-btn';
  b.textContent = text;
  b.title = title;
  return b;
}
