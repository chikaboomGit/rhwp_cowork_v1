import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyAddr, LockTable, type ParaAddr } from '../../packages/protocol/src/index.ts';

const cell = (host: number, para = 0): ParaAddr => ({ sec: 0, path: [{ para: host, ctrl: 0, cell: 0 }], para });

test('one paragraph lock per owner; others are refused', () => {
  const t = new LockTable();
  assert.deepEqual(t.acquire('kim', { t: 'para', addr: bodyAddr(0, 1) }, 0), { ok: true });
  assert.deepEqual(t.acquire('lee', { t: 'para', addr: bodyAddr(0, 1) }, 0), { ok: false, holder: 'kim' });
  assert.deepEqual(t.acquire('kim', { t: 'para', addr: bodyAddr(0, 2) }, 0), { ok: true });
  assert.equal(t.held('kim', 'para').length, 1);
  assert.deepEqual(t.acquire('lee', { t: 'para', addr: bodyAddr(0, 1) }, 0), { ok: true });
});

test('a paragraph lock and a lock inside its table conflict both ways', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: cell(3) }, 0);
  assert.equal(t.acquire('lee', { t: 'para', addr: bodyAddr(0, 3) }, 0).ok, false);
  assert.equal(t.acquire('lee', { t: 'para', addr: cell(3, 1) }, 0).ok, true);
  assert.equal(t.canEdit('park', [bodyAddr(0, 3)]).ok, false);
  assert.equal(t.canEdit('park', [bodyAddr(0, 4)]).ok, true);
});

test('a region lock refuses when someone types inside the table', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: cell(3) }, 0);
  assert.equal(t.acquire('lee', { t: 'region', anchor: bodyAddr(0, 3), ctrl: 0 }, 0).ok, false);
  t.release('kim');
  assert.equal(t.acquire('lee', { t: 'region', anchor: bodyAddr(0, 3), ctrl: 0 }, 0).ok, true);
  assert.equal(t.canEdit('kim', [cell(3, 2)]).ok, false);
});

test('document lock blocks all edits of others but does not wait for paragraph locks', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 1) }, 0);
  assert.equal(t.acquire('lee', { t: 'doc' }, 0).ok, true);
  assert.equal(t.canEdit('kim', [bodyAddr(0, 1)]).ok, false);
  assert.equal(t.canEdit('lee', [bodyAddr(0, 1)]).ok, false); // kim's paragraph lock still applies
  assert.equal(t.canEdit('lee', [bodyAddr(0, 2)]).ok, true);
});

test('locks follow structure changes and drop when their paragraph is merged away', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 4) }, 0);
  t.acquire('lee', { t: 'para', addr: bodyAddr(0, 2) }, 0);
  const paraOf = (owner: string) => (t.held(owner)[0]?.target as { addr: ParaAddr } | undefined)?.addr.para;
  t.applyDeltas([{ t: 'para', container: { sec: 0, path: [] }, at: 0, delta: 1 }]); // insert after 0
  assert.equal(paraOf('kim'), 5);
  assert.equal(paraOf('lee'), 3);
  t.applyDeltas([{ t: 'para', container: { sec: 0, path: [] }, at: 3, delta: -1 }]); // remove para 4
  assert.equal(paraOf('kim'), 4);
  assert.equal(paraOf('lee'), 3);
  t.applyDeltas([{ t: 'para', container: { sec: 0, path: [] }, at: 2, delta: -1 }]); // remove para 3 (lee's)
  assert.equal(t.held('lee').length, 0);
  assert.equal(paraOf('kim'), 3);
});

test('idle paragraph locks expire', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 1) }, 0);
  t.acquire('lee', { t: 'para', addr: bodyAddr(0, 2) }, 50_000);
  assert.deepEqual(t.expireIdle(70_000, 60_000), ['kim']);
  assert.equal(t.held('lee').length, 1);
});

test('table and range locks expire when idle too; the document lock does not', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'region', anchor: bodyAddr(0, 1), ctrl: 0 }, 0);
  t.acquire('lee', { t: 'range', container: { sec: 0, path: [] }, from: 4, to: 6 }, 0);
  t.touch('lee', 30_000);
  assert.deepEqual(t.expireIdle(70_000, 60_000), ['kim']);
  assert.deepEqual(t.expireIdle(100_000, 60_000), ['lee']);
  t.acquire('kim', { t: 'doc' }, 0);
  assert.deepEqual(t.expireIdle(1e9, 60_000), []);
});

test('a lock remembers since when its place is held; asking again or typing does not restart it', () => {
  const t = new LockTable();
  const since = () => t.held('kim', 'para')[0]!.since;
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 1) }, 100);
  t.touch('kim', 500);
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 1) }, 900);
  assert.equal(since(), 100);
  t.applyDeltas([{ t: 'para', container: { sec: 0, path: [] }, at: 0, delta: 1 }]);
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 2) }, 950); // the same paragraph, one further down now
  assert.equal(since(), 100);
  t.acquire('kim', { t: 'para', addr: bodyAddr(0, 5) }, 1000);
  assert.equal(since(), 1000);
});

test('blocking() names exactly the locks acquire() refuses for', () => {
  const t = new LockTable();
  t.acquire('kim', { t: 'para', addr: cell(3) }, 0);
  t.acquire('lee', { t: 'para', addr: bodyAddr(0, 5) }, 0);
  const owners = (target: Parameters<LockTable['blocking']>[1], who = 'park') => t.blocking(who, target).map((e) => e.owner);
  assert.deepEqual(owners({ t: 'region', anchor: bodyAddr(0, 3), ctrl: 0 }), ['kim']);
  assert.deepEqual(owners({ t: 'range', container: { sec: 0, path: [] }, from: 2, to: 6 }), ['kim', 'lee']);
  assert.deepEqual(owners({ t: 'para', addr: bodyAddr(0, 5) }, 'lee'), []);
  assert.deepEqual(owners({ t: 'doc' }), [], 'the document lock does not wait for paragraphs');
});
