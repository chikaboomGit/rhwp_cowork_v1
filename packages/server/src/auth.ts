// Invite token and participant sessions.
//
// One invite token per co-editing session. Anyone with the link can join while
// the token is valid (multi-use, time-limited) — the admin distributes a single
// link. Joining issues a personal session id (HttpOnly cookie) that stays valid
// after the invite expires, until the session ends, the user is kicked, or the
// host re-issues the token with "disconnect existing participants".
//
// With approval on (the host's default, user decision 2026-12-16) a joiner is only a pending
// request until the host approves it: the encrypted connection waits before the hub sees it
// (hub.admit). Refused or removed names cannot ask again in this session, and approved
// participants keep the name the host approved.
//
// Each invite also carries a session key (docs/lan-encryption.md). It travels only in the
// link's fragment (#k=...), which browsers never send, and encrypts the WebSocket of
// everyone who joined with that link. The host's editor has a key of its own.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { authorColor, colorFor, type Role, type UserInfo } from '../../protocol/src/index.ts';

export function newSecret(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface InviteState {
  token: string;
  /** Session key of this invite (32 bytes, base64url). */
  key: string;
  expiresAt: number;
  revoked: boolean;
}

export interface Participant {
  id: string;
  sessionId: string;
  name: string;
  color: string;
  role: Role;
  ip: string;
  joinedAt: number;
  /** Session key (32 bytes, base64url) that encrypts this participant's connection. */
  key: string;
  /** Let in by the host (always true for the host, and while approval is off). */
  approved: boolean;
}

/** Pending requests are dropped after this long without an answer. */
export const ENTRY_WAIT_MS = 10 * 60_000;
/** At most this many requests wait at a time (a flood must not fill the session). */
export const MAX_PENDING = 20;

export type JoinResult =
  | { ok: true; participant: Participant }
  | { ok: false; reason: 'invalid-token' | 'expired' | 'full' | 'rate-limited' | 'bad-name' | 'name-taken' | 'denied' };

export type ProfileResult =
  | { ok: true; participant: Participant }
  | { ok: false; reason: 'bad-name' | 'name-taken' | 'name-locked' | 'bad-color' | 'color-taken' | 'unknown' };

export interface AuthOptions {
  tokenTtlMs: number;
  maxParticipants: number;
  /** Failed join attempts allowed per IP per minute. */
  joinAttemptsPerMinute: number;
  /** Joiners wait for the host's approval (default false here; the desktop host turns it on). */
  approval?: boolean;
  now?: () => number;
}

export class Auth {
  private invite: InviteState;
  private byId = new Map<string, Participant>();
  private bySession = new Map<string, Participant>();
  private attempts = new Map<string, number[]>();
  /** Names refused or removed by the host in this session (lower case). */
  private banned = new Set<string>();
  private opts: AuthOptions;
  approval: boolean;
  /** Who counts for "name / colour in use": set by the hub to connected people and the host. */
  private active: (p: Participant) => boolean = () => true;
  readonly adminKey = newSecret(24);
  /** Session key of the host's own editor. */
  readonly hostKey = newSecret(32);

  constructor(opts: AuthOptions) {
    this.opts = opts;
    this.approval = opts.approval === true;
    this.invite = { token: newSecret(), key: newSecret(32), expiresAt: this.now() + opts.tokenTtlMs, revoked: false };
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  inviteInfo(): InviteState {
    return { ...this.invite };
  }

  inviteValid(token: string): 'ok' | 'invalid-token' | 'expired' {
    if (!safeEqual(token, this.invite.token)) return 'invalid-token';
    if (this.invite.revoked || this.now() > this.invite.expiresAt) return 'expired';
    return 'ok';
  }

  /** Extend the current token by `ms` from now (or from its expiry if later). */
  extend(ms: number): InviteState {
    this.invite.expiresAt = Math.max(this.invite.expiresAt, this.now()) + ms;
    this.invite.revoked = false;
    return this.inviteInfo();
  }

  /** Issue a new token and key (the old link stops working). Optionally drop everyone but the host. */
  reissue(ttlMs: number, dropParticipants: boolean): { invite: InviteState; dropped: Participant[] } {
    this.invite = { token: newSecret(), key: newSecret(32), expiresAt: this.now() + ttlMs, revoked: false };
    const dropped: Participant[] = [];
    if (dropParticipants) {
      for (const p of [...this.byId.values()]) if (p.role !== 'host') dropped.push(this.remove(p.id)!);
    }
    return { invite: this.inviteInfo(), dropped };
  }

  revoke(): void {
    this.invite.revoked = true;
  }

  private rateLimited(ip: string): boolean {
    const t = this.now();
    const recent = (this.attempts.get(ip) ?? []).filter((x) => t - x < 60_000);
    this.attempts.set(ip, recent);
    return recent.length >= this.opts.joinAttemptsPerMinute;
  }

  private noteFailure(ip: string): void {
    const list = this.attempts.get(ip) ?? [];
    list.push(this.now());
    this.attempts.set(ip, list);
  }

  setActiveCheck(fn: (p: Participant) => boolean): void {
    this.active = fn;
  }

  /** Is `pick` true for an active participant other than `self`? */
  private inUse(self: string | null, pick: (p: Participant) => boolean): boolean {
    return [...this.byId.values()].some((p) => p.id !== self && this.active(p) && pick(p));
  }

  private nameTaken(name: string, self: string | null): boolean {
    const key = name.toLowerCase();
    return this.inUse(self, (p) => p.name.toLowerCase() === key);
  }

  /** `color` as an author colour if it is valid and nobody else active uses it, else null. */
  private freeColor(color: unknown, self: string | null): string | null {
    const c = authorColor(color);
    return c && !this.inUse(self, (p) => p.color === c) ? c : null;
  }

  static cleanName(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const name = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
    return name.length ? name : null;
  }

  /** `color`: the colour the person used last time (kept if it is free). */
  join(token: string, rawName: unknown, ip: string, color?: unknown): JoinResult {
    if (this.rateLimited(ip)) return { ok: false, reason: 'rate-limited' };
    const v = this.inviteValid(token);
    if (v !== 'ok') {
      this.noteFailure(ip);
      return { ok: false, reason: v };
    }
    const name = Auth.cleanName(rawName);
    if (!name) return { ok: false, reason: 'bad-name' };
    if (this.banned.has(name.toLowerCase())) {
      this.noteFailure(ip);
      return { ok: false, reason: 'denied' };
    }
    if (this.nameTaken(name, null)) return { ok: false, reason: 'name-taken' };
    const editors = [...this.byId.values()].filter((p) => p.role !== 'host').length;
    if (editors >= this.opts.maxParticipants) return { ok: false, reason: 'full' };
    if (this.approval && this.pending().length >= MAX_PENDING) return { ok: false, reason: 'full' };
    return { ok: true, participant: this.add(name, 'editor', ip, this.invite.key, color, !this.approval) };
  }

  /** Requests waiting for the host, oldest first. */
  pending(): Participant[] {
    return [...this.byId.values()].filter((p) => !p.approved).sort((a, b) => a.joinedAt - b.joinedAt);
  }

  approve(id: string): Participant | undefined {
    const p = this.byId.get(id);
    if (!p || p.approved) return undefined;
    p.approved = true;
    return p;
  }

  /** Remove someone and keep their name out for the rest of the session (refused or removed). */
  ban(id: string): Participant | undefined {
    const p = this.byId.get(id);
    if (!p || p.role === 'host') return undefined;
    this.banned.add(p.name.toLowerCase());
    return this.remove(id);
  }

  /** Drop requests older than ENTRY_WAIT_MS; returns them. */
  expirePending(): Participant[] {
    const t = this.now();
    return this.pending()
      .filter((p) => t - p.joinedAt >= ENTRY_WAIT_MS)
      .map((p) => this.remove(p.id)!);
  }

  /** The host joins with the admin key (checked by the caller: loopback only). */
  joinHost(name: string, ip: string, color?: unknown): Participant {
    const existing = [...this.byId.values()].find((p) => p.role === 'host');
    if (existing) return existing;
    return this.add(name, 'host', ip, this.hostKey, color, true);
  }

  private add(name: string, role: Role, ip: string, key: string, wanted: unknown, approved: boolean): Participant {
    const id = `u${newSecret(6)}`;
    const taken = new Set([...this.byId.values()].map((p) => p.color));
    const color = this.freeColor(wanted, null) ?? colorFor(id, taken);
    const p: Participant = { id, sessionId: newSecret(24), name, color, role, ip, joinedAt: this.now(), key, approved };
    this.byId.set(id, p);
    this.bySession.set(p.sessionId, p);
    return p;
  }

  bySessionId(sessionId: string | undefined): Participant | undefined {
    if (!sessionId) return undefined;
    return this.bySession.get(sessionId);
  }

  get(id: string): Participant | undefined {
    return this.byId.get(id);
  }

  all(): Participant[] {
    return [...this.byId.values()];
  }

  setRole(id: string, role: 'admin' | 'editor'): Participant | undefined {
    const p = this.byId.get(id);
    if (!p || p.role === 'host') return undefined;
    p.role = role;
    return p;
  }

  /** A participant changes their own display name and / or colour (all or nothing). */
  setProfile(id: string, change: { name?: unknown; color?: unknown }): ProfileResult {
    const p = this.byId.get(id);
    if (!p) return { ok: false, reason: 'unknown' };
    let name = p.name;
    if (change.name !== undefined) {
      const n = Auth.cleanName(change.name);
      if (!n) return { ok: false, reason: 'bad-name' };
      // the host approved this name: it stays while approval is on (colours may change)
      if (this.approval && p.role !== 'host' && n !== p.name) return { ok: false, reason: 'name-locked' };
      if (this.nameTaken(n, id)) return { ok: false, reason: 'name-taken' };
      name = n;
    }
    let color = p.color;
    if (change.color !== undefined) {
      const c = authorColor(change.color);
      if (!c) return { ok: false, reason: 'bad-color' };
      if (!this.freeColor(c, id)) return { ok: false, reason: 'color-taken' };
      color = c;
    }
    p.name = name;
    p.color = color;
    return { ok: true, participant: p };
  }

  remove(id: string): Participant | undefined {
    const p = this.byId.get(id);
    if (!p) return undefined;
    this.byId.delete(id);
    this.bySession.delete(p.sessionId);
    return p;
  }

  toUserInfo(p: Participant, connected: boolean): UserInfo {
    return { id: p.id, name: p.name, color: p.color, role: p.role, connected };
  }
}
