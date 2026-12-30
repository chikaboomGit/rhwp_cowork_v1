// Shortcuts pointed at the new exe after an update (packages/desktop/src/shortcuts.ts).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isOlderCopy, repointShortcuts, shortcutFolders } from '../../packages/desktop/src/shortcuts.ts';

const EXE = 'D:\\앱\\rhwp-cowork-1.2.0.exe';

test('shortcuts: which targets are older copies of this program', () => {
  const old = (t: string, from?: string) => isOlderCopy(t, EXE, '1.2.0', from);
  assert.equal(old('D:\\앱\\rhwp-cowork-1.1.0.exe'), true);
  assert.equal(old('d:\\앱\\RHWP-cowork-1.1.0 (2).EXE'), true, 'Windows paths ignore case');
  assert.equal(old('D:\\앱\\rhwp-cowork-1.2.0-dev-build20261230104549.exe'), true, 'a test build before the release');
  assert.equal(old('D:\\앱\\rhwp-cowork.exe', 'D:\\앱\\rhwp-cowork.exe'), true, 'the file it replaced, whatever its name');
  assert.equal(old('D:\\앱\\rhwp-cowork.exe'), false, 'a plain name says nothing about the version');
  assert.equal(old(EXE.toUpperCase(), EXE), false, 'the new file itself');
  assert.equal(old('D:\\앱\\rhwp-cowork-1.3.0.exe'), false, 'newer');
  assert.equal(old('E:\\중계\\rhwp-cowork-1.1.0.exe'), false, 'another folder (its own settings)');
  assert.equal(old('C:\\Program Files\\Hnc\\Hwp.exe'), false);
  assert.equal(old(''), false);
});

test('shortcuts: desktop, start menu and taskbar; the rest stays as it is', () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-lnk-'));
  try {
    const desktop = join(root, 'Desktop');
    const appData = join(root, 'Roaming');
    const programs = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', '업무');
    const taskbar = join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar');
    for (const d of [join(desktop, 'folder'), programs, taskbar]) mkdirSync(d, { recursive: true });
    const OLD = 'D:\\앱\\rhwp-cowork-1.1.0.exe';
    const links = new Map<string, { target: string; icon?: string }>([
      [join(desktop, '공동편집.lnk'), { target: OLD, icon: OLD }],
      [join(desktop, '한글.lnk'), { target: 'C:\\Hnc\\Hwp.exe' }],
      [join(desktop, 'folder', 'deep.lnk'), { target: OLD }],
      [join(programs, 'rhwp.lnk'), { target: OLD, icon: 'C:\\icons\\mine.ico' }],
      [join(taskbar, 'rhwp.LNK'), { target: OLD.toLowerCase(), icon: '' }],
      [join(desktop, 'locked.lnk'), { target: OLD }],
    ]);
    for (const p of links.keys()) writeFileSync(p, '');
    writeFileSync(join(desktop, 'broken.lnk'), '');
    writeFileSync(join(desktop, 'note.txt'), '');
    const changes: Record<string, unknown> = {};
    const r = repointShortcuts(shortcutFolders(desktop, appData), EXE, '1.2.0', undefined, {
      read: (p) => {
        const l = links.get(p);
        if (!l) throw new Error('Failed to read shortcut link');
        return l;
      },
      update: (p, change) => {
        if (p.endsWith('locked.lnk')) return false;
        changes[p] = change;
        return true;
      },
    });
    assert.deepEqual(changes, {
      [join(desktop, '공동편집.lnk')]: { target: EXE, icon: EXE, iconIndex: 0 },
      [join(programs, 'rhwp.lnk')]: { target: EXE },
      [join(taskbar, 'rhwp.LNK')]: { target: EXE },
    });
    assert.equal(r.changed.length, 3);
    assert.deepEqual(r.failed, [join(desktop, 'locked.lnk')]);
    assert.deepEqual(repointShortcuts([join(root, 'missing')], EXE, '1.2.0', undefined, { read: () => ({ target: '' }), update: () => true }), { changed: [], failed: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
