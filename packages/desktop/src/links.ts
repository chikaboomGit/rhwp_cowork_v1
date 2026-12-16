// Join links accepted by the desktop app (command line, rhwp-cowork:// protocol, start screen).

import { KEY_FRAGMENT } from '../../protocol/src/index.ts';

export const PROTOCOL = 'rhwp-cowork';

/**
 * Normalise a join link: http://host:port/j/<token>#k=<key> (a relay's: /s/<room>/j/<token>), directly or wrapped as
 * rhwp-cowork://join?u=<encoded link>. Returns the URL to open (with ?shell=desktop, keeping
 * the session key fragment), or null for anything else (other schemes, paths, credentials ...).
 */
export function joinUrlOf(arg: string): string | null {
  let s = arg.trim();
  if (s.toLowerCase().startsWith(`${PROTOCOL}:`)) {
    try {
      s = new URL(s).searchParams.get('u') ?? '';
    } catch {
      return null;
    }
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' || u.username || u.password) return null;
    if (!/^(\/s\/[0-9a-f]{12})?\/j\/[A-Za-z0-9_-]{8,128}$/.test(u.pathname)) return null;
    u.search = '?shell=desktop';
    if (!KEY_FRAGMENT.test(u.hash)) u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}
