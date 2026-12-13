// Operational transform for step lists.
//
// Thanks to paragraph / region / document locks, two concurrent batches never
// touch the same characters, so transforming only has to move paragraph and
// control indices. If a transform would make an address disappear, the locks
// were bypassed (a race); we raise TransformConflict and the caller falls back
// to rejecting the batch / resyncing.

import { regionProbe } from './rhwp-path.ts';
import {
  cloneStep,
  deltasOfStep,
  rewriteArgs,
  touchedAddrs,
  type Effect,
  type Step,
} from './ops.ts';
import { addrsOverlap, type ParaAddr } from './para-addr.ts';
import {
  shiftAddrAll,
  transformDeltaLists,
  type ParaDelta,
  type StructureDelta,
} from './structure.ts';

export class TransformConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransformConflict';
  }
}

function shiftStrict(a: ParaAddr, ds: readonly StructureDelta[], what: string): ParaAddr {
  if (ds.length === 0) return a;
  const r = shiftAddrAll(a, ds);
  if (r.gone || r.merged) throw new TransformConflict(`${what} was removed by a concurrent edit`);
  return r.addr;
}

/**
 * Rebuild step `s` so that it applies after the deltas `other` (pre-state sequence of the other step),
 * with its own deltas replaced by `ownAfter` and post-state addresses moved through `otherAfter`.
 */
function rebase(
  s: Step,
  other: readonly StructureDelta[],
  ownAfter: readonly StructureDelta[],
  otherAfter: readonly StructureDelta[],
): Step {
  const out = cloneStep(s);
  out.addrs = out.addrs.map((a, i) => shiftStrict(a, other, `argument address #${i}`));
  let di = 0;
  const nextDelta = <T extends StructureDelta>(kind: T['t']): T => {
    const d = ownAfter[di++];
    if (!d || d.t !== kind) throw new TransformConflict('structure delta dropped by a concurrent edit');
    return d as T;
  };
  const effects: Effect[] = [];
  for (const e of out.effects) {
    switch (e.t) {
      case 'ins':
      case 'del':
        effects.push({ ...e, addr: shiftStrict(e.addr, other, `${e.t} address`) });
        break;
      case 'split':
        effects.push({ ...e, addr: shiftStrict(e.addr, other, 'split address'), d: nextDelta<ParaDelta>('para') });
        break;
      case 'merge':
        effects.push({ ...e, addr: shiftStrict(e.addr, other, 'merge address'), d: nextDelta<ParaDelta>('para') });
        break;
      case 'range': {
        const ds: StructureDelta[] = [];
        for (const d of e.ds) ds.push(nextDelta(d.t));
        effects.push({
          ...e,
          from: shiftStrict(e.from, other, 'range start'),
          to: shiftStrict(e.to, other, 'range end'),
          ds,
        });
        break;
      }
      case 'struct':
        effects.push({ t: 'struct', d: nextDelta(e.d.t) });
        break;
      case 'patch':
        effects.push({ ...e, addr: shiftStrict(e.addr, otherAfter, 'patch address') });
        break;
      case 'clearRegion': {
        const probe = shiftStrict(regionProbe(e.anchor, e.ctrl), other, 'region');
        const host = probe.path[probe.path.length - 1]!;
        effects.push({ t: 'clearRegion', anchor: { sec: probe.sec, path: probe.path.slice(0, -1), para: host.para }, ctrl: host.ctrl });
        break;
      }
      case 'reset':
        effects.push(e);
        break;
    }
  }
  if (di !== ownAfter.length) throw new TransformConflict('structure delta count mismatch');
  out.effects = effects;
  rewriteArgs(out);
  return out;
}

/**
 * Transform two steps from the same state. Returns [a after b, b after a].
 * Throws TransformConflict when both touch the same paragraph (or one touches a
 * paragraph hosting a table the other edits): character offsets are never
 * transformed, so such concurrent edits cannot be reconciled.
 */
export function transformStepPair(a: Step, b: Step, aLater: boolean): [Step, Step] {
  const ta = touchedAddrs([a]);
  if (ta.length) {
    const tb = touchedAddrs([b]);
    for (const x of ta) for (const y of tb) {
      if (addrsOverlap(x, y)) throw new TransformConflict('concurrent edits touch the same paragraph');
    }
  }
  const dA = deltasOfStep(a);
  const dB = deltasOfStep(b);
  if (dA.length === 0 && dB.length === 0) return [a, b];
  const [dA2, dB2] = transformDeltaLists(dA, dB, aLater);
  if (dA2.length !== dA.length || dB2.length !== dB.length) {
    throw new TransformConflict('structure delta dropped by a concurrent edit');
  }
  const a2 = dB.length === 0 ? a : rebase(a, dB, dA2, dB2);
  const b2 = dA.length === 0 ? b : rebase(b, dA, dB2, dA2);
  return [a2, b2];
}

/**
 * Transform step lists A and B (same starting state).
 * Returns [A', B']: A' applies after B, B' applies after A.
 * `aLater` = A was ordered after B by the server (breaks insertion ties).
 */
export function transformSteps(A: readonly Step[], B: readonly Step[], aLater: boolean): [Step[], Step[]] {
  let bs: Step[] = [...B];
  const outA: Step[] = [];
  for (const a0 of A) {
    let a = a0;
    const nextB: Step[] = [];
    for (const b of bs) {
      const [a2, b2] = transformStepPair(a, b, aLater);
      a = a2;
      nextB.push(b2);
    }
    bs = nextB;
    outA.push(a);
  }
  return [outA, bs];
}
