// Typing held back until it pauses (ClientSync with a schedule hook, user decision 2026-12-16).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AttributionLayer, bodyAddr, ClientSync, HOLD_IDLE_MS, HOLD_MAX_MS, type Batch, type OpClass, type Step } from '../../packages/protocol/src/index.ts';
import { capInsert, capSplit, FakeDoc } from './helpers/fake-doc.ts';

/** A fake clock: timers run when the time is advanced past them. */
class Clock {
  now = 0;
  private timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  schedule = (fn: () => void, ms: number): (() => void) => {
    const t = { at: this.now + ms, fn, live: true };
    this.timers.push(t);
    return () => (t.live = false);
  };
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.now = next.at;
      next.live = false;
      next.fn();
    }
    this.now = end;
  }
}

function rig() {
  const clock = new Clock();
  const sent: Array<{ baseSeq: number; batch: Batch }> = [];
  const sync = new ClientSync('me', 0, new AttributionLayer(), {
    send: (baseSeq, batch) => sent.push({ baseSeq, batch: structuredClone(batch) }),
    applyRemote: () => {},
    resync: () => assert.fail('no resync expected'),
    schedule: clock.schedule,
  });
  const doc = FakeDoc.create(['', '']);
  const a = bodyAddr(0, 0);
  let off = 0;
  const type = (ch: string) => {
    const step = capInsert(doc, a, off++, ch);
    doc.applySteps([step]);
    sync.local([step], 'A');
  };
  const other = (step: Step, cls: OpClass = 'A') => {
    doc.applySteps([step]);
    sync.local([step], cls);
  };
  const text = (b: Batch) => b.steps.map((s) => String(s.call?.a[2] ?? '')).join('');
  return { clock, sent, sync, doc, type, other, text, a };
}

test('typing goes out after a pause, as one batch', () => {
  const r = rig();
  for (const ch of 'hello') {
    r.type(ch);
    r.clock.advance(150);
  }
  assert.equal(r.sent.length, 0, 'held while typing');
  assert.equal(r.sync.pending, true, 'held typing counts as pending (no digest, no leaving quietly)');
  assert.equal(r.sync.sending, false);
  assert.equal(r.sync.displayLayer().get(r.a).length, 1, 'held typing is highlighted locally');
  // rhwp types into the body through replaceBodyTextLocal: a paragraph-local patch, held as well
  r.sync.local([{ call: { m: 'replaceBodyTextLocal', a: [] }, addrs: [r.a], effects: [{ t: 'patch', addr: r.a, runs: [] }] } as unknown as Step], 'A');
  assert.equal(r.sent.length, 0, 'a paragraph-local rewrite is held too');
  r.clock.advance(HOLD_IDLE_MS);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0]!.batch.steps.length, 6);
  assert.equal(r.text(r.sent[0]!.batch), 'hello');
  r.sync.onAck(r.sent[0]!.batch.id, 1, 1);
  assert.equal(r.sync.pending, false);
});

test('steady typing goes out at most every HOLD_MAX_MS', () => {
  const r = rig();
  let acked = 0;
  const ackAll = () => {
    for (; acked < r.sent.length; acked++) r.sync.onAck(r.sent[acked]!.batch.id, acked + 1, r.clock.now);
  };
  for (let i = 0; i < 30; i++) {
    r.type('x');
    r.clock.advance(100); // 10 keys a second, never a pause
    ackAll();
  }
  r.clock.advance(HOLD_IDLE_MS);
  ackAll();
  assert.equal(r.sent.length, 3000 / HOLD_MAX_MS, '3 s of steady typing: one batch per HOLD_MAX_MS');
  assert.equal(r.sent.map((s) => r.text(s.batch)).join(''), 'x'.repeat(30));
});

test('Enter, a lock change and flush() send at once; held typing goes first', () => {
  const r = rig();
  r.type('a');
  r.other(capSplit(r.doc, r.a, 1));
  assert.equal(r.sent.length, 1, 'a paragraph split is not held');
  assert.equal(r.sent[0]!.batch.steps.length, 2, 'it carries the typing before it');
  r.sync.onAck(r.sent[0]!.batch.id, 1, 1);

  r.type('b');
  const order: string[] = [];
  r.sync.control((seq) => order.push(`lock@${seq}`));
  assert.equal(r.sent.length, 2, 'the held typing went out before the lock request');
  assert.deepEqual(order, [], 'the lock request waits for the acknowledgement');
  r.sync.onAck(r.sent[1]!.batch.id, 2, 2);
  assert.deepEqual(order, ['lock@2']);

  r.type('c');
  r.sync.flush();
  assert.equal(r.sent.length, 3);
  assert.equal(r.text(r.sent[2]!.batch), 'c');
  r.clock.advance(HOLD_MAX_MS);
  assert.equal(r.sent.length, 3, 'no leftover timer sends again');
});

test('typing while a batch is outstanding is held too, then sent after the pause', () => {
  const r = rig();
  r.type('a');
  r.sync.flush();
  r.type('b');
  r.type('c');
  r.sync.onAck(r.sent[0]!.batch.id, 1, 1);
  assert.equal(r.sent.length, 1, 'b and c still wait for the pause');
  r.clock.advance(HOLD_IDLE_MS);
  assert.equal(r.sent.length, 2);
  assert.equal(r.sent[1]!.baseSeq, 1);
  assert.equal(r.text(r.sent[1]!.batch), 'bc');
});

test('a control message waiting for an acknowledgement is not delayed by new typing', () => {
  const r = rig();
  r.type('a');
  r.sync.flush();
  const order: string[] = [];
  r.sync.control((seq) => order.push(`lock@${seq}`));
  r.type('b'); // typed before the ack: must not keep the lock request waiting for a pause
  r.sync.onAck(r.sent[0]!.batch.id, 1, 1);
  assert.equal(r.sent.length, 2, 'b went out right after the ack');
  r.sync.onAck(r.sent[1]!.batch.id, 2, 2);
  assert.deepEqual(order, ['lock@2']);
});

test('a lock request that can no longer be sent is dropped, not forgotten', () => {
  const log: string[] = [];
  let sentId = '';
  const make = () =>
    new ClientSync('me', 0, new AttributionLayer(), { send: (_seq, b) => (sentId = b.id), applyRemote: () => {}, resync: () => log.push('resync') });
  const doc = FakeDoc.create(['']);
  const edit = (sync: ClientSync) => {
    const step = capInsert(doc, bodyAddr(0, 0), 0, 'x');
    doc.applySteps([step]);
    sync.local([step], 'A');
  };
  // the edit it waits for is refused: resync first, then the request ends
  const a = make();
  edit(a);
  a.control(() => log.push('sent'), () => log.push('dropped'));
  a.onReject(sentId, 'locked');
  assert.deepEqual(log.splice(0), ['resync', 'dropped']);
  a.control(() => log.push('sent'), () => log.push('dropped')); // broken already
  assert.deepEqual(log.splice(0), ['dropped']);
  // the connection closes
  const b = make();
  edit(b);
  b.control(() => log.push('sent'), () => log.push('dropped'));
  b.close();
  b.close();
  assert.deepEqual(log.splice(0), ['dropped']);
});
