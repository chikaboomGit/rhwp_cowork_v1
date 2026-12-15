// Network simulator for the protocol tests: a server (Sequencer + reference
// FakeDoc) and clients (FakeDoc + ClientSync) exchanging messages over FIFO
// links with random interleaving.

import {
  AttributionLayer,
  ClientSync,
  deltasOfSteps,
  LockTable,
  mapLockEntries,
  mapLockTarget,
  Sequencer,
  touchedAddrs,
  type Batch,
  type LockEntry,
  type LockTarget,
  type OpClass,
  type ParaAddr,
  type SequencedBatch,
  type Step,
} from '../../../packages/protocol/src/index.ts';
import {
  capDelete,
  capInsert,
  capInsertTable,
  capMerge,
  capRange,
  capSplit,
  CTRL,
  FakeDoc,
} from './fake-doc.ts';

type ToServer = { t: 'op'; baseSeq: number; batch: Batch } | { t: 'lock'; target: LockTarget; seq: number } | { t: 'resync' };
type ToClient =
  | { t: 'ack'; id: string; seq: number; ts: number }
  | { t: 'op'; entry: SequencedBatch }
  | { t: 'reject'; id: string; reason: string }
  | { t: 'locks'; list: LockEntry[] }
  | { t: 'lockResult'; ok: boolean }
  | { t: 'snapshot'; seq: number; doc: FakeDoc; attribution: ReturnType<AttributionLayer['toJSON']>; locks: LockEntry[] };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABETS = ['abc', 'def', 'ghi', 'jkl'];
export const owners = new Map<string, string>();
ALPHABETS.forEach((alpha, i) => [...alpha].forEach((ch) => owners.set(ch, `c${i}`)));

export interface Stats {
  ops: number;
  rejects: number;
  resyncs: number;
  structural: number;
}

export class Sim {
  rng: () => number;
  now = 1000;
  seqr = new Sequencer();
  ref: FakeDoc;
  clients: Client[] = [];
  up = new Map<string, ToServer[]>();
  down = new Map<string, ToClient[]>();
  stats: Stats = { ops: 0, rejects: 0, resyncs: 0, structural: 0 };
  /** Clients hold typing back until it pauses (ClientSync schedule hook) on a virtual clock. */
  hold: boolean;
  clock = 0;
  timers: Array<{ at: number; fn: () => void; live: boolean }> = [];

  constructor(seed: number, nClients: number, hold = false) {
    this.hold = hold;
    this.rng = mulberry32(seed);
    this.ref = FakeDoc.create(['0123', '4567', '89', '', '0123456']);
    for (let i = 0; i < nClients; i++) {
      const id = `c${i}`;
      this.up.set(id, []);
      this.down.set(id, []);
      this.clients.push(new Client(id, ALPHABETS[i]!, this));
    }
  }

  snapshotMsg(): ToClient {
    return {
      t: 'snapshot',
      seq: this.seqr.seq,
      doc: this.ref.clone(),
      attribution: this.seqr.attribution.toJSON(),
      locks: this.seqr.locks.list(),
    };
  }

  toClient(id: string, msg: ToClient): void {
    this.down.get(id)!.push(structuredClone(msg));
  }

  broadcastLocks(): void {
    const list = this.seqr.locks.list();
    for (const c of this.clients) this.toClient(c.id, { t: 'locks', list });
  }

  serverHandle(from: string, msg: ToServer): void {
    this.now += 1;
    if (msg.t === 'op') {
      const r = this.seqr.submit(msg.baseSeq, msg.batch, this.now);
      if (r.ok) {
        this.ref.applySteps(r.entry.batch.steps);
        this.toClient(from, { t: 'ack', id: msg.batch.id, seq: r.entry.seq, ts: r.entry.ts });
        for (const c of this.clients) if (c.id !== from) this.toClient(c.id, { t: 'op', entry: r.entry });
        this.broadcastLocks();
      } else {
        this.stats.rejects += 1;
        this.toClient(from, { t: 'reject', id: msg.batch.id, reason: r.reason });
      }
    } else if (msg.t === 'lock') {
      // The client sends lock requests only when it has nothing unacknowledged, so
      // every entry after msg.seq is someone else's: map the target through them.
      const ds = this.seqr.deltasSince(msg.seq);
      const target = ds && mapLockTarget(msg.target, ds);
      const r = target ? this.seqr.locks.acquire(from, target, this.now) : { ok: false };
      this.broadcastLocks();
      this.toClient(from, { t: 'lockResult', ok: r.ok });
    } else {
      this.stats.resyncs += 1;
      this.toClient(from, this.snapshotMsg());
    }
  }

  deliverOne(): boolean {
    const queues: Array<() => void> = [];
    for (const [id, q] of this.up) if (q.length) queues.push(() => this.serverHandle(id, q.shift()!));
    for (const c of this.clients) {
      const q = this.down.get(c.id)!;
      if (q.length) queues.push(() => c.receive(q.shift()!));
    }
    if (!queues.length) return false;
    queues[Math.floor(this.rng() * queues.length)]!();
    return true;
  }

  schedule(fn: () => void, ms: number): () => void {
    const t = { at: this.clock + ms, fn, live: true };
    this.timers.push(t);
    return () => (t.live = false);
  }

  /** Run the timers due by now; true when one ran. */
  fireTimers(): boolean {
    const due = this.timers.filter((t) => t.live && t.at <= this.clock);
    this.timers = this.timers.filter((t) => t.live && t.at > this.clock);
    for (const t of due) t.fn();
    return due.length > 0;
  }

  run(ticks: number): void {
    for (const c of this.clients) c.receive(this.snapshotMsg());
    for (let i = 0; i < ticks; i++) {
      this.clock += 40; // one tick of virtual time
      this.fireTimers();
      if (this.rng() < 0.4) this.clients[Math.floor(this.rng() * this.clients.length)]!.act();
      else this.deliverOne();
    }
    let guard = 0;
    for (;;) {
      while (this.deliverOne()) if (++guard > 1_000_000) throw new Error('did not quiesce');
      if (!this.timers.some((t) => t.live)) break;
      this.clock += 1000;
      this.fireTimers();
    }
  }
}

export class Client {
  id: string;
  alphabet: string;
  sim: Sim;
  doc = FakeDoc.create([]);
  sync!: ClientSync;
  serverLocks: LockEntry[] = [];
  resyncing = true;
  /** A lock request is in flight: the caret moved, wait for the grant before typing. */
  lockPending = false;

  constructor(id: string, alphabet: string, sim: Sim) {
    this.id = id;
    this.alphabet = alphabet;
    this.sim = sim;
  }

  private send(msg: ToServer): void {
    this.sim.up.get(this.id)!.push(structuredClone(msg));
  }

  receive(msg: ToClient): void {
    if (this.resyncing && msg.t !== 'snapshot') return;
    switch (msg.t) {
      case 'snapshot':
        // the message went through structuredClone (wire), so rebuild the class instance
        this.doc = new FakeDoc(structuredClone(msg.doc.sections));
        this.serverLocks = msg.locks;
        this.sync = new ClientSync(this.id, msg.seq, AttributionLayer.fromJSON(msg.attribution), {
          send: (baseSeq, batch) => this.send({ t: 'op', baseSeq, batch }),
          applyRemote: (steps) => this.doc.applySteps(steps),
          resync: () => {
            this.resyncing = true;
            this.send({ t: 'resync' });
          },
          onConfirmed: (steps) => {
            this.serverLocks = mapLockEntries(this.serverLocks, deltasOfSteps(steps));
          },
          ...(this.sim.hold ? { schedule: (fn: () => void, ms: number) => this.sim.schedule(fn, ms) } : {}),
        });
        this.resyncing = false;
        this.lockPending = false;
        return;
      case 'ack':
        this.sync.onAck(msg.id, msg.seq, msg.ts);
        return;
      case 'op':
        this.sync.onRemote(msg.entry);
        return;
      case 'reject':
        this.sync.onReject(msg.id, msg.reason);
        return;
      case 'locks':
        this.serverLocks = msg.list;
        return;
      case 'lockResult':
        this.lockPending = false;
        return;
    }
  }

  private int(n: number): number {
    return Math.floor(this.sim.rng() * n);
  }

  act(): void {
    if (this.resyncing || this.lockPending) return;
    const rng = this.sim.rng;
    const locks = this.sync.localLocks(this.serverLocks);
    const mine = locks.find((l) => l.owner === this.id && l.target.t === 'para');
    if (!mine || rng() < 0.12) {
      const all = this.doc.allAddrs();
      const target: LockTarget = { t: 'para', addr: all[this.int(all.length)]! };
      this.lockPending = true;
      this.sync.control((seq) => this.send({ t: 'lock', target, seq }));
      return;
    }
    const addr = (mine.target as { addr: ParaAddr }).addr;
    if (!this.doc.exists(addr)) return;
    const others = LockTable.fromList(locks.filter((l) => l.owner !== this.id));
    const p = this.doc.para(addr);
    const container = this.doc.container(addr);
    const r = rng();
    let step: Step | null = null;
    let cls: OpClass = 'A';
    if (r < 0.4) {
      const len = 1 + this.int(3);
      let text = '';
      for (let i = 0; i < len; i++) text += this.alphabet[this.int(this.alphabet.length)];
      step = capInsert(this.doc, addr, this.int(p.text.length + 1), text);
    } else if (r < 0.55) {
      if (p.text.length > 0) {
        const off = this.int(p.text.length);
        let count = 1 + this.int(3);
        count = Math.min(count, p.text.length - off);
        if (!p.text.slice(off, off + count).includes(CTRL)) step = capDelete(this.doc, addr, off, count);
      }
    } else if (r < 0.67) {
      step = capSplit(this.doc, addr, this.int(p.text.length + 1));
    } else if (r < 0.77) {
      if (addr.para > 0) step = capMerge(this.doc, addr);
    } else if (r < 0.87) {
      if (addr.path.length < 2) {
        step = capInsertTable(this.doc, addr, this.int(p.text.length + 1), 1 + this.int(3));
        cls = 'B';
      }
    } else {
      const span = 1 + this.int(2);
      if (addr.para + span < container.paras.length) {
        const to = { ...addr, para: addr.para + span };
        const tp = this.doc.para(to);
        step = capRange(this.doc, addr, this.int(p.text.length + 1), to, this.int(tp.text.length + 1));
        cls = 'B';
      }
    }
    if (!step) return;
    if (!others.canEdit(this.id, touchedAddrs([step])).ok) return;
    this.doc.applySteps([step]);
    this.sim.stats.ops += 1;
    if (cls !== 'A' || step.effects.some((e) => e.t !== 'ins' && e.t !== 'del')) this.sim.stats.structural += 1;
    this.sync.local([step], cls);
  }
}

