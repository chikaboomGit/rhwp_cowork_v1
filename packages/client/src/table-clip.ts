// Tables on the clipboard with all of their looks (user report 2026-12-30: a pasted table was as wide as the page).
//
// rhwp's HTML has no cell sizes, so a pasted table shared out the page's width. The engine can also paste the document
// model Hangul puts into its clipboard HTML ([data-hwpjson], src/document_core/hwpjson: HWPX as JSON) in one edit;
// buildClip() writes that model for our own tables. What the model has no word for (gradients, colours over several
// cells, number formats) is noted beside it (`rhwp`) and put back after the paste. Inside cells the engine takes no
// model: the table is built there again from the looks noted (rhwp-adapter.ts). The HTML, with the sizes added
// (cellCss), is for other programs.
//
// Pure: no rhwp imports, no DOM (unit tests). Lengths are HWPUNIT unless a name says otherwise.

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface PathStep {
  controlIndex: number;
  cellIndex: number;
  cellParaIndex: number;
}

/** A paragraph: body paragraph `ppi` when `path` is empty, else the one the path's last step names. */
export interface ClipPlace {
  sec: number;
  ppi: number;
  path: readonly PathStep[];
}

export interface ClipCell {
  cellIdx: number;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

/** Something in a paragraph that is not text (getControlCodes). */
export interface ClipMark {
  kind: string;
  /** The character it stands before. */
  offset: number;
  /** Where the caret stands before it: carets count an object in the line as one character. */
  at: number;
  /** It is such an object. */
  wide: boolean;
  control: number | null;
}

/**
 * The marks of a paragraph of `length` characters, from getControlCodes. Its offsets are those of the text, but in an
 * empty paragraph it counts the objects.
 */
export function paraMarks(raw: ReadonlyArray<{ kind: string; offset: number; width: number; control?: number | null }>, length: number): ClipMark[] {
  let before = 0;
  return raw.map((m) => {
    const offset = Math.min(m.offset, length);
    const wide = m.width > 0;
    return { kind: m.kind, offset, at: offset + (wide ? before++ : before), wide, control: m.control ?? null };
  });
}

export interface CellRect {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

/**
 * A colour and lines over several cells at once ("하나의 셀처럼 적용", HWPX cellzone). The cells themselves know nothing of
 * it; a colour of their own lies over it. Both ends are included.
 */
export interface ClipZone extends CellRect {
  /** Its border fill. */
  border: number;
  props: Any;
}

/** A 누름틀 of a paragraph (getFieldList). */
export interface ClipField {
  control: number;
  start: number;
  end: number;
  name: string;
  command: string;
  editable: boolean;
}

export interface ClipSource {
  text(p: ClipPlace): string;
  runs(p: ClipPlace): Array<{ startOffset: number; endOffset: number; charShapeId: number }>;
  charProps(p: ClipPlace, offset: number): Any;
  paraProps(p: ClipPlace): Any;
  style(p: ClipPlace): { id: number; name: string; englishName: string; charProps: Any; paraProps: Any } | null;
  marks(p: ClipPlace): ClipMark[];
  fields(p: ClipPlace): ClipField[];
  tableProps(p: ClipPlace, control: number): Any;
  cells(p: ClipPlace, control: number): ClipCell[];
  cellProps(p: ClipPlace, control: number, cellIdx: number): Any;
  /** The lowest first. */
  zones(p: ClipPlace, control: number): ClipZone[];
  paraCount(p: ClipPlace, control: number, cellIdx: number): number;
  /** The page of section `sec` (getPageDef). */
  page(sec: number): Any;
  numbering(id: number): { levelFormats: string[]; startNumber: number } | null;
  bullet(id: number): string | null;
  /** The picture of a control: its properties, and its file in base64. */
  picture(p: ClipPlace, control: number): { props: Any; mime: string; base64: string } | null;
}

// Beside the model a clip carries the looks of what was copied in the document's own terms: to put back what the model
// has no word for, and to build tables inside cells. The ids in it are the open document's (Clip.doc).

export interface ParaLook {
  text: string;
  /** Its paragraph shape. */
  shape: number;
  /** What the HTML does not carry over: for another document, where the shape's id means nothing. */
  format: { alignment: string; lineSpacing?: number; lineSpacingType?: string };
  /** It has a number or bullet. */
  head: boolean;
  /** [from, to, character shape]. */
  chars: Array<[number, number, number]>;
  /** Tables and pictures, by their offset in the text. */
  inner: Array<{ offset: number; table?: TableLook; picture?: { props: Any; file: string } }>;
}

export interface CellLook extends ClipCell {
  /** Its properties: a place in Clip.pool, all but the four below. */
  props: number;
  width: number;
  height: number;
  field: string;
  /** Its border fill. */
  border: number;
  /** The fill is more than a colour (gradient, pattern, picture): the engine's model has no such fills. */
  rich?: boolean;
  paras: ParaLook[];
}

export interface TableLook {
  props: Any;
  cells: CellLook[];
  /** `props`: a place in Clip.pool. */
  zones?: Array<CellRect & { border: number; props: number }>;
  caption?: { before: string; after: string; shape: number; chars: number };
}

export interface Clip {
  /** The open document the ids belong to. */
  doc: string;
  paras: ParaLook[];
  pool: Any[];
}

/** A block of cells (F5, dragged over): only these are copied. */
export interface CellRange extends CellRect {
  /** Cells taken out of the block with Ctrl+click: copied empty. */
  without?: ReadonlySet<number>;
}

/** One table (or a block of its cells), or paragraphs of the body with the tables between them (offsets are the caret's). */
export type ClipTarget =
  | { kind: 'table'; at: ClipPlace; control: number; range?: CellRange }
  | { kind: 'body'; sec: number; from: { para: number; offset: number }; to: { para: number; offset: number } };

// ------------------------------------------------------------------ blocks

/** The cells of `range`, moved to start at row 0, column 0, spans cut at its edges. */
export function cellsInRange(cells: readonly ClipCell[], range: CellRange | undefined): ClipCell[] {
  if (!range) return [...cells].sort((a, b) => a.row - b.row || a.col - b.col);
  const out: ClipCell[] = [];
  for (const c of cells) {
    const top = Math.max(c.row, range.startRow);
    const left = Math.max(c.col, range.startCol);
    const bottom = Math.min(c.row + c.rowSpan, range.endRow + 1);
    const right = Math.min(c.col + c.colSpan, range.endCol + 1);
    if (bottom <= top || right <= left) continue;
    out.push({ cellIdx: c.cellIdx, row: top - range.startRow, col: left - range.startCol, rowSpan: bottom - top, colSpan: right - left });
  }
  return out.sort((a, b) => a.row - b.row || a.col - b.col);
}

/** Sizes of the lines `range` cuts a merged cell at: a cell keeps the part of its size inside the block. */
export function cutSizes(all: readonly ClipCell[], part: readonly ClipCell[], size: (cellIdx: number) => { width: number; height: number }): Map<number, { width: number; height: number }> {
  const whole = new Map(all.map((c) => [c.cellIdx, c]));
  const out = new Map<number, { width: number; height: number }>();
  for (const c of part) {
    const w = whole.get(c.cellIdx)!;
    const s = size(c.cellIdx);
    const share = (full: number, span: number, of: number, single: (x: ClipCell) => boolean, take: (idx: number) => number) => {
      if (span === of) return full;
      const other = part.find((x) => single(x) && x.cellIdx !== c.cellIdx);
      return other ? take(other.cellIdx) : Math.round((full * span) / of);
    };
    out.set(c.cellIdx, {
      width: share(s.width, c.colSpan, w.colSpan, (x) => x.col === c.col && x.colSpan === c.colSpan && whole.get(x.cellIdx)!.colSpan === x.colSpan, (i) => size(i).width),
      height: share(s.height, c.rowSpan, w.rowSpan, (x) => x.row === c.row && x.rowSpan === c.rowSpan && whole.get(x.cellIdx)!.rowSpan === x.rowSpan, (i) => size(i).height),
    });
  }
  return out;
}

const within = (row: number, col: number, r: CellRect) => row >= r.startRow && row <= r.endRow && col >= r.startCol && col <= r.endCol;

/** The part of `r` inside `range`, counted from the range's first cell; null when they do not meet. */
export function cutRect(r: CellRect, range: CellRect): CellRect | null {
  const [startRow, startCol, endRow, endCol] = [Math.max(r.startRow, range.startRow), Math.max(r.startCol, range.startCol), Math.min(r.endRow, range.endRow), Math.min(r.endCol, range.endCol)];
  if (startRow > endRow || startCol > endCol) return null;
  return { startRow: startRow - range.startRow, startCol: startCol - range.startCol, endRow: endRow - range.startRow, endCol: endCol - range.startCol };
}

/**
 * The zones of a table, the lowest first. The engine tells only which zone lies uppermost on a cell (`top`: its border
 * fill, cells without one left out) and whether there is a zone of exactly these rows and columns (`exists`).
 */
export function findZones(cells: readonly ClipCell[], top: ReadonlyMap<number, number>, exists: (r: CellRect) => boolean): Array<CellRect & { border: number }> {
  const out: Array<CellRect & { border: number }> = [];
  for (const border of new Set(top.values())) {
    const mine = cells.filter((c) => top.get(c.cellIdx) === border).sort((a, b) => a.row - b.row || a.col - b.col);
    const bottom = Math.max(...mine.map((c) => c.row + c.rowSpan - 1));
    const right = Math.max(...mine.map((c) => c.col + c.colSpan - 1));
    const done = new Set<ClipCell>();
    for (const c of mine) {
      if (done.has(c)) continue;
      let zone: CellRect | null = null;
      for (let endRow = bottom; endRow >= c.row && !zone; endRow--) {
        for (let endCol = right; endCol >= c.col && !zone; endCol--) {
          const r = { startRow: c.row, startCol: c.col, endRow, endCol };
          if (exists(r)) zone = r;
        }
      }
      zone ??= seenFrom(mine, c); // its first cell lies under another zone
      out.push({ ...zone, border });
      for (const x of mine) if (within(x.row, x.col, zone)) done.add(x);
    }
  }
  const over = (a: CellRect & { border: number }, b: CellRect) => cells.some((c) => top.get(c.cellIdx) === a.border && within(c.row, c.col, a) && within(c.row, c.col, b));
  return out.sort((a, b) => (a.border === b.border ? 0 : over(a, b) ? 1 : over(b, a) ? -1 : 0));
}

/** The largest block of `cells` with `first` in its corner. */
function seenFrom(cells: readonly ClipCell[], first: ClipCell): CellRect {
  const has = (row: number, col: number) => cells.some((c) => within(row, col, { startRow: c.row, startCol: c.col, endRow: c.row + c.rowSpan - 1, endCol: c.col + c.colSpan - 1 }));
  let endCol = first.col;
  while (has(first.row, endCol + 1)) endCol++;
  let endRow = first.row;
  while (Array.from({ length: endCol - first.col + 1 }, (_, i) => first.col + i).every((col) => has(endRow + 1, col))) endRow++;
  return { startRow: first.row, startCol: first.col, endRow, endCol };
}

/** The properties of a cell or zone that say how it is painted. */
const PAINT = /^(border(Left|Right|Top|Bottom)|fill\w+|pattern\w+|diagonal\w+|centerLine)$/;
/** What a cell pasted over another gives it besides its text: colour, lines, margins, the text's position. Its size stays. */
export function pastedLook(props: Any): Any {
  return Object.fromEntries(Object.entries(props).filter(([k]) => PAINT.test(k) || /^(verticalAlign|applyInnerMargin|padding\w+)$/.test(k)));
}

/** Tab-separated text of a table, as spreadsheets write it. */
export function cellsText(cells: readonly ClipCell[], text: (cellIdx: number) => string): string {
  const rows: string[][] = [];
  const width = Math.max(0, ...cells.map((c) => c.col + c.colSpan));
  for (const c of cells) {
    const row = (rows[c.row] ??= new Array<string>(width).fill(''));
    const t = text(c.cellIdx);
    row[c.col] = /[\t\n"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  }
  for (let r = 0; r < rows.length; r++) rows[r] ??= new Array<string>(width).fill('');
  return rows.map((r) => r.join('\t')).join('\n');
}

// -------------------------------------------------------------- the model

const NONE = 0xffff_ffff;
/** The engine's cell index for a table's caption. */
export const CAPTION = 65_534;
const CTRL = { tbl: 1_952_607_264, gso: 1_735_618_336, pic: 611_346_787, secd: 1_936_024_420, clk: 627_272_811, clkEnd: 157_510_763 };
const at = (list: readonly string[], v: unknown, other = 0) => {
  const i = list.indexOf(String(v));
  return i < 0 ? other : i;
};
const num = (v: unknown, other = 0) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : other);

/** '#rrggbb' → the model's 0x00bbggrr. */
export function colorRef(css: unknown): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(css ?? ''));
  return m ? parseInt(m[3]! + m[2]! + m[1]!, 16) : 0;
}

/** Kinds of getControlCodes to ask for. Anything else is text, or a mark whose text stays (dates, links, memos …). */
export const CLIP_KINDS = ['표', '누름틀', '그림', '차트', 'OLE 개체', '개체 연결선', '그리기', '글상자', '각주', '미주', '수식', '덧말', '글자 겹치기',
  '양식 개체', '쪽 번호', '각주 번호', '미주 번호', '그림 번호', '표 번호', '수식 번호', '전체 쪽수'];

class Model {
  private readonly src: ClipSource;
  private readonly pools = new Map<string, Map<string, string>>();
  private readonly shapes = new Map<string, string>();
  private n = 0;
  /** Kinds of objects left out: neither the model nor rhwp's HTML carries them. */
  readonly dropped = new Set<string>();
  /** Properties of cells, equal ones once. */
  readonly cellPool: Any[] = [];
  private readonly cellKeys = new Map<string, number>();
  readonly root: Record<string, Any> = { bf: {}, cp: {}, tp: {}, nu: {}, bu: {}, pp: {}, st: {}, mp: {}, ro: {}, sl: {}, cs: {}, bi: [], bidt: {} };

  constructor(src: ClipSource) {
    this.src = src;
  }

  /** The key of `value` in the pool `name`; equal values share one. */
  private pool(name: string, value: Record<string, unknown>, firstId: number): string {
    const json = JSON.stringify(value);
    let keys = this.pools.get(name);
    if (!keys) this.pools.set(name, (keys = new Map()));
    let key = keys.get(json);
    if (!key) {
      key = `${name}${keys.size}`;
      this.root[name][key] = { id: keys.size + firstId, ...value };
      keys.set(json, key);
    }
    return key;
  }

  /** The place of a cell's properties in the clip's pool. */
  private pooled(props: Any): number {
    const same = JSON.stringify(props);
    if (!this.cellKeys.has(same)) this.cellKeys.set(same, this.cellPool.push(props) - 1);
    return this.cellKeys.get(same)!;
  }

  border(p: Any): string {
    const line = (v: Any) => [num(v?.type), num(v?.width), colorRef(v?.color)] as const;
    const [lt, lw, lc] = line(p.borderLeft);
    const [rt, rw, rc] = line(p.borderRight);
    const [tt, tw, tc] = line(p.borderTop);
    const [bbt, bbw, bbc] = line(p.borderBottom);
    const slash = num(p.diagonalSlash);
    const back = num(p.diagonalBackSlash);
    return this.pool('bf', {
      lt, lw, lc, rt, rw, rc, tt, tw, tc, bbt, bbw, bbc,
      st: slash ? 1 : 0, bt: back ? 1 : 0,
      dt: num(p.diagonalLine), dw: num(p.diagonalWidth), dc: colorRef(p.diagonalColor),
      cl: at(['NONE', 'CROSS', 'VERTICAL', 'HORIZONTAL'], p.centerLine),
      fi: p.fillType === 'solid' ? { wb: { fc: colorRef(p.fillColor), hc: colorRef(p.patternColor), al: 0 } } : {},
    }, 1);
  }

  private char(p: Any): string {
    const known = p.charShapeId === undefined ? null : `c${p.charShapeId}`;
    if (known && this.shapes.has(known)) return this.shapes.get(known)!;
    const v: Record<string, unknown> = {
      he: num(p.fontSize, 1000), tc: colorRef(p.textColor), sc: String(p.shadeColor).toLowerCase() === '#ffffff' ? NONE : colorRef(p.shadeColor),
      sm: num(p.emphasisDot), uk: Boolean(p.kerning), bf: this.border(p), it: Boolean(p.italic), bo: Boolean(p.bold),
      ut: at(['None', 'Bottom', 'Center', 'Top'], p.underlineType), us: num(p.underlineShape) + 1, uc: colorRef(p.underlineColor),
      st: Boolean(p.strikethrough), ss: num(p.strikeShape) + 1, so: colorRef(p.strikeColor), ot: num(p.outlineType),
      ht: num(p.shadowType), hc: colorRef(p.shadowColor), hx: num(p.shadowOffsetX), hy: num(p.shadowOffsetY),
      em: Boolean(p.emboss), en: Boolean(p.engrave), su: Boolean(p.superscript), sb: Boolean(p.subscript),
    };
    for (let i = 0; i < 7; i++) {
      v[`f${i + 1}`] = String(p.fontFamilies?.[i] ?? p.fontFamily ?? '');
      v[`t${i + 1}`] = 1;
      v[`r${i + 1}`] = num(p.ratios?.[i], 100);
      v[`s${i + 1}`] = num(p.spacings?.[i]);
      v[`e${i + 1}`] = num(p.relativeSizes?.[i], 100);
      v[`o${i + 1}`] = num(p.charOffsets?.[i]);
    }
    const key = this.pool('cp', v, 0);
    if (known) this.shapes.set(known, key);
    return key;
  }

  private paraShape(p: Any): string {
    const known = p.paraShapeId === undefined ? null : `p${p.paraShapeId}`;
    if (known && this.shapes.has(known)) return this.shapes.get(known)!;
    const head = at(['None', 'Outline', 'Number', 'Bullet'], p.headType);
    const raw = (name: string) => num(p[`${name}Raw`], num(Number(p[name]) * 150));
    const v: Record<string, unknown> = {
      ah: at(['justify', 'left', 'right', 'center', 'distribute', 'split'], p.alignment), av: num(p.verticalAlign),
      ht: head, hl: num(p.paraLevel), hi: head ? this.heading(head, num(p.numberingId)) : '',
      kb: num(p.englishBreakUnit), kn: num(p.koreanBreakUnit) === 1, ko: Boolean(p.widowOrphan), kk: Boolean(p.keepWithNext),
      kl: Boolean(p.keepLines), kp: Boolean(p.pageBreakBefore), kw: p.singleLine ? 1 : 0, fl: Boolean(p.fontLineHeight), st: true,
      ae: Boolean(p.autoSpaceKrEn), aa: Boolean(p.autoSpaceKrNum),
      mi: raw('indent'), ml: raw('marginLeft'), mr: raw('marginRight'), mp: raw('spacingBefore'), mn: raw('spacingAfter'),
      lt: at(['Percent', 'Fixed', 'SpaceOnly', 'Minimum'], p.lineSpacingType), lv: num(p.lineSpacing, 160),
      bf: this.border(p), bl: num(p.borderSpacing?.[0]), br: num(p.borderSpacing?.[1]), bt: num(p.borderSpacing?.[2]), bb: num(p.borderSpacing?.[3]),
      bc: Boolean(p.borderConnect), bi: Boolean(p.borderIgnoreMargin),
      tp: this.pool('tp', {
        al: Boolean(p.tabAutoLeft), ar: Boolean(p.tabAutoRight),
        tp: (p.tabStops ?? []).map((t: Any) => ({ po: num(t.position), ty: num(t.type), le: [0, 1, 3, 2][num(t.fill)] ?? 2 })),
      }, 0), // the model's 2 is the document's 3 ("DASH" is dotted), and it knows no more kinds
    };
    const key = this.pool('pp', v, 0);
    if (known) this.shapes.set(known, key);
    return key;
  }

  private heading(type: number, id: number): string {
    if (type === 3) {
      const ch = this.src.bullet(id);
      return this.pool('bu', { ch: ch ?? '●', ui: false, ph: { le: 0, al: 0, ui: false, ai: true, wa: 0, tt: 0, to: 50, uf: 0, cp: '' } }, 1);
    }
    const n = this.src.numbering(id);
    // the outline's numbering belongs to the section, not to the paragraph
    const formats = n?.levelFormats ?? ['^1.', '^2.', '^3)', '^4)', '(^5)', '(^6)', '^7'];
    const digits = [0, 8, 0, 8, 0, 8, 1];
    return this.pool('nu', {
      sn: n?.startNumber ?? 1,
      ph: formats.slice(0, 7).map((sf, i) => ({ le: i + 1, al: 0, ui: true, ai: true, wa: 0, tt: 0, to: 50, uf: digits[i], cp: '', sf, st: 1 })),
    }, 1);
  }

  private styleKey(p: ClipPlace): string {
    const s = this.src.style(p);
    if (!s) return '';
    const known = `s${s.id}`;
    const have = this.shapes.get(known);
    if (have) return have;
    const key = this.pool('st', { ty: 0, na: s.name, en: s.englishName, pp: this.paraShape(s.paraProps), cp: this.char(s.charProps), ns: '', li: 1042, lf: false }, 0);
    this.shapes.set(known, key);
    return key;
  }

  /** `count` paragraphs in a chain in the pool `where` ('ro' body, 'sl' cells). Returns the first one's key. */
  chain(where: 'ro' | 'sl', paras: Array<Record<string, unknown>>): string {
    const keys = paras.map(() => `${where}p${this.n++}`);
    paras.forEach((p, i) => { this.root[where][keys[i]!] = { ...p, np: keys[i + 1] ?? '' }; });
    return keys[0] ?? '';
  }

  /** A paragraph between the caret offsets `start` and `stop` with everything in it: for the model, and its look. */
  paragraph(p: ClipPlace, start = 0, stop = Infinity): { model: Record<string, unknown>; look: ParaLook } {
    const text = [...this.src.text(p)]; // the engine counts characters, not UTF-16 units
    const marks = this.src.marks(p);
    const chars = (caret: number) => Math.min(text.length, caret - marks.filter((m) => m.wide && m.at < caret).length);
    const from = chars(start);
    const end = chars(stop);
    const inserts: Array<{ offset: number; order: number; ch: Record<string, unknown> }> = [];
    const fields = new Map(this.src.fields(p).map((f) => [f.control, f]));
    const shape = this.src.paraProps(p);
    const look: ParaLook = {
      text: text.slice(from, end).join(''), shape: num(shape.paraShapeId), head: at(['None', 'Outline', 'Number', 'Bullet'], shape.headType) > 0,
      format: { alignment: String(shape.alignment), ...(shape.lineSpacingType === 'Percent' ? { lineSpacing: num(shape.lineSpacing, 160), lineSpacingType: 'Percent' } : {}) },
      chars: [], inner: [],
    };
    for (const m of marks) {
      if (m.at < start || m.at >= stop) continue;
      if (m.kind === '표' && m.control !== null) {
        const t = this.table(p, m.control);
        inserts.push({ offset: m.offset, order: 1, ch: { cc: 11, ci: CTRL.tbl, co: t.key } });
        look.inner.push({ offset: m.offset - from, table: t.look });
        continue;
      }
      if (m.kind === '그림' && m.control !== null) {
        const pic = this.picture(p, m.control);
        if (pic) {
          inserts.push({ offset: m.offset, order: 1, ch: { cc: 11, ci: CTRL.gso, co: pic.key } });
          look.inner.push({ offset: m.offset - from, picture: pic.look });
          continue;
        }
      }
      if (m.kind !== '누름틀') {
        this.dropped.add(m.kind);
        continue;
      }
      const f = m.control !== null ? fields.get(m.control) : undefined;
      if (!f || f.start < from || f.end > end) continue; // its text stays
      const id = this.n++;
      const key = `cs${id}`;
      this.root.cs[key] = {
        cc: 3, ci: CTRL.clk, ps: { na: 0, pa: [{ na: 16_384, ty: 1, va: f.name }] },
        fb: { id: 0x7000_0000 + id, fi: CTRL.clk, ed: f.editable, di: false, pa: { pr: 9, co: f.command } },
      };
      this.root.cs[`${key}e`] = { fo: key };
      inserts.push({ offset: f.start, order: 2, ch: { cc: 3, ci: CTRL.clk, co: key } });
      inserts.push({ offset: f.end, order: 0, ch: { cc: 4, ci: CTRL.clkEnd, co: `${key}e` } });
    }
    inserts.sort((a, b) => a.offset - b.offset || a.order - b.order);

    const runs = this.src.runs(p).filter((r) => r.endOffset > from && r.startOffset < end);
    const ru: Array<{ cp: string; ch: Record<string, unknown>[] }> = [];
    let i = 0;
    const put = (cp: string, lo: number, hi: number, last: boolean) => {
      const ch: Record<string, unknown>[] = [];
      let pos = lo;
      const say = (until: number) => {
        // a tab of the text is an element of its own
        for (const part of text.slice(pos, until).join('').split(/(\t)/)) {
          if (part === '\t') ch.push({ cc: 9, wi: 4000, le: 0, ty: 1 });
          else if (part) ch.push({ t: part });
        }
        pos = until;
      };
      while (i < inserts.length && (inserts[i]!.offset < hi || (last && inserts[i]!.offset <= hi))) {
        say(Math.max(pos, inserts[i]!.offset));
        ch.push(inserts[i++]!.ch);
      }
      say(hi);
      if (ch.length || last) ru.push({ cp, ch });
    };
    if (!runs.length) {
      const props = this.src.charProps(p, from);
      look.chars.push([0, 0, num(props.charShapeId)]);
      put(this.char(props), from, end, true);
    }
    runs.forEach((r, k) => {
      const last = k === runs.length - 1;
      const [lo, hi] = [Math.max(from, r.startOffset), last ? end : Math.min(end, r.endOffset)];
      look.chars.push([lo - from, hi - from, r.charShapeId]);
      put(this.char(this.src.charProps(p, r.startOffset)), lo, hi, last);
    });
    look.inner.sort((a, b) => a.offset - b.offset);
    return { model: { id: 0, pp: this.paraShape(shape), si: this.styleKey(p), bf: 0, ru }, look };
  }

  table(p: ClipPlace, control: number, range?: CellRange): { key: string; look: TableLook } {
    const t = this.src.tableProps(p, control);
    const look: TableLook = { props: t, cells: [] };
    if (t.hasCaption && !range) look.caption = this.caption(p, control);
    const all = this.src.cells(p, control);
    const cells = cellsInRange(all, range);
    const props = new Map(cells.map((c) => [c.cellIdx, this.src.cellProps(p, control, c.cellIdx)]));
    const sizes = cutSizes(all, cells, (i) => {
      const q = props.get(i) ?? this.src.cellProps(p, control, i);
      return { width: num(q.width), height: num(q.height) };
    });
    const rows = Math.max(0, ...cells.map((c) => c.row + c.rowSpan));
    const cols = Math.max(0, ...cells.map((c) => c.col + c.colSpan));
    const zones = this.src.zones(p, control).flatMap(({ border, props: q, ...rect }) => {
      const part = range ? cutRect(rect, range) : rect;
      return part ? [{ ...part, border, props: this.pooled(Object.fromEntries(Object.entries(q).filter(([k]) => PAINT.test(k)))) }] : [];
    });
    if (zones.length) look.zones = zones;
    const tr: Any[][] = Array.from({ length: rows }, () => []);
    for (const c of cells) {
      const q = props.get(c.cellIdx);
      const inside = (para: number): ClipPlace => ({ ...p, path: [...p.path, { controlIndex: control, cellIndex: c.cellIdx, cellParaIndex: para }] });
      const count = range?.without?.has(c.cellIdx) ? 1 : this.src.paraCount(p, control, c.cellIdx);
      const paras = Array.from({ length: Math.max(1, count) }, (_, k) =>
        range?.without?.has(c.cellIdx) ? this.paragraph(inside(0), 0, 0) : this.paragraph(inside(k)));
      const size = sizes.get(c.cellIdx)!;
      const { width: _w, height: _h, borderFillId, fieldName, ...rest } = q;
      look.cells.push({
        ...c, ...size, props: this.pooled(rest), field: String(fieldName ?? ''), paras: paras.map((x) => x.look),
        border: num(borderFillId), ...((q.fillType !== 'none' && q.fillType !== 'solid') || num(q.patternType, -1) > -1 ? { rich: true } : {}),
      });
      const head = `slh${this.n++}`;
      this.root.sl[head] = {
        hp: this.chain('sl', paras.map((x) => x.model)), td: num(q.textDirection), lw: num(q.lineWrap), va: num(q.verticalAlign), ll: '', ln: '',
        tc: {
          he: Boolean(q.isHeader), hm: Boolean(q.applyInnerMargin), pr: Boolean(q.cellProtect), ed: Boolean(q.editableInForm), di: false,
          bf: this.border(q), ac: c.col, ar: c.row, sc: c.colSpan, sr: c.rowSpan, sw: size.width, sh: size.height,
          ml: num(q.paddingLeft), mr: num(q.paddingRight), mt: num(q.paddingTop), mb: num(q.paddingBottom),
        },
      };
      tr[c.row]!.push({ so: head, ...(q.fieldName ? { ps: { na: 539, pa: [{ na: 16_384, ty: 1, va: String(q.fieldName) }] } } : {}) });
    }
    const across = (row: number) => cells.filter((c) => c.row <= row && row < c.row + c.rowSpan).reduce((a, c) => a + sizes.get(c.cellIdx)!.width, 0);
    const width = range ? Math.max(...tr.map((_, r) => across(r))) : num(t.tableWidth);
    const height = range
      ? tr.reduce((a, _, r) => a + Math.max(0, ...cells.filter((c) => c.row === r && c.rowSpan === 1).map((c) => sizes.get(c.cellIdx)!.height)), 0)
      : num(t.tableHeight);
    const key = `cs${this.n++}`;
    this.root.cs[key] = {
      ci: CTRL.tbl, id: 0, zo: 0, nt: 2, tw: at(['Square', 'TopAndBottom', 'BehindText', 'InFrontOfText'], t.textWrap), tf: 0, lo: false,
      pb: num(t.pageBreak, 2), rh: Boolean(t.repeatHeader), rc: rows, cco: cols, cs: num(t.cellSpacing), bf: this.border(t), na: false,
      swi: width, swr: 4, she: height, shr: 2, spr: false,
      ...this.place(t), pal: false, pha: Boolean(t.keepWithAnchor),
      ole: num(t.outerLeft), ori: num(t.outerRight), oto: num(t.outerTop), obo: num(t.outerBottom),
      ile: num(t.paddingLeft), iri: num(t.paddingRight), ito: num(t.paddingTop), ibo: num(t.paddingBottom), tr,
    };
    if (range) look.props = { ...t, hasCaption: false };
    return { key, look };
  }

  /** The caption's text around its number; the model has no captions. */
  private caption(p: ClipPlace, control: number): NonNullable<TableLook['caption']> {
    const at: ClipPlace = { ...p, path: [...p.path, { controlIndex: control, cellIndex: CAPTION, cellParaIndex: 0 }] };
    const text = [...this.src.text(at)];
    const number = this.src.marks(at).find((m) => m.kind.endsWith(' 번호'));
    const k = number?.offset ?? text.length;
    return { before: text.slice(0, k).join(''), after: text.slice(k).join(''), shape: num(this.src.paraProps(at).paraShapeId), chars: num(this.src.charProps(at, 0).charShapeId) };
  }

  private picture(p: ClipPlace, control: number): { key: string; look: { props: Any; file: string } } | null {
    const got = this.src.picture(p, control);
    if (!got) return null;
    const { props: q, mime } = got;
    let file = (this.root.bi as Any[]).find((b) => this.root.bidt[b.sr] === got.base64)?.sr as string | undefined;
    if (!file) {
      file = `image${this.root.bi.length + 1}.${mime.replace(/^image\//, '').replace('jpeg', 'jpg').replace(/\W.*$/, '') || 'png'}`;
      this.root.bi.push({ sr: file, ty: mime });
      this.root.bidt[file] = got.base64;
    }
    if (q.hasCaption) this.dropped.add('캡션');
    const [w, h, ow, oh] = [num(q.width), num(q.height), num(q.originalWidth) || num(q.width), num(q.originalHeight) || num(q.height)];
    const cut = [q.cropLeft, q.cropTop, q.cropRight, q.cropBottom].map((v) => num(v)) as [number, number, number, number];
    // what is cut off at each side, of the original size
    const cropped = cut.some((v) => v > 0);
    const same = { e1: 1, e2: 0, e3: 0, e4: 0, e5: 1, e6: 0 };
    // the engine draws by these matrices: scaled (and mirrored) to the upright size, then turned about the middle of the box
    const [uw, uh] = uprightSize(q);
    const [fh, fv] = [Boolean(q.horzFlip), Boolean(q.vertFlip)];
    const turn = (num(q.rotationAngle) * Math.PI) / 180;
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    const sm = { ...same, e1: (fh ? -uw : uw) / ow, e3: fh ? uw : 0, e5: (fv ? -uh : uh) / oh, e6: fv ? uh : 0 };
    const ro = turn ? { e1: c, e2: -s, e3: (w - c * uw + s * uh) / 2, e4: s, e5: c, e6: (h - s * uw - c * uh) / 2 } : same;
    const key = `cs${this.n++}`;
    this.root.cs[key] = {
      ci: CTRL.gso, id: 0, zo: 0, nt: 1, tw: at(['Square', 'TopAndBottom', 'BehindText', 'InFrontOfText'], q.textWrap), tf: 0, lo: false,
      swi: w, swr: 4, she: h, shr: 2, spr: Boolean(q.sizeProtect), ...this.place(q), pal: false, pha: false,
      ole: num(q.outerMarginLeft), ori: num(q.outerMarginRight), oto: num(q.outerMarginTop), obo: num(q.outerMarginBottom),
      sc: String(q.description ?? ''),
      rc: {
        ci: CTRL.pic, ii: 0, gl: 0, ox: 0, oy: 0, ow, oh, cw: uw, ch: uh, fh, fv,
        ra: num(q.rotationAngle), rcx: Math.round(w / 2), rcy: Math.round(h / 2), ri: true,
        in: { tm: same, re: [{ sm, ro }] },
        img: { bi: file, br: num(q.brightness), co: num(q.contrast), ef: at(['RealPic', 'GrayScale', 'BlackWhite', 'Pattern8x8'], q.effect), al: Math.round(num(q.transparency) * 2.55) },
        ix0: 0, iy0: 0, ix1: ow, iy1: 0, ix2: ow, iy2: oh, ix3: 0, iy3: oh,
        ...(cropped ? { il: cut[0], it: cut[1], ir: ow - cut[2], ib: oh - cut[3], iw: num(q.fullWidth), ih: num(q.fullHeight) } : {}),
        ml: num(q.paddingLeft), mr: num(q.paddingRight), mt: num(q.paddingTop), mb: num(q.paddingBottom),
      },
    };
    return { key, look: { props: q, file } };
  }

  /** Where an object stands: in the line like a character, or beside the text. */
  private place(t: Any): Record<string, unknown> {
    return {
      pta: Boolean(t.treatAsChar), pfw: Boolean(t.restrictInPage), pao: Boolean(t.allowOverlap),
      pvr: at(['Paper', 'Page', 'Para'], t.vertRelTo, 2), phr: at(['Paper', 'Page', 'Column', 'Para'], t.horzRelTo, 3),
      pva: at(['Top', 'Center', 'Bottom', 'Inside', 'Outside'], t.vertAlign), ph1: at(['Left', 'Center', 'Right', 'Inside', 'Outside'], t.horzAlign),
      pvo: num(t.vertOffset), ph2: num(t.horzOffset),
    };
  }

  /** The section's page: an empty document takes it over from what is pasted, so it has to be there (withPage). */
  section(sec: number): Record<string, unknown> {
    const key = `cs${this.n++}`;
    this.root.cs[key] = { ci: CTRL.secd, pp: pageModel(this.src.page(sec)) };
    return { cc: 2, ci: CTRL.secd, co: key };
  }
}

const pageModel = (d: Any) => ({
  ls: !d?.landscape, wi: num(d?.width), he: num(d?.height), gt: num(d?.binding),
  mh: num(d?.marginHeader), mf: num(d?.marginFooter), mg: num(d?.marginGutter),
  ml: num(d?.marginLeft), mr: num(d?.marginRight), mt: num(d?.marginTop), mb: num(d?.marginBottom),
});

/** What was copied, taken apart for a paste: the engine's model with the page of the section it goes into (a paste is not to change the paper), its looks and picture files. */
export function readClip(json: string, page: Any): { model: string; clip: Clip; files: Record<string, string> } {
  const root = JSON.parse(json);
  for (const c of Object.values(root.cs) as Any[]) if (c.ci === CTRL.secd) c.pp = pageModel(page);
  const clip = root.rhwp as Clip;
  delete root.rhwp;
  return { model: safe(JSON.stringify(root)), clip, files: root.bidt };
}

/** Is there anything in it the engine's model leaves out? */
export function hasMore(paras: readonly ParaLook[]): boolean {
  return paras.some((p) => p.inner.some(({ table: t }) => t && (t.caption || t.zones?.length || t.cells.some((c) => c.rich || c.paras.some((q) => q.head) || hasMore(c.paras)))));
}

/** The clipboard model of `target`, with its looks in it (readClip), and the objects it had to leave out. */
export function buildClip(src: ClipSource, target: ClipTarget, doc = ''): { json: string; dropped: string[] } {
  const m = new Model(src);
  const paras: Array<{ model: Record<string, unknown>; look: ParaLook }> = [];
  if (target.kind === 'table') {
    const { model, look } = m.paragraph(target.at, 0, 0);
    const t = m.table(target.at, target.control, target.range);
    const { cp } = (model.ru as Array<{ cp: string }>)[0]!;
    paras.push({ model: { ...model, ru: [{ cp, ch: [{ cc: 11, ci: CTRL.tbl, co: t.key }] }] }, look: { ...look, inner: [{ offset: 0, table: t.look }] } });
  } else {
    for (let para = target.from.para; para <= target.to.para; para++) {
      paras.push(m.paragraph(
        { sec: target.sec, ppi: para, path: [] },
        para === target.from.para ? target.from.offset : 0,
        para === target.to.para ? target.to.offset : Infinity,
      ));
    }
  }
  const ru = paras[0]!.model.ru as Array<{ cp: string; ch: unknown[] }>;
  ru.unshift({ cp: ru[0]!.cp, ch: [m.section(target.kind === 'table' ? target.at.sec : target.sec)] });
  m.root.ro.hp = m.chain('ro', paras.map((p) => p.model));
  m.root.rhwp = { doc, paras: paras.map((p) => p.look), pool: m.cellPool } satisfies Clip;
  return { json: JSON.stringify(m.root), dropped: [...m.dropped] };
}

/**
 * How much of a picture is cut off at each side (0 to 1), null for a whole one. The cut is counted in `fullWidth` x
 * `fullHeight`, which is often not the original size (100 to the pixel there, 75 here). Without it the side that shows
 * more is taken for whole when seen from the left upper corner, as the engine draws it.
 */
export function cropShare(p: Any): { left: number; top: number; right: number; bottom: number } | null {
  const [w, h] = [num(p.originalWidth) || num(p.width), num(p.originalHeight) || num(p.height)];
  const [fw, fh] = [num(p.fullWidth), num(p.fullHeight)];
  if (fw && fh) {
    const at = (v: number) => Math.min(1, Math.max(0, v));
    const out = { left: at(num(p.cropLeft) / fw), top: at(num(p.cropTop) / fh), right: at(1 - (w - num(p.cropRight)) / fw), bottom: at(1 - (h - num(p.cropBottom)) / fh) };
    return Math.max(...Object.values(out)) > 0.002 ? out : null;
  }
  const [left, top, right, bottom] = [num(p.cropLeft) / w, num(p.cropTop) / h, num(p.cropRight) / w, num(p.cropBottom) / h];
  if (left > 0 || top > 0) return { left, top, right, bottom };
  const shown = Math.max(1 - right, 1 - bottom);
  const out = { left: 0, top: 0, right: 1 - (1 - right) / shown, bottom: 1 - (1 - bottom) / shown };
  return out.right > 0.002 || out.bottom > 0.002 ? out : null;
}

/** The size of a picture before it was turned: its `width` x `height` is the box around the turned one. */
export function uprightSize(p: Any): [number, number] {
  const [w, h] = [num(p.width), num(p.height)];
  const turn = (num(p.rotationAngle) * Math.PI) / 180;
  const [c, s] = [Math.abs(Math.cos(turn)), Math.abs(Math.sin(turn))];
  const det = c * c - s * s;
  let [a, b] = [(w * c - h * s) / det, (h * c - w * s) / det];
  if (Math.abs(det) < 0.2) {
    // near 45 degrees every shape has about the same box: take the picture's own shape
    const cut = cropShare(p) ?? { left: 0, top: 0, right: 0, bottom: 0 };
    const shape = ((num(p.originalWidth) || w) * (1 - cut.left - cut.right)) / ((num(p.originalHeight) || h) * (1 - cut.top - cut.bottom));
    b = w / (shape * c + s);
    a = shape * b;
  }
  return a > 0 && b > 0 && Number.isFinite(a + b) ? [Math.round(a), Math.round(b)] : [w, h];
}

/** Sizes of a table's columns and rows, for making one like it. */
export function trackSizes(cells: readonly CellLook[]): { cols: number[]; rows: number[] } {
  const solve = (at: 'col' | 'row', span: 'colSpan' | 'rowSpan', size: 'width' | 'height') => {
    const out = new Array<number>(Math.max(0, ...cells.map((c) => c[at] + c[span]))).fill(0);
    for (const c of [...cells].sort((a, b) => a[span] - b[span])) {
      const mine = Array.from({ length: c[span] }, (_, i) => c[at] + i);
      const open = mine.filter((i) => !out[i]);
      const left = c[size] - mine.reduce((sum, i) => sum + out[i]!, 0);
      for (const i of open) out[i] = Math.max(1, Math.round(left / open.length));
    }
    return out.map((v) => v || 1);
  };
  return { cols: solve('col', 'colSpan', 'width'), rows: solve('row', 'rowSpan', 'height') };
}

const safe = (json: string) => json.replace(/>/g, '\\u003e').replace(/--/g, '-\\u002d');

/** `json` as the comment the engine's paste looks for; no text in it can end the comment. */
export function modelComment(marker: string, json: string): string {
  return `<!--[${marker}]${safe(json)}-->`;
}

export function readComment(marker: string, html: string): string | null {
  const start = html.indexOf(`<!--[${marker}]`);
  if (start < 0) return null;
  const end = html.indexOf('-->', start);
  return end < 0 ? null : html.slice(start + marker.length + 6, end);
}

// ---------------------------------------------------------------- the HTML

const pt = (hu: number) => `${(hu / 100).toFixed(2)}pt`; // 7200 to the inch, 72 to the inch
/** HWP line widths in mm; the engine reads them back from points. */
const LINE_MM = [0.1, 0.12, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 1, 1.5, 2, 3, 4, 5];
const LINE_CSS: Record<number, string> = { 2: 'dashed', 3: 'dotted', 7: 'dotted', 8: 'double', 9: 'double', 10: 'double', 11: 'double' };

/**
 * The style of a cell in copied HTML: its size, margins, position of the text and lines (rhwp writes none of the first),
 * and the colour of the zone it lies in.
 */
export function cellCss(cell: Any, table: Any, size: { width: number; height: number }, zone?: Any): Record<string, string> {
  const own = cell.applyInnerMargin ? cell : table;
  const css: Record<string, string> = {
    width: pt(size.width),
    height: pt(size.height),
    padding: ['Top', 'Right', 'Bottom', 'Left'].map((s) => pt(num(own[`padding${s}`]))).join(' '),
    'vertical-align': ['top', 'middle', 'bottom'][num(cell.verticalAlign)] ?? 'middle',
  };
  for (const side of ['Left', 'Right', 'Top', 'Bottom']) {
    const b = cell[`border${side}`];
    const type = num(b?.type);
    css[`border-${side.toLowerCase()}`] = type
      ? `${((LINE_MM[num(b.width)] ?? 0.12) / 0.3528).toFixed(2)}pt ${LINE_CSS[type] ?? 'solid'} ${b.color}`
      : 'none';
  }
  if (cell.fillType === 'none' && zone?.fillType === 'solid') css['background-color'] = zone.fillColor;
  return css;
}
