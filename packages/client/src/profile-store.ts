// Display name and author colour used last time: the desktop app keeps them on the PC for
// every host (preload rhwpCoworkShell.profile -> profile.json); a browser keeps them in this
// host address's localStorage (the join page reads the same keys).

export interface SavedProfile {
  name?: string;
  color?: string;
}

/** Exposed by the desktop app's preload script. */
export interface ShellProfile {
  get(): Promise<SavedProfile>;
  set(p: SavedProfile): Promise<SavedProfile>;
}

const KEYS = { name: 'rhwp-cowork-name', color: 'rhwp-cowork-color' } as const;

function local(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function loadSavedProfile(): Promise<SavedProfile> {
  const fromBrowser = { name: local(KEYS.name), color: local(KEYS.color) };
  const shell = window.rhwpCoworkShell?.profile;
  if (!shell) return fromBrowser;
  try {
    const p = await shell.get();
    return { name: p.name ?? fromBrowser.name, color: p.color ?? fromBrowser.color };
  } catch {
    return fromBrowser;
  }
}

export function saveProfile(p: SavedProfile): void {
  try {
    if (p.name) localStorage.setItem(KEYS.name, p.name);
    if (p.color) localStorage.setItem(KEYS.color, p.color);
  } catch {
    /* storage disabled */
  }
  void window.rhwpCoworkShell?.profile?.set(p).catch(() => undefined);
}
