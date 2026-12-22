// Which HwpDocument calls are edits, how their arguments address paragraphs and
// how their effects are measured. Unknown methods that look like mutations are
// handled as document-wide (class C) edits.
// Method list: docs/rhwp-wasm-api.md (rhwp v0.9.2).

import type { OpClass } from '../../protocol/src/index.ts';

/** How the leading arguments address the target paragraph. */
export type Addressing =
  /** (sec, para, ...) */
  | 'body'
  /** (sec, ppi, ci, cei, cpi, ...) */
  | 'cell'
  /** (sec, ppi, path_json, ...) */
  | 'cellPath'
  /** (sec, para, ctrl, fnPara, ...) */
  | 'footnote'
  /** (sec, isHeader, applyTo, hfPara, ...) */
  | 'hf'
  /** (sec, ppi, ci, ...): a control (table, picture, shape, equation) of a body paragraph */
  | 'table'
  /** (sec, ppi, path_json, ...): path to the control (last step's controlIndex) */
  | 'tablePath'
  /** (sec, ppi, cell_path_json, inner_ctrl, ...): a control inside a cell paragraph (path ends at the paragraph) */
  | 'cellCtrl'
  /** (options_json) with sectionIdx / paraIdx / charOffset keys: a body paragraph.
   *  Rule argument indexes refer to the view [sectionIdx, paraIdx, charOffset]. */
  | 'bodyJson'
  /** (sec, para, char_offset, cell_path_json, ...): body paragraph or a cell paragraph */
  | 'picture'
  /** (memo_id, ...): the memo's paragraph; the id travels as the memo's place there (memo-ref.ts) */
  | 'memo'
  | 'none';

export type Rule =
  | { r: 'ins'; off: number; text: number }
  | { r: 'del'; off: number; count: number }
  | { r: 'rewrite' }
  | { r: 'split'; off: number }
  | { r: 'merge' }
  | { r: 'range'; sp: number; so: number; ep: number; eo: number }
  | { r: 'format' }
  /** Structure change at the addressed paragraph (paste, insert table / picture ...). */
  | { r: 'struct'; off?: number }
  /** Changes inside a table / object (rows, cells, properties). */
  | { r: 'region'; removesCtrl?: boolean }
  /** Reply to / text of / removal of a memo: its paragraph gains or loses memo fields (controls). */
  | { r: 'memo' }
  /** Anything: body paragraphs are compared before / after. */
  | { r: 'doc' }
  /** Not an edit, but replayed so that every client gets the same handle / state. */
  | { r: 'handle' };

export interface OpSpec {
  at: Addressing;
  rule: Rule;
  cls: OpClass;
  /** Offsets are logical (inline controls count 1) and are converted for attribution. */
  logical?: boolean;
  /** Returns an instance-local handle id. */
  outHandle?: boolean;
  /** Argument indexes that take a handle id. */
  inHandles?: number[];
}

const A = (at: Addressing, rule: Rule, extra: Partial<OpSpec> = {}): OpSpec => ({ at, rule, cls: 'A', ...extra });
const B = (at: Addressing, rule: Rule, extra: Partial<OpSpec> = {}): OpSpec => ({ at, rule, cls: 'B', ...extra });
const C = (extra: Partial<OpSpec> = {}): OpSpec => ({ at: 'none', rule: { r: 'doc' }, cls: 'C', ...extra });
const H = (extra: Partial<OpSpec> = {}): OpSpec => ({ at: 'none', rule: { r: 'handle' }, cls: 'A', ...extra });

export const CATALOG: Record<string, OpSpec> = {
  // ---- body text and paragraphs
  insertText: A('body', { r: 'ins', off: 2, text: 3 }),
  insertTextLogical: A('body', { r: 'ins', off: 2, text: 3 }, { logical: true }),
  deleteText: A('body', { r: 'del', off: 2, count: 3 }),
  replaceBodyTextLocal: A('body', { r: 'rewrite' }),
  replaceText: A('body', { r: 'rewrite' }),
  splitParagraph: A('body', { r: 'split', off: 2 }),
  mergeParagraph: A('body', { r: 'merge' }),
  deleteRange: B('body', { r: 'range', sp: 1, so: 2, ep: 3, eo: 4 }),
  deleteRangeLogical: B('body', { r: 'range', sp: 1, so: 2, ep: 3, eo: 4 }, { logical: true }),
  insertParagraph: B('body', { r: 'struct' }),
  deleteParagraph: B('body', { r: 'struct' }),
  insertPageBreak: B('body', { r: 'struct', off: 2 }),
  insertColumnBreak: B('body', { r: 'struct', off: 2 }),
  insertNewNumber: B('body', { r: 'struct', off: 2 }),
  applyCharFormat: A('body', { r: 'format' }),
  setCharShapeRuns: A('body', { r: 'format' }),
  setCharShapeId: A('body', { r: 'format' }),
  applyParaFormat: A('body', { r: 'format' }),
  setParaShapeId: A('body', { r: 'format' }),
  applyStyle: A('body', { r: 'format' }),
  setNumberingRestart: A('body', { r: 'format' }),

  // ---- paste (portable forms only: the internal clipboard is disabled while co-editing)
  pasteHtml: B('body', { r: 'struct', off: 2 }, { logical: true }),
  pasteHtmlTextLogical: B('body', { r: 'struct', off: 2 }, { logical: true }),
  pasteHwpJson: B('body', { r: 'struct', off: 2 }),
  pasteHtmlInCell: B('cell', { r: 'struct', off: 5 }),
  pasteHtmlInCellByPath: B('cellPath', { r: 'struct', off: 3 }),
  pasteHtmlInCellByPathLogical: B('cellPath', { r: 'struct', off: 3 }, { logical: true }),

  // ---- inline objects at a caret
  createTable: B('body', { r: 'struct', off: 2 }),
  createTableInCellByPath: B('cellPath', { r: 'struct', off: 3 }),
  createTableEx: B('bodyJson', { r: 'struct', off: 2 }),
  insertPicture: B('picture', { r: 'struct', off: 2 }),
  insertEquation: B('body', { r: 'struct', off: 2 }),
  insertFootnote: B('body', { r: 'struct', off: 2 }),
  insertEndnote: B('body', { r: 'struct', off: 2 }),
  insertFootnoteByPath: B('cellPath', { r: 'struct', off: 3 }),
  insertEndnoteByPath: B('cellPath', { r: 'struct', off: 3 }),
  insertClickHereField: B('body', { r: 'struct', off: 2 }),
  insertClickHereFieldByPath: B('cellPath', { r: 'struct', off: 3 }),
  insertRuby: B('body', { r: 'struct', off: 2 }),
  insertCharOverlap: B('body', { r: 'struct', off: 2 }),
  insertRubyByPath: B('cellPath', { r: 'struct', off: 3 }),
  insertCharOverlapByPath: B('cellPath', { r: 'struct', off: 3 }),
  addBookmark: B('body', { r: 'struct', off: 2 }),
  deleteBookmark: B('body', { r: 'struct' }),
  renameBookmark: B('body', { r: 'format' }),
  removeFieldAt: B('body', { r: 'struct', off: 2 }),
  // field values by name ("양식 채우기", form-fill.ts): names are document content, so the call replays the same
  // everywhere; the field may be anywhere (body, cell, text box), so it is a document-wide edit (one, at the start)
  setFieldValueByName: C(),
  // by id (nothing of ours calls it; whether ids match between PCs is not checked): document-wide too
  setFieldValue: C(),
  insertMemo: B('body', { r: 'struct', off: 2 }),
  insertMemoByPath: B('body', { r: 'struct', off: 3 }),
  insertMemoReply: B('memo', { r: 'memo' }),
  setMemoText: B('memo', { r: 'memo' }),
  removeMemo: B('memo', { r: 'memo' }),
  deleteFootnote: B('table', { r: 'region', removesCtrl: true }),
  insertPictureInCell: B('picture', { r: 'struct', off: 2 }),
  insertClickHereFieldInCell: B('cell', { r: 'struct', off: 5 }),
  removeFieldAtInCell: B('cell', { r: 'struct', off: 5 }),
  setFormValue: A('body', { r: 'format' }),
  setFormValueInCell: A('cell', { r: 'format' }),

  // ---- cell text (flat address)
  insertTextInCell: A('cell', { r: 'ins', off: 5, text: 6 }),
  insertTextInCellDeferredPagination: A('cell', { r: 'ins', off: 5, text: 6 }),
  deleteTextInCell: A('cell', { r: 'del', off: 5, count: 6 }),
  deleteTextInCellDeferredPagination: A('cell', { r: 'del', off: 5, count: 6 }),
  replaceTextInCellDeferredPagination: A('cell', { r: 'rewrite' }),
  splitParagraphInCell: A('cell', { r: 'split', off: 5 }),
  mergeParagraphInCell: A('cell', { r: 'merge' }),
  deleteRangeInCell: B('cell', { r: 'range', sp: 4, so: 5, ep: 6, eo: 7 }),
  applyCharFormatInCell: A('cell', { r: 'format' }),
  applyParaFormatInCell: A('cell', { r: 'format' }),
  setCharShapeIdInCell: A('cell', { r: 'format' }),
  setCellParaShapeId: A('cell', { r: 'format' }),
  applyCellStyle: A('cell', { r: 'format' }),

  // ---- cell text (path address)
  insertTextInCellByPath: A('cellPath', { r: 'ins', off: 3, text: 4 }),
  deleteTextInCellByPath: A('cellPath', { r: 'del', off: 3, count: 4 }),
  replaceTextAtCellCaretByPath: A('cellPath', { r: 'rewrite' }),
  splitParagraphInCellByPath: A('cellPath', { r: 'split', off: 3 }),
  mergeParagraphInCellByPath: A('cellPath', { r: 'merge' }),
  deleteRangeInCellByPath: B('cellPath', { r: 'range', sp: 3, so: 4, ep: 5, eo: 6 }),
  applyCharFormatInCellByPath: A('cellPath', { r: 'format' }),
  applyParaFormatInCellByPath: A('cellPath', { r: 'format' }),
  setCharShapeIdInCellByPath: A('cellPath', { r: 'format' }),
  setCellParaShapeIdByPath: A('cellPath', { r: 'format' }),
  setCharShapeRunsInCellByPath: A('cellPath', { r: 'format' }),

  // ---- footnotes / endnotes
  insertTextInFootnote: A('footnote', { r: 'ins', off: 4, text: 5 }),
  deleteTextInFootnote: A('footnote', { r: 'del', off: 4, count: 5 }),
  splitParagraphInFootnote: A('footnote', { r: 'split', off: 4 }),
  mergeParagraphInFootnote: A('footnote', { r: 'merge' }),
  applyParaFormatInFootnote: A('footnote', { r: 'format' }),

  // ---- header / footer text
  insertTextInHeaderFooter: A('hf', { r: 'ins', off: 4, text: 5 }),
  deleteTextInHeaderFooter: A('hf', { r: 'del', off: 4, count: 5 }),
  splitParagraphInHeaderFooter: A('hf', { r: 'split', off: 4 }),
  mergeParagraphInHeaderFooter: A('hf', { r: 'merge' }),
  applyCharFormatInHeaderFooter: A('hf', { r: 'format' }),
  applyParaFormatInHf: A('hf', { r: 'format' }),

  // ---- tables and objects (region of one control)
  insertTableRow: B('table', { r: 'region' }),
  insertTableColumn: B('table', { r: 'region' }),
  deleteTableRow: B('table', { r: 'region' }),
  deleteTableColumn: B('table', { r: 'region' }),
  mergeTableCells: B('table', { r: 'region' }),
  splitTableCell: B('table', { r: 'region' }),
  splitTableCellInto: B('table', { r: 'region' }),
  splitTableCellsInRange: B('table', { r: 'region' }),
  transposeTableCellsInPlace: B('table', { r: 'region' }),
  setCellProperties: B('table', { r: 'region' }),
  setCellZoneProperties: B('table', { r: 'region' }),
  resizeTableCells: B('table', { r: 'region' }),
  equalizeTableCellSizes: B('table', { r: 'region' }),
  moveTableOffset: B('table', { r: 'region' }),
  setTableProperties: B('table', { r: 'region' }),
  evaluateTableFormula: B('table', { r: 'region' }),
  setTableCellFormula: B('table', { r: 'region' }),
  removeTableCellFormulas: B('table', { r: 'region' }),
  recalculateTableFormulas: B('table', { r: 'region' }),
  deleteTableControl: B('table', { r: 'region', removesCtrl: true }),
  setPictureProperties: B('table', { r: 'region' }),
  deletePictureControl: B('table', { r: 'region', removesCtrl: true }),
  setShapeProperties: B('table', { r: 'region' }),
  deleteShapeControl: B('table', { r: 'region', removesCtrl: true }),
  changeShapeZOrder: B('table', { r: 'region' }),
  setEquationProperties: B('table', { r: 'region' }),
  deleteEquationControl: B('table', { r: 'region', removesCtrl: true }),
  setChartData: B('table', { r: 'region' }),
  applyCellBorderFillIds: B('table', { r: 'region' }),
  moveLineEndpoint: B('table', { r: 'region' }),
  moveConnectorMidpoint: B('table', { r: 'region' }),
  ungroupShape: B('table', { r: 'region' }),
  applyCellBorderFillIdsByPath: B('tablePath', { r: 'region' }),
  moveConnectorMidpointByPath: B('cellCtrl', { r: 'region' }),
  deleteCellTableControlByPath: B('cellCtrl', { r: 'region', removesCtrl: true }),
  deleteCellPictureControlByPath: B('cellCtrl', { r: 'region', removesCtrl: true }),
  deleteCellShapeControlByPath: B('cellCtrl', { r: 'region', removesCtrl: true }),
  setCellPicturePropertiesByPath: B('cellCtrl', { r: 'region' }),
  setCellShapePropertiesByPath: B('cellCtrl', { r: 'region' }),
  assignPictureImage: B('tablePath', { r: 'region' }),
  insertTableRowByPath: B('tablePath', { r: 'region' }),
  insertTableColumnByPath: B('tablePath', { r: 'region' }),
  deleteTableRowByPath: B('tablePath', { r: 'region' }),
  deleteTableColumnByPath: B('tablePath', { r: 'region' }),
  mergeTableCellsByPath: B('tablePath', { r: 'region' }),
  splitTableCellByPath: B('tablePath', { r: 'region' }),
  splitTableCellIntoByPath: B('tablePath', { r: 'region' }),
  splitTableCellsInRangeByPath: B('tablePath', { r: 'region' }),
  setCellPropertiesByPath: B('tablePath', { r: 'region' }),
  setCellZonePropertiesByPath: B('tablePath', { r: 'region' }),
  setTablePropertiesByPath: B('tablePath', { r: 'region' }),
  resizeTableCellsByPath: B('tablePath', { r: 'region' }),

  // ---- instance-local handles and state, replayed for identical results
  saveSnapshot: H({ outHandle: true }),
  discardSnapshot: H({ inHandles: [0] }),
  captureDeleteRange: H({ outHandle: true }),
  discardDeleteFragment: H({ inHandles: [0] }),
  captureSectionRaw: H({ outHandle: true }),
  discardSectionRaw: H({ inHandles: [0] }),
  capturePictureTransform: H({ outHandle: true }),
  discardPictureTransform: H({ inHandles: [0] }),
  setActiveField: H(),
  setActiveFieldInCell: H(),
  setActiveFieldInCellEx: H(),
  setActiveFieldByPath: H(),
  setActiveFieldAt: H(),
  clearActiveField: H(),
  // deterministic bookkeeping: same result on every client, no paragraph text involved
  updateConnectorsInSection: H(),
  ensureDefaultBullet: H(),
  ensureDefaultNumbering: H(),
  removeBorderFillTails: H(),

  // ---- whole-document restores (undo of snapshot commands) and document settings
  setPageDef: C(),
  // sections split / merged: the 'doc' comparison works out the section delta (capture-rules sectionEffects)
  splitSection: C({ at: 'body' }),
  mergeSection: C(),
  restoreSnapshot: C({ inHandles: [0] }),
  restoreDeleteFragment: C({ inHandles: [0] }),
  restoreSectionRaw: C({ inHandles: [0] }),
  swapPictureTransform: C({ inHandles: [0] }),
};

/** Methods that never change the document (not captured). */
const READ = /^(get|render|has|is|export|find|search|hitTest|measure|list|pageCount|snapshotCapacity|clipboard|navigate|logicalToTextOffset|textToLogicalOffset|fontMissing|fontSupports|ordinaryTextFontProgram|collect|select|canvasMetrics|copy|free|extractThumbnail|supports|classify|begin|step|flush|cancel|end|debug|set(Show|Dpi|Fallback|FileName|FontEnvironment|PrintJob|AnnotateMetricFont|DimMasterPages|ClipEnabled|Hangul2024Compat|Print|CaretPosition|ExactFontInstance|ObservedFontFallbacks)|set_|register|clear(Metafile|NativePua|TextFont|ExactFont|Clipboard|PrintFontPrimary)|moveVertical|pageHasFootnoteFootholds|buildFontEnvironment|prepare|toggleHide|reflowLinesegs|convertToEditable|createBlankDocument|swapTableTransposeClipboard|injectExternalImage|discardBorderPaintUndo|createEmpty|openWithPassword|importPdf|applyTemplateOperation)/;

/** Spec for a method; null when it is a read (or a view / environment switch). */
export function specOf(method: string): OpSpec | null {
  const s = CATALOG[method];
  if (s) return s;
  if (READ.test(method) || method === 'constructor' || method.startsWith('__')) return null;
  return C();
}
