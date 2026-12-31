// Saving by participants (user decision 2026-12-31): the host may let them save copies on their own PCs, never on
// tablets or phones. Which devices those are and what a copy is called (pure: unit tests run it in Node).

/** What a browser says about its device (`navigator`). */
export interface DeviceHints {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  /** Chromium only, and only on https or this PC's own address. */
  userAgentData?: { mobile?: boolean; platform?: string };
}

/**
 * A tablet or a phone. Their browsers often ask for the desktop page and then call themselves a Mac (iPad) or a
 * Linux PC (Android), so anything with a touch screen that is not Windows counts too. A Windows PC never does,
 * touch screen or not: its browser cannot tell a tablet PC from a laptop.
 */
export function isTablet(d: DeviceHints): boolean {
  if (/Android|iPad|iPhone|iPod|Mobile|Tizen|HarmonyOS/i.test(d.userAgent)) return true;
  if (d.userAgentData?.mobile || d.userAgentData?.platform === 'Android') return true;
  return (d.maxTouchPoints ?? 0) > 0 && !/^Win/i.test(d.platform ?? '');
}

/** File name of a participant's copy: like the host's saved file, `<name>_공동편집.hwpx`. */
export function copyName(docName: string): string {
  const stem = docName.replace(/\.(hwpx?|coworkx?|json)$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || '문서';
  return `${stem.endsWith('_공동편집') ? stem : `${stem}_공동편집`}.hwpx`;
}
