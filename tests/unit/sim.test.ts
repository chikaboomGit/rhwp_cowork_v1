// Randomised convergence test: several clients edit concurrently over a network
// with random delays (FIFO per link). At the end every document and every
// authorship layer must equal the server's, and every highlighted character
// must belong to the client that typed it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AttributionLayer } from '../../packages/protocol/src/index.ts';
import { CTRL, type FakeDoc } from './helpers/fake-doc.ts';
import { owners, Sim, type Stats } from './helpers/sim.ts';

export function checkAuthorship(doc: FakeDoc, layer: AttributionLayer): void {
  const covered = new Set<string>();
  for (const { addr, runs } of layer.entries()) {
    assert.ok(doc.exists(addr), `attributed paragraph ${JSON.stringify(addr)} does not exist`);
    const text = doc.para(addr).text;
    for (const r of runs) {
      assert.ok(r.end <= text.length, `run ${JSON.stringify(r)} beyond paragraph length ${text.length}`);
      for (let i = r.start; i < r.end; i++) {
        const ch = text[i]!;
        if (ch !== CTRL) assert.equal(owners.get(ch), r.author, `char '${ch}' attributed to ${r.author}`);
        covered.add(`${JSON.stringify(addr)}@${i}`);
      }
    }
  }
  for (const addr of doc.allAddrs()) {
    const text = doc.para(addr).text;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (owners.has(ch) || ch === CTRL) {
        assert.ok(covered.has(`${JSON.stringify(addr)}@${i}`), `typed char '${ch}' at ${JSON.stringify(addr)}:${i} not attributed`);
      }
    }
  }
}

export function runSeed(seed: number, nClients: number, ticks: number, hold = false): Stats {
  const sim = new Sim(seed, nClients, hold);
  sim.run(ticks);
  const want = sim.ref.serialize();
  const wantAttr = JSON.stringify(sim.seqr.attribution.toJSON());
  for (const c of sim.clients) {
    assert.equal(c.resyncing, false, `${c.id} still resyncing`);
    assert.equal(c.sync.pending, false, `${c.id} still has pending ops`);
    assert.equal(c.doc.serialize(), want, `seed ${seed}: ${c.id} document diverged`);
    assert.equal(JSON.stringify(c.sync.confirmed.toJSON()), wantAttr, `seed ${seed}: ${c.id} authorship diverged`);
    assert.equal(JSON.stringify(c.sync.displayLayer().toJSON()), wantAttr, `seed ${seed}: ${c.id} display layer diverged`);
  }
  checkAuthorship(sim.ref, sim.seqr.attribution);
  return sim.stats;
}

test('concurrent editing converges (documents, authorship, attribution correctness)', () => {
  const total: Stats = { ops: 0, rejects: 0, resyncs: 0, structural: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const s = runSeed(seed, 2 + (seed % 3), 800);
    total.ops += s.ops;
    total.rejects += s.rejects;
    total.resyncs += s.resyncs;
    total.structural += s.structural;
  }
  console.log(`  sim: ${total.ops} ops (${total.structural} structural), ${total.rejects} rejected, ${total.resyncs} resyncs`);
  assert.ok(total.ops > 1000);
  // Rejections only come from lock races; they must stay rare.
  assert.ok(total.rejects < total.ops * 0.05, `too many rejects: ${total.rejects}/${total.ops}`);
});

test('concurrent editing converges when typing is held back until it pauses', () => {
  const total: Stats = { ops: 0, rejects: 0, resyncs: 0, structural: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const s = runSeed(seed, 2 + (seed % 3), 800, true);
    total.ops += s.ops;
    total.rejects += s.rejects;
    total.resyncs += s.resyncs;
  }
  console.log(`  sim (held typing): ${total.ops} ops, ${total.rejects} rejected, ${total.resyncs} resyncs`);
  assert.ok(total.ops > 1000);
  assert.ok(total.rejects < total.ops * 0.05, `too many rejects: ${total.rejects}/${total.ops}`);
});
