// Invite token and participant sessions.
//
// One invite token per co-editing session. Anyone with the link can join while
// the token is valid (multi-use, time-limited) — the admin distributes a single
// link. Joining issues a personal session id (HttpOnly cookie) that stays valid
// after the invite expires, until the session ends, the user is kicked, or the
// host re-issues the token with "disconnect existing participants".
//
// Each invite also carries a session key (docs/lan-encryption.md). It travels only in the
// link's fragment (#k=...), which browsers never send, and encrypts the WebSocket of
// everyone who joined with that link. The host's editor has a key of its own.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { colorFor, type Role, type UserInfo } from '../../protocol/src/index.ts';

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
}

export type JoinResult =
  | { ok: true; participant: Participant }
  | { ok: false; reason: 'invalid-token' | 'expired' | 'full' | 'rate-limited' | 'bad-name' };

export interface AuthOptions {
  tokenTtlMs: number;
  maxParticipants: number;
  /** Failed join attempts allowed per IP per minute. */
  joinAttemptsPerMinute: number;
  now?: () => number;
}

export class Auth {
  private invite: InviteState;
  private byId = new Map<string, Participant>();
  private bySession = new Map<string, Participant>();
  private attempts = new Map<string, number[]>();
  private opts: AuthOptions;
  readonly adminKey = newSecret(24);
  /** Session key of the host's own editor. */
  readonly hostKey = newSecret(32);

  constructor(opts: AuthOptions) {
    this.opts = opts;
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

  static cleanName(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const name = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
    return name.length ? name : null;
  }

  join(token: string, rawName: unknown, ip: string): JoinResult {
    if (this.rateLimited(ip)) return { ok: false, reason: 'rate-limited' };
    const v = this.inviteValid(token);
    if (v !== 'ok') {
      this.noteFailure(ip);
      return { ok: false, reason: v };
    }
    const name = Auth.cleanName(rawName);
    if (!name) return { ok: false, reason: 'bad-name' };
    const editors = [...this.byId.values()].filter((p) => p.role !== 'host').length;
    if (editors >= this.opts.maxParticipants) return { ok: false, reason: 'full' };
    return { ok: true, participant: this.add(name, 'editor', ip, this.invite.key) };
  }

  /** The host joins with the admin key (checked by the caller: loopback only). */
  joinHost(name: string, ip: string): Participant {
    const existing = [...this.byId.values()].find((p) => p.role === 'host');
    if (existing) return existing;
    return this.add(name, 'host', ip, this.hostKey);
  }

  private add(name: string, role: Role, ip: string, key: string): Participant {
    const id = `u${newSecret(6)}`;
    const taken = new Set([...this.byId.values()].map((p) => p.color));
    const p: Participant = { id, sessionId: newSecret(24), name, color: colorFor(id, taken), role, ip, joinedAt: this.now(), key };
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
