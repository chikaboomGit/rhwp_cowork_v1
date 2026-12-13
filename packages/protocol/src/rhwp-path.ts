// rhwp cell paths <-> ParaAddr.
//
// rhwp addresses a paragraph inside (nested) table cells / text boxes with a
// body paragraph index `parentParaIdx` plus a JSON path:
//   [{"controlIndex":c,"cellIndex":k,"cellParaIndex":p}, ...]
// Each step picks control c of the current paragraph, its cell k and the
// paragraph p inside it; the next step starts from that paragraph.
// (rhwp src/document_core/queries/cursor_nav.rs, resolve_paragraph_by_path)
//
// ParaAddr keeps the host paragraph index in every step instead:
//   { sec, path: [{para: parentParaIdx, ctrl: c0, cell: k0}, {para: p0, ctrl: c1, cell: k1}], para: p1 }
//
// Table-targeting "*ByPath" methods only read controlIndex of the last step;
// encode a region (anchor paragraph + control) as the address of paragraph 0
// of cell 0 of that control (see regionProbe).

import { registerCellPathCodec } from './ops.ts';
import type { ParaAddr } from './para-addr.ts';

export interface RhwpPathStep {
  controlIndex: number;
  cellIndex: number;
  cellParaIndex: number;
}

/** Split a cell paragraph address into rhwp's (parentParaIdx, path). Body addresses give an empty path. */
export function toRhwpPath(addr: ParaAddr): { ppi: number; steps: RhwpPathStep[] } {
  if (addr.path.length === 0) return { ppi: addr.para, steps: [] };
  const steps = addr.path.map((s, i) => ({
    controlIndex: s.ctrl,
    cellIndex: s.cell,
    cellParaIndex: i + 1 < addr.path.length ? addr.path[i + 1]!.para : addr.para,
  }));
  return { ppi: addr.path[0]!.para, steps };
}

export function fromRhwpPath(sec: number, ppi: number, steps: readonly RhwpPathStep[]): ParaAddr {
  if (steps.length === 0) return { sec, path: [], para: ppi };
  const path = steps.map((s, i) => ({ para: i === 0 ? ppi : steps[i - 1]!.cellParaIndex, ctrl: s.controlIndex, cell: s.cellIndex }));
  return { sec, path, para: steps[steps.length - 1]!.cellParaIndex };
}

export function encodeRhwpPath(addr: ParaAddr): string {
  return JSON.stringify(toRhwpPath(addr).steps);
}

function idx(x: unknown, name: string): number {
  if (!Number.isInteger(x) || (x as number) < 0) throw new Error(`rhwp path: bad ${name}`);
  return x as number;
}

export function decodeRhwpPath(json: string, sec: number, ppi: number): ParaAddr {
  const raw = JSON.parse(json) as unknown;
  if (!Array.isArray(raw)) throw new Error('rhwp path: not an array');
  const steps = raw.map((s: Record<string, unknown>) => ({
    controlIndex: idx(s?.controlIndex, 'controlIndex'),
    cellIndex: idx(s?.cellIndex ?? 0, 'cellIndex'),
    cellParaIndex: idx(s?.cellParaIndex ?? 0, 'cellParaIndex'),
  }));
  return fromRhwpPath(sec, ppi, steps);
}

/** Address used to bind a control (table, text box ...) of paragraph `anchor`: paragraph 0 of its cell 0. */
export function regionProbe(anchor: ParaAddr, ctrl: number): ParaAddr {
  return { sec: anchor.sec, path: [...anchor.path.map((s) => ({ ...s })), { para: anchor.para, ctrl, cell: 0 }], para: 0 };
}

registerCellPathCodec('rhwp', {
  encode: (addr) => encodeRhwpPath(addr),
  decode: (json, sec, parentPara) => decodeRhwpPath(json, sec, parentPara),
});
