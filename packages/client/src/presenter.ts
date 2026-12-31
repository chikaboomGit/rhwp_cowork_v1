// Presenter mode (user request 2026-12-22): a button above the [공동편집] chip. Pressing it makes
// this person the presenter (taking it from whoever had it); everyone else is an attendee whose
// screen follows the presenter's: the spot at the centre of the presenter's screen is brought to
// the centre of theirs (each keeps its own zoom), gliding there rather than jumping (user request
// 2026-12-22: need not be instant, but smooth). Attendees may scroll away; the presenter's next
// move brings them back. The presenter ends it by pressing again; it also ends when they leave
// (hub.ts). Decisions 2026-12-22: end by pressing again, free scrolling, centre only.

import type { ViewSpot } from '../../protocol/src/index.ts';
import { onViewMove, scrollForSpot, setViewScroll, viewScroll, viewSpot } from './rhwp-adapter.ts';
import type { CoworkSession } from './session.ts';

const GAP_PX = 6;
/** The presenter's screen goes out at most this often while it moves (the last position always). */
const SEND_MS = 120;
/** An attendee's screen glides to each new position in this time (a new one on the way starts from where it is). */
const GLIDE_MS = 300;
/** Farther than this many screen heights: jump to near the target first, then glide the rest. */
const JUMP_SCREENS = 2;

export function installPresenter(session: CoworkSession): void {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'rc-present';
  const role = document.createElement('span');
  const who = document.createElement('small');
  btn.append(role, who);
  // keep the caret (and the IME) in the document: the button never takes the focus
  btn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener('click', () => {
    const me = session.you?.id;
    session.setPresenting(!(me && session.presenter === me));
  });
  document.body.appendChild(btn);

  const isMe = () => Boolean(session.you && session.presenter === session.you.id);

  const render = () => {
    const online = session.online;
    const p = session.presenter;
    btn.disabled = !online;
    btn.dataset.role = !online || !p ? 'none' : isMe() ? 'presenter' : 'attendee';
    if (!online || !p) {
      role.textContent = '발표자 모드';
      who.textContent = '';
      btn.title = online ? '누르면 발표자가 됩니다. 다른 사람의 화면이 내 화면 위치를 따라옵니다.' : '연결되면 쓸 수 있습니다.';
    } else if (isMe()) {
      role.textContent = '발표자';
      who.textContent = '';
      btn.title = '발표 중입니다. 다른 사람의 화면이 내 화면 위치를 따라옵니다. 다시 누르면 발표자 모드를 끝냅니다.';
    } else {
      const name = session.users.find((u) => u.id === p)?.name ?? '';
      role.textContent = '참석자';
      who.textContent = name ? ` · ${name} 발표` : '';
      btn.title = `${name ? `${name} 님의` : '발표자의'} 화면 위치를 따라갑니다. 누르면 내가 발표자가 됩니다.`;
    }
  };

  // presenter: send where the screen is, at most every SEND_MS, the last position always
  let lastSent = '';
  let timer = 0;
  const sendNow = () => {
    timer = 0;
    if (!isMe()) return;
    const spot = viewSpot();
    if (!spot) return;
    const key = `${spot.page}:${spot.x}:${spot.y}`;
    if (key === lastSent) return;
    lastSent = key;
    session.sendView(spot);
  };
  onViewMove(() => {
    if (isMe() && !timer) timer = window.setTimeout(sendNow, SEND_MS);
  });

  // attendee: glide to the presenter's spot (ease-out); before the first layout, try again for a few seconds
  let pending: ViewSpot | null = null;
  let tries = 0;
  let retry = 0;
  let frame = 0;
  let glide: { from: { top: number; left: number }; to: { top: number; left: number }; start: number; at: number } | null = null;
  const step = (now: number) => {
    frame = 0;
    const g = glide;
    if (!g) return;
    if (Math.abs((viewScroll()?.top ?? g.at) - g.at) > 2) {
      glide = null; // the attendee scrolled meanwhile: theirs, until the presenter moves again
      return;
    }
    const t = Math.min(1, (now - g.start) / GLIDE_MS);
    const e = 1 - (1 - t) ** 3;
    setViewScroll(g.from.top + (g.to.top - g.from.top) * e, g.from.left + (g.to.left - g.from.left) * e);
    g.at = viewScroll()?.top ?? g.at;
    if (t < 1) frame = requestAnimationFrame(step);
    else glide = null;
  };
  const follow = () => {
    retry = 0;
    if (!pending || isMe() || !session.presenter) {
      pending = null;
      return;
    }
    const to = scrollForSpot(pending);
    const now = viewScroll();
    if (!to || !now) {
      if (++tries > 20) pending = null;
      else retry = window.setTimeout(follow, 250);
      return;
    }
    pending = null;
    let from = { top: now.top, left: now.left };
    const far = JUMP_SCREENS * now.height;
    if (Math.abs(to.top - from.top) > far) {
      from = { top: to.top - Math.sign(to.top - from.top) * now.height, left: to.left };
      setViewScroll(from.top, from.left);
    }
    glide = { from, to, start: performance.now(), at: viewScroll()?.top ?? from.top };
    if (!frame) frame = requestAnimationFrame(step);
  };

  session.on((e) => {
    switch (e.t) {
      case 'presenter':
        if (isMe() || !session.presenter) glide = null; // nothing to follow any more
        if (isMe()) {
          lastSent = '';
          sendNow();
        }
        render();
        return;
      case 'view':
        if (isMe()) return;
        pending = e.spot;
        tries = 0;
        window.clearTimeout(retry);
        follow();
        return;
      case 'status':
      case 'users':
      case 'ready':
        render();
        return;
    }
  });
  render();

  // above the [공동편집] chip, right-aligned with it
  const place = () => {
    const chip = document.querySelector('.rc-chip');
    const r = chip?.getBoundingClientRect();
    if (!r || !r.height) return;
    btn.style.right = `${Math.max(0, window.innerWidth - r.right)}px`;
    btn.style.bottom = `${Math.max(0, window.innerHeight - r.top + GAP_PX)}px`;
  };
  place();
  window.addEventListener('resize', place);
  const chip = document.querySelector('.rc-chip');
  if (chip && 'ResizeObserver' in window) new ResizeObserver(place).observe(chip);
}
