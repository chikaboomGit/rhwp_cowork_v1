import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTHOR_COLORS } from '../../packages/protocol/src/index.ts';
import { Auth, ENTRY_WAIT_MS, MAX_PENDING } from '../../packages/server/src/auth.ts';

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t };
  return c;
}

const opts = (now: () => number) => ({ tokenTtlMs: 60_000, maxParticipants: 3, joinAttemptsPerMinute: 5, now });

test('one invite token admits several people until it expires', () => {
  const c = clock();
  const auth = new Auth(opts(c.now));
  const token = auth.inviteInfo().token;
  const a = auth.join(token, '김민수', '10.0.0.2');
  const b = auth.join(token, '이영희', '10.0.0.3');
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.participant.sessionId, b.participant.sessionId);
  assert.notEqual(a.participant.color, b.participant.color);

  c.t += 61_000;
  assert.deepEqual(auth.join(token, '박철수', '10.0.0.4'), { ok: false, reason: 'expired' });
  // people who joined before the expiry keep their session
  assert.equal(auth.bySessionId(a.participant.sessionId)?.name, '김민수');
});

test('extend, revoke and reissue', () => {
  const c = clock();
  const auth = new Auth(opts(c.now));
  const old = auth.inviteInfo().token;
  const a = auth.join(old, '김민수', '10.0.0.2');
  assert.ok(a.ok);

  c.t += 50_000;
  auth.extend(60_000);
  c.t += 30_000;
  assert.ok(auth.join(old, '이영희', '10.0.0.3').ok);

  auth.revoke();
  assert.deepEqual(auth.join(old, '박철수', '10.0.0.4'), { ok: false, reason: 'expired' });

  const host = auth.joinHost('호스트', '127.0.0.1');
  const r = auth.reissue(60_000, true);
  assert.notEqual(r.invite.token, old);
  assert.deepEqual(auth.join(old, '박철수', '10.0.0.4'), { ok: false, reason: 'invalid-token' });
  assert.ok(auth.join(r.invite.token, '박철수', '10.0.0.4').ok);
  assert.equal(r.dropped.length, 2);
  assert.equal(auth.bySessionId(a.participant.sessionId), undefined);
  assert.equal(auth.get(host.id)?.role, 'host');
});

test('participant limit, names and per-IP rate limiting', () => {
  const c = clock();
  const auth = new Auth(opts(c.now));
  const token = auth.inviteInfo().token;
  assert.deepEqual(auth.join(token, '  <>\u0007 ', '10.0.0.9'), { ok: false, reason: 'bad-name' });
  const n = auth.join(token, ' <홍길동> ', '10.0.0.9');
  assert.ok(n.ok);
  assert.equal(n.participant.name, '홍길동');
  assert.ok(auth.join(token, 'b', '10.0.0.9').ok);
  assert.ok(auth.join(token, 'c', '10.0.0.9').ok);
  assert.deepEqual(auth.join(token, 'd', '10.0.0.9'), { ok: false, reason: 'full' });

  for (let i = 0; i < 5; i++) assert.equal(auth.join('wrong', 'x', '10.0.0.66').ok, false);
  assert.deepEqual(auth.join(token, 'x', '10.0.0.66'), { ok: false, reason: 'rate-limited' });
  auth.extend(600_000);
  c.t += 61_000;
  // the failure window passed: the request is evaluated again (and the session is full)
  assert.deepEqual(auth.join(token, 'x', '10.0.0.66'), { ok: false, reason: 'full' });
});

test('a wanted colour is used when free; names and colours in use are refused', () => {
  const auth = new Auth({ tokenTtlMs: 60_000, maxParticipants: 10, joinAttemptsPerMinute: 10 });
  const token = auth.inviteInfo().token;
  const [c1, c2] = [AUTHOR_COLORS[3]!, AUTHOR_COLORS[7]!];
  const host = auth.joinHost('호스트', '127.0.0.1', c1);
  assert.equal(host.color, c1);
  const a = auth.join(token, '김민수', '10.0.0.2', c2);
  assert.ok(a.ok);
  assert.equal(a.participant.color, c2, 'the saved colour is used');
  const b = auth.join(token, '이영희', '10.0.0.3', c2);
  assert.ok(b.ok);
  assert.notEqual(b.participant.color, c2, 'taken: another colour is given');
  const mixed = auth.join(token, '박지훈', '10.0.0.4', '#3A7BD5');
  assert.ok(mixed.ok);
  assert.equal(mixed.participant.color, '#3a7bd5', 'a colour mixed in the picker is kept (lower case)');
  for (const [i, bad] of ['red', '#12345', '#1234567', 'url(x)', '#12345g;'].entries()) {
    const r = auth.join(token, `사람${i}`, '10.0.0.6', bad);
    assert.ok(r.ok && AUTHOR_COLORS.includes(r.participant.color), `not #rrggbb (${bad}): a palette colour instead`);
  }
  assert.deepEqual(auth.join(token, ' 김민수 ', '10.0.0.5'), { ok: false, reason: 'name-taken' });

  // only active people count (the hub: connected people and the host)
  auth.setActiveCheck((p) => p.id !== a.participant.id);
  const again = auth.join(token, '김민수', '10.0.0.2', c2);
  assert.ok(again.ok, 'the name of someone who left is free again');
  assert.equal(again.participant.color, c2);
});

test('participants change their own name and colour', () => {
  const auth = new Auth({ tokenTtlMs: 60_000, maxParticipants: 10, joinAttemptsPerMinute: 10 });
  const token = auth.inviteInfo().token;
  const a = auth.join(token, '김민수', '10.0.0.2');
  const b = auth.join(token, '이영희', '10.0.0.3');
  assert.ok(a.ok && b.ok);
  const id = a.participant.id;
  const free = AUTHOR_COLORS.find((c) => c !== a.participant.color && c !== b.participant.color)!;
  const r = auth.setProfile(id, { name: ' 김 민수<b> ', color: free });
  assert.ok(r.ok);
  assert.equal(auth.get(id)!.name, '김 민수b');
  assert.equal(auth.get(id)!.color, free);
  assert.ok(auth.setProfile(id, { name: '김 민수b' }).ok, 'keeping your own name is fine');
  assert.deepEqual(auth.setProfile(id, { name: '  ' }), { ok: false, reason: 'bad-name' });
  assert.deepEqual(auth.setProfile(id, { name: '이영희' }), { ok: false, reason: 'name-taken' });
  for (const bad of ['red', '#123', 'rgb(1,2,3)', '#12345g', '#123456;x']) {
    assert.deepEqual(auth.setProfile(id, { color: bad }), { ok: false, reason: 'bad-color' }, bad);
  }
  assert.ok(auth.setProfile(id, { color: '#ABCDEF' }).ok);
  assert.equal(auth.get(id)!.color, '#abcdef', 'mixed colours are allowed, stored in lower case');
  assert.deepEqual(auth.setProfile(b.participant.id, { color: '#abcdef' }), { ok: false, reason: 'color-taken' });
  assert.deepEqual(auth.setProfile(id, { color: b.participant.color }), { ok: false, reason: 'color-taken' });
  assert.deepEqual(auth.setProfile(id, { name: '새이름', color: b.participant.color }), { ok: false, reason: 'color-taken' });
  assert.equal(auth.get(id)!.name, '김 민수b', 'a refused change changes nothing');
  assert.deepEqual(auth.setProfile('nobody', { name: 'x' }), { ok: false, reason: 'unknown' });
});

test('entry approval: pending requests expire, are capped and refused names stay out', () => {
  let t = 1_000;
  const a = new Auth({ tokenTtlMs: 24 * 60 * 60_000, maxParticipants: 100, joinAttemptsPerMinute: 1000, approval: true, now: () => t });
  const token = a.inviteInfo().token;
  const r = a.join(token, '김민수', '10.0.0.2');
  assert.ok(r.ok && !r.participant.approved);
  assert.deepEqual(a.pending().map((p) => p.name), ['김민수']);
  t += ENTRY_WAIT_MS - 1;
  assert.deepEqual(a.expirePending(), []);
  t += 1;
  assert.deepEqual(a.expirePending().map((p) => p.name), ['김민수']);
  assert.equal(a.all().length, 0);
  for (let i = 0; i < MAX_PENDING; i++) assert.ok(a.join(token, `p${i}`, '10.0.0.3').ok);
  assert.deepEqual(a.join(token, 'one-more', '10.0.0.3'), { ok: false, reason: 'full' });
  const p0 = a.pending()[0]!;
  assert.equal(a.ban(p0.id)!.name, 'p0');
  assert.deepEqual(a.join(token, 'P0', '10.0.0.4'), { ok: false, reason: 'denied' }, 'refused names are compared without case');
  // the host is never pending, and approval off lets new joiners straight in
  assert.ok(a.joinHost('호스트', '127.0.0.1').approved);
  a.approval = false;
  const b = a.join(token, '이영희', '10.0.0.5');
  assert.ok(b.ok && b.participant.approved);
});
