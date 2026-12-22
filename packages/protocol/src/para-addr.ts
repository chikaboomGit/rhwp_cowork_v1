// Paragraph addresses.
//
// A paragraph lives in a "container": either the body of a section, or the
// paragraph list of a table cell. Cells can nest, so an address is a chain of
// steps from the section body down to the paragraph.
//
//   body paragraph 7 of section 0      -> { sec: 0, path: [], para: 7 }
//   paragraph 1 of cell 4 of the table
//   that is control 0 of body para 3   -> { sec: 0, path: [{ para: 3, ctrl: 0, cell: 4 }], para: 1 }

export interface PathStep {
  /** Index of the paragraph (in the enclosing container) that holds the control. */
  para: number;
  /** Index of the control (table, text box ...) inside that paragraph. */
  ctrl: number;
  /** Index of the cell inside the control. */
  cell: number;
}

export interface ContainerAddr {
  sec: number;
  path: PathStep[];
}

export interface ParaAddr extends ContainerAddr {
  para: number;
}

/**
 * Header / footer paragraphs are filed under made-up section numbers from HF_SEC_BASE up:
 * HF_SEC_BASE + section × HF_SEC_STRIDE + (0 header, 500 footer) + applyTo (rhwp-adapter.ts hfAddr).
 */
export const HF_SEC_BASE = 1_000_000;
export const HF_SEC_STRIDE = 1000;

export function bodyAddr(sec: number, para: number): ParaAddr {
  return { sec, path: [], para };
}

export function containerOf(a: ParaAddr): ContainerAddr {
  return { sec: a.sec, path: a.path };
}

export function cloneAddr(a: ParaAddr): ParaAddr {
  return { sec: a.sec, path: a.path.map((s) => ({ ...s })), para: a.para };
}

export function cloneContainer(c: ContainerAddr): ContainerAddr {
  return { sec: c.sec, path: c.path.map((s) => ({ ...s })) };
}

export function containerKey(c: ContainerAddr): string {
  let k = `s${c.sec}`;
  for (const s of c.path) k += `/${s.para}.${s.ctrl}.${s.cell}`;
  return k;
}

export function addrKey(a: ParaAddr): string {
  return `${containerKey(a)}#${a.para}`;
}

export function parseAddrKey(key: string): ParaAddr {
  const hash = key.lastIndexOf('#');
  if (hash < 0) throw new Error(`bad addr key: ${key}`);
  const parts = key.slice(0, hash).split('/');
  const head = parts[0];
  if (!head || head[0] !== 's') throw new Error(`bad addr key: ${key}`);
  const path: PathStep[] = parts.slice(1).map((p) => {
    const [para, ctrl, cell] = p.split('.').map(Number);
    if (para === undefined || ctrl === undefined || cell === undefined) throw new Error(`bad addr key: ${key}`);
    return { para, ctrl, cell };
  });
  return { sec: Number(head.slice(1)), path, para: Number(key.slice(hash + 1)) };
}

export function sameContainer(a: ContainerAddr, b: ContainerAddr): boolean {
  if (a.sec !== b.sec || a.path.length !== b.path.length) return false;
  for (let i = 0; i < a.path.length; i++) {
    const x = a.path[i]!;
    const y = b.path[i]!;
    if (x.para !== y.para || x.ctrl !== y.ctrl || x.cell !== y.cell) return false;
  }
  return true;
}

export function sameAddr(a: ParaAddr, b: ParaAddr): boolean {
  return a.para === b.para && sameContainer(a, b);
}

/**
 * True when `a` is the anchor paragraph itself or lies anywhere inside control
 * `ctrl` of the anchor paragraph (any cell, any nesting depth).
 */
export function isWithinControl(a: ParaAddr, anchor: ParaAddr, ctrl: number): boolean {
  if (sameAddr(a, anchor)) return true;
  const depth = anchor.path.length;
  if (a.sec !== anchor.sec || a.path.length <= depth) return false;
  for (let i = 0; i < depth; i++) {
    const x = a.path[i]!;
    const y = anchor.path[i]!;
    if (x.para !== y.para || x.ctrl !== y.ctrl || x.cell !== y.cell) return false;
  }
  const step = a.path[depth]!;
  return step.para === anchor.para && step.ctrl === ctrl;
}

/**
 * Index of `a` (or of the paragraph in `container` that `a` is nested inside),
 * or undefined when `a` is not in or below `container`.
 */
export function indexInContainer(a: ParaAddr, container: ContainerAddr): number | undefined {
  const depth = container.path.length;
  if (a.sec !== container.sec || a.path.length < depth) return undefined;
  for (let i = 0; i < depth; i++) {
    const x = a.path[i]!;
    const y = container.path[i]!;
    if (x.para !== y.para || x.ctrl !== y.ctrl || x.cell !== y.cell) return undefined;
  }
  return a.path.length === depth ? a.para : a.path[depth]!.para;
}

/** `x` lies inside a control of paragraph `host` (at any depth). */
export function isNestedIn(x: ParaAddr, host: ParaAddr): boolean {
  return x.path.length > host.path.length && indexInContainer(x, containerOf(host)) === host.para;
}

/** Same paragraph, or one is nested inside a control of the other. */
export function addrsOverlap(x: ParaAddr, y: ParaAddr): boolean {
  return sameAddr(x, y) || isNestedIn(x, y) || isNestedIn(y, x);
}
