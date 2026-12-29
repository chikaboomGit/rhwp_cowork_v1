# 인라인 자동완성 (vLLM Gemma, 중계 서버 경유)

상태: 구현 끝, 사내 vLLM 실기 확인 대기 (2026-12-15; 추천 5개·Ctrl+Space 2026-12-16, 11절)

## 1. 목표와 사용자 결정 (2026-12-15)

- 커서 앞(prefix)·뒤(suffix) 글을 읽어 Gemma(`/v1/chat/completions`, 스트리밍)가 한국어 보고서 문체로 이어쓰기와 중간 채우기를 추천한다. **Tab은 넣기, Esc는 닫기**다.
- 모델 서버 주소와 키는 **중계 서버 exe(`--relay`)가 인자로 받는다**(`--vllm-url`, `--vllm-key` 또는 환경 변수 `RHWP_VLLM_KEY`, `--vllm-model`). 호스트 exe에는 따로 설정하지 않는다.
- 추천은 **모든 참여자**(브라우저, 전용 프로그램)가 받는다.
- 표시는 고스트 텍스트가 아니라 **커서 기준 떠 있는 상자**다.
- 필수 조건:
  - 모델 호출, 스트리밍, 취소(AbortController)는 Electron main(중계 서버 프로세스)에서 한다.
  - 한글 조합 중(compositionstart~end)에는 요청도 표시도 하지 않는다.
  - 400ms 디바운스를 두고, 새 키를 누르면 진행 중 요청을 즉시 취소한다.
  - 문서 구조, 서식, 표 셀, 되돌리기를 깨지 않는 경로로 넣는다.
  - 모델이 앞뒤 문맥을 되풀이하면 겹친 부분을 잘라 낸다.
  - 중계 서버 모드에는 로그 파일과 로그 수준 옵션을 둔다.

## 2. 경로

```
편집기(호스트 창·참여자)  ─ 기존 암호 WebSocket ─▶  호스트 hub(Electron main)
   { t:'complete', id, prefix, suffix }                   │ 참여자당 요청 1개, 새 요청·취소·나감이면 abort
                                                          ▼
                                   호스트 RelayLink ─ /tunnel TUN_LLM_REQ/CANCEL ─▶ 중계 서버(Electron main)
                                                                                    │ 프롬프트를 스스로 만든다
                                                                                    ▼
                                                     net.fetch POST /v1/chat/completions (stream, AbortSignal)
```

- 편집기에서 호스트까지는 IPC가 아니라 기존 암호 WebSocket 하나로 간다. 브라우저 참여자는 IPC를 쓸 수 없고, 호스트 창의 WebSocket도 같은 main 프로세스로 들어가기 때문이다.
- 호스트가 모델이 있는 중계 서버에 연결된 동안만 쓸 수 있다(`assigned.llm`). hub는 바뀔 때마다 `{t:'llm', available}`를 모두에게 알린다. 직접 링크로 들어온 참여자도 쓸 수 있다(중계 서버는 호스트가 모델에 닿는 길일 뿐이다).
- 중계 서버의 허용 목록(`relayRoute`)은 바뀌지 않았다. 새 HTTP 경로가 없고, 터널에 프레임 4종이 늘었다.
  - `TUN_LLM_REQ{prefix,suffix}`, `TUN_LLM_CHUNK`(추천 번호 1바이트 + UTF-8 글, 0.8.3), `TUN_LLM_END{ok,reason?}`, `TUN_LLM_CANCEL`
  - 중계 서버는 자유 형식 프롬프트를 받지 않는다. 글자 수를 확인하고(`checkCompletionContext`: 앞 500자, 뒤 200자. 0.9.3까지 2000자·600자, 14절) 프롬프트를 스스로 만든다(`buildCompletionMessages`).
- 취소는 끝까지 전파된다. 새 키 → `completeCancel` → hub가 upstream 취소 → `TUN_LLM_CANCEL` → `AbortController.abort()` → 모델 서버 연결이 끊긴다(시험이 모델 서버 쪽 소켓 닫힘까지 확인).
- 제한:
  - 편집기는 디바운스 400ms를 둔다.
  - hub는 참여자당 1개, 150ms보다 빠른 연속 요청은 `busy`로 돌려보낸다.
  - 중계 서버는 전체 8개(`--vllm-max-concurrency`), 호스트당 4개, 요청당 8초(`--vllm-timeout`), 응답 256KB까지다.

## 3. 편집기 쪽 (`packages/client/src/autocomplete.ts`, `rhwp-adapter.ts`)

### 3.1 화면 구조와 표시 방식

- rhwp 본문은 canvas에 그려지고, 캐럿만 DOM `div.caret`이다(`engine/caret-renderer.ts`). 그래서 글자 사이에 고스트 글자를 끼워 뒤 글자를 밀어낼 수 없다. 문단 중간이나 셀 안에서는 겹치고, 줄바꿈, 양쪽 정렬, 원격 편집도 반영하지 못한다.
- 그래서 캐럿 줄 바로 아래에 상자(`#rc-suggest`, z 40, `pointer-events:none`)를 띄운다.
  - 위치는 `ih.cursor.getRect()` → `pageRectToScreen`이다(캐럿과 같은 좌표계라 스크롤과 배율을 따라간다).
  - 보이는 영역 아래로 넘치면 캐럿 위에 띄운다.
  - `onRelayout`과 `onCaretMove` 때마다 다시 확인한다.

### 3.2 넣는 경로 (문서 구조·서식·되돌리기)

`insertAtCaret`은 `typeSpecialSpace`와 같은 방법으로 넣는다. textarea에 글을 넣고 `InputEvent('input', {inputType:'insertText'})`를 보낸다. 그러면 rhwp의 조합이 아닌 `onInput` 경로를 그대로 탄다.

- `executeOperation({kind:'command', InsertTextCommand})` 하나가 된다.
  - 문단 잠금 게이트를 지나고, 캡처(A 연산)로 모두에게 전파된다.
  - 커서 위치의 글자 모양(대기 중인 서식 포함)을 따른다.
  - **되돌리기 한 단계**다. `InsertTextCommand.mergeWith`의 300ms 창보다 디바운스가 길어 앞 입력과 합쳐지지 않는다.
- 본문은 `replaceBodyTextLocal` 또는 `insertText`, 셀은 `insertTextInCellByPath` 계열을 쓴다. 표 셀 안에서도 같은 셀 문단에 들어간다(e2e 확인).
- rhwp는 조합 직후 같은 글의 `input`을 유령 이벤트로 버린다(`_lastComposedText`). 그래서 넣기 전에 이 값을 비운다.
- 넣는 글은 한 줄로 정리한다: `\n`·`\t`·제어문자 제거, NFC, 최대 80자.
- 추천을 쓰지 않는 곳:
  - 머리말, 꼬리말, 각주
  - 양식 모드, 수정(덮어쓰기) 모드
  - 선택 영역이 있을 때, 표·그림 개체를 선택했을 때
  - 남의 잠금(`gates.blockReason()`), textarea `readOnly`
  - 단어 한가운데(`보|고서`)
  - 문단 앞부분이 공백을 빼고 2자보다 짧을 때

### 3.3 상태와 키

- 요청은 조합이 아닌 `input`과 `compositionend` 뒤 400ms가 지나면 나간다. Backspace, 방향키, 클릭만으로는 요청하지 않는다.
- 취소되는 경우:
  - `compositionstart`와 keyCode 229
  - 수정키가 아닌 모든 키(`hwp-keymap.ts`의 window capture 단계)
  - mousedown, blur
  - 원격 편집으로 캐럿 문단의 글이 바뀔 때
- **한글 조합 제약의 결과**: 한글은 마지막 음절이 조합 중으로 남는다. 그래서 띄어쓰기, 문장부호, 방향키 등으로 조합이 확정된 뒤에만 추천이 뜬다.
- Tab과 Esc는 상자가 보이고, 조합 중이 아니고, 수정키가 없을 때만 가로챈다(`preventDefault` + `stopImmediatePropagation`). 상자가 없으면 rhwp 기본 동작(탭 문자, 다음 셀, 마지막 셀에서 줄 추가, Esc의 개체 선택)이 그대로다.
- Tab은 **보이는 글**을 넣는다(스트리밍 중이면 그때까지의 글). 상자가 뜬 뒤에도 조각이 올 때마다, 그리고 넣기 직전에, 캐럿 주소·오프셋·문단 글이 요청 때와 같은지 다시 확인한다.
- 이 PC에서 켜고 끄기는 공유 패널의 "자동완성 추천 보기"다(`localStorage rc_autocomplete_off`). 시험용으로 `rc_autocomplete=dummy`이면 모델 대신 가짜 제공자를 쓴다.

## 4. 후처리 (`packages/protocol/src/complete.ts` `cleanCompletion`)

1. NFC로 맞추고, 모델 토큰(`<start_of_turn>model`, `<end_of_turn>`, `<|…|>`), 코드 펜스, 머리말("답:", "출력:" 등), 전체를 감싼 따옴표, 커서 표시(`⟨커서⟩`, 앞쪽 되풀이 포함)를 지운다. 첫 줄만 남긴다.
2. **앞 문맥 되풀이**: 출력 앞부분과 prefix 끝이 겹치는 가장 긴 부분을 공백을 무시하고 비교해 지운다. 3자 이상 겹치면 지우고, 2자는 prefix의 온전한 단어일 때만 지운다("검토 결과" + "결과에 따라" → "에 따라"). 1자는 지우지 않는다(같은 음절로 시작하는 정상 출력이 많음). 겹친 단어 뒤의 공백은 새 글에 남긴다.
3. **뒤 문맥 되풀이**: 출력 끝과 suffix 앞부분이 겹치는 부분을 같은 규칙으로 지운다. suffix 앞 4자 이상이 출력 안에 나오면 그 앞에서 자른다.
4. 공백: 두 칸 이상은 한 칸으로 줄인다. prefix가 공백으로 끝나면 앞 공백을, suffix가 없거나 공백으로 시작하면 끝 공백을 지운다.
5. 길이: 80자를 넘으면 뒤쪽 절반에서 문장 끝이나 공백을 찾아 자른다. 글자·숫자가 없으면 버린다.
6. 스트리밍 중(`partial`)에는 지금까지의 출력이 prefix 안에 들어 있으면(되풀이가 진행 중일 수 있음) 아직 보여 주지 않는다.

프롬프트(`buildCompletionMessages`): Gemma 채팅 템플릿에는 system 역할이 없으므로 규칙을 user 턴에 넣는다. 매개변수는 `temperature 0.2`, `top_p 0.9`, `max_tokens 64`, `stop ["\n"]`, `stream true`다(0.8.3부터 추천 5개: `n 5`, `temperature 0.7`, `top_p 0.95`, 11절).

## 5. 중계 서버 설정과 로그

```
rhwp-cowork.exe --relay [--port 7800] [--max-sessions 100]   (0.9.0: 공동편집은 모두 이 포트 하나, docs/relay-server.md)
    --vllm-url=https://<모델 서버>:8000  (= 로 붙여 씀, 아래. http도 됨. 다른 PC면 https 권장, 6절. /v1은 붙여도 되고 안 붙여도 됨)
    [--vllm-key <키> | 환경 변수 RHWP_VLLM_KEY] [--vllm-model <이름>]  (없으면 /v1/models의 첫 모델)
    [--vllm-timeout 8] [--vllm-max-concurrency 8]
    [--relay-log-file <경로>] [--relay-log-level error|info|debug]
```

- **주소는 `--vllm-url=https://…`처럼 `=`로 붙여 쓴다**(`--manifest-url=`도 같음). Windows의 Electron은 URL처럼 보이는 인자(`https://…`, `호스트:포트`) 뒤에 다른 인자가 하나라도 오면 우리 코드가 돌기 전에 exe를 끝낸다(CVE-2018-1000006 대책, 종료 코드 255). 창도, 로그도, 오류 창도 없다. 0.8.1-dev에서 "키를 주면 시작하지 않음"으로 보고된 것이 이것이다(2026-12-16): 키가 없을 때는 주소가 마지막 인자였을 뿐이다. `relay-config.ts`의 `electronRefusesArgs`가 같은 규칙이고, `npm run relay`는 이런 인자에 경고를 낸다. 업데이트 뒤 새 exe를 띄울 때도 링크를 마지막에 둔다(`launchUpdate`).
- 로그 옵션은 0.8.2부터 `--relay-log-file`, `--relay-log-level`이다. 예전 이름 `--log-file`, `--log-level`은 Chromium의 같은 이름 스위치와 겹쳐(`--log-file=`은 `ELECTRON_ENABLE_LOGGING`이 있으면 Chromium이 그 파일에 씀) 바꿨고, 예전 이름을 쓰면 새 이름을 알려 주며 시작하지 않는다.
- 시작 중 예외(설정 오류 포함)는 `relay.log`에 `ERROR relay start failed: …`로 남기고 오류 창을 띄운 뒤 끝난다. 시작한 뒤의 예외는 로그에만 남기고 계속 돈다.
- `rhwp-cowork.json`의 `relayServer`에도 `vllmUrl`, `vllmModel`, `vllmTimeout`, `vllmMaxConcurrency`, `logFile`, `logLevel`을 둘 수 있다. **키는 설정 파일에서 읽지 않는다.**
- 명령줄 인자는 같은 PC의 다른 프로세스가 볼 수 있다. 그래서 bat은 `run_config.ini`의 `vllm-key=` 값을 환경 변수 `RHWP_VLLM_KEY`로 넘긴다(`run_config.ini` 자체는 평문이다).
- 로그 파일은 기본이 `userData/relay.log`다. `--relay-log-file`이 상대 경로면 exe 폴더 기준이다. 5MB마다 `.1`~`.3`으로 돌린다. 줄 형식은 `[ISO 시각] LEVEL 내용`이다.
  - `error`: 모델 서버 확인 실패, 요청의 HTTP 오류, 시간 초과, 실패
  - `info`(기본): 위에 더해 기존 중계 기록(등록, 거절, 차단, 포트 반납), 시작 설정(주소, 모델, `key set (N chars)`), 모델 확인 결과, `busy` 거절, 1분 요약(요청 수, ok·취소·시간 초과·오류, 평균 첫 토큰 시간)
  - `debug`: 위에 더해 요청마다 한 줄(id, 호스트 포트, 앞뒤 글자 수, 첫 토큰 시간, 전체 시간, 출력 글자 수, finish)
  - **문서 글, 추천 글, 키 값은 어느 수준에서도 남기지 않는다**(시험이 확인).
- 트레이에 "자동완성(모델 서버): 켜짐(모델) / 모델 서버 확인 실패 / 꺼짐"이 보인다. 확인에 실패하면 5분마다 다시 확인한다. [로그 폴더 열기]는 로그 파일이 있는 폴더를 연다.
- 모델 서버 연결은 Electron `net.fetch`를 쓴다. Windows 인증서 저장소와 시스템 프록시를 따르므로, 사내 프록시가 모델 서버 주소를 예외로 두는지 확인해야 한다.

## 6. 보안

- 커서 주변 글(앞 500자, 뒤 200자, 0.9.4부터)과 추천 글이 지나는 구간(사용자 결정 2026-12-16)

  | 구간 | 보호 |
  |---|---|
  | 편집기 ↔ 호스트 | 링크 키 종단 간 암호(`docs/lan-encryption.md`) |
  | 호스트 ↔ 중계 서버 터널 | 연결마다 X25519 키 교환 + ChaCha20-Poly1305(`docs/relay-server.md` 3.3). 망 도청은 막고, 중계 서버인 척하는 공격은 막지 못함(키 고정 없음, A안) |
  | 중계 서버 ↔ 모델 서버 | 코드 변경 없음. 모델 서버를 https로 열고 `--vllm-url=https://<모델 서버>:<포트>`로 준다. 같은 PC면 망을 지나지 않는다 |

  - 중계 서버는 프롬프트를 직접 만들기 때문에 글을 평문으로 다룬다. 끝에서 끝 암호화는 아니다.
  - https 모델 서버는 설정 검사가 받는 것만 코드로 확인했다. 실제 TLS 연결(사내 인증서를 Windows 저장소가 믿는지)은 미확인이다.
- 사내망에서만 쓰고 `--allow-hosts`로 호스트 대역을 좁히는 것을 권한다.
- 중계 서버와 모델 서버는 그 글을 본다. 보안(DRM) 문서를 편집할 때는 공유 패널에서 자동완성을 끄도록 안내한다.
- 호스트는 프롬프트를 고를 수 없다. 글자 수 제한, 동시 요청 수, 시간 제한은 중계 서버가 정한다.

## 7. 바꾼 파일

| 파일 | 내용 |
|---|---|
| `packages/protocol/src/complete.ts` (새) | 문맥 한도, 프롬프트, 요청 본문, SSE 읽기, `cleanCompletion` |
| `packages/protocol/src/messages.ts`, `relay.ts` | `complete`/`completeCancel`/`completeChunk`/`completeEnd`/`llm`, `TUN_LLM_*`, `assigned.llm` |
| `packages/server/src/llm-gateway.ts` (새) | 모델 서버 확인, 스트리밍, 취소, 시간 초과, 동시 요청 제한, 수준별 로그, 1분 요약 |
| `packages/server/src/log-file.ts` (새) | 수준별 로그 파일과 크기별 교체 |
| `packages/server/src/relay-server.ts`, `relay-client.ts`, `hub.ts`, `index.ts` | 터널 LLM 프레임, `LlmUpstream`(`RelayLink`), hub의 참여자당 요청과 가용성 알림 |
| `packages/server/src/relay-config.ts`, `relay-cli.ts` | `--vllm-*`, `--relay-log-file`, `--relay-log-level`, `RHWP_VLLM_KEY`, `electronRefusesArgs` |
| `packages/desktop/src/main.ts`, `relay/rhwp-cowork-relay.bat` | 중계 모드의 게이트웨이(`net.fetch`), 로그 파일, 트레이 표시, bat 안내 |
| `packages/client/src/autocomplete.ts` (새), `rhwp-adapter.ts`, `hwp-keymap.ts`, `session.ts`, `share-panel.ts`, `main.ts`, `cowork.css` | 상태 기계, 상자, 키, 캐럿 문맥, 넣기, WebSocket 제공자, 켜고 끄기 |
| `packages/protocol/src/relay.ts`, `packages/server/src/tunnel-cipher.ts` (새, 2026-12-16) | 터널 암호(키 교환 hello, 봉인), 터널 버전 2 |
| `scripts/electron-crypto-check.ts` | 패키징된 Electron의 Node에서 게이트웨이 스트리밍과 취소 확인 |
| `tests/unit/complete.test.ts`, `autocomplete.test.ts` (새), `tests/e2e/coedit.e2e.ts` | 아래 검증 |

## 8. 검증 (2026-12-15, Linux 개발 PC, Node 24.24)

- `npm test` 110건 통과. 루트, desktop, client typecheck 오류 없음.
  - `complete.test.ts`: 앞 되풀이(문장 전체, 단어, 공백 차이, 1자 비삭제, 공백 보존), 뒤 되풀이(넘쳐 씀 포함), 토큰·머리말·따옴표·펜스·여러 줄, 공백·길이, 스트리밍 중 보류, 문맥 검사, 프롬프트, SSE(조각난 줄, CRLF, `[DONE]`, finish)
  - `autocomplete.test.ts`
    - 설정: URL 정규화, 키는 인자·환경 변수에서만, 잘못된 값 거절, bat
    - 로그 파일: 수준, 교체
    - 가짜 vLLM과 게이트웨이: 스트림, Bearer 키, 취소하면 모델 서버 소켓이 닫힘, 호스트당 `busy`, 시간 초과, 너무 긴 문맥, HTTP 500, 요약, 로그에 키와 글 없음
    - 끝에서 끝: 직접 링크 참여자 → 호스트 → 중계 터널 → 가짜 vLLM. 중계 서버 전에는 `unavailable`, 연결하면 `llm` 알림, 스트림, 편집기의 취소·대체 요청·나가기가 모두 모델 서버 연결을 끊음, 중계 서버를 끊으면 `llm false`
- e2e(실제 Chrome, 직접 연결과 `--relay` 각 1회 전 단계 통과). 1단계는 가짜 제공자, 2단계는 중계 서버의 가짜 모델로 확인했다.
  - 본문: 상자가 캐럿 아래에 뜸, 앞 단어 되풀이 제거, Tab으로 넣으면 모든 참여자에게 같게 반영되고 탭 문자는 들어가지 않음
  - Ctrl+Z 한 번에 추천 글 전체가 사라지고 Ctrl+Y로 돌아옴
  - Esc는 문서를 바꾸지 않음. 상자가 없을 때 Tab은 탭 문자
  - 연속 입력에는 요청 1번. 요청 중 새 키는 취소
  - CDP `imeSetComposition`으로 조합을 900ms 유지하는 동안 요청 0번·표시 없음. 확정 뒤에만 추천
  - 굵게 쓰던 곳에 넣은 글도 굵게
  - 표 셀: Tab이 다음 칸으로 가지 않고 같은 셀에 넣음, 되돌리기 한 단계, 상자가 없으면 Tab은 다음 칸
  - 그 뒤 저장한 HWPX를 다시 열어도 내용이 같음
  - `--relay`: 호스트 편집기 → hub → 중계 서버 → 가짜 모델(키 헤더 확인) → 추천 → Tab → 모두에게 반영
- `scripts/electron-crypto-check.sh`(패키징된 Electron 45, BoringSSL, Node 24.23): "OK … autocomplete stream and cancel work"
- 터널 암호(2026-12-16): 끝에서 끝 시험에 호스트↔중계 서버 사이 TCP 기록 프록시를 넣었다. WebSocket 마스크를 벗겨도 문맥 글·추천 글이 보이지 않고, 가짜 모델 서버에는 그대로 도착한다. 암호화 전 코드로는 이 확인이 실패했다.
- 미확인
  - https 모델 서버와의 실제 TLS 연결
  - 사내 vLLM(Gemma) 실기: 첫 토큰 지연, 추천 품질(표본 20건), 되풀이 제거 실패율, 모델 서버가 멈췄을 때 편집기가 조용히 꺼지는지
  - Windows의 `net.fetch` 경로(프록시, 인증서)와 트레이 표시
  - 실제 Windows IME(MS 한글 입력기)에서의 조합 이벤트 순서
  - 중첩 셀, 글상자, 배율·스크롤 중 상자 위치(코드로는 처리했고 시험은 없음)

## 9. 호스트 PC 단어 사전 (대체 추천, 2026-12-16)

계획과 사용자 결정은 `docs/자동완성-학습-수집-계획.md`에 있다(4절 권장안대로, 2026-12-16). 이 절은 그 A단계(사전 대체 추천)다.

- **무엇**: 호스트 PC의 SQLite 파일 `userData/autocomplete-local.sqlite`(`node:sqlite`, WAL)에 어절 횟수와 어절 이어짐(두·세 어절) 횟수를 쌓는다. 모델에 닿지 않을 때 이 파일로 추천한다.
  - 문장은 저장하지 않는다. 이미 학습한 문단은 해시만 남겨 다시 세지 않는다.
  - 다른 프로그램은 파일을 읽기 전용으로 열어 읽을 수 있다.
  - 표: `words(w, n, last)`, `next(w1, w2, w3, n, last)`(`w1=''`이면 두 어절), `paras(h, last)`, `meta`.
- **언제 쓰나** (`hub.ts`, `llm{available, source, learn}`):
  - 모델을 쓸 수 있으면 모델을 쓴다.
  - 모델 요청이 글을 하나도 보내지 못하고 `unavailable`/`busy`/`timeout`/`error`로 끝나면 같은 요청에 사전이 답한다.
  - 모델이 없으면(중계 서버 없음, 직접 링크, 모델 서버 꺼짐) 사전만 쓴다.
  - hub가 답하므로 브라우저 참여자도 쓴다. 사전 답은 `completeChunk.src='local'`이다. 상자에 "단어 추천"과 점선 테두리가 보인다.
- **배우는 것** (`local-suggest.ts`, `protocol/src/lexicon.ts`):
  - 입력: 같은 사용자의 이전 요청 뒤로 새로 쓴 부분의 **끝난 어절**만 센다(`typedSince`, `gramsOf(…, final=false)`). 참여자가 쓴 글도 호스트 PC 사전에 쌓인다.
  - 문서: 호스트 편집기가 연 문서의 본문과 표(한 단계) 문단을 `lexiconSeed`로 한 번 보낸다(`documentTexts`, 메시지당 200문단, 최대 2만 문단). hub는 호스트 역할의 메시지만 받는다.
  - 숫자가 든 어절은 배우지 않는다(날짜·금액을 틀리게 추천하지 않도록). 문장부호·괄호·줄바꿈에서 이어짐이 끊긴다(쉼표 하나는 이어짐).
  - **한글 가져오기(DRM) 문서는 배우지 않는다**(`SessionMeta.drm`, hub에서도 막음). 추천에는 쓴다.
- **추천 규칙**:
  - 어절 중간(2글자 이상): 그 글자로 시작하는 어절 중 두 번 이상 나왔거나 앞 어절 뒤에 나온 것을 고른다. 점수는 `n·0.5^(경과일/90) + 2·(앞 어절 뒤 횟수) + 4·(앞 두 어절 뒤 횟수)`다.
  - 띄어쓰기 뒤: 0.9.4부터 15절(stupid backoff, 조사만 다른 형태). 그 전에는 앞 두 어절 → 앞 한 어절 순으로 다음 어절을 골랐다(두 번 이상, 비율 0.3/0.4 이상, 한 어절일 때는 +0.1). 최대 3어절까지 잇고, 새 문장 첫머리는 추천하지 않는다.
- **정리**: 하루 한 번 연다. 60일 지난 1회 항목, 1년 지난 문단 해시를 지운다. 50MB를 넘으면 2회 이하 항목을 지우고 VACUUM한다.
- **설정**: `rhwp-cowork.json`의 `"localSuggest": false`로 끈다(기본 켜짐). 개발 호스트는 `npm run host -- <doc> --local-suggest <파일|:memory:>`다. 열 수 없으면 사전 없이 그대로 돈다.
- **검증** (2026-12-16):
  - `tests/unit/local-suggest.test.ts`: 어절과 이어짐, 새로 쓴 부분, 커서 주변, 사전(완성, 이어짐, 다시 세지 않음, 문턱, 읽기 전용 동시 열기, 정리), hub(모델 없음 → 사전, 모델 우선, 모델 실패 → 같은 요청에 사전, `bad-request`는 대체 안 함, 시드는 호스트만, DRM은 배우지 않음)
  - e2e 직접 연결: 쉬면서 쓴 글을 배워 "보고드" → "립니다"를 "단어 추천"으로 보여 주고, Tab이 모두에게 반영됨. 시드 읽기는 본문과 표 셀을 포함함. `--relay`는 모델이 우선이고 그대로 통과함.
  - 패키지 Electron의 `node:sqlite`: wine에서 손으로 확인했다(Node 24.23, SQLite 3.54.1). `electron-crypto-check`에 사전 점검을 더했다(다음 빌드부터).

## 10. 추천 선택의 학습용 기록 (B단계, 2026-12-16)

계획은 `docs/자동완성-학습-수집-계획.md` 3.1~3.3이다. 사용자 결정(권장안): 중계 서버의 `--train-db`와 호스트의 세션별 허용이 **둘 다** 켜질 때만 기록하고, DRM 문서는 빼고, 로그에는 글을 남기지 않는다.

- **편집기** (`autocomplete.ts`)
  - 보인 추천이 닫힐 때의 결과를 정한다: Tab은 `accepted`, Esc는 `dismissed`, 그 밖(다른 키, 클릭, 커서 이동)은 `ignored`.
  - 그 자리를 최대 10초(`OBSERVE_MS`) 지켜본다. 문단을 떠나거나 다음 추천이 뜨면 더 일찍 끝난다.
  - 끝나면 `completeFeedback{id, outcome, shown, followup?, kept?, undone?, typedMatch?}`를 보낸다.
    - `followup`: 요청 때 문단과 지금 문단을 비교해 캐럿 자리에 새로 들어간 글(`followupOf`, 최대 120자)
    - `kept`/`undone`: 받은 글이 남았는지 / 문단이 원래대로 돌아갔는지(Ctrl+Z)
    - `typedMatch`: 직접 친 글이 추천과 앞에서 몇 자 같은지
  - 세션이 기록 중일 때만(`{t:'train', on:true}`) 보낸다. 단어 사전 추천은 보내지 않는다. 기록 중이면 상자에 "기록 중"이 나온다.
- **호스트 hub** (`hub.ts`)
  - `{t:'train', offered, on}`을 알린다. `offered`는 중계 서버가 `train: true`를 알렸고 DRM 문서가 아닐 때다.
  - 허용은 호스트만 바꾼다(`trainConsent`, 공유 패널 스위치, 세션마다). 처음에는 켜져 있다(사용자 결정 2026-12-16).
  - 모델이 답한 요청만 1분 동안 기억하고, 사용자별로 분당 60건까지 받는다.
  - 사용자는 `sha256(세션 소금:id)` 앞 12자로만 보낸다(`TUN_LLM_FEEDBACK`).
- **중계 서버** (`relay-server.ts`, `train-store.ts`)
  - 자기가 답한 요청의 문맥·원래 출력·모델·시간을 1분 동안 기억한다.
  - 피드백의 `shown`이 자기 출력을 `cleanCompletion`한 결과의 앞부분일 때만 한 줄을 쓴다. 그래서 호스트가 아무 글이나 기록하게 할 수 없다. 같은 요청에는 한 번만 쓴다.
  - SQLite(WAL, 1초마다 묶어 씀)의 `events` 표와 `v_events` 뷰에 쓴다(스키마는 계획 3.3과 같음, `prompt_version = PROMPT_VERSION`). 세션은 무작위 꼬리표다.
  - 보관 기간(`--train-retention-days`, 기본 180)과 크기 상한(`--train-max-mb`, 기본 2048)을 넘으면 오래된 것부터 지운다.
  - 1분 요약 로그에 모델별 수락률을 남긴다(글 없음). 트레이에 "학습 기록"이 보인다.
- **설정**: `--train-db <파일>`(exe 폴더 기준 상대 경로, `--vllm-url` 필요, `rhwp-cowork.json`의 `trainDb`), `--train-retention-days`, `--train-max-mb`.
- **검증**
  - `autocomplete.test.ts` "training record":
    - 형식 검사, `followupOf`, 설정, 저장소(읽기 전용 동시 열기, 보관 기간 삭제)
    - 끝에서 끝: 허용 전에는 기록 없음, 허용 뒤 `ignored`와 `accepted` 한 줄씩. 중계 서버가 만들지 않은 글, 두 번째 보고, 모르는 id는 쓰지 않음. 허용을 끄면 멈춤. DRM 문서는 제공하지 않음. 로그에 글이 없음
  - e2e `--relay`: 허용하면 모든 편집기가 "기록 중"이 되고, Tab과 Esc가 각각 `accepted`(`kept=1`)와 `dismissed` 줄이 된다.
- **C단계**: 12절(내보내기와 다시 학습).

## 11. 추천 5개와 Ctrl+Space (0.8.3, 사용자 요청 2026-12-16)

- 요청: 추천이 하나만 나오니 위아래 방향키로 고를 수 있게 상위 5개를 보여 줄 것. 기다리는 것 말고 Ctrl+Space로 바로 추천을 받을 것.
- **모델**: 중계 서버가 한 요청에 `n: 5`로 다섯 개를 뽑는다(`COMPLETE_CANDIDATES`, `completionRequestBody(…, n)`). 서로 다르게 나오도록 `temperature 0.7`, `top_p 0.95`로 조금 덥힌다. vLLM은 선택지 번호(`index`)를 붙여 섞어 흘려 보내고, `parseStreamChoices`가 번호별로 읽는다. 다섯 개가 모두 끝나거나 `[DONE]`이면 끝이다(`n`을 모르는 서버는 하나만 보내고 `[DONE]`).
- **순서**: `rankCompletions`가 각 출력을 `cleanCompletion`하고 같은 글을 합친다. 끝나면 **모델이 여러 번 낸 글이 위**, 같으면 선택지 순서다(스트리밍 중에는 선택지 순서). 편집기(보여 주는 목록)와 중계 서버(기록하는 목록)가 같은 함수를 쓴다.
- **전송**: `TUN_LLM_CHUNK`는 추천 번호 1바이트 + 글(`encodeLlmChunk`/`decodeLlmChunk`; 예전 중계 서버의 글만 든 조각은 번호가 맞지 않아 버림). hub → 편집기 `completeChunk{id, text, i?}`(`i` 없으면 0). 같은 앱 버전끼리만 붙으므로(`same`) 터널 버전은 그대로 2다.
- **단어 사전**: `LocalSuggester.suggestions(prefix, suffix, 5)`. 첫째는 예전 `suggest`와 같고, 나머지는 다음으로 그럴듯한 첫 낱말(치던 낱말의 다른 완성, 또는 앞 낱말 뒤에 두 번 이상 나온 다른 낱말)에 그 뒤 이어질 낱말을 붙인다.
- **상자**: 줄마다 하나, 골라진 줄은 배경색(`.rc-suggest-sel`). 안내 "↑↓ 고르기 · Tab 넣기 · Esc 닫기". ↑/↓는 추천이 둘 이상일 때만 상자가 가져간다(하나면 커서 이동). 글이 자라거나 끝난 뒤 순서가 바뀌어도 사용자가 고른 글은 그대로 골라져 있다.
- **Ctrl+Space**(`Autocomplete.askNow`): 기다림 없이 바로 요청한다. [자동완성 추천 보기]가 꺼져 있어도 되고, 낱말 가운데("보|고서")에서도 묻는다. 같은 자리에 이미 요청했거나 상자가 떠 있으면 그대로 둔다. 조합 중이면 확정된 뒤 묻는다. 쓸 수 없거나(모델·사전 없음, 남의 잠금), 글이 두 자보다 적거나, 추천이 없거나 실패하면 토스트로 알린다.
- **학습 기록**: 피드백에 `rank`(고른 것의 순번, 0이 맨 위)와 `offered`(보인 개수)를 더한다(`checkFeedback`). 중계 서버는 보인 글이 **자기 표본 중 하나**를 정리한 것의 앞부분인지 확인하고, 그 표본을 `raw`로, 자기가 매긴 목록을 `candidates`(JSON 배열, 위부터)로, `rank`를 함께 쓴다(스키마 2: 기존 파일은 열 때 열을 더하고 `v_events`를 다시 만든다). 고른 것과 고르지 않은 것이 함께 남으므로 나중에 선호 학습(DPO 등)의 쌍으로 쓸 수 있다.
- **모델 서버 부하**: 요청마다 최대 5배의 토큰을 만든다. 첫 글자 지연과 GPU 사용량을 실기에서 확인한다.
- **검증**: 단위 `complete.test.ts`(n, 선택지 번호, 순서, 조각 형식, rank 검사), `local-suggest.test.ts`(사전 여러 개), `autocomplete.test.ts`(중계 서버를 거친 두 번째 추천과 `rank`·`candidates` 기록). e2e 직접 연결: 추천 3개가 줄마다 보이고 ↓↓↑로 둘째를 골라 Tab이 모두에게 반영, 자동 추천을 끄고 Ctrl+Space로 바로 추천. `--relay`: 가짜 모델의 두 번째 표본을 ↓로 골라 넣으면 기록에 `rank 1`.

## 12. 학습 데이터 내보내기와 다시 학습 (C단계, 2026-12-16)

- `scripts/export-training.ts`(제품 밖, Node 24): 학습 기록을 읽기 전용으로 읽어 TRL 대화형 JSONL을 만든다.
  - `--format kto`(좋음/나쁨), `dpo`(대신 쓴 글 > 추천, 고른 추천 > 함께 보인 다른 추천), `sft`
  - `stats`: 모델별 수락률, 글 없음
  - 거르기: `--since`/`--until`/`--model`. 세션 단위 평가 나누기: `--eval-share`/`--eval-out`. 같은 줄 빼기
- 프롬프트는 기록의 `prompt_version`으로 다시 만든다(`promptMessages`, `complete.ts`). 프롬프트 문구를 바꾸면 판을 올리고 옛 문구를 남긴다.
- 스키마, 신호 규칙, 명령: `docs/autocomplete-data.md`. Unsloth 학습 → vLLM `--enable-lora` → 중계 서버 `--vllm-model` → 수락률 비교 절차: `docs/자동완성-모델-학습.md`. 특히 Gemma 템플릿의 trim이 추천 앞 띄어쓰기를 지우는지 점검한다(4절).
- 검증: `tests/unit/export-training.test.ts`(신호 판단, 세 형식, 겹치는 후보, 평가 나누기, 명령줄, `TrainStore`가 쓴 파일로부터 끝에서 끝, `stats`에 글 없음, 스키마 1 파일).

## 13. 추천 개수와 품질 기준 (0.8.4, 사용자 결정 2026-12-16)

- **결정**
  - 개수가 먼저다: 추천할 글이 있으면 **적어도 3개**를 보인다. 4·5번째는 품질 기준을 넘을 때만 넣는다.
  - 모자라면 채운다. 순서는 모델 추천, 긴 추천의 앞부분(짧은 변형), 호스트 PC 단어 사전이다.
  - 앞부분만 다른 비슷한 추천은 합치지 않는다.
  - 저절로 뜨는 상자는 1위가 바닥 기준을 넘을 때만 띄운다. Ctrl+Space는 언제나 3개까지 채운다.
  - 표시 방식(혼합): 1~3번째는 흘려보내고, 4·5번째는 다 만들어져 기준을 넘은 것만 보인다. 이미 보인 줄은 밀어내지 않는다.
  - 표본 수 `n`은 8로 시작해 운영하면서 정한다. 기준값은 1~2주 그림자 기간(점수만 기록)과 재생 평가로 정한다.
- **중계 서버가 순서를 정한다** (`relay-server.ts`, `complete.ts`)
  - `StreamSlots`: 글이 보이기 시작한 순서대로, 서로 다른 표본 3개(`COMPLETE_STREAM_SLOTS`)만 흘려보낸다. `TUN_LLM_CHUNK`의 첫 바이트는 모델의 선택지 번호가 아니라 **칸 번호**다.
  - 끝나면 `pickSuggestions` 결과를 `TUN_LLM_END{ok, final}`로 보낸다. 순서는 다음과 같다.
    1. 흘려보낸 것(점수순)
    2. 3개까지는 점수와 상관없이 다른 표본
    3. 5개까지는 기준을 넘은 것
    4. 3개 미만이면 짧은 변형(`shortVariant`: 첫 문장 끝, 쉼표, `~며 ~하고 ~하여 ~지만 ~는데` 같은 이음 어미 뒤에서 자름)
  - 편집기는 `final`로 목록을 바꾼다(고른 줄은 그대로 골라져 있음). `final`이 없으면 예전처럼 스스로 순서를 정한다.
- **다듬기 규칙** (`tidyCompletion`, 완성된 추천에만)
  - 바로 이어 되풀이한 구절은 한 번만 남긴다(글자가 2자 이상인 단위만, "1,000,000"은 그대로).
  - 닫히지 않은 괄호나 따옴표는 그 앞에서 자른다.
  - 64토큰에서 잘린 출력(`finish: length`)은 마지막 문장 끝이나 어절에서 끝낸다.
- **점수** (`scoreSamples`)
  - 합의: 같은 첫 어절로 시작한 표본 수.
  - 확률(`--vllm-logprobs on`일 때): 토큰 확률의 기하 평균과 가장 낮은 토큰 확률. 토큰 전체에 대한 값이라 정리에서 잘린 부분도 들어간다(근사).
  - 순서: 합의 → 확률 → 표본 순서.
- **기준** (중계 서버 인자, `rhwp-cowork.json`의 `relayServer`에도 같은 키)

  | 인자 | 뜻 |
  |---|---|
  | `--suggest-min-support` | 4·5번째 자리의 합의 기준 |
  | `--suggest-min-prob` | 4·5번째 자리의 확률 기준 |
  | `--suggest-floor-prob` | 저절로 뜨는 상자의 바닥 기준 |

  - 아무 기준도 없으면 그림자 기간이다(5개까지 다 보이고 점수만 기록).
  - 확률 기준은 `--vllm-logprobs on`이 있어야 받는다.
  - 바닥 기준이 있으면, 저절로 뜨는 요청은 기준을 넘는 표본이 끝날 때까지 아무것도 흘려보내지 않는다(그만큼 늦게 뜸). 끝까지 없으면 `gated`로 끝나고 사전으로도 채우지 않는다.
  - Ctrl+Space는 요청에 `explicit`을 실어 보내고, 바닥 기준을 쓰지 않는다.
- **샘플링 인자**: `--vllm-n`(1~10, 기본 8), `--vllm-temperature`, `--vllm-top-p`, `--vllm-min-p`(vLLM `min_p`, 0이면 끔), `--vllm-logprobs on|off`. 시작 로그에 설정이 한 줄로 남는다(`describe()`, 키 값은 없음).
- **사전 채우기** (`hub.ts`)
  - 중계 서버의 목록이 3개보다 적으면(`gated`가 아닐 때) 호스트가 사전 추천을 붙이고, 그 위치를 `completeEnd.local`로 알린다.
  - 편집기는 그 줄 끝에 "· 단어"를 붙인다.
  - 사전 줄을 받으면, 모델 쪽 피드백은 "맨 위 모델 추천을 무시하고 그 글을 썼다"(`ignored` + `followup`)로 간다. 중계 서버는 자기가 만들지 않은 글을 기록하지 않는다.
- **기록** (학습 기록 스키마 3)
  - `candidates`는 보인 목록이다(사전 줄은 빠짐). 하나일 때도 남는다.
  - `scores`(JSON, 후보마다 `{k: m|v, s: 합의, p: 확률, q: 최저 토큰 확률, f: 끝난 까닭}`)와 `samples`(받은 표본 수)가 더해진다.
  - 1분 요약 로그에는 다음 숫자만 남는다: `shown 0-5: …`(상자 줄 수 분포), `under floor`, `variants`, `samples avg`, `distinct avg`.
- **기준 정하기**
  - `node scripts/export-training.ts <기록> --format stats`의 다음 표에서 정한다: 상자 줄 수, 위치별, 합의별, 확률 구간별, 종류별(모델과 짧은 변형) "받음/보임".
  - `scripts/replay-eval.ts`는 기록된 문맥을 모델 서버에 다시 보내, 설정별로 다음을 비교한다(`docs/autocomplete-data.md` 7절):
    - 실제로 쓴 글이 1·3·5위 안에 든 비율
    - 상자 줄 수
    - 지연
- **검증**
  - 단위: `tests/unit/suggest-pick.test.ts`
    - 요청 본문, logprobs 해석
    - 다듬기 규칙, 짧은 변형, 점수
    - 고르기(3개 우선, 기준, 흘려보낸 줄 유지, 변형 채우기)
    - 터널 END, 설정
  - 단위: `autocomplete.test.ts` "suggestion pick through the relay"
    - 바닥 아래에서는 흘려보내지 않고 `gated`, 채우지 않음
    - Ctrl+Space는 흘려보내고 사전으로 3개 채움(`local`)
    - 바닥을 넘으면 보임, 모델 3개면 사전 없음
    - 요약 줄, 로그에 글 없음
  - 단위: `export-training.test.ts`(스키마 2→3, `stats` 표), `replay-eval.test.ts`
  - e2e `--relay`: 모델 추천 2개 + 사전 1개("· 단어" 표시)가 보이고, ↓↓ Tab으로 사전 줄이 모두에게 들어감
- **사내에서 확인할 것** (`docs/남은-일.md` 7절)
  - `n: 8`의 GPU 부하와 지연, 실제로 서로 다른 추천 수(`distinct avg`)
  - vLLM의 logprobs 지원과 그 값이 온도 적용 전 값인지 후 값인지(`--logprobs-mode`)
  - 그림자 기간 뒤 기준값

## 14. LLM 추천은 공동편집마다 동의 (0.9.3, 사용자 결정 2026-12-18)

- **결정**
  - LLM 추천은 공동편집마다 **꺼진 채** 시작한다. 켤 때마다 경고에 동의해야 한다.
  - 경고 문구(사용자 결정 2026-12-19, "경고가 너무 강하면 아무도 안 쓴다"): "LLM 추천을 켤까요?", 보내는 글(앞 최대 500자, 뒤 최대 200자)과 "보내는 구간은 모두 암호화합니다." 서버에 저장하는지·하지 않는지는 말하지 않는다. 기록하는 중계 서버(`--train-db`)에서도 덧붙이지 않는다(처음 A안의 기록 안내 줄도 빼기로, 같은 날). 기록 중임은 공유 패널의 안내 줄과 상자의 "기록 중"으로만 알린다. 끝줄 "보안 문서에서는 켜지 마세요"는 "원내 AI 학습에 포함시키길 원하지 않는다면 켜지 마세요."로 바꿨다(같은 날). "모두 암호화"가 사실이려면 중계 서버의 `--vllm-url`이 https이거나 같은 PC여야 한다(코드는 http도 받음, 사용설명서 11장에 적음).
  - 호스트 PC 단어 사전 추천("단어 추천")은 그대로 기본으로 켠다. 호스트 PC 밖으로 나가지 않고 기록되지 않는다.
  - 호스트의 [학습용 기록 허용] 기본값(켜짐, 2026-12-16)은 그대로 둔다. 실제로는 LLM 추천을 켠 사람의 선택만 기록된다.
- **프로토콜**: `complete`에 `model?: boolean`(`packages/protocol/src/messages.ts`). 그 사람이 이 공동편집에서 LLM 추천을 켰을 때만 `true`다.
- **허브** (`hub.ts` `onComplete`)
  - `model !== true`면 모델로 보내지 않는다. 사전이 있으면 `answerLocally`로 답하고, 없으면 `end(false, 'model-off')`(모델이 없을 때는 예전처럼 `unavailable`).
  - 모델이 답하지 않았으므로 `rememberAnswer`가 없고, 그 요청의 피드백은 중계 서버로 가지 않는다(학습 기록 없음).
- **편집기**
  - `session.ts`: 메모리 상태 `modelOptIn`(새로 고침하면 꺼짐), `setLlmOn(on)`, `llmOn`.
  - 기록이 꺼진 동안 켰는데 호스트가 기록을 켜면(`train` 메시지) LLM 추천을 끄고 "학습용 기록이 켜져 LLM 추천을 껐습니다. 다시 켜려면 공유 패널에서 켜세요."라고 알린다. 기록이 켜진 동안 동의했으면 기록이 꺼졌다 다시 켜져도(재연결 포함) 그대로 둔다(`optInRecorded`).
  - `share-panel.ts`: 호스트가 모델이 있는 중계 서버에 연결됐을 때(`autocompleteSource === 'model'`)만 [LLM 추천 사용(이 공동편집)]을 보인다. 켜면 `confirm()` 경고, [취소]면 꺼진 채로 둔다. 안내 문구는 "호스트 PC의 단어 사전으로 추천합니다(LLM 추천은 꺼져 있음)".
  - `autocomplete.ts`: Ctrl+Space도 같은 스위치를 따른다. `model-off`로 끝나면 "LLM 추천이 꺼져 있습니다. 공유 패널에서 켜세요."
- **검증**
  - 단위: `autocomplete.test.ts`(플래그 없으면 `model-off`·모델 요청 0건, 학습 기록 0행), `local-suggest.test.ts`(모델이 있어도 플래그 없으면 사전이 답함)
  - e2e `--relay`: 꺼진 동안 가짜 모델의 요청 수가 그대로, 켜면 경고("LLM 서버", "암호화", "원내 AI 학습"; 기록하는 중계 서버에서도 "기록"과 "보안 문서"는 없음) 뒤 모델 추천, 기록이 꺼진 동안 켜면 호스트가 기록을 켤 때 꺼짐

## 15. PC 단어 추천 개선: 문서 구절, stupid backoff, 조사, 측정 (0.9.4, 사용자 결정 2026-12-19)

- **요청과 결정**: LLM을 쓰지 않을 때의 단어 추천을 개선한다. 한글 자동완성 기법을 조사해 제안한 것 중 1~4를 모두 적용한다("PC단어 추천은 1~4 모두 적용"): 1 글자 절약률 측정, 2 문서 안 반복 구절, 3 조사 떼고 다시 찾기, 4 stupid backoff. 자모 단위 맞추기와 조합 중 추천은 보류, 형태소 분석기·신경망은 하지 않는다(반입 크기, 라이선스). 문서 구절은 아무것도 저장하거나 보내지 않으므로 DRM 문서에서도 쓴다(사전은 DRM 문서에서 배우지 않는 규칙 그대로).
- **배경**: 한글은 마지막 글자가 조합 중으로 남아 추천이 거의 띄어쓰기·문장부호 뒤에만 뜬다(3.3). 그래서 낱말 중간 완성보다 다음 낱말·구절 예측이 중심이다. 띄어쓰기 단위 낱말은 조사가 붙어("보고서를", "보고서의") 횟수가 흩어진다.
- **1. 측정** (`scripts/suggest-eval.ts`)
  - 문서마다 그 문서를 뺀 나머지로 사전을 채우고(leave one out), 그 문서를 처음부터 한 글자씩 다시 친다. 편집기가 요청하는 자리(띄어쓰기·문장부호 뒤, 그 문단에 글자 2자 이상)마다 사전(허브처럼 요청 전에 `learnTyping`)과 지금까지 쓴 문단의 구절로 추천을 만든다. 뒤 글이 그대로 이어지는 추천 중 가장 많이 줄여 주는 것을 받는다(비용: Tab 1 + ↓ 횟수). 사람이 상자를 늘 본다고 본 상한이다.
  - 타자 수: 한글 음절은 두벌식 자모 수(겹모음 ㅘ 등, 겹받침 ㄳ 등은 2), 그 밖의 글자는 1.
  - 출력: 글자 절약률, 요청 자리 중 상자가 뜬 비율, 상자 중 받은 비율(헛상자의 반대), 받은 것 중 첫 줄 비율.
- **2. 문서 구절** (`packages/protocol/src/phrases.ts`; 편집기 `main.ts` `phrases`, `autocomplete.ts`)
  - 커서가 있는 문장의 마지막 낱말 6개부터 2개까지, 그 글이 문서의 다른 곳(낱말 경계에서 시작)에 있으면 그 뒤를 문장 끝·문단 끝·6낱말까지 잘라 후보로 삼는다(infini-gram의 가장 긴 접미 일치와 같은 생각). 긴 일치가 먼저, 같은 길이면 자주 나온 것이 먼저다. 각 구절 다음 줄에 그 앞 두 낱말만도 넣는다. 최대 3줄(`PHRASE_MAX`)이고 나머지는 사전이 채운다.
  - 낱말 2개만 맞으면 같은 구절이 두 번 이상 나왔어야 한다. 커서 바로 뒤에 이미 그 구절의 첫 낱말이 있으면 뺀다(커서 자리 자신도 이렇게 빠진다).
  - 편집기가 자기 화면의 문서에서 찾는다(본문과 표 한 단계, 최대 2만 문단, `documentTexts`). 문서가 바뀐 뒤 첫 요청에서만 다시 읽는다(어댑터 `documentMutations`).
  - 모델 없이 답할 때(사전 답 `src='local'`, 아무 줄 없이 끝남, 실패)만 쓴다. 모델이 답하면 지금처럼 중계 서버의 목록을 쓴다.
- **3·4. 사전 점수** (`local-suggest.ts` `nextScored`, `lexicon.ts` `stemOf`·`stemForms`)
  - 다음 낱말 점수는 앞 두 낱말 뒤 비율, 없으면 0.4 × 앞 낱말 뒤 비율, 없으면 0.16 × 조사만 다른 형태들 뒤 비율이다(stupid backoff, Brants 외 2007). 단계마다 두 번 이상 나온 낱말만 센다.
  - 첫 낱말은 점수 0.16 이상(예전 "앞 낱말 뒤 40%"와 같은 문턱), 뒤에 이어 붙이는 낱말은 0.8 이상이다(예전 0.4~0.5). 추천은 전부 맞아야 받으므로 긴 이음은 덜 받혔다.
  - 조사 떼기: 형태소 분석기 없이 조사 46개(받침 유무에 맞는 것만, "로" 꼴은 ㄹ 받침 뒤에도)를 떼고, 줄기는 두 음절 이상이어야 한다. 형태 목록은 `json_each`로 한 번에 조회한다(SQLite 3.38+, Electron의 Node도 같음).
- **측정 결과** (2026-12-19, 실측): rhwp 시험 자료에서 뽑은 서로 다른 한글 문서 16편(보도자료, 보고서, 계약서, 법령 연구 등, 약 50만 자, 98만 타).

  | 설정 | 글자 절약률 | 상자 뜬 비율 | 상자 중 받은 비율 |
  |---|---|---|---|
  | 0.9.3 사전만 | 1.8% | 7.9% | 30.8% |
  | 사전 개선(3·4)만 | 2.2% | 8.5% | 37.9% |
  | 0.9.3 사전 + 문서 구절(2) | 3.1% | 9.2% | 30.3% |
  | **0.9.4 (2·3·4)** | **3.4%** | 9.7% | 36.0% |
  | 0.9.4에서 조사 떼기(3)만 끔 | 3.4% (절약 타 수 −0.5%) | 9.6% | 36.1% |

  - 고른 값의 근거: 문서 구절을 낱말 2개·한 번만으로 받으면 3.5~3.7%지만 상자가 13.3%로 늘고 받은 비율이 20~26%로 떨어졌다. 구절을 6낱말로만(짧은 줄 없이) 주면 3.2%였다. 이어 붙이는 문턱 0.2/0.4/0.6/0.8/잇지 않음은 사전만으로 1.8/2.0/2.1/2.2/2.2%였다(받은 비율 27/31/35/38/43%). 조사 단계 가중치를 0.4로 올리면 같은 3.4%에 상자만 10.5%로 늘었다.
  - 조사 떼기는 이 자료에서 효과가 작았다(사전 쪽 +1% 안팎). 사용자 결정대로 넣어 두었다.
- **미확인**: 사내 보고서에서의 효과(시험 자료는 공개 문서다). 실제 사람이 받는 비율(측정은 상한). Windows 사내 PC에서 문서를 다시 읽는 시간(아래 e2e 값은 개발 PC).
- **검증**
  - 단위: `phrases.test.ts`(긴 일치 먼저, 문장 끝, 짧은 줄, 두 낱말은 두 번, 낱말 안 일치 제외, 커서 뒤에 이미 있는 구절 제외, 타자 수, 다시 쓰기 시뮬레이션), `local-suggest.test.ts`(조사 떼기, backoff 순서, 확실할 때만 잇기, 조사만 다른 형태로 찾기)
  - e2e 직접 연결: 같은 문단에 "분기 실적을 보고드립니다. 주간 실적을 보고드립니다. 월간 실적을 보고드"를 치면 상자가 ["립니다."(문서 구절), "립니다"(사전)]이고 Tab이 모두에게 들어간다. 2000문단(15만 자)을 붙여 넣은 뒤 문서를 다시 읽고 찾는 데 39 ms, 그다음은 0 ms였다(개발 PC, `--relay` 실행). 문서가 바뀐 뒤 모델 없이 답하는 첫 요청마다 이만큼 든다.
- **바꾼 파일**: `packages/protocol/src/phrases.ts`(새), `lexicon.ts`(`stemOf`, `stemForms`, `caretWords().sentence`), `complete.ts`(문맥 한도), `packages/server/src/local-suggest.ts`, `packages/client/src/autocomplete.ts`·`main.ts`·`rhwp-adapter.ts`(`documentMutations`)·`share-panel.ts`(경고 문구), `scripts/suggest-eval.ts`(새), 시험(`phrases.test.ts` 새, `local-suggest.test.ts`, e2e), 문서(사용설명서 4·11장, 이 문서, `autocomplete-data.md`, `자동완성-모델-학습.md`, CLAUDE.md).
