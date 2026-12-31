import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AUTHOR_COLORS,
  bodyAddr,
  decodeFrame,
  encodeFrame,
  type Batch,
  type ClientMsg,
  type FrameHeader,
  type ServerMsg,
  type Step,
} from '../../packages/protocol/src/index.ts';
import { Auth, type Participant } from '../../packages/server/src/auth.ts';
import { CoworkHub, type HubConn, type HubOptions } from '../../packages/server/src/hub.ts';
import { DocStore } from '../../packages/server/src/store.ts';
import { capInsert, capSplit, FakeDoc } from './helpers/fake-doc.ts';

const HWP = (n = 1) => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, n, n, n]);
const ZIP = (n = 1) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, n, n, n]);
const tick = () => new Promise((r) => setImmediate(r));

class FakeConn implements HubConn {
  texts: ServerMsg[] = [];
  bins: Array<{ header: FrameHeader; payload: Uint8Array }> = [];
  closed = false;
  sendText(text: string): void {
    this.texts.push(JSON.parse(text) as ServerMsg);
  }
  sendBinary(data: Uint8Array): void {
    const f = decodeFrame(data);
    this.bins.push({ header: f.header, payload: new Uint8Array(f.payload) });
  }
  close(): void {
    this.closed = true;
  }
  all<T extends ServerMsg['t']>(t: T): Array<Extract<ServerMsg, { t: T }>> {
    return this.texts.filter((m): m is Extract<ServerMsg, { t: T }> => m.t === t);
  }
  last<T extends ServerMsg['t']>(t: T): Extract<ServerMsg, { t: T }> | undefined {
    return this.all(t).at(-1);
  }
}

interface Peer {
  p: Participant;
  c: FakeConn;
}

function setup(hubOpts: Partial<HubOptions> = {}, format: 'hwp' | 'hwpx' = 'hwp') {
  const root = mkdtempSync(join(tmpdir(), 'cowork-hub-'));
  const out = join(root, 'out');
  const sessions = join(root, 'sessions');
  DocStore.create(sessions, { id: 's1', doc: { name: `보고서.${format}`, format }, outputDir: out, createdAt: 1 }, format === 'hwp' ? HWP() : ZIP());
  const session = DocStore.open(join(sessions, 's1'));
  const auth = new Auth({ tokenTtlMs: 60_000, maxParticipants: 10, joinAttemptsPerMinute: 10 });
  const opts = { freezeTimeoutMs: 300, snapshotTimeoutMs: 300, flushTimeoutMs: 0, compactAfterMs: 1e9, ...hubOpts };
  const hub = new CoworkHub(auth, session, opts);
  const connect = (p: Participant): Peer => {
    const c = new FakeConn();
    hub.attach(p, c);
    return { p, c };
  };
  const host = connect(auth.joinHost('호스트', '127.0.0.1'));
  const join1 = (name: string): Peer => {
    const r = auth.join(auth.inviteInfo().token, name, '10.0.0.2');
    assert.ok(r.ok);
    return connect(r.participant);
  };
  const send = (peer: Peer, msg: ClientMsg) => hub.handleText(peer.p.id, peer.c, JSON.stringify(msg));
  let n = 0;
  const op = (peer: Peer, baseSeq: number, steps: Step[], cls: Batch['cls'] = 'A', author = peer.p.id): string => {
    const id = `b${++n}`;
    send(peer, { t: 'op', baseSeq, batch: { id, author, cls, steps } });
    return id;
  };
  const lock = (peer: Peer, target: Extract<ClientMsg, { t: 'lock' }>['target'], seq = hub.seq) => send(peer, { t: 'lock', target, seq });
  const answerSnapshot = (peer: Peer, bytes: Uint8Array, seq = hub.seq) => {
    const req = peer.c.last('snapshotRequest');
    assert.ok(req, 'expected a snapshot request');
    hub.handleBinary(peer.p.id, peer.c, encodeFrame({ kind: 'doc', id: req.reqId, seq }, bytes));
  };
  const cleanup = () => {
    hub.dispose();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, out, sessions, auth, hub, host, join: join1, connect, send, op, lock, answerSnapshot, cleanup };
}

test('welcome, ordering, lock validation and persistence', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const w = kim.c.last('welcome')!;
    assert.equal(w.you.id, kim.p.id);
    assert.equal(w.seq, 0);
    assert.deepEqual(kim.c.bins[0]!.header, { kind: 'doc', id: 'base', seq: 0 });
    assert.deepEqual(kim.c.bins[0]!.payload, HWP());

    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    assert.equal(kim.c.last('lockResult')!.ok, true);
    assert.equal(s.host.c.last('locks')!.list[0]!.owner, kim.p.id);

    const id = s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'abc')]);
    assert.deepEqual(kim.c.last('ack'), { t: 'ack', id, seq: 1, ts: kim.c.last('ack')!.ts });
    assert.equal(s.host.c.last('op')!.entry.seq, 1);
    assert.equal(kim.c.all('op').length, 0, 'the author gets an ack, not its own op');

    // the host cannot type in kim's paragraph, nor send a batch in kim's name
    s.op(s.host, 1, [capInsert(doc, bodyAddr(0, 0), 0, 'x')]);
    assert.equal(s.host.c.last('reject')!.reason, 'locked');
    assert.equal(s.host.c.last('reject')!.holder, kim.p.id);
    s.op(s.host, 1, [capInsert(doc, bodyAddr(0, 1), 0, 'x')], 'A', kim.p.id);
    assert.equal(s.host.c.last('reject')!.reason, 'invalid');
    // malformed batches are refused without touching the state
    s.send(s.host, { t: 'op', baseSeq: 1, batch: { id: 'bad', author: s.host.p.id, cls: 'A', steps: [{ addrs: [{ sec: -1 }], bind: [], effects: [] }] } as unknown as Batch });
    assert.equal(s.host.c.last('reject')!.reason, 'invalid');
    assert.equal(s.hub.seq, 1);

    const runs = s.hub.attribution().get(bodyAddr(0, 0));
    assert.deepEqual(runs.map((r) => [r.start, r.end, r.author]), [[0, 3, kim.p.id]]);
    const reopened = DocStore.open(join(s.sessions, 's1'));
    assert.equal(reopened.log.length, 1);
  } finally {
    s.cleanup();
  }
});

test('lock requests are mapped from the client sequence to the current state', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(s.host, { t: 'para', addr: bodyAddr(0, 1) }, 0);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) }, 0);
    s.op(kim, 0, [capSplit(doc, bodyAddr(0, 0), 2)]);
    assert.equal(s.hub.seq, 1);
    // the host's lock followed "world" to paragraph 2
    const hostLock = s.hub.lockList().find((e) => e.owner === s.host.p.id)!;
    assert.deepEqual(hostLock.target, { t: 'para', addr: bodyAddr(0, 2) });

    // lee still sees the old document: paragraph 1 there is "world" (now 2)
    s.lock(lee, { t: 'para', addr: bodyAddr(0, 1) }, 0);
    let r = lee.c.last('lockResult')!;
    assert.equal(r.ok, false);
    assert.equal(r.holder, s.host.p.id);
    assert.deepEqual(r.target, { t: 'para', addr: bodyAddr(0, 2) });
    // at sequence 1, paragraph 1 is the new "llo" paragraph
    s.lock(lee, { t: 'para', addr: bodyAddr(0, 1) }, 1);
    r = lee.c.last('lockResult')!;
    assert.equal(r.ok, true);
    // a sequence outside the log cannot be mapped
    s.lock(lee, { t: 'para', addr: bodyAddr(0, 1) }, 7);
    assert.equal(lee.c.last('lockResult')!.ok, false);
  } finally {
    s.cleanup();
  }
});

test('save asks the host for an HWPX snapshot and writes <name>_공동편집.hwpx next to the original', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    s.op(kim, 1, [capInsert(doc, bodyAddr(0, 0), 2, 'cd')]);

    const saving = s.hub.save();
    // the host fails, the next editor answers
    const req = s.host.c.last('snapshotRequest')!;
    assert.equal(req.format, 'hwpx', 'saved files are HWPX whatever the original format');
    s.send(s.host, { t: 'snapshotError', reqId: req.reqId, error: 'export failed' });
    s.answerSnapshot(kim, HWP(7)); // not HWPX: refused, nobody left to ask
    await assert.rejects(saving, /편집기가 연결되어 있지 않습니다/);
    assert.equal(existsSync(s.out), false);

    const saving2 = s.hub.save();
    s.answerSnapshot(s.host, ZIP(7));
    const r = await saving2;
    assert.equal(r.seq, 2);
    assert.equal(r.path, join(s.out, '보고서_공동편집.hwpx'));
    assert.deepEqual(new Uint8Array(readFileSync(r.path)), ZIP(7));
    assert.deepEqual(readdirSync(s.out), ['보고서_공동편집.hwpx'], 'no JSON copies or backups');
    assert.equal(s.hub.dirty, false);
    assert.equal(s.hub.baseSeq, 0, 'the HWPX snapshot does not replace the HWP base');
    // nothing new: saving again writes the same file without asking for a snapshot
    const requests = s.host.c.all('snapshotRequest').length + kim.c.all('snapshotRequest').length;
    assert.equal((await s.hub.save()).path, r.path);
    assert.equal(s.host.c.all('snapshotRequest').length + kim.c.all('snapshotRequest').length, requests);

    // compaction keeps the base in the original format
    const compacting = s.hub.requestSnapshot();
    assert.equal(s.host.c.last('snapshotRequest')!.format, 'hwp');
    s.answerSnapshot(s.host, HWP(7));
    await compacting;
    assert.equal(s.hub.baseSeq, 2);
    assert.ok(existsSync(join(s.sessions, 's1', 'base.b64')) && !existsSync(join(s.sessions, 's1', 'base.bin')), 'no raw HWP in the session folder');

    const reopened = DocStore.open(join(s.sessions, 's1'));
    assert.equal(reopened.baseSeq, 2);
    assert.equal(reopened.log.length, 0);
    assert.deepEqual(reopened.baseBytes, HWP(7));
    assert.equal(reopened.baseAttribution.length, 1);

    // a newcomer starts from the new base
    const lee = s.join('이영희');
    assert.equal(lee.c.last('welcome')!.baseSeq, 2);
    assert.deepEqual(lee.c.bins.at(-1)!.payload, HWP(7));

    // invalid snapshots (wrong file type) are refused
    s.op(kim, 2, [capInsert(doc, bodyAddr(0, 0), 0, 'z')]);
    const again = s.hub.save();
    s.answerSnapshot(s.host, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    s.answerSnapshot(kim, ZIP(8));
    assert.equal((await again).seq, 3);
  } finally {
    s.cleanup();
  }
});

test('a handle produced before the base forces a new base before newcomers are welcomed', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const h = `${s.host.p.id}:frag:0`;
    const capture: Step = { call: { m: 'captureDeleteRange', a: [0, 0, 0, 0, 1], outHandle: h }, addrs: [], bind: [], effects: [] };
    const restore: Step = { call: { m: 'restoreDeleteFragment', a: [h], inHandles: [0] }, addrs: [], bind: [], effects: [] };
    s.op(s.host, 0, [capture]);
    const compacting = s.hub.requestSnapshot();
    s.answerSnapshot(s.host, HWP(2), 1);
    await compacting;
    assert.equal(s.hub.baseSeq, 1);

    // the restore refers to a handle that only instances which saw seq 1 being applied have
    s.op(s.host, 1, [restore], 'B');
    assert.equal(s.hub.seq, 2);
    const compactReq = s.host.c.last('snapshotRequest')!;
    assert.ok(compactReq, 'an immediate compaction is requested');

    const lee = s.join('이영희');
    assert.equal(lee.c.all('welcome').length, 0, 'the welcome waits for the new base');
    assert.ok(!kim.c.last('snapshotRequest'));
    s.answerSnapshot(s.host, HWP(3), 2);
    await tick();
    const w = lee.c.last('welcome')!;
    assert.equal(w.baseSeq, 2);
    assert.equal(w.log.length, 0);
    assert.deepEqual(lee.c.bins.at(-1)!.payload, HWP(3));

    // releasing an unknown journal entry is harmless and does not force a base
    const discard: Step = { call: { m: 'discardDeleteFragment', a: [h], inHandles: [0] }, addrs: [], bind: [], effects: [] };
    const before = s.host.c.all('snapshotRequest').length;
    s.op(s.host, 2, [discard]);
    assert.equal(s.host.c.all('snapshotRequest').length, before);
    const park = s.join('박지훈');
    assert.equal(park.c.last('welcome')!.baseSeq, 2);
  } finally {
    s.cleanup();
  }
});

test('an edit worked out from what one PC draws is not done again by who loads the document: an editor gives it', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    const equal: Step = { call: { m: 'equalizeTableCellSizes', a: [0, 0, 0, 0, 0, 2, 0, 'height'], expect: '{"ok":true} 100 100' }, addrs: [], bind: [], effects: [] };
    s.op(kim, 0, [{ ...equal, call: { ...equal.call!, expect: 1 as unknown as string } }], 'B');
    assert.equal(kim.c.last('reject')!.reason, 'invalid');
    s.op(kim, 0, [equal], 'B');
    assert.ok(s.host.c.last('snapshotRequest'), 'a new base at once');
    // the host's editor, asked for it, got something else than kim's and loads the document again
    s.send(s.host, { t: 'resync' });
    assert.equal(s.host.c.all('welcome').length, 1, 'waits for the base');
    const [from] = [kim, lee].filter((p) => p.c.last('snapshotRequest'));
    assert.ok(from, 'another editor is asked, without waiting for the host to run out of time');
    s.answerSnapshot(from, HWP(7), 1);
    await tick();
    const w = s.host.c.last('welcome')!;
    assert.deepEqual([s.host.c.all('welcome').length, w.baseSeq, w.log.length], [2, 1, 0]);
    assert.deepEqual(s.host.c.bins.at(-1)!.payload, HWP(7));
  } finally {
    s.cleanup();
  }
});

test('checkpoint freezes everyone, writes the confirmed copy and resets highlights', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    assert.equal(s.hub.attribution().entries().length, 1);

    s.send(kim, { t: 'checkpoint' });
    assert.equal(kim.c.last('notice')!.level, 'warn', 'editors may not confirm');

    s.send(s.host, { t: 'checkpoint', memo: '1차 검토' });
    assert.ok(s.host.c.last('freeze') && kim.c.last('freeze'));
    s.send(kim, { t: 'frozen' });
    s.send(s.host, { t: 'frozen' });
    await tick();
    assert.equal(s.host.c.last('snapshotRequest')!.format, 'hwpx');
    s.answerSnapshot(s.host, ZIP(3), 1);
    await tick();
    await tick();

    const files = readdirSync(join(s.out, '확인본'));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^보고서_확인v1_\d{8}-\d{4}\.hwpx$/);
    assert.deepEqual(new Uint8Array(readFileSync(join(s.out, '확인본', files[0]!))), ZIP(3));
    const reset = kim.c.last('op')!.entry;
    assert.equal(reset.seq, 2);
    assert.deepEqual(reset.batch.steps[0]!.effects, [{ t: 'reset' }]);
    assert.ok(s.host.c.last('op'), 'the confirming admin also receives the reset');
    const cps = kim.c.last('checkpoints')!.list;
    assert.equal(cps.length, 1);
    assert.equal(cps[0]!.memo, '1차 검토');
    assert.equal(cps[0]!.seq, 2);
    assert.ok(kim.c.last('unfreeze'));
    assert.equal(s.hub.attribution().entries().length, 0);
    assert.equal(s.hub.lockList().some((e) => e.target.t === 'doc'), false);

    // later edits are highlighted again
    s.op(kim, 2, [capInsert(doc, bodyAddr(0, 0), 0, 'z')]);
    assert.deepEqual(s.hub.attribution().get(bodyAddr(0, 0)).map((r) => [r.start, r.end]), [[0, 1]]);
  } finally {
    s.cleanup();
  }
});

test('document lock: others are frozen, their edits refused until unlock', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(s.host, { t: 'para', addr: bodyAddr(0, 1) });

    // a document-class batch needs the document lock
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'x')], 'C');
    assert.equal(kim.c.last('reject')!.reason, 'locked');

    s.lock(kim, { t: 'doc' });
    assert.ok(s.host.c.last('freeze'));
    assert.equal(kim.c.last('freeze'), undefined, 'the holder is not frozen');
    assert.equal(kim.c.all('lockResult').length, 0, 'granted only after the others flushed');
    s.send(s.host, { t: 'frozen' });
    assert.equal(kim.c.last('lockResult')!.ok, true);

    s.op(s.host, 0, [capInsert(doc, bodyAddr(0, 1), 0, 'y')]);
    assert.equal(s.host.c.last('reject')!.reason, 'locked');
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'x')], 'C');
    assert.equal(kim.c.last('ack')!.seq, 1);
    // a click elsewhere, or an undo history emptied by kim's edit, changes nothing: refused, it made the editor load the
    // document again
    const rejects = s.host.c.all('reject').length;
    s.op(s.host, 1, [{ call: { m: 'clearActiveField', a: [] }, addrs: [], bind: [], effects: [] }]);
    s.op(s.host, 2, [{ call: { m: 'discardSnapshot', a: ['h:snap:0'], inHandles: [0] }, addrs: [], bind: [], effects: [] }]);
    assert.equal(s.host.c.all('reject').length, rejects);
    assert.equal(s.host.c.last('ack')!.seq, 3);

    s.send(kim, { t: 'unlock', kind: 'doc' });
    assert.ok(s.host.c.last('unfreeze'));
    // the host's paragraph lock survived the freeze
    s.op(s.host, 3, [capInsert(doc, bodyAddr(0, 1), 0, 'y')]);
    assert.equal(s.host.c.last('ack')!.seq, 4);
  } finally {
    s.cleanup();
  }
});

test('freeze times out for silent editors; the holder disconnecting unfreezes', async () => {
  const s = setup({ freezeTimeoutMs: 30 });
  try {
    const kim = s.join('김민수');
    s.lock(kim, { t: 'doc' });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(kim.c.last('lockResult')!.ok, true);
    s.hub.detach(kim.p.id, kim.c);
    assert.ok(s.host.c.last('unfreeze'));
    assert.equal(s.hub.lockList().length, 0);
  } finally {
    s.cleanup();
  }
});

test('digest mismatch against the host asks the editor to resync', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    s.send(kim, { t: 'digest', seq: 0, hash: 'bbb' });
    s.send(lee, { t: 'digest', seq: 0, hash: 'aaa' });
    assert.equal(kim.c.last('desync'), undefined);
    s.send(s.host, { t: 'digest', seq: 0, hash: 'aaa' });
    assert.deepEqual(kim.c.last('desync'), { t: 'desync', seq: 0 });
    assert.equal(lee.c.last('desync'), undefined);

    s.send(kim, { t: 'resync' });
    assert.equal(kim.c.all('welcome').length, 2);
  } finally {
    s.cleanup();
  }
});

test('kick, replaced connections and crash recovery', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);

    // the same participant opens a second window
    const second = s.connect(kim.p);
    assert.deepEqual(kim.c.last('bye'), { t: 'bye', reason: 'replaced' });
    assert.ok(kim.c.closed);
    s.op(kim, 1, [capInsert(doc, bodyAddr(0, 0), 0, 'zz')]);
    assert.equal(s.hub.seq, 1, 'messages from the replaced connection are ignored');

    assert.equal(s.hub.kick(kim.p.id), true);
    assert.deepEqual(second.c.last('bye'), { t: 'bye', reason: 'kicked' });
    assert.equal(s.auth.get(kim.p.id), undefined);
    assert.equal(s.hub.lockList().length, 0);
    assert.equal(s.hub.kick(s.host.p.id), false, 'the host cannot be kicked');

    const attribution = s.hub.attribution().toJSON();
    s.hub.dispose();
    const restored = new CoworkHub(s.auth, DocStore.open(join(s.sessions, 's1')));
    try {
      assert.equal(restored.seq, 1);
      assert.deepEqual(restored.attribution().toJSON(), attribution);
    } finally {
      restored.dispose();
    }
    assert.ok(existsSync(join(s.sessions, 's1', 'log.jsonl')));
  } finally {
    s.cleanup();
  }
});

test('a save first asks editors for the typing they hold back, and waits for it (or a timeout)', async () => {
  const s = setup({ flushTimeoutMs: 200 });
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    const doc = FakeDoc.create(['hello']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    const saving = s.hub.save();
    await tick();
    for (const p of [s.host, kim, lee]) assert.equal(p.c.all('flush').length, 1, 'every editor is asked');
    assert.equal(s.host.c.all('snapshotRequest').length, 0, 'no snapshot before the editors answered');
    // kim sends the typing it held back, then answers; the others answer at once
    s.op(kim, 1, [capInsert(doc, bodyAddr(0, 0), 2, 'cd')]);
    s.send(kim, { t: 'flushed' });
    s.send(s.host, { t: 'flushed' });
    await tick();
    assert.equal(s.host.c.all('snapshotRequest').length, 0, 'still waiting for lee');
    s.hub.detach(lee.p.id, lee.c); // leaving counts as an answer
    await tick();
    s.answerSnapshot(s.host, ZIP(9));
    assert.equal((await saving).seq, 2, 'the held-back typing is in the saved file');

    // an editor that never answers delays the save by flushTimeoutMs only
    s.op(kim, 2, [capInsert(doc, bodyAddr(0, 0), 4, 'e')]);
    const started = Date.now();
    const again = s.hub.save();
    await new Promise((r) => setTimeout(r, 250));
    s.answerSnapshot(s.host, ZIP(10));
    assert.equal((await again).seq, 3);
    assert.ok(Date.now() - started >= 200);
  } finally {
    s.cleanup();
  }
});

test('autosave goes to the session folder only; ending saves or discards the unsaved edits', async () => {
  const s = setup({ compactEveryOps: 1 });
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello']);
    assert.equal(s.hub.dirty, false, 'a new session holds the opened document');
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    assert.equal(s.hub.dirty, true);
    s.answerSnapshot(s.host, HWP(4), 1); // autosave (compaction)
    await tick();
    assert.equal(s.hub.baseSeq, 1);
    assert.equal(existsSync(s.out), false, 'autosave writes nothing next to the document');
    assert.equal(s.hub.dirty, true, 'autosave is not a save');

    // a resumed session counts as unsaved
    const resumed = new CoworkHub(s.auth, DocStore.open(join(s.sessions, 's1')));
    assert.equal(resumed.dirty, true);
    resumed.dispose();

    // ending with save exports HWPX (the base is HWP) and writes the Hangul file
    const ending = s.hub.end();
    s.answerSnapshot(s.host, ZIP(4), 1);
    const end = await ending;
    assert.equal(end.path, join(s.out, '보고서_공동편집.hwpx'));
    assert.deepEqual(new Uint8Array(readFileSync(end.path!)), ZIP(4));
    assert.ok(existsSync(join(s.sessions, 's1', 'ended.json')));
    assert.deepEqual(kim.c.last('bye'), { t: 'bye', reason: 'session-ended' });
  } finally {
    s.cleanup();
  }

  const d = setup();
  try {
    const kim = d.join('김민수');
    const doc = FakeDoc.create(['hello']);
    d.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    d.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    // "저장하지 않고 종료": no file, no snapshot, and the session record is gone (nothing to recover)
    const end = await d.hub.end({ save: false });
    assert.deepEqual(end, {});
    assert.equal(d.host.c.all('snapshotRequest').length, 0);
    assert.equal(existsSync(d.out), false);
    assert.equal(existsSync(join(d.sessions, 's1')), false);
    assert.deepEqual(DocStore.list(d.sessions), []);
    assert.deepEqual(await d.hub.end(), {}, 'ending again does nothing');
    assert.equal(existsSync(join(d.sessions, 's1')), false);
  } finally {
    d.cleanup();
  }

  const c = setup();
  try {
    // nothing edited: ending with save writes nothing (the original is the document)
    assert.deepEqual(await c.hub.end(), {});
    assert.equal(existsSync(c.out), false);
  } finally {
    c.cleanup();
  }
});

test('a checkpoint asked for during a document lock runs when the lock ends', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    s.lock(kim, { t: 'doc' });
    s.send(s.host, { t: 'frozen' });
    assert.equal(kim.c.last('lockResult')!.ok, true);

    s.send(s.host, { t: 'checkpoint', memo: '대기' });
    assert.equal(s.host.c.last('notice')!.level, 'info', 'queued, not refused');
    const freezes = kim.c.all('freeze').length;

    s.send(kim, { t: 'unlock', kind: 'doc' });
    assert.equal(kim.c.all('freeze').length, freezes + 1, 'the checkpoint freeze starts right after');
    s.send(kim, { t: 'frozen' });
    s.send(s.host, { t: 'frozen' });
    await tick();
    s.answerSnapshot(s.host, ZIP(3), 0);
    await tick();
    await tick();
    assert.equal(kim.c.last('checkpoints')!.list[0]!.memo, '대기');
  } finally {
    s.cleanup();
  }
});

test('one export at a time: a save during a compaction asks again for HWPX; an HWPX base is reused', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello']);
    s.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    const compacting = s.hub.requestSnapshot();
    const saving = s.hub.save();
    assert.equal(s.host.c.all('snapshotRequest').length, 1, 'the save waits for the compaction');
    s.answerSnapshot(s.host, HWP(5), 1);
    await compacting;
    await tick();
    assert.equal(s.host.c.last('snapshotRequest')!.format, 'hwpx');
    s.answerSnapshot(s.host, ZIP(5), 1);
    assert.deepEqual(new Uint8Array(readFileSync((await saving).path)), ZIP(5));
    assert.equal(s.hub.baseSeq, 1);
  } finally {
    s.cleanup();
  }

  const x = setup({}, 'hwpx');
  try {
    const kim = x.join('김민수');
    const doc = FakeDoc.create(['hello']);
    x.lock(kim, { t: 'para', addr: bodyAddr(0, 0) });
    x.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'ab')]);
    // an HWPX original: the saved snapshot also becomes the base
    const saving = x.hub.save();
    x.answerSnapshot(x.host, ZIP(6), 1);
    assert.equal((await saving).path, join(x.out, '보고서_공동편집.hwpx'));
    assert.equal(x.hub.baseSeq, 1);
  } finally {
    x.cleanup();
  }
});

test('profile changes reach everyone; people who left stay in the list until kicked', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    const free = AUTHOR_COLORS.find((c) => !s.auth.all().some((p) => p.color === c))!;
    s.send(kim, { t: 'profile', name: '김팀장', color: free });
    const me = lee.c.last('users')!.list.find((u) => u.id === kim.p.id)!;
    assert.deepEqual([me.name, me.color], ['김팀장', free]);
    assert.equal(s.host.c.last('users')!.list.find((u) => u.id === kim.p.id)!.name, '김팀장');

    // refused: a notice, no change
    const before = lee.c.all('users').length;
    s.send(kim, { t: 'profile', name: '이영희' });
    assert.match(kim.c.last('notice')!.text, /같은 이름/);
    s.send(kim, { t: 'profile', color: lee.p.color });
    assert.match(kim.c.last('notice')!.text, /다른 참여자가 쓰는 색/);
    s.send(kim, { t: 'profile', color: 'red;x' } as unknown as ClientMsg);
    assert.match(kim.c.last('notice')!.text, /고를 수 없는 색/);
    assert.equal(lee.c.all('users').length, before);

    // leaving keeps the name and colour for the highlights, marked as not connected
    s.hub.detach(kim.p.id, kim.c);
    const left = lee.c.last('users')!.list.find((u) => u.id === kim.p.id)!;
    assert.deepEqual([left.name, left.connected], ['김팀장', false]);
    // ... and frees the name for someone who comes back
    const back = s.join('김팀장');
    assert.equal(back.c.last('welcome')!.you.name, '김팀장');
    s.hub.kick(kim.p.id);
    assert.equal(lee.c.last('users')!.list.some((u) => u.id === kim.p.id), false, 'kicked: gone from the list');
  } finally {
    s.cleanup();
  }
});

test('saving by participants: only the host allows it, everyone hears it, newcomers and resyncs get it with the welcome', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    assert.equal(kim.c.last('welcome')!.guestSave, false, 'off at the start');
    s.send(kim, { t: 'guestSave', on: true });
    s.hub.setRole(kim.p.id, 'admin');
    s.send(kim, { t: 'guestSave', on: true });
    assert.equal(s.host.c.last('guestSave'), undefined, 'not a participant, not an admin');

    s.send(s.host, { t: 'guestSave', on: true });
    for (const p of [s.host, kim]) assert.deepEqual(p.c.last('guestSave'), { t: 'guestSave', on: true });
    assert.equal(s.join('이영희').c.last('welcome')!.guestSave, true);
    s.send(s.host, { t: 'guestSave', on: true });
    assert.equal(kim.c.all('guestSave').length, 1, 'said once');

    // anything but `true` stops it
    s.send(s.host, { t: 'guestSave', on: 'yes' } as unknown as ClientMsg);
    assert.equal(kim.c.last('guestSave')!.on, false);
    s.send(kim, { t: 'resync' });
    assert.equal(kim.c.last('welcome')!.guestSave, false);
  } finally {
    s.cleanup();
  }
});

test('presenter mode: anyone takes it, the view goes to the others, it ends by pressing again or leaving', async () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    // a view from someone who does not present is dropped
    s.send(kim, { t: 'view', page: 1, x: 10, y: 20 });
    assert.equal(lee.c.last('view'), undefined);

    s.send(kim, { t: 'present', on: true });
    for (const p of [s.host, kim, lee]) assert.equal(p.c.last('presenter')!.id, kim.p.id);
    s.send(kim, { t: 'view', page: 2, x: 300, y: 450.5 });
    assert.deepEqual(lee.c.last('view'), { t: 'view', page: 2, x: 300, y: 450.5 });
    assert.deepEqual(s.host.c.last('view'), { t: 'view', page: 2, x: 300, y: 450.5 });
    assert.equal(kim.c.last('view'), undefined, 'not back to the presenter');
    // bad values are dropped; too soon after the last one too
    await new Promise((r) => setTimeout(r, 50));
    for (const bad of [{ page: -1, x: 0, y: 0 }, { page: 1.5, x: 0, y: 0 }, { page: 0, x: 1e9, y: 0 }, { page: 0, x: 0, y: 'a' }]) {
      s.send(kim, { t: 'view', ...bad } as unknown as ClientMsg);
    }
    assert.equal(lee.c.all('view').length, 1);
    s.send(kim, { t: 'view', page: 3, x: 1, y: 2 });
    s.send(kim, { t: 'view', page: 4, x: 1, y: 2 });
    assert.equal(lee.c.all('view').length, 2, 'the second within 40 ms is dropped');

    // a newcomer hears who presents and where
    const park = s.join('박지훈');
    assert.equal(park.c.last('presenter')!.id, kim.p.id);
    assert.deepEqual(park.c.last('view'), { t: 'view', page: 3, x: 1, y: 2 });

    // someone else takes it; ending one's own only
    s.send(lee, { t: 'present', on: true });
    assert.equal(kim.c.last('presenter')!.id, lee.p.id);
    s.send(kim, { t: 'present', on: false });
    assert.equal(park.c.last('presenter')!.id, lee.p.id, 'only the presenter ends it');
    s.send(lee, { t: 'present', on: false });
    assert.equal(park.c.last('presenter')!.id, null);

    // the presenter leaving ends it
    s.send(park, { t: 'present', on: true });
    s.hub.detach(park.p.id, park.c);
    assert.equal(kim.c.last('presenter')!.id, null);
    const again = s.join('정수진');
    assert.equal(again.c.last('presenter'), undefined, 'nobody presents: nothing said');
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------ no lock without an end (0.9.6)

const para = (i: number) => ({ t: 'para', addr: bodyAddr(0, i) }) as const;

test('longest hold: a paragraph somebody waits for is handed over after 3 minutes, without losing typing', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const s = setup({ maxHoldMs: 180_000, yieldMs: 5_000, idleLockMs: 60_000 });
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello', 'world']);
    s.lock(kim, para(0));
    /** kim keeps typing, so the paragraph never becomes idle. */
    const typeFor = (ms: number) => {
      for (let i = 0; i < ms; i += 10_000) {
        t.mock.timers.tick(10_000);
        s.op(kim, s.hub.seq, [capInsert(doc, bodyAddr(0, 0), 0, 'a')]);
      }
    };
    typeFor(300_000);
    assert.equal(kim.c.last('yield'), undefined, 'nobody waits: no limit');
    assert.equal(kim.c.last('reject'), undefined);

    // a second person: held for long already, so kim is asked at once and the answer waits for it
    s.send(s.host, { t: 'lock', target: para(0), seq: s.hub.seq, id: 7 });
    assert.deepEqual(kim.c.last('yield'), { t: 'yield', kinds: ['para'], toName: '호스트' });
    assert.equal(s.host.c.last('lockResult'), undefined);
    s.op(kim, s.hub.seq, [capInsert(doc, bodyAddr(0, 0), 0, 'b')]); // what was typed still goes in
    assert.equal(kim.c.last('reject'), undefined);
    s.send(kim, { t: 'unlock', kind: 'para' });
    assert.deepEqual({ ok: s.host.c.last('lockResult')!.ok, id: s.host.c.last('lockResult')!.id }, { ok: true, id: 7 });
    assert.equal(s.hub.lockList()[0]!.owner, s.host.p.id);

    // kim asks in turn: told no first, then handed over when the limit is reached
    s.send(kim, { t: 'lock', target: para(0), seq: s.hub.seq, id: 8 });
    assert.deepEqual({ ok: kim.c.last('lockResult')!.ok, holder: kim.c.last('lockResult')!.holder }, { ok: false, holder: s.host.p.id });
    for (let i = 0; i < 18; i++) {
      assert.equal(s.host.c.last('yield'), undefined);
      s.op(s.host, s.hub.seq, [capInsert(doc, bodyAddr(0, 0), 0, 'c')]);
      t.mock.timers.tick(10_000);
    }
    assert.deepEqual(s.host.c.last('yield'), { t: 'yield', kinds: ['para'], toName: '김민수' });
    // the host's editor does not answer: taken after yieldMs, and its typing is refused from then on
    t.mock.timers.tick(6_000);
    assert.equal(s.hub.lockList()[0]!.owner, kim.p.id);
    assert.match(kim.c.last('notice')!.text, /이제 편집할 수 있습니다/);
    s.op(s.host, s.hub.seq, [capInsert(doc, bodyAddr(0, 0), 0, 'd')]);
    assert.equal(s.host.c.last('reject')!.reason, 'locked');
    // handed over but not used: free again soon
    t.mock.timers.tick(20_000);
    assert.equal(s.hub.lockList().length, 0);
  } finally {
    s.cleanup();
  }
});

test('waiting for a paragraph ends when it is free, when the waiter goes elsewhere, and follows the document', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const lee = s.join('이영희');
    const doc = FakeDoc.create(['one', 'two', 'three']);
    s.lock(kim, para(2));
    s.lock(s.host, para(2));
    s.lock(lee, para(2));
    assert.equal(lee.c.last('lockResult')!.ok, false);
    s.lock(lee, para(1)); // lee no longer waits
    s.lock(lee, para(0));
    s.op(lee, 0, [capSplit(doc, bodyAddr(0, 0), 1)]); // paragraph 2 is number 3 now
    s.send(kim, { t: 'unlock', kind: 'para' });
    const held = s.hub.lockList().find((e) => e.owner === s.host.p.id)!;
    assert.deepEqual(held.target, para(3));
    // the holder just disappears
    s.lock(kim, para(3));
    s.hub.detach(s.host.p.id, s.host.c);
    assert.deepEqual(s.hub.lockList().find((e) => e.owner === kim.p.id)!.target, para(3));
  } finally {
    s.cleanup();
  }
});

test('every lock request and unlock is answered', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const answers = () => kim.c.all('lockResult').map((m) => [m.id, m.ok]);
    s.send(kim, { t: 'lock', target: { t: 'para', addr: { sec: -1, path: [], para: 0 } }, seq: 0, id: 1 });
    s.send(kim, { t: 'lock', target: para(0), seq: 99, id: 2 }); // a sequence that does not exist (yet)
    s.lock(s.host, { t: 'region', anchor: bodyAddr(0, 1), ctrl: 0 });
    s.send(kim, { t: 'lock', target: { t: 'doc' }, seq: 0, id: 3 });
    assert.deepEqual(answers(), [[1, false], [2, false], [3, false]]);
    s.send(s.host, { t: 'unlock', kind: 'region' });
    // asked twice while the others are being frozen: both get an answer, the last one the lock
    s.send(kim, { t: 'lock', target: { t: 'doc' }, seq: 0, id: 4 });
    s.send(kim, { t: 'lock', target: { t: 'doc' }, seq: 0, id: 5 });
    s.send(s.host, { t: 'frozen' });
    assert.deepEqual(answers().slice(3), [[4, false], [5, true]]);
    s.send(kim, { t: 'unlock', kind: 'doc' });
    // nothing held any more: the editor still gets the list it waits for
    const lists = kim.c.all('locks').length;
    s.send(kim, { t: 'unlock', kind: 'para' });
    assert.equal(kim.c.all('locks').length, lists + 1);
  } finally {
    s.cleanup();
  }
});

test('alone, document-wide edits need no lock; with others they do', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const s = setup();
  try {
    const doc = FakeDoc.create(['hello']);
    const edit = () => s.op(s.host, s.hub.seq, [capInsert(doc, bodyAddr(0, 0), 0, 'x')], 'C');
    edit();
    assert.equal(s.host.c.last('ack')!.seq, 1);
    const kim = s.join('김민수');
    edit(); // was on its way when kim joined
    assert.equal(s.host.c.last('ack')!.seq, 2);
    s.op(kim, 2, [capInsert(doc, bodyAddr(0, 0), 0, 'y')], 'C');
    assert.equal(kim.c.last('reject')!.reason, 'locked');
    t.mock.timers.tick(11_000);
    edit();
    assert.equal(s.host.c.last('reject')!.reason, 'locked');
  } finally {
    s.cleanup();
  }
});

test('joining during a document lock: the welcome says so; the end reaches everyone', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    s.lock(kim, { t: 'doc' });
    s.send(s.host, { t: 'frozen' });
    const lee = s.join('이영희');
    assert.deepEqual(lee.c.last('welcome')!.freeze, { holder: kim.p.id, holderName: '김민수' });
    // the holder opens the document in another window: the old window's lock ends
    const again = s.connect(kim.p);
    assert.equal(again.c.last('welcome')!.freeze, undefined);
    assert.ok(lee.c.last('unfreeze'));
    assert.equal(s.hub.lockList().length, 0);
  } finally {
    s.cleanup();
  }
});

test('an edit is acknowledged even when the session folder cannot be written', () => {
  const s = setup();
  try {
    const kim = s.join('김민수');
    const doc = FakeDoc.create(['hello']);
    const store = (s.hub as unknown as { store: { appendLog: () => void } }).store;
    store.appendLog = () => {
      throw new Error('ENOSPC');
    };
    s.op(kim, 0, [capInsert(doc, bodyAddr(0, 0), 0, 'x')]);
    s.op(kim, 1, [capInsert(doc, bodyAddr(0, 0), 0, 'y')]);
    assert.equal(kim.c.last('ack')!.seq, 2);
    assert.equal(s.host.c.last('op')!.entry.seq, 2);
    assert.equal(s.host.c.all('notice').length, 1, 'the host hears about it once');
    assert.equal(kim.c.last('notice'), undefined);
  } finally {
    s.cleanup();
  }
});
