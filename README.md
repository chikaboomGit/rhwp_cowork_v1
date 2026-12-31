# rhwp-cowork

같은 네트워크(LAN)에 있는 여러 PC에서 한글 문서(.hwp, .hwpx)를 **실시간으로 함께 편집**하는 프로그램입니다.
오픈소스 HWP 편집기 [rhwp](https://github.com/edwardkim/rhwp)(Rust + WebAssembly) 위에 공동편집 기능을 얹었습니다.

- 문서를 연 PC가 **호스트**가 되고, 호스트가 나눠 준 링크로 다른 PC가 **참여**합니다.
- 인터넷 연결이 필요 없습니다. Windows 10(LTSC 2019·2021 포함)에서 **설치 없이, 관리자 권한 없이** 실행됩니다.
- 실행 파일은 `rhwp-cowork.exe` 하나입니다. 호스트와 참여 모두 이 파일로 합니다.

## 주요 기능

| 기능 | 내용 |
|---|---|
| 문단 잠금 | 다른 사람이 커서를 둔 문단은 그 사람이 편집하는 동안 잠깁니다(Etherpad 방식). 잠긴 문단에는 이름표가 표시됩니다. |
| 작성자 하이라이트 | 누가 쓴 글자인지 사람마다 다른 색으로 표시합니다. 하이라이트는 화면에만 표시되고 HWP 파일에는 저장되지 않습니다. |
| 현재 버전 확인 | 호스트나 관리자가 검토를 마치면 그 시점의 확인본을 저장하고 하이라이트를 초기화합니다. 이후 편집만 다시 표시됩니다. |
| 표·그림 편집 | 표 만들기, 행·열 편집, 범위 삭제와 되돌리기 같은 구조 편집도 다른 PC에 **다시 불러오기 없이** 반영됩니다. |
| 초대 링크 | 링크 하나를 유효 시간(기본 2시간) 안에 여러 사람이 씁니다. 연장, 새 링크 발급, 참여 중지, 내보내기를 지원합니다. |
| 전용 프로그램 | Chrome·Edge 대신 같은 exe로 참여할 수 있습니다. IE만 있는 PC에서도 쓸 수 있고, `Ctrl+N, T` 같은 한글 단축키가 그대로 동작합니다. |
| 원본 보호 | 원본 문서는 덮어쓰지 않습니다. [저장]하면 원본 옆의 `<원본 이름>_공동편집.hwpx`에, 확인본은 `확인본\` 폴더에 씁니다. 저장 파일은 원본이 `.hwp`여도 HWPX입니다. 자동 저장은 복구용 세션 기록에만 합니다. |
| 빈 문서로 시작 | 열 문서가 없거나 보안 문서를 가져올 수 없을 때 빈 문서에서 시작합니다. 시작할 때 고른 `.hwpx` 파일에 저장합니다(`rhwp-cowork.exe --new`). |
| 저장하지 않고 종료 | 세션을 끝낼 때 저장하지 않은 편집을 버릴 수 있습니다(복구 기록도 지움). |
| 저장·인쇄는 호스트만 | 참여자(관리자 포함)는 저장·PDF/HTML/DOC 내보내기·인쇄를 할 수 없습니다. 호스트가 허용하면 참여자도 자기 PC에 사본(`.hwpx`)을 저장할 수 있습니다(태블릿·휴대전화는 안 됨). 브라우저 인쇄는 빈 쪽이 나옵니다. 복사·화면 캡처까지는 막지 않습니다. |
| 자동완성 추천 | 글을 쓰다 멈추면 이어 쓸 글을 추천합니다. 호스트 PC의 단어 사전 추천은 기본으로 켜져 있고, 사내 모델 서버(LLM) 추천은 공동편집마다 꺼진 채 시작해 경고에 동의해야 켜집니다. |
| 보안(DRM) 문서 가져오기 | 암호화된 문서는 호스트 PC의 한컴 한글로 열어 내용을 가져옵니다(Windows, COM 연동, 확인 창은 사용자가 직접 처리). 점검: `rhwp-cowork.exe --hangul-check <문서>` |
| 복구 | 호스트가 비정상 종료되어도 세션 기록으로 이어서 열 수 있습니다. |

## 사용 방법

1. 호스트 PC에서 `rhwp-cowork.exe`를 실행하고 **[문서 열기…]**로 문서를 고릅니다. 보안(DRM) 문서는 한글로 열어 가져오고, 가져올 수 없으면 **[빈 문서로 시작…]**을 누릅니다. 최근에 연 문서는 시작 화면 오른쪽 목록에서 바로 엽니다.
2. 오른쪽 아래 **[● 공동편집]** 단추로 공유 패널을 열고, 링크(예: `http://192.168.0.10:7700/j/…`)를 참여자에게 보냅니다.
3. 참여자는 링크를 Chrome·Edge에서 열거나, 참여 화면에서 전용 프로그램을 내려받아 엽니다.

자세한 내용(단축키 표, 파일 위치, 설정, 문제 해결)은 [사용설명서](docs/사용설명서.md)를 보세요.

## 구조

```
[호스트 PC] rhwp-cowork.exe (Electron)
   ├─ HTTP·WebSocket 서버: 연산 순서 부여, 잠금, 작성자 기록, 저장·복구
   └─ 편집기 창 (rhwp-studio + 공동편집 기능)
        ▲ WebSocket                   ▲ WebSocket
 [참여 PC: Chrome·Edge]          [참여 PC: rhwp-cowork.exe]
```

- 서버는 문서 엔진을 돌리지 않습니다. 기준 스냅샷과 순서가 매겨진 편집 로그만 보관하고, 문서 적용은 각 PC의 WebAssembly 엔진이 합니다.
- 편집은 rhwp 문서 API 호출 단위로 기록·전파하고, 다른 PC에서 같은 호출을 그 자리에서 재실행합니다.
- **upstream rhwp는 수정하지 않습니다.** 실행 시점에 감싸며, rhwp 내부 접근은 `packages/client/src/rhwp-adapter.ts` 한 곳에 모읍니다.

| 폴더 | 내용 |
|---|---|
| `packages/protocol` | 문단 주소, 구조 변화, 위치 변환, 잠금, 작성자 레이어, 순서화(서버·클라이언트 공용, 순수 TypeScript) |
| `packages/server` | HTTP/WebSocket 허브, 초대 토큰, 저장소, 확인본 |
| `packages/client` | rhwp-studio를 감싸는 편집기(편집 캡처, 원격 적용, 잠금 게이트, 오버레이, 공유 패널, 한글 단축키) |
| `packages/join-page` | 참여 페이지(IE11에서도 열리는 ES5) |
| `packages/desktop` | Electron 셸(호스트·참여 모드, 시작 화면, 트레이, `rhwp-cowork://`) |
| `tests` | 단위 테스트(무작위 수렴 시뮬레이션 포함), 실제 브라우저 E2E |
| `docs` | [사용설명서](docs/사용설명서.md), [Windows 빌드](docs/윈도우-빌드.md), [설계](docs/plan.md), [rhwp 내부 조사](docs/rhwp-internals.md) |

## 빌드

rhwp 원본은 저장소에 포함하지 않습니다. `vendor/rhwp.lock`에 고정한 버전(현재 v0.9.2)을 스크립트로 받아 씁니다.

### Windows (Docker 없이)

Git for Windows, Node.js 24 이상, Rust(rustup), wasm-pack 0.15.0이 필요합니다. 자세한 내용은 [Windows 빌드](docs/윈도우-빌드.md)를 보세요.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\fetch-rhwp.ps1
powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Wasm
```

### Linux (Docker로 Windows exe 교차 빌드)

Node.js 24 이상과 Docker가 필요합니다.

```bash
scripts/fetch-rhwp.sh
scripts/build-wasm.sh           # rhwp 엔진(WASM). 처음 한 번 오래 걸리고, 다음부터는 .cache/wasm의 보관본을 씀
npm install
scripts/build-exe.sh
```

결과물은 `packages/desktop/release/rhwp-cowork-<버전>.exe` 하나입니다(빌드할 때 그 폴더의 예전 exe는 지움).

### 개발

```bash
npm test                        # 단위 테스트
npm run typecheck               # 타입 검사 (protocol, server, 단위 테스트)
npm run typecheck:client        # 타입 검사 (편집기, vendor/rhwp/pkg 필요)
npm run build:client            # 편집기 빌드 -> packages/client/dist
npm run host -- <문서.hwp>       # 개발용 호스트 실행 (브라우저로 접속, 빈 문서는 --new <새 문서.hwpx>)
node tests/e2e/coedit.e2e.ts    # 실제 브라우저 E2E (편집기 빌드와 Chrome 필요)
```

## 제약

- 같은 문단은 동시에 편집할 수 없습니다(설계상 의도). 표·그림을 편집하는 동안에는 그 표·개체 전체가 잠깁니다.
- 쪽 설정, 머리말 같은 문서 전체 작업 중에는 다른 사람의 입력이 잠깐 멈춥니다.
- LAN 구간의 실시간 통신(문서 내용·편집)은 초대 링크 끝 `#k=`의 키로 암호화합니다(ChaCha20-Poly1305, `docs/lan-encryption.md`). 문서 이름·표시 이름·편집기 파일은 HTTP 평문이고, 통신 바꿔치기(능동 공격)는 막지 못하니 신뢰할 수 있는 내부망에서 쓰세요.
- 회사 보안(DRM)과 연동하지 않습니다. 보안 문서는 한글로 열어 가져올 수만 있고, 복구용 세션 기록에는 보안이 적용되지 않습니다(저장한 한글 파일은 보안 프로그램이 암호화할 수 있음).
- 실행 파일에 코드 서명이 없어 SmartScreen 경고가 뜰 수 있습니다.
- rhwp의 HWP 저장 결과가 한컴 한글과 완전히 같지 않을 수 있습니다. 그래서 원본을 덮어쓰지 않습니다.
- Windows 10 LTSC 실기 검증(시작 시간, 백신 반응, 한글 IME)은 아직 진행 중입니다.

## 라이선스

[MIT](LICENSE)

실행 파일에는 다음 오픈소스가 포함되며, 각 라이선스 고지도 exe 안에 함께 들어 있습니다(`resources\licenses\`, `resources\editor\fonts\`, Electron은 프로그램 폴더의 `LICENSE.electron.txt`·`LICENSES.chromium.html`).

- [rhwp](https://github.com/edwardkim/rhwp): MIT, Copyright (c) 2025-2026 Edward Kim
- rhwp에 포함된 글꼴: 각 글꼴의 라이선스(OFL 등)
- [Electron](https://www.electronjs.org/)과 Chromium: 각 라이선스
