# 중계 서버 ("우체부" 서버, 다른 망 연결)

상태: `same` 정책 구현·자체 시험 끝남, 0.9.0에서 한 포트에 여러 공동편집(방)으로 바꿈(2026-12-17), 직원 PC(Windows) 확인 전. `verified` 정책은 아직 구현하지 않음 (2026-12-15)
무엇을: 층·부서가 달라 참여자 PC가 호스트 PC에 바로 닿지 않을 때, 사내 서버에서 켜 둔 중계 서버가 연결을 이어 준다. 직접 연결(P2P)은 그대로 둔다.
어떻게:
- 호스트가 중계 서버로 나가는 WebSocket 터널 하나를 연다. 중계 서버는 세션마다 방 번호를 주고(0.9.0, 모든 세션이 포트 하나를 같이 씀), 참여자 요청 가운데 **정해진 것만** 형식을 검사해 터널로 넘긴다.
- 편집기와 참여 페이지는 중계 서버가 **자기 exe 안의, 해시로 확인한 파일**로 내려 준다. 그래서 호스트는 중계 서버와 같은 버전이어야 한다.
- 실시간 통신은 지금의 링크 키 종단 간 암호화(`docs/lan-encryption.md`) 그대로다. 호스트↔중계 서버 터널도 연결마다 키를 맞춰 암호화한다(3.3, 2026-12-16).

## 1. 배경

- 참여자는 `http://<호스트 IP>:7700/j/<토큰>#k=…`로 호스트 PC에 직접 붙는다. 망이 나뉘어 있거나 호스트 PC가 들어오는 연결을 받지 못하면 참여할 수 없다.
- 사내에는 여러 망에서 닿는 서버 구역이 있고, 그쪽으로 나가는 연결은 대개 열려 있다.
- 사용자 요구(2026-12-15): 다른 망 연결 중계(세션 상시 보관은 제외)이다. 포트를 통한 공격을 막고, **정해진 형식만 전달해 악성 코드가 퍼지지 않게** 해야 한다. 등록 키는 없고, 신뢰 수준은 지금 랜과 같으며, P2P는 유지한다.

## 2. 결정 (사용자 결정, 2026-12-15)

| 항목 | 정한 것 | 버린 것과 이유 |
|---|---|---|
| 중계 방식 | HTTP·WebSocket을 해석하는 **허용 목록 관문**. 호스트는 나가는 터널 하나 | 바이트를 그대로 넘기는 터널(형식을 검사할 수 없음), 중계 서버로 127.0.0.1에 다시 접속(관리 API가 열림) |
| 세션 구분 | **0.9.0부터** 한 포트에서 경로 앞 `/s/<방>/`(방 = 중계 서버가 주는 12 hex)로 가른다(사용자 결정 2026-12-17: 방화벽이 7800~7810만 열려도 10개 넘는 공동편집). 편집기·참여 페이지의 나머지 파일은 `/edit/…`, `/join/…` 절대 경로 그대로 모든 방이 같이 쓴다 | 0.8.x: 세션마다 포트 하나(7801~7899, 포트 수만큼만 동시에 열림) |
| 편집기 출처 | 중계 서버 exe 안의 파일. 시작할 때 exe 안의 해시 목록(manifest)으로 확인하고, 목록에 있는 파일만 내려 줌 | 호스트가 보낸 파일 넘기기(등록 키가 없어 악의적인 호스트가 사내 주소로 코드를 퍼뜨릴 수 있음) |
| 버전 정책 | 기본 `same`: 중계 서버와 같은 버전 호스트만 등록. 다르면 업데이트 유도 | 아무 버전이나(편집기와 허브 형식이 안 맞음) |
| 검증 해시 | 신뢰 서버 `https://otmgt.fss.or.kr/rhwp/manifests/<버전>.json`(Apache 정적 파일, 담당자가 반입·업로드). https만 | 중계 서버를 거쳐 받기(바꿔치기 가능) |
| 업데이트(2026-12-30부터 정식 버전은 자동으로 받음, 3.7) | 중간안: 묻고 → 중계 서버에서 exe 받기 → 신뢰 서버의 exe 해시로 확인 → exe 옆에 `rhwp-cowork-<버전>.exe` → [새 버전으로 열기] | 실행 중인 exe 바꿔 끼우기(Windows 실기 확인 뒤 따로 정함) |
| 검증 서버가 멈춤 | 참여자: 경고 뒤 승인하면 지금 버전으로 접속. 확인 못 한 exe는 설치하지 않음 | 무조건 차단 |
| 실행 | 같은 exe `--relay`, 빌드가 내놓는 `rhwp-cowork-relay.bat`을 관리자가 실행(0.9.6부터 bat은 같은 폴더의 가장 최근 `rhwp*.exe`를 실행하고, 설정은 bat 옆의 `run_config.ini`에서 읽으며(`이름=값` → `--이름=값`, 예시 `run_config.ini.example`), `manifest-dir`이 있으면 옆의 `<버전>.json`을 그 폴더로 옮김: 2026-12-30). 서비스 등록 없음 | Windows 서비스(관리자 권한, Electron) |
| 등록 키 | 없음. 대신 IP별 등록 횟수·세션 수 상한, `--allow-hosts` | 키(사용자 선택) |

## 3. 설계

### 3.1 구성

```
[참여자 PC, 다른 망]                          [사내 서버: rhwp-cowork.exe --relay]                 [호스트 PC]
 http://<중계>:7800/s/<방>/j/<토큰>#k=…  ─▶  포트 7800 (허용 목록 관문)                  ◀── 터널 ─── relay-client.ts
                                               /s/<방>/…   방마다 한 공동편집                              (나가는 연결)
                                               /tunnel, /relay/version, /relay/app, 받기 페이지 /, /edit/…, /join/… (공용)
```

- `--session-port 7801`을 주면 방(`/s/…`)은 7801에서만, `/tunnel`은 7800에서만 받는다. 공용 파일·받기 페이지·`/relay/version`은 두 포트 모두.
- 0.8.x bat의 `--ports 7801-7899`는 `--session-port 7801`로 읽는다(방화벽 설정을 그대로 쓰도록).

### 3.2 무엇이 지나가나 (`packages/protocol/src/relay.ts` `relayRoute`)

방(`/s/<방>/…`, 한 공동편집)의 요청. 호스트에는 방 뒤의 경로(`/api/invite/<토큰>`, `/api/join`)만 넘긴다. 방은 `--allow-clients` 주소만.

| 요청 | 처리 |
|---|---|
| `GET /s/<방>/`, `/s/<방>/index.html`, `/s/<방>/j/<토큰>` | 중계 서버 자기 참여 페이지. 그 방의 세션 쿠키가 있으면 `/s/<방>/`는 `/s/<방>/edit/`로 302. 참여 페이지(`join.js`)는 자기 주소에서 방을 읽어 아래 호출과 이동에 붙인다 |
| `GET /s/<방>/edit/` | 중계 서버 자기 편집기 첫 페이지(`EDITOR_CSP`). 그 방의 쿠키가 없으면 `/s/<방>/`로 302 |
| `GET /s/<방>/api/invite/<토큰>` | 터널로 그 방의 호스트에 묻는다. 답은 `checkInviteBody`로 다시 만든다(`status` 열거값, `doc` ≤ 255자, `expiresAt` 수, `app`은 중계 서버 것) |
| `POST /s/<방>/api/join` | `Content-Type: application/json`, 본문 16KB 이하. 답은 `checkJoinBody`(`{ok:true, redirect:'/edit/'}` 또는 `{ok:false, reason}`; 참여 페이지가 방을 앞에 붙여 이동). `Set-Cookie`는 중계 서버가 `rc_sid_<8hex>=<값>; HttpOnly; SameSite=Strict; Path=/s/<방>/`로 만든다 |
| `GET /s/<방>/ws` | Origin이 `http://<Host>`와 같고 그 방의 쿠키 형식이 맞아야 한다. 호스트가 그 쿠키의 참여자를 받아들일 때만 업그레이드한다. 양쪽 모두 첫 메시지는 hello 텍스트(≤ 256B), 그 뒤는 17B 이상 256MB 이하(호스트와 같음)의 바이너리만. 닫기 코드는 1000·1001·4000~4999만 넘긴다. 한 방에 200개까지 |
| 없는(끝난) 방 | 초대 확인은 `{status:'invalid-token'}`, 참여는 `{ok:false, reason:'invalid-token'}`, 편집기는 방으로 302, WebSocket은 404. 어느 호스트에도 묻지 않는다 |

모든 방이 같이 쓰는 것(`--allow-clients`나 `--allow-hosts` 주소, `/relay/version`은 누구나):

| 요청 | 처리 |
|---|---|
| `GET /`, `/index.html`, `/download` | 받기 페이지(`join/download.html`) |
| `GET /join/<파일>` | 참여 페이지 파일(해시 목록에 있는 것만) |
| `GET /edit/<파일>` | 편집기 파일(`/edit/assets/…`는 `immutable`). 편집기 첫 페이지(`/edit/`, `/edit/index.html`)는 방 안에서만이라 `/`로 302 |
| `GET /relay/version`, `/relay/app`, `/download/app` | `{app, exe}`와 중계 서버 자기 exe. exe는 신뢰 서버의 해시와 맞을 때만 내주고, IP별로 동시에 하나씩 |
| `GET /relay/forms`, `/relay/forms/<id>` | 양식 목록과 양식 하나(0.9.5, `forms.ts`). `--allow-hosts` 주소만(방 참여자 주소로는 안 됨). 중계 서버 exe 폴더의 `forms`(`npm run relay`는 `--forms <폴더>`)에서 읽어 크기·SHA-256·HWPX를 검사하고 `encodeForm`으로 다시 만들어 보낸다(디스크의 바이트를 그대로 넘기지 않음). 받기만 하고 올리는 경로는 없다 |
| `GET /tunnel` (WebSocket) | 호스트 등록(3.3). `--session-port`를 쓰면 등록 포트에서만 |
| 그 밖(`/host`, `/api/admin/*`, `/api/me`, `/j/<토큰>` 같은 방 없는 0.8 링크, 다른 경로·메서드) | 404/405. 호스트에 묻지 않는다 |

- 호스트가 규칙을 어기면(스키마 밖 답, hello·암호 프레임이 아닌 메시지, 모르는 터널 프레임) 그 세션을 끝내고 호스트 IP를 30분 막는다.
- 참여자가 규칙을 어기면(잘못된 hello, 평문 프레임, 요청 상한 초과) 경고를 하나씩 쌓는다. 10분 안에 10번이면 30분 막는다.

### 3.3 터널 (`relay.ts`, `relay-client.ts`, `tunnel-cipher.ts`)

- 터널은 암호화한다(사용자 결정 2026-12-16, 터널 버전 2).
  1. 연결마다 양쪽이 새 X25519 키 쌍을 만들고, 평문 `hello{v, k}`(공개키 32B)를 하나씩 보낸다.
  2. 공유 비밀 → HKDF-SHA256(salt = 호스트 공개키 ‖ 중계 공개키, info `rhwp-cowork tunnel v2 h2r`/`r2h`)으로 방향마다 키 하나.
  3. 그 뒤 메시지는 모두 **터널 프레임 전체**를 ChaCha20-Poly1305로 봉인한 것이다. nonce는 `0 4B ‖ 프레임 번호 8B`(랜 암호와 같은 모양). 등록(`register`)부터 봉인된다.
  - 풀리지 않는 메시지(위조, 손상, 반복, 순서 바뀜)가 오면 호스트는 연결을 끊고 다시 붙는다. 중계 서버는 3.2의 "규칙 위반"으로 다룬다.
  - 키 교환과 HKDF는 `node:crypto`(Electron의 BoringSSL에서 동작, 실측), 암호는 `@noble/ciphers`다.
  - 막는 것: 호스트와 중계 서버 사이 망에서 엿보기(자동완성 글, 참여 요청, 등록 정보). 막지 못하는 것: 중간에서 중계 서버인 척하는 공격(중계 서버 키를 고정하지 않음, 사용자가 고른 A안). 중계 서버 자신은 지금처럼 모두 본다.
  - 버전 1 호스트(평문 `register`)에는 평문 `refused{version}`을 보내 업데이트를 안내한다.
- 프레임 모양은 `종류 1B ‖ 흐름 id 4B ‖ 내용`이다. 종류는 다음과 같다.
  - 키 교환(평문, 양쪽 첫 프레임): `hello{v, k}`
  - 등록: `register{v, app, cookie, resume?}`, `assigned{port, resume, relay, policy}`, `refused{reason, relay?}`
  - API: `api{method, path, cookie?, ip, body?}`, `apiResult{status, body, setCookie?}`
  - WebSocket: `wsOpen{cookie, ip}`, `wsAccept`, `wsRefuse`, `wsMsg(종류 1B ‖ 데이터)`, `wsClose{code}`
  - 자동완성(중계 서버에 모델 서버가 있을 때, `docs/autocomplete.md`): `llmReq{prefix, suffix}`, `llmChunk`(UTF-8 글), `llmEnd{ok, reason?}`, `llmCancel`. `assigned.llm`으로 제공 여부를 알린다.
- 호스트 쪽은 받은 요청을 `CoworkHttp.relayApi()`와 `attachRelayed()`에 직접 넘긴다. 가짜 소켓이나 127.0.0.1 재접속이 없으므로 `/host`와 관리 API에 닿을 길이 없다.
- 끊기면 1초에서 30초까지 늘려 가며 다시 연결한다. 등록 때 받은 128비트 재연결 토큰으로 2분 안에는 같은 방을 다시 받는다. 그동안 참여자 요청에는 503, WebSocket에는 1013을 준다.
- 흐름별 크레딧은 두지 않았다(계획과 다름). `same` 정책에서는 파일이 터널을 지나지 않고, WebSocket 메시지 크기는 256MB(호스트와 같음)로 막혀 있다. 대신 참여자 쪽 송신 버퍼가 128MB를 넘으면 그 연결을 닫고, 터널 버퍼가 256MB를 넘으면 그때 메시지를 보낸 참여자 연결을 1013으로 닫는다(편집기가 다시 연결함).

### 3.4 세션별 쿠키와 브라우저 저장소 (`http.ts`, 0.9.0)

- 쿠키 이름은 세션마다 `rc_sid_<8hex>`다(`CoworkHttp.cookieName`). 직접 연결도 같은 이름을 쓴다. 호스트는 등록할 때 이 이름을 알려 주고, 중계 서버는 그 방에서 이 쿠키만 넘긴다.
- 중계 서버에서는 쿠키를 `Path=/s/<방>/`로 준다. 브라우저는 그 방의 요청에만 그 방의 쿠키를 보내므로, 한 브라우저가 여러 공동편집에 들어가도 섞이지 않는다.
- 모든 방이 출처(`http://<중계>:7800`) 하나를 같이 쓰므로 브라우저 저장소를 점검했다(2026-12-17).
  - localStorage: 이름·색(`rhwp-cowork-name`/`-color`), 하이라이트 보기, 자동완성 끄기, 글꼴 목록 서명, 모양 복사. 같이 써도 되는 개인 설정이다(이름 기억이 방마다 따로이던 0.8.x의 미결이 풀림).
  - sessionStorage: 링크 키를 방마다 다른 이름(`rhwp-cowork-key:/s/<방>`)으로 둔다(`secure-channel.ts`). 같은 탭에서 다른 공동편집으로 갔다가 돌아와도 키가 바뀌지 않는다.
  - IndexedDB: rhwp-studio의 자동 저장은 이미 꺼져 있다. 문서 이력(편집 > 문서 이력, Ctrl+Shift+H)은 문서 전체를 이 브라우저에 남기므로 공동편집 중에는 막는다(`edit:document-history`, 참여자 PC에 문서 사본을 남기지 않는 원칙과 같음). 최근 문서 목록에는 문서 이름만 남고, 그 목록을 여는 명령은 이미 막혀 있다.

### 3.5 포트와 공격 방어 (`relay-server.ts`, `relay-config.ts`)

- **명령줄**: `--relay [--port 7800] [--session-port 7801] [--max-sessions 100] [--bind] [--max-sessions-per-host 3] [--allow-hosts CIDR,…] [--allow-clients CIDR,…] [--manifest-url=https://…]`. `rhwp-cowork.json`의 `relayServer`에도 같은 항목을 둘 수 있고, 명령줄이 우선한다. URL 값은 `=`로 붙여 쓴다: Windows Electron은 URL 같은 인자 뒤에 인자가 더 있으면 JS가 돌기 전에 exe를 끝낸다(종료 코드 255, 창·로그 없음, `electronRefusesArgs`, `docs/autocomplete.md` 5절).
- **등록 포트의 받기 페이지(0.8.2)**: `GET /`, `/index.html`, `/download`는 자기 해시 목록의 `join/download.html`(ES5, IE11, `JOIN_CSP`, `no-store`), 참여 페이지·편집기 파일(`/join/…`, `/edit/…`)도 같은 주소 조건으로 낸다(0.9.0, 방들이 같이 씀). 페이지와 `/relay/app`은 `--allow-clients`나 `--allow-hosts`에 든 주소에만(빈 목록은 누구나), 차단된 주소는 403. `/relay/version`은 그대로 공개. 페이지에는 세션 수·호스트 주소·링크를 싣지 않는다. exe를 내줄 때만 `download app <ip> (<크기> B)`를 로그에 남긴다. 참여자 망에 7800을 열면 `--allow-hosts`를 꼭 쓴다.
- **학습용 기록(`--train-db`, 0.8.2)**: `TUN_LLM_FEEDBACK`(34)으로 호스트가 편집기의 피드백을 보낸다. 중계 서버는 1분 안에 자기가 답한 요청에만, 보여 준 글이 자기 출력을 `cleanCompletion`한 것의 앞부분일 때만 한 줄을 쓴다(`train-store.ts`, `docs/autocomplete.md` 10절). 호스트가 끄지 않은 세션만(처음에는 켜짐, 2026-12-16), DRM 문서는 제외. 로그에는 수락률만. 학습 데이터로 꺼내는 법은 `docs/autocomplete-data.md`, 다시 학습해 `--vllm-model`로 바꾸는 절차는 `docs/자동완성-모델-학습.md`.
- **추천 고르기(0.8.4)**: 중계 서버가 `n`개(`--vllm-n`, 기본 8)를 뽑아 3개만 흘려보내고(`TUN_LLM_CHUNK`의 첫 바이트는 칸 번호), 끝에 보일 목록을 `TUN_LLM_END{ok, final, gated?}`로 보낸다. 호스트는 3개 미만이면 사전으로 채운다. 요청에는 Ctrl+Space 표시(`explicit`)가 붙는다. 인자 `--vllm-temperature`, `--vllm-top-p`, `--vllm-min-p`, `--vllm-logprobs on|off`, `--suggest-min-support`, `--suggest-min-prob`, `--suggest-floor-prob`(`docs/autocomplete.md` 13절). 1분 요약에 상자 줄 수 분포가 숫자로만 남는다.
- **입장 승인(0.8.5)**: 승인 대기는 암호화된 연결 안에서 이루어진다(`entry`, `bye{denied|expired}`). 그래서 중계 서버가 새로 다룰 것은 없고, 참여 답의 이유 목록(`JOIN_REASONS`)에 `denied`만 더했다. 호스트가 보는 접속 주소는 중계 서버가 넘긴 참여자 주소다.
- **등록(`/tunnel`)**: `--allow-hosts` 주소만. 등록은 10초 안에 해야 하고, IP별 분당 5회, IP별 세션 3개, 전체는 `--max-sessions`(기본 100, 최대 1000)까지다(넘으면 `full`, 호스트는 다시 시도). 방 번호는 중계 서버가 무작위로 주고, 재연결 토큰으로 2분 안에는 같은 방을 다시 받는다. 터널 메시지는 256MB가 상한이고, 20초 ping으로 끊긴 터널을 정리한다.
- **방을 받는 포트**: 헤더 8KB(넘으면 431), 헤더 시간 10초, 요청 30초, keep-alive 5초, GET·POST만 받는다. IP별 동시 연결 20개, 전체 2000개(TCP 단계에서 끊음), 방마다 WebSocket 200개, API는 IP별 분당 120회(모든 방 합계)이고, 30초 ping으로 끊긴 연결을 정리한다. 주소 목록과 차단은 요청마다 403으로 답한다(`/relay/version`은 누구나 받아야 하므로).
- **로그**: 기본 `userData/relay.log`(`--relay-log-file`로 바꿈, 5MB마다 3개까지 교체, `--relay-log-level error|info|debug`; 예전 `--log-file`/`--log-level`은 Chromium 스위치와 겹쳐 거절)에 등록(방 번호), 거절, 차단, 방 닫힘과 자동완성 요청 기록(크기·시간·결과)만 남긴다. 내용·쿠키·키·문서 글·추천 글은 남기지 않는다.

### 3.6 해시 목록과 신뢰 서버 (`asset-manifest.ts`, `manifest-source.ts`)

- **manifest**: `{app, files: {"edit/…"|"join/…": {sha256, size}}, exe?}`. `scripts/build-manifest.mjs`가 만든다.
  - exe 안(`dist/asset-manifest.json`)에는 편집기와 참여 페이지 파일만 있다. 중계 서버는 시작할 때 자기 파일을 이 목록으로 확인하고, 하나라도 다르면 시작하지 않는다.
  - `release/<버전>.json`에는 exe 해시까지 들어 있다. 담당자가 반입해 신뢰 서버에 올린다.
- **신뢰 서버·기본 중계 서버**: 기본값은 저장소 맨 위 `site-defaults.json`(`manifestUrl`, `relayDefault`)에 있고 `scripts/site-defaults.mjs`가 읽는다. 빌드 한 번만 바꿀 때는 `build-exe.sh --manifest-url`/`--relay-default`(또는 `RHWP_MANIFEST_URL`/`RHWP_RELAY_DEFAULT`)를 쓴다. 신뢰 서버는 https만 받는다(`manifestAllowHttp`나 `RHWP_MANIFEST_ALLOW_HTTP=1`일 때만 http). 기본 중계 서버는 공유 패널 주소 칸을 채우기만 한다(연결은 [연결]).
  - 받을 때는 Electron `net.fetch`를 쓴다. Windows 인증서 저장소와 프록시를 그대로 쓴다는 뜻이다.
  - 시간 제한 10초, 1MB 이하, 리다이렉트 없음이다. 버전 문자열은 `x.y.z`, `x.y.z-dev`, `x.y.z-dev-build<14자리 시각>`(0.9.6부터 시험 빌드)만 받는다.
  - 받은 manifest는 `userData/relay-manifests/`에 캐시한다. 실패하면 5분 동안 다시 묻지 않고, exe 옆 `manifests/` 폴더로 넘어간다.
- **중계 서버 exe**: 신뢰 서버의 `exe.sha256·size`와 맞으면 "확인됨"으로 보고 업데이트용으로 내준다. 다르면 내주지 않는다.
  - 캐시보다 신뢰 서버에 먼저 묻는다(`fromTrust`). 캐시와 exe 옆 `manifests/` 폴더는 신뢰 서버가 답하지 못할 때만 쓴다. 같은 버전을 다시 빌드했거나 잘못 올린 목록을 고쳐 올렸을 때 옛 캐시가 이기지 않게 하려는 것이다(0.9.4, 사용자 결정 2026-12-19; 그 전에는 캐시를 지우고 다시 켜야 했다).
  - 확인되기 전(목록을 못 받았거나 해시가 다를 때)에는 5분마다 다시 묻는다. 목록을 올리거나 고치면 다시 켜지 않아도 5분 안에 내준다.

### 3.7 업데이트 (`packages/desktop/src/updater.ts`, `main.ts`)

- **무엇을 믿나**(0.9.6, 사용자 결정 2026-12-30: 키 없이 서버의 인증서로): 새 exe는 중계 서버에서 http로 받지만, 신뢰 서버가 **https로 직접 준** `<버전>.json`의 해시·크기와 맞아야 쓴다. 그 서버가 맞는지는 인증서로 확인한다(Electron `net.fetch`: Windows 인증서 저장소, 오류가 나면 받지 않음).
  - PC에 캐시된 목록과 exe 옆 `manifests/` 폴더는 업데이트의 근거로 쓰지 않는다. 신뢰 서버가 답하지 않으면 받지도, 새 버전으로 넘기지도 않고 지금 버전을 그대로 쓴다.
  - `http://` 신뢰 서버(`manifestAllowHttp`)에는 인증서가 없으므로 자동 업데이트를 하지 않는다. 사람이 [업데이트]를 누르면 해시만 보고 받는다(0.9.5까지와 같음).
  - `--ignore-certificate-errors`(Chromium 스위치)로 켠 프로그램은 업데이트를 받지 않는다.
  - **서명(꺼져 있음)**: `site-defaults.json`의 `updateKeys`에 공개 키를 넣고 빌드하면 켜진다(`scripts/update-key.mjs create`). 그러면 `<버전>.json`에 빌드 PC의 Ed25519 서명 `sig`가 들어가고(`packages/server/src/update-signature.ts`), 그 프로그램은 서명이 맞는 버전만 받는다. 서명이 스스로 증명하므로 캐시된 목록도 쓴다. 이때 정식 빌드는 서명할 수 없으면 멈춘다. 신뢰 서버와 중계 서버가 같은 서버라 그 서버를 장악한 사람까지 막고 싶을 때 쓴다.
- **자동 업데이트**(0.9.6, 사용자 결정 2026-12-30: 다운로드는 자동, 적용은 묻거나 다음에 켤 때): `checkAuto()`.
  - 켜자마자, 그다음 4시간~4시간 30분마다 중계 서버(공유 패널의 주소 → `relay` → `relayDefault`)의 `/relay/version`을 본다. 답이 없거나 아직 exe를 내주지 않으면 20~40분, 신뢰 서버가 답하지 않으면 30~60분 뒤 다시 본다.
  - **정식 버전은 정식 버전만** 받는다. 시험 빌드(`-dev…`)는 아래처럼 중계 서버에 연결할 때 묻기만 한다. **시험 빌드를 쓰는 PC**는 설정 파일 없이도 더 새 시험 빌드와 정식 버전을 받는다(사용자 결정 2026-12-30). 정식 버전에서 시험 빌드를 받게 하려면 `"autoUpdate": "test"`.
  - `GET /relay/app?auto=1`로 초당 10MB까지만 받는다(호스트라면 같은 프로세스가 공동편집을 돌리고 있으므로). 중계 서버는 자동 다운로드를 한 번에 4개까지 받고(`maxAutoDownloads`), 넘치면 503을 준다. PC는 3~10분 뒤 다시 온다. 사람이 누른 다운로드는 이 제한과 상관없다.
  - exe 폴더에 쓸 수 있을 때만 받는다(설정 파일이 그 폴더에 있음). 해시가 틀린 버전은 하루 동안 다시 받지 않는다.
  - **편집에 들어가기 전에 묻는다**(`updateGate`, 사용자 결정 2026-12-30): 문서 열기, 빈 문서, 양식, 이전 세션 복구, 직접 링크 참여와 문서·링크로 바로 켠 경우 모두, 새 버전이 있으면 [업데이트] [지금 버전으로 편집]을 묻는다. 아직 받는 중이어도 묻고, [업데이트]면 속도 제한 없이 마저 받아 고른 문서나 링크를 새 버전으로 이어서 연다(양식과 세션 복구는 새 버전의 시작 화면). 중계 서버의 답은 2초까지만 기다리고, 받지 못하면 알린 뒤 지금 버전으로 연다. 한 번 켠 동안 한 번만 묻고, 이미 편집 중인 프로그램은 묻지도 닫지도 않는다. 중계 링크 참여는 아래의 버전 확인이 대신한다.
  - 시작 화면에 머무는 동안 다 받으면 [지금 다시 열기] [다음에 켤 때]를 묻는다. 공동편집·참여 중이거나 문서를 여는 중이면 시작 화면으로 돌아왔을 때 묻는다.
  - **다음에 켤 때**(`handOver`): 옛 exe를 켜면 신뢰 서버의 목록을 다시 받아(3초까지 기다림) 해시를 확인하고 같은 인자로 새 exe를 연다. 신뢰 서버가 답하지 않거나, 관리자가 그 버전의 목록을 내렸거나, 중계 서버가 받아 둔 것보다 낮은 버전으로 답하면(되돌림) 넘기지 않는다. 두 번 열어도 새 버전이 뜨지 않으면(보안 프로그램이 막는 등) 옛 버전으로 열고 시작 화면 아래에 알린다.
  - 기록: `userData/update.log`(결과가 바뀔 때만, 버전과 이유만).
- **참여자(전용 프로그램)**: 중계 링크를 열기 전에 `/relay/version`을 본다. 404면 직접 링크이므로 그냥 연다.
  - 같으면 그대로 참여한다.
  - 높으면 안내만 하고 참여하지 않는다(브라우저로 참여 가능).
  - 낮으면 [업데이트] [취소]를 묻는다. 업데이트하면 신뢰 서버에서 직접 받은 해시로 확인한 뒤 [새 버전으로 열기]를 보인다. 자동으로 받아 둔 버전이면 묻지 않고 바로 [새 버전으로 열기]를 보인다. 새 exe는 같은 링크와 `--after-update <PID>`로 실행된다.
  - 중계 서버가 exe를 내주지 않거나 신뢰 서버에 닿지 못하면 경고를 보이고, [그대로 접속]을 누르면 지금 버전으로 참여한다(그 실행 동안 같은 링크는 다시 묻지 않음).
- **호스트**: 등록이 `refused{reason:'version'}`이면 묻는다.
  - 낮을 때: [저장하고 지금 업데이트]는 먼저 받아 확인한 뒤 세션을 저장해 끝내고 연다. [세션이 끝나면 업데이트]는 `endHosting`에서 연다. [건너뛰기]는 24시간 묻지 않는다.
  - 높을 때: 관리자 안내만 한다.
  - 공유 패널에도 같은 내용을 보인다. 직접 연결은 그대로다.
- **저장 위치**: exe 옆이고, 쓸 수 없으면 다운로드 폴더다.
  - 받는 중에는 `<이름>.<8자리>.part`에 쓰고, 해시가 맞아야 이름을 바꾼다. 틀리거나 프로그램이 끝나면 지운다(갑자기 꺼져 남은 것은 다음에 받을 때 지움).
  - 한 번도 열지 않은 채 더 새 버전을 받으면 먼저 받은 파일은 지운다.
  - 같은 이름의 다른 파일은 덮어쓰지 않고 ` (2)`를 붙인다.
  - `userData/update.json`에 받은 버전과 경로를 남겨, 해시가 맞으면 다시 받지 않는다.
- **새 버전**: `--after-update`의 PID가 끝날 때까지 최대 30초 기다린 뒤 단일 인스턴스 잠금을 잡는다. 이 사용자의 바탕 화면·시작 메뉴·작업 표시줄(빠른 실행) 바로 가기 중 옛 exe를 여는 것을 새 exe로 바꾼다(`shortcuts.ts`). 처음 실행할 때 [휴지통으로 보내기] [그대로 두기]로 이전 버전 파일을 한 번 묻는다.
- **진단**: `rhwp-cowork.exe --check-trust`는 지금 버전의 manifest를 신뢰 서버에서 받아 자기 exe 해시와 맞춰 보고, 결과를 창으로 보인다. 받지 못하면 이유도 보인다(예: 인증서 만료 `net::ERR_CERT_DATE_INVALID`).

### 3.8 남는 위험

- 자동완성을 켜면(`--vllm-url`) 커서 주변 글과 추천 글을 중계 서버와 모델 서버가 읽는다. 편집 내용과 달리 종단 간 암호가 아니다. 터널은 암호화되고, 모델 서버 연결은 `--vllm-url=https://…`로 주면 TLS가 된다(`docs/autocomplete.md` 6절).
- 터널 암호는 중계 서버가 누구인지 확인하지 않는다. 망 중간에서 중계 서버인 척하는 공격은 막지 못한다(3.3).

- WebSocket 안의 내용(문서, 편집)은 종단 간 암호라서 중계 서버가 검사할 수 없다. 악의적인 호스트는 자기 세션 참여자에게 이상한 문서를 보낼 수 있다. 다만 그 문서를 여는 편집기는 중계 서버의 확인된 코드다. 메일로 받은 HWP와 같은 수준의 위험이다.
- 중계 서버는 문서 이름, 참여자 이름·색, 참여자 IP, 초대 토큰·쿠키를 본다(랜 평문과 같은 수준, 사용자 결정).
- 중계 서버를 장악하면 편집기 코드를 바꿔 키를 빼낼 수 있다. 중계 서버는 사내 관리 서버에만 둔다.
- 업데이트의 믿음은 신뢰 서버의 인증서와 쓰기 권한에 있다(3.7, 사용자 결정 2026-12-30). 신뢰 서버의 `<버전>.json`과 중계 서버의 exe를 둘 다 바꿀 수 있는 사람은 모든 PC에 exe를 보낼 수 있다(지금은 둘 다 `otmgt.fss.or.kr`). 쓰기 권한을 줄이고 바뀐 기록을 남긴다. 이것까지 막으려면 서명을 켠다. exe 자체에는 Windows 코드 서명이 없다.
- 0.9.5 이하 프로그램은 신뢰 서버가 답하지 않으면 캐시된 목록이나 `manifests/` 폴더로도 확인한다.

## 4. 바꾼 파일

| 파일 | 내용 |
|---|---|
| `packages/protocol/src/relay.ts` (새) | 터널 프레임과 메시지, 허용 경로, 응답 스키마, 쿠키, 버전 비교, 포트 범위, CIDR |
| `packages/server/src/relay-server.ts` (새) | 등록 포트, 세션 포트 관문, 자기 파일 확인·제공, exe 확인, 상한·차단·로그, 재연결 유예 |
| `packages/server/src/relay-client.ts` (새) | 호스트 쪽 터널(`RelayClient`, `RelayedSocket`), 공유 패널용 `RelayLink` |
| `packages/server/src/relay-config.ts`, `relay-cli.ts` (새) | 명령줄·설정 해석, `npm run relay` |
| `packages/server/src/asset-manifest.ts`, `manifest-source.ts` (새) | manifest 만들기·검사, 신뢰 서버 받기·캐시·폴더 |
| `packages/server/src/http.ts` | 세션별 쿠키 이름, `relayApi`·`attachRelayed`·`WsLike`, 관리 상태 `relay`와 동작 `relay`, `inviteUrlAt` |
| `packages/server/src/index.ts`, `cli.ts` | `startHost({ appVersion, relay, onRelay, onRelayAddress })`, `HostSession.relay`, `npm run host -- … --relay` |
| `packages/desktop/src/main.ts` | `--relay` 모드(트레이), `--check-trust`, 호스트 중계 연결·기억(`relay.json`)·업데이트 질문, 참여 전 버전 확인, `--after-update`, 처음 실행 안내, 설정 `relay`·`autoUpdate`·`relayServer` |
| `packages/desktop/src/updater.ts` (새) | 버전 비교, 받기·해시 검사·저장 위치·재사용, 자동 업데이트, 새 exe 실행, `update.json` |
| `packages/desktop/src/shortcuts.ts` (새, 2026-12-30) | 업데이트 뒤 바로 가기 바꾸기 |
| `packages/server/src/update-signature.ts`, `scripts/update-key.mjs` (새, 2026-12-30) | `<버전>.json`의 서명과 확인, 서명 키 만들기·점검(기본은 꺼짐: `updateKeys`가 빔) |
| `packages/desktop/relay/rhwp-cowork-relay.bat` (새), `run_config.ini.example`, `.gitattributes` | 중계 서버 실행 bat과 설정 예시(ASCII, CRLF). 실제 `run_config.ini`는 gitignore |
| `packages/client/src/share-panel.ts` | "같은 망(직접 연결)"과 "다른 망(중계 서버)": 주소, 연결/끊기, 상태, 중계 링크, 버전 안내 |
| `scripts/build-manifest.mjs`, `site-defaults.mjs`(옛 `trust.mjs`)·`site-defaults.json` (새), `build-desktop.mjs`, `build-exe.sh`, `build-exe.ps1`, `dev-version.mjs` | manifest, 신뢰 서버 기본값, bat 복사, `release/<버전>.json` |
| `packages/server/src/tunnel-cipher.ts` (새, 2026-12-16) | 터널 키 교환(X25519)과 봉인(`TunnelHandshake`, `TunnelCipher`) |
| `scripts/electron-crypto-check.ts` | 패키징된 Electron에서 직접 연결과 중계 경유 암호 참여를 모두 확인(암호 터널 포함) |
| `tests/unit/relay.test.ts`, `updater.test.ts` (새), `tunnel-cipher.test.ts` (새), `helpers/secure-socket.ts` (새), `http.test.ts` | 아래 검증 |
| `tests/e2e/coedit.e2e.ts` | `--relay`: 김민수·박지훈은 중계로, 이영희는 직접 연결로 |
| 0.9.0 (2026-12-17): `relay.ts`(`roomPath`, `roomBase`, 방 경로, `AssignedMsg.room`, 쿠키 경로), `relay-server.ts`(세션이 서버를 갖지 않고 방이 됨, 공용 요청 처리, `--session-port`), `relay-config.ts`, `relay-client.ts`·`http.ts`(링크에 `/s/<방>`), `join.js`, `session.ts`·`secure-channel.ts`(방 경로, 방별 키), `main.ts`(문서 이력 막기), `links.ts`, bat, 트레이 | 한 포트에 여러 공동편집 |

## 5. 검증

실측(2026-12-15, Linux 개발 PC, Node 24.24):
- `npm test` 92건 통과.
  - `relay.test.ts`
    - 규칙: 버전 비교, 포트 범위, CIDR, 경로, 스키마, 쿠키, 프레임, 주소 해석
    - 설정과 bat: ASCII·CRLF, bat 인자가 7800 / 7801-7899로 읽힘, 잘못된 값 거절
    - manifest와 신뢰 서버: https만, 버전 검사, 캐시, 폴더 대체, 크기, `app` 불일치
    - 실제 중계 서버 + 호스트
      - 참여 페이지 → 415(JSON 아님) → 참여(쿠키 형식, 참여자 IP) → 중계 서버 편집기 → 암호 WebSocket으로 welcome·문서·ping을 받고, hello 뒤 평문이 없음
      - `/host?key=<맞는 키>`, X-Admin-Key 관리 API, `/api/me`, PUT은 404/405. 431, 413
      - 다른 Origin 403, 쿠키 없음 401, hello 아님 4400, hello 뒤 평문 4401. 진짜 참여자는 연결을 유지함
    - 버전과 연결 유지: 다른 버전은 `refused version`과 중계 서버 버전을 받음. 터널을 끊으면 같은 포트로 돌아옴. 포트가 하나뿐이면 두 번째 호스트는 `full`. 유예 동안 503, 유예 뒤 포트 닫힘
    - 악의적인 호스트(스키마 밖 답)는 502를 받고 세션이 끝나며 IP가 차단돼 재등록 403. exe는 해시가 맞을 때만 내주고 다르면 404. 자기 파일이 바뀌면 시작하지 않음
  - `updater.test.ts`
    - 받아서 확인한 뒤 `rhwp-cowork-0.7.2.exe`로 저장하고 `.part`가 남지 않음. 다시 받지 않음. 다른 파일은 덮어쓰지 않음(` (2)`). 쓸 수 없는 폴더면 다운로드 폴더
    - 해시 틀림·크기 초과·신뢰 서버 없음·exe 해시 없음이면 파일을 남기지 않음
    - 가짜 spawn으로 인자(링크 + `--after-update <PID>`), detached, `PORTABLE_EXECUTABLE_*` 제거를 확인. 실패하면 끝내지 않음
    - PID 기다리기, 24시간 건너뛰기, 처음 실행 안내 한 번
- typecheck(루트, desktop, client) 오류 없음.
- e2e: 직접 연결, `--relay`, `--relay --blank` 각 1회 모두 전 단계 통과. 중계 경유로 큰 붙여넣기(2000문단), 표, 확인본, 저장까지 확인했다.
- `electron-crypto-check`(Node에서 먼저 실행): 직접 연결과 중계 경유 모두 OK. 패키징된 Electron 안의 결과는 빌드 기록에 있다.

한 포트에 여러 공동편집(0.9.0, 2026-12-17, 실측):
- `npm test` 153건 통과. `relay.test.ts` 10건:
  - 경로 규칙: 방 경로와 공용 경로, 방 없는 0.8 링크·대문자·짧은 방·방 안의 `/host`·`/api/admin`·`/join/` 거절, `roomBase`
  - 설정: 기본은 `sessionPort = port`, `--session-port`, 옛 `--ports`의 첫 포트, `--max-sessions` 범위, bat(7800 하나, 100개)
  - 한 방: 링크 `http://…:<포트>/s/<방>/j/…`, 쿠키 `Path=/s/<방>/`, 편집기 첫 페이지는 방 안에서만(쿠키 없으면 방으로 302, 있으면 편집기로), 공용 `/edit/assets/…`는 쿠키 없이, 없는 방은 `invalid-token`이고 호스트에 닿지 않음, 방 밖의 WebSocket 404
  - 두 방이 한 포트에: 다른 방의 토큰은 `invalid-token`, 같은 이름이 두 방에 따로 참여, 한 방의 쿠키로 다른 방의 편집기·WebSocket이 열리지 않음(302, 401), `--max-sessions 2`에서 세 번째는 `full`로 기다렸다가 한 방이 닫히면 들어옴, 터널이 끊겨도 같은 방으로 돌아옴
  - `--session-port`: 방은 그 포트에서만, 등록은 등록 포트에서만
- e2e: 직접 연결 36 ✔, `--relay` 39 ✔(김민수·박지훈이 `/s/<방>/`로 참여·승인·편집·자동완성).

터널 암호(2026-12-16, 실측):
- `tunnel-cipher.test.ts` 3건: 양쪽 키가 맞음, 방향이 다르면 안 풀림, 위조·손상·반복·순서 바뀜·짧은 메시지 거절, 다른 버전·잘못된 키·0 키 hello 거절.
- `relay.test.ts`: 버전 1 호스트는 평문 `refused{version}`을 받음. 가짜 호스트도 키 교환 뒤 봉인해서 말해야 등록됨.
- `autocomplete.test.ts` 끝에서 끝 시험: 호스트와 중계 서버 사이에 TCP 기록 프록시를 두고, WebSocket 마스크까지 벗겨 봐도 문맥 글·추천 글·쿠키 이름·`"app"`이 없음. 같은 글이 가짜 모델 서버와 편집기에는 도착함. 암호화 전 코드로는 이 시험이 실패함(먼저 확인).

미확인:
- Windows 실기
  - bat 실행 → 트레이 표시 → 다른 망 참여, bat의 포트 숫자 바꾸기
  - 방화벽 허용 창
  - 업데이트: 낮은 버전 exe → [새 버전으로 열기] → 같은 링크로 참여, 이전 파일 안내, 설정 공유, 호스트의 두 업데이트 선택지
  - 포터블 런처와 `--after-update`
- 신뢰 서버에서 실제로 받기: 담당자가 `<버전>.json`을 올린 뒤 직원 PC와 중계 서버 PC에서 `--check-trust`로 확인한다.

## 6. 미결

- **`verified` 정책**(다른 버전 호스트를 신뢰 서버 manifest로 확인해 받기)은 아직 없다. 들어갈 것:
  - 호스트 파일 넘기기(해시 검사, 캐시), 틀리면 차단
  - 신뢰 서버가 멈췄을 때의 "미확인" 세션: 참여 페이지 경고, `ack`, `rc_ack_<포트>` 쿠키, 5분마다 다시 확인
  - `allowUnverified` 설정
  - 지금 `--version-policy verified`는 "아직 지원하지 않음"으로 거절한다.
- 브라우저 참여자의 이름 기억은 직접 연결의 origin(호스트 주소)마다 따로다. 같은 중계 서버의 공동편집끼리는 0.9.0부터 같이 쓴다.
- `verified` 정책의 `rc_ack_<포트>` 쿠키는 0.9.0 구조에서 `rc_ack_<방>`(Path=/s/<방>/)로 바꿔야 한다.

## 7. 경과

- 2026-12-15: "중계 서버 계획 우선 기록만" 요청. 용도를 "다른 망 연결 중계"로 정함.
- 2026-12-15: 포트 지정, 공격 방어, 정해진 형식만 전달, 해시 검사(신뢰 서버 URL `https://otmgt.fss.or.kr/rhwp/manifests/`), 자동 업데이트(중간안), 검증 서버 중단 시 경고 후 승인, P2P 유지, 같은 버전만 허용, bat 실행을 차례로 정하고 계획 승인.
- 2026-12-15: `same` 정책까지 구현·시험. `verified` 정책은 미구현으로 남김.
- 2026-12-16: 터널 암호화(A안: 연결마다 X25519 + ChaCha20, 키 고정 없음)를 정하고 구현. 터널 버전 2. 검증은 `docs/autocomplete.md` 6절과 아래 "터널 암호" 참고.
- 2026-12-17: 방화벽이 7800~7810만 열려도 10개 넘는 공동편집을 쓰도록 한 포트에서 방(`/s/<방>/`)으로 가르기로 정함(사용자). 0.9.0. 터널 버전은 2 그대로(다른 버전 호스트는 지금처럼 `refused{version}`으로 업데이트 안내).
- 2026-12-22: 양식(0.9.5). 중계 서버는 `forms` 폴더의 양식을 `--allow-hosts` 호스트에 목록·내려받기로만 내준다(사용자 결정: 받기만).
- 2026-12-30: 자동 업데이트(0.9.6). "서버에서 새버전이 확인되면 자동으로 다운로드및 업데이트" → 제안한 A(다운로드는 자동, 적용할 때 묻고 다음에 켤 때는 묻지 않음) + 정식 버전만 자동으로 정함(사용자). 12-15의 "중간안"(묻고 나서 받기)을 바꿈. 실행 중인 exe는 여전히 바꾸지 않는다.
- 2026-12-30(같은 날): "편집으로 들어가기 전에 업데이트를 물어보는거로하자" → 켜자마자 확인하고 편집을 시작하기 직전에 물음(`updateGate`). 전에는 15~60초 뒤에 확인해서, 그 전에 편집에 들어가면 끝날 때까지 묻지 않았다.
- 2026-12-30(같은 날): 처음에는 빌드 PC의 서명까지 확인하기로 했다가, "키없이 서버의 인증서를 신뢰해서 하는 방법"을 물어 **인증서만 쓰는 방식**으로 정함(사용자). 키 보관·백업이 없어지는 대신 신뢰 서버가 https로 직접 준 목록만 인정한다. 서명 기능은 코드에 꺼진 채 남긴다.
