// Display name and author colour used last time, the host's memo name (memo-author.ts) and the
// 문자표's 자주 쓰는 문자 (symbol-favorites.ts): the
// desktop app keeps them on the PC for every host (preload rhwpCoworkShell.profile -> profile.json);
// a browser keeps them in this host address's localStorage (the join page reads the same keys).

export interface SavedProfile {
  name?: string;
  color?: string;
  memoName?: string;
  /** 자주 쓰는 문자, one string ('' = none). */
  symbols?: string;
}

/** Exposed by the desktop app's preload script. */
export interface ShellProfile {
  get(): Promise<SavedProfile>;
  set(p: SavedProfile): Promise<SavedProfile>;
}

const KEYS = { name: 'rhwp-cowork-name', color: 'rhwp-cowork-color', memoName: 'rhwp-cowork-memo-name', symbols: 'rhwp-cowork-symbols' } as const;

function local(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function loadSavedProfile(): Promise<SavedProfile> {
  const fromBrowser = { name: local(KEYS.name), color: local(KEYS.color), memoName: local(KEYS.memoName), symbols: local(KEYS.symbols) };
  const shell = window.rhwpCoworkShell?.profile;
  if (!shell) return fromBrowser;
  try {
    const p = await shell.get();
    return {
      name: p.name ?? fromBrowser.name,
      color: p.color ?? fromBrowser.color,
      memoName: p.memoName ?? fromBrowser.memoName,
      symbols: p.symbols ?? fromBrowser.symbols,
    };
  } catch {
    return fromBrowser;
  }
}

export function saveProfile(p: SavedProfile): void {
  try {
    if (p.name) localStorage.setItem(KEYS.name, p.name);
    if (p.color) localStorage.setItem(KEYS.color, p.color);
    if (p.memoName) localStorage.setItem(KEYS.memoName, p.memoName);
    if (p.symbols !== undefined) localStorage.setItem(KEYS.symbols, p.symbols); // '' empties the list
  } catch {
    /* storage disabled */
  }
  void window.rhwpCoworkShell?.profile?.set(p).catch(() => undefined);
}
