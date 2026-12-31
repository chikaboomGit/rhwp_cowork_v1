// End-to-end co-editing check with real browsers (rhwp WASM + studio + cowork client).
//
//   node tests/e2e/coedit.e2e.ts [--headful] [--doc path.hwp] [--blank] [--relay] [--locks] [--tables]
//   --relay: a relay server in the middle (docs/relay-server.md); 김민수 and 박지훈 join through it,
//            이영희 directly (P2P), all in one session. The relay gets a stand-in model server, so
//            autocomplete also runs the real way (editor -> host -> relay -> model).
//   --locks: only the checks that editing never stops for good (0.9.6): alone, handing a paragraph over
//            after the longest hold, an edit failing half way, shortcuts and dialog keys.
//   --tables: only the checks of tables (0.9.6): sizes by the mouse, cutting and pasting blocks of cells, a
//            pasted table that looks like the copied one. The runs are independent of each other: start
//            them at the same time.
//
// Needs: packages/client/dist (npm run build:client) and a Chrome binary:
//   CHROME=/path/to/chrome, or the chrome-headless-shell installed under .tools/browsers.
// Uses puppeteer-core from rhwp-studio's node_modules.

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CURSOR_MARK } from '../../packages/protocol/src/index.ts';
import { DatabaseSync } from 'node:sqlite';
import { LlmGateway, LocalSuggest, RelayServer, startHost, TrainStore, type HostSession, type LlmFetch } from '../../packages/server/src/index.ts';

const repo = resolve(import.meta.dirname, '..', '..');
const { values } = parseArgs({
  options: {
    headful: { type: 'boolean', default: false },
    doc: { type: 'string', default: join(repo, 'vendor/rhwp/template/blank-malgun.hwp') },
    // start from rhwp's blank document instead of a file ("빈 문서로 시작")
    blank: { type: 'boolean', default: false },
    // participants join through a relay server (and one directly)
    relay: { type: 'boolean', default: false },
    // only the checks of locks, recovery, shortcuts and dialog keys (a session of its own)
    locks: { type: 'boolean', default: false },
    // only the checks of tables (a session of its own)
    tables: { type: 'boolean', default: false },
  },
});

function findChrome(): string {
  if (process.env.CHROME) return process.env.CHROME;
  const root = join(repo, '.tools', 'browsers', 'chrome-headless-shell');
  for (const v of existsSync(root) ? readdirSync(root).sort().reverse() : []) {
    const p = join(root, v, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (existsSync(p)) return p;
  }
  throw new Error('Chrome not found: set CHROME or install chrome-headless-shell into .tools/browsers');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const puppeteer: Any = (await import(join(repo, 'vendor/rhwp/rhwp-studio/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js'))).default;

/** Distinct cowork diagnostics from all pages (uncatalogued methods, resyncs ...). */
const coworkLog = new Set<string>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`timeout: ${what}${last ? ` (${String(last)})` : ''}`);
    await sleep(100);
  }
}

interface Peer {
  name: string;
  page: Any;
  errors: string[];
}

const state = (p: Peer) =>
  p.page.evaluate(() => {
    const c = (window as Any).__rhwpCowork;
    const s = c?.session;
    return {
      online: Boolean(s?.online),
      started: Boolean(c?.started),
      seq: s?.sync?.seq ?? -1,
      pending: Boolean(s?.sync?.pending),
      text: c?.started ? String(c.digestSource()).split('\n')[0] : '',
      digest: c?.started ? String(c.digestSource()) : '',
      locks: (s?.locks?.() ?? []).map((e: Any) => ({ owner: e.owner, t: e.target.t, para: e.target.addr?.para })),
      you: s?.you?.id,
      runs: s?.attribution?.()?.toJSON?.() ?? [],
    };
  });

/** An iPad that asks for the desktop page, as they do by default: it calls itself a Mac. */
const IPAD = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', platform: 'MacIntel' };

async function open(browser: Any, url: string, name: string, init?: () => void, tablet?: typeof IPAD): Promise<Peer> {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m: Any) => {
    const text = String(m.text());
    if (m.type() === 'error') errors.push(`${name}: ${text}`);
    else if (text.includes('[cowork]')) coworkLog.add(text);
  });
  // offline target: nothing may be fetched from outside the host
  const origin = new URL(url).origin;
  page.on('request', (r: Any) => {
    const u = String(r.url());
    if (!u.startsWith(origin) && !/^(data|blob):/.test(u)) errors.push(`${name}: external request ${u}`);
  });
  if (init) await page.evaluateOnNewDocument(init);
  await page.setViewport({ width: 1280, height: 900 });
  if (tablet) {
    const cdp = await page.createCDPSession();
    await cdp.send('Emulation.setUserAgentOverride', tablet);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return { name, page, errors };
}

/** Join through the real join page with the invite link (its #k= fragment carries the session key). */
async function joinPeer(browser: Any, host: HostSession, base: string, name: string, tablet?: typeof IPAD): Promise<Peer> {
  const link = host.inviteUrl().replace(/^http:\/\/[^/]+/, base);
  assert.match(link, /\/j\/[\w-]+#k=[\w-]{43}$/);
  const p = await open(browser, link, name, undefined, tablet);
  await p.page.waitForSelector('#form:not(.hidden)');
  await p.page.evaluate(() => ((document.getElementById('name') as HTMLInputElement).value = ''));
  await p.page.type('#name', name);
  await Promise.all([p.page.waitForNavigation({ waitUntil: 'domcontentloaded' }), p.page.click('#go')]);
  assert.match(p.page.url(), /\/edit\//, `${name} joins`);
  return p;
}

/** Another tab of `p`'s browser (same session cookie, no key of its own) opening the editor at `url`. */
async function stolenTab(p: Peer, url: string): Promise<string> {
  const page = await p.page.browserContext().newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return await waitFor('refusal banner', () =>
      page.evaluate(() => {
        const t = document.getElementById('rc-banner')?.textContent ?? '';
        return t.includes('보안 키') ? t : '';
      }),
    );
  } finally {
    await page.close();
  }
}

async function ready(p: Peer): Promise<void> {
  await waitFor(`${p.name} online`, async () => {
    // rhwp-studio asks once per document whether to probe local fonts; take the bundled substitutes
    await p.page.evaluate(() => {
      for (const b of document.querySelectorAll('.modal-overlay .dialog-footer button')) {
        if (b.textContent === '대체 글꼴로 보기') (b as HTMLElement).click();
      }
    });
    const s = await state(p);
    return s.online && s.started;
  }, 60_000);
}

/** Put the caret at the start of the document and focus the editor. */
async function focusDoc(p: Peer): Promise<void> {
  const box = await p.page.evaluate(() => {
    // a page in view: a click outside the window only takes the focus away from the editor
    const pages = [...document.querySelectorAll('#scroll-content canvas')].map((c) => c.getBoundingClientRect());
    const r = pages.find((b) => b.top + 120 > 0 && b.top + 120 < innerHeight);
    if (r) return { x: r.left + r.width * 0.3, y: r.top + 120 };
    const v = pages.find((b) => b.bottom > 0 && b.top < innerHeight);
    return v ? { x: v.left + v.width * 0.3, y: (Math.max(v.top, 0) + Math.min(v.bottom, innerHeight)) / 2 } : null;
  });
  assert.ok(box, `${p.name}: page canvas`);
  await p.page.mouse.click(box.x, box.y);
  await p.page.keyboard.down('Control');
  await p.page.keyboard.press('Home');
  await p.page.keyboard.up('Control');
}

async function converge(peers: Peer[]): Promise<string> {
  try {
    return await waitFor('convergence', async () => {
      const ss = await Promise.all(peers.map(state));
      const ok = ss.every((s) => s.online && !s.pending && s.seq === ss[0]!.seq && s.digest === ss[0]!.digest);
      return ok ? ss[0]!.text : false;
    });
  } catch (err) {
    for (const p of peers) {
      const s = await state(p);
      console.error(`  ${p.name}: online=${s.online} seq=${s.seq} pending=${s.pending} text=${JSON.stringify(s.text)} locks=${JSON.stringify(s.locks)}`);
    }
    throw err;
  }
}

const ac = (p: Peer) =>
  p.page.evaluate(() => {
    const c = (window as Any).__rhwpCowork;
    const box = document.getElementById('rc-suggest');
    return {
      suggestion: String(c.autocomplete.suggestion),
      stats: { ...c.autocomplete.stats },
      visible: Boolean(box && !box.hidden),
      dummy: c.dummyProvider ? { requests: c.dummyProvider.requests, cancels: c.dummyProvider.cancels } : null,
    };
  });

async function ctrlKey(p: Peer, code: string): Promise<void> {
  await p.page.keyboard.down('Control');
  await p.page.keyboard.press(code);
  await p.page.keyboard.up('Control');
}

async function autocompleteChecks(h: Peer, peers: Peer[]): Promise<void> {
  await h.page.evaluate(() => (window as Any).__rhwpCowork.useDummyAutocomplete());
  await h.page.keyboard.press('Enter');
  const line = '2026년 정기 회의';
  await h.page.keyboard.type(line);
  // the test provider answers "<last word> 검토 결과를 보고드립니다." and the repeated word is cut
  const shown = await waitFor('suggestion', async () => {
    const a = await ac(h);
    return a.visible && a.suggestion.endsWith('보고드립니다.') ? a : false;
  });
  assert.equal(shown.suggestion, ' 검토 결과를 보고드립니다.', 'the repeated word before the caret is removed');
  const placed = await h.page.evaluate(() => {
    const b = document.getElementById('rc-suggest')!.getBoundingClientRect();
    const c = document.querySelector('#scroll-content .caret') as HTMLElement | null;
    const r = c?.getBoundingClientRect();
    return r ? { below: b.top >= r.bottom - 1 || b.bottom <= r.top + 1, dx: Math.abs(b.left - r.left) } : null;
  });
  assert.ok(placed && placed.below && placed.dx < 40, `the box sits under (or over) the caret: ${JSON.stringify(placed)}`);
  await h.page.keyboard.press('Tab');
  let text = await waitFor('accepted suggestion everywhere', async () => {
    const t = await converge(peers);
    return t.includes(`${line} 검토 결과를 보고드립니다.`) ? t : false;
  });
  assert.ok(!text.includes(`${line} 검토 결과를 보고드립니다.\t`), 'Tab did not also insert a tab character');
  assert.equal((await ac(h)).visible, false, 'the box closes after Tab');
  console.log('✔ autocomplete: suggestion under the caret, Tab put it in for everyone');

  // one undo step removes exactly the suggestion, redo brings it back
  await ctrlKey(h, 'KeyZ');
  text = await waitFor('undo of the suggestion', async () => {
    const t = await converge(peers);
    return t.includes(line) && !t.includes('검토 결과를 보고드립니다') ? t : false;
  });
  await ctrlKey(h, 'KeyY');
  await waitFor('redo of the suggestion', async () => (await converge(peers)).includes(`${line} 검토 결과를 보고드립니다.`));
  console.log('✔ autocomplete: one Ctrl+Z removes the suggestion, Ctrl+Y restores it');

  // Esc closes without touching the document; a following Tab is the editor's again (tab character)
  await h.page.keyboard.type(' 세부');
  await waitFor('second suggestion', async () => (await ac(h)).visible);
  const before = await converge(peers);
  await h.page.keyboard.press('Escape');
  assert.equal((await ac(h)).visible, false, 'Esc closes the box');
  assert.equal(await converge(peers), before, 'Esc leaves the document alone');
  await h.page.keyboard.press('Tab');
  await waitFor('tab character', async () => (await converge(peers)) !== before);
  await h.page.keyboard.press('Backspace');
  await waitFor('tab removed', async () => (await converge(peers)) === before);
  console.log('✔ autocomplete: Esc closes the box, Tab without a box keeps its own meaning');

  // typing on before the pause ends: one request at the end; a key during a request cancels it
  let a0 = await ac(h);
  await h.page.keyboard.type(' 내용을 정리', { delay: 60 });
  await waitFor('request after the pause', async () => (await ac(h)).stats.requests > a0.stats.requests);
  await sleep(50); // provider delay is 250 ms: the request is still running
  await h.page.keyboard.type('함');
  let a1 = await ac(h);
  assert.equal(a1.stats.requests - a0.stats.requests, 1, 'one request for a burst of typing');
  assert.ok(a1.dummy!.cancels > a0.dummy!.cancels, 'a new key cancels the running request');
  await waitFor('suggestion after the last key', async () => (await ac(h)).visible);
  await h.page.keyboard.press('Escape');
  console.log('✔ autocomplete: debounced, and a new key cancels the running request');

  // Korean composition: no request and no box while a syllable is open, even past the pause
  a0 = await ac(h);
  const ime = await h.page.target().createCDPSession();
  await ime.send('Input.imeSetComposition', { text: '보', selectionStart: 1, selectionEnd: 1 });
  await sleep(150);
  await ime.send('Input.imeSetComposition', { text: '보고', selectionStart: 2, selectionEnd: 2 });
  await sleep(900);
  a1 = await ac(h);
  assert.equal(a1.stats.requests, a0.stats.requests, 'no request while composing');
  assert.equal(a1.visible, false, 'no box while composing');
  await ime.send('Input.insertText', { text: '보고' }); // the IME commits: compositionend
  await ime.detach();
  await waitFor('suggestion after composition', async () => (await ac(h)).visible);
  assert.equal((await ac(h)).stats.duringComposition, 0);
  await h.page.keyboard.press('Escape');
  await converge(peers);
  console.log('✔ autocomplete: nothing during Korean composition, a suggestion after it ends');

  // the suggestion takes the caret's character format (bold here)
  await h.page.keyboard.press('Enter');
  await ctrlKey(h, 'KeyB');
  await h.page.keyboard.type('굵은 글씨로');
  await waitFor('bold suggestion', async () => (await ac(h)).suggestion.endsWith('보고드립니다.'));
  await h.page.keyboard.press('Tab');
  const bold = await waitFor('bold accepted', async () => {
    const c = await caret(h);
    return c?.para.endsWith('보고드립니다.') ? c : false;
  });
  assert.equal(bold.bold, true, `the accepted text is bold like the text before it: ${JSON.stringify(bold)}`);
  await ctrlKey(h, 'KeyB');
  await converge(peers);
  console.log('✔ autocomplete: the inserted text keeps the character format at the caret');

  // several suggestions: listed, ↓ chooses the second (the caret stays), Tab puts that one in
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('여러 후보 ');
  const list = await waitFor('three suggestions', async () => {
    const l = (await h.page.evaluate(() => (window as Any).__rhwpCowork.autocomplete.suggestions)) as string[];
    return l.length === 3 && l[2] === '관련 자료를 첨부합니다.' ? l : false;
  });
  const rows = await h.page.evaluate(() => [...document.querySelectorAll('#rc-suggest .rc-suggest-text')].map((e) => [e.textContent, e.classList.contains('rc-suggest-sel')]));
  assert.deepEqual(rows, list.map((t, i) => [t, i === 0]), 'one row each, the top one chosen');
  const at = (await caret(h))!;
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('ArrowUp');
  assert.equal(await h.page.evaluate(() => (window as Any).__rhwpCowork.autocomplete.selected), 1, '↓ ↓ ↑: the second');
  assert.equal((await caret(h))!.offset, at.offset, 'the arrows did not move the caret');
  assert.ok(await h.page.evaluate(() => document.querySelectorAll('#rc-suggest .rc-suggest-text')[1]!.classList.contains('rc-suggest-sel')));
  await h.page.keyboard.press('Tab');
  await waitFor('the second one put in everywhere', async () => (await converge(peers)).includes('여러 후보 검토 의견을 정리하였습니다.'));
  console.log(`✔ autocomplete: ${list.length} suggestions listed, ↓/↑ chose the second, Tab put it in for everyone`);

  // Ctrl+Space asks at once, even with the automatic suggestions turned off
  await h.page.evaluate(() => localStorage.setItem('rc_autocomplete_off', '1'));
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('직접 요청');
  const a2 = await ac(h);
  await sleep(900);
  assert.equal((await ac(h)).stats.requests, a2.stats.requests, 'turned off: nothing after the pause');
  await h.page.keyboard.down('Control');
  await h.page.keyboard.press('Space');
  await h.page.keyboard.up('Control');
  await waitFor('suggestion on Ctrl+Space', async () => (await ac(h)).suggestion.endsWith('보고드립니다.'));
  assert.equal((await ac(h)).stats.explicit, a2.stats.explicit + 1);
  assert.ok(!(await converge(peers)).includes('직접 요청 '), 'Ctrl+Space typed nothing');
  await h.page.keyboard.press('Escape');
  await h.page.evaluate(() => localStorage.removeItem('rc_autocomplete_off'));
  await converge(peers);
  console.log('✔ autocomplete: Ctrl+Space asks at once (also with automatic suggestions off)');
}

/** Presenter mode: Kim presents, the others follow Kim's screen; pressing again ends it. */
async function presenterChecks(kim: Peer, peers: Peer[]): Promise<void> {
  const others = peers.filter((p) => p !== kim);
  const role = (p: Peer) => p.page.evaluate(() => document.getElementById('rc-present')?.dataset.role ?? '');
  const spot = (p: Peer) => p.page.evaluate(() => (window as Any).__rhwpCowork.viewSpot()) as Promise<{ page: number; x: number; y: number } | null>;
  const scrollTo = (p: Peer, frac: number) =>
    p.page.evaluate((f: number) => {
      const box = document.getElementById('scroll-container')!;
      box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * f);
    }, frac);
  const same = (a: { page: number; y: number } | null, b: { page: number; y: number } | null) => Boolean(a && b && a.page === b.page && Math.abs(a.y - b.y) < 2);
  // nothing (a progress dialog, a toast) may lie over the button when it is pressed
  const press = async (p: Peer) => {
    await waitFor(`${p.name}: presenter button uncovered`, () =>
      p.page.evaluate(() => {
        const b = document.getElementById('rc-present')!;
        const r = b.getBoundingClientRect();
        return !(b as HTMLButtonElement).disabled && b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }),
    ).catch(async (err) => {
      console.error('  on the button:', await p.page.evaluate(() => {
        const r = document.getElementById('rc-present')!.getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.outerHTML.slice(0, 200);
      }));
      throw err;
    });
    await p.page.click('#rc-present');
  };
  await press(kim);
  await waitFor('presenter and attendees', async () => (await role(kim)) === 'presenter' && (await Promise.all(others.map(role))).every((r) => r === 'attendee'));
  const kimName = await kim.page.evaluate(() => {
    const s = (window as Any).__rhwpCowork.session;
    return s.users.find((u: Any) => u.id === s.you.id).name as string;
  });
  assert.equal(await others[0]!.page.evaluate(() => document.getElementById('rc-present')!.textContent ?? ''), `참석자 · ${kimName} 발표`);
  for (const frac of [0.6, 0.25]) {
    await scrollTo(kim, frac);
    const want = await waitFor('presenter spot', async () => {
      await sleep(150);
      return spot(kim);
    });
    await waitFor(`attendees follow to ${JSON.stringify(want)}`, async () => (await Promise.all(others.map(spot))).every((s) => same(s, want)), 5000).catch(async (err) => {
      console.error('  spots:', JSON.stringify(await Promise.all(peers.map(spot))));
      throw err;
    });
  }
  // an attendee may look elsewhere until the presenter moves again
  await scrollTo(others[0]!, 0.9);
  await sleep(400);
  assert.ok(!same(await spot(others[0]!), await spot(kim)), 'attendee scrolled away freely');
  await scrollTo(kim, 0.3);
  await sleep(150);
  const back = await spot(kim);
  await waitFor('attendee brought back', async () => same(await spot(others[0]!), back), 5000);
  await press(kim);
  await waitFor('presenter mode ended', async () => (await Promise.all(peers.map(role))).every((r) => r === 'none'));
  console.log(`✔ presenter mode: ${others.length} attendees followed the presenter's screen, scrolled away freely and came back; pressing again ended it`);
}

const noteTexts = (p: Peer) => p.page.evaluate(() => JSON.stringify((window as Any).__rhwpCowork.noteTexts())) as Promise<string>;

/** Typing in a footnote reaches everyone (2026-12-22: every key in a footnote was refused as a document-wide edit). */
async function footnoteTyping(h: Peer, peers: Peer[]): Promise<void> {
  await h.page.keyboard.down('Control');
  await h.page.keyboard.press('End');
  await h.page.keyboard.up('Control');
  await h.page.keyboard.press('Enter');
  // the note goes between 앞 and 뒤 (not at the very end of the paragraph)
  await h.page.keyboard.type('각주 앞뒤');
  await h.page.keyboard.press('ArrowLeft');
  const before = JSON.parse(await noteTexts(h)).length;
  const ran = await h.page.evaluate(() => (window as Any).__rhwpCowork.command('insert:footnote'));
  await waitFor('footnote inserted', async () => JSON.parse(await noteTexts(h)).length > before).catch(async (err) => {
    const info = await h.page.evaluate(() => {
      const c = (window as Any).__rhwpCowork;
      return { caret: c.caret(), notes: c.noteTexts(), tail: c.digestSource().split('\n')[0].slice(-120) };
    });
    console.log('footnote step:', JSON.stringify({ ran, before, ...info }));
    throw err;
  });
  await h.page.keyboard.type('각주 글');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('둘째 줄');
  await converge(peers);
  const notes = await Promise.all(peers.map(noteTexts));
  assert.ok(notes.every((n) => n === notes[0]), `the same footnotes everywhere: ${notes.join(' | ')}`);
  const last = (JSON.parse(notes[0]!) as string[][]).at(-1) ?? [];
  assert.ok(last.length === 2 && last[0]!.endsWith('각주 글') && last[1] === '둘째 줄', `typed into the footnote: ${JSON.stringify(last)}`);
  // back to the body (Esc, rhwp), at the end of this last paragraph for the next checks. End, not Ctrl+End:
  // rhwp's Ctrl+End then Enter splits a paragraph holding a footnote one character early (rhwp, seen 2026-12-22)
  await h.page.keyboard.press('Escape');
  await h.page.keyboard.press('End');
  console.log('✔ typing in a footnote (two paragraphs) reached everyone');
}

const caret = (p: Peer) =>
  p.page.evaluate(() => (window as Any).__rhwpCowork.caret()) as Promise<{ addr: { path: Array<{ cell: number }> }; offset: number; para: string; bold: boolean | null } | null>;

/** In a table cell: Tab accepts instead of moving to the next cell, undo is one step, Tab without a box still moves. */
async function autocompleteInCell(h: Peer, peers: Peer[]): Promise<void> {
  await h.page.evaluate(() => (window as Any).__rhwpCowork.useDummyAutocomplete());
  const c0 = await caret(h);
  assert.ok(c0 && c0.addr.path.length === 1, `the caret is in the new table: ${JSON.stringify(c0)}`);
  await h.page.keyboard.type('셀 내용');
  await waitFor('suggestion in the cell', async () => (await ac(h)).suggestion.endsWith('보고드립니다.')).catch(async (err) => {
    console.error('  autocomplete:', JSON.stringify(await ac(h)), 'caret:', JSON.stringify(await caret(h)));
    throw err;
  });
  await h.page.keyboard.press('Tab');
  const c1 = await waitFor('accepted in the cell', async () => {
    const c = await caret(h);
    return c?.para === '셀 내용 검토 결과를 보고드립니다.' ? c : false;
  });
  assert.equal(c1.addr.path[0]!.cell, c0.addr.path[0]!.cell, 'still in the same cell');
  await converge(peers);
  await ctrlKey(h, 'KeyZ');
  await waitFor('cell undo', async () => (await caret(h))?.para === '셀 내용');
  await converge(peers);
  await h.page.keyboard.press('Tab');
  const c2 = await waitFor('next cell', async () => {
    const c = await caret(h);
    return c && c.addr.path.length === 1 && c.addr.path[0]!.cell !== c0.addr.path[0]!.cell ? c : false;
  });
  assert.equal(c2.para, '', 'Tab without a box moved to the next (empty) cell');
  console.log('✔ autocomplete in a table cell: Tab accepts in place, one undo step, Tab without a box moves to the next cell');

  // Ctrl+] in the empty cell: the cell paragraph itself takes the size, for everyone; Ctrl+Z one step back
  const cellSize = (p: Peer) => p.page.evaluate((addr: unknown) => (window as Any).__rhwpCowork.fontSizeIn(addr, 0), c2.addr) as Promise<number | null>;
  const cs0 = (await cellSize(h))!;
  for (let i = 0; i < 3; i++) await ctrlKey(h, 'BracketRight');
  const cellAt = (want: number) =>
    waitFor(`empty cell at ${want / 100} pt everywhere`, async () => {
      for (const p of peers) if ((await cellSize(p)) !== want) return false;
      return true;
    });
  await cellAt(cs0 + 300);
  await ctrlKey(h, 'KeyZ');
  await cellAt(cs0 + 200);
  // back to where it was (the engine keeps a table's stored height while its text grows; a reopened
  // file measures it again, so the save check below would see a different table height)
  await ctrlKey(h, 'KeyZ');
  await ctrlKey(h, 'KeyZ');
  await cellAt(cs0);
  await converge(peers);
  console.log(`✔ Ctrl+] in an empty table cell: ${cs0 / 100} → ${(cs0 + 300) / 100} pt for everyone, each Ctrl+Z one step back`);

  // what the host's word dictionary is seeded with: body paragraphs and table cells
  const texts = (await h.page.evaluate(() => (window as Any).__rhwpCowork.documentTexts())) as string[];
  assert.ok(texts.includes('셀 내용'), 'a table cell is read');
  assert.ok(texts.some((t) => t.includes('검토 결과를 보고드립니다.')), 'body paragraphs are read');
  console.log(`✔ dictionary seed reads ${texts.length} paragraph(s), table cells included`);
}

/** Stand-in for vLLM: repeats the last word before the caret, then " 확인 결과를 보고함." (streamed). */
async function fakeModel() {
  const seen = { requests: 0, auth: '' };
  const server = createServer((req, res) => {
    seen.auth = String(req.headers.authorization ?? '');
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gemma-e2e' }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.requests++;
      const req = JSON.parse(body) as { n?: number; messages?: Array<{ content?: string }> };
      const content = String(req.messages?.[0]?.content ?? '');
      const before = content.slice(content.lastIndexOf('[문서]') + 5, content.lastIndexOf(CURSOR_MARK));
      const last = /(\S+)$/.exec(before)?.[1] ?? '';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const piece of [last, ' 확인 결과', '를 보고함.']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      // asked for several samples: a second, different one
      if ((req.n ?? 1) > 1) res.write(`data: ${JSON.stringify({ choices: [{ index: 1, delta: { content: ' 추가 의견을 드림.' }, finish_reason: 'stop' }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Alt+C like Hangul (docs/모양-복사-계획.md): a dialog without a block, apply to blocks, the format stays copied. */
async function formatCopyChecks(h: Peer, peers: Peer[]): Promise<void> {
  const altC = async () => {
    await h.page.keyboard.down('Alt');
    await h.page.keyboard.press('KeyC');
    await h.page.keyboard.up('Alt');
  };
  const shift = async (key: string, n: number) => {
    await h.page.keyboard.down('Shift');
    for (let i = 0; i < n; i++) await h.page.keyboard.press(key);
    await h.page.keyboard.up('Shift');
  };
  await h.page.keyboard.press('Enter');
  await ctrlKey(h, 'KeyB');
  await h.page.keyboard.type('굵은');
  await ctrlKey(h, 'KeyB');
  await h.page.keyboard.type(' 보통 다른 끝'); // ends with a plain word: later steps start without bold
  const para = (await caret(h))!.addr as unknown as { para: number };
  await converge(peers);
  // no block: the "모양 복사" dialog; copy the character format of the bold word
  await h.page.keyboard.press('Home');
  await h.page.keyboard.press('ArrowRight');
  await altC();
  await waitFor('format copy dialog', () => h.page.evaluate(() => [...document.querySelectorAll('.dialog-wrap .dialog-title')].some((e) => (e.textContent ?? '').startsWith('모양 복사'))));
  await h.page.evaluate(() => {
    (document.querySelector('input[name=rc-format-copy-body][value=char]') as HTMLInputElement).click();
    (document.querySelector('.dialog-wrap .dialog-btn-primary') as HTMLButtonElement).click();
  });
  await waitFor('dialog closed', () => h.page.evaluate(() => !document.querySelector('.rc-format-copy')));
  // a block on "다른", Alt+C; then on "보통", Alt+C again (the copied format stays)
  await h.page.keyboard.press('End');
  await h.page.keyboard.press('ArrowLeft');
  await h.page.keyboard.press('ArrowLeft');
  await shift('ArrowLeft', 2);
  await altC();
  await h.page.keyboard.press('Home');
  for (let i = 0; i < 3; i++) await h.page.keyboard.press('ArrowRight');
  await shift('ArrowRight', 2);
  await altC();
  await h.page.keyboard.press('End');
  await waitFor('bold blocks everywhere', async () => {
    for (const p of peers) {
      const b = (await p.page.evaluate((n: number) => [0, 3, 4, 5, 6, 7, 9].map((i) => (window as Any).__rhwpCowork.boldAt(n, i)), para.para)) as Array<boolean | null>;
      if (JSON.stringify(b) !== JSON.stringify([true, true, true, false, true, true, false])) return false;
    }
    return true;
  }).catch(async (err) => {
    for (const p of peers) console.error(`  ${p.name}:`, JSON.stringify(await p.page.evaluate((n: number) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (window as Any).__rhwpCowork.boldAt(n, i)), para.para)));
    throw err;
  });
  await converge(peers);
  console.log('✔ Alt+C: the format copy dialog without a block, applied to two blocks for everyone (the format stays copied)');
}

/**
 * Memo authors (0.9.4): the host types its memo name for its first memo only, after that it is filled in;
 * a participant's memo is written under its co-editing name (the author field shows it read-only, and a
 * name forced into the field does not count). Everyone's document shows the same authors.
 */
/** Returns the participant's shared name. */
async function memoAuthorChecks(h: Peer, kim: Peer, peers: Peer[]): Promise<string> {
  const form = (p: Peer) =>
    waitFor(`${p.name}: memo editor`, () =>
      p.page.evaluate(() => {
        const input = [...document.querySelectorAll('form.memo-inline-editor')].at(-1)?.querySelector('input');
        return input ? { value: input.value, readOnly: input.readOnly, placeholder: input.placeholder } : null;
      }),
    );
  // a memo on the word just typed (the caret is at its end), through the margin's inline editor
  const memo = async (p: Peer, text: string, author: string | null) => {
    assert.ok(await p.page.evaluate(() => (window as Any).__rhwpCowork.command('insert:memo-here')), `${p.name}: insert:memo-here`);
    const field = await form(p);
    await p.page.evaluate(
      (t: string, a: string | null) => {
        const f = [...document.querySelectorAll<HTMLFormElement>('form.memo-inline-editor')].at(-1)!;
        if (a !== null) f.querySelector('input')!.value = a;
        f.querySelector('textarea')!.value = t;
        f.requestSubmit();
      },
      text,
      author,
    );
    await waitFor(`${p.name}: memo editor closed`, () => p.page.evaluate(() => !document.querySelector('form.memo-inline-editor'))).catch(async (err) => {
      console.error(`  ${p.name} memo editor:`, await p.page.evaluate(() => document.querySelector('form.memo-inline-editor [role=alert]')?.textContent ?? null));
      throw err;
    });
    return field;
  };
  const everywhere = (want: Array<{ author: string; text: string }>) =>
    waitFor('memo authors everywhere', async () => {
      for (const p of peers) {
        const list = (await p.page.evaluate(() => (window as Any).__rhwpCowork.memos())) as Array<{ author: string; text: string }>;
        if (!want.every((w) => list.some((m) => m.author === w.author && m.text === w.text))) return false;
      }
      return true;
    });

  // the host writes at the end of the document, then leaves for the participant. Two words, one memo
  // each: text typed right after a memo goes into its range, and a memo over another one is refused
  await focusDoc(h);
  await ctrlKey(h, 'End');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('호스트메모 둘째');
  for (let i = 0; i < 3; i++) await h.page.keyboard.press('ArrowLeft');
  await converge(peers);
  const first = await memo(h, '호스트 첫 메모', '이영희');
  assert.deepEqual({ value: first.value, readOnly: first.readOnly }, { value: '', readOnly: false }, 'the host gives its memo name the first time');
  assert.ok(first.placeholder.includes('한 번 입력하면'), first.placeholder);
  await h.page.keyboard.press('End');
  const second = await memo(h, '호스트 둘째 메모', null);
  assert.deepEqual({ value: second.value, readOnly: second.readOnly }, { value: '이영희', readOnly: true }, "the host's memo name is kept");
  await focusDoc(h); // the host's lock leaves the last paragraph

  const kimName = await kim.page.evaluate(() => {
    const s = (window as Any).__rhwpCowork.session;
    return s.userName(s.you.id) as string;
  });
  await focusDoc(kim);
  await ctrlKey(kim, 'End');
  await waitFor(`${kim.name}: the last paragraph is free`, () => kim.page.evaluate(() => (window as Any).__rhwpCowork.gates.blockReason() === null));
  await kim.page.keyboard.press('End');
  await kim.page.keyboard.press('Enter');
  await kim.page.keyboard.type('참여자메모');
  await converge(peers);
  const kimField = await memo(kim, '참여자 메모', '가짜');
  assert.deepEqual({ value: kimField.value, readOnly: kimField.readOnly }, { value: kimName, readOnly: true }, 'a participant writes under its name');
  await everywhere([
    { author: '이영희', text: '호스트 첫 메모' },
    { author: kimName, text: '참여자 메모' },
    { author: '이영희', text: '호스트 둘째 메모' },
  ]);
  await converge(peers);
  console.log(`✔ memos: the host gave its memo name once ("이영희"), ${kim.name} wrote under "${kimName}" (a forced name did not count), same authors everywhere`);
  return kimName;
}

/**
 * Replies, changed texts and removals of memos reach everyone (a memo travels as its place in its
 * paragraph: ids differ between PCs), and a refused memo (over another one) is taken back on that
 * PC alone: the editor keeps working. Starts from the memos of memoAuthorChecks.
 */
async function memoEditChecks(h: Peer, kim: Peer, peers: Peer[], kimName: string): Promise<void> {
  type Memo = { author: string; text: string; reply: boolean };
  const sorted = (l: Memo[]) => JSON.stringify([...l].sort((a, b) => a.text.localeCompare(b.text)));
  const everywhere = (what: string, want: Memo[]) =>
    waitFor(`memos everywhere: ${what}`, async () => {
      for (const p of peers) if (sorted(await p.page.evaluate(() => (window as Any).__rhwpCowork.memos())) !== sorted(want)) return false;
      return true;
    });
  // a button of the margin card of the memo that reads `of`
  const card = async (p: Peer, of: string, label: string) =>
    assert.ok(
      await waitFor(`${p.name}: [${label}] of "${of}"`, () =>
        p.page.evaluate(
          (o: string, l: string) => {
            const c = [...document.querySelectorAll('article.memo-card')].find((x) => x.querySelector('.memo-card-open')?.textContent === o);
            const b = c && [...c.querySelectorAll<HTMLButtonElement>('.memo-card-actions button')].find((x) => x.textContent?.trim() === l);
            b?.click();
            return Boolean(b);
          },
          of,
          label,
        ),
      ),
    );
  /** Fills the open memo editor and sends it; its author field before, and its error when it stays open. */
  const send = async (p: Peer, text: string) => {
    const field = await waitFor(`${p.name}: memo editor`, () =>
      p.page.evaluate(() => {
        const input = [...document.querySelectorAll('form.memo-inline-editor')].at(-1)?.querySelector('input');
        return input ? { value: input.value, readOnly: input.readOnly } : null;
      }),
    );
    await p.page.evaluate((t: string) => {
      const f = [...document.querySelectorAll<HTMLFormElement>('form.memo-inline-editor')].at(-1)!;
      f.querySelector('textarea')!.value = t;
      f.requestSubmit();
    }, text);
    const error = await waitFor(`${p.name}: memo sent or refused`, () =>
      p.page.evaluate(() => {
        const f = document.querySelector('form.memo-inline-editor');
        if (!f) return { text: null };
        const alert = f.querySelector('[role=alert]')?.textContent?.trim();
        return alert ? { text: alert } : null;
      }),
    );
    return { field, error: error.text };
  };
  const before: Memo[] = [
    { author: '이영희', text: '호스트 첫 메모', reply: false },
    { author: '이영희', text: '호스트 둘째 메모', reply: false },
    { author: kimName, text: '참여자 메모', reply: false },
  ];

  // a reply (once refused as a document-wide edit, and the editor stopped)
  await card(kim, '호스트 첫 메모', '댓글');
  const reply = await send(kim, '김의 댓글');
  assert.equal(reply.error, null, `${kim.name}: reply`);
  assert.deepEqual(reply.field, { value: kimName, readOnly: true }, 'a reply is written under the shared name');
  const replied = [...before, { author: kimName, text: '김의 댓글', reply: true }];
  await everywhere('reply', replied);

  // a changed text. The margin shows the memos of the pages in view: the host goes to its own
  // paragraph at the end (the last one is the participant's)
  await focusDoc(h);
  await ctrlKey(h, 'End');
  await h.page.keyboard.press('ArrowUp');
  await waitFor('host: its paragraph is free', () => h.page.evaluate(() => (window as Any).__rhwpCowork.gates.blockReason() === null));
  await card(h, '호스트 둘째 메모', '편집');
  const edit = await send(h, '호스트 둘째 메모 고침');
  assert.equal(edit.error, null, 'host: memo text');
  const edited = replied.map((m) => (m.text === '호스트 둘째 메모' ? { ...m, text: '호스트 둘째 메모 고침' } : m));
  await everywhere('changed text', edited);
  await converge(peers);

  // a memo over another one is refused; the editor takes it back on this PC alone and goes on
  await focusDoc(kim);
  await ctrlKey(kim, 'End');
  await waitFor(`${kim.name}: the last paragraph is free`, () => kim.page.evaluate(() => (window as Any).__rhwpCowork.gates.blockReason() === null));
  assert.ok(await kim.page.evaluate(() => (window as Any).__rhwpCowork.command('insert:memo-here')), `${kim.name}: insert:memo-here`);
  const over = await send(kim, '겹친 메모');
  assert.equal(over.error, '선택한 범위에 이미 메모가 있습니다.', `${kim.name}: a memo over a memo is refused with rhwp's reason`);
  await kim.page.keyboard.press('Escape');
  await waitFor(`${kim.name}: memo editor closed`, () => kim.page.evaluate(() => !document.querySelector('form.memo-inline-editor')));
  await focusDoc(kim);
  await ctrlKey(kim, 'End');
  await kim.page.keyboard.type('Z');
  await waitFor('typing after the refused memo reaches everyone', async () => {
    for (const p of peers) {
      const texts = (await p.page.evaluate(() => (window as Any).__rhwpCowork.documentTexts())) as string[];
      if (!texts.some((t) => t.includes('참여자메모Z'))) return false;
    }
    return true;
  });
  await everywhere('nothing from the refused memo', edited);

  // a removal (right-click on the card, as in Hangul's memo margin)
  await kim.page.evaluate(() => {
    const c = [...document.querySelectorAll('article.memo-card')].find((x) => x.querySelector('.memo-card-open')?.textContent === '참여자 메모')!;
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
  });
  await waitFor(`${kim.name}: [메모 지우기]`, () =>
    kim.page.evaluate(() => {
      const item = [...document.querySelectorAll<HTMLElement>('.context-menu .md-item')].find((x) => x.textContent?.trim() === '메모 지우기');
      item?.click();
      return Boolean(item);
    }),
  );
  await waitFor(`${kim.name}: confirm removal`, () =>
    kim.page.evaluate(() => {
      const dialog = [...document.querySelectorAll('.modal-overlay')].find((o) => o.textContent?.includes('이 메모를 지울까요?'));
      const ok = dialog?.querySelector<HTMLButtonElement>('.dialog-btn-primary');
      ok?.click();
      return Boolean(ok);
    }),
  );
  await everywhere(
    'removal',
    edited.filter((m) => m.text !== '참여자 메모'),
  );
  await converge(peers);
  console.log(`✔ memo edits: ${kim.name} replied, the host changed a text, ${kim.name} removed a memo, same everywhere; a memo over a memo was refused ("${over.error}") and typing went on`);
}

/**
 * Ctrl+] / Ctrl+[ on an empty line (as in Hangul): the empty paragraph itself takes the new font
 * size, so the next line moves down / up at once, for everyone; Ctrl+Z takes back one step.
 */
async function emptyLineFontSizeChecks(h: Peer, peers: Peer[]): Promise<void> {
  const size = (p: Peer, para: number) => p.page.evaluate((n: number) => (window as Any).__rhwpCowork.fontSizeAt(n, 0), para) as Promise<number | null>;
  const top = () => h.page.evaluate(() => (window as Any).__rhwpCowork.caretTop()) as Promise<number | null>;
  const press = async (code: string, n: number) => {
    for (let i = 0; i < n; i++) await ctrlKey(h, code);
  };
  const sizesEverywhere = async (para: number, want: number) =>
    waitFor(`empty line at ${want / 100} pt everywhere`, async () => {
      for (const p of peers) if ((await size(p, para)) !== want) return false;
      return true;
    });
  // no suggestion box here: with one open, ↑ would choose a suggestion instead of moving the caret
  const boxOpen = await h.page.evaluate(() => {
    localStorage.setItem('rc_autocomplete_off', '1');
    return Boolean(document.getElementById('rc-suggest')?.offsetParent);
  });
  if (boxOpen) await h.page.keyboard.press('Escape');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('줄간격 위');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('줄간격 아래');
  await converge(peers);
  const below0 = (await top())!;
  await h.page.keyboard.press('ArrowUp');
  const c = (await caret(h))!;
  assert.equal(c.para, '', `the caret is on the empty line: ${JSON.stringify(c)}`);
  const para = (c.addr as unknown as { para: number }).para;
  const s0 = (await size(h, para))!;
  // larger: the empty paragraph carries the size (not only the next typing), the next line moves down
  await press('BracketRight', 4);
  await sizesEverywhere(para, s0 + 400);
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('End');
  await waitFor('next line lower', async () => ((await top()) ?? 0) > below0);
  const below1 = (await top())!;
  // smaller than at first: the next line moves above where it was
  await h.page.keyboard.press('ArrowUp');
  await press('BracketLeft', 8);
  await sizesEverywhere(para, s0 - 400);
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('End');
  await waitFor('next line higher', async () => ((await top()) ?? Infinity) < below0);
  // one undo step per key
  await h.page.keyboard.press('ArrowUp');
  await ctrlKey(h, 'KeyZ');
  await sizesEverywhere(para, s0 - 300);
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('End');
  // a line with text, no block: each press counts (upstream read the character before the caret again)
  const c2 = (await caret(h))!;
  const line = (c2.addr as unknown as { para: number }).para;
  await press('BracketRight', 2);
  await h.page.keyboard.type('k');
  await press('BracketLeft', 2);
  await h.page.keyboard.type('l'); // back to the line's size, so later steps start as before
  await waitFor('typed after two presses is two points larger', async () => {
    for (const p of peers) {
      const got = await p.page.evaluate((n: number, o: number) => [(window as Any).__rhwpCowork.fontSizeAt(n, o), (window as Any).__rhwpCowork.fontSizeAt(n, o + 1)], line, c2.offset);
      if (JSON.stringify(got) !== JSON.stringify([s0 + 200, s0])) return false;
    }
    return true;
  });
  await converge(peers);
  console.log(`✔ Ctrl+] / Ctrl+[ on an empty line: ${s0 / 100} → ${(s0 + 400) / 100} → ${(s0 - 400) / 100} pt for everyone, the next line moved ${Math.round(below1 - below0)} px down then above its place; Ctrl+Z took back one step; on a line with text two presses made the next typing two points larger`);
  await h.page.evaluate(() => localStorage.removeItem('rc_autocomplete_off'));
}

/**
 * 자간 without a block (user report 2026-12-30): Alt+Shift+W three times counts three steps for the next typing
 * (upstream: one), and Alt+L opens 글자 모양 (upstream: nothing), whose 자간 goes to the next typing too.
 */
async function charSpacingChecks(h: Peer, peers: Peer[]): Promise<void> {
  const everywhere = (what: string, para: number, off: number, want: number[]) =>
    waitFor(what, async () => {
      for (const p of peers) {
        const got = await p.page.evaluate((n: number, o: number, len: number) => Array.from({ length: len }, (_, i) => (window as Any).__rhwpCowork.spacingAt(n, o + i)), para, off, want.length);
        if (JSON.stringify(got) !== JSON.stringify(want)) return false;
      }
      return true;
    });
  await h.page.evaluate(() => localStorage.setItem('rc_autocomplete_off', '1'));
  await h.page.keyboard.press('End');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('ab');
  const c = (await caret(h))!;
  const para = (c.addr as unknown as { para: number }).para;
  const s0 = (await h.page.evaluate((n: number) => (window as Any).__rhwpCowork.spacingAt(n, 0), para)) as number;
  await h.page.keyboard.down('Alt');
  await h.page.keyboard.down('Shift');
  for (let i = 0; i < 3; i++) await h.page.keyboard.press('KeyW');
  await h.page.keyboard.up('Shift');
  await h.page.keyboard.up('Alt');
  await h.page.keyboard.type('c');
  await everywhere('three presses of Alt+Shift+W are three steps', para, 0, [s0, s0, s0 + 3]);
  // Alt+L without a block: the dialog opens with the caret's format; 자간(P) 20, Enter = [설정]
  const field = () => h.page.evaluate(() => (document.activeElement?.closest('.cs-dialog') ? (document.activeElement as HTMLInputElement).value : null));
  await h.page.keyboard.down('Alt');
  await h.page.keyboard.press('KeyL');
  await waitFor('글자 모양 opened without a block', () => h.page.evaluate(() => !!document.activeElement?.closest('.cs-dialog')));
  await h.page.keyboard.press('KeyP');
  await h.page.keyboard.up('Alt');
  assert.equal(await field(), String(s0 + 3), 'the dialog shows the caret\'s 자간');
  await h.page.keyboard.type('20');
  await h.page.keyboard.press('Enter');
  await waitFor('글자 모양 closed', () => h.page.evaluate(() => !document.querySelector('.cs-dialog')));
  await h.page.keyboard.type('d');
  await everywhere('자간 from the dialog goes to the next typing', para, 0, [s0, s0, s0 + 3, 20]);
  // 장평: Alt+Shift+K three times without a block
  const r0 = (await h.page.evaluate((n: number) => (window as Any).__rhwpCowork.ratioAt(n, 0), para)) as number;
  await h.page.keyboard.down('Alt');
  await h.page.keyboard.down('Shift');
  for (let i = 0; i < 3; i++) await h.page.keyboard.press('KeyK');
  await h.page.keyboard.up('Shift');
  await h.page.keyboard.up('Alt');
  await h.page.keyboard.type('e');
  await waitFor('three presses of Alt+Shift+K are three steps', async () => {
    for (const p of peers) {
      const got = await p.page.evaluate((n: number) => [(window as Any).__rhwpCowork.ratioAt(n, 3), (window as Any).__rhwpCowork.ratioAt(n, 4)], para);
      if (JSON.stringify(got) !== JSON.stringify([r0, r0 + 3])) return false;
    }
    return true;
  });
  await converge(peers);
  console.log(`✔ 자간 without a block: Alt+Shift+W ×3 typed at ${s0 + 3} % (line at ${s0} %), Alt+L opened 글자 모양 and its 자간 20 went to the next typing, for everyone; 장평 Alt+Shift+K ×3 typed at ${r0 + 3} %`);
  await h.page.evaluate(() => localStorage.removeItem('rc_autocomplete_off'));
}

/**
 * 편집 용지 (F7) 새 구역으로 (user report 2026-12-23): a landscape section from the caret's paragraph on, for
 * everyone, authorship moved along with its paragraphs; F7 there opens that section; Ctrl+Z joins them again.
 */
async function sectionChecks(h: Peer, peers: Peer[]): Promise<void> {
  type Entry = { addr: { sec: number; path: Array<{ para: number; ctrl: number; cell: number }>; para: number }; runs: unknown[] };
  const pages = (p: Peer) => p.page.evaluate(() => (window as Any).__rhwpCowork.pages()) as Promise<Array<{ sec: number; w: number; h: number }>>;
  const key = (list: Entry[]) => list.map((e) => JSON.stringify(e)).sort().join('\n');
  const runsOf = async (p: Peer) => (await state(p)).runs as Entry[];
  const dialogOpen = () => h.page.evaluate(() => Boolean(document.querySelector('.modal-overlay input[name="orient"]')));
  // the start of the first paragraph after the first one that nobody else's caret holds (a held one is read-only here)
  await focusDoc(h);
  let c: Awaited<ReturnType<typeof caret>> = null;
  for (let i = 0; i < 12 && !(c && c.addr.path.length === 0 && c.offset === 0); i++) {
    await h.page.keyboard.press('ArrowDown');
    await h.page.keyboard.press('Home');
    c = await waitFor('caret paragraph free', () => caret(h), 1500).catch(() => null);
  }
  assert.ok(c, 'a free paragraph');
  const first = (c.addr as unknown as { para: number }).para;
  assert.ok(c.addr.path.length === 0 && c.offset === 0 && first > 0, `caret at the start of a body paragraph: ${JSON.stringify(c)}`);
  await converge(peers);
  const before = await pages(h);
  assert.ok(before.every((pg) => pg.sec === 0 && pg.w < pg.h), `one portrait section: ${JSON.stringify(before)}`);
  const runs0 = await runsOf(h);
  const topOf = (e: Entry) => (e.addr.path.length ? e.addr.path[0]!.para : e.addr.para);
  assert.ok(runs0.some((e) => e.addr.sec === 0 && topOf(e) >= first), 'authorship after the cut to follow');
  // the paragraphs from the caret's on (and what is nested in them) become section 1
  const moved = runs0.map((e) => {
    if (e.addr.sec !== 0 || topOf(e) < first) return e;
    const path = e.addr.path.map((s, i) => (i === 0 ? { ...s, para: s.para - first } : s));
    return { addr: { sec: 1, path, para: e.addr.path.length ? e.addr.para : e.addr.para - first }, runs: e.runs };
  });
  await h.page.keyboard.press('F7');
  await waitFor('편집 용지', dialogOpen);
  await h.page.evaluate(() => {
    const card = document.querySelector('.modal-overlay input[name="orient"][value="true"]')!.closest('label') as HTMLElement;
    card.click();
    const scope = [...document.querySelectorAll<HTMLSelectElement>('.modal-overlay select')].find((x) => [...x.options].some((o) => o.value === 'new-section'))!;
    scope.value = 'new-section';
    (document.querySelector('.modal-overlay .dialog-btn-primary') as HTMLElement).click();
  });
  await waitFor('a landscape section everywhere', async () => {
    for (const p of peers) {
      const pg = await pages(p);
      if (!pg.some((x) => x.sec === 1) || !pg.every((x) => (x.sec === 0 ? x.w < x.h : x.sec === 1 && x.w > x.h))) return false;
    }
    return true;
  });
  await converge(peers);
  const after = await pages(h);
  for (const p of peers) assert.deepEqual(await pages(p), after, `${p.name}: same pages`);
  for (const p of peers) assert.equal(key(await runsOf(p)), key(moved), `${p.name}: authorship moved with its paragraphs`);
  // F7 in the new section opens it (rhwp's F7 always opened the first section)
  assert.equal(((await caret(h))!.addr as unknown as { sec: number }).sec, 1, 'the caret is in the new section');
  await h.page.keyboard.press('F7');
  await waitFor('편집 용지 again', dialogOpen);
  const shown = await h.page.evaluate(() => ({
    landscape: (document.querySelector('.modal-overlay input[name="orient"][value="true"]') as HTMLInputElement).checked,
    scope: [...document.querySelectorAll<HTMLSelectElement>('.modal-overlay select')].find((x) => [...x.options].some((o) => o.value === 'new-section'))?.value,
  }));
  assert.deepEqual(shown, { landscape: true, scope: 'section' }, 'F7 opens the caret\'s section');
  await h.page.keyboard.press('Escape');
  await waitFor('dialog closed', async () => !(await dialogOpen()));
  // one undo step joins the sections again, authorship back where it was
  await ctrlKey(h, 'KeyZ');
  await waitFor('one portrait section again everywhere', async () => {
    for (const p of peers) if (JSON.stringify(await pages(p)) !== JSON.stringify(before)) return false;
    return true;
  });
  await converge(peers);
  for (const p of peers) assert.equal(key(await runsOf(p)), key(runs0), `${p.name}: authorship back after undo`);
  await ctrlKey(h, 'End'); // the next steps type at the end of the document
  console.log(`✔ 편집 용지 새 구역으로: ${after.filter((x) => x.sec === 1).length} landscape page(s) after paragraph ${first} on ${peers.length} clients, authorship moved along; F7 there opened that section; Ctrl+Z joined them again`);
}

/**
 * No model: the host PC's word dictionary (docs/autocomplete.md 9) learns what is typed and
 * completes a word it has seen, after the document's own phrase (15), marked as a dictionary
 * suggestion; Tab puts it in for everyone.
 */
async function dictionaryChecks(h: Peer, peers: Peer[]): Promise<void> {
  await h.page.evaluate(() => (window as Any).__rhwpCowork.useDummyAutocomplete(false));
  await waitFor('dictionary offered', () => h.page.evaluate(() => (window as Any).__rhwpCowork.session.autocompleteSource === 'local'));
  await h.page.keyboard.press('Enter');
  // each pause is a request; the host learns the words finished since the previous one
  for (const piece of ['분기 실적을 ', '보고드립니다. ', '주간 실적을 ', '보고드립니다. ']) {
    const before = (await ac(h)).stats.requests;
    await h.page.keyboard.type(piece);
    await waitFor('request after the pause', async () => (await ac(h)).stats.requests > before);
    await sleep(200);
  }
  await h.page.keyboard.type('월간 실적을 보고드');
  // "실적을 보고드" was followed twice by "립니다." in this paragraph: that phrase first, then the dictionary's word
  const lines = () => h.page.evaluate(() => [...(window as Any).__rhwpCowork.autocomplete.suggestions] as string[]);
  await waitFor('phrase and dictionary suggestion', async () => (await lines()).length === 2);
  assert.deepEqual(await lines(), ['립니다.', '립니다']);
  const hint = await h.page.evaluate(() => document.querySelector('#rc-suggest .rc-suggest-hint')?.textContent ?? '');
  assert.ok(hint.startsWith('단어 추천'), `marked as a dictionary suggestion: ${hint}`);
  const ms = await h.page.evaluate(() => {
    const t0 = performance.now();
    (window as Any).__rhwpCowork.phrases('월간 실적을 보고드');
    return Math.round(performance.now() - t0);
  });
  await h.page.keyboard.press('Tab');
  await waitFor('dictionary suggestion everywhere', async () => (await converge(peers)).includes('월간 실적을 보고드립니다.'));
  console.log(`✔ autocomplete without a model: the document's phrase and the host PC's word dictionary completed a typed word for everyone (phrase lookup ${ms} ms)`);
}

/**
 * Turn LLM suggestions on in the share panel (0.9.3): the warning comes as a confirm() and is accepted.
 * Clicked from the page (not the mouse), so the editor keeps its caret. Returns the warning text.
 */
async function turnLlmOn(p: Peer): Promise<string> {
  let warning = '';
  p.page.once('dialog', (d: Any) => {
    warning = String(d.message());
    void d.accept();
  });
  await p.page.evaluate(() => {
    // a closed panel keeps its last body hidden (not rebuilt): open it first
    const closed = (document.querySelector('.rc-panel-body') as HTMLElement).hidden;
    if (closed) (document.querySelector('.rc-chip') as HTMLElement).click();
    (document.querySelector('.rc-llm') as HTMLInputElement).click();
    if (closed) (document.querySelector('.rc-chip') as HTMLElement).click(); // close it again
  });
  await waitFor('LLM suggestions on', () => p.page.evaluate(() => (window as Any).__rhwpCowork.session.llmOn));
  return warning;
}

/** Autocomplete the real way: the host's editor asks its hub, which asks the relay's model. */
async function autocompleteThroughRelay(h: Peer, peers: Peer[], model: Awaited<ReturnType<typeof fakeModel>>): Promise<void> {
  await h.page.evaluate(() => (window as Any).__rhwpCowork.useDummyAutocomplete(false));
  await waitFor('model offered', () => h.page.evaluate(() => (window as Any).__rhwpCowork.session.autocompleteSource === 'model'));
  // LLM suggestions are off at the start of every session: requests go to the hub, never to the model server
  const modelBefore = model.seen.requests;
  await h.page.keyboard.press('Enter');
  const reqBefore = (await ac(h)).stats.requests;
  await h.page.keyboard.type('모델 끔 시험');
  await waitFor('a request while LLM suggestions are off', async () => (await ac(h)).stats.requests > reqBefore);
  await sleep(800);
  assert.equal(model.seen.requests, modelBefore, 'the model server is not asked while LLM suggestions are off');
  await h.page.keyboard.press('Escape');
  const warning = await turnLlmOn(h);
  assert.ok(warning.includes('LLM 서버') && warning.includes('암호화') && warning.includes('원내 AI 학습') && !warning.includes('기록') && !warning.includes('보안 문서'), `the warning: ${warning}`);
  console.log('✔ LLM suggestions: off at the start (the model server is not asked), turned on after the warning');
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('모델 연동 시험');
  await waitFor('model suggestion', async () => (await ac(h)).suggestion.endsWith('보고함.'));
  assert.equal((await ac(h)).suggestion, ' 확인 결과를 보고함.', 'the repeated word is cut');
  await h.page.keyboard.press('Tab');
  await waitFor('model suggestion everywhere', async () => (await converge(peers)).includes('모델 연동 시험 확인 결과를 보고함.'));
  assert.equal(model.seen.auth, 'Bearer e2e-key', 'the relay sends the key to the model server');
  console.log(`✔ autocomplete through the relay's model server (${model.seen.requests} request(s))`);

  // 0.8.4: the model gives two different suggestions; the host's word dictionary fills the third, marked
  await h.page.keyboard.press('Enter');
  for (const piece of ['분기 실적을 ', '보고드립니다. ', '주간 실적을 ', '보고드립니다. ']) {
    const before = (await ac(h)).stats.requests;
    await h.page.keyboard.type(piece);
    await waitFor('request after the pause', async () => (await ac(h)).stats.requests > before);
    await sleep(200);
  }
  await h.page.keyboard.type('월간 실적을 보고드');
  const filled = await waitFor('three lines, the last from the dictionary', async () => {
    const l = (await h.page.evaluate(() => [...document.querySelectorAll('#rc-suggest .rc-suggest-text')].map((e) => [e.textContent, e.classList.contains('rc-suggest-word')]))) as Array<[string, boolean]>;
    return l.length === 3 ? l : false;
  });
  assert.deepEqual(filled, [[' 확인 결과를 보고함.', false], [' 추가 의견을 드림.', false], ['립니다', true]]);
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('Tab');
  await waitFor('the dictionary line put in everywhere', async () => (await converge(peers)).includes('월간 실적을 보고드립니다'));
  console.log('✔ autocomplete: two model suggestions, the third filled from the host PC dictionary (marked), Tab put it in');
}

/**
 * The training record (docs/autocomplete.md 10): on by default, an accepted and a
 * dismissed suggestion become rows in the relay's file, with what was shown.
 */
async function trainingThroughRelay(h: Peer, peers: Peer[], train: TrainStore): Promise<void> {
  const rows = () => {
    train.flush();
    const db = new DatabaseSync(train.path, { readOnly: true });
    try {
      return db.prepare('SELECT outcome, shown, kept, prefix, rank, candidates FROM v_events ORDER BY id').all() as Array<{ outcome: string; shown: string; kept: number | null; prefix: string; rank: number | null; candidates: string | null }>;
    } finally {
      db.close();
    }
  };
  // on by default: earlier suggestion steps may already have left rows, so look only at this step's paragraphs
  const mine = (end: string) => rows().filter((r) => r.prefix.endsWith(end));
  await waitFor('recording offered', () => h.page.evaluate(() => (window as Any).__rhwpCowork.session.trainOffered));
  await waitFor('recording on everywhere by default', async () => {
    for (const p of peers) if (!(await p.page.evaluate(() => (window as Any).__rhwpCowork.session.trainRecording))) return false;
    return true;
  });
  await h.page.keyboard.press('Enter');
  await h.page.keyboard.type('학습 기록 시험');
  await waitFor('suggestion to accept', async () => (await ac(h)).suggestion.endsWith('보고함.'));
  const hint = await h.page.evaluate(() => document.querySelector('#rc-suggest .rc-suggest-hint')?.textContent ?? '');
  assert.ok(hint.endsWith('기록 중'), `the box says it is recorded: ${hint}`);
  await h.page.keyboard.press('Tab');
  await h.page.keyboard.press('Enter'); // leaving the paragraph ends the watch: the feedback goes out
  await waitFor('accepted row', () => mine('학습 기록 시험').some((r) => r.outcome === 'accepted'));
  await h.page.keyboard.type('버림 시험');
  await waitFor('suggestion to dismiss', async () => (await ac(h)).suggestion.endsWith('보고함.'));
  await h.page.keyboard.press('Escape');
  await h.page.keyboard.press('Enter');
  await waitFor('dismissed row', () => mine('버림 시험').some((r) => r.outcome === 'dismissed'));
  const acc = mine('학습 기록 시험').find((x) => x.outcome === 'accepted')!;
  assert.equal(acc.shown, ' 확인 결과를 보고함.');
  assert.equal(acc.kept, 1, 'the accepted text was still there');
  assert.equal(acc.rank, 0, 'the top one of the two');
  assert.deepEqual(JSON.parse(acc.candidates ?? '[]'), [' 확인 결과를 보고함.', ' 추가 의견을 드림.']);
  // the second suggestion chosen with ↓: its rank is recorded
  await h.page.keyboard.type('순위 시험');
  await waitFor('two model suggestions', async () => (await h.page.evaluate(() => (window as Any).__rhwpCowork.autocomplete.suggestions.length)) === 2);
  await h.page.keyboard.press('ArrowDown');
  await h.page.keyboard.press('Tab');
  await h.page.keyboard.press('Enter');
  await waitFor('ranked row', () => mine('순위 시험').some((r) => r.outcome === 'accepted'));
  const second = mine('순위 시험').find((x) => x.outcome === 'accepted')!;
  assert.equal(second.shown, ' 추가 의견을 드림.');
  assert.equal(second.rank, 1);
  // the host turns it off: the box no longer says so and nothing more is written
  await h.page.evaluate(() => (window as Any).__rhwpCowork.session.setTrainConsent(false));
  await waitFor('recording off everywhere', async () => {
    for (const p of peers) if (await p.page.evaluate(() => (window as Any).__rhwpCowork.session.trainRecording)) return false;
    return true;
  });
  await h.page.keyboard.type('끈 뒤 시험');
  await waitFor('suggestion while off', async () => (await ac(h)).suggestion.endsWith('보고함.'));
  const offHint = await h.page.evaluate(() => document.querySelector('#rc-suggest .rc-suggest-hint')?.textContent ?? '');
  assert.ok(!offHint.includes('기록 중'), `the box does not say it is recorded: ${offHint}`);
  await h.page.keyboard.press('Tab');
  await h.page.keyboard.press('Enter');
  await sleep(1500); // past the relay's 1 s write batch
  assert.equal(mine('끈 뒤 시험').length, 0, 'nothing recorded after the host turned it off');
  await converge(peers);
  console.log(`✔ training record: on by default, accepted (top and second of two, with their rank) and dismissed suggestions became rows on the relay; none after the host turned it off`);
  // LLM suggestions turned on while nothing is recorded go off again when the host turns recording on (0.9.3)
  await h.page.evaluate(() => (window as Any).__rhwpCowork.session.setLlmOn(false));
  const offWarning = await turnLlmOn(h);
  assert.ok(!offWarning.includes('기록'), `the warning says nothing about recording (user decision 2026-12-19): ${offWarning}`);
  await h.page.evaluate(() => (window as Any).__rhwpCowork.session.setTrainConsent(true));
  await waitFor('LLM suggestions off again', () => h.page.evaluate(() => !(window as Any).__rhwpCowork.session.llmOn));
  await waitFor('told why', () =>
    h.page.evaluate(() => [...document.querySelectorAll('.rc-toast')].some((t) => (t.textContent ?? '').includes('학습용 기록이 켜져 LLM 추천을 껐습니다'))),
  );
  console.log('✔ LLM suggestions turned on while recording was off went off again when the host turned recording on');
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-e2e-'));
  const docPath = join(root, values.blank ? '공동문서.hwpx' : '공동문서.hwp');
  if (!values.blank) copyFileSync(values.doc!, docPath);
  const host = await startHost({
    ...(values.blank ? { blank: { template: new Uint8Array(readFileSync(join(repo, 'vendor/rhwp/saved/blank2010.hwp'))), savePath: docPath } } : { docPath }),
    sessionsRoot: join(root, 'sessions'),
    editorDir: join(repo, 'packages/client/dist'),
    joinDir: join(repo, 'packages/join-page'),
    port: 0,
    bind: '127.0.0.1',
    hostName: '호스트',
    lanAddress: '127.0.0.1',
    hub: { compactAfterMs: 2_000 },
    appVersion: '0.7.1',
    local: LocalSuggest.open(':memory:'),
    approval: true,
  });
  const base = `http://127.0.0.1:${host.port}`;
  let relay: RelayServer | null = null;
  let model: Awaited<ReturnType<typeof fakeModel>> | null = null;
  let train: TrainStore | null = null;
  /** Where 김민수 and 박지훈 join: the relay's room (http://relay:port/s/<room>) with --relay, else the host. */
  let viaBase = base;
  if (values.relay) {
    const relayPort = 17800 + Math.floor(Math.random() * 1000) * 3;
    model = await fakeModel();
    const llm = new LlmGateway({ url: model.url, key: 'e2e-key' }, ((url, init) => fetch(url, init)) as LlmFetch, (_level, line) => console.log(`  [relay] ${line}`));
    await llm.check();
    train = TrainStore.open(join(root, 'train.sqlite'));
    relay = new RelayServer({
      llm,
      train,
      port: relayPort,
      bind: '127.0.0.1',
      app: '0.7.1',
      roots: { edit: join(repo, 'packages/client/dist'), join: join(repo, 'packages/join-page') },
      log: (line) => console.log(`  [relay] ${line}`),
    });
    await relay.start();
    host.relay.connect(`127.0.0.1:${relayPort}`);
    const st = await waitFor('relay connected', async () => {
      const r = host.relay.state() as { status: string; port?: number; room?: string; url?: string };
      return r.status === 'connected' ? r : null;
    });
    assert.equal(st.port, relayPort, 'sessions share the registration port (0.9.0)');
    assert.match(st.url ?? '', new RegExp(`^http://127\\.0\\.0\\.1:${relayPort}/s/[0-9a-f]{12}/j/[\\w-]+#k=`));
    viaBase = `http://127.0.0.1:${st.port}/s/${st.room}`;
    console.log(`✔ host registered on the relay (room ${st.room} on port ${st.port})`);
  }
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: !values.headful,
    args: ['--no-sandbox', '--lang=ko-KR'],
  });
  const peers: Peer[] = [];
  let failed = false;
  try {
    const h = await open(browser, host.hostUrl.replace(/^http:\/\/[^/]+/, base), '호스트');
    peers.push(h);
    await ready(h);
    console.log('✔ host editor loaded the shared document');

    // entry approval (on): 김민수 waits without the document until the host presses [승인] in the panel
    const kim = await joinPeer(browser, host, viaBase, '김민수');
    peers.push(kim);
    await waitFor('waiting banner', () => kim.page.evaluate(() => document.getElementById('rc-banner')?.textContent?.includes('승인을 기다리는') === true));
    await waitFor('request in the host panel', () => h.page.evaluate(() => document.querySelector('.rc-entry li')?.textContent?.includes('김민수') === true));
    assert.equal(await kim.page.evaluate(() => (window as Any).__rhwpCowork.session.doc ?? null), null, 'nothing of the document before approval');
    await h.page.click('.rc-entry button.rc-primary');
    await ready(kim);
    await waitFor('request list cleared', () => h.page.evaluate(() => !document.querySelector('.rc-entry')));
    const lee = await joinPeer(browser, host, base, '이영희');
    const leeId = await waitFor('lee asks', async () => host.hub.entryRequests().find((e) => e.name === '이영희')?.id);
    assert.ok(host.hub.approve(leeId));
    peers.push(lee);
    await ready(lee);
    console.log('✔ two participants joined after the host approved them');

    // the invite link as a QR code (share panel [QR] next to the link), closed with Esc
    await h.page.evaluate(() => ([...document.querySelectorAll('.rc-host .rc-row button')].find((b) => b.textContent === 'QR') as HTMLElement).click());
    const qr = await waitFor('QR dialog', () =>
      h.page.evaluate(() => {
        const d = document.getElementById('rc-qr');
        const c = d?.querySelector('canvas');
        return d && c ? { link: d.querySelector('.rc-qr-link')?.textContent ?? '', width: c.width } : null;
      }),
    );
    assert.match(qr.link, /\/j\/[\w-]+#k=[\w-]{43}$/, 'the QR code carries the invite link with its key');
    assert.ok(qr.width >= 150, `QR canvas ${qr.width}px`);
    await h.page.keyboard.press('Escape');
    await waitFor('QR dialog closed', () => h.page.evaluate(() => !document.getElementById('rc-qr')));
    console.log('✔ invite link shown as a QR code');

    // zoom buttons next to the [공동편집] chip: + and - step the view zoom, the percentage goes back to 100 %
    const zoomPct = () => h.page.evaluate(() => document.querySelector('#rc-zoom .rc-zoom-pct')?.textContent ?? '');
    const z0 = await zoomPct();
    assert.match(z0, /^\d+%$/, `zoom shown: ${z0}`);
    await h.page.click('#rc-zoom .rc-zoom-btn[aria-label="확대"]');
    const z1 = await waitFor('zoomed in', async () => {
      const z = parseInt(await zoomPct(), 10);
      return z > parseInt(z0, 10) ? z : false;
    });
    await h.page.click('#rc-zoom .rc-zoom-pct');
    await waitFor('back to 100 %', async () => (await zoomPct()) === '100%');
    await h.page.click('#rc-zoom .rc-zoom-btn[aria-label="축소"]');
    await waitFor('zoomed out', async () => parseInt(await zoomPct(), 10) < 100);
    assert.ok(await h.page.evaluate(() => document.activeElement?.closest('#rc-zoom') == null), 'the buttons do not take the focus');
    const zr = await h.page.evaluate(() => {
      const a = document.getElementById('rc-zoom')!.getBoundingClientRect();
      const b = document.querySelector('.rc-chip')!.getBoundingClientRect();
      return { gap: b.left - a.right, dy: Math.abs(a.bottom - b.bottom) };
    });
    assert.ok(zr.gap >= 0 && zr.gap <= 16 && zr.dy <= 2, `zoom control left of the chip: ${JSON.stringify(zr)}`);
    console.log(`✔ zoom buttons: ${z0} → ${z1}% → 100% → smaller, left of the [공동편집] chip`);

    // Ctrl+F10 opens 문자표 as in Hangul (rhwp: Alt+F10), and the menu shows Hangul's key
    assert.equal(
      await h.page.evaluate(() => document.querySelector('.md-item[data-cmd="insert:symbols"] .md-shortcut')?.textContent ?? ''),
      'Ctrl+F10',
      'menu label of 문자표',
    );
    await focusDoc(h);
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('F10');
    await h.page.keyboard.up('Control');
    await waitFor('문자표 opened by Ctrl+F10', () => h.page.evaluate(() => !!document.querySelector('.sym-dialog')));
    await h.page.click('.sym-dialog .dialog-close');
    await waitFor('문자표 closed', () => h.page.evaluate(() => !document.querySelector('.sym-dialog')));
    console.log('✔ Ctrl+F10 opens 문자표 (menu shows Ctrl+F10)');

    // Hangul: block, Alt+L (글자 모양), then Alt+H with Alt still held toggles 위 첨자 in the dialog
    await focusDoc(h);
    await h.page.keyboard.press('Home');
    await h.page.keyboard.down('Shift');
    await h.page.keyboard.press('End');
    await h.page.keyboard.up('Shift');
    const supOn = () =>
      h.page.evaluate(() => {
        const b = [...document.querySelectorAll<HTMLButtonElement>('.cs-dialog .cs-icon-btn')].find((x) => x.title === '위 첨자');
        return b ? b.classList.contains('active') : null;
      });
    await h.page.keyboard.down('Alt');
    await h.page.keyboard.press('KeyL');
    await waitFor('글자 모양 opened by Alt+L', async () => (await supOn()) !== null);
    const sup0 = await supOn();
    await h.page.keyboard.press('KeyH');
    const sup1 = await supOn();
    await h.page.keyboard.press('KeyH');
    const sup2 = await supOn();
    // rhwp moves the focus into the dialog (기준 크기) 50 ms after opening it; Alt+P then goes to 자간(P)
    await waitFor('focus in 글자 모양', () => h.page.evaluate(() => !!document.activeElement?.closest('.cs-dialog')));
    await h.page.keyboard.press('KeyP');
    await h.page.keyboard.up('Alt');
    assert.ok(sup1 === !sup0 && sup2 === sup0, `Alt+H toggles 위 첨자: ${sup0} → ${sup1} → ${sup2}`);
    const focused = await h.page.evaluate(() => {
      const a = document.activeElement as HTMLInputElement | null;
      let label = a?.previousElementSibling;
      while (label && !label.classList.contains('dialog-label')) label = label.previousElementSibling;
      return { label: label?.textContent ?? '', selected: a ? a.selectionStart === 0 && a.selectionEnd === a.value.length : false };
    });
    assert.equal(focused.label, '자간(P):', 'Alt+P focuses 자간');
    // Hangul: Enter in a field = [설정] (rhwp's 글자 모양 has no Enter at all)
    await h.page.keyboard.press('Enter');
    await waitFor('글자 모양 closed by Enter', () => h.page.evaluate(() => !document.querySelector('.cs-dialog')));
    console.log(`✔ Alt+L, then Alt+H toggles 위 첨자 (${sup0} → ${sup1} → ${sup2}), Alt+P focuses 자간 and Enter closes 글자 모양`);

    // the key left the address bar; a tab with the cookie but without the key (or with another key)
    // is refused and does not take over the real participant's connection
    assert.equal(await kim.page.evaluate(() => location.hash), '', 'key removed from the address bar');
    let refusal = await stolenTab(lee, `${base}/edit/`);
    assert.match(refusal, /보안 키가 없습니다/);
    refusal = await stolenTab(lee, `${base}/edit/#k=${host.auth.hostKey}`);
    assert.match(refusal, /보안 키가 맞지 않아/);
    await sleep(500);
    assert.ok((await state(lee)).online, 'the real participant stays online');
    assert.ok(host.hub.isConnected((await state(lee)).you), 'the host still sees the real participant');
    console.log('✔ connection encrypted with the link key; cookie without the key is refused');

    // approved names are fixed while approval is on (unit tests); the rest of the run lets people straight in
    host.hub.setApproval(false);

    // 김민수 changes name and colour in the panel: everyone sees it, and it is kept for next time
    await kim.page.click('.rc-chip');
    await kim.page.click('.rc-me');
    await kim.page.waitForSelector('.rc-profile .rc-name');
    await kim.page.evaluate(() => ((document.querySelector('.rc-profile .rc-name') as HTMLInputElement).value = ''));
    await kim.page.type('.rc-profile .rc-name', '김팀장');
    const picked = await kim.page.evaluate(() => {
      const b = [...document.querySelectorAll<HTMLButtonElement>('.rc-profile .rc-swatch')].find((x) => !x.disabled && !x.classList.contains('rc-on'))!;
      b.click();
      return b.dataset.color!;
    });
    await kim.page.click('.rc-profile .rc-primary');
    const kimId = (await state(kim)).you;
    await waitFor('new name and colour everywhere', async () => {
      const seen = await Promise.all(
        [h, lee, kim].map((p) => p.page.evaluate((id: string) => (window as Any).__rhwpCowork.session.users.find((u: Any) => u.id === id), kimId)),
      );
      return seen.every((u: Any) => u?.name === '김팀장' && u?.color === picked);
    });
    // a colour mixed in the colour picker (not in the palette)
    const mixed = '#3a7bd5';
    // the panel body is rebuilt on every users message: click inside the page
    await waitFor('profile box again', () =>
      kim.page.evaluate(() => {
        (document.querySelector('.rc-me') as HTMLElement | null)?.click();
        return Boolean(document.querySelector('.rc-profile .rc-mixer'));
      }),
    );
    await kim.page.evaluate((c: string) => {
      const m = document.querySelector('.rc-profile .rc-mixer') as HTMLInputElement;
      m.value = c;
      m.dispatchEvent(new Event('input', { bubbles: true }));
    }, mixed);
    await kim.page.click('.rc-profile .rc-primary');
    await waitFor('mixed colour everywhere', async () => {
      const u = await lee.page.evaluate((id: string) => (window as Any).__rhwpCowork.session.users.find((x: Any) => x.id === id), kimId);
      return u?.color === mixed;
    });
    await kim.page.click('.rc-chip');
    const kept = await kim.page.evaluate(() => [localStorage.getItem('rhwp-cowork-name'), localStorage.getItem('rhwp-cowork-color')]);
    assert.deepEqual(kept, ['김팀장', mixed]);
    const rejoin = await kim.page.browserContext().newPage();
    await rejoin.goto(host.inviteUrl().replace(/^http:\/\/[^/]+/, viaBase), { waitUntil: 'domcontentloaded' });
    await rejoin.waitForSelector('#form:not(.hidden)');
    await waitFor('saved name filled in', () => rejoin.evaluate(() => (document.getElementById('name') as HTMLInputElement).value === '김팀장'));
    await rejoin.close();
    console.log('✔ name and colour (palette and colour picker) changed in the panel, shown to everyone and kept for the next join');

    // host writes three paragraphs
    await focusDoc(h);
    await h.page.keyboard.type('first');
    await h.page.keyboard.press('Enter');
    await h.page.keyboard.type('second');
    await h.page.keyboard.press('Enter');
    await h.page.keyboard.type('third');
    let text = await converge(peers);
    assert.match(text, /first[\s\S]*second[\s\S]*third/);
    console.log('✔ host typing reached everyone:', JSON.stringify(text));

    // concurrent typing in different paragraphs
    await focusDoc(kim); // paragraph 0
    await focusDoc(lee);
    await lee.page.keyboard.press('ArrowDown'); // paragraph 1
    await lee.page.keyboard.press('End');
    await sleep(300); // caret locks
    await Promise.all([kim.page.keyboard.type('K-'), lee.page.keyboard.type('-L'), h.page.keyboard.type('!')]);
    text = await converge(peers);
    assert.match(text, /K-first[\s\S]*second-L[\s\S]*third!/);
    console.log('✔ concurrent edits converged:', JSON.stringify(text));

    // paragraph lock: lee cannot type into kim's paragraph
    const sKim = await state(kim);
    await waitFor('kim holds paragraph 0', async () => (await state(lee)).locks.some((l: Any) => l.owner === sKim.you && l.t === 'para' && l.para === 0));
    await focusDoc(lee); // paragraph 0, locked by kim
    await sleep(300);
    await lee.page.keyboard.type('XX');
    await sleep(500);
    text = await converge(peers);
    assert.ok(!text.includes('XX'), 'typing in a locked paragraph is blocked');
    console.log('✔ paragraph lock blocks other users');

    // a new paragraph by kim shifts lee's and host's paragraphs without a reload
    await kim.page.keyboard.press('Enter');
    await kim.page.keyboard.type('kim-new');
    text = await converge(peers);
    assert.match(text, /K-[\s\S]*kim-new[\s\S]*second-L/);
    console.log('✔ structure change applied in place:', JSON.stringify(text));

    // authorship: kim's characters are attributed to kim everywhere
    const runs = (await state(lee)).runs as Array<{ runs: Array<{ author: string }> }>;
    assert.ok(runs.some((e) => e.runs.some((r) => r.author === sKim.you)), 'kim has highlighted runs');
    console.log('✔ authorship layer shared');

    // change strip next to the scroll bar: a tick for kim's paragraphs, hidden with the highlights
    const marks = () => lee.page.evaluate(() => [...document.querySelectorAll('#rc-change-strip .rc-change-mark')].map((d) => (d as HTMLElement).title));
    const kimName = await lee.page.evaluate((id: string) => (window as Any).__rhwpCowork.session.userName(id), sKim.you);
    await waitFor('change strip ticks', async () => {
      const m = await marks();
      return m.some((t) => t.startsWith('바뀐 곳:') && t.includes(kimName)) ? m : false;
    });
    const labels = await lee.page.evaluate(() => [...document.querySelectorAll('#rc-change-strip .rc-change-name')].map((d) => d.textContent ?? ''));
    assert.ok(labels.some((t) => t.startsWith(kimName)), `the strip names the latest author: ${JSON.stringify(labels)}`);
    await lee.page.evaluate(() => (window as Any).__rhwpCowork.highlights.setEnabled(false));
    await waitFor('strip hidden', async () => (await marks()).length === 0);
    await lee.page.evaluate(() => (window as Any).__rhwpCowork.highlights.setEnabled(true));
    await waitFor('strip back', async () => (await marks()).length > 0);
    console.log('✔ change strip marks edited paragraphs next to the scroll bar');

    // steady typing (100 keys, 10 per second) goes out in a few batches, sent when the typing pauses
    const batches = () => kim.page.evaluate(() => Number((window as Any).__rhwpCowork.session.sync.counter));
    const before = await batches();
    const metrics = () => kim.page.evaluate(() => (window as Any).__rhwpCowork.canvasMetricStats() as { run: number; skipped: number });
    const m0 = await metrics();
    const burst = '0123456789'.repeat(10);
    await kim.page.keyboard.type(burst, { delay: 100 });
    const typedAt = Date.now();
    await waitFor('lee sees the burst', async () => (await state(lee)).digest.includes(burst), 10_000);
    const seenAfter = Date.now() - typedAt;
    const sent = (await batches()) - before;
    text = await converge(peers);
    assert.ok(sent <= 33, `typing is held back until it pauses: ${sent} batches for 100 keys`);
    // rhwp's whole-document canvas metric pass runs once the typing pauses, not after every key
    const m1 = await waitFor('metric pass after the pause', async () => {
      const m = await metrics();
      return m.run > m0.run ? m : false;
    });
    assert.ok(m1.skipped - m0.skipped >= 50 && m1.run - m0.run <= 25, `metric passes while typing: ${JSON.stringify({ run: m1.run - m0.run, skipped: m1.skipped - m0.skipped })}`);
    console.log(`✔ 100 keys typed at 10/s went out in ${sent} batches; others saw the end ${seenAfter} ms after the last key; canvas metric passes ${m1.run - m0.run} (skipped ${m1.skipped - m0.skipped})`);

    // newcomer replays the log (or the compacted base) and matches
    const park = await joinPeer(browser, host, viaBase, '박지훈');
    peers.push(park);
    await ready(park);
    assert.equal(await converge(peers), text);
    console.log('✔ late joiner matches');

    // range delete across paragraphs (range lock, fragment handles) and its undo (document lock)
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('End');
    await h.page.keyboard.up('Control');
    for (const w of ['alpha', 'beta', 'gamma']) {
      await h.page.keyboard.press('Enter');
      await h.page.keyboard.type(w);
    }
    text = await converge(peers);
    assert.match(text, /third![\s\S]*alpha[\s\S]*beta[\s\S]*gamma/);
    await h.page.keyboard.down('Shift');
    await h.page.keyboard.press('ArrowUp');
    await h.page.keyboard.press('ArrowUp');
    await h.page.keyboard.press('Home');
    await h.page.keyboard.up('Shift');
    await h.page.keyboard.press('Delete');
    text = await waitFor('range delete everywhere', async () => {
      const t = await converge(peers);
      return !t.includes('alpha') && !t.includes('beta') ? t : false;
    });
    console.log('✔ range delete applied in place:', JSON.stringify(text));
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('KeyZ');
    await h.page.keyboard.up('Control');
    text = await waitFor('undo everywhere', async () => {
      const t = await converge(peers);
      return /alpha[\s\S]*beta[\s\S]*gamma/.test(t) ? t : false;
    });
    console.log('✔ undo of the range delete reached everyone:', JSON.stringify(text));

    // Korean IME: Enter while a syllable is being composed commits it AND breaks the line (one press, as in Hangul)
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('End');
    await h.page.keyboard.up('Control');
    await h.page.keyboard.press('Enter');
    const ime = await h.page.target().createCDPSession();
    await ime.send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 });
    await sleep(100);
    await ime.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await ime.send('Input.insertText', { text: '한' }); // the IME commits: compositionend
    await ime.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await ime.detach();
    await sleep(200);
    await h.page.keyboard.type('ime');
    text = await converge(peers);
    assert.ok(text.includes('한') && text.includes('ime') && !text.includes('한ime'), `IME Enter breaks the line: ${JSON.stringify(text)}`);
    console.log('✔ Enter during Korean composition commits and breaks the line in one press');

    // Hangul's space shortcuts: Alt+Space = 고정폭 빈칸 (U+2007), Ctrl+Alt+Space = 묶음 빈칸 (U+00A0)
    await h.page.keyboard.type('sp');
    await h.page.keyboard.down('Alt');
    await h.page.keyboard.press('Space');
    await h.page.keyboard.up('Alt');
    await h.page.keyboard.type('x');
    await h.page.keyboard.down('Control');
    await h.page.keyboard.down('Alt');
    await h.page.keyboard.press('Space');
    await h.page.keyboard.up('Alt');
    await h.page.keyboard.up('Control');
    await h.page.keyboard.type('y');
    text = await converge(peers);
    assert.ok(text.includes('imesp x y'), `special spaces: ${JSON.stringify(text)}`);
    console.log('✔ Alt+Space / Ctrl+Alt+Space typed a fixed-width / non-breaking space');

    await footnoteTyping(h, peers);

    await formatCopyChecks(h, peers);
    await emptyLineFontSizeChecks(h, peers);
    await charSpacingChecks(h, peers);
    await sectionChecks(h, peers);

    // autocomplete with the local test provider (docs/autocomplete.md, phase 1): a suggestion after a
    // pause, Tab puts it in through the typing path (shared, one undo step), Esc closes it, and nothing
    // is asked or shown while a Korean syllable is being composed
    await autocompleteChecks(h, peers);
    if (model) await autocompleteThroughRelay(h, peers, model);
    if (model && train) await trainingThroughRelay(h, peers, train);
    else await dictionaryChecks(h, peers);

    // a large paste shows the progress dialog and reaches everyone (one batch with many paragraphs)
    await h.page.keyboard.press('Enter');
    const PASTE_PARAS = 2000; // > 100k characters of HTML: the size that gets the progress dialog
    const sawDialog = await h.page.evaluate((n: number) => {
      let html = '<html><body>';
      for (let i = 0; i < n; i++) html += `<p>붙여넣기 시험 문단 ${i} — 공동편집 대용량 붙여넣기 진행 표시를 확인하는 긴 문장입니다. 가나다라마바사 아자차카타파하.</p>`;
      html += '<p>PASTE-END</p></body></html>';
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      dt.setData('text/plain', 'x');
      let seen = false;
      new MutationObserver((_m, o) => {
        if (document.getElementById('rc-busy')) {
          seen = true;
          o.disconnect();
        }
      }).observe(document.body, { childList: true });
      (window as Any).__pasteSeen = () => seen;
      document.querySelector('textarea')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return html.length;
    }, PASTE_PARAS);
    await waitFor(
      'large paste everywhere',
      async () => {
        const ss = await Promise.all(peers.map(state));
        return ss.every((s) => s.online && !s.pending && s.seq === ss[0]!.seq && s.digest === ss[0]!.digest && s.text.includes('PASTE-END'));
      },
      120_000,
    );
    assert.ok(await h.page.evaluate(() => (window as Any).__pasteSeen()), 'the paste progress dialog was shown');
    console.log(`✔ large paste (${PASTE_PARAS} paragraphs, ${Math.round(sawDialog / 1000)} K characters) showed progress and converged`);
    // the document's phrases (docs/autocomplete.md 15): its text is read again after a change, then reused
    const phraseMs = await h.page.evaluate(() => {
      const time = () => {
        const t0 = performance.now();
        (window as Any).__rhwpCowork.phrases('분기 실적을 ');
        return Math.round(performance.now() - t0);
      };
      return [time(), time()];
    });
    console.log(`  phrase lookup after the paste: ${phraseMs[0]} ms reading the document again, ${phraseMs[1]} ms after`);
    await presenterChecks(kim, peers);

    // a table through the menu command (structure op, replayed in place)
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('End');
    await h.page.keyboard.up('Control');
    await h.page.keyboard.press('Enter');
    const controlsBefore = (await state(lee)).digest.split('\n').slice(1).join('\n');
    await h.page.keyboard.down('Control');
    await h.page.keyboard.press('KeyM');
    await h.page.keyboard.up('Control');
    await h.page.keyboard.press('KeyT');
    // the shortcut opens rhwp's size picker; its last entry opens the full dialog
    await waitFor('table picker', () =>
      h.page.evaluate(() => {
        const item = [...document.querySelectorAll('*')].find((el) => el.children.length <= 1 && /^\W*표 만들기/.test(el.textContent ?? '') && (el as HTMLElement).offsetParent);
        (item as HTMLElement | undefined)?.click();
        return Boolean(item);
      }),
    );
    await waitFor('table dialog', () => h.page.evaluate(() => Boolean(document.querySelector('.modal-overlay .dialog-btn-primary'))));
    await h.page.keyboard.press('Enter');
    await waitFor('table everywhere', async () => {
      await converge(peers);
      const c = (await state(lee)).digest.split('\n').slice(1).join('\n');
      return c !== controlsBefore ? c : false;
    });
    console.log('✔ table created in place on every client');
    await autocompleteInCell(h, peers);

    // "현재 버전 확인": confirmed copy written, highlights reset everywhere, new typing highlighted again
    await h.page.evaluate(() => (window as Any).__rhwpCowork.session.checkpoint('e2e'));
    await waitFor('highlights reset', async () => (await Promise.all(peers.map(state))).every((s) => s.runs.length === 0));
    const confirmedDir = join(root, '확인본');
    await waitFor('confirmed copy', async () => existsSync(confirmedDir) && readdirSync(confirmedDir).some((f) => f.endsWith('.hwpx')));
    await focusDoc(kim);
    await kim.page.keyboard.press('ArrowDown'); // paragraph 0 belongs to lee now
    await sleep(300);
    const held = await Promise.all(peers.map((p) => p.page.evaluate(() => {
      const g = (window as Any).__rhwpCowork;
      return JSON.stringify({ me: g.session.you?.id, caret: g.caret?.(), locks: g.session.locks() });
    })));
    await kim.page.keyboard.type('Z');
    await converge(peers);
    const after = (await state(park)).runs as Array<{ runs: Array<{ author: string }> }>;
    assert.ok(after.length > 0 && after.every((e) => e.runs.every((r) => r.author === sKim.you)), `only edits after the checkpoint are highlighted; before typing: ${held.join(' | ')}`);
    console.log('✔ checkpoint saved a confirmed copy and reset the highlights');

    // participants do not save, export or print (0.9.3): every such command only explains, nothing is
    // written, the menu items are hidden and the browser's own print shows nothing
    await kim.page.evaluate(() => {
      const w = window as Any;
      w.__picker = false;
      w.__printed = false;
      w.showSaveFilePicker = async () => {
        w.__picker = true;
        throw new DOMException('cancelled by the test', 'AbortError');
      };
      w.print = () => (w.__printed = true);
    });
    for (const cmd of ['file:save', 'file:save-as', 'file:save-as-hwp', 'file:save-as-hwpx', 'file:print', 'file:print-to-pdf', 'file:export-html', 'file:export-doc']) {
      const ran = await kim.page.evaluate((c: string) => (window as Any).__rhwpCowork.command(c), cmd);
      assert.equal(ran, false, `a participant cannot run ${cmd}`);
    }
    await focusDoc(kim);
    for (const key of ['KeyS', 'KeyP']) {
      await kim.page.keyboard.down('Control');
      if (key === 'KeyS') await kim.page.keyboard.down('Shift');
      await kim.page.keyboard.press(key);
      if (key === 'KeyS') await kim.page.keyboard.up('Shift');
      await kim.page.keyboard.up('Control');
    }
    await sleep(500);
    const blocked = await kim.page.evaluate(() => ({
      dialog: Boolean(document.querySelector('.modal-overlay input[type="text"]')),
      picker: (window as Any).__picker,
      printed: (window as Any).__printed,
      toast: [...document.querySelectorAll('.rc-toast')].some((t) => (t.textContent ?? '').includes('호스트만 저장·인쇄')),
      hidden: [...document.querySelectorAll('[data-cmd^="file:save-as"], [data-cmd="file:print"], [data-cmd="file:print-to-pdf"], [data-cmd^="file:export"]')].every((e) => getComputedStyle(e).display === 'none'),
      items: document.querySelectorAll('[data-cmd="file:print"]').length,
      noPrint: document.documentElement.classList.contains('rc-no-print'),
    }));
    assert.deepEqual(blocked, { dialog: false, picker: false, printed: false, toast: true, hidden: true, items: blocked.items, noPrint: true }, JSON.stringify(blocked));
    assert.ok(blocked.items > 0, 'the print menu item exists (hidden)');
    const hostSees = await h.page.evaluate(() => [...document.querySelectorAll('[data-cmd="file:save-as"]')].some((e) => getComputedStyle(e).display !== 'none') && !document.documentElement.classList.contains('rc-no-print'));
    assert.ok(hostSees, "the host's save-as stays");
    console.log('✔ participants cannot save, export or print (commands, Ctrl+Shift+S, Ctrl+P); the items are hidden');

    // the host's "다른 이름으로 저장" (Ctrl+Shift+S) offers HWPX even though the editor holds an HWP document
    await h.page.evaluate(() => {
      const w = window as Any;
      w.__pickerTypes = null;
      w.showSaveFilePicker = async (o: Any) => {
        w.__pickerTypes = o.types;
        throw new DOMException('cancelled by the test', 'AbortError');
      };
    });
    await focusDoc(h);
    await h.page.keyboard.down('Control');
    await h.page.keyboard.down('Shift');
    await h.page.keyboard.press('KeyS');
    await h.page.keyboard.up('Shift');
    await h.page.keyboard.up('Control');
    await waitFor('save-as dialog', async () => h.page.evaluate(() => Boolean(document.querySelector('.modal-overlay input[type="text"]'))));
    await h.page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('.modal-overlay .dialog-footer .dialog-btn-primary')!.click();
    });
    const pickerTypes = await waitFor('save picker', async () => h.page.evaluate(() => (window as Any).__pickerTypes));
    const exts = JSON.stringify(pickerTypes);
    assert.ok(exts.includes('.hwpx') && !exts.includes('".hwp"'), `save-as asks for .hwpx only: ${exts}`);
    console.log('✔ save-as offers .hwpx');

    await memoEditChecks(h, kim, peers, await memoAuthorChecks(h, kim, peers));

    // save through the admin API: an HWPX file next to the document (the original is HWP and left alone),
    // or the file chosen for a blank start
    const originalBytes = values.blank ? null : readFileSync(docPath);
    const saved = await host.hub.save();
    assert.equal(saved.path, values.blank ? docPath : join(root, '공동문서_공동편집.hwpx'));
    assert.ok(readFileSync(saved.path).subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])), 'a plain HWPX file');
    if (originalBytes) assert.ok(readFileSync(docPath).equals(originalBytes), 'the original is not written');
    assert.ok(!readdirSync(root).some((f) => f.endsWith('.json')), 'no JSON intermediate files');
    console.log('✔ saved', saved.path);

    // the saved file opens again with the same content, and is saved to itself
    const content = (await state(h)).digest.split('\n').slice(1).join('\n');
    await reopens(browser, root, saved.path, content, (again) => {
      // a blank start's file opened later is an original like any other: saved next to it
      const expected = values.blank ? join(root, '공동문서_공동편집.hwpx') : saved.path;
      assert.equal(again.hub.store.saveWork(readFileSync(saved.path)), expected, 'a reopened saved file is saved in place');
    });
    console.log('✔ the saved .hwpx reopens with the same content');

    await guestSaveChecks(browser, root, h, kim, () => joinPeer(browser, host, base, '태블릿', IPAD), content);

    if (coworkLog.size) console.log('cowork log:\n  ' + [...coworkLog].join('\n  '));
    const errors = peers.flatMap((p) => p.errors).filter((e) => !/favicon|DevTools/.test(e));
    if (errors.length) console.log('browser errors:\n  ' + errors.join('\n  '));
    assert.ok(!errors.some((e) => e.includes('external request')), 'no external requests');
  } catch (err) {
    failed = true;
    console.error('✖', err);
    if (coworkLog.size) console.error('cowork log:\n  ' + [...coworkLog].join('\n  '));
    for (const p of peers) {
      const info = await p.page
        .evaluate(() => ({
          toasts: [...document.querySelectorAll('.rc-toast')].map((t) => t.textContent),
          runs: JSON.stringify((window as Any).__rhwpCowork?.session?.attribution?.()?.toJSON?.() ?? []).slice(0, 300),
        }))
        .catch(() => null);
      if (info) console.error(`${p.name}: toasts=${JSON.stringify(info.toasts)} runs=${info.runs}`);
      if (p.errors.length) console.error(`${p.name} errors:\n  ${p.errors.slice(0, 20).join('\n  ')}`);
      await p.page.screenshot({ path: join(root, `${p.name}.png`) }).catch(() => {});
    }
    console.error('screenshots in', root);
  } finally {
    await browser.close();
    await host.close();
    await relay?.close();
    train?.close();
    model?.close();
    if (!failed) rmSync(root, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

/** The saved file at `path` opens in a session of its own with `content` (a digest without its first line). */
async function reopens(browser: Any, root: string, path: string, content: string, also?: (again: HostSession) => void): Promise<void> {
  const again = await startHost({
    docPath: path,
    sessionsRoot: mkdtempSync(join(root, 'sessions-')),
    editorDir: join(repo, 'packages/client/dist'),
    joinDir: join(repo, 'packages/join-page'),
    port: 0,
    bind: '127.0.0.1',
    hostName: '호스트',
    lanAddress: '127.0.0.1',
  });
  try {
    const p = await open(browser, again.hostUrl.replace(/^http:\/\/[^/]+/, `http://127.0.0.1:${again.port}`), '다시 연 호스트');
    try {
      await ready(p);
      assert.equal((await state(p)).digest.split('\n').slice(1).join('\n'), content, `${path} reopens with the same content`);
    } finally {
      await p.page.close();
    }
    also?.(again);
  } finally {
    await again.close();
  }
}

/** The host lets participants save copies on their own PCs (share panel), never on a tablet, and stops it again. */
async function guestSaveChecks(browser: Any, root: string, h: Peer, kim: Peer, joinTablet: () => Promise<Peer>, content: string): Promise<void> {
  const setSwitch = async (on: boolean) => {
    await h.page.evaluate(() => document.querySelector('.rc-guest-save') ?? document.querySelector<HTMLElement>('.rc-chip')!.click());
    await waitFor('the switch in the share panel', () => h.page.evaluate(() => Boolean(document.querySelector('.rc-guest-save'))));
    const now = await h.page.evaluate((want: boolean) => {
      const box = document.querySelector<HTMLInputElement>('.rc-guest-save')!;
      if (box.checked !== want) box.click();
      return box.checked;
    }, on);
    assert.equal(now, on, 'the switch follows the click');
  };
  /** Save items shown in the menus, and whether printing / other exports are. */
  const items = (p: Peer) =>
    p.page.evaluate(() => {
      const shown = (sel: string) => [...document.querySelectorAll(sel)].some((e) => getComputedStyle(e).display !== 'none');
      return { save: shown('[data-cmd="file:save-as"]') && shown('[data-cmd="file:save-as-hwpx"]'), other: shown('[data-cmd="file:print"], [data-cmd="file:print-to-pdf"], [data-cmd="file:save-as-hwp"], [data-cmd^="file:export"]') };
    });
  const run = (p: Peer, cmd: string) => p.page.evaluate((c: string) => (window as Any).__rhwpCowork.command(c), cmd);
  const toasted = (p: Peer, text: string) => waitFor(`${p.name} is told "${text}"`, () => p.page.evaluate((t: string) => [...document.querySelectorAll('.rc-toast')].some((x) => (x.textContent ?? '').includes(t)), text));

  // the browser asks for the place (stubbed: the bytes come back here)
  await kim.page.evaluate(() => {
    const w = window as Any;
    w.__copy = null;
    w.showSaveFilePicker = async (o: Any) => ({
      name: o.suggestedName,
      createWritable: async () => ({
        write: async (b: Blob) => {
          const bytes = new Uint8Array(await b.arrayBuffer());
          let s = '';
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          w.__copy = { name: o.suggestedName, base64: btoa(s) };
        },
        close: async () => undefined,
      }),
    });
  });
  assert.deepEqual(await items(kim), { save: false, other: false }, 'closed at first');

  const tab = await joinTablet();
  try {
    await ready(tab);
    await setSwitch(true);
    await toasted(kim, '호스트가 저장을 허용했습니다');
    assert.deepEqual(await items(kim), { save: true, other: false }, 'the save items are back, printing and other exports are not');
    await focusDoc(kim);
    await chord(kim, ['Control'], 'KeyS');
    const copy = await waitFor('the copy', () => kim.page.evaluate(() => (window as Any).__copy));
    assert.equal(copy.name, '공동문서_공동편집.hwpx');
    const path = join(mkdtempSync(join(root, 'copy-')), copy.name);
    writeFileSync(path, Buffer.from(copy.base64, 'base64'));
    await reopens(browser, root, path, content);

    // over the LAN (plain http) browsers have no save dialog: a download
    const downloads = mkdtempSync(join(root, 'downloads-'));
    const cdp = await kim.page.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', browserContextId: kim.page.browserContext().id, downloadPath: downloads });
    await kim.page.evaluate(() => ((window as Any).showSaveFilePicker = undefined));
    await run(kim, 'file:save-as');
    const file = await waitFor('the download', async () => readdirSync(downloads).find((f) => f.endsWith('.hwpx')));
    assert.equal(file, copy.name);
    assert.ok(readFileSync(join(downloads, file)).subarray(0, 2).equals(Buffer.from('PK')), 'the download is an HWPX file');
    for (const cmd of ['file:print', 'file:print-to-pdf', 'file:export-html', 'file:export-doc', 'file:save-as-hwp']) assert.equal(await run(kim, cmd), false, `${cmd} stays the host's`);
    await toasted(kim, '인쇄와 다른 형식으로 내보내기는 호스트만');

    // a tablet: nothing changes
    assert.deepEqual(await items(tab), { save: false, other: false }, 'no save items on a tablet');
    await tab.page.evaluate(() => ((window as Any).showSaveFilePicker = async () => ((window as Any).__picked = true)));
    await focusDoc(tab);
    await chord(tab, ['Control'], 'KeyS');
    for (const cmd of ['file:save', 'file:save-as', 'file:save-as-hwpx']) await run(tab, cmd);
    await toasted(tab, '태블릿과 휴대전화에서는 저장할 수 없습니다');
    assert.equal(await tab.page.evaluate(() => (window as Any).__picked ?? null), null, 'nothing is saved on a tablet');
    await run(tab, 'file:print');
    await toasted(tab, '인쇄와 다른 형식으로 내보내기는 호스트만');
    assert.ok(!(await tab.page.evaluate(() => [...document.querySelectorAll('.rc-toast')].some((x) => (x.textContent ?? '').includes('저장할 수 있습니다.') && (x.textContent ?? '').includes('인쇄')))), 'a tablet is not told to save instead');

    await setSwitch(false);
    await toasted(kim, '이제 참여자는 저장할 수 없습니다');
    assert.deepEqual(await items(kim), { save: false, other: false }, 'closed again');
    await kim.page.evaluate(() => {
      (window as Any).__copy = null;
      (window as Any).showSaveFilePicker = async () => ((window as Any).__copy = 'asked');
    });
    await chord(kim, ['Control'], 'KeyS');
    await run(kim, 'file:save-as-hwpx');
    await sleep(300);
    assert.equal(await kim.page.evaluate(() => (window as Any).__copy), null, 'nothing is saved any more');
    assert.equal(readdirSync(downloads).length, 1);
  } finally {
    await tab.page.close();
  }
  console.log('✔ participants save copies while the host allows it; never on a tablet; printing and other exports stay closed');
}

/** Runs in the page before the editor: `__break = { fn, trap }` makes the next call of that engine function fail after its work. */
function breakableEngine(): void {
  const w = window as Any;
  const wrap = (instance: Any) => {
    const exports: Any = {};
    for (const [k, f] of Object.entries(instance.exports)) {
      exports[k] =
        typeof f !== 'function'
          ? f
          : (...a: unknown[]) => {
              const b = w.__break;
              if (!b || k !== `hwpdocument_${b.fn}`) return f(...a);
              w.__break = null;
              f(...a);
              throw b.trap ? new WebAssembly.RuntimeError('unreachable') : new Error('broken by the test');
            };
    }
    return { exports };
  };
  for (const n of ['instantiate', 'instantiateStreaming'] as const) {
    const real = (WebAssembly as Any)[n];
    (WebAssembly as Any)[n] = async (...a: unknown[]) => {
      const r = await real.apply(WebAssembly, a);
      return r.instance ? { module: r.module, instance: wrap(r.instance) } : wrap(r);
    };
  }
}

/** Hold `mods` and press `key`. */
async function chord(p: Peer, mods: string[], key: string): Promise<void> {
  for (const m of mods) await p.page.keyboard.down(m);
  await p.page.keyboard.press(key);
  for (const m of [...mods].reverse()) await p.page.keyboard.up(m);
}

type OwnSession = { host: HostSession; browser: Any; base: string; peers: Peer[] };

/** A short run with a session of its own: `run` opens its editors and puts them into `peers`. */
async function ownSession(hub: Any, run: (s: OwnSession) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cowork-e2e-'));
  const docPath = join(root, '공동문서.hwp');
  copyFileSync(values.doc!, docPath);
  const host = await startHost({
    docPath,
    sessionsRoot: join(root, 'sessions'),
    editorDir: join(repo, 'packages/client/dist'),
    joinDir: join(repo, 'packages/join-page'),
    port: 0,
    bind: '127.0.0.1',
    hostName: '호스트',
    lanAddress: '127.0.0.1',
    hub,
    appVersion: '0.7.1',
    approval: false,
  });
  const base = `http://127.0.0.1:${host.port}`;
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: !values.headful, args: ['--no-sandbox', '--lang=ko-KR'] });
  const peers: Peer[] = [];
  let failed = false;
  try {
    await run({ host, browser, base, peers });

    const errors = peers.flatMap((p) => p.errors).filter((e) => !/favicon|DevTools/.test(e));
    if (errors.length) console.log('browser errors:\n  ' + errors.join('\n  '));
    assert.ok(!errors.some((e) => e.includes('external request')), 'no external requests');
  } catch (err) {
    failed = true;
    console.error('✖', err);
    if (coworkLog.size) console.error('cowork log:\n  ' + [...coworkLog].join('\n  '));
    for (const p of peers) {
      const s = await state(p).catch(() => null);
      if (s) console.error(`${p.name}: online=${s.online} pending=${s.pending} locks=${JSON.stringify(s.locks)} text=${JSON.stringify(s.text)}`);
      if (p.errors.length) console.error(`${p.name} errors:\n  ${p.errors.slice(0, 20).join('\n  ')}`);
      await p.page.screenshot({ path: join(root, `${p.name}.png`) }).catch(() => {});
    }
    console.error('screenshots in', root);
  } finally {
    await browser.close();
    await host.close();
    if (!failed) rmSync(root, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

/**
 * Editing never stops for good (user report 2026-12-30: "혼자 편집 중인데도 더 이상 편집이 안 됨"), a paragraph somebody waits
 * for changes hands after the longest hold, and shortcuts / dialog keys reach their setting in any IME state.
 */
async function locksChecks({ host, browser, base, peers }: OwnSession): Promise<void> {
  const h = await open(browser, host.hostUrl.replace(/^http:\/\/[^/]+/, base), '호스트', breakableEngine);
  peers.push(h);
  await ready(h);
  const kb = h.page.keyboard;
  const ask = (p: Peer, name: string, ...a: unknown[]) => p.page.evaluate((n: string, b: unknown[]) => (window as Any).__rhwpCowork[n](...b), name, a);
  const texts = async (p: Peer = h) => (await ask(p, 'documentTexts')) as string[];
  const readOnly = (p: Peer) => p.page.evaluate(() => (document.activeElement as HTMLTextAreaElement | null)?.readOnly === true) as Promise<boolean>;
  /** Messages shown since the last call that found one (a repeated message only refreshes its box). */
  const listen = (p: Peer) =>
    p.page.evaluate(() => {
      (window as Any).__toasts = [];
      window.addEventListener('cowork-toast', (e: Any) => (window as Any).__toasts.push(String(e.detail)));
    });
  const toasted = (p: Peer, part: string) =>
    p.page.evaluate((t: string) => {
      const w = window as Any;
      const hit = w.__toasts.some((m: string) => m.includes(t));
      if (hit) w.__toasts = [];
      return hit;
    }, part) as Promise<boolean>;
  await listen(h);
  const lineIs = (what: string, line: number, want: string) => waitFor(`${what}: line ${line + 1} is ${want}`, async () => (await texts())[line] === want);
  const dialog = () => h.page.evaluate(() => document.querySelectorAll('.modal-overlay').length) as Promise<number>;
  const cdp = await h.page.createCDPSession();
  /** A key as the Korean IME reports it. */
  const imeKey = async (code: string, modifiers: number) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code, windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229, modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Process', code, windowsVirtualKeyCode: 229, modifiers });
  };
  await h.page.evaluate(() => localStorage.setItem('rc_autocomplete_off', '1'));

  // alone: undo of overtyping (수정 mode) was refused for want of a document lock and stopped the editor for good
  await focusDoc(h);
  await kb.type('abcdef');
  await kb.press('Home');
  await kb.press('Insert');
  await kb.type('XY');
  await lineIs('overtyped', 0, 'XYcdef');
  await kb.press('Insert');
  await chord(h, ['Control'], 'KeyZ');
  await lineIs('undone', 0, 'abcdef');
  await kb.press('End');
  await kb.type('g');
  await kb.press('Enter');
  await kb.type('line two');
  await lineIs('typing goes on', 0, 'abcdefg');
  await lineIs('typing goes on', 1, 'line two');
  assert.equal((await state(h)).locks.filter((l: Any) => l.t === 'doc').length, 0, 'no document lock while alone');
  console.log('✔ alone: overtyping undone with Ctrl+Z, editing goes on (no document lock asked for)');

  // an edit that fails inside the engine after it changed the document: loaded again from the host, caret kept
  for (const [fn, key, trap] of [['splitParagraph', 'Enter', false], ['replaceBodyTextLocal', 'q', false], ['splitParagraph', 'Enter', true]] as const) {
    await chord(h, ['Control'], 'Home');
    for (let i = 0; i < 3; i++) await kb.press('ArrowRight');
    await converge(peers);
    const before = (await texts())[0]!;
    await h.page.evaluate((b: Any) => ((window as Any).__break = b), { fn, trap });
    await kb.press(key);
    await waitFor(`${fn}: told`, () => toasted(h, '호스트에서 다시 불러왔습니다'), 10_000);
    await waitFor(`${fn}: recovered`, async () => (await state(h)).online && (await ask(h, 'editorState')) === 'ready' && !(await readOnly(h)), 10_000);
    assert.equal(await h.page.evaluate(() => (window as Any).__break), null, `${fn} was called`);
    await kb.type('+');
    await lineIs(`after a failed ${fn}`, 0, `${before.slice(0, 3)}+${before.slice(3)}`);
    await kb.press('Backspace');
    await lineIs('taken back', 0, before);
  }
  console.log('✔ an edit failing half way: the document comes back from the host and typing goes on at the caret');

  // 줄 간격 Alt+Shift+Z / Alt+Shift+A: plain, as "Process", in the middle of a syllable, in points, in a header
  const spacing = async () => (await ask(h, 'lineSpacing')) as { type: string; value: number };
  const spacingIs = (what: string, want: number) => waitFor(`${what}: line spacing ${want}`, async () => Math.abs((await spacing()).value - want) < 0.06);
  await chord(h, ['Control'], 'End');
  const ls = (await spacing()).value;
  await chord(h, ['Alt', 'Shift'], 'KeyZ');
  await spacingIs('Alt+Shift+Z', ls + 10);
  await chord(h, ['Alt', 'Shift'], 'KeyA');
  await spacingIs('Alt+Shift+A', ls);
  await imeKey('KeyZ', 1 | 8);
  await spacingIs('Alt+Shift+Z with the IME on', ls + 10);
  await cdp.send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 });
  await imeKey('KeyA', 1 | 8);
  await spacingIs('Alt+Shift+A in the middle of a syllable', ls);
  await lineIs('the syllable stays', 1, 'line two한');
  // 문단 모양: the dialog has the keyboard, letters alone find their item, points are kept as typed
  await chord(h, ['Alt'], 'KeyT');
  await waitFor('문단 모양', async () => (await dialog()) === 1);
  await kb.type('7');
  await kb.press('Escape');
  await waitFor('Esc closes 문단 모양', async () => (await dialog()) === 0);
  await kb.type('.');
  await lineIs('nothing typed into the text behind the dialog', 1, 'line two한.');
  await chord(h, ['Alt'], 'KeyT');
  await waitFor('문단 모양', async () => (await dialog()) === 1);
  await kb.press('KeyA'); // 들여쓰기(A): its radio button, then its number
  await kb.type('15');
  await kb.press('KeyS'); // 줄 간격(S)
  await h.page.evaluate(() => {
    const list = document.activeElement as HTMLSelectElement;
    list.value = 'Fixed';
    list.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await kb.type('20'); // a digit on the list goes to the number after it
  await kb.press('Enter');
  await waitFor('[설정]', async () => (await dialog()) === 0);
  const PX = 96 / 72;
  await spacingIs('고정 값 20 pt', 20 * PX);
  await chord(h, ['Alt', 'Shift'], 'KeyZ');
  await spacingIs('one step in points', 21 * PX);
  assert.equal((await spacing()).type, 'Fixed');
  await chord(h, ['Alt'], 'KeyT');
  await waitFor('문단 모양', async () => (await dialog()) === 1);
  const shown = (await h.page.evaluate(() => [...document.querySelectorAll('.modal-overlay .dialog-tab-panel.active input')].map((i) => ((i as HTMLInputElement).type === 'radio' ? String((i as HTMLInputElement).checked) : (i as HTMLInputElement).value)))) as string[];
  assert.ok(shown[3] === 'true' && Number(shown[4]) === 15 && shown.some((v) => Number(v) === 21), `the dialog shows what was set: ${JSON.stringify(shown)}`);
  await kb.press('Escape');
  // 글자 모양: Alt+L, then P alone and a number (the report), also right after the dialog opened
  await chord(h, ['Shift'], 'Home');
  await chord(h, ['Alt'], 'KeyL');
  await kb.press('KeyP');
  await sleep(120); // rhwp puts the focus on 기준 크기 50 ms after opening
  await kb.type('20');
  await kb.press('Enter');
  await waitFor('자간 20', async () => (await ask(h, 'spacingAt', 1, 2)) === 20);
  // Hangul's keys for characters and paragraphs that rhwp has none for (user report 2026-12-31: Alt+Shift+B)
  const is = (what: string, prop: string, want: boolean) => waitFor(`${what}: ${prop} ${want}`, async () => ((await ask(h, 'charLook', 1, 2)) as Any)[prop] === want);
  for (const [code, prop] of [['KeyB', 'bold'], ['KeyI', 'italic'], ['KeyU', 'underline'], ['KeyP', 'superscript'], ['KeyS', 'subscript']] as const) {
    await chord(h, ['Alt', 'Shift'], code);
    await is(`Alt+Shift+${code}`, prop, true);
    await imeKey(code, 1 | 8);
    await is(`Alt+Shift+${code} with the IME on`, prop, false);
  }
  for (const [code, name] of [['KeyC', 'center'], ['KeyR', 'right'], ['KeyT', 'distribute'], ['KeyM', 'justify']] as const) {
    await chord(h, ['Control', 'Shift'], code);
    await waitFor(`Ctrl+Shift+${code}: ${name}`, () => h.page.evaluate((id: string) => document.getElementById(id)!.classList.contains('active'), `btn-align-${name}`));
  }
  console.log('✔ Alt+Shift+B / I / U / P / S and Ctrl+Shift+C / R / T as in Hangul, with the IME on too');
  await ask(h, 'command', 'page:header-create');
  await kb.type('head');
  await sleep(200);
  const hls = (await spacing()).value;
  await chord(h, ['Alt', 'Shift'], 'KeyZ');
  await spacingIs('Alt+Shift+Z in a header', hls + 10);
  await ask(h, 'command', 'page:headerfooter-close');
  console.log('✔ Alt+Shift+Z / A with the IME on, in a syllable, in points and in a header; Alt+T and Alt+L take letters and numbers, and keep them');

  // two people: a paragraph someone waits for changes hands after the longest hold (3 s here), nothing is lost
  const kim = await joinPeer(browser, host, base, '김민수');
  peers.push(kim);
  await ready(kim);
  await listen(kim);
  await focusDoc(h);
  await sleep(300);
  await focusDoc(kim);
  await sleep(300);
  await kim.page.keyboard.type('N');
  await waitFor('kim is told when', () => toasted(kim, '3초가 지나면 차례가 넘어옵니다'));
  let typed = 0;
  await waitFor(
    'handed to kim while the host keeps typing',
    async () => {
      await kb.type('h');
      typed++;
      return !(await readOnly(kim));
    },
    10_000,
  );
  assert.ok(await readOnly(h), 'the host waits now');
  await kim.page.keyboard.type('KIM');
  let text = await converge(peers);
  const line = (await texts(kim))[0]!;
  assert.ok(line.startsWith('KIM') && !line.includes('N') && (line.match(/h/g) ?? []).length >= typed - 2, `typing before the hand-over is kept: ${text}`);
  // ... and back, taken from an editor that does not answer any more
  const dbg = await kim.page.createCDPSession();
  await dbg.send('Debugger.enable');
  const paused = new Promise((r) => dbg.once('Debugger.paused', r));
  await dbg.send('Debugger.pause');
  await paused;
  await kb.type('w');
  await waitFor('taken back from a hung editor', async () => !(await readOnly(h)), 10_000);
  await kb.type('HOST');
  await dbg.send('Debugger.resume');
  await dbg.detach();
  text = await converge(peers);
  assert.ok((await texts(kim))[0]!.includes('HOST'), text);
  console.log(`✔ a paragraph someone waits for changes hands after ${3} s without losing typing, also from an editor that hangs`);

  // the same undo with somebody connected goes through the document lock
  await chord(kim, ['Control'], 'End');
  await sleep(300);
  await chord(h, ['Control'], 'Home');
  await converge(peers);
  const l0 = (await texts())[0]!;
  await kb.press('Insert');
  await kb.type('??');
  await kb.press('Insert');
  await lineIs('overtyped', 0, `??${l0.slice(2)}`);
  await chord(h, ['Control'], 'KeyZ');
  await lineIs('undone', 0, l0);
  await kb.type('!');
  await waitFor('typing after it reaches kim', async () => (await texts(kim))[0] === `!${l0}`);
  // undo at a place someone else edits: refused, kept, and possible again once they left
  await chord(h, ['Control'], 'End');
  await sleep(300);
  await focusDoc(kim);
  await sleep(500);
  await chord(h, ['Control'], 'KeyZ');
  await sleep(500);
  assert.equal((await texts())[0], `!${l0}`, 'undo in a paragraph of someone else is refused');
  assert.equal(await ask(h, 'editorState'), 'ready');
  await chord(kim, ['Control'], 'End');
  await sleep(500);
  await chord(h, ['Control'], 'KeyZ');
  await lineIs('undone once kim left', 0, l0);
  await converge(peers);
  console.log('✔ with somebody connected: overtyping undone, a refused undo stays and works later');

  // kim only clicks while the host has the whole document (an undo of overtyping): nobody's document is loaded again for
  // it, and kim has the paragraph the caret went to as soon as the document is free
  await chord(kim, ['Control'], 'End');
  await chord(h, ['Control'], 'Home');
  await sleep(300);
  await kb.press('Insert');
  await kb.type('??');
  await kb.press('Insert');
  await lineIs('overtyped again', 0, `??${l0.slice(2)}`);
  await chord(h, ['Control'], 'KeyZ');
  const frozen = () => kim.page.evaluate(() => Boolean((window as Any).__rhwpCowork.session.frozenBy));
  await waitFor('kim waits', frozen, 3_000);
  await chord(h, ['Control'], 'End');
  await focusDoc(kim);
  assert.ok(await frozen(), 'the click came while the document was locked');
  await waitFor('kim has the new place', () => kim.page.evaluate(() => {
    const s = (window as Any).__rhwpCowork.session;
    return !s.frozenBy && s.myLock('para')?.target.addr.para === 0;
  }), 5_000);
  assert.ok(![...coworkLog].some((x) => x.includes('resync: rejected')), 'no document loaded again');
  await lineIs('undone again', 0, l0);
  await converge(peers);
  console.log('✔ a click while someone else has the whole document: no reload, and the place is locked afterwards');

  // kim goes away: the paragraph is free once the lock ended, and stays free while the host types elsewhere (every edit
  // draws kim's caret again, which took the lock again for a minute); kim's next key takes it back
  const settings = (host.hub as Any).opts as { idleLockMs: number };
  const usual = settings.idleLockMs;
  const kimHolds = () => kim.page.evaluate(() => (window as Any).__rhwpCowork.session.myLock('para')?.target.addr.para === 0);
  settings.idleLockMs = 1_500;
  for (const p of [h, kim]) await p.page.evaluate(() => ((window as Any).__rhwpCowork.session.settings.idleLockMs = 1_500));
  await waitFor('the lock of kim, who is away, ended', async () => !(await kimHolds()), 5_000);
  for (const c of 'abc') {
    await kb.type(c);
    await sleep(400);
    assert.ok(!(await kimHolds()), 'somebody who is away does not take the paragraph again');
  }
  await kim.page.keyboard.press('ArrowRight');
  await waitFor('kim is back', kimHolds, 3_000);
  await converge(peers);
  settings.idleLockMs = usual;
  console.log('✔ somebody away does not take a paragraph again when others edit; a key takes it back');
}

type TestCell = { row: number; col: number; text: string; box: { left: number; top: number; width: number; height: number }; look: Any };

/** Tables (user reports 2026-12-30): sizes by the mouse, blocks of cells on the clipboard, a pasted table like its original. */
async function tablesChecks({ host, browser, base, peers }: OwnSession): Promise<void> {
  const h = await open(browser, host.hostUrl.replace(/^http:\/\/[^/]+/, base), '호스트');
  peers.push(h);
  await ready(h);
  const kim = await joinPeer(browser, host, base, '김민수');
  peers.push(kim);
  await ready(kim);
  const kb = h.page.keyboard;
  const { mouse } = h.page;
  await h.page.evaluate(() => {
    localStorage.setItem('rc_autocomplete_off', '1');
    (window as Any).__toasts = [];
    window.addEventListener('cowork-toast', (e: Any) => (window as Any).__toasts.push(String(e.detail)));
  });
  const tables = (p: Peer = h) => p.page.evaluate(() => (window as Any).__rhwpCowork.tables()) as Promise<TestCell[][]>;
  const grid = (t: TestCell[] | undefined) => {
    const rows: string[][] = [];
    for (const c of t ?? []) (rows[c.row] ??= [])[c.col] = c.text;
    return rows.map((r) => r.join('|')).join(' / ');
  };
  /** Everybody's table `n` reads `want` ('' = there is none). */
  const gridIs = async (what: string, want: string, n = 0) => {
    let got: string[] = [];
    await waitFor(`${what}: ${want || 'no table'}`, async () => {
      got = await Promise.all(peers.map(async (p) => grid((await tables(p))[n])));
      return got.every((g) => g === want);
    }, 8_000).catch((e) => {
      throw new Error(`${e.message}\n  got ${got.join('\n      ')}`);
    });
  };
  /** The table's boxes and looks are the same for everybody. */
  const sameTables = (what: string) =>
    waitFor(`${what}: the same for everybody`, async () => {
      const [a, b] = (await Promise.all(peers.map(tables))).map((l) => JSON.stringify(l.map((t) => t.map((c) => [c.text, c.look, Math.round(c.box.width), Math.round(c.box.height)]))));
      return a === b;
    }, 8_000);
  const widths = async (n = 0) => (await tables())[n]!.filter((c) => c.row === 0).map((c) => c.look.width as number);
  const heights = async (n = 0) => (await tables())[n]!.filter((c) => c.col === 0).map((c) => Math.round(c.box.height));
  const origin = () => h.page.evaluate(() => { const r = document.getElementById('scroll-content')!.getBoundingClientRect(); return { x: r.left, y: r.top }; }) as Promise<{ x: number; y: number }>;
  /** A point of cell row,col on the screen: 0.5,0.5 is its middle, 1,0.5 its right line. */
  const spot = async (row: number, col: number, fx = 0.5, fy = 0.5, n = 0) => {
    const { box } = (await tables())[n]!.find((c) => c.row === row && c.col === col)!;
    const o = await origin();
    return { x: o.x + box.left + box.width * fx, y: o.y + box.top + box.height * fy };
  };
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await mouse.move(from.x - 5, from.y - 5);
    await sleep(60);
    await mouse.move(from.x, from.y, { steps: 3 });
    await sleep(120);
    await mouse.down();
    await mouse.move(to.x, to.y, { steps: 6 });
    await sleep(60);
    await mouse.up();
    await sleep(200);
  };
  const click = async (row: number, col: number, n = 0) => {
    const p = await spot(row, col, 0.5, 0.5, n);
    await kb.press('Escape');
    await mouse.click(p.x, p.y);
    await sleep(100);
    await kb.press('End');
  };
  const block = async (a: [number, number], b: [number, number]) => {
    await click(...a);
    await drag(await spot(...a), await spot(...b));
  };

  // a 3 x 4 table of its own widths, made and filled by hand
  await focusDoc(h);
  await kb.type('front');
  await kb.press('Enter');
  await kb.type('behind');
  await kb.press('Home');
  assert.ok(await h.page.evaluate(() => (window as Any).__rhwpCowork.command('table:create')));
  // the grid of the 표 만들기 box: 3 rows, 4 columns
  const cell = (await h.page.waitForSelector('[data-row="2"][data-col="3"]', { timeout: 5_000 }))!;
  await cell.hover();
  await cell.click();
  await waitFor('table made', async () => (await tables())[0]?.length === 12, 5_000);
  await click(0, 0);
  for (let i = 0; i < 12; i++) {
    await kb.type(`${'abc'[Math.floor(i / 4)]}${i % 4}`);
    if (i < 11) await kb.press('Tab');
  }
  const full = 'a0|a1|a2|a3 / b0|b1|b2|b3 / c0|c1|c2|c3';
  await gridIs('filled', full);

  // lines of the table drawn with the mouse
  const w0 = await widths();
  let p = await spot(1, 0, 1, 0.5);
  await drag(p, { x: p.x - 40, y: p.y });
  const w1 = await widths();
  assert.ok(Math.abs(w0[0]! - w1[0]! - 40 * 75) < 200 && w1[2] === w0[2] && w1[3] === w0[3], `a column line moved 40 px to the left: ${w0} -> ${w1}`);
  assert.ok(Math.abs(w0[0]! + w0[1]! - w1[0]! - w1[1]!) < 10, 'the neighbour took the width');
  const h0 = await heights();
  p = await spot(0, 1, 0.5, 1);
  await drag(p, { x: p.x, y: p.y + 24 });
  const h1 = await heights();
  assert.ok(Math.abs(h1[0]! - h0[0]! - 24) <= 1, `a row line moved 24 px down: ${h0} -> ${h1}`);
  await sameTables('lines moved');
  await gridIs('lines moved', full);
  // ... and by the handles of the selected table (a click on its outer line selects it)
  const pick = async (n = 0) => {
    const at = await spot(0, 0, 0, 0.5, n);
    await kb.press('Escape');
    await mouse.move(at.x + 5, at.y);
    await sleep(60);
    await mouse.move(at.x, at.y, { steps: 3 });
    await sleep(120);
    await mouse.click(at.x, at.y);
    await sleep(150);
  };
  await pick();
  const last = await spot(2, 3, 1, 1);
  await drag(last, { x: last.x - 60, y: last.y + 30 });
  const [w2, h2] = [await widths(), await heights()];
  const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum(w1) - sum(w2) - 60 * 75) < 300 && w2.every((w, i) => w < w1[i]!), `the corner made the table 60 px narrower: ${w1} -> ${w2}`);
  assert.ok(Math.abs(sum(h2) - sum(h1) - 30) <= 3, `and 30 px higher: ${h1} -> ${h2}`);
  await sameTables('corner moved');
  await chord(h, ['Control'], 'KeyZ');
  await waitFor('sizes undone', async () => String(await widths()) === String(w1));
  await sameTables('sizes undone');
  console.log('✔ tables: column and row lines and the corner handle follow the mouse, one undo step, the same for everybody');

  // 셀 높이를 같게 (H) / 셀 너비를 같게 (W) for a block of cells: rhwp had them in the menu, always greyed out
  const ime = await h.page.createCDPSession();
  /** A key as the Korean IME hands it on: "Process", with only the place of the key to tell it by. */
  const imeKey = async (code: string) => {
    await ime.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code, windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await ime.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Process', code, windowsVirtualKeyCode: 229 });
  };
  /** The caret of `p` goes to the start of the document, and `other` knows that the table is free. */
  const leaveTable = async (p: Peer, other: Peer) => {
    await p.page.keyboard.press('Escape');
    await chord(p, ['Control'], 'Home');
    await waitFor('the table is free', () => other.page.evaluate(() => {
      const locks = (window as Any).__rhwpCowork.session.locks() as Any[];
      return locks.every((l) => l.target.t === 'para' && !l.target.addr.path.length);
    }));
  };
  const even = (l: number[], by: number) => Math.max(...l) - Math.min(...l) <= by;
  const boxOf = async (text: string, p: Peer = h) => (await tables(p))[0]!.find((c) => c.text === text)!.box;
  const all = full.split(/ \/ |\|/);
  const [w3, h3] = [await widths(), await heights()];
  assert.ok(!even(w3, 500) && !even(h3, 5), `uneven to begin with: ${w3}, ${h3}`);
  await block([0, 0], [2, 3]);
  await kb.press('h');
  await waitFor('rows equally high', async () => even(await heights(), 1));
  assert.ok(Math.abs(sum(await heights()) - sum(h3)) <= 2, `the block kept its height: ${h3} -> ${await heights()}`);
  await kb.press('w'); // the block is still there
  await waitFor('columns equally wide', async () => even(await widths(), 2));
  assert.ok(Math.abs(sum(await widths()) - sum(w3)) <= 4, `the block kept its width: ${w3} -> ${await widths()}`);
  await gridIs('rows and columns equal', full);
  // the other person only clicks somewhere: no edit, so the undo below still works
  const words = (await kim.page.evaluate(() => { const b = (window as Any).__rhwpCowork.tables()[0][0].box; const r = document.getElementById('scroll-content')!.getBoundingClientRect(); return { x: r.left + b.left + 60, y: r.top + b.top - 12 }; })) as { x: number; y: number };
  await kim.page.mouse.click(words.x, words.y);
  await sleep(400);
  await sameTables('rows and columns equal');
  await chord(h, ['Control'], 'KeyZ');
  await waitFor('widths undone', async () => String(await widths()) === String(w3));
  await chord(h, ['Control'], 'KeyZ');
  await waitFor('heights undone', async () => String(await heights()) === String(h3));
  await sameTables('undone');
  // only the first column, chosen with F5 and the arrows: its cells share its height, the cells beside them stay (Hangul
  // divides the rows anew, so the cells get other numbers), and the block still covers the same cells
  const old = new Map(await Promise.all(all.map(async (t) => [t, await boxOf(t)] as const)));
  await click(0, 0);
  await kb.press('F5');
  await kb.press('F5');
  await kb.press('ArrowDown');
  await kb.press('ArrowDown');
  await imeKey('KeyH');
  await waitFor('first column divided', async () => even(await Promise.all(['a0', 'b0', 'c0'].map(async (t) => (await boxOf(t)).height)), 1));
  for (const t of all.filter((x) => !x.endsWith('0'))) {
    const [was, now] = [old.get(t)!, await boxOf(t)];
    assert.ok(Math.abs(was.top - now.top) <= 1.5 && Math.abs(was.height - now.height) <= 1.5, `${t} stayed: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`);
  }
  await sameTables('first column divided');
  const order = (l: TestCell[]) => l.map((c) => `${c.row},${c.col}:${c.text}`).join(' ');
  assert.equal(order((await tables(kim))[0]!), order((await tables())[0]!), 'the cells come in the same order for everybody');
  await kb.press('Delete');
  await waitFor('the same cells emptied', async () => {
    const left = (await tables(kim))[0]!.map((c) => c.text).filter(Boolean).sort();
    return String(left) === String(all.filter((x) => !x.endsWith('0')).sort());
  });
  await chord(h, ['Control'], 'KeyZ');
  await waitFor('texts back', async () => (await tables(kim))[0]!.every((c) => c.text));
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('first column back', full);
  // two cells of one row with the menu's command, by the other person
  // (the host's caret leaves the table: while it is in there, others are told so, as with 셀 합치기)
  await leaveTable(h, kim);
  await kim.page.bringToFront();
  const from = await boxOf('b0', kim);
  const to = await boxOf('b1', kim);
  const o = (await kim.page.evaluate(() => { const r = document.getElementById('scroll-content')!.getBoundingClientRect(); return { x: r.left, y: r.top }; })) as { x: number; y: number };
  const mid = (b: typeof from) => [o.x + b.left + b.width / 2, o.y + b.top + b.height / 2] as const;
  await kim.page.mouse.click(...mid(from));
  await sleep(150);
  await kim.page.mouse.move(...mid(from));
  await kim.page.mouse.down();
  await kim.page.mouse.move(...mid(to), { steps: 6 });
  await kim.page.mouse.up();
  await sleep(150);
  assert.ok(await kim.page.evaluate(() => (window as Any).__rhwpCowork.command('table:cell-width-equal')), 'the command runs from the menu');
  await waitFor('two cells of a row equally wide', async () => even([(await boxOf('b0')).width, (await boxOf('b1')).width], 0.5));
  assert.ok(Math.abs((await boxOf('a0')).width - old.get('a0')!.width) <= 0.5, 'the row above kept its widths');
  await sameTables('two cells of a row');
  await chord(kim, ['Control'], 'KeyZ');
  await gridIs('two cells back', full);
  await leaveTable(kim, h);
  await h.page.bringToFront();
  // one cell alone: told why nothing happens, and nothing is typed
  await click(1, 1);
  await kb.press('F5');
  await kb.press('h');
  await waitFor('told to choose more cells', () => h.page.evaluate(() => (window as Any).__toasts.some((t: string) => t.includes('두 칸 이상'))));
  await h.page.evaluate(() => ((window as Any).__toasts = []));
  await gridIs('one cell alone', full);
  await waitFor('sizes as before', async () => String(await widths()) === String(w3) && String(await heights()) === String(h3));
  console.log('✔ tables: H and W make the cells of a block equally high and wide (F5, mouse, Korean IME, menu), the block stays, one undo step each');

  // a block of cells: cut, paste from the caret on, undo
  await block([0, 1], [1, 2]);
  await chord(h, ['Control'], 'KeyX');
  await gridIs('block cut', 'a0|||a3 / b0|||b3 / c0|c1|c2|c3');
  await click(1, 0);
  await chord(h, ['Control'], 'KeyV');
  await gridIs('block pasted', 'a0|||a3 / a1|a2||b3 / b1|b2|c2|c3');
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('paste undone', 'a0|||a3 / b0|||b3 / c0|c1|c2|c3');
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('cut undone', full);
  await click(2, 0);
  await kb.press('F5');
  await sleep(100);
  await chord(h, ['Control'], 'KeyX');
  await gridIs('F5 cell cut', 'a0|a1|a2|a3 / b0|b1|b2|b3 / |c1|c2|c3');
  await click(2, 3);
  await kb.type('!');
  await gridIs('typing goes on', 'a0|a1|a2|a3 / b0|b1|b2|b3 / |c1|c2|c3!');
  await sameTables('cells');
  console.log('✔ tables: a block of cells cut (Ctrl+X, mouse block and F5), pasted from the caret on, undone');

  // letters with a block of cells, as in Hangul (user report 2026-12-31: L was typed into the cell)
  const dialogShown = () => h.page.evaluate(() => {
    const d = [...document.querySelectorAll('.modal-overlay')].at(-1);
    return d ? `${d.querySelector('.dialog-title')!.textContent!.replace('×', '')} ${d.querySelector('.dialog-tab.active')?.textContent}` : '';
  });
  const now = 'a0|a1|a2|a3 / b0|b1|b2|b3 / |c1|c2|c3!';
  for (const [key, want] of [['KeyL', '셀 테두리/배경 테두리'], ['KeyC', '셀 테두리/배경 배경'], ['KeyB', '셀 테두리/배경 테두리'], ['KeyF', '셀 테두리/배경 배경'], ['KeyP', '표/셀 속성 셀']] as const) {
    for (const press of [() => kb.press(key), () => imeKey(key)]) {
      await block([0, 1], [1, 2]);
      await press();
      await waitFor(`${key}: ${want}`, async () => (await dialogShown()) === want, 5_000);
      await kb.press('Escape');
      await waitFor(`${key}: closed`, async () => (await dialogShown()) === '', 5_000);
    }
  }
  await gridIs('no letter typed', now);
  /** The block's colour, through the dialog of `key`: C = each cell its own, F = one for all of them ("하나의 셀처럼 적용"). */
  const colour = async (key: 'KeyC' | 'KeyF', value: string) => {
    await kb.press(key);
    await waitFor('셀 테두리/배경', async () => (await dialogShown()) !== '', 5_000);
    await h.page.evaluate((v: string) => {
      const d = [...document.querySelectorAll('.modal-overlay')].at(-1)!;
      const input = d.querySelector('.dialog-tab-panel[data-tab="background"] input[type=color]') as HTMLInputElement;
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      (d.querySelector('.dialog-footer button') as HTMLElement).click();
    }, value);
  };
  /** The colours everybody sees in table `n`, a letter for each cell. */
  const fillsAre = async (what: string, want: string, n = 0) => {
    let got: string[] = [];
    await waitFor(`${what}: colours ${want}`, async () => {
      got = await Promise.all(peers.map(async (q) => ((await tables(q))[n] ?? []).map((c) => ({ '#ffcc00': 'Y', '#00ccff': 'B' })[String(c.look.fill)] ?? (c.look.fill ? '?' : '.')).join('')));
      return got.every((g) => g === want);
    }, 8_000).catch((e) => {
      throw new Error(`${e.message}\n  got ${got.join(' and ')}`);
    });
  };
  await block([0, 1], [1, 1]);
  await colour('KeyC', '#ffcc00');
  await fillsAre('C', '.Y...Y......');
  await block([1, 2], [2, 3]);
  await colour('KeyF', '#00ccff');
  await fillsAre('F', '.Y...YBB..BB');
  // copied cells take their colours along, onto other cells too (user report 2026-12-31)
  await block([1, 1], [1, 2]);
  await chord(h, ['Control'], 'KeyC');
  await sleep(200);
  await click(2, 0);
  await chord(h, ['Control'], 'KeyV');
  await gridIs('cells pasted onto others', 'a0|a1|a2|a3 / b0|b1|b2|b3 / b1|b2|c2|c3!');
  await fillsAre('cells pasted onto others', '.Y...YBBYBBB');
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('undone', now);
  await fillsAre('undone', '.Y...YBB..BB');
  // copied in Hangul, pasted into a cell: rhwp lost the caret, and nothing was pasted
  await h.page.evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '한글에서');
    clipboardData.setData('text/html', '<html><body><p>한글에서</p></body></html><!--[data-hwpjson]{"cs":{}}-->');
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await gridIs('pasted from Hangul', now.replace('|c1', '한글에서|c1'));
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('undone', now);
  console.log('✔ tables: L, C, B, F, P with a block of cells open their dialogs (Korean IME too); copied cells bring their colours; a paste from Hangul into a cell');

  // 테두리 (user report 2026-12-31): outside and inside of the block apart, the colours of the cells stay, one undo step
  /** Width index of the lines of the four cells of the block 0,1 - 1,2: left right top bottom, on every PC. */
  const linesAre = async (what: string, want: string) => {
    let got: string[] = [];
    await waitFor(`${what}: lines ${want}`, async () => {
      got = await Promise.all(peers.map(async (q) => (await tables(q))[0]!.filter((c) => c.row < 2 && (c.col === 1 || c.col === 2))
        .map((c) => ['Left', 'Right', 'Top', 'Bottom'].map((side) => { const l = (c.look.props as Any)[`border${side}`]; return l.type === 1 ? l.width : `(${l.type})`; }).join('')).join(' ')));
      return got.every((g) => g === want);
    }, 8_000).catch((e) => {
      throw new Error(`${e.message}\n  got ${got.join(' and ')}`);
    });
  };
  /** The focus goes on with Tab until it is on the item called `name`. */
  const tabTo = async (name: string) => {
    for (let i = 0; i < 40; i++) {
      if ((await h.page.evaluate(() => { const a = document.activeElement!; return a.getAttribute('aria-label') ?? a.textContent!.trim(); })) === name) return;
      await kb.press('Tab');
    }
    throw new Error(`Tab does not reach ${name}`);
  };
  await linesAre('before', '1111 1111 1111 1111');
  await block([0, 1], [1, 2]);
  await kb.press('KeyL');
  await waitFor('셀 테두리/배경', async () => (await dialogShown()) !== '', 5_000);
  await tabTo('바깥쪽'); // keys only
  await kb.press('Space');
  await h.page.select('.rc-bd select', '7'); // 0.5 mm goes to the pressed button at once (선 모양 바로 적용)
  await tabTo('안쪽');
  await kb.press('Space');
  await h.page.click('.rc-bd-types input[aria-label="파선"]'); // to all that are down
  await tabTo('바깥쪽');
  await kb.press('Space'); // off: the old lines
  await kb.press('Enter'); // on a button of the dialog Enter presses that
  await kb.press('Space');
  await tabTo('확인');
  await kb.press('Enter');
  await linesAre('안쪽', '1(2)1(2) (2)11(2) 1(2)(2)1 (2)1(2)1');
  await fillsAre('안쪽', '.Y...YBB..BB');
  await chord(h, ['Control'], 'KeyZ');
  await linesAre('undone', '1111 1111 1111 1111');
  await fillsAre('undone', '.Y...YBB..BB');
  await block([0, 1], [1, 2]);
  await kb.press('KeyL');
  await waitFor('셀 테두리/배경', async () => (await dialogShown()) !== '', 5_000);
  await h.page.select('.rc-bd select', '7');
  await h.page.click('.rc-bd-btn[title="바깥쪽"]');
  await h.page.click('.modal-overlay .dialog-btn-primary');
  await linesAre('바깥쪽', '7171 1771 7117 1717'); // over the coloured area of F as well, whose own lines gave way
  const zoneLines = async (q: Client) => (await tables(q))[0]!.filter((c) => c.row === 1 && c.col === 2).map((c) => { const z = c.look.zone as Any; return [z.borderLeft.type, z.borderTop.type]; }).join();
  if ((await zoneLines(h)) !== (await zoneLines(kim))) throw new Error('the zones differ');
  await fillsAre('바깥쪽', '.Y...YBB..BB');
  await chord(h, ['Control'], 'KeyZ');
  await linesAre('undone', '1111 1111 1111 1111');
  await sameTables('borders');
  console.log('✔ tables: 테두리 of a block: 바깥쪽 and 안쪽 apart, buttons by mouse and keys, the colours of the cells stay, one undo step');

  // 표/셀 속성 (P) is for all cells of the block (user report 2026-12-31), and changes only what was changed in it
  const cellTab = (what: 'button' | 'check' | 'number' | 'shown', name: string, value = '') =>
    h.page.evaluate((w: string, n: string, v: string) => {
      const p = document.querySelector('.tcp-dialog .dialog-tab-panel[data-tab=cell]')!;
      const active = [...p.querySelectorAll('.dialog-btn-group')][0]!.querySelector('.active')?.textContent ?? '';
      if (w === 'button') ([...p.querySelectorAll('button')].find((b) => b.textContent === n) as HTMLElement).click();
      if (w === 'check') ([...p.querySelectorAll('label.dialog-checkbox')].find((l) => l.textContent!.includes(n))!.querySelector('input') as HTMLElement).click();
      if (w === 'number') ([...p.querySelectorAll('input[type=number]')][['너비', '높이', '왼쪽', '오른쪽', '위쪽', '아래쪽'].indexOf(n)] as HTMLInputElement).value = v;
      return active;
    }, what, name, value);
  const props = async () => {
    await kb.press('KeyP');
    await h.page.waitForSelector('.tcp-dialog .rc-cp-note', { timeout: 5_000 });
  };
  const okProps = () => h.page.click('.tcp-dialog .dialog-btn-primary');
  /** Vertical alignment (0 1 2, + with margins of its own) of every cell, on every PC. */
  const alignsAre = async (what: string, want: string) => {
    let got: string[] = [];
    await waitFor(`${what}: ${want}`, async () => {
      got = await Promise.all(peers.map(async (q) => (await tables(q))[0]!.map((c) => `${(c.look.props as Any).verticalAlign}${(c.look.props as Any).applyInnerMargin ? '+' : ''}`).join('')));
      return got.every((g) => g === want);
    }, 8_000).catch((e) => {
      throw new Error(`${e.message}\n  got ${got.join(' and ')}`);
    });
  };
  await alignsAre('before', '111111111111');
  await block([0, 1], [1, 2]);
  await props();
  await cellTab('button', '아래쪽');
  await okProps();
  await alignsAre('아래쪽', '122112211111');
  await block([0, 0], [2, 1]);
  await props();
  assert.equal(await cellTab('shown', ''), '', 'the cells differ: no alignment is shown');
  await cellTab('check', '안 여백');
  await cellTab('number', '왼쪽', '3.0');
  await okProps();
  await alignsAre('안 여백', '1+2+211+2+211+1+11');
  await fillsAre('안 여백', '.Y...YBB..BB');
  const [w4, h4] = [await widths(), await heights()];
  await block([1, 1], [1, 2]);
  await props();
  await cellTab('check', '셀 크기');
  await cellTab('number', '너비', '25.0');
  await cellTab('number', '높이', '14.0');
  await okProps();
  await waitFor('셀 크기: whole columns and rows', async () => {
    const [w, hh] = [await widths(), await heights()];
    return Math.abs(w[1]! - 7087) < 2 && Math.abs(w[2]! - 7087) < 2 && w[0] === w4[0] && w[3] === w4[3] && Math.abs(hh[1]! - 52.9) < 1.5 && hh[0] === h4[0] && hh[2] === h4[2];
  }, 8_000);
  await sameTables('표/셀 속성');
  await chord(h, ['Control'], 'KeyZ');
  await waitFor('sizes back', async () => String(await widths()) === String(w4) && String(await heights()) === String(h4));
  await chord(h, ['Control'], 'KeyZ');
  await alignsAre('margins back', '122112211111');
  await chord(h, ['Control'], 'KeyZ');
  await alignsAre('alignment back', '111111111111');
  await block([0, 1], [1, 2]);
  await props();
  await okProps(); // nothing changed: nothing to undo
  await sleep(300);
  await sameTables('표/셀 속성, nothing changed');
  console.log('✔ tables: 표/셀 속성 changes all cells of a block, only what was changed; sizes go to whole rows and columns; one undo step each');

  // the whole table copied: the pasted one has the same widths, looks and texts
  await pick();
  await chord(h, ['Control'], 'KeyC');
  await sleep(200);
  await kb.press('Escape');
  await chord(h, ['Control'], 'End');
  await kb.press('Enter');
  await chord(h, ['Control'], 'KeyV');
  await gridIs('table pasted', 'a0|a1|a2|a3 / b0|b1|b2|b3 / |c1|c2|c3!', 1);
  const [first, second] = await tables();
  assert.deepEqual(second!.map((c) => [c.row, c.col, c.text, c.look]), first!.map((c) => [c.row, c.col, c.text, c.look]), 'the pasted table looks like the copied one');
  assert.deepEqual(second!.map((c) => [Math.round(c.box.left), Math.round(c.box.width), Math.round(c.box.height)]), first!.map((c) => [Math.round(c.box.left), Math.round(c.box.width), Math.round(c.box.height)]), 'and is drawn like it');
  await sameTables('pasted');
  // ... cut away and put back, before the host has answered for the table just selected (a slow network)
  await h.page.evaluate(() => {
    const { session } = (window as Any).__rhwpCowork;
    session.requestLock = async (t: unknown) => {
      await new Promise((r) => setTimeout(r, 500));
      return Object.getPrototypeOf(session).requestLock.call(session, t);
    };
  });
  await pick(1);
  await chord(h, ['Control'], 'KeyX');
  await gridIs('table cut', '', 1);
  await h.page.evaluate(() => delete (window as Any).__rhwpCowork.session.requestLock);
  await chord(h, ['Control'], 'KeyZ');
  await gridIs('table back', 'a0|a1|a2|a3 / b0|b1|b2|b3 / |c1|c2|c3!', 1);
  // a block of cells pasted outside a table becomes one of the same widths
  await block([0, 2], [1, 3]);
  await chord(h, ['Control'], 'KeyC');
  await sleep(200);
  await kb.press('Escape');
  await chord(h, ['Control'], 'End');
  await kb.press('Enter');
  await chord(h, ['Control'], 'KeyV');
  await gridIs('block as a table', 'a2|a3 / b2|b3', 2);
  await fillsAre('block as a table', '..BB', 2);
  assert.deepEqual(await widths(2), (await widths()).slice(2), 'with the widths of its cells');
  await sameTables('all');
  assert.deepEqual(await h.page.evaluate(() => (window as Any).__toasts), [], 'no complaints');
  console.log('✔ tables: a pasted table has the widths, heights and looks of the copied one; cut and undone; a block becomes a table');
}

await (values.locks ? ownSession({ maxHoldMs: 3_000, yieldMs: 1_500 }, locksChecks) : values.tables ? ownSession({}, tablesChecks) : main());
