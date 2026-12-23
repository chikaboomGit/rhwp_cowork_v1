// The display name and author colour this PC used last time (any host), so joining and
// hosting start with them, the name the host writes memos under (0.9.4, memo-author.ts) and the
// 문자표's 자주 쓰는 문자 (symbol-favorites.ts).
// Kept in the user data folder next to recent.json; only these values, checked on every read
// and write (the editor pages come from the host).

import { readFileSync, writeFileSync } from 'node:fs';
import { authorColor, favoriteSymbols } from '../../protocol/src/index.ts';
import { Auth } from '../../server/src/auth.ts';

export interface Profile {
  name?: string;
  color?: string;
  memoName?: string;
  /** 자주 쓰는 문자, one string ('' = none kept). */
  symbols?: string;
}

export function cleanProfile(raw: unknown): Profile {
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as { name?: unknown; color?: unknown; memoName?: unknown; symbols?: unknown };
  const out: Profile = {};
  const name = Auth.cleanName(r.name);
  if (name) out.name = name;
  const color = authorColor(r.color);
  if (color) out.color = color;
  const memoName = Auth.cleanName(r.memoName);
  if (memoName) out.memoName = memoName;
  const symbols = favoriteSymbols(r.symbols); // '' stays: it empties the list
  if (symbols !== null) out.symbols = symbols;
  return out;
}

export function loadProfile(file: string): Profile {
  try {
    return cleanProfile(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

/** Merge the valid fields of `change` into the saved profile; returns what is saved. */
export function saveProfile(file: string, change: unknown): Profile {
  const next = { ...loadProfile(file), ...cleanProfile(change) };
  try {
    writeFileSync(file, JSON.stringify(next));
  } catch {
    /* not important: next time starts without it */
  }
  return next;
}
