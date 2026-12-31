import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyName, isTablet } from '../../packages/client/src/guest-save.ts';

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0';

test('Windows PCs are no tablets, with a touch screen or without', () => {
  const win = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`;
  for (const maxTouchPoints of [0, 5, 10, undefined]) assert.equal(isTablet({ userAgent: win, platform: 'Win32', maxTouchPoints }), false);
  assert.equal(isTablet({ userAgent: `${win} Edg/140.0.0.0`, platform: 'Win32', maxTouchPoints: 10, userAgentData: { mobile: false, platform: 'Windows' } }), false);
  assert.equal(isTablet({ userAgent: win.replace('Chrome', 'rhwp-cowork/0.9.6 Chrome').replace(' Safari', ' Electron/40.0.0 Safari'), platform: 'Win32', maxTouchPoints: 10 }), false, 'the desktop app');
});

test('PCs without a touch screen are no tablets', () => {
  assert.equal(isTablet({ userAgent: `Mozilla/5.0 (X11; Linux x86_64) ${CHROME} Safari/537.36`, platform: 'Linux x86_64', maxTouchPoints: 0 }), false);
  assert.equal(isTablet({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 }), false);
});

test('tablets and phones, also when they ask for the desktop page', () => {
  const cases: Array<[string, string, string, number]> = [
    ['Android tablet', `Mozilla/5.0 (Linux; Android 14; SM-X710) ${CHROME} Safari/537.36`, 'Linux armv81', 5],
    ['Android phone', `Mozilla/5.0 (Linux; Android 10; K) ${CHROME} Mobile Safari/537.36`, 'Linux armv81', 5],
    ['Android tablet, desktop page', `Mozilla/5.0 (X11; Linux x86_64) ${CHROME} Safari/537.36`, 'Linux armv81', 5],
    ['Samsung Internet, desktop page', `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Safari/537.36`, 'Linux aarch64', 5],
    ['iPad, desktop page (its default)', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 'MacIntel', 5],
    ['iPad, mobile page', 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'iPad', 5],
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'iPhone', 5],
    ['Android calling itself Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`, 'Linux armv81', 5],
  ];
  for (const [what, userAgent, platform, maxTouchPoints] of cases) assert.equal(isTablet({ userAgent, platform, maxTouchPoints }), true, what);
  assert.equal(isTablet({ userAgent: 'x', platform: 'Win32', maxTouchPoints: 0, userAgentData: { mobile: true } }), true, 'the browser says so itself');
});

test("a copy is named like the host's saved file", () => {
  assert.equal(copyName('보고서.hwp'), '보고서_공동편집.hwpx');
  assert.equal(copyName('보고서.v2.HWPX'), '보고서.v2_공동편집.hwpx');
  assert.equal(copyName('보고서_공동편집.hwpx'), '보고서_공동편집.hwpx');
  assert.equal(copyName('회의: 1/2?.hwp'), '회의_ 1_2__공동편집.hwpx');
  assert.equal(copyName(''), '문서_공동편집.hwpx');
});
