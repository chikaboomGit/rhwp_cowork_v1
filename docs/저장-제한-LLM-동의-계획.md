# 참여자 저장·인쇄 금지, LLM 추천 기본 끔과 동의 경고 (0.9.3-dev): 계획

상태: **구현 끝, 사내 확인 대기**(2026-12-19, 사용자 "0.9.3 저장 제한·LLM 동의 진행"). 확인 결과는 `docs/남은-일.md` 0-0절.
바뀐 결정(2026-12-31): 호스트가 허용하면 참여자도 자기 PC에 사본을 저장할 수 있다. 태블릿에서는 그대로 막는다(`docs/남은-일.md` 0-34절).
무엇을: 버전을 0.9.3(시험 빌드 `0.9.3-dev`)으로 올리면서 세 가지를 바꾼다.
1. 호스트가 아니면 저장할 수 없게 한다.
2. LLM 추천은 기본으로 끈다. 사용자가 켜면 "추천 문구 선택이 LLM 서버에 기록된다"는 경고를 보여 준다.
3. 태블릿에서는 저장할 수 없어야 한다.
왜: 사용자 요청(2026-12-18).

## 1. 지금 상태 (조사 결과)

저장:
- 참여자의 `Ctrl+S`(`file:save`)는 이미 막혀 있다. `packages/client/src/main.ts`의 `beforeCommand`가 "다른 이름으로 저장을 쓰세요"라고 안내한다.
- 하지만 아래 명령으로는 지금도 참여자 PC에 파일이 남는다. rhwp-studio에서 파일을 쓰는 명령은 이것이 전부다(`vendor/rhwp/rhwp-studio/src/command/commands/file.ts`).
  - `file:save-as`(우리가 `save-as-hwpx`로 돌림), `file:save-as-hwp`, `file:save-as-hwpx`
  - `file:print-to-pdf`, `file:export-html`, `file:export-doc`
  - `file:print`(인쇄 창에서 "PDF로 저장"을 고를 수 있음)
- 키보드(`Ctrl+P`, `Ctrl+Shift+S`)와 한글 단축키 경로(`engine/input-handler.ts`의 Print·FileSave)도 모두 dispatcher를 거친다. 그래서 `beforeCommand` 한 곳에서 막을 수 있다.
- 공유 패널의 [저장]·[저장하고 종료]는 이미 호스트에게만 보인다.

자동완성:
- 자동완성 스위치는 PC마다 하나다(`share-panel.ts`의 `autocompleteOn`, localStorage `rc_autocomplete_off`). 기본으로 켜져 있고, 모델과 호스트 단어 사전을 함께 켜고 끈다.
- 허브(`packages/server/src/hub.ts`의 `onComplete`)는 모델이 있으면 누구의 요청이든 모델로 보낸다.
- 학습 기록은 모델이 답한 요청에만 생긴다(`rememberAnswer` → `onFeedback`).

## 2. 사용자 결정 (2026-12-18)

- LLM 추천은 **공동편집마다 꺼진 채 시작**한다. 켤 때마다 경고가 뜬다.
- 호스트 PC 단어 사전 추천("단어 추천")은 **그대로 켜 둔다**. 서버로 가지 않고 기록되지 않는다.
- 참여자는 **인쇄도 막는다**. 인쇄 창의 "PDF로 저장"으로 파일이 남기 때문이다.
- 태블릿은 **참여자로만** 쓴다. 따로 만들 것 없이 "호스트가 아니면 저장 불가"로 막힌다.

## 3. 방법

### A. 버전

- `package.json` 5개(루트, protocol, server, client, desktop)와 `package-lock.json`을 0.9.3으로 올린다.
- 태그 `v0.9.3`이 없으므로 `scripts/dev-version.mjs`가 시험 빌드를 `0.9.3-dev`로 찍는다(`scripts/build-exe.sh --dev`).

### B. 호스트가 아니면 저장·내보내기·인쇄 금지

`packages/client/src/main.ts`:
- `BLOCKED_COMMANDS` 옆에 `HOST_ONLY_COMMANDS`를 둔다: `file:save-as`, `file:save-as-hwp`, `file:save-as-hwpx`, `file:print-to-pdf`, `file:export-html`, `file:export-doc`, `file:print`.
- `beforeCommand`: `session.you?.role !== 'host'`면 막고 안내한다.
  - 관리자도 막는다. [현재 버전 확인]은 호스트 PC에 쓰므로 그대로 둔다.
  - 안내 문구: "공동편집 중에는 호스트만 저장·인쇄할 수 있습니다. 문서는 호스트 PC에 저장됩니다."
  - 참여자 `file:save` 안내도 이 문구로 바꾼다("다른 이름으로 저장을 쓰세요" 삭제).
- `started`일 때만 막지 않는다. 참여자로 연결된 적이 있으면 세션이 끝나거나 끊긴 뒤에도 막는다. 끝난 뒤 다른 이름으로 저장하는 길도 닫기 위해서다.

화면:
- 메뉴와 도구 상자에서 해당 항목을 감춘다. rhwp DOM(`data-cmd`)을 건드리므로 어댑터(`packages/client/src/rhwp-adapter.ts`)에 `hideCommands(ids)` 같은 함수를 둔다. rhwp 내부 접근은 어댑터 한 곳에서만 한다는 규칙 때문이다.
- 브라우저 자체 인쇄(브라우저 메뉴의 인쇄)도 막는다. 참여자면 `<html>`에 클래스를 붙이고, `cowork.css`의 `@media print`로 본문을 숨긴다.

### C. LLM 추천 기본 끔과 동의 경고

프로토콜(`packages/protocol/src/messages.ts`):
- `complete`에 `model?: boolean`을 더한다. 사용자가 이 공동편집에서 LLM 추천을 켰을 때만 `true`다.

허브(`hub.ts`의 `onComplete`):
- `msg.model !== true`면 모델로 보내지 않고 `answerLocally`(단어 사전)로 답한다. 사전도 없으면 `end(false, 'model-off')`로 끝낸다.
- 모델이 답하지 않았으므로 `rememberAnswer`가 없고, 학습 기록(`onFeedback`)도 생기지 않는다.

편집기 세션(`packages/client/src/session.ts`):
- 메모리 상태 `modelOptIn = false`를 둔다. 공동편집마다 꺼진 채 시작하고, 새로 고침해도 다시 꺼진다.
- `completions.request`가 `model: this.modelOptIn`을 보낸다.
- 켠 뒤 호스트가 학습용 기록을 꺼짐에서 켜짐으로 바꾸면 `modelOptIn`을 끄고 안내한다: "학습용 기록이 켜져 LLM 추천을 껐습니다. 다시 켜려면 공유 패널에서 켜세요."

공유 패널(`share-panel.ts`):
- 기존 [자동완성 추천 보기]는 그대로 둔다(PC 스위치, 기본 켜짐). 단어 사전과 LLM 추천을 함께 보이거나 숨긴다.
- 그 아래에 [LLM 추천 사용(이 공동편집)]을 둔다. 기본 꺼짐이고, 호스트가 모델이 있는 중계 서버에 연결됐을 때만 보인다.
- 켜면 `confirm()` 경고를 띄운다. [취소]를 누르면 꺼진 채로 둔다. 경고 내용:
  - 글을 쓰다 멈추면 커서 앞뒤 글(앞 최대 2000자, 뒤 600자)이 중계 서버를 거쳐 LLM 서버로 갑니다.
  - 중계 서버가 학습 기록을 하면(`trainOffered`): "추천 문구를 받았는지·버렸는지와 대신 쓴 글이 커서 앞뒤 글과 함께 LLM 서버(중계 서버)에 학습용으로 기록됩니다." 호스트가 기록을 꺼 두었으면 "지금은 꺼져 있지만 호스트가 켜면 기록됩니다"를 붙인다.
  - "보안 문서에서는 켜지 마세요. 켤까요?"
- 안내 문구(`acNote`)도 바꾼다. 모델이 있는데 LLM 추천이 꺼져 있으면 "호스트 PC의 단어 사전으로 추천합니다(LLM 추천은 꺼져 있음)"라고 한다.

자동완성(`autocomplete.ts`):
- Ctrl+Space도 같은 스위치를 따른다. 꺼져 있으면 단어 사전만 쓴다. `model-off`면 "LLM 추천이 꺼져 있습니다. 공유 패널에서 켜세요"라고 안내한다.

그대로 두는 것:
- 호스트의 [학습용 기록 허용] 기본값(켜짐, 2026-12-16 결정)은 바꾸지 않는다. 실제로는 LLM 추천을 켠 사람의 선택만 기록된다.

### D. 문서

- `CLAUDE.md`: "저장·인쇄는 호스트만", "LLM 추천은 공동편집마다 동의(`complete.model`)" 규칙을 넣는다.
- `docs/사용설명서.md`:
  - 3장: 참여자는 저장·인쇄할 수 없다.
  - 4장 자동완성: LLM 추천 켜기와 경고. 단어 추천은 기본으로 켜져 있다.
  - 7장: 참여자 `Ctrl+S` 안내 문구.
  - 10장: 보안.
- `docs/autocomplete.md`에 14절(동의, 결정 2026-12-18)을 더한다.
- `README.md` 기능 표, `docs/남은-일.md`(구현·확인 항목)를 고친다.
- 카드뉴스 7장의 자동완성 각주를 "기본으로 꺼져 있고, 켤 때 기록 안내가 나옴"으로 바꾸고 다시 만든다(`docs/카드뉴스/render.mjs`).

## 4. 확인

단위 시험(`npm test`):
- `tests/unit/autocomplete.test.ts`의 모델 경로 요청에 `model: true`를 넣는다.
- 새 시험: `model` 없이 보내면 모델(가짜 vLLM)이 불리지 않는다. 사전으로 답하거나 `model-off`로 끝나고, 그 요청의 피드백은 학습 기록에 남지 않는다.
- `tests/unit/local-suggest.test.ts`는 그대로 통과해야 한다.

e2e(`node tests/e2e/coedit.e2e.ts`, `--relay`):
- 참여자 페이지에서 `file:save-as`·`file:print`·`file:export-html`을 보내면 안내만 나온다. 저장 창이나 다운로드가 없고, 메뉴 항목이 숨겨져 있다.
- 호스트의 `file:save-as`는 그대로 동작한다.
- `--relay`:
  - LLM 스위치가 꺼진 동안 가짜 모델의 요청 수가 늘지 않는다.
  - 켜면 경고가 뜨고(dialog 메시지에 "기록"), 받아들인 뒤 모델 추천이 온다.
  - 기존 `autocompleteThroughRelay`·`trainingThroughRelay`는 먼저 스위치를 켜도록 고친다.

빌드:
- 타입 검사 `npm run typecheck:client`, 편집기 빌드 `npm run build:client`.
- 시험 빌드 `scripts/build-exe.sh --dev`: 버전이 `0.9.3-dev`로 찍히고, 마지막 Electron 점검이 OK여야 한다.

사내에서 확인할 것:
1. 태블릿 브라우저 참여자에게 저장·인쇄 메뉴가 없고, 브라우저 메뉴로 인쇄하면 빈 페이지가 나온다.
2. 전용 프로그램 참여자도 같다.
3. LLM 추천을 켤 때 경고 문구가 알맞다.

## 5. 남는 한계 (사용설명서에도 적음)

- 복사·붙여넣기와 화면 캡처로 내용을 옮기는 것은 막지 않는다.
- 브라우저 개발자 도구로 꺼내는 것은 막을 수 없다.

## 6. 경과

- 2026-12-18: 계획 작성, 커밋 `0240a5b`.
- 2026-12-19: 3절 A~D 구현. 계획과 다른 점은 없다. e2e에 더한 확인: 참여자 명령 8개·`Ctrl+Shift+S`·`Ctrl+P` 차단과 메뉴 숨김, 호스트의 다른 이름으로 저장(전에는 참여자가 하던 단계), `--relay`에서 LLM 끔/켬과 경고 문구, 기록이 꺼진 동안 켠 LLM 추천이 호스트가 기록을 켤 때 꺼지는 것.
