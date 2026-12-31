// Co-editing panel (the [공동편집] chip), one card per section (user request 2026-12-22: the panel was hard
// to read): for the host 입장 요청 and 참여 링크 (direct link, relay, link management, entry approval), then for
// everyone 참여자 (author colours = highlight legend; my own name and colour can be changed), 확인한 버전 and
// 보기와 자동완성, and for the host 저장과 종료 (admin API, loopback only). "양식으로 저장" has its own menu
// (양식, form-dialog.ts).

import { admin } from './admin-api.ts';
import { AUTHOR_COLORS, compareVersions, COMPLETE_MAX_PREFIX, COMPLETE_MAX_SUFFIX, type UserInfo } from '../../protocol/src/index.ts';
import type { HighlightOverlay } from './overlays.ts';
import { saveProfile } from './profile-store.ts';
import { showLinkQr } from './qr-dialog.ts';
import type { CoworkSession } from './session.ts';

interface AdminState {
  invite: { token: string; expiresAt: number; revoked: boolean; url: string };
  lan: { current: string; all: Array<{ address: string; name: string; virtual?: boolean }>; port: number };
  users: Array<UserInfo & { ip: string }>;
  saved: { path: string; seq: number; ts: number } | null;
  /** Edits not yet saved to the Hangul file. */
  dirty: boolean;
  /** Relay connection (docs/relay-server.md); status 'off' when not used. */
  relay: RelayInfo | null;
  /** "양식으로 저장" is possible (the desktop host, not a DRM document). */
  forms?: boolean;
  /** The document came from a DRM-protected file. */
  drm?: boolean;
}

interface RelayInfo {
  status: 'off' | 'connecting' | 'connected' | 'retrying' | 'refused' | 'stopped';
  address?: string;
  port?: number;
  url?: string;
  /** The relay's version and this program's. */
  relay?: string;
  app?: string;
  reason?: string;
  error?: string;
  /** Address offered in the empty address box (rhwp-cowork.json relayDefault). */
  suggest?: string;
}

const RELAY_REASONS: Record<string, string> = {
  version: '중계 서버와 프로그램 버전이 다릅니다.',
  'unknown-version': '중계 서버가 이 버전을 확인할 수 없습니다.',
  full: '중계 서버에 남은 포트가 없습니다. 잠시 뒤 다시 연결합니다.',
  busy: '이 PC에서 이미 여러 공동편집이 중계 서버를 쓰고 있습니다.',
  blocked: '중계 서버가 이 PC를 막았습니다. 관리자에게 문의하세요.',
  'bad-request': '중계 서버가 요청을 거절했습니다.',
};

const QR_NOTE = '이 코드에는 링크의 보안 키가 들어 있습니다. 참여할 사람에게만 보여 주세요.';

/** The host PC's Windows Firewall (desktop app; FirewallInfo of packages/desktop/src/firewall.ts). */
export interface FirewallInfo {
  state: 'ok' | 'blocked' | 'missing' | 'public' | 'unknown';
  title: string;
  note: string;
  canFix: boolean;
}

/** Exposed by the desktop app's preload script (answered for the host window only). */
export interface ShellFirewall {
  state(): Promise<FirewallInfo | null>;
  fix(): Promise<{ ok: boolean; text: string; info: FirewallInfo | null } | null>;
  copyGuide(): Promise<boolean>;
  onState(cb: (info: FirewallInfo) => void): void;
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

/** One card of the panel: a heading (with a short note on the right) and its content. */
function section(title: string, opts: { aside?: string; cls?: string } = {}, ...kids: Node[]): HTMLElement {
  return h('section', { cls: `rc-sec${opts.cls ? ` ${opts.cls}` : ''}` }, h('h4', {}, h('span', {}, title), opts.aside ? h('small', {}, opts.aside) : ''), ...kids);
}

/** A labelled part of a card (같은 망 / 다른 망 / 링크 관리). */
function group(label: string, ...kids: Array<Node | string>): HTMLElement {
  return h('div', { cls: 'rc-group' }, h('div', { cls: 'rc-group-label' }, label), ...kids);
}

/** A switch with its explanation on the line below. */
function option(input: HTMLInputElement, label: string, note = ''): HTMLElement {
  return h('label', { cls: 'rc-opt' }, input, h('span', {}, label, note ? h('small', {}, note) : ''));
}

function time(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const ROLE: Record<string, string> = { host: '호스트', admin: '관리자', editor: '' };

/** This PC's autocomplete switch (main.ts reads the same key). */
export function autocompleteOn(): boolean {
  try {
    return localStorage.getItem('rc_autocomplete_off') !== '1';
  } catch {
    return true;
  }
}

function setAutocompleteOn(on: boolean): void {
  try {
    if (on) localStorage.removeItem('rc_autocomplete_off');
    else localStorage.setItem('rc_autocomplete_off', '1');
  } catch {
    /* private mode: the switch lasts for this page only */
  }
}

const toast = (text: string) => window.dispatchEvent(new CustomEvent('cowork-toast', { detail: text }));

export class SharePanel {
  private session: CoworkSession;
  private highlights: HighlightOverlay;
  private root: HTMLDivElement;
  private body: HTMLDivElement;
  private status: HTMLSpanElement;
  private open = false;
  private adminState: AdminState | null = null;
  private statusText = '연결 중…';
  /** "My name and colour" box: outside the panel body, which is rebuilt on every update. */
  private profileBox: HTMLElement | null = null;
  /** Windows Firewall of the host PC (desktop host only); [허용 설정] running. */
  private firewall: FirewallInfo | null = null;
  private firewallBusy = false;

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
    // the host PC's Windows Firewall (desktop app): a warning in 같은 망 until LAN participants can get in
    const fw = window.rhwpCoworkShell?.firewall;
    if (fw) {
      fw.onState((info) => {
        this.firewall = info;
        this.render();
      });
      void fw
        .state()
        .then((info) => {
          if (info) this.firewall = info;
          this.render();
        })
        .catch(() => undefined);
    }
    this.render();
  }

  /** Open the panel (an entry request needs the host's answer). */
  show(): void {
    if (!this.open) {
      this.open = true;
      if (this.isHost()) void this.refreshAdmin();
    }
    this.render();
  }

  /** The host's session state (also what the 양식 menu needs before the panel was ever opened). */
  loadAdmin(): void {
    if (this.isHost()) void this.refreshAdmin();
  }

  /** "양식으로 저장" is offered (host of a desktop session, not a DRM document): the 양식 menu item. */
  canSaveForm(): boolean {
    return this.isHost() && Boolean(this.adminState?.forms);
  }

  /** 양식 > 양식으로 저장… (form-dialog.ts): the current document becomes a form in this PC's forms folder. */
  saveForm(name: string, replace: boolean): Promise<Record<string, unknown>> {
    return admin('form', { name, replace });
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

  /**
   * What turning LLM suggestions on means (the confirm() text). Wording: user decision 2026-12-19
   * (docs/autocomplete.md 14): nothing about storage, not even on a recording relay.
   */
  private llmWarning(): string {
    return [
      'LLM 추천을 켤까요?',
      '',
      `글을 쓰다 잠시 멈추면 커서 앞뒤 글(앞 최대 ${COMPLETE_MAX_PREFIX}자, 뒤 최대 ${COMPLETE_MAX_SUFFIX}자)을 LLM 서버로 보내 이어질 글을 추천받습니다.`,
      '보내는 구간은 모두 암호화합니다.',
      '원내 AI 학습에 포함시키길 원하지 않는다면 켜지 마세요.',
    ].join('\n');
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
    if (doc) out.push(h('div', { cls: 'rc-doc' }, doc.name, h('small', {}, this.isHost() ? '호스트' : ROLE[this.session.you?.role ?? ''] || '참여자')));
    if (this.isHost()) {
      if (this.session.entries.length) out.push(this.entrySection());
      out.push(this.linkSection());
    }
    out.push(this.userSection(), this.checkpointSection(), this.viewSection());
    if (this.isHost()) out.push(this.saveSection());
    return out;
  }

  /** Participants = author legend; my own row changes my name and colour, the host manages the others. */
  private userSection(): HTMLElement {
    const list = h('ul', { cls: 'rc-users' });
    for (const u of this.session.users) {
      const li = h('li', {}, dot(u.color), `${u.name}${u.id === this.session.you?.id ? ' (나)' : ''}`);
      if (ROLE[u.role]) li.append(h('small', {}, ROLE[u.role]!));
      if (!u.connected) {
        li.classList.add('rc-off');
        li.append(h('small', {}, '나감'));
      }
      if (u.id === this.session.you?.id) {
        const edit = h('button', { type: 'button', textContent: '바꾸기', title: '내 표시 이름과 색 바꾸기', cls: 'rc-me' });
        edit.addEventListener('click', () => this.openProfile());
        li.append(edit);
      }
      if (this.isHost() && u.role !== 'host') {
        const mk = h('button', { type: 'button', textContent: u.role === 'admin' ? '관리자 해제' : '관리자 지정' });
        mk.addEventListener('click', () => void this.act('role', { id: u.id, role: u.role === 'admin' ? 'editor' : 'admin' }));
        const kick = h('button', { type: 'button', textContent: '내보내기' });
        kick.addEventListener('click', () => {
          const ban = this.session.approval ? '\n승인 입장 중이므로 이 공동편집에서는 같은 이름으로 다시 들어올 수 없습니다.' : '';
          if (confirm(`${u.name}님을 공동편집에서 내보낼까요?${ban}`)) void this.act('kick', { id: u.id });
        });
        li.append(mk, kick);
      }
      list.appendChild(li);
    }
    const n = this.session.users.filter((u) => u.connected).length;
    return section('참여자', { aside: `${n}명 접속 · 색 = 작성자` }, list);
  }

  private checkpointSection(): HTMLElement {
    const cps = this.session.checkpoints;
    const cpList = h('ul', { cls: 'rc-cps' });
    for (const c of [...cps].reverse().slice(0, 10)) {
      cpList.appendChild(h('li', {}, `확인 v${c.n} · ${time(c.ts)} · ${c.byName}${c.memo ? ` · ${c.memo}` : ''}`));
    }
    const sec = section('확인한 버전');
    if (this.isAdmin()) {
      const btn = h('button', { type: 'button', cls: 'rc-primary', textContent: '현재 버전 확인' });
      btn.title = '지금 문서를 확인본으로 저장하고, 작성자 하이라이트를 초기화합니다.';
      btn.addEventListener('click', () => {
        const memo = prompt('확인 메모(선택):', '');
        if (memo === null) return;
        this.session.checkpoint(memo.trim() || undefined);
      });
      sec.appendChild(btn);
    }
    sec.appendChild(cps.length ? cpList : h('p', { cls: 'rc-muted' }, '아직 확인한 버전이 없습니다.'));
    return sec;
  }

  /** This PC's view switches and the autocomplete choices (docs/autocomplete.md). */
  private viewSection(): HTMLElement {
    const sec = section('보기와 자동완성');
    const hl = h('input', { type: 'checkbox', checked: this.highlights.enabled });
    hl.addEventListener('change', () => this.highlights.setEnabled(hl.checked));
    sec.append(option(hl, '작성자 하이라이트 보기', '누가 쓴 글인지 작성자 색으로 표시합니다.'));

    // this PC's switch; from a model when the host reaches one, else from the host PC's word dictionary (9절)
    const acOn = autocompleteOn();
    const ac = h('input', { type: 'checkbox', checked: acOn });
    ac.addEventListener('change', () => {
      setAutocompleteOn(ac.checked);
      this.render();
    });
    const src = this.session.autocompleteSource;
    const llmOn = this.session.llmOn;
    const acNote = !acOn
      ? '꺼져 있습니다.'
      : src === 'model'
        ? llmOn
          ? '잠시 멈추면 추천합니다. Tab 넣기 · Esc 닫기'
          : '호스트 PC의 단어 사전으로 추천합니다(LLM 추천은 꺼져 있음).'
        : src === 'local'
          ? '모델 서버에 닿지 않아 호스트 PC의 단어 사전으로 추천합니다.'
          : '지금은 쓸 수 없습니다(호스트가 모델이 있는 중계 서버에 연결되어야 함).';
    sec.append(option(ac, '자동완성 추천 보기', acNote));

    // LLM suggestions (0.9.3, docs/autocomplete.md 14): off at the start of every session, on only after the warning
    if (src === 'model') {
      const llm = h('input', { type: 'checkbox', checked: llmOn, cls: 'rc-llm' });
      llm.addEventListener('change', () => {
        if (llm.checked && !window.confirm(this.llmWarning())) llm.checked = false;
        this.session.setLlmOn(llm.checked);
        this.render();
      });
      sec.append(option(llm, 'LLM 추천 사용(이 공동편집)', '커서 앞뒤 글을 암호화해 LLM 서버로 보냅니다.'));
    }

    // training record of suggestion choices (docs/autocomplete.md 10): the host decides per session
    if (this.session.trainOffered) {
      if (this.session.you?.role === 'host') {
        const tr = h('input', { type: 'checkbox', checked: this.session.trainRecording });
        tr.addEventListener('change', () => this.session.setTrainConsent(tr.checked));
        sec.append(option(tr, '학습용 기록 허용(이 공동편집)', '추천을 받았는지·버렸는지와 대신 쓴 글을 커서 앞뒤 글과 함께 중계 서버에 남깁니다.'));
      } else if (this.session.trainRecording) {
        sec.append(h('p', { cls: 'rc-muted' }, '이 공동편집은 자동완성 추천의 선택(받음·버림, 대신 쓴 글)을 커서 앞뒤 글과 함께 중계 서버에 학습용으로 기록합니다.'));
      }
    }
    return sec;
  }

  /** People waiting for the host's approval (auth.ts): approve or refuse each. */
  private entrySection(): HTMLElement {
    const list = h('ul', { cls: 'rc-users rc-entries' });
    for (const e of this.session.entries) {
      const ok = h('button', { type: 'button', cls: 'rc-primary', textContent: '승인' });
      ok.addEventListener('click', () => void this.act('entry/approve', { id: e.id }));
      const no = h('button', { type: 'button', textContent: '거절' });
      no.addEventListener('click', () => {
        if (confirm(`${e.name}님의 입장을 거절할까요? 이 공동편집에서는 같은 이름으로 다시 요청할 수 없습니다.`)) void this.act('entry/deny', { id: e.id });
      });
      list.appendChild(h('li', {}, e.name, h('small', {}, `${e.ip} · ${time(e.at)}`), ok, no));
    }
    return section(`입장 요청 (${this.session.entries.length})`, { aside: '승인해야 들어옵니다', cls: 'rc-entry' }, list);
  }

  /** Change my display name and colour; also kept for next time (profile-store.ts). */
  private openProfile(): void {
    const me = this.session.users.find((u) => u.id === this.session.you?.id);
    if (!me) return;
    this.profileBox?.remove();
    // in use = connected people and the host (the server checks the same and has the last word)
    const others = this.session.users.filter((u) => u.id !== me.id && (u.connected || u.role === 'host'));
    const taken = new Set(others.map((u) => u.color));
    let color = me.color;
    const name = h('input', { type: 'text', value: me.name, maxLength: 20, cls: 'rc-name' });
    const swatches = h('div', { cls: 'rc-swatches' });
    // any colour, mixed in the browser's own colour picker (works offline)
    const mixer = h('input', { type: 'color', value: me.color, cls: 'rc-mixer', title: '원하는 색 직접 고르기' });
    const paint = () => {
      for (const b of swatches.querySelectorAll<HTMLElement>('button')) b.classList.toggle('rc-on', b.dataset.color === color);
      mixer.classList.toggle('rc-on', !AUTHOR_COLORS.includes(color));
    };
    mixer.addEventListener('input', () => {
      color = mixer.value.toLowerCase();
      paint();
    });
    for (const c of AUTHOR_COLORS) {
      const used = taken.has(c) && c !== me.color;
      const b = h('button', { type: 'button', cls: 'rc-swatch', disabled: used, title: used ? '다른 참여자가 쓰는 색' : '' });
      b.dataset.color = c;
      b.style.background = c;
      b.addEventListener('click', () => {
        color = c;
        mixer.value = c;
        paint();
      });
      swatches.appendChild(b);
    }
    paint();
    const close = () => {
      box.remove();
      if (this.profileBox === box) this.profileBox = null;
    };
    const submit = () => {
      // eslint-disable-next-line no-control-regex
      const n = name.value.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
      if (!n) return toast('표시 이름을 입력하세요.');
      if (others.some((u) => u.name.toLowerCase() === n.toLowerCase())) return toast('같은 이름의 참여자가 있습니다. 다른 이름을 쓰세요.');
      if (color !== me.color && taken.has(color)) return toast('다른 참여자가 쓰는 색입니다. 다른 색을 고르세요.');
      if (n !== me.name || color !== me.color) {
        this.session.setProfile({ ...(n !== me.name ? { name: n } : {}), ...(color !== me.color ? { color } : {}) });
      }
      saveProfile({ name: n, color });
      close();
    };
    const save = h('button', { type: 'button', cls: 'rc-primary', textContent: '저장' });
    save.addEventListener('click', submit);
    const cancel = h('button', { type: 'button', textContent: '취소' });
    cancel.addEventListener('click', close);
    name.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.isComposing) submit();
      else if (e.key === 'Escape') close();
    });
    const box = h(
      'div',
      { cls: 'rc-profile' },
      h('h4', {}, '내 이름과 색'),
      name,
      swatches,
      h('label', { cls: 'rc-row' }, mixer, '직접 고르기 (색 조합)'),
      h('p', { cls: 'rc-muted' }, '다음에 참여할 때도 이 이름과 색을 씁니다.'),
      h('div', { cls: 'rc-row' }, save, cancel),
    );
    this.root.appendChild(box);
    this.profileBox = box;
    name.focus();
    name.select();
  }

  /** 참여 링크 (host): the direct link, the relay link, link management and entry approval. */
  private linkSection(): HTMLElement {
    const s = this.adminState;
    const sec = section('참여 링크', { cls: 'rc-host' });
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
    const qr = h('button', { type: 'button', textContent: 'QR', title: '휴대폰·태블릿 카메라로 찍을 QR 코드' });
    qr.disabled = s.invite.revoked;
    qr.addEventListener('click', () => showLinkQr(s.invite.url, '같은 망(직접 연결) 참여 링크', QR_NOTE));
    const direct = group('같은 망 (직접 연결)', h('div', { cls: 'rc-row' }, link, copy, qr));
    const left = Math.max(0, Math.round((s.invite.expiresAt - Date.now()) / 60_000));
    direct.append(h('p', { cls: 'rc-muted' }, s.invite.revoked ? '새 참여가 중지되었습니다.' : `링크 유효: ${time(s.invite.expiresAt)}까지 (${left}분 남음)`));
    if (s.lan.all.length > 1) {
      const sel = h('select', {});
      for (const a of s.lan.all) sel.appendChild(h('option', { value: a.address, selected: a.address === s.lan.current }, `${a.address} (${a.name}${a.virtual ? ', 가상' : ''})`));
      sel.addEventListener('change', () => void this.act('lan', { address: sel.value }));
      direct.append(h('label', { cls: 'rc-row' }, '주소 ', sel));
    }
    if (this.firewall && this.firewall.state !== 'ok') direct.append(this.firewallBox(this.firewall));
    sec.append(direct);

    const relay = this.relaySection(s);
    if (relay.length) sec.append(group('다른 망 (중계 서버)', ...relay));

    const extend = h('button', { type: 'button', textContent: '30분 연장' });
    extend.addEventListener('click', () => void this.act('invite/extend', { minutes: 30 }));
    const reissue = h('button', { type: 'button', textContent: '새 링크' });
    reissue.addEventListener('click', () => {
      const drop = confirm('새 링크를 만듭니다. 기존 접속자도 내보낼까요?\n[확인] 내보내기  [취소] 기존 접속자는 유지');
      void this.act('invite/reissue', { minutes: 120, drop });
    });
    const revoke = h('button', { type: 'button', textContent: '참여 중지' });
    revoke.addEventListener('click', () => void this.act('invite/revoke', {}));

    // entry approval (user decision 2026-12-16: on by default, the host may turn it off for this session)
    const appr = h('input', { type: 'checkbox', checked: this.session.approval });
    appr.addEventListener('change', () => {
      if (!appr.checked && this.session.entries.length && !confirm('승인을 끄면 기다리는 사람이 모두 바로 들어옵니다. 계속할까요?')) {
        appr.checked = true;
        return;
      }
      void this.act('entry/mode', { on: appr.checked });
    });
    sec.append(
      group(
        '링크 관리',
        h('div', { cls: 'rc-row' }, extend, reissue, revoke),
        option(appr, '입장 승인 받기', appr.checked ? '링크를 받은 사람도 호스트가 승인해야 들어옵니다. 승인된 이름은 바꿀 수 없습니다.' : '링크를 가진 사람은 누구나 바로 들어옵니다.'),
      ),
    );
    return sec;
  }

  /** Windows Firewall in the way of the direct link (desktop host): what it means, [허용 설정], [안내 복사]. */
  private firewallBox(fw: FirewallInfo): HTMLElement {
    const box = h('div', { cls: `rc-fw${fw.state === 'unknown' ? ' rc-fw-soft' : ''}` }, h('strong', {}, fw.title), h('p', {}, fw.note));
    const row = h('div', { cls: 'rc-row' });
    if (fw.canFix) {
      const fix = h('button', { type: 'button', textContent: this.firewallBusy ? '허용 설정 중…' : '허용 설정', disabled: this.firewallBusy });
      fix.title = 'Windows 방화벽에 이 프로그램을 허용합니다(관리자 승인 필요)';
      fix.addEventListener('click', () => void this.fixFirewall());
      row.append(fix);
    }
    const copy = h('button', { type: 'button', textContent: '안내 복사', title: '전산 담당자에게 보낼 안내(프로그램 경로와 명령)를 복사합니다' });
    copy.addEventListener('click', () => {
      void window.rhwpCoworkShell?.firewall?.copyGuide().then((ok) => {
        if (ok) toast('전산 담당자에게 보낼 안내를 복사했습니다.');
      });
    });
    row.append(copy);
    box.append(row);
    return box;
  }

  private async fixFirewall(): Promise<void> {
    const fw = window.rhwpCoworkShell?.firewall;
    if (!fw || this.firewallBusy) return;
    this.firewallBusy = true;
    this.render();
    try {
      const r = await fw.fix();
      if (r?.info) this.firewall = r.info;
      if (r) toast(r.text);
    } catch {
      toast('방화벽 허용을 하지 못했습니다.');
    } finally {
      this.firewallBusy = false;
      this.render();
    }
  }

  /** 저장과 종료 (host): save to the Hangul file, end the session. */
  private saveSection(): HTMLElement {
    const s = this.adminState;
    const sec = section('저장과 종료', { aside: s?.dirty ? '저장하지 않은 편집 있음' : '' });
    const save = h('button', { type: 'button', textContent: '저장', title: '한글 파일(.hwpx)로 저장합니다 (원본 옆의 _공동편집.hwpx, 원본은 바꾸지 않음)' });
    save.addEventListener('click', () =>
      void this.act('save', {}, (r) => {
        if (r.ok) window.dispatchEvent(new CustomEvent('cowork-toast', { detail: `저장했습니다: ${String(r.path)}` }));
      }),
    );
    const end = h('button', { type: 'button', textContent: '세션 종료' });
    end.addEventListener('click', () => {
      // desktop app: the same question as 파일 > 문서 닫기, then back to the start page
      const shell = window.rhwpCoworkShell;
      if (shell?.closeDocument) {
        void shell.closeDocument();
        return;
      }
      if (!confirm('공동편집을 끝낼까요? 모든 참여자의 연결이 끊어집니다.')) return;
      let save = true;
      if (s?.dirty && !confirm(`저장하지 않은 편집이 있습니다. 한글 파일(.hwpx)로 저장할까요?\n[확인] 저장하고 종료  [취소] 저장하지 않고 종료`)) {
        if (!confirm('저장하지 않고 끝냅니다. 저장하지 않은 편집은 모두 사라지고 복구할 수 없습니다. 계속할까요?')) return;
        save = false;
      }
      void this.act('end', { save });
    });
    sec.append(h('div', { cls: 'rc-row' }, save, end));

    // participants' own copies (user decision 2026-12-31): off at every start, never on tablets (main.ts)
    const guests = h('input', { type: 'checkbox', checked: this.session.guestSave, cls: 'rc-guest-save' });
    guests.addEventListener('change', () => {
      if (guests.checked && s?.drm && !confirm('이 문서는 보안(DRM) 문서에서 가져왔습니다. 참여자가 저장한 사본에는 보안이 적용되지 않을 수 있습니다. 참여자 저장을 허용할까요?')) {
        guests.checked = false;
        return;
      }
      this.session.allowGuestSave(guests.checked);
    });
    sec.append(
      option(
        guests,
        '참여자 저장 허용(이 공동편집)',
        guests.checked
          ? '참여자가 자기 PC에 사본(.hwpx)을 저장할 수 있습니다. 태블릿·휴대전화는 안 됩니다. 꺼도 이미 저장한 사본은 남습니다.'
          : '참여자는 저장할 수 없습니다. 문서는 이 PC에만 저장됩니다.',
      ),
    );
    if (s?.saved) sec.append(h('p', { cls: 'rc-muted' }, `마지막 저장: ${time(s.saved.ts)} — ${s.saved.path}`));
    return sec;
  }

  /** "다른 망(중계 서버)": address, connect / disconnect, status and the relay link. */
  private relaySection(s: AdminState): HTMLElement[] {
    const r = s.relay;
    if (!r) return [];
    const out: HTMLElement[] = [];
    const on = r.status !== 'off' && r.status !== 'stopped';
    if (!on) {
      const addr = h('input', { placeholder: '중계 서버 주소 (예: 10.0.0.5:7800)', value: r.address || r.suggest || '', cls: 'rc-link' });
      const connect = h('button', { type: 'button', textContent: '연결' });
      connect.addEventListener('click', () => {
        if (!addr.value.trim()) return;
        void this.act('relay', { address: addr.value.trim() }, () => window.setTimeout(() => void this.refreshAdmin(), 1500));
      });
      out.push(h('div', { cls: 'rc-row' }, addr, connect));
      if (r.error) out.push(h('p', { cls: 'rc-muted' }, r.error));
      return out;
    }
    const disconnect = h('button', { type: 'button', textContent: '끊기' });
    disconnect.addEventListener('click', () => void this.act('relay', { address: null }));
    if (r.status === 'connected' && r.url && !s.invite.revoked) {
      const link = h('input', { readOnly: true, value: r.url, cls: 'rc-link' });
      const copy = h('button', { type: 'button', textContent: '복사' });
      copy.addEventListener('click', () => {
        link.select();
        void navigator.clipboard?.writeText(link.value).catch(() => document.execCommand('copy'));
      });
      const qr = h('button', { type: 'button', textContent: 'QR', title: '휴대폰·태블릿 카메라로 찍을 QR 코드' });
      const url = r.url;
      qr.addEventListener('click', () => showLinkQr(url, '다른 망(중계 서버) 참여 링크', QR_NOTE));
      out.push(h('div', { cls: 'rc-row' }, link, copy, qr));
      out.push(h('div', { cls: 'rc-row' }, h('span', { cls: 'rc-muted' }, `${r.address} 연결됨 (포트 ${r.port})`), disconnect));
      return out;
    }
    let text = r.status === 'refused' ? RELAY_REASONS[r.reason ?? ''] ?? '중계 서버가 거절했습니다.' : r.status === 'retrying' ? '중계 서버 연결이 끊겨 다시 연결하는 중…' : '중계 서버에 연결하는 중…';
    if (r.status !== 'refused' && r.reason && RELAY_REASONS[r.reason]) text = RELAY_REASONS[r.reason]!;
    out.push(h('div', { cls: 'rc-row' }, h('span', { cls: 'rc-muted' }, `${r.address}: ${text}`), disconnect));
    if (r.reason === 'version' && r.relay && r.app) {
      out.push(
        h(
          'p',
          { cls: 'rc-muted' },
          compareVersions(r.app, r.relay) < 0
            ? `새 버전 있음: 중계 서버 ${r.relay}, 이 프로그램 ${r.app}. 업데이트하면 다른 망 참여자를 받을 수 있습니다.`
            : `중계 서버(${r.relay})가 이 프로그램(${r.app})보다 낮은 버전입니다. 중계 서버 관리자에게 업데이트를 요청하세요.`,
        ),
      );
      out.push(h('p', { cls: 'rc-muted' }, '같은 망 참여자는 위의 직접 연결 링크로 계속 참여할 수 있습니다.'));
    }
    if (r.error && r.status !== 'connected') out.push(h('p', { cls: 'rc-muted' }, r.error));
    return out;
  }
}
