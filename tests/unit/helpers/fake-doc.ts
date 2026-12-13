// A tiny stand-in for the rhwp document used by the protocol tests.
// Paragraph text marks each control (table) with CTRL; `ctrls` holds them in order.
// The capture helpers measure the same facts the real rhwp capture layer will.

import {
  containerOf,
  registerCellPathCodec,
  type ContainerAddr,
  type CtrlDelta,
  type ParaAddr,
  type ParaDelta,
  type Step,
  type StructureDelta,
} from '../../../packages/protocol/src/index.ts';

export const CTRL = '□';

export interface FCtrl {
  cells: FContainer[];
}
export interface FPara {
  text: string;
  ctrls: FCtrl[];
}
export interface FContainer {
  paras: FPara[];
}

registerCellPathCodec('test', {
  encode: (addr) => JSON.stringify(addr),
  decode: (json) => JSON.parse(json) as ParaAddr,
});

const enc = (a: ParaAddr) => JSON.stringify(a);
const dec = (s: unknown) => JSON.parse(String(s)) as ParaAddr;

export class FakeDoc {
  sections: FContainer[];

  constructor(sections: FContainer[]) {
    this.sections = sections;
  }

  static create(paraTexts: string[]): FakeDoc {
    return new FakeDoc([{ paras: paraTexts.map((text) => ({ text, ctrls: [] })) }]);
  }

  clone(): FakeDoc {
    return new FakeDoc(structuredClone(this.sections));
  }

  serialize(): string {
    return JSON.stringify(this.sections);
  }

  container(c: ContainerAddr): FContainer {
    const sec = this.sections[c.sec];
    if (!sec) throw new Error(`no section ${c.sec}`);
    let cur: FContainer = sec;
    for (const s of c.path) {
      const p: FPara | undefined = cur.paras[s.para];
      const ctrl: FCtrl | undefined = p?.ctrls[s.ctrl];
      const cell: FContainer | undefined = ctrl?.cells[s.cell];
      if (!cell) throw new Error(`bad path ${JSON.stringify(c)}`);
      cur = cell;
    }
    return cur;
  }

  para(a: ParaAddr): FPara {
    const p = this.container(a).paras[a.para];
    if (!p) throw new Error(`no paragraph ${JSON.stringify(a)}`);
    return p;
  }

  exists(a: ParaAddr): boolean {
    try {
      this.para(a);
      return true;
    } catch {
      return false;
    }
  }

  /** Every paragraph address in document order (body and nested cells). */
  allAddrs(): ParaAddr[] {
    const out: ParaAddr[] = [];
    const walk = (c: ContainerAddr, cont: FContainer, depth: number) => {
      cont.paras.forEach((p, i) => {
        out.push({ sec: c.sec, path: c.path, para: i });
        if (depth >= 2) return;
        p.ctrls.forEach((ctrl, ci) =>
          ctrl.cells.forEach((cell, celli) =>
            walk({ sec: c.sec, path: [...c.path, { para: i, ctrl: ci, cell: celli }] }, cell, depth + 1),
          ),
        );
      });
    };
    this.sections.forEach((s, i) => walk({ sec: i, path: [] }, s, 0));
    return out;
  }

  static ctrlsBefore(p: FPara, off: number): number {
    let n = 0;
    for (let i = 0; i < off && i < p.text.length; i++) if (p.text[i] === CTRL) n++;
    return n;
  }

  // ---- methods replayed from WireCall (m, a) ----

  insertText(addr: string, off: number, text: string): void {
    const p = this.para(dec(addr));
    p.text = p.text.slice(0, off) + text + p.text.slice(off);
  }

  deleteText(addr: string, off: number, count: number): void {
    const p = this.para(dec(addr));
    if (p.text.slice(off, off + count).includes(CTRL)) throw new Error('deleteText over a control');
    p.text = p.text.slice(0, off) + p.text.slice(off + count);
  }

  splitParagraph(addr: string, off: number): void {
    const a = dec(addr);
    const c = this.container(a);
    const p = this.para(a);
    const k = FakeDoc.ctrlsBefore(p, off);
    const tail: FPara = { text: p.text.slice(off), ctrls: p.ctrls.slice(k) };
    p.text = p.text.slice(0, off);
    p.ctrls = p.ctrls.slice(0, k);
    c.paras.splice(a.para + 1, 0, tail);
  }

  mergeParagraph(addr: string): void {
    const a = dec(addr);
    const c = this.container(a);
    const prev = c.paras[a.para - 1];
    const p = c.paras[a.para];
    if (!prev || !p) throw new Error('bad merge');
    prev.text += p.text;
    prev.ctrls.push(...p.ctrls);
    c.paras.splice(a.para, 1);
  }

  insertTable(addr: string, off: number, cells: number): void {
    const p = this.para(dec(addr));
    const k = FakeDoc.ctrlsBefore(p, off);
    p.text = p.text.slice(0, off) + CTRL + p.text.slice(off);
    p.ctrls.splice(k, 0, { cells: Array.from({ length: cells }, () => ({ paras: [{ text: '', ctrls: [] }] })) });
  }

  deleteRange(fromJ: string, fromOff: number, toJ: string, toOff: number): void {
    const from = dec(fromJ);
    const to = dec(toJ);
    const c = this.container(from);
    const fp = this.para(from);
    const tp = this.para(to);
    const kFrom = FakeDoc.ctrlsBefore(fp, fromOff);
    const kTo = FakeDoc.ctrlsBefore(tp, toOff);
    fp.text = fp.text.slice(0, fromOff) + tp.text.slice(toOff);
    fp.ctrls = [...fp.ctrls.slice(0, kFrom), ...tp.ctrls.slice(kTo)];
    c.paras.splice(from.para + 1, to.para - from.para);
  }

  applySteps(steps: readonly Step[]): void {
    for (const s of steps) {
      if (!s.call) continue;
      const fn = (this as unknown as Record<string, (...a: unknown[]) => void>)[s.call.m];
      if (typeof fn !== 'function') throw new Error(`unknown method ${s.call.m}`);
      fn.apply(this, s.call.a);
    }
  }
}

// ---- capture: build a Step (measured on the doc BEFORE applying), then apply it ----

const bind1 = [{ arg: 0, addr: 0, field: 'cellPathJson' as const, codec: 'test' }];

export function capInsert(doc: FakeDoc, addr: ParaAddr, off: number, text: string): Step {
  return {
    call: { m: 'insertText', a: [enc(addr), off, text] },
    addrs: [addr],
    bind: bind1,
    effects: [{ t: 'ins', addr, off, len: text.length }],
  };
}

export function capDelete(doc: FakeDoc, addr: ParaAddr, off: number, count: number): Step {
  return {
    call: { m: 'deleteText', a: [enc(addr), off, count] },
    addrs: [addr],
    bind: bind1,
    effects: [{ t: 'del', addr, off, len: count }],
  };
}

export function capSplit(doc: FakeDoc, addr: ParaAddr, off: number): Step {
  const k = FakeDoc.ctrlsBefore(doc.para(addr), off);
  const d: ParaDelta = {
    t: 'para',
    container: containerOf(addr),
    at: addr.para,
    delta: 1,
    move: { fromRel: 0, ctrlFrom: k, toRel: 1, ctrlTo: 0 },
  };
  return {
    call: { m: 'splitParagraph', a: [enc(addr), off] },
    addrs: [addr],
    bind: bind1,
    effects: [{ t: 'split', addr, off, d }],
  };
}

export function capMerge(doc: FakeDoc, addr: ParaAddr): Step {
  const prev = doc.para({ ...addr, para: addr.para - 1 });
  const d: ParaDelta = {
    t: 'para',
    container: containerOf(addr),
    at: addr.para - 1,
    delta: -1,
    move: { fromRel: 1, ctrlFrom: 0, toRel: 0, ctrlTo: prev.ctrls.length },
  };
  return {
    call: { m: 'mergeParagraph', a: [enc(addr)] },
    addrs: [addr],
    bind: bind1,
    effects: [{ t: 'merge', addr, prevLen: prev.text.length, d }],
  };
}

export function capInsertTable(doc: FakeDoc, addr: ParaAddr, off: number, cells: number): Step {
  const k = FakeDoc.ctrlsBefore(doc.para(addr), off);
  const d: CtrlDelta = { t: 'ctrl', para: addr, at: k, delta: 1 };
  return {
    call: { m: 'insertTable', a: [enc(addr), off, cells] },
    addrs: [addr],
    bind: bind1,
    effects: [
      { t: 'ins', addr, off, len: 1 },
      { t: 'struct', d },
    ],
  };
}

export function capRange(doc: FakeDoc, from: ParaAddr, fromOff: number, to: ParaAddr, toOff: number): Step {
  const fp = doc.para(from);
  const tp = doc.para(to);
  const kFrom = FakeDoc.ctrlsBefore(fp, fromOff);
  const kTo = FakeDoc.ctrlsBefore(tp, toOff);
  const ds: StructureDelta[] = [];
  const tailCtrls = fp.ctrls.length - kFrom;
  if (tailCtrls > 0) ds.push({ t: 'ctrl', para: from, at: kFrom, delta: -tailCtrls });
  ds.push({
    t: 'para',
    container: containerOf(from),
    at: from.para,
    delta: -(to.para - from.para),
    move: { fromRel: to.para - from.para, ctrlFrom: kTo, toRel: 0, ctrlTo: kFrom },
  });
  return {
    call: { m: 'deleteRange', a: [enc(from), fromOff, enc(to), toOff] },
    addrs: [from, to],
    bind: [
      { arg: 0, addr: 0, field: 'cellPathJson', codec: 'test' },
      { arg: 2, addr: 1, field: 'cellPathJson', codec: 'test' },
    ],
    effects: [{ t: 'range', from, fromOff, to, toOff, ds }],
  };
}
