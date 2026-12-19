// Who writes a memo (0.9.4, user decision 2026-12-19): rhwp-studio asks for an author in its memo forms;
// here a participant writes under the co-editing name everyone sees, and the host under a memo name it
// types once in that field (the host's co-editing name is usually just "호스트"), kept on the PC
// (profile-store.ts: profile.json in the desktop app). The adapter applies it (installMemoAuthor).
import type { UserInfo } from '../../protocol/src/index.ts';

/** Same rule as co-editing names (server Auth.cleanName): no control characters or <>, 20 characters. */
export function cleanMemoName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
  return name.length ? name : null;
}

/** The memo author for `you`: null while the host has not given its memo name (or before joining). */
export function memoAuthorName(you: UserInfo | null, users: readonly UserInfo[], hostMemoName: string | null): string | null {
  if (!you) return null;
  if (you.role === 'host') return hostMemoName;
  return users.find((u) => u.id === you.id)?.name ?? you.name;
}
