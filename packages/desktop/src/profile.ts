// The display name and author colour this PC used last time (any host), so joining and
// hosting start with them. Kept in the user data folder next to recent.json; only these two
// values, checked on every read and write (the editor pages come from the host).

import { readFileSync, writeFileSync } from 'node:fs';
import { AUTHOR_COLORS } from '../../protocol/src/index.ts';
import { Auth } from '../../server/src/auth.ts';

export interface Profile {
  name?: string;
  color?: string;
}

export function cleanProfile(raw: unknown): Profile {
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as { name?: unknown; color?: unknown };
  const out: Profile = {};
  const name = Auth.cleanName(r.name);
  if (name) out.name = name;
  if (typeof r.color === 'string' && AUTHOR_COLORS.includes(r.color)) out.color = r.color;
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
