// Shortcuts after an update (user decision 2026-12-30): every version has its own file name
// (rhwp-cowork-<version>.exe), so the user's shortcuts (desktop, start menu, taskbar) that still open an older
// file are pointed at the new one. Only this user's folders, only shortcuts whose target is an older copy of this
// program; arguments and everything else stay. Electron's shell.readShortcutLink / writeShortcutLink are injected.

import { readdirSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { APP_VERSION_RE, compareVersions } from '../../protocol/src/index.ts';

export interface ShortcutApi {
  /** Throws when the file is not a shortcut. */
  read(path: string): { target: string; icon?: string };
  /** Changes only what is given. */
  update(path: string, change: { target: string; icon?: string; iconIndex?: number }): boolean;
}

/** This user's folders with shortcuts. */
export function shortcutFolders(desktop: string, appData: string): string[] {
  return [desktop, join(appData, 'Microsoft', 'Windows', 'Start Menu'), join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch')];
}

const EXE_RE = /^rhwp-cowork-(.+?)(?: \(\d+\))?\.exe$/i;
const same = (a: string, b: string) => win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();

/** `target` is an older copy: the file this version replaced (`from`), or an older rhwp-cowork-<version>.exe next to `exe`. */
export function isOlderCopy(target: string, exe: string, current: string, from?: string): boolean {
  if (!target || same(target, exe)) return false;
  if (from && same(target, from)) return true;
  if (!same(win32.dirname(target), win32.dirname(exe))) return false;
  const version = EXE_RE.exec(win32.basename(target))?.[1];
  return version !== undefined && APP_VERSION_RE.test(version) && compareVersions(version, current) < 0;
}

function links(dir: string, depth: number, out: string[]): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= 2000) break;
    if (e.isFile() && /\.lnk$/i.test(e.name)) out.push(join(dir, e.name));
    else if (e.isDirectory() && depth > 0) links(join(dir, e.name), depth - 1, out);
  }
  return out;
}

/** Point shortcuts to older copies at `exe`; returns the ones changed and the ones that could not be. */
export function repointShortcuts(folders: readonly string[], exe: string, current: string, from: string | undefined, api: ShortcutApi): { changed: string[]; failed: string[] } {
  const changed: string[] = [];
  const failed: string[] = [];
  // the desktop itself, not the folders on it
  const files = new Set(folders.flatMap((d, i) => links(d, i === 0 ? 0 : 4, [])));
  for (const path of files) {
    let link;
    try {
      link = api.read(path);
    } catch {
      continue;
    }
    if (!isOlderCopy(link.target, exe, current, from)) continue;
    let ok = false;
    try {
      ok = api.update(path, { target: exe, ...(link.icon && same(link.icon, link.target) ? { icon: exe, iconIndex: 0 } : {}) });
    } catch {
      ok = false;
    }
    (ok ? changed : failed).push(path);
  }
  return { changed, failed };
}
