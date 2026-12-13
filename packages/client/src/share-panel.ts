// Co-editing panel: connection status, participants (author colors = highlight
// legend), highlight toggle, confirmed versions; for the host also the invite
// link, participant management, save and end (admin API, loopback only).

import type { UserInfo } from '../../protocol/src/index.ts';
import type { HighlightOverlay } from './overlays.ts';
import type { CoworkSession } from './session.ts';

interface AdminState {
  invite: { token: string; expiresAt: number; revoked: boolean; url: string };
  lan: { current: string; all: Array<{ address: string; name: string; virtual?: boolean }>; port: number };
  users: Array<UserInfo & { ip: string }>;
  saved: { path: string; seq: number; ts: number } | null;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { cls?: string } = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  el.append(...kids);
  return el;
}

function dot(color: string): HTMLElement {
  const el = h('i', { cls: 'rc-dot' });
  el.style.background = color;
  return el;
}

function time(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function admin(path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/admin/${path}`, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as Record<string, unknown>;
}

const ROLE: Record<string, string> = { host: '호스트', admin: '관리자', editor: '' };

export class SharePanel {
  private session: CoworkSession;
  private highlights: HighlightOverlay;
  private root: HTMLDivElement;
  private body: HTMLDivElement;
  private status: HTMLSpanElement;
  private open = false;
  private adminState: AdminState | null = null;
  private statusText = '연결 중…';

  constructor(session: CoworkSession, highlights: HighlightOverlay) {
    this.session = session;
    this.highlights = highlights;
    this.status = h('span', { cls: 'rc-status' });
    const toggle = h('button', { cls: 'rc-chip', type: 'button', title: '공동편집' }, this.status);
    toggle.addEventListener('click', () => {
      this.open = !this.open;
      if (this.open && this.isHost()) void this.refreshAdmin();
      this.render();
    });
    this.body = h('div', { cls: 'rc-panel-body' });
    this.root = h('div', { cls: 'rc-panel' }, toggle, this.body);
    // keep clicks in the panel away from the editor's focus handling
    this.root.addEventListener('mousedown', (e) => e.stopPropagation());
    document.body.appendChild(this.root);
    window.setInterval(() => {
      if (this.open && this.isHost()) void this.refreshAdmin();
    }, 15_000);
    this.render();
  }

  setStatus(text: string): void {
    this.statusText = text;
    this.render();
  }

  private isHost(): boolean {
    return this.session.you?.role === 'host';
  }

  private isAdmin(): boolean {
    const r = this.session.you?.role;
    return r === 'host' || r === 'admin';
  }

  private async refreshAdmin(): Promise<void> {
    try {
      const r = await admin('state');
      if (r.ok) this.adminState = r as unknown as AdminState;
    } catch {
      this.adminState = null;
    }
    this.render();
  }

  private async act(path: string, body: Record<string, unknown>, done?: (r: Record<string, unknown>) => void): Promise<void> {
    try {
      const r = await admin(path, body);
      if (r.ok && 'invite' in r) this.adminState = r as unknown as AdminState;
      done?.(r);
      if (!r.ok) window.dispatchEvent(new CustomEvent('cowork-toast', { detail: String(r.error ?? '요청이 거절되었습니다.') }));
    } catch (err) {
      window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `요청 실패: ${(err as Error).message}` }));
    }
    this.render();
  }

  render(): void {
    const online = this.session.online;
    const n = this.session.users.filter((u) => u.connected).length;
    this.status.textContent = `${online ? '●' : '○'} ${online ? `공동편집 · ${n}명` : this.statusText}`;
    this.status.dataset.state = online ? 'online' : 'offline';
    this.body.hidden = !this.open;
    if (!this.open) return;
    this.body.replaceChildren(...this.sections());
  }

  private sections(): HTMLElement[] {
    const out: HTMLElement[] = [];
    const doc = this.session.doc;
    if (doc) out.push(h('div', { cls: 'rc-doc' }, doc.name));

    // participants = author legend
    const list = h('ul', { cls: 'rc-users' });
    for (const u of this.session.users) {
      const li = h('li', {}, dot(u.color), `${u.name}${u.id === this.session.you?.id ? ' (나)' : ''}`);
      if (ROLE[u.role]) li.append(h('small', {}, ROLE[u.role]!));
      if (!u.connected) li.classList.add('rc-off');
      if (this.isHost() && u.role !== 'host') {
        const mk = h('button', { type: 'button', textContent: u.role === 'admin' ? '관리자 해제' : '관리자 지정' });
        mk.addEventListener('click', () => void this.act('role', { id: u.id, role: u.role === 'admin' ? 'editor' : 'admin' }));
        const kick = h('button', { type: 'button', textContent: '내보내기' });
        kick.addEventListener('click', () => {
          if (confirm(`${u.name}님을 공동편집에서 내보낼까요?`)) void this.act('kick', { id: u.id });
        });
        li.append(mk, kick);
      }
      list.appendChild(li);
    }
    out.push(h('section', {}, h('h4', {}, '참여자 (작성자 색)'), list));

    const hl = h('input', { type: 'checkbox', checked: this.highlights.enabled });
    hl.addEventListener('change', () => this.highlights.setEnabled(hl.checked));
    out.push(h('label', { cls: 'rc-row' }, hl, ' 작성자 하이라이트 보기'));

    // confirmed versions
    const cps = this.session.checkpoints;
    const cpList = h('ul', { cls: 'rc-cps' });
    for (const c of [...cps].reverse().slice(0, 10)) {
      cpList.appendChild(h('li', {}, `확인 v${c.n} · ${time(c.ts)} · ${c.byName}${c.memo ? ` · ${c.memo}` : ''}`));
    }
    const cpSection = h('section', {}, h('h4', {}, '확인한 버전'));
    if (this.isAdmin()) {
      const btn = h('button', { type: 'button', cls: 'rc-primary', textContent: '현재 버전 확인' });
      btn.title = '지금 문서를 확인본으로 저장하고, 작성자 하이라이트를 초기화합니다.';
      btn.addEventListener('click', () => {
        const memo = prompt('확인 메모(선택):', '');
        if (memo === null) return;
        this.session.checkpoint(memo.trim() || undefined);
      });
      cpSection.appendChild(btn);
    }
    cpSection.appendChild(cps.length ? cpList : h('p', { cls: 'rc-muted' }, '아직 확인한 버전이 없습니다.'));
    out.push(cpSection);

    if (this.isHost()) out.push(this.hostSection());
    return out;
  }

  private hostSection(): HTMLElement {
    const s = this.adminState;
    const sec = h('section', { cls: 'rc-host' }, h('h4', {}, '공유'));
    if (!s) {
      sec.appendChild(h('p', { cls: 'rc-muted' }, '불러오는 중…'));
      return sec;
    }
    const link = h('input', { readOnly: true, value: s.invite.revoked ? '(링크 중지됨)' : s.invite.url, cls: 'rc-link' });
    const copy = h('button', { type: 'button', textContent: '복사' });
    copy.addEventListener('click', () => {
      link.select();
      void navigator.clipboard?.writeText(link.value).catch(() => document.execCommand('copy'));
    });
    sec.append(h('div', { cls: 'rc-row' }, link, copy));
    const left = Math.max(0, Math.round((s.invite.expiresAt - Date.now()) / 60_000));
    sec.append(h('p', { cls: 'rc-muted' }, s.invite.revoked ? '새 참여가 중지되었습니다.' : `링크 유효: ${time(s.invite.expiresAt)}까지 (${left}분 남음)`));

    const extend = h('button', { type: 'button', textContent: '30분 연장' });
    extend.addEventListener('click', () => void this.act('invite/extend', { minutes: 30 }));
    const reissue = h('button', { type: 'button', textContent: '새 링크' });
    reissue.addEventListener('click', () => {
      const drop = confirm('새 링크를 만듭니다. 기존 접속자도 내보낼까요?\n[확인] 내보내기  [취소] 기존 접속자는 유지');
      void this.act('invite/reissue', { minutes: 120, drop });
    });
    const revoke = h('button', { type: 'button', textContent: '참여 중지' });
    revoke.addEventListener('click', () => void this.act('invite/revoke', {}));
    sec.append(h('div', { cls: 'rc-row' }, extend, reissue, revoke));

    if (s.lan.all.length > 1) {
      const sel = h('select', {});
      for (const a of s.lan.all) sel.appendChild(h('option', { value: a.address, selected: a.address === s.lan.current }, `${a.address} (${a.name}${a.virtual ? ', 가상' : ''})`));
      sel.addEventListener('change', () => void this.act('lan', { address: sel.value }));
      sec.append(h('label', { cls: 'rc-row' }, '주소 ', sel));
    }

    const save = h('button', { type: 'button', textContent: '저장' });
    save.addEventListener('click', () =>
      void this.act('save', {}, (r) => {
        if (r.ok) window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `저장했습니다: ${String(r.path)}` }));
      }),
    );
    const ext = this.session.doc?.format ?? 'hwp';
    const final = h('button', { type: 'button', textContent: '한글 파일로 저장', title: `최종본을 .${ext} 파일로 저장합니다 (보안 프로그램이 암호화할 수 있음)` });
    final.addEventListener('click', () =>
      void this.act('final', {}, (r) => {
        if (r.ok) window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `한글 파일로 저장했습니다: ${String(r.path)}` }));
      }),
    );
    const end = h('button', { type: 'button', textContent: '세션 종료' });
    end.addEventListener('click', () => {
      if (!confirm('문서를 저장하고 공동편집을 끝낼까요? 모든 참여자의 연결이 끊어집니다.')) return;
      const withFinal = confirm(`최종본을 한글 파일(.${ext})로도 저장할까요?\n[확인] 한글 파일로도 저장  [취소] 중간 저장 파일(.json)만`);
      void this.act('end', { final: withFinal });
    });
    sec.append(h('div', { cls: 'rc-row' }, save, final, end));
    if (s.saved) sec.append(h('p', { cls: 'rc-muted' }, `마지막 저장: ${time(s.saved.ts)} — ${s.saved.path}`));
    return sec;
  }
}
