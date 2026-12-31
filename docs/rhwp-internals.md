# rhwp v0.9.2 내부 구조와 공동편집 연결 지점 (0단계 정적 조사 결과)

- 대상: upstream `edwardkim/rhwp` 태그 v0.9.2, 커밋 `c5208776` (`vendor/rhwp.lock`)
- 방법: 소스 읽기만 했습니다. 빌드와 실행은 하지 않았습니다. **"확인 필요"** 표시는 실기 검증이 남은 항목입니다.
- `HwpDocument` WASM API 전체 목록(640개 메서드, 인자, 분류)은 [rhwp-wasm-api.md](rhwp-wasm-api.md)에 있습니다.
- 아래 경로는 `vendor/rhwp/rhwp-studio/src/` 기준이고, 줄 번호는 v0.9.2 기준입니다.

## 1. 빌드와 체크아웃 전제

- **WASM 패키지 경로**: `vite.config.ts`의 별칭 `@wasm/rhwp.js`는 `../pkg/rhwp.js`를 가리킵니다.
  - `pkg/`는 git에 없으므로 빌드해서 만들어야 합니다(Docker `docker compose run --rm wasm` 또는 `scripts/wasm-pack-locked.sh`).
  - `rhwp-studio/public/rhwp.js`·`rhwp.d.ts`는 커밋된 예전 빌드입니다. 소스보다 메서드가 24개 적습니다(표 `*ByPath` 계열 등). **반드시 소스에서 새로 빌드한 pkg를 씁니다.**
- **글꼴 경로**: `public/fonts`는 `../../assets/fonts`를 가리키는 심볼릭 링크입니다. 그래서 `scripts/fetch-rhwp.sh --studio`에 `assets/fonts`, `assets/font-rules`를 포함시켰습니다.
- **우리 Vite 설정이 복제할 항목**:
  - 별칭: `@`, `@wasm/rhwp.js`
  - define: `__APP_VERSION__`, `__RHWP_DISABLE_EXTERNAL_WEBFONTS__`, `__RHWP_HWPCTRL__`, `__RHWP_AI__`
  - VitePWA(서비스 워커)는 넣지 않습니다.

## 2. 부팅과 인스턴스 확보

- `main.ts`는 모듈을 평가하는 즉시 `initialize()`를 실행합니다.
- 다음 인스턴스는 export되지 않고, 운영 빌드에서는 `window`에도 노출되지 않습니다: `WasmBridge`, `EventBus`, `CanvasView`, `InputHandler`, `CommandDispatcher`.
  - 노출되는 것은 `window.rhwpStudio.{automation, plugins, fonts, ...}`뿐입니다.
- 플러그인 레지스트리는 허용 목록(hwpctrl, ai-assistant)만 받으므로, 공식 플러그인 경로로는 연결할 수 없습니다.
- **결정**: `packages/client/src/main.ts`가 rhwp 모듈들을 먼저 import해 **프로토타입을 패치한 뒤** `vendor/rhwp/rhwp-studio/src/main.ts`를 동적 import합니다.
  - `InputHandler`는 생성자에서 핸들러를 `bind`합니다. 따라서 `onKeyDown`, `onInput` 같은 패치는 **studio main을 import하기 전에** 설치해야 효과가 있습니다.

| 확보 대상 | 패치 지점 | 비고 |
|---|---|---|
| 메인 `WasmBridge` | `WasmBridge.prototype.initialize`(첫 호출의 `this`) | 비교 기능(`compare/diff-engine.ts`, `ui/compare-result-window.ts`)이 `WasmBridge`를 추가로 만듭니다. 인스턴스 동일성으로 걸러야 합니다. |
| `InputHandler`와 dispatcher | `InputHandler.prototype.setDispatcher(dispatcher)` | `main.ts` 826행에서 1회 호출됩니다. |
| `EventBus` | `EventBus.prototype.on`의 첫 인스턴스 | `CanvasView`, `InputHandler`, `main`이 같은 버스를 씁니다. |
| `CanvasView` | `CanvasView.prototype.getVirtualScroll` 등 | `InputHandler` 생성 직전에 호출됩니다. |
| 문서 객체 | `wasm.borrowDocumentHandle()` | 문서를 불러올 때마다 `documentGeneration`이 증가합니다. |

## 3. 변경 캡처

- **가장 낮은 공통 통로**는 `HwpDocument.prototype`입니다. wasm-bindgen 클래스이고, `__wrap`도 같은 프로토타입을 씁니다.
  - `WasmBridge`는 `this.doc.method()`, `(this.doc as any).method()` 등 여러 방식으로 호출합니다. 그래도 모두 이 프로토타입을 지납니다.
- **변경 메서드의 권위 목록**: `core/mutation-method-registry.ts`의 `MUTATING_METHODS`(upstream 테스트가 지킴)와 `EXCLUDED_NON_DOCUMENT`.
  - 우리 op 분류표(`packages/client/src/op-catalog.ts`)는 이 목록을 import해 기본 분류로 씁니다. **목록에 없는 변경 메서드는 C 연산으로 처리합니다.**
- **명령 경계**: 모든 편집은 `InputHandler.executeOperation(desc)`(input-handler.ts 3422행) 한 곳을 지납니다.
  - `desc.kind`는 `command`, `snapshot`, `record` 중 하나입니다. snapshot의 `operationType` 목록은 아래 "스냅샷 연산"에 있습니다.
  - 예외가 하나 있습니다: 일괄 텍스트 붙여넣기(input-handler.ts 3412행)는 `history.recordWithoutExecute`를 직접 호출합니다.
  - **결정**: 묶음(batch)의 경계는 `executeOperation` 래퍼로 정합니다. 그 바깥의 호출(IME, 드래그 중 직접 변경)은 마이크로태스크 단위로 묶습니다.
- **IME**:
  - 조합 중에는 `onInput`(input-handler-text.ts 570행)이 `replaceTextAtRaw`로 **이력 없이** 문서를 직접 바꿉니다.
  - `compositionend`에서 `kind:'record'`로 `InsertTextCommand` 하나를 기록합니다.
  - 캡처 계층은 조합 중의 개별 호출을 A 연산으로 실시간 전송합니다. 같은 문단 락 안이므로 안전합니다.
  - 원격 연산이 조합 중에 도착하면 `ih['isComposing']`이 풀릴 때까지 화면 반영을 미룹니다. 문서에는 적용하되 렌더만 미룰지는 **확인 필요**합니다.
- **스냅샷 연산**: 표, 쪽, 붙여넣기, 머리말 등 대부분의 구조 편집은 `SnapshotCommand`입니다(command.ts 3124행).
  - `saveSnapshot()` 후 operation을 실행하고, 되돌리기는 `restoreSnapshot(beforeId)`로 **문서 전체를 복원**합니다. 6절을 참고하세요.
  - 스냅샷 `operationType` 목록: addBookmark, applyCharFormatCellBlock, applyCharFormatInHeaderFooter, applyHfTemplate, applyParaFormatInFootnote, applyParaFormatInHf, applyStyle, assignPictureImage, cellNumberFormat, clearCellBlock, columnBreak, columnSettings, createHeaderFooter, createStyle, createTable, cutObject, cutTable, deleteBookmark, deleteCellBlock, deleteFootnote, deleteHeaderFooter, deleteHyperlink, deleteObject, deleteSelectionInHeaderFooter, deleteStyle, deleteTable, deleteTableColumn, deleteTableRow, document-agent:*, editHyperlink, editMemo, endnoteShape, equationEdit, formAction, formatCopyCellProps, insertEndnote, insertEquation, insertField, insertFootnote, insertNewNumber, insertPicture, insertTableColumn, insertTableRow, mergeTableCells, mergeTableWithNext, objectProps, pageBorder, pageBreak, pageHide, pageMargin, pageSetup, pasteControl, pasteHtml, pasteHwpJson, pasteImage, pasteInternal, pastePlainTextInHeaderFooter, pasteTableCellsTransposed, relocatePicture, removeField, renameBookmark, replaceAll, replaceSelectionInHeaderFooter, replaceText, resizeTableCells, resizeTableProportional, setColumnDef, splitTable, splitTableCell, tableBlockCalc, tableFormula, toggleTableCaption, updateFieldProps, updateStyle, visitHyperlink, `plugin:<id>:<label>`.

## 4. 주소 체계

- **오프셋 단위**: `char_offset`는 Rust `char`(유니코드 스칼라) 단위입니다. **UTF-16이 아닙니다.**
  - 표·그림 같은 확장 컨트롤은 위치를 차지하지 않습니다. 탭, 줄바꿈, 자동번호 자리표시는 1자를 차지합니다.
  - 캡처할 때 삽입 길이는 `[...text].length`(코드 포인트 수)로 셉니다.
  - `*Logical` 메서드, `pasteHtml`의 offset, `splitSection`은 "논리 오프셋"(컨트롤 = 1)을 씁니다. 변환 함수는 `logicalToTextOffset`, `textToLogicalOffset`(본문 전용)입니다.
- **셀 경로 JSON**(path_json, cell_path_json):
  - 형식: `[{"controlIndex":c,"cellIndex":k,"cellParaIndex":p}, ...]`, `parentParaIdx`(본문 문단)는 별도 인자로 받습니다.
  - 각 단계는 현재 문단의 `controls[c]` → 셀 k → 문단 p로 내려갑니다.
  - 표를 가리키는 `*ByPath`(`parse_table_path`)에서는 마지막 단계의 `controlIndex`만 의미가 있습니다.
  - `cellIndex` 65534는 표 캡션입니다.
  - 우리 `ParaAddr{sec, path:[{para, ctrl, cell}...], para}`와 1:1로 대응합니다. `packages/protocol/src/rhwp-path.ts`가 이 코덱(`'rhwp'`)입니다.
    - ppi = `path[0].para`
    - i번째 단계 = `{controlIndex: path[i].ctrl, cellIndex: path[i].cell, cellParaIndex: path[i+1]?.para ?? para}`
- **평면 주소** `(sec, ppi, ci, cei, cpi)`는 깊이 1 경로와 같습니다. `ArgBinding`의 `pathPara`/`pathCtrl`/`pathCell`(level 0)과 `para`로 묶습니다.
- **컨트롤 인덱스**: `controls[]` 원시 배열의 인덱스입니다. 구역 정의·단 정의·필드 시작 컨트롤도 포함합니다.
  - 컨트롤 수 조회는 본문이면 `getControlTextPositions(sec, para)`(길이 = 컨트롤 수, 값 = 앵커 위치)로 합니다.
  - 셀 안에서는 `findNearestControlAt(place_json, ...)`이나 HwpCtrl 목록 조회를 씁니다. **확인 필요**: 셀 문단의 컨트롤 수를 세는 가장 싼 방법.
- **문단 수와 길이**: `getParagraphCount(sec)`, `getCellParagraphCountByPath(sec, ppi, path)`, `getParagraphLength`, `getCellParagraphLengthByPath`. 문단 전체 텍스트를 한 번에 주는 API는 없으므로 `getTextRange(sec, para, 0, len)`을 씁니다.
- **안정 문단 ID는 v0.9.2에 없습니다.** 인덱스 기반 주소와 구조 변화(`StructureDelta`) 변환을 그대로 씁니다.

## 5. 다른 인스턴스에서 같게 재실행되지 않는 것과 대응

| 항목 | 내용 | 대응 |
|---|---|---|
| 되돌리기 저널 핸들 | `saveSnapshot`, `captureDeleteRange`, `captureSectionRaw`, `capturePictureTransform`, `borderPaintUndoId`: 인스턴스마다 0부터 세는 id | `outHandle`/`inHandles`로 전파하고, 작성자별 "원래 id → 내 id" 표로 바꿔 끼웁니다(`ops.ts` `WireCall`). |
| 내부 클립보드 | `copy*`가 인스턴스 안에 채우고 `pasteInternal*`·`pasteControl`이 읽음 | **공동편집 모드에서는 `hasInternalClipboard()`를 false로 감쌉니다.** 복사할 때 studio가 `text/html`(`exportSelectionHtml`, input-handler-keyboard.ts 1986행)을 시스템 클립보드에 넣으므로, 붙여넣기는 자체 완결형 `pasteHtml*`로 갑니다. 표와 셀 블록은 HTML에 모양이 다 담기지 않아 따로 싣습니다(12-8). |
| `paste_cascade_count` | 반복 `pasteControl`의 위치 보정값 | 위와 같이 `pasteControl`을 쓰지 않습니다. |
| 메모 시각 | `insertMemo*`가 `Utc::now()`를 기록 | 메모 날짜만 PC마다 몇 ms 다릅니다. digest는 텍스트·구조 기반이라 영향이 없습니다. 저장본은 스냅샷 제공자 한 곳의 값을 씁니다. |
| 메모 번호 | 새 메모는 "모든 필드 번호 중 가장 큰 값 + 1"(`next_memo_identity`)을 받습니다. 두 사람이 동시에 메모를 넣으면 PC마다 적용 순서가 달라 번호가 엇갈립니다. | `insertMemoReply`·`setMemoText`·`removeMemo`의 메모 번호는 `{ $memo: k }`(그 문단 메모 중 문서 순서로 k번째)로 보내고, 받는 쪽이 자기 번호로 바꿉니다(`memo-ref.ts`, `remote-apply.ts`). 문단 주소는 step의 `addrs[0]`이라 변환을 따라갑니다. 같은 문단을 동시에 고친 편집은 서버가 거절하므로 k는 그대로입니다. 머리말·꼬리말·각주 안 메모는 주소가 없어 C 연산으로 둡니다. |
| 활성 필드 | `setActiveField*` 상태가 누름틀 경계에서 입력 위치를 바꿈 | `setActiveField*`, `clearActiveField`도 `STATE` 호출로 묶음에 포함해 전파합니다. |
| 쪽 번호 기반 호출 | `setPageHideOnPage`, `toggleHideHeaderFooter`(토글, 저장 안 됨) | 쪽 번호는 PC마다 배치가 달라 다를 수 있습니다. `setPageHideOnPage`는 C 연산으로 두고, `toggleHideHeaderFooter`는 전파하지 않습니다(보기 상태). |
| 찾아 바꾸기 | `replaceOne`/`replaceAll`이 검색 결과에 의존 | studio는 `replaceText`/`replaceAll` 스냅샷 연산을 씁니다. `replaceAll`은 C 연산(문서 잠금)으로 처리합니다. |
| 환경 의존 배치 | 편집하면 줄 배치(line_segs)가 DPI·글꼴·canvas 측정값으로 다시 계산되어 저장됨 | 내보낸 바이트는 PC마다 다를 수 있습니다. digest에 쓰지 않습니다(9절). |
| 변경하는 getter | `getCharShapeRunsInCellByPath`, `getCellCharPropertiesAtByPath`(`&mut self`) | **확인 필요**: 내보내기 결과에 영향이 있는지. |
| 이미지 바이트 | `insertPicture*`, `assignPictureImage`, `injectExternalImage*`, `createBullet` | `Uint8Array` 인자는 BlobRef로 바꾸고 바이너리 프레임으로 보냅니다. |

## 6. 되돌리기 정책

- `SnapshotCommand`의 되돌리기는 문서 전체를 복원합니다. 그 사이 들어온 원격 편집까지 지우므로, **원격 편집이 반영된 뒤에는 스냅샷 명령을 되돌릴 수 없습니다.**
- 정밀 명령(`InsertTextCommand` 등)은 위치 기반입니다. 원격 구조 변화(문단 수 변화)가 생기면 기록된 위치가 낡습니다.
- **결정**: 원격 묶음을 적용할 때 다음 중 하나라도 해당하면 내 되돌리기 기록을 비웁니다(`history.clear(wasm)`). 상태 표시줄에 "다른 사용자의 편집으로 되돌리기 기록을 비웠습니다"를 잠깐 보여 줍니다.
  - (a) 원격 묶음에 구조 변화가 있음
  - (b) 내 되돌리기 스택에 스냅샷 명령이 있음
  - 단, 문서를 바꾸지 않는 묶음(`changesNothing`, `ops.ts`)은 세지 않습니다(12-10).
- 스냅샷 명령의 되돌리기(`restoreSnapshot`)는 C 연산입니다. 문서 잠금을 얻으려고 동결하는 동안 다른 사람의 편집이 들어오면 위 규칙으로 기록이 비워지므로, 되돌리기를 취소하고 안내합니다.
- 예외(0.9.4): 스냅샷 명령이 처음 실행에서 실패하면 studio는 그 명령이 방금 저장한 before 스냅샷으로 `restoreSnapshot`합니다(`SnapshotCommand.execute`). 같은 묶음 안에서 막 저장한 스냅샷으로 돌아가는 이 호출은 기록하지 않고 이 PC에서만 실행합니다. 저장한 뒤 기록한 편집은 아직 보내지 않았으므로 묶음에서 뺍니다(`capture.ts`). 이전에는 C 연산으로 기록하려다 문서 잠금이 없어 막혔고, "rollback도 실패"로 편집기가 멈췄습니다(예: 메모가 있는 낱말에 메모 넣기).

## 7. 원격 묶음 적용 뒤 화면 갱신 (확인 필요: 순서)

1. 조합 중(`ih['isComposing']`)이면 대기열에 넣습니다. 아니면 `ih.flushDeferredPaginationIfNeeded('remote', false)`를 호출합니다.
2. 감싸지 않은 원본 `HwpDocument` 메서드로 실행합니다. 재전파는 하지 않습니다.
3. 내 커서와 선택 앵커를 구조 변화만큼 보정해 `ih['cursor'].moveTo(pos)`로 둡니다.
4. `eventBus.emit('document-mutated', 'remote')`와 `eventBus.emit('document-changed', 'remote')`를 보냅니다.
   - `CanvasView`가 다시 배치하고 그립니다(`refreshPages`).
   - 이어지는 `document-layout-refreshed`로 `InputHandler`가 커서와 선택을 다시 그립니다.
5. `ih['updateCaret']()`를 호출합니다.

- 대안: `ih.triggerAfterEdit()`(공개)는 4와 5를 한 번에 합니다.
- 화면 반영을 확실히 끝내야 할 때는 `await canvasView.refreshDocumentAgentMutation()`을 씁니다.

## 8. 커서, 선택, 오버레이 (하이라이트와 락 표시)

- **커서**
  - 위치: `InputHandler.cursor: CursorState`(private). 읽기는 `ih.getCursorPosition(): DocumentPosition`, 선택은 `ih.getSelection()`입니다.
  - `DocumentPosition`: `sectionIndex, paragraphIndex, charOffset, parentParaIndex?, controlIndex?, cellIndex?, cellParaIndex?, cellPath?: {controlIndex, cellIndex, cellParaIndex}[]`. 머리말·꼬리말·각주 모드는 별도 필드로 표시합니다.
  - 커서 변경 감지: `cursor-rect-updated`, `cursor-para-changed` 이벤트. 전용 "selection-changed" 이벤트는 없습니다.
- **개체 선택**
  - 표: `table-object-selection-changed`, `ih.getSelectedTableRef()` → `{sec, ppi, ci, cellPath?}`
  - 그림: `picture-object-selection-changed`, `ih.getSelectedPictureRef()`
  - → 영역 락을 요청하는 시점입니다.
- **범위 → 사각형**
  - 본문: `wasm.getSelectionRects(sec, sp, so, ep, eo)`
  - 셀: `getSelectionRectsInCell` / `getSelectionRectsInCellByPath`
  - 머리말·꼬리말과 각주에도 각각 전용 함수가 있습니다.
  - 결과는 쪽 좌표(배율 미적용) `{pageIndex, x, y, width, height}`입니다.
- **화면 배치**: `engine/selection-renderer.ts`의 `SelectionRenderer`가 `#scroll-content` 안에 `div.selection-layer`를 만듭니다.
  - left = `virtualScroll.getPageLeftResolved(page, w) + x*zoom`
  - top = `virtualScroll.getPageOffset(page) + y*zoom`
  - 작성자 하이라이트와 락 표시는 `ui/memo-markers.ts`의 패턴을 따라 별도 층으로 그립니다.
  - 다시 그리는 시점: `document-changed`, `document-layout-refreshed`, `zoom-changed`, 스크롤, `ResizeObserver`, `wasm.documentGeneration` 변경.
- **원격 사용자 커서와 표 외곽선**: `wasm.getCursorRect*`, `getTableBBox`, `getTableBBoxAtPage`.

## 9. 문서 불러오기와 digest

- **프로그래밍 방식 불러오기**: `eventBus.emit('open-document-bytes', {bytes, fileName, fileHandle:null, skipUnsavedGuard:true, requestId})` → 완료되면 `open-document-bytes:done {requestId, ok, error}`.
  - 내부에서 `loadBytes` → `initializeDocument` → `inputHandler.deactivate()`가 실행되며, 되돌리기 기록과 선택이 비워집니다.
  - 최근 문서 목록에 남을 수 있습니다(**확인 필요**).
- **새 참여자와 비상 복구**: 위 경로로 base를 연 뒤, 로그를 원본 메서드로 재실행하고 화면을 한 번 갱신합니다.
- **digest**: 해시 API는 없습니다. 내보낸 바이트는 환경에 따라 달라질 수 있으므로 쓰지 않습니다.
  - **결정**: digest = SHA-256(`getTextFileUnicode()` + `getStructure(...)` 같은 텍스트·구조 덤프). 정확한 조합은 **확인 필요**합니다.
- **내보내기**: `exportHwp()` / `exportHwpx()`. 내보내기 직전 `wasm.onBeforeExport` 훅이 있습니다.
- **저장 형식(0.6.0~)**: 호스트가 쓰는 파일([저장]·확인본)은 항상 HWPX입니다(`SAVE_FORMAT`). 편집기에 HWPX 스냅숏을 요청하고, 세션 base는 원본 형식 그대로 둡니다.
  - studio의 [다른 이름으로 저장](`file:save-as`)은 편집기 안 문서 형식을 따르므로(`chooseSaveAsFormat`), HWP 원본·빈 문서 템플릿·한글 가져오기에서는 저장 창에 `.hwp`만 나왔습니다. 0.6.1부터 `main.ts`의 `beforeCommand`가 `file:save-as-hwpx`로 돌립니다. [HWP 형식으로 저장...](`file:save-as-hwp`)은 그대로입니다.
  - **검증**: e2e(`Ctrl+Shift+S` 뒤 저장 창 형식이 `.hwpx`만인지; 수정 전 코드에서는 `.hwp`만으로 실패). 직원 PC 0.6.1에서 `.hwpx`로 저장됨을 확인했습니다(2026-12-15).

### 9-1. 보안(DRM) 문서: 한컴 한글에서 가져오기 (0.4.0)

- **문제**: Fasoo DRM은 .hwp·.hwpx를 한글이 아닌 프로세스(rhwp-cowork.exe 포함)에 암호문으로 넘깁니다. rhwp의 `detect_format`은 이것을 `DrmProtected`나 `Unknown`으로 판정해 열지 못합니다.
- **근거**: `docs/hwp_lesson_learn/README.md`(사내 PC 실측). 실행 중인 한글에 COM으로 붙어 메모리의 문서를 읽는 길만 동작했습니다. 닫힌 파일은 ShellExecute(더블클릭과 같음)로 한글이 열게 했습니다. COM `Open()`과 숨긴 `DispatchEx`는 보안 확인 창에서 멈췄습니다.
- **구현**: `packages/desktop/src/hangul-import.ts`
  - Electron main이 파일 머리 8바이트를 읽습니다. `.hwp`/`.hwpx`인데 OLE(`d0cf11e0a1b11ae1`)도 zip(`PK\x03\x04`)도 아니면 가져오기를 제안합니다.
  - Windows PowerShell 5.1을 실행합니다. Python은 필요 없습니다. 스크립트는 ASCII이고 환경 변수 `RHWP_HANGUL_SCRIPT`로 넘기며, `-EncodedCommand`에는 그것을 실행하는 한 줄(`BOOTSTRAP`: 변수를 지운 뒤 `Invoke-Expression`)만 넣습니다. 문서 경로·팝업 문구도 환경 변수로 넘깁니다.
  - 순서: C#(`Add-Type`)으로 ROT의 `!HwpObject.*`를 찾습니다 → `XHwpDocuments`의 `FullName`을 경로와 비교합니다 → 없으면 `Process.Start(path)`로 열고 1초마다 최대 120초 기다립니다 → 활성 탭이 아니면 `SetActive_XHwpDocument()`를 부릅니다 → `GetTextFile("HWP", "")`로 HWP 바이너리를 base64로 받습니다 → 뒷정리합니다.
  - 뒷정리: 원래 탭을 다시 활성화하고, 이번에 열었고 수정되지 않은 문서만 `Close(False)`로 닫습니다. 이번에 띄운 한글은 빈 상태일 때만 `Quit()`합니다.
    - 한글은 `GetTextFile` 자체로 문서를 "수정됨"으로 표시합니다(Windows 실측 2026-12-14: `modifiedBefore=false`, 내보낸 직후 `modified=true`, 그래서 닫지 못했음). 그래서 "수정되지 않음"은 `GetTextFile` 직전에 읽은 값으로 판단합니다(사용자 결정). 그때 수정되지 않았으면 내보낸 뒤 수정됨이어도 닫고, 진행 기록에 `exportMarked=true`를 남깁니다. 직전에 이미 수정됨이었거나 읽지 못했으면 닫지 않습니다.
    - 닫기는 문서를 키(ROT 이름·DocumentID·경로)로 다시 찾아 `Close(False)` 후 사라졌는지 확인하며 세 번까지 시도합니다. 진행 기록 `cleanup`: `attempts`, `modifiedBefore`, `modified`, `exportMarked`, `closeError`, `stillOpen`. 못 닫으면 앱이 이유를 안내합니다(`leftOpenReason`).
  - 모든 COM 호출은 C#의 `RhwpRot.Invoke`(`Type.InvokeMember`, IDispatch 지연 바인딩)로 하고, 인자를 빠짐없이 넘깁니다.
    - 메서드는 pywin32처럼 `DISPATCH_METHOD|DISPATCH_PROPERTYGET`으로 부릅니다. `Item(i)`는 속성일 수 있기 때문입니다.
    - 속성 읽기가 실패하면 같은 플래그로 한 번 더 부릅니다.
    - `RPC_E_CALL_REJECTED`/`RETRYLATER`는 0.3초 간격으로 다시 시도합니다.
    - 0.4.0 실기에서 한글에 문서가 열렸는데도 2분 대기 뒤 실패했습니다. 메서드 플래그만 쓴 `Item` 호출이 실패했고, 대기 루프가 그 오류를 삼킨 것으로 추정합니다.
  - 문서 찾기는 전체 경로가 같은 문서를 먼저 봅니다. 없으면, 실행 뒤 새로 나타난 문서 중 파일 이름이 같은 것이 정확히 하나일 때만 씁니다(드라이브 문자·UNC 표기 차이 대비).
  - 대기 중에는 상태가 바뀔 때마다(그리고 15초마다) `waiting` 기록을 남깁니다: 한글 창 수, 문서 수, 새 문서 수, 같은 이름 수, 마지막 실패 호출(이름·HRESULT).
  - 스크립트는 주석·들여쓰기를 지워 보냅니다(현재 약 12,300자). 0.4.0까지는 스크립트 자체를 `-EncodedCommand`로 보냈는데, UTF-16LE+base64라 글자당 약 2.7자가 들어 팝업 감시를 더하자 명령줄이 32,747자로 한도(32,767자)에 닿았습니다. 그래서 0.4.1부터 환경 변수(변수 하나에 32,767자)로 옮겼습니다.
  - **Fasoo 팝업 자동 닫기 (0.4.1, 유일한 예외)**: 0.4.1 실기에서 읽기는 성공했지만, `GetTextFile`과 닫기 때 Fasoo가 "보안 정책상 사용할 수 없는 기능입니다" 창을 띄웠습니다. 회사 보안 담당과 Fasoo가 이 창을 DRM 오류로 확인했습니다(2026-12-14). 그래서 가져오는 동안만 이 창을 닫습니다.
    - C# `RhwpPopup`이 백그라운드 스레드에서 0.25초마다 보이는 최상위 창과 그 자식 창의 글자(`WM_GETTEXT`, `SendMessageTimeout` 0.2초)를 봅니다. 문구 전체(`KNOWN_DRM_POPUP`, 환경 변수 `RHWP_HANGUL_POPUP_TEXT`)가 들어 있으면 그 최상위 창에 `PostMessage(WM_CLOSE)`를 보냅니다.
    - 버튼을 누르거나 선택지를 고르지 않습니다(`BM_CLICK`·입력 흉내 없음, 시험이 확인). 짧은 문구("보안 정책")는 이 앱의 오류 문구와 겹치므로 쓰지 않고, 이 앱의 문구에는 전체 문구를 넣지 않습니다(시험이 확인).
    - 감시는 `Add-Type` 직후 켜고 뒷정리(`Close`/`Quit`) 뒤에 끕니다. 진행 기록 `popup closed=<n>`으로 몇 번 닫았는지 남깁니다.
    - 설정 `dismissDrmPopup: false`로 끕니다. 다른 창이나 더 짧은 문구로 넓히려면 사용자 확인이 필요합니다(CLAUDE.md).
  - 받은 바이트는 `startHost({docPath, docBytes})` → `openSession`으로 넘깁니다. 형식은 바이트로 정하므로 `.hwpx` 원본도 `hwp`가 됩니다. [저장]하면 원본 옆 `<이름>_공동편집.hwpx`에 씁니다(편집기에 HWPX 스냅숏을 요청; 세션 base는 HWP 그대로)(보안 프로그램이 암호화할 수 있고, 다시 열 때는 같은 가져오기를 거침). 세션 폴더의 base는 base64라 원문 HWP가 디스크에 남지 않습니다.
- **쓰지 않는 것**: COM `Open()`/`DispatchEx`/`RegisterModule`, `Save`/`SaveAs`, 클립보드, 임시 문서 파일, 보안 창 자동 클릭(위의 DRM 오류 팝업 닫기만 예외). 단위 시험의 가짜 한글은 모르는 호출을 받으면 실패하므로, 이런 호출이 생기면 시험이 잡습니다.
- **API 선택**: 교훈 문서는 `InitScan`을 권합니다. `GetTextFile`은 Fasoo(`fclient.exe`) 알림을 띄우기 때문입니다. 하지만 `InitScan`은 글자만 주므로 서식·표가 있는 문서를 공동편집할 수 없습니다. 그래서 `GetTextFile("HWP")`을 씁니다. 알림을 피하려고 API를 바꾸지 않습니다. 허용 여부는 보안 담당과 확인합니다.
- **실기 확인 필요**
  - Fasoo 환경에서 `GetTextFile("HWP", "")`가 실제로 데이터를 주는지(알림만 뜨는지, 막히는지): 0.4.1 시험판에서 읽기 성공
  - 돌려준 HWP를 rhwp가 여는지
  - Fasoo 팝업이 `WM_GETTEXT`로 문구를 내주고 `WM_CLOSE`로 닫히는지(`popup closed=` 값), 이후 한글 창이 닫히는지(`cleanup closed=… quit=…`)
  - PowerShell 5.1의 `Add-Type`이 응용 프로그램 제어(AppLocker·WDAC, 제한 언어 모드)에 막히지 않는지
  - 점검 명령: `rhwp-cowork.exe --hangul-check <문서>` (단계·시간·크기만 보고하고 문서 내용은 보고하지 않음)
- **시험**: `tests/unit/hangul-import.test.ts`가 스크립트를 PowerShell 7(`pwsh` 또는 Docker `mcr.microsoft.com/powershell`)에서 가짜 ROT·한글로 실행합니다. 다음을 확인합니다.
  - 새로 열기, 이미 열린 뒤쪽 탭, 이미 활성인 탭, 수정된 문서
  - 시간 초과, 연결 프로그램 없음, 내보내기 거부
  - 바쁨 재시도

## 10. 입력 차단 지점 (남의 락)

- 문서 전체 읽기 전용 플래그는 없습니다. 양식 모드(`editMode:'form'`)는 의미가 다르고, `deactivate()`는 기록을 지웁니다.
- **결정**: 아래 네 곳을 감쌉니다.
  1. `InputHandler.prototype.executeOperation`: 실행 전에 락을 검사합니다. 대상은 desc와 `getCursorPosition()`입니다.
  2. `CommandDispatcher.prototype.dispatchWithResult`: B·C 명령 ID를 보류하고 락을 요청합니다.
  3. IME `onInput`과 `onPaste`: `executeOperation`보다 먼저 문서를 바꾸므로 따로 막습니다.
  4. 최종 안전망: `HwpDocument.prototype` 래퍼가 B·C 호출을 락 없이 받으면 거부합니다.

## 11. 단축키 (rhwp-studio 기본값과 한컴 한글 비교)

- **rhwp-studio 기본 단축키**(`command/shortcut-map.ts`): Ctrl+Z/Y, Ctrl+B/I/U, Alt+L(글자 모양), Alt+T(문단 모양), F6(스타일), F7(편집 용지), Alt+C(모양 복사), Alt+F10(문자표), Ctrl+Enter(쪽 나누기), Ctrl+Shift+Enter(단 나누기), Alt+Enter(줄·칸 추가), Alt+Delete(줄·칸 삭제), 정렬과 글자 크기·장평·자간(Alt+Shift+…), Ctrl+F·F2·L(찾기), Alt+G(이동), Ctrl+E(지우기), Alt+N(새 문서).
- **연속 키**:
  - Ctrl+K,{H,B,N}
  - **Ctrl+M,{A,Z,N,S,M}**: 한글의 Ctrl+N,x를 대신합니다. 브라우저가 Ctrl+N을 가져가기 때문입니다.
  - Ctrl+G,{C,T,P,W,Q}, Alt+V,T
- **더한 키(2026-12-31)**: rhwp에 명령은 있는데 한글의 키가 없던 것을 `shortcut-keys.ts` `HANCOM_FORMAT_KEYS`에 두고, `addShortcuts`가 studio의 `defaultShortcuts` 배열에 넣는다. studio의 키 처리(본문, 머리말, 셀 블록)가 모두 이 배열을 보므로 한 번만 넣으면 된다. Alt+Shift+B/I/U/P/S(진하게, 기울임, 밑줄, 위·아래 첨자), Ctrl+Shift+C/R/T(가운데·오른쪽·배분 정렬, rhwp는 브라우저 때문에 Alt+Shift+C/H/D로 옮겨 둠). 한글의 Alt+Shift+C(보통 모양)는 rhwp의 가운데 정렬과 겹쳐 넣지 않았다. 위로 올릴 때 rhwp가 이 키를 쓰기 시작했으면 `tests/unit/shortcut-keys.test.ts`가 알려 준다.
- **한글과 다른 점**: `Ctrl+N,T`(표 만들기)는 rhwp에 연결이 없습니다. `table:create`는 단축키가 없습니다.
  - **결정**: 오버레이 키맵(`packages/client/src/hwp-keymap.ts`)이 전용 프로그램(Electron)에서 한글식 `Ctrl+N,{T,A,Z,N,S,M,P}`를 해당 명령 ID로 연결합니다. 브라우저에서는 Ctrl+M,x 대체를 안내합니다.
- **IME 조합 중 Enter**: rhwp는 조합 중 keydown(229)의 탐색 키를 `_pendingNavAfterIME`·`_imeNavigationGuard`에 보류했다가 `onCompositionEnd` → `processPendingNav`에서 처리하는데, Enter는 "조합 확정 Enter는 줄바꿈을 추가하지 않는다"며 버립니다. 그래서 한글은 Enter를 두 번 눌러야 줄이 바뀝니다.
  - **결정**: 어댑터가 `InputHandler.prototype.onCompositionEnd`를 감싸 보류된 Enter(수정키 없음, Shift 허용)를 같은 textarea에 keydown으로 다시 보냅니다. 재생 동안만 가드의 `replayed`를 끄고 되돌리므로, IME가 Enter를 한 번 더 넘겨주는 환경에서는 가드가 그 키를 삼켜 두 줄이 생기지 않습니다. E2E가 CDP `Input.imeSetComposition`으로 확인합니다(수정 전 "한ime", 수정 후 줄바꿈).
- **고정폭 빈칸·묶음 빈칸**: 텍스트 모델에서 각각 U+2007(HWP 코드 31), U+00A0(코드 30)입니다. rhwp에는 단축키가 없습니다. 키맵이 Alt+Space / Ctrl+Alt+Space를 textarea의 `input` 이벤트(삽입 경로 그대로)로 넣고, 전용 프로그램은 main 프로세스가 키를 받아 preload(`onShellKey`)로 넘깁니다. `before-input-event`에서 막아도 Chromium이 뒤따르는 `WM_SYSCHAR`(Space)에서 창 메뉴를 직접 엽니다(`InputMethodWinBase::OnChar` → `gfx::ShowSystemMenu`). 그래서 편집 창에 포커스가 있는 동안만 `globalShortcut`(RegisterHotKey)으로 Alt+Space를 등록해 `WM_SYSCHAR`가 생기기 전에 받습니다(포커스를 잃으면 해제, 등록 실패 시 `before-input-event`만 씀). Ctrl+Alt+Space는 창 메뉴 증상이 보고되지 않아 `before-input-event`만 씁니다. U+2007은 두 가지입니다: 코드 31(고정폭 빈칸, 폭 0.25em = 일반 빈칸의 절반)과 문자 그대로의 U+2007(숫자 폭). `Paragraph.literal_figure_spaces`가 둘을 가르고, HWP 직렬화는 문단 `control_mask` 비트 31이 있을 때 문자 그대로가 아닌 U+2007을 코드 31로 씁니다. 원래 rhwp는 `insert_text_at_caret`로 넣은 U+2007을 모두 문자 그대로로 표시해서 Alt+Space가 한 칸 폭이 되었습니다. `patches/0001-typed-figure-space-is-fixed-width-blank.patch`가 (1) 입력한 U+2007을 문자 그대로로 표시하지 않고 비트 31을 세우며, (2) `compute_control_mask_for`(문단 나누기·합치기·컨트롤 삭제 때 다시 계산)에서도 U+2007이 있으면 비트 31을 유지합니다. 그래서 HWP에는 코드 31로, HWPX에는 `<hp:fwSpace/>`로 저장됩니다. 원래부터 문자 그대로였던 U+2007은 글자별로 그대로 둡니다. 업스트림 테스트 `issue_7881_current_body_frame.rs::literal_space_origin_survives_scalar_edits_split_and_merge`는 원래 동작을 기대하므로 이 패치와 맞지 않습니다(이 프로젝트에서는 업스트림 테스트를 돌리지 않음).
- **대화상자 Enter (0.9.5)**: rhwp의 `ModalDialog`(`ui/dialog.ts`)는 입력 칸 밖에서만 Enter로 확인하고(`shouldConfirmOnEnter` 기본 false), 글자 모양·문단 모양처럼 `ModalDialog`를 쓰지 않는 창은 Enter 처리가 아예 없습니다.
  - **결정**: 키맵이 모든 keydown에서 어댑터 `confirmDialogOnEnter`를 부릅니다. 맨 위 rhwp 대화상자 안의 입력 칸(단추·색·파일 제외)이나 선택 상자에서 수정키 없는 Enter(조합 중 아님)이면, 이벤트가 끝난 뒤(`setTimeout 0`) 아무도 `preventDefault`하지 않았을 때만 칸을 blur하고 `.dialog-btn-primary`를 누릅니다. Enter를 스스로 처리하는 창(찾기, 책갈피, 쪽 번호·이동, 표 만들기, 암호, 배율, 다른 이름으로 저장 등)은 모두 `preventDefault`하므로 그 동작이 그대로 남습니다. textarea와 단추는 건드리지 않습니다.
- **글자 모양 목록에 없는 문서 값 (0.9.5)**: `CharShapeDialog.collectMods`는 목록(select)의 값과 문서 값을 비교합니다. 한글 문서에는 밑줄이 없는데 밑줄 모양·취소선 모양이 15인 글자가 있습니다(rhwp 표본 398개를 훑어 81곳, 예: `template/111111.hwp`). rhwp 목록은 0~10뿐이라 값이 빈칸('')이 되고, [설정] 때 `parseInt('')` = NaN을 "바뀐 값"으로 보아 `mods.underline = true`, `mods.strikethrough = true`를 함께 넣습니다. 그래서 위 첨자만 켜도 밑줄과 취소선이 생겼습니다.
  - **결정**: 어댑터가 `CharShapeDialog.prototype.populateFromProps`를 감싸, 비교 대상 목록(밑줄 위치·모양, 취소선 모양, 외곽선, 강조점, 테두리 종류·굵기, 무늬)에 문서 값의 항목이 없으면 "문서 값(n)" 항목을 더해 고릅니다(`CHAR_SHAPE_LISTS`, private 필드 이름에 기댐: rhwp 판올림 때 다시 확인). 문단 모양 창은 확인하지 않았습니다.
- **명령 ID 분류**(디스패처 게이트용):
  - A: `format:*` 글자·문단 서식 대부분
  - B: `table:*`, `insert:*`(개체), `edit:paste`/`edit:cut`(여러 문단), `hyperlink:*`, `insert:bookmark`
  - C: `page:*`, `file:page-setup`, `format:style-dialog`(스타일 정의 변경), `edit:find-replace`(모두 바꾸기), 머리말·꼬리말

## 12. 글꼴과 오프라인

- `RHWP_DISABLE_EXTERNAL_WEBFONTS=1`이면 jsdelivr CDN 글꼴 95개가 목록과 `@font-face`에서 빠집니다. 함초롬바탕·함초롬돋움도 CDN 항목이라 함께 빠지고, 대체 글꼴로 그립니다.
- 로컬에 포함되는 글꼴(`assets/fonts`, 69개 파일): Pretendard, Noto Sans/Serif KR, 나눔고딕·명조, D2Coding, 고운바탕·돋움, RHWPOldHangul, RHWPPublicBatang 등.
- 대체 규칙: 맑은 고딕→Pretendard, 돋움·굴림→NotoSansKR, 바탕→NotoSerifKR, 궁서→GowunBatang.
- 함초롬 글꼴을 쓰는 기관이라면 로컬 설치 글꼴을 `window.rhwpStudio.fonts.setProvider`로 공급할 수 있습니다(**확인 필요**).
- 그 밖의 네트워크 사용: AI 플러그인은 `RHWP_WITHOUT_AI=1`로 제거합니다. 분석·업데이트 확인용 URL은 없습니다.
- **설치 글꼴은 감지해야 쓰입니다**: studio의 표시 정책(`core/font-substitution.ts` `fontFamilyCandidatesForDisplay`, `substituteCssFontFamily`)은 포함되지 않은 원 face(HY울릉도M 등)를 `local-fonts` 감지 스냅샷(`core/local-fonts.ts`)에 있을 때만 체인에 남깁니다. 감지하지 않으면 엔진의 일반 고딕 사다리로 그려 HY울릉도M이 굵게 보이지 않습니다(엔진의 굵은 대체는 `is_heavy_display_face` 목록의 HY헤드라인M·HY견고딕 등만 해당).
  - **Chromium 제약**: `queryLocalFonts`는 보안 컨텍스트에서만 존재합니다. 참여자는 `http://<호스트 LAN 주소>`로 편집기를 열므로 브라우저든 전용 프로그램이든 API가 없습니다(실제 Electron 45로 확인: `isSecureContext=false`, `queryLocalFonts` 미정의). 호스트(`127.0.0.1`)에는 있지만, 창이 보이지 않으면 `kNotVisible`로 거부됩니다(`content/browser/font_access/font_access_manager.cc`). 전용 프로그램은 창을 숨긴 채 불러온 뒤 띄웁니다. `--unsafely-treat-insecure-origin-as-secure`는 실행 중에 추가하면 적용되지 않습니다.
    - studio의 대체 경로(`font-presence-probe`)는 `FontFace(local(이름))`로 **문서 후보 글꼴만** 확인합니다. 브라우저 참여자는 이 범위로 제한됩니다.
  - **결정(0.3.2)**: 전용 프로그램 본체가 글꼴 파일을 직접 읽습니다(`packages/desktop/src/fonts.ts`).
    - 대상: Windows 글꼴 폴더, 사용자 글꼴 폴더, 레지스트리 `...\CurrentVersion\Fonts`에 등록된 경로. `.ttf`/`.otf`/`.ttc`의 name 표를 읽습니다.
    - preload가 `rhwpCoworkShell.fonts`(목록, 번호별 이름 표 글꼴, 번호별 전체 파일)를 노출하고, 어댑터 `installShellFontAccess()`가 이것으로 `window.queryLocalFonts`를 만듭니다.
    - 열거 호출의 `blob()`은 head·name·OS/2 표만 담은 작은 글꼴을 돌려줍니다. studio는 열거할 때 모든 face의 이름 표(한글 이름 포함)를 읽습니다. `postscriptNames` 지정 호출은 그리기·측정용으로 전체 파일을 돌려줍니다.
    - `detectInstalledFonts()`는 studio 부팅 전에 `detectLocalFonts({force:true})`를 실행합니다. 15초를 넘기면 편집기를 먼저 띄우고, 끝난 뒤 `local-fonts-changed`를 보내 다시 그립니다. 결과는 studio가 출처(origin)별로 저장하므로 다음 실행부터는 건너뜁니다.
  - **추가(0.6.1)**: 한컴오피스는 일부 글꼴을 자기 폴더에만 둡니다. 직원 PC 실측(2026-12-15): `HYWULM.TTF`(HY울릉도M)가 `C:\Program Files (x86)\Hnc\Office 2022\HOffice120\Shared\TTF\All`에만 있고, Windows 글꼴 폴더와 레지스트리에는 없었습니다. GDI(`InstalledFontCollection`)에는 보였지만 전용 프로그램은 찾지 못해 대체 글꼴로 그렸습니다.
    - 그래서 `hancomFontDirs()`가 `Program Files [(x86)]\Hnc\<제품>[\<버전>]\Shared\TTF`(새 제품 먼저)를 Windows 글꼴 폴더보다 **먼저** 읽고, `collectFaces()`는 같은 PostScript 이름이 다시 나오면 건너뜁니다. 한글이 쓰는 파일이 이기도록 한 사용자 결정입니다(2026-12-15).
    - studio는 감지 결과를 저장해 두고 다시 감지하지 않습니다. 그래서 어댑터가 전용 프로그램 글꼴 목록의 요약값(`rhwp-cowork-font-list`, PostScript 이름의 FNV-1a)을 저장해 둡니다. 값이 바뀌면 편집기를 띄운 뒤 뒤에서 다시 감지하고, studio의 [로컬 글꼴 재감지]와 같은 이벤트(`source: 'options-dialog'`)로 다시 그립니다.
    - 브라우저 참여자의 `local()` 확인으로는 한컴 폴더에만 있는 글꼴을 찾지 못합니다(**미확인**: Windows에서 실측하지 않음).
    - **검증(2026-12-15)**: 직원 PC(한컴오피스 2022)에서 0.6.1 전용 프로그램으로 HY울릉도M이 한글 2022처럼 굵게 보였습니다(0.6.0까지는 얇게 보임). 단위 테스트 `tests/unit/fonts.test.ts`(한컴 폴더 찾기 순서, 같은 이름이면 한컴 쪽).
  - **추가(0.8.0)**: 다른 직원 PC(한컴오피스 2022, 같은 `…\Shared\TTF\All\HYWULM.TTF`)의 **참여자** 창에서 HY울릉도M이 다시 얇게 보였습니다(2026-12-15).
    - 원인: studio는 감지한 글꼴 파일을 적재할 때 바이트의 SHA-256으로 이름을 붙입니다(`core/declared-font-environment.ts`, `core/declared-host-font-programs.ts`의 `crypto.subtle.digest`). 참여자는 편집기를 `http://<호스트 LAN 주소>`(중계 포함)에서 열므로 `crypto.subtle`이 없습니다. 그래서 예외가 나고, 예외가 삼켜져 글꼴이 적재되지 않았습니다. 감지는 되므로 목록에는 보였습니다. 호스트(`127.0.0.1`)는 보안 컨텍스트라 문제가 없었습니다. 0.6.1 확인은 호스트 창에서 한 것으로 보입니다.
    - 해결: 어댑터의 `installDigestOnInsecurePages()`가 studio보다 먼저 `crypto.subtle`에 SHA-256 `digest`만 채웁니다(`@noble/hashes`). 다른 SubtleCrypto 메서드는 그대로 없습니다. `session.ts`의 digest 보고는 예전처럼 보안 컨텍스트에서만 보냅니다.
    - 재현(Linux chrome-headless-shell, 2026-12-15): 시스템에 없는 이름의 시험 글꼴을 전용 프로그램 글꼴 목록처럼 넣고, `http://192.168.x.x`로 참여했습니다.
      - 수정 전: 감지 1개, `document.fonts`에 적재 없음, 조판도 달랐습니다.
      - 수정 후: `시험울릉도M:loaded`. 캔버스 글꼴 지정과 화면 픽셀이 `127.0.0.1`(보안 컨텍스트) 참여자와 같았습니다.
      - Windows 참여자 창에서 굵게 보이는지는 실기 확인이 필요합니다.
  - **대체 글꼴(0.8.0, `patches/0002-substitute-fonts-for-missing-faces.patch`)**: 브라우저 참여자처럼 원래 글꼴이 없는 PC를 위해, 사용자가 비교 페이지로 고른 글꼴(2026-12-15)을 studio의 웹폰트 공급 목록(`core/generated/font-rule-projections/webfont-supply.ts`)에 넣었습니다.
    - 매핑: HY울릉도M(`HYwulM`) → Cafe24Ssurround, HY헤드라인M → NanumGothic-ExtraBold(기존 NotoSansKR-Bold), 휴먼명조(`HumanMyeongJo`) → RHWPPublicBatang, 맑은 고딕 → NotoSansKR-Regular(기존 Pretendard), 한컴 윤고딕 240 → Pretendard-Medium. 모두 이미 번들된 파일이라 새 글꼴 파일은 없습니다.
    - 원 규칙 장부(`assets/font-rules/font_rule_registry_v2.json`)는 해시와 검증 기록으로 묶여 있고 실행 중 목록은 `Object.freeze`라서, 어댑터가 아니라 생성 결과 파일을 패치합니다. rhwp를 올리면 생성 파일이 바뀌므로 패치를 다시 확인합니다.
    - 글자 폭은 엔진의 글꼴 메트릭(`layout-metric`)을 쓰므로 줄바꿈은 바뀌지 않고 그리는 모양만 바뀝니다.
    - 확인(Linux chrome-headless-shell): 참여자(`http://192.168.x.x`)에서 다섯 글꼴 모두 고른 파일이 적재되고 그 모양으로 그려졌습니다. 같은 이름의 설치 글꼴이 있으면(전용 프로그램 글꼴 목록에 넣어 흉내) studio가 "OS 폰트 감지"로 그것을 쓰고 대체 파일은 적재하지 않았습니다.
  - **검증**: 실제 Electron 45.7.0(Linux, `--ozone-platform=headless`)을 참여자(`http://192.168.x.x`)와 호스트(`127.0.0.1`)로 띄웠습니다. 두 경우 모두 설치 글꼴이 감지되었고(2711개) 본문에 그 글꼴로 그려졌습니다. 이름이 한글인 시험 글꼴(`시험울릉도M`/`SihumWulM`)도 같았습니다. 이전 방식은 참여자에서 감지 자체가 되지 않았습니다. 단위 테스트 `tests/unit/fonts.test.ts`.
  - 화면 없는 Electron에서는 창 크기가 0이라 첫 쪽을 그리지 못합니다. 자동화할 때는 CDP로 뷰포트를 지정합니다.

## 12-1. 모양 복사 (Alt+C, 0.8.2)

`format-copy.ts`가 `edit:format-copy`·`edit:format-paste`를 `beforeCommand`에서 가로챈다(Alt+C, 도구 상자, 오른쪽 단추 메뉴 모두 `CommandDispatcher.dispatchWithResult`를 지남). `rhwp-adapter.ts`가 쓰는 InputHandler 내부(업그레이드 때 다시 확인):

- `ih.copyFormatAtCursor()`(private): 커서 위치의 글자·문단·셀 모양을 `ih.formatCopyState = {charProps, paraProps, cellProps?}`에 넣는다(`fontId` 처리 포함).
- `ih.formatCopyState`: 업스트림의 `hasCopiedFormat()`과 메뉴의 `canExecuteFormatPaste`가 읽는다. 우리는 적용 뒤 다시 채워 "계속 기억"한다(업스트림은 한 번 붙이면 `null`).
- `ih.performFormatPaste()`: 글자 블록은 `applyCharPropsToRange`·`applyParaPropsToRange`, F5 셀 블록은 `applyCopiedCellPropsToSelection`(snapshot 작업, 중첩 표 셀은 미지원). 모두 `executeOperation`을 지나므로 잠금 게이트·기록·되돌리기가 그대로다. 적용되면 `formatCopyState`가 `null`이 된다(적용 여부 판단에 씀).
- `ih.cursor.isInCellSelectionMode()`, `hasSelection()`, `getPosition().parentParaIndex`(셀 안), `ModalDialog`(`@/ui/dialog`, 창 바탕).

## 12-2. 빈 줄의 글자 크기 (Ctrl+] / Ctrl+[, 0.8.3)

한글은 글자가 없는 문단에서 블록 없이 글자 모양을 바꾸면 그 문단(문단 끝 모양) 자체를 바꾼다. 그래서 빈 줄의 높이가 글자 크기를 따라 바로 바뀐다. rhwp-studio는 블록이 없으면 `stagePendingCharShape`로 "다음 입력 서식"만 예약해서(#4162) 빈 줄이 그대로였다. `ApplyCharFormatCommand`도 `to <= from`인 문단을 건너뛴다. 엔진은 이미 된다: `Paragraph::char_shape_range_bounds`가 글자 없는 문단의 `0..0`을 문단 전체로 보고, `applyCharFormat`이 줄 배치를 다시 계산한다(셀 `applyCharFormatInCellByPath`·`setCharShapeId*`도 같은 경계).

- **결정**: 어댑터가 `InputHandler.prototype.applyCharFormat`(private, 툴바 `format-char`, `adjustFontSize`, 굵게 등 토글이 모두 지남)을 감싼다. 선택·F5 셀 블록이 없고 머리말·꼬리말·각주가 아니며 캐럿 문단 길이가 0이면(`getParagraphLength` / `getCellParagraphLengthByPath` + `cellPathForEdit`), 대기 서식을 비우고 `EmptyParagraphCharFormat` 명령(type `applyCharFormat`)을 `executeOperation({kind:'command'})`로 실행한다. 실행은 `applyCharFormat(…, 0, 0, props)`, 되돌리기·다시 실행은 전후 `charShapeId`(`getCharPropertiesAt` / `getCellCharPropertiesAtByPath`의 offset 0)를 `setCharShapeId*`로 되돌린다(`setCharShapeRuns`는 `start == end`에서 아무것도 안 하므로 못 씀). 모두 A 연산(`format`)이라 다른 참여자에게 그대로 전해진다.
- `adjustFontSize`도 감싼다: 블록 없이 대기 서식에 `fontSize`가 있으면 거기서 1pt씩 센다(업스트림은 캐럿 앞 글자를 다시 읽어 한 단계만 바뀜).
- 키맵이 `Ctrl+[`/`Ctrl+]`를 물리 키(`BracketLeft`/`BracketRight`)로 받아 `format:font-size-decrease`/`-increase`를 실행한다(업스트림은 `e.key`로 맞추므로 IME 조합 중 `Process`면 놓침). 조합 중이면 확정 뒤 실행한다.
- 쓰는 내부: `ih.getNonEmptySelection()`, `ih.getSelectedCellBlock()`, `ih.getPendingCharShape()`, `ih.pendingCharShape`/`pendingCharShapeAnchor`, `cellPathForEdit`(`@/engine/command`).
- 참고(업스트림 동작): 표 칸의 글자를 키워도 세션 안에서는 표 개체의 저장 높이(`getControls`의 `Height`)가 그대로이고, 저장한 파일을 다시 열면 새로 잰다. 업스트림 `ApplyCharFormatCommand`(글자가 있는 칸)도 같다.

## 12-3. 편집마다 도는 글자 폭 준비 (0.9.1)

- **현상(사용자 보고 2026-12-17)**: 태블릿에서 삭제 키를 누르고 있으면 지워지는 속도가 손을 따라가지 못하고 몇 초씩 밀린다.
- **원인**: 편집 한 번마다 `CanvasView`가 `WasmBridge.prepareCanvasMetrics()`를 부르고, 그 안의 `HwpDocument.collectCanvasMetricRequests()`(Rust `collect_canvas_metric_requests`)가 문서의 모든 문단을 훑는다. 공동편집과 상관없는 rhwp 동작이다.
  - 91쪽 보고서(`tests/fixtures/pr8734/employment_service_interim_report.hwp`)에서 CPU를 6배 느리게 하고 120번 지우면(초당 30번) 공동편집 편집기는 45.8초, rhwp-studio 단독은 41.5초가 걸렸다(이상값 4.0초). 그중 40초가 이 함수였다.
  - 전송 지연과는 무관하다. 편집은 이미 0.4초 쉬는 틈마다 묶어서 보내고, 문단 잠금은 응답을 기다리지 않는다. 왕복 300ms 프록시를 넣어도 120번 지우기는 4.05초로 같았다.
- **대응(`rhwp-adapter.ts` `coalesceCanvasMetrics`, 업스트림은 고치지 않음)**:
  - 편집 화면은 이 준비 없이 바로 다시 그려진다. 이 준비는 새로 쓰인 글자의 폭을 다듬기만 한다.
  - 키·입력 이벤트가 300ms 안쪽 간격으로 이어지는 동안(타이핑, 누르고 있는 키), 편집이 부른 준비에는 바로 "바뀐 것 없음"(`false`)으로 답한다. 이것은 rhwp가 앞선 준비를 버릴 때와 같은 상태다.
    간격은 처리 시각이 아니라 `event.timeStamp`로 잰다. 처리 시각으로 재면, 느린 기기에서 처리가 밀린 만큼 간격이 벌어져 잇따른 편집으로 잡히지 않았다.
  - 편집이 300ms 멈추면 `document-view-changed`로 한 번 다시 준비하고 다시 그린다. 계속 편집하더라도 2초에 한 번은 준비한다. 문서 열기, 글꼴 변경처럼 편집이 부르지 않은 준비는 그대로 둔다.
  - 결과: 같은 조건에서 5.5초. 누르고 있는 동안 준비는 4번 돌고 117번 건너뛰었으며, 화면은 0.5초마다 계속 다시 그려졌다. e2e의 초당 10타 100타에서는 준비 6번, 건너뜀 96번(`__rhwpCowork.canvasMetricStats()`).
- rhwp를 올릴 때 다시 볼 것:
  - `prepareCanvasMetrics(backend, isCurrent, editedPage)`의 이름과 반환값(`Promise<boolean>`)
  - `document-page-invalidated`, `document-changed`, `document-view-changed`가 `CanvasView`에서 하는 일
  - 업스트림이 이 준비를 스스로 묶게 되면 이 감싸기를 뺀다.

## 12-4. 각주 안 입력 (2026-12-22)

- **증상**: 공동편집에서 각주 안에 글자를 치면 모든 키가 "문서 전체에 영향을 주는 편집입니다"로 거절됐습니다(빈 문서에서도). 처음부터 있었고 E2E에 각주가 없어 드러나지 않았습니다.
- **원인**: op-catalog의 `footnote` 주소(`insertTextInFootnote` 등)는 각주를 표 칸처럼 `path: [{ para, ctrl, cell: 0 }]`로 적습니다. 기록할 때 문단 길이·글자를 셀 API(`getCellParagraphLengthByPath`, `getTextInCellByPath`, `getCellParagraphCountByPath`)로 읽는데, rhwp는 각주에 대해 "controls[n]가 표/글상자/그림 캡션이 아닙니다"로 거절합니다. 그래서 주소를 못 만들고 C 연산으로 바뀌어 거절됐습니다.
- **고침**: 어댑터 `paraCount`·`paraLength`·`paraText`가 셀 API가 거절하면 `getFootnoteInfo(sec, para, ctrl)`(`{paraCount, texts}`)로 읽습니다(`noteTexts`, 셀이 먼저). rhwp는 이 글들에서 `\`와 `"`만 이스케이프하므로 제어 문자(탭 등)를 이스케이프한 뒤 파싱합니다. 길이는 글자 수(Rust `chars`)로 셉니다.
- **확인**: 호스트가 각주를 넣고 두 문단을 치면 참여자에게 같은 글이 보입니다(E2E `typing in a footnote`). 되돌리기도 같습니다.
- **참고(rhwp, 고치지 않음)**: 각주가 든 문단에서 `Ctrl+End` 뒤 `Enter`를 누르면 문단이 한 글자 앞에서 나뉩니다(`moveToDocumentEnd`가 글자 길이로 캐럿을 두는데 `Enter`는 한 칸 앞에서 나눔). `End`는 맞습니다.

## 12-5. 누름틀 넣기와 조판 부호 (patches/0003, 2026-12-22)

- **증상**: 양식으로 시작한 뒤 [필드 입력]이 "명령을 완료하지 못했습니다. 편집 상태를 복구했습니다."로 실패했습니다.
- **원인**: rhwp `insert_field_in_para`는 새 누름틀의 컨트롤 번호와 원시 위치를 `raw_slot_gaps`로 셉니다. 이 함수는 하이퍼링크·자동 번호·새 번호 지정·덧말·글자 겹치기·알 수 없는 컨트롤이 있는 문단을 "원시 슬롯 위치를 확인할 수 없습니다"로 거절합니다. 한글 문서는 쪽 번호를 새로 시작하려고 첫 문단(제목 줄)에 **새 번호 지정**을 두는 일이 많습니다. 샘플(biz_plan.hwp, kps-ai.hwp)에서 거절된 본문 문단은 모두 새 번호 지정이 있는 문단이었습니다(원본·HWPX 왕복 모두).
- **패치(`patches/0003-click-here-field-in-numbered-paragraphs.patch`, `field_query.rs`)**:
  - 새 번호 지정은 자리표 없는 순수 8유닛 슬롯입니다(HWP5 `0x0015`, HWPX `newNum` 파서 주석, `control_text_positions` [#3466] 주석). 감추기·책갈피처럼 거절하지 않습니다. `raw_slot_gaps`를 같이 쓰는 하이퍼링크·메모 넣기도 이 문단에서 됩니다.
  - 자동 번호(`0x12`)는 슬롯 시작 자리에 공백 자리표 한 글자를 남깁니다. 누름틀 넣기에서만(`slot_gaps(para, true)`) 그 글자에서 다음 글자까지가 8의 배수인 공백을 번호 슬롯으로 셉니다. 마지막 글자는 `control_text_positions`와 같은 말미 판별(문단 끝 표시 앞에 8유닛이 남은 마지막 공백)을 씁니다. 찾은 자리표 수가 자동 번호 수와 다르면(막 넣고 저장하지 않은 번호 등) 그대로 거절합니다.
  - 자동 번호 **바로 뒤**에는 넣지 않습니다("자동 번호 바로 뒤에는 누름틀을 넣을 수 없습니다. 한 칸 띄우고 넣어 주세요."). 넣으면 자리표의 stride가 8을 넘어 rhwp의 `control_text_positions`(stride 정확히 8을 요구)가 번호 자리를 알아보지 못합니다.
  - 하이퍼링크·덧말·글자 겹치기·알 수 없는 컨트롤은 그대로 거절합니다(이유를 모름).
  - 시험: `field_query.rs`의 `cowork0003_tests` 세 개(새 번호 지정 문단의 처음·가운데·끝, 자동 번호의 앞·뒤·떨어진 자리와 말미 번호, 샘플 두 문서의 모든 본문 문단). 넣은 뒤 HWP·HWPX로 저장해 다시 열어 글자·번호 컨트롤 자리·누름틀 자리를 봅니다. Docker `rhwp-wasm` 이미지에서 `cargo test -p rhwp --lib cowork0003`(이 checkout에는 `samples/` 일부가 없어 그 파일을 읽는 업스트림 시험 몇 개는 패치와 상관없이 실패합니다).
  - 한글에서 다시 열어 누름틀과 새 번호·자동 번호가 그대로인지는 Windows에서 확인해야 합니다.
- **편집기**: rhwp가 그래도 거절하면 어댑터 `installFieldInsertReasons`가 이유를 알립니다(자동 번호 바로 뒤, 하이퍼링크·덧말·글자 겹치기 문단). rhwp의 "명령을 완료하지 못했습니다" 알림은 그대로 함께 뜹니다.

## 12-6. 실패한 편집과 편집 차단, 대화상자 초점, 줄 간격 단위 (2026-12-30)

- **편집 차단**: `core/command-error.ts`의 `CommandErrorBoundary`는 편집이 예외로 끝나고 문서가 온전하다고 증명하지 못하면(`INTEGRITY_UNKNOWN`) `blockedSession`에 지금 문서 세션을 적는다. 그 뒤 모든 편집(글자, Enter, 되돌리기)은 아무 말 없이 버려지고, 문서를 다시 불러와 세션이 바뀌어야 풀린다. 공동편집에서는 거절(다른 사람의 문단, 문서 잠금 없음)이 흔해서 한 번의 거절이 영구 정지가 됐다. 재현: 혼자서 수정(덮어쓰기) 모드로 글자를 친 뒤 `Ctrl+Z` → `restoreDeleteFragment`(C급)가 거절됨 → 정지.
- **우리 처리**(`rhwp-adapter.ts` `installEditRecovery`): 바꾸기 전에 거절됐거나(`capture.ts` `refusedCleanly`) 자체 스냅샷이 되돌렸으면 차단을 바로 푼다. 아니면 `session.reload()`로 호스트의 문서를 다시 불러오고 커서·스크롤을 되돌린다. `CommandHistory.undo/redo`는 실패한 항목을 버리므로 거절된 것은 다시 넣는다.
- **작업(operation) 밖의 문서 단위 호출**: 머리말의 쪽 번호·쪽수·파일 이름 필드(`insertFieldInHf`)는 `executeOperation`을 거치지 않아 `beforeCommand`에서 문서 잠금을 먼저 받는다(`HF_DOC_COMMANDS`).
- **대화상자 초점**: 문단 모양과 셀 나누기는 `show()`가 초점을 옮기지 않아 키가 뒤의 문서로 들어갔다(`Esc`는 overlay의 keydown이라 안 닫힘). 글자 모양·개체 속성(50 ms)·계산식(100 ms)은 늦게 옮겨 그 전에 누른 글자 키를 이긴다(`goToField`가 150 ms 막음). 문자표는 일부러 문서에 둔다.
- **줄 간격 단위**: 문서는 고정 값·여백만 지정·최소를 pt x 200으로 두는데(편집 엔진 주석 "HWP5 저장값 4000 → 20pt") 문단 모양 대화상자는 pt x 100으로 썼다(20 pt → 10 pt). `format:line-spacing-*`는 종류를 보지 않고 %로 바꿨다(20 pt → 23 %). 위로 올릴 때 다시 확인한다.
- **IME 뒤의 단축키**: 한글 입력 상태에서는 keydown의 `key`가 "Process"이거나 조합 중(`isComposing`)이라 studio는 Ctrl 단축키 일부만 받는다. 머리말·꼬리말·각주와 F5 셀 블록에서는 되돌리기·모두 선택 등만 통과시킨다.
- **남은 studio 쪽 한계**(고치지 않음): 쪽 테두리/배경 창은 두 탭의 "적용 쪽" 단추가 같은 이름을 써서 [테두리] 탭에 고른 것이 표시되지 않는다(적용은 됨). 글자 모양의 "글꼴에 어울리는 빈칸", 표 속성의 "자동으로 나뉜 표의 경계선 설정"은 저장되지 않는다. 각주 안의 글자 모양은 적용되지 않는다.

## 12-7. 마우스로 표 크기 바꾸기 (2026-12-30)

- **studio가 하던 것**: 칸 사이의 선 끌기(`startResizeDrag`/`finishResizeDrag`)와, 표를 선택했을 때 그려지는 점 8개. 점은 그리기만 하고 끌어도 아무 일이 없었다. 선 끌기도 아래에서 어긋났다.
  - 한 쪽의 칸만 알아서, 여러 쪽에 걸친 표는 다른 쪽의 칸 너비가 그대로 남았다.
  - 행 높이는 저장값에 더하기만 했다. 한글 파일은 높이를 0으로 적는 일이 많고 엔진은 내용에 필요한 높이로 그리므로, 화면만큼 움직이지 않았다.
  - 왼쪽·위쪽 바깥 테두리에는 조정할 칸이 없어 누름만 받고 아무것도 하지 않았다(오른쪽·아래쪽은 누르면 표가 선택됨).
- **우리 처리**(`rhwp-adapter.ts` `installTableMouse`, 계산은 `table-size.ts`): 표의 모든 쪽 칸을 읽고(`getTableCellBboxesByPath`), 그려진 높이를 기준으로 바꾸고, 다시 재서 모자란 만큼 고친다(최대 3번). 점 끌기는 `startTableHandleDrag`가 새로 한다. 바깥 테두리는 네 방향 모두 누르면 표가 선택된다.
- **잠금**: 끄는 표가 커서가 있는 표와 다를 수 있어, 작업마다 대상 표를 적어 두고(`operationTable`) 그 표를 잠근다.
- **한계**: 중첩된 표는 엔진이 바깥 칸보다 넓히지 않는다. 칸은 `MIN_CELL`(200 HWPUNIT) 아래로 줄지 않는다.

## 12-8. 표와 셀 블록의 복사·잘라내기·붙여넣기 (2026-12-30)

- **문제**: studio의 HTML에는 칸 크기가 없어 붙인 표가 쪽 너비로 펴졌다. F5/마우스 셀 블록의 `Ctrl+X`/`Ctrl+C`는 셀 블록의 키 처리에서 버려져 클립보드 이벤트까지 가지 않았다.
- **싣는 것**(`table-clip.ts` `buildClip`): 엔진은 한글이 클립보드 HTML에 넣는 문서 모델(`[data-hwpjson]`, `src/document_core/hwpjson`, HWPX를 JSON으로 옮긴 것)을 한 번의 편집으로 붙일 수 있다. 우리 표도 이 모델로 써서 HTML 주석 `data-rhwp-model`에 싣는다. 이름을 바꾼 까닭은 studio가 `[data-hwpjson]`을 보면 우리보다 먼저 처리하기 때문이고, 본문에 붙일 때 원래 이름으로 되돌려 넘긴다. 셀 블록이면 `data-rhwp-cells`도 붙는다. 다른 프로그램에는 HTML과 탭으로 나눈 글이 간다.
- **모델에 말이 없는 것**(그러데이션, 문단 번호, 캡션 …)은 모델 옆 `rhwp`에 적어 두고 붙인 뒤 같은 편집 안에서 되살린다(`restoreLooks`). 모양 번호를 그대로 쓰므로 같은 문서 핸들일 때만(`docName()`).
- **칸 안에 붙일 때**: 엔진은 칸 안의 붙여넣기에서 표를 글로 편다. 그래서 표를 새로 만들어 칸마다 채운다(`buildTable`/`fillCell`, 작업 `pasteCellTable`). 셀 블록은 커서 칸부터 채운다(`pasteCellBlock`). 다른 문서에서 온 것은 칸마다 HTML로 넣는다(`putForeign`). 모두 `runInBatch` 안에서 하는 스냅샷 작업 하나다: 밖에서 하면 호출마다 쪽을 다시 나눠(무거운 문서는 0.7초씩) 멈춘 것처럼 된다.
- **여러 칸에 걸친 색과 선**(2026-12-31, "하나의 셀처럼 적용", HWPX `cellzone`): 칸이 아니라 표에 따로 저장되고, 칸 자신의 속성(`getCellOwnPropertiesByPath`)에는 없다. 그래서 복사하면 색이 사라졌다. 그릴 때는 구역을 먼저 칠하고 칸의 색을 그 위에 칠하며, 구역의 선은 칸의 선보다 앞선다. 엔진의 `hwpjson`도 구역을 읽지 않는다(`body.rs`의 "표본 없음").
  - 구역 목록을 주는 함수가 없다. `getCellPropertiesByPath`는 칸에 보이는 맨 위 구역의 모양을 주므로 두 값의 `borderFillId`가 다르면 구역이 있는 칸이다. 범위는 `applyCellBorderFillIdsByPath`에 "이 범위의 구역을 없애라"와 늘 거절되는 항목(`id: 0xffff`)을 함께 주어 알아낸다: 오류가 `borderFillId`를 말하면 그런 구역이 있고, "제거할 zone"이면 없다. **엔진은 전부 검사한 뒤에 적용하므로 문서는 바뀌지 않는다**(내보낸 문서가 같은 것으로 확인). 기록에 남지 않게 `callOriginal`로 부른다. 찾는 일은 `findZones`, 심는 일은 `putZones`(같은 문서면 모양 번호, 아니면 `setCellZonePropertiesByPath`).
  - 셀 블록을 다른 칸에 붙일 때(`pasteCells`)는 글자만 옮겼다. 이제 `pastedLook`(색, 선, 세로 정렬, 안쪽 여백)과 구역도 옮긴다. 칸 크기, 제목 줄, 칸 보호는 옮기지 않는다. 색 없는 칸을 구역 안의 칸에 붙이면 그 구역의 색이 계속 보인다.
  - `KTX.hwp`(studio의 예제)의 구역 표 5개(238칸, 구역 107칸 포함)를 붙여 칸마다 같은 것을 확인했다. 복사는 60 ms.
- **한글에서 복사한 것**(2026-12-31): ① 칸 안에서는 아무것도 붙지 않았다. studio가 문서 모델 붙이기를 포기할 때 `null`(바뀐 것 없음)이 아니라 `undefined`를 돌려줘 커서 위치가 지워지고, 이어지는 `pasteHtml`이 자리 없이 불려 허브가 `invalid`로 거절했다. `keepingCaret`이 `null`로 바꾼다. ② 본문에 붙인 표에서 구역의 색은 엔진이 버리므로, 색 없이 들어간 칸에 한글이 함께 준 HTML의 배경색을 준다(`colourFromHtml`, 흰색은 빼고, 칸 수가 같은 표만). 실제 한글의 클립보드가 아니라 우리 모델을 한글 이름으로 바꾼 것으로 시험했다.
- **자리 세기**: `getControlCodes`의 `offset`은 글자 자리다. 단, 글자가 없는 문단에서는 개체 수를 센다. 커서 자리는 줄 안의 개체를 한 글자로 센다(`paraMarks`의 `offset`과 `at`).
- **그림**: 잘림은 그림 속성에 "원래 크기에서 잘라 낸 양"으로 나오지만, 실제 기준은 따로 저장된 전체 크기(`imgDim`)이고 속성에는 없다(원래 크기는 픽셀당 100, 잘림은 75인 파일이 많음). 쪽 정보(`getPageFlowImageOps`, 없으면 `getPageLayerTree`)의 `crop` 옆 `originalSizeHu`에서 읽는다(`cropReferences`). `getPageLayerTreeWithProfile`은 화면 글꼴 폭을 쓰는 문서에서 거절되므로 쓰지 않는다. 회전한 그림의 `width`/`height`는 돌린 뒤의 바깥 상자라, 돌리기 전 크기를 되돌려 계산한다(`uprightSize`). 엔진은 저장 행렬이 있으면 대칭·회전을 행렬에서 읽으므로 행렬도 맞게 쓴다. 투명도는 모델에서 0~255다. 칸 안에는 `insertPictureInCell`로 넣는다(`insertPicture`에 칸 경로를 주면 바깥 표 옆에 들어감).
- **엔진의 한계**: 중첩 표에는 캡션을 달 수 없다. `createTableInCellByPath`는 빈 문단이면 뒤에 빈 문단을 하나 더 만든다. 캡션 번호 바로 뒤의 빈칸을 지우면 번호가 사라진다.
- **메뉴의 [붙이기]**는 `execCommand('paste')`라 브라우저가 막는다(rhwp도 같음). 잘라내기·복사 메뉴는 된다.
- **하이라이트**: 글자마다 자리를 재는 하이라이트가 칸 200개짜리 표에서 입력마다 1.25초 걸렸다. 한 표에 30 ms(`TABLE_BUDGET_MS`)를 넘기면 칸 단위로 칠한다(`overlays.ts`, 0.02초).
- 위로 올릴 때: 위 이름들과 `hwpjson`의 필드(`body.rs`)가 그대로인지, 엔진이 칸 안의 표 붙여넣기를 하게 됐는지, 구역 목록을 주는 함수가 생겼는지(없으면 `applyCellBorderFillIdsByPath`가 여전히 전부 검사한 뒤 적용하고 오류 문구가 같은지) 본다. 시험은 `tests/unit/table-size.test.ts`, `table-clip.test.ts`, e2e `--tables`.

## 12-9. 셀 높이를 같게 / 셀 너비를 같게 (2026-12-30)

- **문제**: studio의 메뉴에 두 명령(`table:cell-height-equal`, `table:cell-width-equal`)과 단축키 표시 H·W가 있지만, 늘 흐리게 나오고 실행할 내용도 없다("HWP/HWPX cannot persist independent per-row or per-column geometry"). 셀 블록의 글자 키는 S와 M만 받는다. 엔진에는 한글처럼 나누는 `equalizeTableCellSizes(sec, ppi, ci, startRow, startCol, endRow, endCol, 'width'|'height')`가 있다.
- **우리 처리**(`rhwp-adapter.ts` `installEqualCells`/`equalBlock`, 계산은 `table-size.ts` `equalRefusal`/`equalCells`): 두 명령의 `canExecute`와 `execute`를 채운다. H·W 키는 `hwp-keymap.ts` `CELL_BLOCK_KEYS`가 글쇠 자리로 받는다(한글 입력 상태의 "Process" 포함). 같은 표에 L·C(`table:border-each`의 테두리·배경 탭), B·F(`table:border-one`의 테두리·배경 탭), P(`table:cell-props`)도 있다(2026-12-31, 전에는 글자가 칸에 써졌다). 근거는 [한컴의 단축키 일람](https://help.hancom.com/hoffice/webhelp/9.0/ko_kr/hwp/view/toolbar/shortcut(table).htm)의 "셀 블록 상태에서". A(표 자동 채우기)는 rhwp에 기능이 없다. 스냅샷 작업 하나(`equalizeTableCells`)이고 표 하나만 잠근다(`REGION_SNAPSHOTS`).
- **칸 번호가 바뀐다**: 엔진은 표의 줄을 새로 나눠 블록 밖의 칸을 제자리에 두므로, 칸 번호가 새로 매겨진다(결과의 `cellMap`: 옛 번호 → 새 번호). 커서와 셀 블록은 이 표로 옮긴다. 블록은 studio가 커서를 되돌린 뒤라야 하므로 `queueMicrotask`에서 다시 잡는다.
- **높이는 그려진 높이로 나눈다**: 엔진은 문서를 불러올 때의 줄 높이를 따로 기억해 두고 쓰는데, PC마다 불러온 때가 달라 결과가 갈린다. 그래서 먼저 첫 칸 하나를 "너비"로 나눠(바뀌는 것 없음) 그 기억을 지운 뒤 높이를 나눈다. 줄마다 칸 경계가 다른 표에서는 이 앞 호출이 거절되지만 무시해도 된다.
- **PC마다 다를 수 있는 결과**(`WireCall.expect`): 폭 정보가 없는 글꼴은 화면에서 잰 폭으로 줄을 나누므로, 다른 PC에서는 한 줄이 더 생겨 칸 순서까지 달라질 수 있다. 그래서 호출에 결과(엔진의 답과 모든 칸의 저장 높이, `drawnOutcome`)를 실어 보낸다. 받는 PC의 결과가 다르면 `remote-apply.ts` `exec`가 예외를 내고 그 PC만 문서를 다시 불러온다. 허브는 이런 호출을 다시 실행할 수 없는 것으로 보고 곧바로 새 바탕을 받는다(`trackHandles`). 바탕을 만들던 PC가 다시 불러오겠다고 하면 다음 사람에게 맡긴다(`resync` → `nextProvider`). 불러올 때의 재실행은 모두 같은 바탕에서 시작하므로 `expect`를 보지 않는다.
- **칸 안에 든 표**: 엔진에 경로를 받는 함수가 없다. `resizeTableCellsByPath`로 블록이 걸친 줄(열) 전체를 같은 크기로 한다(`equalTracks`). 그 줄(열)에 병합한 칸이 있으면 거절한다.
- **쓰지 않은 방법**: 줄 높이를 모두 못 박은 뒤 나누면 여러 쪽에 걸친 큰 표에서 엔진이 멈췄다(`f64 clamp min > max`).
- **확인**: 엔진을 Node에서 직접 불러 업스트림 시험 문서의 표에 써 보았다. 높이 211개와 너비 289개에서 엔진만 쓴 결과와 같았고, 다른 것은 손상된 시험 파일 `template/empty-step2_saved_err.hwp`의 표뿐이었다. 시험은 `tests/unit/table-size.test.ts`, `hub.test.ts`, e2e `--tables`.
- 위로 올릴 때: studio가 두 명령을 스스로 채웠는지, `equalizeTableCellSizes`의 인자와 `cellMap`, 줄 높이 기억을 지우는 방법이 그대로인지 본다.

## 12-10. 문서를 바꾸지 않는 묶음 (2026-12-30)

- 엔진에는 문서 내용이 아닌 상태를 다루는 호출이 있다: 커서가 든 누름틀(`setActiveField*`/`clearActiveField`, 그냥 클릭해도 불림), 되돌리기용 스냅샷과 조각(`saveSnapshot`, `capture*`, `discard*`). 핸들을 맞추려고 이것도 모두에게 보낸다.
- **문제 둘**: ① 누가 문서 잠금을 쥔 동안(스냅샷 작업의 되돌리기 중과 그 뒤 0.8초) 다른 사람이 클릭만 해도 허브가 `locked`로 거절해, 그 사람의 문서를 다시 불러왔다. ② 내 편집 때문에 상대의 되돌리기 기록이 비면 상대 PC가 `discardSnapshot`을 보내고, 그것이 원격 편집으로 세어져 내 되돌리기 기록까지 비었다. 표를 만든 사람과 함께 쓰면 표 편집 직후의 `Ctrl+Z`가 "다른 사용자의 편집으로 되돌리기 기록을 비웠습니다"로 끝났다.
- **처리**: `changesNothing(steps)`(`packages/protocol/src/ops.ts`)인 묶음은 잠금을 보지 않고(`sequencer.ts` `submit`), 받는 쪽은 실행만 하고 되돌리기 기록과 화면을 그대로 둔다(`remote-apply.ts` `applyRemote`). 이런 호출을 새로 카탈로그에 넣을 때는 이 함수의 이름 목록에도 맞는지 본다.
- **가려져 있던 것**: 남이 문서 잠금을 쥔 동안 커서를 옮기면 새 문단의 잠금을 받지 못하고, 잠금이 풀린 뒤에도 다시 청하지 않았다(①의 다시 불러오기가 우연히 새로 받게 했다). 이제 `gates.ts`가 이를 기억했다가(`missed`) 문서 잠금이 끝나면 커서의 문단을 청한다. 시험은 e2e `--locks`.
- **자리를 비운 사람의 잠금**(2026-12-31): studio는 남의 편집을 반영할 때마다 커서를 다시 그리며 `cursor-rect-updated`를 낸다. 우리는 이것을 커서 이동으로 받아 문단 잠금을 청했으므로, 자리를 비워 풀린 잠금을 남이 어디서든 한 글자만 쳐도 다시 잡아 최대 60초 동안 막았다(문서에 들어오기만 한 사람도 같음). 이제 `idleLockMs` 넘게 키도 단추도 누르지 않은 PC는 커서 때문에 잠금을 청하지 않는다(`gates.ts` `lastInput`). 키를 누르거나 클릭하거나 명령을 내리면 바로 청한다. e2e가 드물게 "only edits after the checkpoint are highlighted"에서 실패하던 까닭이다.

## 12-11. 셀 테두리/배경: 선을 넣을 자리, 바뀐 것만 적용 (2026-12-31)

- **문제**(`ui/cell-border-bg-dialog.ts`, 재현으로 확인): 한글은 블록의 바깥 선과 안쪽 선을 따로 고르는데, studio는 네 변의 선을 고른 칸 모두에 똑같이 넣는다. 그래서 [바깥쪽]이 [모두]와 같고 [안쪽]은 아무 일도 하지 않으며, 가운데 단추가 없다. [선 모양 바로 적용]은 연결된 곳이 없고 굵기는 0.4 mm까지만 있다. 또 [확인]은 늘 세 탭의 값을 모두 보내므로, **선만 바꿔도 모든 칸이 첫 칸의 배경색과 대각선을 받았다.** "하나의 셀처럼"도 같다.
- **우리 처리**: 계산은 `cell-borders.ts`(순수), 테두리 탭의 화면은 `border-dialog.ts`, 연결은 `rhwp-adapter.ts` `installCellBorderDialog`. 배경·대각선 탭과 창 자체는 studio 것이다. 만들다가 오류가 나면 studio의 원래 탭을 쓴다.
  - 단추의 뜻(누르면 새 선, 다시 누르면 전 모양, [선 모양 바로 적용])은 [한컴 도움말의 "셀 테두리"](https://help.hancom.com/hoffice120/ko-KR/Hwp/table/cellborder/cellborder(border).htm)를 따랐다.
  - 손댄 탭만 적용한다(`used`). 배경과 대각선의 값은 studio의 `onConfirm`을 그대로 부르되 명령을 실행하지 않고 받아서 읽는다.
  - 칸마다 선이 다르므로 `CellLinesCommand`가 studio의 `SetCellBorderFillCommand`를 물려받아, 칸마다 자기 선만 보내게 한다. 보내지 않은 키는 그 칸의 값으로 남고, 맞닿은 옆 칸의 선은 엔진이 함께 바꾼다.
- **구역의 선이 칸의 선을 가린다**: "하나의 셀처럼" 넣은 선은 표에 저장되고 칸의 선 위에 그려진다(12-8). 그 뒤에 칸마다 선을 바꾸면 화면에 나타나지 않았다. `planLines`는 새 선을 가리는 구역의 변을 "없음"으로 바꾸고, 그 변에서 이번에 바꾸지 않는 부분은 칸들이 물려받게 한다(보이는 모양은 같음). 반대로 구역의 "없음"은 칸의 선을 가리지 못하므로, 하나의 셀처럼 선을 지울 때는 칸의 선도 지운다. 엔진은 새 구역에서 말하지 않은 변을 실선으로 만들므로 "없음"을 적어 보낸다.
- **한 번에 되돌리기**: 위의 명령 여러 개를 `TableBorderCommand`가 하나로 묶는다. 종류가 `setCellBorderFill`이라 표 하나만 잠근다(`REGION_COMMANDS`). 창이 열린 사이에 표의 칸 배치가 바뀌었으면 적용하지 않고 알린다.
- **굵기**: 이중선은 0.5 mm, 굵은 선이 섞인 이중선은 0.7 mm, 삼중선은 2 mm보다 가늘면 겹선으로 보이지 않아, 종류를 고를 때 그만큼 올린다(`leastWidth`; 2 mm는 한컴 도움말, 나머지는 실제 HWPX 파일에서 가장 흔한 값).
- **`Tab`**: studio의 `ModalDialog`는 단추에 초점이 있으면 `Tab`을 버린다. 창은 [확인]에 초점을 두고 열리므로 어디로도 갈 수 없었고, 마지막 칸에서는 창 밖으로 나갔다. `installDialogFocus`가 `onTabKey`를 바꿔 칸과 단추를 돌게 한다. 라디오 단추는 묶음마다 한 번 선다. `Tab`을 스스로 처리하는 창은 그대로다.
- **확인**: 두 사람이 바깥쪽, 안쪽, 가운데, 모두, 없음, 모든 셀, 하나의 셀처럼, 구역 위, 병합한 칸, `Ctrl`+클릭으로 뺀 칸, 칸 안의 표, 선과 색 함께, 키보드만으로 바꾼 뒤 두 화면이 같고 되돌리기와 다시 실행이 맞는지 보았다. HWPX로 저장해 다시 열어도 같았다. `KTX.hwp`의 표 4개(최대 238칸, 구역 107칸)는 적용에 25 ms 이하. 저장한 파일을 실제 한글로 열어 보지는 않았다. 시험은 `tests/unit/cell-borders.test.ts`, e2e `--tables`.
- 위로 올릴 때: studio가 안쪽 선을 따로 다루게 됐는지, 이름으로 쓰는 비공개 멤버(`tableCtx`, `cellIdx`, `applyMode`, `selectionRange`, `panels`, `borderScopeRadios`·`bgScopeRadios`·`diagScopeRadios`, `buildScopeSection`, `buildBorderTab`, `updateBorderPreview`, `onConfirm`, `services`)가 그대로인지, `SetCellBorderFillCommand`가 여전히 `setCellProperties(ByPath)`를 칸마다 부르는지 본다.

## 12-12. 표/셀 속성(P): 잡은 칸 모두, 바꾼 것만 (2026-12-31)

- **문제**(`ui/table-cell-props-dialog.ts`, 재현으로 확인): 블록을 잡아도 커서가 있는 칸 하나에만 적용한다. 또 [확인]은 창에 보이는 값을 모두 보내므로, 그대로 여러 칸에 보내면 안 여백·정렬·필드 이름까지 첫 칸과 같아진다. 셀 너비는 그 칸의 저장값만 바꿔서 줄이면 화면에 나타나지 않는다(열의 너비는 가장 넓은 칸을 따름).
- **우리 처리**(`rhwp-adapter.ts` `installCellPropsDialog`): 창은 studio 것이다. 열 때 잡은 칸들의 값을 모아, 서로 다른 항목은 비운다(체크 상자는 `indeterminate`). [확인]에서는 보인 값과 달라진 항목만 칸마다 보낸다. 값은 studio의 `onConfirm`을 그대로 부르되, 쓰는 곳(`wasm`, `services`, `eventBus`)을 잠시 바꿔 받아 읽는다. 표 전체의 설정은 "아무것도 안 바꿨을 때 보낼 값"을 열 때 받아 두고 그것과 달라진 것만 보낸다. 스냅샷 작업 하나(`objectProps`)이고 표 하나만 잠근다. 창이 열린 사이에 칸 배치가 바뀌었으면 적용하지 않는다(`unchangedCells`).
- **셀 크기**(`table-size.ts` `setCellSize`): [한컴 도움말](https://help.hancom.com/hoffice120/ko-KR/Hwp/table/tableattribute/table(cellattribute).htm)의 "줄 전체의 높이와 칸 전체 너비"를 따라, 고른 칸이 든 열과 줄 전체를 `resizeTableCells(ByPath)`로 바꾼다. 여러 열에 걸친 칸은 마지막 열이 모자란 만큼을 맡고, 그 열에 고른 한 칸짜리가 있으면 그 칸의 크기가 앞선다. 높이는 그려진 높이로 보여 주고 계산한다(저장된 높이는 글자보다 낮은 일이 많음).
- 표를 통째로 선택하고 여는 창(`mode` 'table', 탭 6개)은 studio 그대로다. 그 창의 [셀] 탭은 첫 칸에만 적용되고, 테두리 탭의 [선 모양 바로 적용]은 연결된 곳이 없다.
- **확인**: 두 사람이 정렬, 안 여백, 크기, 이름, 셀 보호, 제목 셀, 값이 섞인 칸, `Ctrl`+클릭으로 뺀 칸, 병합한 칸, 칸 안의 표, 표 여백과 함께, 한 칸만, 아무것도 안 바꿈을 해 보고 두 화면과 되돌리기가 맞는지 보았다. HWPX로 저장해 다시 열어도 같았다. 시험은 `tests/unit/table-size.test.ts`, e2e `--tables`.
- 위로 올릴 때: studio가 블록을 스스로 다루게 됐는지, 이름으로 쓰는 비공개 멤버(`tableCtx`, `cellIdx`, `mode`, `wasm`, `services`, `eventBus`, `panels`, `populateFields`, `cell…` 칸들)와 셀 탭의 항목이 그대로인지 본다. 새 항목이 생기면 `fieldsOf`에 넣어야 적용된다.

## 13. 실기 검증이 남은 항목 (0단계 체크리스트)

2026-12-14에 개발용 WASM(LTO 끔)과 `tests/e2e/coedit.e2e.ts`(chrome-headless-shell 159, 호스트와 참여자 3명)로 확인한 결과입니다.

- [x] 캡처 범위
  - `pkg/rhwp.d.ts`의 `HwpDocument` 메서드 630개를 카탈로그·읽기 규칙과 대조했습니다.
  - studio가 실제로 호출하는 변경 메서드 가운데 빠져 있던 것을 추가했습니다: 셀 안 개체(`cellCtrl` 주소), `createTableEx`(옵션 JSON 주소 `bodyJson`, 바인딩 `jsonSec`·`jsonPara`), 양식 값, 연결선, 셀 테두리, 결정적 부기 호출(`updateConnectorsInSection`, `ensureDefault*`, `removeBorderFillTails`).
  - 커서 이동(`moveVertical*`)과 글꼴 환경 호출(`pageHasFootnoteFootholds`, `setObservedFontFallbacks` 등)은 읽기로 분류합니다. 이것을 문서 변경으로 잘못 분류하면 방향키 하나에도 문서 잠금이 걸리던 문제를 E2E에서 발견해 고쳤습니다.
  - 남은 미분류 변경 메서드는 C(문서 잠금)로 처리됩니다. 처음 호출될 때 콘솔에 `[cowork] uncatalogued mutation: <이름>`이 한 번 기록됩니다.
- [x] 그 자리 반영(E2E): 다음 동작이 다른 PC에서 다시 불러오기 없이 반영되고 모든 화면의 digest가 같았습니다.
  - 동시 입력, 문단 나누기
  - 여러 문단 범위 삭제와 그 되돌리기(핸들 바꿔 끼우기, 문서 잠금)
  - 표 만들기(`Ctrl+M,T` → 크기 선택 → 대화상자)
  - 늦은 참여자의 로그 재실행
- [x] 7절 갱신 순서: 원격 적용 뒤 화면, 커서, 락 표시가 정상입니다(스크린샷 확인).
- [x] 하이라이트와 확인: "현재 버전 확인" 결과 확인본 파일이 생기고 모든 화면의 하이라이트가 초기화되며, 그 뒤 입력만 다시 표시됩니다.
  - 문서 잠금이 걸려 있는 동안 확인을 누르면, 서버가 잠금이 풀린 직후 확인을 실행합니다.
- [x] 오프라인: 편집기 페이지에서 호스트 밖으로 나가는 요청이 없습니다(E2E 검사).
  - 글꼴 규칙 데이터에 CDN 주소가 있지만 `__RHWP_DISABLE_EXTERNAL_WEBFONTS__`로 요청하지 않습니다.
- [x] 로컬 글꼴 감지 대화상자: studio가 문서를 열 때마다 묻습니다. 공동편집에서는 페이지당 한 번만 묻고, 재동기화로 다시 열 때는 앞선 답을 씁니다(어댑터).
- [ ] IME 조합 중 원격 반영 시점(문서 적용과 렌더 지연)을 확인합니다. 헤드리스 브라우저로는 한글 IME를 재현할 수 없어 실기에서 확인해야 합니다.
- [ ] 그림 넣기, HTML 붙여넣기, 머리말 편집, 셀 안 편집의 그 자리 반영을 E2E에 추가합니다.
- [ ] 사내 PC(Fasoo DRM, 한컴 한글)에서 보안 문서 가져오기를 확인합니다(9-1절, `--hangul-check`).
- [ ] Windows 10 LTSC 2019에서 Electron portable exe를 확인합니다: 시작 시간, WASM 동작, 단축키 통과, 한글 IME.
- [x] 릴리스용 WASM(업스트림 프로필: LTO, codegen-units=1)으로 다시 빌드해 같은 E2E를 통과했습니다(2026-12-14, Docker 캐시 사용 시 27분).
