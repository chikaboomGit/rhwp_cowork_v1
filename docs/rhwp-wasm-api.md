# rhwp v0.9.2: the JS API on `HwpDocument`, for replaying edits between clients

Everything below comes from reading the source (`Cargo.toml` version = 0.9.2; shallow clone with one commit, c5208776). I did not build or run anything. Line numbers refer to `vendor/rhwp/src/wasm_api.rs` unless another file is named.

## 0. Scope, counts, conventions

- **Where `HwpDocument` gets its JS methods.** There are 11 `#[wasm_bindgen] impl HwpDocument` blocks:
  - `src/wasm_api.rs`: lines 760–11262 and 11360–11775.
  - `src/wasm_api/`: `footnote_shape.rs`, `host_font_environment.rs`, `canvas_metrics.rs`, `layer_export.rs:182`, `form_action.rs`, `layout_generation.rs`, `table_cell_bboxes.rs`, `hyperlink.rs:57`, `template_automation.rs`.
  - `document_core` has no wasm_bindgen blocks. The `impl HwpDocument` at line 588 and `layer_export.rs:102` are not exported.
- **Count.**
  - 637 methods use `js_name` (564 + 25 in `wasm_api.rs`, 48 in the sub-files).
  - The constructor adds one more.
  - Two `pub fn`s have no `js_name`, so JS sees the snake_case names: `set_debug_overlay(enabled: bool)` (1378) and `set_respect_vpos_reset(enabled: bool)` (1384, which re-paginates).
  - wasm-bindgen also adds `free()`.
  - Total: 640.
- **The committed prebuilt is older than the source.** `rhwp-studio/public/rhwp.d.ts` (and `rhwp.js`/`.wasm`) is missing 24 of these methods:
  - the 20 table `*ByPath` methods from #9146: `insertTableRowByPath`, `insertTableColumnByPath`, `deleteTableRowByPath`, `deleteTableColumnByPath`, `mergeTableCellsByPath`, `splitTableCellByPath`, `splitTableCellIntoByPath`, `splitTableCellsInRangeByPath`, `setCellPropertiesByPath`, `getCellOwnPropertiesByPath`, `setCellZonePropertiesByPath`, `applyCellBorderFillIdsByPath`, `getTablePropertiesByPath`, `setTablePropertiesByPath`;
  - `swapTableTransposeClipboard`, `setPrintPngFullColor`;
  - `getRenderCodeRevision` and `rebuildDerivedState`, which only exist with feature `subsecond-dev`.
  - Every method in the d.ts does exist in the source. If you wrap the prebuilt bundle instead of a fresh build, those methods simply won't be there.
- **Abbreviations.**
  - `S` = `Result<String, JsValue>`: returns a JSON string, or throws the error string.
  - Index parameters are `u32` unless marked `usize` (both arrive as JS numbers).
  - `sec, ppi, ci, cei, cpi` = section_idx, parent_para_idx, control_idx, cell_idx, cell_para_idx.
  - `hf` = `(section_idx, is_header: bool, apply_to: u8)`. `apply_to` is 0 = both, 1 = even, 2 = odd; 16 or more means master page `apply_to − 16` (`document_core/mod.rs:96-108`).
- **Classes.** `TEXT`, `PARA`, `FMT`, `STRUCT` = MUTATE-TEXT / -PARA / -FORMAT / -STRUCT. `HANDLE`, `READ`, `UNSURE` as you defined them. I added three:
  - `STATE`: instance-local state that is not saved but changes the outcome of later mutations.
  - `ENV`: font, DPI or layout environment.
  - `VIEW`: display-only flags.

## 1. Catalog

### 1.1 Construction and loading
| JS | params | returns | class | line |
|---|---|---|---|---|
| `new HwpDocument` (constructor) | data:&[u8] | Result<HwpDocument> | LOAD | 764 |
| static `openWithPassword` | data:&[u8], password:&str | Result<HwpDocument> | LOAD | 885 |
| static `createEmpty` | – | HwpDocument (A4, one empty paragraph, no SectionDef/ColumnDef) | LOAD | 902 |
| `createBlankDocument` | – | S. Replaces the document with the embedded blank2010.hwp template | STRUCT (whole document) | 919 |
| static `importPdf` | data:Uint8Array (&JsValue), options:JsValue | Result<HwpDocument> | LOAD | 837 |
| static `supportsPdfImport`, `getPdfImportSupport`, `getPdfImportPolicy`, `getPdfImportPolicyWithOptions`(options:JsValue), `getPdfImportRuntimeCapabilities`; `getPdfImportDiagnostics` | | | READ | 772–865 |

There is no in-place `loadBytes` exported to JS. The Rust `load_bytes` at line 618 is native-only.

### 1.2 Export and persistence (all READ, `&self`)
- `exportHwp()` → Result<Vec<u8>> (8733)
- `exportHwpWithReport()` → Result<DocumentExport> (8744)
- `exportHwpWithPassword(password:&str)` → Vec<u8> (8755)
- `exportHwpWithPasswordAndReport(password)` (8762)
- `exportHwpx()` (8773), `exportHwpxWithReport()` (8779), `exportHwpxWithPassword(password)` (8787), `exportHwpxWithPasswordAndReport(password)` (8794)
- `exportHml()` (8805)
- `exportHwpVerify()` → S `{bytesLen,pageCountBefore,pageCountAfter,recovered}` (8825)
- `getSourceFormat` (8835), `getHmlOpenMetadata` (8842), `getHmlSaveState` (8871), `getValidationWarnings` (8904)

`DocumentExport` has `contentLoss()`, `hasBytes()` and `takeBytes()` (461–482).

### 1.3 Undo journals and snapshots (HANDLE: ids come from per-instance counters)
| JS | params | returns | notes | line |
|---|---|---|---|---|
| `saveSnapshot` | – | u32 | Full clone of the document. Keeps at most 100 (`MAX_SNAPSHOTS`, `commands/document.rs:4345`) and silently drops the oldest | 8993 |
| `restoreSnapshot` | id:u32 | S | Swaps the whole document and rebuilds derived state | 8999 |
| `discardSnapshot` | id | () | | 9005 |
| `snapshotCapacity` | – | u32 | READ | 9015 |
| `captureDeleteRange` | section_idx:usize, start_para:usize, end_para:usize | Result<u32> | Call before `deleteRange` | 9024 |
| `restoreDeleteFragment` / `discardDeleteFragment` | id | S / () | restore also mutates | 9039 / 9047 |
| `captureSectionRaw` | section_idx:usize | Result<u32> | Call before `setSectionDef` | 9056 |
| `restoreSectionRaw` / `discardSectionRaw` | id | S / () | | 9081 / 9087 |
| `capturePictureTransform` | target_json:&str | Result<u32> | | 9063 |
| `swapPictureTransform` | id | Result<()> | Mutates: swaps the stored transform with the current one | 9070 |
| `discardPictureTransform` | id | () | | 9075 |
| `discardBorderPaintUndo` | id | () | Ids come from the `borderPaintUndoId` field in the results of `setCellProperties`/`setCellZoneProperties` | 4365 |

The counters are `next_snapshot_id`, `next_fragment_id`, `next_section_raw_id`, `next_border_paint_id` and `next_picture_transform_id` (`document_core/mod.rs:362-380`). All start at 0 on each instance.

### 1.4 Internal clipboard (HANDLE: the clipboard lives in the instance)
- **Copy** (fills the clipboard, document unchanged):
  - `copySelection(sec, start_para_idx, start_char_offset, end_para_idx, end_char_offset)` (10653)
  - `copySelectionLogical(sec, start_para_idx, start_logical_offset, end_para_idx, end_logical_offset)` (10676)
  - `copySelectionInCell(sec, ppi, ci, cei, start_cell_para_idx, start_char_offset, end_cell_para_idx, end_char_offset)` (10696)
  - `copySelectionInCellEx(options_json)` (10725)
  - `copySelectionInCellByPath(sec, ppi, path_json, start_cell_para_idx, start_char_offset, end_cell_para_idx, end_char_offset)` (10742)
  - `copySelectionInCellByPathLogical(… start_logical … end_logical)` (10768)
  - `copyControl(sec, para_idx, cell_path_json, control_idx)` (10796); this resets the paste-cascade counter
  - `copySelectionInHeaderFooter(hf…, start_hf_para_idx, start_char_offset, end_hf_para_idx, end_char_offset)` (2817)
  - `copyTableCellsTransposed(sec, ppi, ci, start_row, start_col, end_row, end_col)` (3185)
- **Paste** (STRUCT + HANDLE: they read the local clipboard):
  - `pasteInternal(sec, para_idx, char_offset)` (10841)
  - `pasteInternalLogical(sec, para_idx, logical_offset)` (10859)
  - `pasteInternalTextLogical(sec, para_idx, logical_offset)` (10875); also depends on the active field
  - `pasteInternalInCell(sec, ppi, ci, cei, cpi, char_offset)` (10893)
  - `pasteInternalInCellByPath(sec, ppi, path_json, char_offset)` (10917)
  - `pasteInternalInCellByPathLogical(sec, ppi, path_json, logical_offset)` (10937)
  - `pasteControl(sec, para_idx, char_offset)` (10823); position offset uses `paste_cascade_count`
  - `pasteTableCellsTransposed(sec, ppi, ci, start_row, start_col)` (3211)
  - `pasteTableCellsTransposedAsTable(sec, para_idx, char_offset)` (3251)
- **Clipboard state:**
  - `swapTableTransposeClipboard()` (3273)
  - `clearClipboard()` (10645)
  - READ: `hasInternalClipboard` (10627), `clipboardIsSingleText` (10633), `getClipboardText` (10639), `clipboardHasControl` (10815), `hasTableTransposeClipboard` (3267)
- **Self-contained pastes** (STRUCT, no handle):
  - `pasteHtml(sec, para_idx, char_offset, html)` (11128). Note that `char_offset` here is a **logical** offset (`html_import.rs:141-153`).
  - `pasteHtmlTextLogical(sec, para_idx, logical_offset, html)` (11146)
  - `pasteHtmlInCell(sec, ppi, ci, cei, cpi, char_offset, html)` (11164)
  - `pasteHtmlInCellEx(options_json)` (11191)
  - `pasteHtmlInCellByPath(sec, ppi, path_json, char_offset, html)` (11207)
  - `pasteHtmlInCellByPathLogical(sec, ppi, path_json, logical_offset, html)` (11229)
  - `pasteHwpJson(sec, para_idx, char_offset, json)` (11108)
- **Turning a clipboard op into a portable one (READ):**
  - `exportSelectionHtml(sec, start_para_idx, start_char_offset, end_para_idx, end_char_offset)` (10956)
  - `exportSelectionInCellHtml(sec, ppi, ci, cei, start_cell_para_idx, start_char_offset, end_cell_para_idx, end_char_offset)` (10976)
  - `exportSelectionInCellHtmlEx(options_json)` (11005)
  - `exportSelectionInCellHtmlByPath(sec, ppi, path_json, …)` (11022)
  - `exportControlHtml(sec, para_idx, cell_path_json, control_idx)` (11047)
  - `getControlImageData(…)` → Vec<u8> (11066), `getControlImageMime(…)` (11085)

### 1.5 Body text and paragraph structure
| JS | params | returns | class | line |
|---|---|---|---|---|
| `insertText` | sec, para_idx, char_offset, text:&str | S `{charOffset}` | TEXT | 2034 |
| `insertTextLogical` | sec, para_idx, logical_offset, text | S `{logicalOffset}` | TEXT | 2057 |
| `deleteText` | sec, para_idx, char_offset, count | S | TEXT | 2144 |
| `replaceBodyTextLocal` | sec, para_idx, char_offset, delete_count, text | S | TEXT | 2161 |
| `replaceText` | sec, para, char_offset, length, new_text | S | TEXT | 7289 |
| `replaceOne` / `replaceAll` | query, new_text, case_sensitive:bool | S | TEXT (target found by search; better to resolve it and replay as `replaceText`) | 7310 / 7323 |
| `splitParagraph` | sec, para_idx, char_offset, removed_para_meta:Option<String> | S `{paraIdx,charOffset}` | PARA | 3282 |
| `mergeParagraph` / `deleteParagraph` / `insertParagraph` | sec, para_idx | S | PARA | 3378 / 3384 / 3390 |
| `deleteRange` | sec, start_para_idx, start_char_offset, end_para_idx, end_char_offset | S | TEXT+PARA | 8649 |
| `deleteRangeLogical` | sec, start_para_idx, start_logical, end_para_idx, end_logical | S | TEXT+PARA | 8629 |
| `insertPageBreak` / `insertColumnBreak` | sec, para_idx, char_offset | S | PARA | 3300 / 3316 |
| `splitSection` | sec, para_idx, char_offset (logical) | S | STRUCT+PARA | 3402 |
| `mergeSection` | sec | S | STRUCT+PARA | 3421 |
| `setNumberingRestart` | sec, para_idx, mode:u8, start_num | S | PARA/FMT | 10491 |
| `insertNewNumber` | sec, para_idx, char_offset, start_num | S | STRUCT | 3332 |

`removed_para_meta` is plain JSON (a `ParaMeta`), not a handle (`helpers.rs:1031`).

### 1.6 Cell text and paragraphs (tables, text boxes, captions)
- **Flat address `(sec, ppi, ci, cei, cpi)`:**
  - `insertTextInCell(…, char_offset, text)` (2183) TEXT
  - `deleteTextInCell(…, char_offset, count)` (2339) TEXT
  - `insertTextInCellEx(options_json)` (2321), `deleteTextInCellEx(options_json)` (2366) TEXT
  - `insertTextInCellDeferredPagination(…, char_offset, text)` (2211), `deleteTextInCellDeferredPagination(…, char_offset, count)` (2237), `replaceTextInCellDeferredPagination(…, char_offset, delete_count, text)` (2261): TEXT, but full pagination is postponed (see below)
  - `splitParagraphInCell(…, char_offset, removed_para_meta:Option<String>)` (2387) PARA
  - `mergeParagraphInCell(sec, ppi, ci, cei, cpi)` (2413) PARA
  - `deleteRangeInCell(sec, ppi, ci, cei, start_cell_para_idx, start_char_offset, end_cell_para_idx, end_char_offset)` (8672), `deleteRangeInCellEx(options_json)` (8703) TEXT+PARA
- **Pagination control for the deferred variants** (layout only): `beginDeferredPagination(fragment_budget)` (2287), `stepDeferredPagination(fragment_budget)` (2296), `cancelDeferredPagination()` → bool (2304), `flushDeferredPagination()` (2310).
- **Path address `(sec, ppi, path_json)`:**
  - `insertTextInCellByPath(sec, ppi, path_json, char_offset, text)` (2434) TEXT
  - `replaceTextAtCellCaretByPath(sec, ppi, path_json, offset, count, text)` (2455) TEXT. The offset is a caret (logical) offset.
  - `deleteTextInCellByPath(sec, ppi, path_json, char_offset, count)` (2505) TEXT
  - `deleteRangeInCellByPath(sec, ppi, path_json, start_para, start_offset, end_para, end_offset)` (2526) TEXT+PARA
  - `splitParagraphInCellByPath(sec, ppi, path_json, char_offset, removed_para_meta)` (2550) PARA
  - `mergeParagraphInCellByPath(sec, ppi, path_json)` (2570) PARA

### 1.7 Header, footer and master pages
- STRUCT:
  - `createHeaderFooter(sec, is_header, apply_to:u8)` (2626)
  - `deleteHeaderFooter(sec, is_header, apply_to:u32)` (4050)
  - `createMasterPage(sec, options_json)` (2641)
  - `deleteMasterPage(sec, apply_to:u8)` (2652)
  - `insertFieldInHf(sec:usize, is_header, apply_to:u8, hf_para_idx:usize, char_offset:usize, field_type:u8)` (4015)
  - `applyHfTemplate(sec:usize, is_header, apply_to:u8, template_id:u8)` (4037)
  - `setHeaderFooterPictureProperties(sec, outer_para_idx, outer_control_idx, inner_para_idx, inner_control_idx, props_json)` (5508)
- TEXT:
  - `insertTextInHeaderFooter(hf…, hf_para_idx, char_offset, text)` (2679)
  - `deleteTextInHeaderFooter(hf…, hf_para_idx, char_offset, count)` (2703)
  - `replaceRangeInHeaderFooter(hf…, start_hf_para_idx, start_char_offset, end_hf_para_idx, end_char_offset, replacement_text)` (2790)
- PARA:
  - `splitParagraphInHeaderFooter(hf…, hf_para_idx, char_offset, removed_para_meta)` (2727)
  - `mergeParagraphInHeaderFooter(hf…, hf_para_idx)` (2751)
- FMT:
  - `applyCharFormatInHeaderFooter(hf…, start_hf_para_idx, start_char_offset, end_hf_para_idx, end_char_offset, props_json)` (2862)
  - `applyParaFormatInHf(sec:usize, is_header, apply_to:u8, hf_para_idx:usize, props_json)` (3995)
- STATE (not saved, addressed by page number, and it toggles): `toggleHideHeaderFooter(page_index, is_header)` (4095). It changes the instance-local `hidden_header_footer` set (`header_footer_ops.rs:1106`).

### 1.8 Footnotes and endnotes
- STRUCT:
  - `insertFootnote(sec, para_idx, char_offset)` (6285), `insertFootnoteByPath(sec, ppi, path_json, char_offset)` (6303)
  - `insertEndnote(sec, para_idx, char_offset)` (6322), `insertEndnoteByPath(sec, ppi, path_json, char_offset)` (6340)
  - `deleteFootnote(sec, para_idx, control_idx)` (6471)
- TEXT:
  - `insertTextInFootnote(sec, para_idx, control_idx, fn_para_idx, char_offset, text)` (6487)
  - `deleteTextInFootnote(…, fn_para_idx, char_offset, count)` (6509)
- PARA:
  - `splitParagraphInFootnote(…, fn_para_idx, char_offset, removed_para_meta)` (6531)
  - `mergeParagraphInFootnote(…, fn_para_idx)` (6553)
- FMT:
  - `applyParaFormatInFootnote(sec, para_idx, control_idx, fn_para_idx, props_json)` (6711)
  - `applyEndnoteShape(sec, props_json)` (6366)
  - `applyFootnoteShape(sec, props_json)` (`footnote_shape.rs:18`)

### 1.9 Tables (all STRUCT unless marked)
- **Split and merge tables:** `splitTable(sec, ppi, ci, at_row)` (2890), `mergeTableWithNext(sec, ppi, ci)` (2911).
- **Rows and columns:**
  - `insertTableRow(sec, ppi, ci, row_idx, below:bool)` (2929)
  - `insertTableColumn(…, col_idx, right:bool)` (2951)
  - `deleteTableRow(…, row_idx)` (2973)
  - `deleteTableColumn(…, col_idx)` (2993)
- **Merging and splitting cells:**
  - `mergeTableCells(…, start_row, start_col, end_row, end_col)` (3013), `mergeTableCellsEx(options_json)` (3040)
  - `splitTableCell(…, row, col)` (3058)
  - `splitTableCellInto(…, row, col, n_rows, m_cols, equal_row_height:bool, merge_first:bool)` (3080), `splitTableCellIntoEx(options_json)` (3111)
  - `splitTableCellsInRange(…, start_row, start_col, end_row, end_col, n_rows, m_cols, equal_row_height)` (3131), `splitTableCellsInRangeEx(options_json)` (3164)
  - `transposeTableCellsInPlace(sec, ppi, ci)` (3233)
- **Cell properties:**
  - `setCellProperties(sec, ppi, ci, cei, json)` (4293); the result may carry `borderPaintUndoId` (a HANDLE)
  - `setCellZoneProperties(sec, ppi, ci, start_row, start_col, end_row, end_col, json)` (4316); same
  - `applyCellBorderFillIds(sec, ppi, ci, json)` (4347). This is the undo path; its JSON may contain `borderPaintUndoIds` (HANDLE).
  - `removeBorderFillTails(json {fromLen,dirtyWas})` (4375). Undo path: truncates the DocInfo border-fill list.
- **Sizes and placement:**
  - `resizeTableCells(sec, ppi, ci, json)` (4385)
  - `equalizeTableCellSizes(sec, ppi, ci, start_row:u16, start_col:u16, end_row:u16, end_col:u16, axis:&str)` (4408)
  - `resizeTableCellsByPath(sec, ppi, cell_path_json, json)` (4439)
  - `moveTableOffset(sec, ppi, ci, delta_h:i32, delta_v:i32)` (4810)
  - `setTableProperties(sec, ppi, ci, json)` (4850)
- **Path versions (#9146):**
  - `insertTableRowByPath(sec, ppi, cell_path_json, row_idx, below)` (4468)
  - `insertTableColumnByPath(…, col_idx, right)` (4491)
  - `deleteTableRowByPath(…, row_idx)` (4514)
  - `deleteTableColumnByPath(…, col_idx)` (4535)
  - `mergeTableCellsByPath(…, start_row, start_col, end_row, end_col)` (4557)
  - `splitTableCellByPath(…, row, col)` (4584)
  - `splitTableCellIntoByPath(…, row, col, n_rows, m_cols, equal_row_height, merge_first)` (4608)
  - `splitTableCellsInRangeByPath(…, start_row, start_col, end_row, end_col, n_rows, m_cols, equal_row_height)` (4640)
  - `setCellPropertiesByPath(…, cei, json)` (4673)
  - `setCellZonePropertiesByPath(…, start_row, start_col, end_row, end_col, json)` (4718)
  - `applyCellBorderFillIdsByPath(…, json)` (4747)
  - `setTablePropertiesByPath(…, json)` (4788)
- **Create and delete tables:**
  - `deleteTableControl(sec, ppi, ci)` (4947)
  - `createTable(sec, para_idx, char_offset, row_count, col_count)` (4965), `createTableEx(options_json)` (4988)
  - `createTableInCellByPath(sec, ppi, cell_path_json, char_offset, options_json)` (5049)
- **Formulas:**
  - `evaluateTableFormula(sec, ppi, ci, target_row, target_col, formula, write_result:bool)` (9993) and `evaluateTableFormulaEx(options_json)` (10022): they mutate only when `write_result` is true
  - `setTableCellFormula(sec, ppi, ci, cei, formula, result_format)` (10032)
  - `removeTableCellFormulas(sec, ppi, ci, cei)` (10055)
  - `recalculateTableFormulas(sec, ppi, ci, edited_cell:i32, paginate:bool)` (10076)

### 1.10 Pictures, shapes, equations, charts, inline objects (STRUCT unless marked)
- **Pictures:**
  - `insertPicture(sec, para_idx, char_offset, cell_path_json, image_data:&[u8], width, height, natural_width_px, natural_height_px, extension:&str, description:&str, paper_offset_x_hu:Option<i32>, paper_offset_y_hu:Option<i32>)` (5113)
  - `insertPictureInCell(same, offset_x_hu/offset_y_hu:Option<i32>)` (5161)
  - `insertPictureEx(options_json, image_data)` (5243)
  - `relocateFloatingPicture(src_section, src_para, src_cell_path_json, src_control, dst_section, dst_para, dst_char_offset, dst_cell_path_json, horz_offset:i32, vert_offset:i32)` (5200)
  - `assignPictureImage(sec, ppi, cell_path_json, control_idx, image_data, natural_width_px, natural_height_px, extension)` (5298)
  - `injectExternalImage(basename, data:&[u8], display_path)` → u32 (5369), `injectExternalImageByKey(key, data, display_path)` → u32 (5428)
  - `setPictureProperties(sec, ppi, ci, props_json)` (5490), `deletePictureControl(sec, ppi, ci)` (5532)
- **Objects inside cells:**
  - `deleteCellPictureControlByPath(sec, ppi, cell_path_json, inner_control_idx)` (5548)
  - `deleteCellShapeControlByPath(sec:usize, ppi:usize, cell_path_json, inner_control_idx:usize)` (5566)
  - `deleteCellTableControlByPath(sec, ppi, cell_path_json, inner_control_idx)` (5587)
  - `setCellShapePropertiesByPath(sec, ppi, cell_path_json, inner_control_idx, props_json)` (5707), `setCellPicturePropertiesByPath(…)` (5727)
- **Charts:** `setChartData(sec, ppi, ci, edits_json)` (5642), `setChartDataByIndex(index, edits_json)` (5660). The index comes from document order in `listCharts`.
- **Equations:**
  - `deleteEquationControl(sec, ppi, ci)` (5751)
  - `setEquationProperties(sec, ppi, ci, cell_idx:i32, cell_para_idx:i32, props_json)` (5801)
  - `setNoteEquationProperties(kind:&str, sec, ppi, note_control_idx, note_para_idx, inner_control_idx, props_json)` (5855), `setNoteEquationPropertiesEx(options_json)` (5882)
  - `insertEquation(sec, para_idx, char_offset, script, font_size, color)` (6377)
  - `promoteOleEquation(sec, para_idx, control_idx)` (6399)
- **Shapes:**
  - `createShapeControl(json)` (5946)
  - `setShapeProperties(sec, ppi, ci, props_json)` (6030), `deleteShapeControl(sec, ppi, ci)` (6050)
  - `changeShapeZOrder(sec, ppi, ci, operation)` (6070), `applyShapeZOrderPairs(sec, pairs_json)` (6090)
  - `groupShapes(json)` (6103), `ungroupShape(sec, para_idx, control_idx)` (6163)
  - `moveLineEndpoint(sec, para, ci, sx, sy, ex, ey: i32)` (6179), `moveLineEndpointByPath(sec, parent_para, cell_path_json, ci, sx, sy, ex, ey)` (6197), `moveLineEndpointEx(options_json)` (6225)
  - `moveConnectorMidpoint(sec, para, ci, dx:i32, dy:i32)` (6242), `moveConnectorMidpointByPath(sec, parent_para, cell_path_json, ci, dx, dy)` (6257)
  - `updateConnectorsInSection(sec)` (6279)
- **Inline objects and control codes:**
  - `moveInlineControl(source_json, destination_json)` (7956)
  - `eraseControlCodes(kinds_json, indices_json)` (7873)

### 1.11 Fields, forms, memos, hyperlinks, bookmarks, ruby and character overlap
- **Field text** (TEXT): `setFieldValue(field_id, value)` (6843), `setFieldValueByName(name, value)` (6852). Field ids are derived from the document, not handles.
- **Insert click-here fields** (STRUCT):
  - `insertClickHereField(sec, para, char_offset, guide, memo, name, editable:bool)` (6863), `insertClickHereFieldEx(options_json)` (6890)
  - `insertClickHereFieldInCell(sec, ppi, ci, cei, cpi, char_offset, is_textbox:bool, guide, memo, name, editable)` (6906), `insertClickHereFieldInCellEx(options_json)` (6941)
  - `insertClickHereFieldByPath(sec, ppi, path_json, char_offset, guide, memo, name, editable)` (6964), `insertClickHereFieldByPathEx(options_json)` (6994)
- **Edit and remove fields** (STRUCT):
  - `removeFieldAt(sec, para, char_offset)` → String (7416)
  - `removeFieldAtInCell(sec, ppi, ci, cei, cpi, char_offset, is_textbox)` → String (7437), `removeFieldAtInCellEx(options_json)` (7469)
  - `updateClickHereProps(field_id, guide, memo, name, editable)` → String (7672)
  - `renameField(oldname, newname)` → String (8319)
- **Forms** (STRUCT):
  - `setFormValue(sec, para, ci, value_json)` (7149)
  - `setFormValueInCell(sec, table_para, table_ci, cell_idx, cell_para, form_ci, value_json)` (7171), `setFormValueInCellEx(options_json)` (7200)
  - `applyFormActionUpdates(updates_json)` → Result<()> (`form_action.rs:19`)
- **Memos** (STRUCT; `insert*` stamps the wall-clock time):
  - `insertMemo(sec, para_idx, start_char_idx, end_char_idx, json{author,text})` (7030)
  - `insertMemoByPath(sec, para_idx, path_json, start_char_idx, end_char_idx, json)` (7053)
  - `insertMemoReply(parent_id, json)` (7095)
  - `setMemoText(id, text)` (7076), `removeMemo(id)` (7084)
  - `setMemoShape(sec:i32, json)` (7114)
- **Hyperlinks** (STRUCT; `hyperlink.rs`):
  - `insertHyperlinkEx(options_json{target,start,end,uri|bookmark})` → u32 (81)
  - `updateHyperlinkEx({target,fieldId,uri|bookmark})` → bool (96)
  - `replaceHyperlinkTextEx({target,fieldId,text})` → bool (111)
  - `removeHyperlinkEx({target,fieldId,restoreFormatting?})` (119)
- **Ruby and character overlap** (STRUCT):
  - `insertRuby(sec, para, char_offset, json)` (11391), `insertCharOverlap(sec, para, char_offset, json)` (11406)
  - `setComposeControl(sec, para, ctrl_idx, json)` (11433), `deleteComposeControl(sec, para, ctrl_idx, keep_main_text:bool)` (11447)
  - `insertRubyByPath(sec, parent_para, path_json, char_offset, json)` (11466), `insertCharOverlapByPath` (11486), `setComposeControlByPath(…, ctrl_idx, json)` (11521), `deleteComposeControlByPath(…, ctrl_idx, keep_main_text)` (11541)
  - `insertRubyInFootnote(sec, para, control_idx, fn_para, char_offset, json)` (11561), `insertCharOverlapInFootnote` (11581), `setComposeControlInFootnote(…, fn_para, ctrl_idx, json)` (11619), `deleteComposeControlInFootnote(…, ctrl_idx, keep_main_text)` (11639)
- **Bookmarks** (STRUCT):
  - `addBookmark(sec, para, char_offset, name)` (11659), `deleteBookmark(sec, para, ctrl_idx)` (11673), `renameBookmark(sec, para, ctrl_idx, new_name)` (11686)
  - `addBookmarkAt(place_json, char_offset, name)` (11701), `addBlockBookmark(place_json, start, end_para, end, name)` (11718), `renameBookmarkAt(place_json, ctrl_idx, new_name)` (11739), `deleteBookmarkAt(place_json, ctrl_idx)` (11756)
- **Active field** (STATE: changes how later text inserts land; see §5):
  - `setActiveField(sec, para, char_offset)` → bool (7496)
  - `setActiveFieldInCell(sec, ppi, ci, cei, cpi, char_offset, is_textbox)` → bool (7512), `setActiveFieldInCellEx(options_json)` (7538)
  - `setActiveFieldByPath(sec, ppi, path_json, char_offset)` → bool (7579)
  - `setActiveFieldAt(place_json, control_idx)` → Result<bool> (3542)
  - `clearActiveField()` (7599)

### 1.12 Formatting, styles, numbering, DocInfo fonts (FMT)
- **Character formatting:**
  - `applyCharFormat(sec:usize, para:usize, start_offset:usize, end_offset:usize, props_json)` (10113)
  - `setCharShapeRuns(sec:usize, para:usize, start:usize, end:usize, runs_json)` (10140)
  - `setCharShapeRunsInCellByPath(sec:usize, para:usize, path_json, start, end, runs_json)` (10167)
  - `setCharShapeId(sec:usize, para:usize, start_offset, end_offset, char_shape_id:u32)` (10183)
  - `applyCharFormatInCell(sec, ppi, ci, cei, cpi, start_offset, end_offset: all usize, props_json)` (10197), `applyCharFormatInCellEx(options_json{secIdx,…,startOffset,endOffset,props})` (10227)
  - `applyCharFormatInCellByPath(sec:u32, ppi:u32, path_json, start_offset:u32, end_offset:u32, props_json)` (10249)
  - `setCharShapeIdInCellByPath(sec, ppi, path_json, start_offset, end_offset, char_shape_id)` (10290), `setCharShapeIdInCell(usize×7, char_shape_id:u32)` (10313), `setCharShapeIdInCellEx(options_json)` (10342)
- **Paragraph formatting:**
  - `applyParaFormat(sec:usize, para:usize, props_json)` (10503), `setParaShapeId(sec:usize, para:usize, para_shape_id:u16)` (10515)
  - `applyParaFormatInCell(usize×5, props_json)` (10527), `applyParaFormatInCellByPath(sec, ppi, path_json, props_json)` (10564)
  - `setCellParaShapeIdByPath(sec, ppi, path_json, para_shape_id:u16)` (10582), `setCellParaShapeId(usize×5, para_shape_id:u16)` (10601)
- **Styles:**
  - `applyStyle(sec, para_idx, style_id)` (9954), `applyCellStyle(sec, ppi, ci, cei, cpi, style_id)` (9967)
  - `updateStyle(style_id, json)` → bool (9249), `updateStyleShapes(style_id, char_mods_json, para_mods_json)` → bool (9279)
  - `createStyle(json)` → i32 (9462), `deleteStyle(style_id)` → bool (9528)
- **Numbering and bullets:**
  - `ensureDefaultNumbering()` → u16 (9682), `createNumbering(json)` → u16 (9750)
  - `setNumberingCharShape(numbering_id:u16, level:u32, json:Option<String>)` → Result<u32> (9818), `setNumbering(numbering_id:u16, json)` → Result<u16> (9837)
  - `createBullet(json, image_data:Option<Vec<u8>>, extension:Option<String>)` → Result<u16> (9851), `ensureDefaultBullet(bullet_char_str)` → u16 (9871)
- **DocInfo fonts:** `findOrCreateFontId(name)` → i32 (10100), `findOrCreateFontIdForLang(lang:u32, name)` → i32 (10106).

These append to DocInfo tables. The returned ids are deterministic only if every instance applies the same DocInfo-changing operations in the same order.

### 1.13 Section and page setup (STRUCT)
- `setPageDef(sec, json)` (1904), `setSectionDef(sec, json)` (1921), `setSectionDefAll(json)` (1928)
- `setPageBorderFill(sec, json)` (1941)
- `setColumnDef(sec, column_count, column_type, same_width, spacing_hu:i32)` (3355)
- `setPageHide(sec, para, hide_header, hide_footer, hide_master, hide_border, hide_fill, hide_page_num: bool)` (10361), `setPageHideEx(options_json)` (10390)
- `setPageHideOnPage(page, para, cell_path_json, char_offset, 6×bool)` (10417); addressed by page number
- `setPageNumberPosition(sec, position:u32, format:u32, dash:bool)` (10465)
- `setDocumentSummary(json)` (7830)
- `convertToEditable()` (8967)
- `reflowLinesegs()` → usize (8959). This rewrites stored line layout data, so its result depends on the font/DPI environment.
- `setCaretPosition(sec, para_idx, char_offset)` → () (4183). Writes the caret position saved in DocProperties. It is per-user, so you probably should not replicate it.

### 1.14 HwpCtrl-compatible API (addressed by `list_id`; positions in UTF-16 code units)
- TEXT: `insertTextAtCursor(list_id, para_in_list, pos, text)` (8165), `deleteAtCursor(list_id, para_in_list, start_pos, end_pos)` (7796)
- PARA: `splitParaAtCursor(list_id, para_in_list, pos)` (8153), `breakAtCursor(list_id, para_in_list, pos, kind)` (7943)
- FMT: `applyCharFormatAtCursor(list_id, para_in_list, start_pos, end_pos, props_json)` (7774), `applyParaFormatAtCursor(list_id, para_in_list, props_json)` (8202)
- STRUCT, tables: `tableEditAtCursor(list_id, op)` (7817), `tableMergeAtCursor(list_id, end_row, end_col)` (8178), `clearTableCellsAtCursor(list_id, end_row, end_col)` (8190)
- STRUCT, controls:
  - `deleteControlAt(list_id, para_in_list, control_index)` (7891)
  - `insertAutoNumberAtCursor(list_id, para_in_list, pos, kind)` (7904)
  - `insertClickHereFieldAtCursor(list_id, para_in_list, pos, guide, memo, name, editable)` (8267)
- STRUCT, body-list controls (parameters are body-list para and control index):
  - `moveControlAt(para_in_list, control_index, dx:i32, dy:i32)` (7973)
  - `setControlZOrderAt(…, mode)` (7988)
  - `setControlFlipAt(…, vertical, org_state)` (8000)
  - `setTextBoxAt(…, attach)` (8048), `setTextBoxAtByPath(sec, ppi, cell_path_json, inner_control_idx, attach)` (8060)
  - `attachCaptionAt` (8080), `detachCaptionAt` (8091)
  - `resizeControlAt(…, d_width:i32, d_height:i32)` (8102)
  - `setControlLock(…, locked)` (8122)

### 1.15 Template automation
- `importParagraphBlock(source:&HwpDocument, options_json)` → S (`template_automation.rs:10`). STRUCT + HANDLE: it takes a second WASM `HwpDocument` object.
- `applyTemplateOperation(options_json)` → S (`template_automation.rs:22`). STRUCT; with `dryRun` it changes nothing.

### 1.16 Environment, view and pagination switches (not document content)
- **ENV:**
  - Fonts: `registerExactFontSource` (926), `registerHftOutlineFont*` (964/977/1020), `registerTextFontGlyphCoverage` (1055), `registerMetafileFont`/`clearMetafileFonts` (1073/1084), `prepareNativeOtfFonts*` (1121/1202), `registerNativePuaFont*` (1210/1223), `registerLiteralFigureSpaceFont*` (1239/1252), `clearNativePuaFonts` (1268), `set/clearExactFontInstance` (1275/1283), `clearTextFontFamily`/`clearTextFontOutline` (1006/1013)
  - `setFontEnvironment(json:Option<String>)` (1768), `setPrintJobContext` (1781)
  - `setDpi(f64)` (1998), `setFallbackFont` (2019), `setFileName` (2004)
  - `host_font_environment.rs`: `registerPrintFontPrimary`/`clearPrintFontPrimary`/`setObservedFontFallbacks`
  - `canvas_metrics.rs`: `collectCanvasMetricRequests(document:u32, fonts:u32)`, `registerCanvasMetricReplies(document, fonts, revision:f64, json)`, `selectCanvasMetrics(bool)`
  - `layout_generation.rs`: `setHangul2024Compat` (re-lays out everything), `setPrintBmpFullColor`, `setPrintPngRgb555`, `setPrintPngFullColor`
  - `set_respect_vpos_reset`
- **VIEW:** `setShowParagraphMarks`, `setAnnotateMetricFont`, `setShowControlCodes`, `setShowTransparentBorders`, `setShowPictures`, `setDimMasterPages`, `setClipEnabled`, `set_debug_overlay` (1290–1378), plus the matching getters.
- **Pagination:** `beginBatch()` / `endBatch()` → S of events (8973/8979), and the deferred-pagination methods in §1.6.

### 1.17 READ (complete name list; arguments in brackets)
- **Rendering and layout:**
  - `pageCount`, `renderPageSvg[page]`, `renderPageSvgWithProfile[page, profile]`, `renderPageHtml`, `renderPageCanvas`, `renderPageCanvasLegacy`
  - `renderPageToCanvas[page, HtmlCanvasElement, scale]`, `renderPageToCanvasFiltered[+layer_kind]`, `renderPageToCanvasFilteredWithProfile`, `renderPageToCanvasStrictOutlineWithProfile`, `renderPagePatchToCanvasFilteredWithProfile[…x, y, w, h]`, `renderPageToCanvasLegacy`
  - `getHeaderFooterEditPreviewLayerTree[page, sec, is_header, apply_to]`, `renderHeaderFooterEditPreviewToCanvas`
  - `getPageRenderTree`, `getPageLayerTree`, `getPageLayerTreeWithProfile[page, profile, omitImg?, omitFont?]`
  - `getCanvasKitReplayPlan[page, mode]`, `getCanvasKitReplayPlanWithProfile`, `getCanvasKitDocumentPreflight[mode, profile]`, `getFontDecisionTrace[page, options_json]`
  - `getPageOverlayImages`, `getPageSourceImageKeys`, `getPageFlowImageOps`, `getSourceImageBytes[key]`, `getSourceFontBytes[key]`
  - `getPageInfo`, `getPageTextLayout`, `getPageControlLayout`
  - 19 `getPageLayerTree*V2*`/`Value*` variants (`layer_export.rs:185-386`), `getCanvasPageLayerTree`, `canvasMetricsActive`
  - Font queries: `getMetafileFontRequests`, `getPagePaintFontRequests[page]`, `getTextShadowFontRequests`, `getNativePuaFontRequests`, `getNativeOtfFontRequests`, `getHftOutlineFontContext`, `ordinaryTextFontProgram`, `getDocumentFontSelectionPlan`, `buildFontEnvironmentFromAvailablePrograms[json]`, `fontMissingText`, `fontMissingTextWithSpaces`, `fontSupportsText`, `getFontSymbolUnicodeRange`, `getDeclaredFontFallbackRequests`
  - `getDpi`, `getFallbackFont`, show/flag getters, `measureWidthDiagnostic[sec, para]`
- **Document and structure:**
  - `getDocumentInfo`, `getPageDef[sec]`, `getSectionDef[sec]`, `getPageBorderFill[sec]`, `getColumnDef[sec]`
  - `getSectionCount`, `getParagraphCount`, `getParagraphLength`, `getLogicalLength`, `logicalToTextOffset`, `textToLogicalOffset`
  - `getTextBoxControlIndex`, `findNextEditableControl[sec, para, ctrl_idx:i32, delta:i32]`, `findNearestControlBackward/Forward[sec, para, off]`, `findNearestControlAt[place_json, off, from_control:i32, forward]`, `getFieldInfoForControlAt[place_json, ci, off]`
  - `getControlTextPositions[sec, para]`, `navigateNextEditable[sec, para, off, delta, context_json]`
  - `getTextRange`, `getCellParagraphCount`, `getCellParagraphLength`, `getCellParagraphCountByPath`, `getCellParagraphLengthByPath`, `getCellTextDirection`, `getTextInCell`, `getTextInCellEx`, `getTextInCellByPath`, `getTextAtCellCaretByPath`
  - `getStructure[mode]`, `getOutlineNavigation`, `getBookmarks`, `isEmptyDocument`
- **Cursor, hit testing, selection:**
  - `getCursorRect`, `getCursorRectOnLine`, `getCursorRectInCell`, `getCursorRectByPath`, `getCursorRectByPathNear`
  - `hitTest[page, x, y]`, `hitTestHeaderFooter`, `hitTestInHeaderFooter`, `hitTestInHeaderFooterTarget`, `hitTestFootnote`, `hitTestInFootnote`, `hitTestBodyFootnoteMarker`
  - `getLineInfo`, `getLineInfoInCell`, `moveVertical`, `moveVerticalEx`, `moveVerticalByPath`
  - `getSelectionRects*` (6 variants), `getCaretPosition`, `getPositionOfPage`, `getPageOfPosition`
- **Header/footer:**
  - `getHeaderFooter`, `getHeaderFooterParaInfo`, `getCharPropertiesInHeaderFooter`, `getParaPropertiesInHf`
  - `getCursorRectInHeaderFooter`, `getSelectionRectsInHeaderFooter`, `getHeaderFooterEditTarget`, `getHeaderFooterPreviewPage`
  - `getHeaderFooterList`, `navigateHeaderFooterByPage`, `getMasterPages`, `getMasterPageEditTarget`, `getHeaderFooterPictureProperties`
- **Tables:**
  - `getTableDimensions`, `getCellInfo`, `getCellProperties`, `getCellOwnProperties`, `getCellPropertiesByPath`, `getCellOwnPropertiesByPath`
  - `getTableProperties`, `getTablePropertiesByPath`, `getTableCellBboxes`, `getTableBBox`, `getTableBBoxAtPage`, `getTableCellBboxesAtPage`
  - `getTableDimensionsByPath`, `getCellInfoByPath`, `getTableCellBboxesByPath`, `getShapeBBox`
- **Objects:**
  - `getPictureProperties`, `getExternalImageReferences`, `getExternalImageBasenames`, `listCharts`, `getChartData`, `getChartDataByIndex`
  - `getCellShapePropertiesByPath`, `getCellPicturePropertiesByPath`, `getEquationProperties`, `getNoteEquationProperties`, `renderEquationPreview`, `getShapeProperties`
- **Notes:**
  - `getEndnoteShape`, `getFootnoteShape`, `getFootnoteInfo`, `getFootnoteInfoByPath`, `getFootnoteAtCursor`, `pageHasFootnoteFootholds`
  - `getPageFootnoteInfo`, `getCursorRectInFootnote`, `getNoteEditInfo`, `getCursorRectInNote`, `getCursorRectInNoteByPath`, `getEndnoteSourceAt`, `getParaPropertiesInFootnote`, `getSelectionRectsInFootnote`
- **Fields and forms:**
  - `getFieldList`, `getFieldValue`, `getFieldValueByName`, `getMemoList`, `getMemoShape`
  - `getFormObjectAt`, `getFormValue`, `getFormObjectInfo`, `getFormActionContext`
  - `searchText[query, from_sec, from_para, from_char, forward, case_sensitive, include_cells?]`, `searchAllText`
  - `getFieldInfoAt`, `getFieldInfoAtInCell`, `getFieldInfoAtInCellEx`, `getFieldInfoAtByPath`, `getClickHereProps`, `getCurFieldState`
  - `getHyperlinkContext`, static `classifyHyperlinkDestination`, `getComposeControl*` (3 variants)
- **Formatting:**
  - `getCharPropertiesAt`, `getCellCharPropertiesAt`, `getParaPropertiesAt`, `getCellParaPropertiesAt`
  - `getStyleList`, `getStyleDetail`, `getNumberingList`, `getBulletList`, `getStyleAt`, `getCellStyleAt`
  - `getCharShapeRuns`, `getCellParaPropertiesAtByPath`, `getPageHidesOnPage`, `getPageHide`, `getPageNumberPosition`
  - `getCharShapeRunsInCellByPath` (10153) and `getCellCharPropertiesAtByPath` (10271) are **`&mut self` getters** (see §5)
- **HwpCtrl-style:**
  - `getDocumentSummary`, `getBinDataList`, `getLicenseMark`, `getObjectCount`, `getControls`, `getControlCodes[kinds_json]`
  - `getTextFileText`, `getTextFileUnicode`, `getScanItems`, `getSectionStarts`, `getPageText[page]`, `getObjectCycle`, `getCharIndexAtStreamPos`, `getPageCaretStarts`
  - `getCellShapeSet[list_id]`, `getObjects`, `getWordEnd`, `getWordStarts`, `getLineStarts`, `getCaretStops`, `getParaBounds`, `getCharShapeSet`, `getParaShapeSet`, `getCursorModel`, `getStoredCaret`
- **Other:** `getEventLog` (8985), `getValidationWarnings`, `snapshotCapacity`, `getRenderCodeRevision` (dev feature only).

### 1.18 Other exported classes and functions
- `HwpViewer` (11271–11358): its constructor takes the `HwpDocument` **by value**, so the original object can't be used afterwards. Methods: `updateViewport`, `setZoom`, `visiblePages`, `pendingTaskCount`, `pageCount`, `renderPageSvg`, `setAnnotateMetricFont`, `renderPageSvgWithProfile`, `renderPageHtml`.
- `PdfImportRequest` and `PdfEditorReopen` (`wasm_api/pdf_request.rs`, pdf-import feature only).
- Free functions: `extractThumbnail(data)` (11776) and the print/raster helpers in `bitmap_raster.rs`, `print_image_sampling.rs` and `static_svg_raster.rs`.

## 2. Cell-path argument formats
**Format A: the "cell path JSON".** Used by every `path_json`/`cell_path_json` argument, and by the `"path"` string field inside some `*Ex` options.
- Shape: `[{"controlIndex":N,"cellIndex":N,"cellParaIndex":N}, ...]`.
- It is parsed by a hand-written scanner (`document_core/queries/cursor_nav.rs:655-730`, `helpers.rs:933-958`). Only those three keys are read, other keys are ignored, values must be non-negative integers, and `"[]"` means an empty path.
- Walking the path:
  - Start at body paragraph `sections[sec].paragraphs[parentParaIdx]`.
  - Each step picks `para.controls[controlIndex]` from the current paragraph. This is the raw controls array, which also contains SectionDef/ColumnDef/field-begin controls and so on.
  - It then picks the container: for a table, `cells[cellIndex]` in stored row-major order; `cellIndex` 65534 means the table caption (`TABLE_CAPTION_CELL_SENTINEL`, `document_core/mod.rs:91`).
  - For a shape, `cellIndex` is the text-box ordinal inside a group (0 for a standalone shape) (`model/shape.rs:653`). It must be 0 for a picture caption or a header/footer control.
  - Finally it takes paragraph `cellParaIndex`, and the next step starts from that paragraph (`resolve_paragraph_by_path`, `cursor_nav.rs:864-950`).
- **Relation to the flat address.** A depth-1 path `[{"controlIndex":c,"cellIndex":k,"cellParaIndex":p}]` is the same as flat `(sec, parentParaIdx, controlIdx=c, cellIdx=k, cellParaIdx=p)`. Flat calls reach the same containers: tables, the 65534 captions, text boxes by ordinal, picture captions (`text_editing.rs:2975-3060`, `6158-6195`). `parentParaIdx` is always a top-level body paragraph.
- **Nested example:** body paragraph 3 → control 1 (outer table) → cell 2, paragraph 0 → control 0 (inner table) → cell 5, paragraph 1. With `sec=0, ppi=3`, the path is `[{"controlIndex":1,"cellIndex":2,"cellParaIndex":0},{"controlIndex":0,"cellIndex":5,"cellParaIndex":1}]`.
- **Two parse modes:**
  - `parse_cell_path` (all three keys required at every step) is used by the paragraph-targeting APIs.
  - `parse_table_path` (`cursor_nav.rs:668`) needs only `controlIndex` on the **last** step; `cellIndex`/`cellParaIndex` there are optional and ignored. It is used by `getTableDimensionsByPath` (doc comment with this example: 8389-8403), `getTableCellBboxesByPath`, and the #9146 group (insert/delete Row/Column ByPath, `mergeTableCellsByPath`, `splitTableCell*ByPath`, `setCellPropertiesByPath`, `setCellZonePropertiesByPath`, `applyCellBorderFillIdsByPath`, `get/setTablePropertiesByPath`, `getCellOwnPropertiesByPath`).
  - `parse_cell_path_arg` (141) treats `""` or `"[]"` as the body. Used by `copyControl`, `exportControlHtml`, `getControlImageData/Mime`, `getCellPropertiesByPath`, `resizeTableCellsByPath`. `insertPicture`/`insertPictureInCell` also accept `""`/`"[]"`.
- **Counting paragraphs in a container:** `getCellParagraphCountByPath` still requires all three keys, but ignores the last step's `cellParaIndex` (`resolve_container_para_count_by_path`, `cursor_nav.rs:978`).

**Format B: tuple arrays inside serde objects.** Here `cellPath` is `[[controlIndex, cellIndex, cellParaIndex], ...]`.
- `place_json` = `{"section":N,"para":N,"cellPath":[[c,k,p],…]?,"headerFooter":{"isHeader":bool,"applyTo":u8}?}`. Unknown keys are rejected (`deny_unknown_fields`; `queries/bookmark_query.rs:16-39`). Used by `findNearestControlAt`, `getFieldInfoForControlAt`, `setActiveFieldAt` and the `*BookmarkAt` methods.
- Hyperlink `target` = `{"section","para","cellPath"}`, all required (`document_core/hyperlink.rs:18`).
- `moveInlineControl` takes `{owner:{kind:"body"|"headerFooter"|"note", sectionIndex, paragraphIndex, …, cellPath:[[…]]}, controlIndex}`; the destination uses `charOffset` (`document_core/inline_control.rs:17-62`).

**Format C: `capturePictureTransform`.** `{sec, ppi, ci, cellPath:[{controlIndex|controlIdx, cellIndex|cellIdx, cellParaIndex|cellParaIdx}], headerFooter?:{kind, outerParaIdx, outerControlIdx}}` (`commands/picture_transform_journal.rs:11-38`).

**Format D: `*Ex` options objects** (`CellEditOptions`, 503-571).
- Flat keys: `sectionIdx, parentParaIdx, controlIdx, cellIdx, cellParaIdx, charOffset` (optional, defaults to 0), `count, text, html, isTextbox, startCellParaIdx, startCharOffset, endCellParaIdx, endCharOffset, startRow, startCol, endRow, endCol, nRows, mCols, row, col, equalRowHeight, mergeFirst, guide, memo, name, editable, path, endPageHint`.
- A missing or invalid index throws; it is never silently treated as 0.
- `applyCharFormatInCellEx` and `setCharShapeIdInCellEx` use `secIdx/startOffset/endOffset` (+ `props`) instead.

**Format E: HwpCtrl list coordinates** (`queries/field_query.rs:57-90`).
- `list_id` 0 is the body. In that list `para_in_list` counts body paragraphs **across all sections**.
- Cell and text-box lists are numbered from 2, depth-first in document order (a cell gets its number before its contents are numbered).
- `pos` is in UTF-16 code units, and each extended control counts as 8 units.

## 3. Queries, offset units, stable ids
- **Paragraph counts.** Section: `getParagraphCount(sec)` (3434). Cell: `getCellParagraphCount(sec, ppi, ci, cei)` (3642) or `getCellParagraphCountByPath(sec, ppi, path_json)` (3685). Section count: `getSectionCount` (3428).
- **Length and text.**
  - Body: `getParagraphLength(sec, para)` (3442) = `text.chars().count()`.
  - Cell: `getCellParagraphLength(sec, ppi, ci, cei, cpi)` (3661) and `getCellParagraphLengthByPath` (3707).
  - Text: `getTextRange(sec, para, off, count)` (3624), `getTextInCell(…, off, count)` (3751), `getTextInCellByPath` (2587).
  - `count` is clamped to the end of the paragraph. Pass the real length rather than a huge number, because `off+count` is a 32-bit usize on wasm32.
  - There is no single "get whole paragraph text" call.
- **Offset units (main text axis).** `char_offset` indexes Rust `char`s (Unicode scalar values) of `Paragraph.text` (`model/paragraph.rs:57-60`, `insert_text_at`/`delete_text_range` 1768/2268).
  - It is **not UTF-16**: a non-BMP character is 1 here but 2 in JS `.length` (surrogate pairs are combined when parsing, `parser/body_text.rs:~865`).
  - Extended controls (tables, shapes, pictures, equations, field begin/end, footnotes, …) **do not take a position** in this axis.
  - Tab `\t`, line break `\n` and the auto-number placeholder `' '` do occupy one char (`parser/body_text.rs:715-818`).
  - `Paragraph.char_offsets[i]` maps each char to its raw UTF-16 stream position, where controls take 8 units.
- **Other offset axes:**
  - **Logical:** characters plus each inline control counts as 1 (`helpers.rs:35-80`; `model/paragraph.rs:4054`). Used by `*Logical` methods, `pasteHtml` (despite the parameter name), `splitSection`, `replaceTextAtCellCaretByPath`/`getTextAtCellCaretByPath`, and `moveInlineControl` carets.
  - **HwpCtrl `pos`:** UTF-16 code units with 8 per control.
  - Converters (body only): `getLogicalLength`, `logicalToTextOffset`, `textToLogicalOffset` (2086–2121).
- **Controls in a paragraph.** There is no `getControlCount`.
  - `getControlTextPositions(sec, para)` (3557) returns a JSON array with **one entry per `controls[]` element**. Its length is the control count, and each value is the control's anchor position on the char axis (`model/paragraph.rs:3860`). Body paragraphs only.
  - To find the control at or before offset X, pick indices whose position ≤ X. Non-inline controls (SectionDef/ColumnDef) also have entries, usually at position 0.
  - Inside cells you need `findNearestControlAt(place_json, off, from_control, forward)` (3508), `findNearestControlBackward/Forward` (body), or the HwpCtrl list queries `getCaretStops`/`getParaBounds`/`getControls`.
- **Stable paragraph ids: not in v0.9.2.** `getParagraphStableId`, `ensureParagraphStableIds` and `debugDumpStableIds` exist nowhere in `src/` and not in the committed d.ts. `Paragraph` has no id field.
  - `rhwp-studio/src/core/wasm-bridge.ts:1712-1741` only checks whether they exist and otherwise returns `''` / does nothing.
  - There is no reverse lookup.
  - The HWP paragraph-header instance id kept in `raw_header_extra` is not a usable identity: HTML import sets it to 0x80000000 and splitting a paragraph does not keep it (UNSURE whether anything else maintains it).

## 4. Loading, export, snapshots, digest
- **Create:** constructor `new HwpDocument(bytes)`, `openWithPassword(bytes, pw)`, `createEmpty()`, `importPdf(…)`, and the instance method `createBlankDocument()`.
- **Export:** `exportHwp`, `exportHwpx`, `exportHml`, the `…WithReport` variants (return `DocumentExport`), and the `…WithPassword` variants.
  - HWP (CFB) uses a fixed FILETIME (`serializer/mini_cfb.rs:775`).
  - HWPX ZIP entries use a fixed mtime and host OS (`serializer/hwpx/writer.rs:51-72`).
- **Snapshots:** `saveSnapshot`/`restoreSnapshot`/`discardSnapshot` keep in-memory clones only, with ids that exist only in that instance. Nothing serializes a snapshot except export → `new HwpDocument(bytes)`.
- **No hash or digest API exists.** Possible content dumps:
  - `getTextFileUnicode()` (7923): all text as a JSON string
  - `getScanItems()` (7929): text plus list enter/exit structure
  - `getStructure(mode)`, `getControls()`, `getObjects()`, `getFieldList()`, `getStyleList()`
  - per-paragraph `getCharShapeRuns(sec, para, 0, len)` / `getParaPropertiesAt`
  - `getEventLog()` (8985) is only a coarse event list (`model/event.rs`). It is cleared by `beginBatch`/`endBatch`, so it is not a digest.
- **Hashing export bytes is environment-dependent.** Edits re-run line breaking and write the result into `Paragraph.line_segs` (`renderer/composer/line_breaking.rs:6616`, using `styles` and `dpi`). Those line_segs are serialized. So `exportHwp`/`exportHwpx` bytes can differ between clients whose DPI, fonts, canvas metrics, `setHangul2024Compat` or `set_respect_vpos_reset` settings differ. I inferred this from the code and did not test it. A text/structure digest is safer than hashing export bytes.

## 5. Things that will not replay the same way on another instance
1. **Wall-clock time.** `insertMemo`, `insertMemoByPath` and `insertMemoReply` stamp `Utc::now()` into the memo command (`model/memo_time.rs:8`, `queries/memo_query.rs:1893`). The memo date in exported HWPX is then formatted in the **local timezone** (`memo_time.rs:28-32`). Replaying these gives each client a different timestamp.
2. **Per-instance counters.**
   - The undo journal ids in §1.3, including `borderPaintUndoId` returned by `setCellProperties`/`setCellZoneProperties` and consumed by `applyCellBorderFillIds*`.
   - `paste_cascade_count` (`document_core/mod.rs:275`, `commands/clipboard.rs:1524-1534`) shifts where repeated `pasteControl` calls put floating objects.
   - Field ids, memo ids, object instance ids and style/numbering/font ids are **derived from the document** (max+1 or smallest unused: `field_query.rs:2347`, `model/identity.rs:40`). They are deterministic as long as the documents match.
3. **Instance-local state that changes later mutations.**
   - The internal clipboards (§1.4).
   - The **active field**: `insertText` and the other text inserts call `active_field_control`, which decides whether text goes inside or outside a click-here field at its boundary (`commands/text_editing.rs:1195-1235`). Replicate the `setActiveField*` calls or the active-field context along with each edit.
   - `toggleHideHeaderFooter` (not saved, toggles), and `batch_mode`.
4. **Layout-dependent addressing.** Page-numbered mutators (`setPageHideOnPage`, `toggleHideHeaderFooter`) and anything resolved through `hitTest*` or `getPositionOfPage` depend on local pagination, which depends on the ENV settings in §1.16.
5. **Getters that mutate.** `getCharShapeRunsInCellByPath` and `getCellCharPropertiesAtByPath` take `&mut self` and go through `get_cell_paragraph_mut_by_path`. That calls `materialize_managed_cell_metrics_for_edit` (`commands/document.rs:2926`), which uses `dpi`/`styles`. UNSURE whether that can change exported bytes.
6. **Password exports.** Encryption is in the external crate `rhwp_password_crypto` (`src/lib.rs:28`), which isn't in the checkout. Random salt/IV is probable but UNSURE.
7. **Not checked.** Rust std `HashMap` iteration order on wasm32 (per-instance key counter) could affect any output that iterates a HashMap without sorting.
8. **Search-based edits.** `replaceOne`/`replaceAll` are deterministic on identical documents (first body match, `queries/search_query.rs:520`), but under concurrent edits they may hit a different target. Resolve the target first and record `replaceText`.
9. **Images.** `injectExternalImage*`, `insertPicture*`, `assignPictureImage` and `createBullet` carry raw image bytes, so the replay message must include them.
