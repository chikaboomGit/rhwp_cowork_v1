# 한글(HWP·HWPX) 문서 읽기 — 연구 결과와 교훈 (Lessons Learned)

> 대상: 한글 프로그램을 열어 문서 내용을 읽는 기능을 새로 만드는 다른 프로젝트 개발자
> 출처: 이 저장소의 실험·실기 기록(2026-10-03 ~ 2026-12-14). 근거 절은 끝의 "참고"에 모았다.
> 범위: 사내 Windows PC(Fasoo DRM 설치) + 한컴 한글 + Python 3.14 + pywin32 312 환경에서 직접 잰 것.
> 코드: 맨 끝 "부록. 참고 코드"에 원본 그대로 실었다. A는 연결·읽기·포커스 되찾기·닫힌 파일 처리이고, B는 한글 없이 직접 파싱하는 코드와 DRM 판정이다.

## 0. 결론 먼저

1. **사내 PC에서 한글 파일을 한글 없이 직접 파싱하는 방식은 쓸 수 없다.** Fasoo DRM이 .hwp·.hwpx를 python.exe·opencode.exe(kordoc)에 **풀어 주지 않는다.** 시험한 파일 8개가 모두 암호문으로 들어왔다. 같은 python.exe가 PDF는 평문으로 받는다. Fasoo가 파일 종류마다 정책을 따로 둔 것으로 본다.
2. **동작하는 유일한 길은 실행 중인 한글(Hwp.exe)에 COM으로 붙어 메모리의 문서를 읽는 것이다.** ROT(실행 중 객체 표)에서 `!HwpObject.*`를 찾아 붙고 `InitScan`/`GetText`로 읽는다. 클립보드와 임시 파일은 쓰지 않는다.
3. **읽기 API는 `InitScan`을 쓴다.** `GetTextFile`도 글을 돌려주지만, 부를 때마다 Fasoo(`fclient.exe`)가 "보안 정책상 사용할 수 없는 기능입니다" 알림을 띄운다. `InitScan`에서는 알림이 뜨지 않는다.
4. **닫힌 파일은 `os.startfile`(더블클릭과 같음)로 한글이 열게 한 뒤 같은 방법으로 읽는다.** 아래 두 방식은 보안 확인 창 때문에 멈췄다. 쓰지 않는다.
   - 한글 COM `Open()`
   - 숨긴 별도 한글(`DispatchEx`)
5. **한글이 키보드 입력(앞 창)을 가져가는 것은 0으로 만들 수 없다. 줄일 수는 있다.**
   - 방법: 20ms마다 앞 창을 보고, 한글이 앞에 오면 곧바로 직전 창으로 되돌린다.
   - 효과: 이미 떠 있는 한글이면 파일당 약 2.4초 → 약 0.17초. 한글을 처음 켤 때 약 1초는 남는다.
6. **보안 통제는 피하지 않는다.** DRM 해제, 확장자·헤더 조작, 보안 창 자동 클릭은 하지 않는다. 막히면 멈추고 알린다. 이 원칙이 설계의 많은 부분을 정했다.

---

## 1. 방식별 결과 한눈에

| 방식 | 사내 PC 결과 | 판정 |
|---|---|---|
| Python으로 직접 파싱(.hwpx zip/XML, .hwp OLE) | 8/8 암호문(DRM) | ✗ 사내 PC 불가. DRM 없는 환경에서는 가능(5절) |
| kordoc(Node/Bun, MIT)으로 변환 | 0/3 `UNSUPPORTED_FORMAT` | ✗ 같은 이유 |
| python-hwpx·hwpkit 등 라이브러리 | 직접 파싱과 같음 | ✗ |
| **열린 한글에 COM으로 붙어 `InitScan`으로 읽기** | 읽힘, Fasoo 알림 없음 | ✅ **채택** |
| 열린 한글에 COM으로 붙어 `GetTextFile`로 읽기 | 읽힘, 매번 Fasoo 알림 | △ 되돌림용으로만 |
| 클립보드 복사 → 필드 → `GetFieldText`(사내 매크로 방식) | 시험 안 함 | ✗ 클립보드를 쓰고 문서를 잠시 바꿈 |
| 닫힌 파일: `os.startfile`로 열고 COM으로 읽기 | 3/3 읽힘 | ✅ **채택** |
| 닫힌 파일: 숨긴 별도 한글 `DispatchEx` + `Open()` | 0/3, 보안 확인 창(WPF)에서 멈춤 | ✗ |
| 닫힌 파일: `os.startfile(path, show_cmd=7)`(최소화로 열기) | 한글이 무시하고 앞으로 나옴 | ✗ |

---

## 2. 환경 전제와 준비

| 항목 | 내용 |
|---|---|
| OS | Windows 10 1809(17763)에서 실측 |
| 한글 | 일반 권한으로 실행. **관리자 권한으로 띄운 한글은 일반 권한 Python에서 ROT에 보이지 않는다** |
| Python | 3.14(cp314) |
| pywin32 | `pywin32==312`, cp314 win_amd64 wheel 하나, 의존 없음. `pip install --no-index --find-links <wheels폴더> pywin32`로 사용자 폴더에 설치. 관리자 후처리(`pywin32_postinstall`)는 필요 없음 |
| 쓰는 모듈 | `pythoncom`(ROT), `win32com.client`(한글 COM), `win32gui`·`win32process`·`win32api`(창·포커스) |
| DRM | Fasoo DRM(`C:\Program Files (x86)\Fasoo DRM\fclient.exe`). 한글 파일은 확장자가 아니라 **내용(헤더) 기준**으로 자동 암호화된다 |

**pywin32 반입 심사 주의.** pywin32는 정상 도구다. 하지만 COM 자동화로 열린 문서 내용을 꺼내는 일 자체가 파일 기반 DLP·DRM을 거치지 않는 경로다. 그 밖에 자격 증명 읽기, 입력 흉내, 이벤트 로그 같은 기능도 한 줄 호출로 쓸 수 있다. 그래서 반입할 때 용도를 적고 심사받았다. 이 기능이 쓰는 범위는 `pythoncom`·`win32com.client`·`win32gui`·`win32process`·`win32api`뿐이다. 상세는 [poc/hwptest/README.md "pywin32 주의 이유"](../hwptest/README.md)를 본다.

---

## 3. 열린 한글 문서 읽기 — 핵심 구현

### 3-1. 연결: ROT에서 한글 찾기
```python
import pythoncom, win32com.client

ctx = pythoncom.CreateBindCtx(0)
rot = pythoncom.GetRunningObjectTable()
for moniker in rot.EnumRunning():
    name = moniker.GetDisplayName(ctx, None)          # 예: !HwpObject.<버전>.<pid>
    if name.startswith("!HwpObject."):
        unknown = rot.GetObject(moniker)
        hwp = win32com.client.Dispatch(unknown.QueryInterface(pythoncom.IID_IDispatch))
```
- **한글 창 하나마다 ROT 항목이 하나** 있다. 이름 끝이 pid다. 창 안의 탭은 `hwp.XHwpDocuments`다.
- 문서 목록에 쓰는 속성은 아래와 같다. 모두 실기에서 동작을 확인했다.
  - `XHwpDocuments.Count`, `Item(i)`
  - `Item(i).FullName`: 저장 안 된 새 문서는 빈 값
  - `Item(i).DocumentID`, `Item(i).Modified`
  - `XHwpDocuments.Active_XHwpDocument`, `Item(i).SetActive_XHwpDocument()`
- 열린 문서를 읽을 때는 `win32com.client.Dispatch("HWPFrame.HwpObject")`를 쓰지 않는다. 사용자가 연 한글에 붙는 것이 아니라 새 한글 인스턴스를 만들 수 있다. 파워포인트 실험에서도 `Dispatch`는 꺼진 프로그램을 새로 띄웠다.
- 디버깅용 ROT 목록 한 줄:
  ```powershell
  python -c "import pythoncom; c=pythoncom.CreateBindCtx(0); [print(m.GetDisplayName(c,None)) for m in pythoncom.GetRunningObjectTable().EnumRunning()]"
  ```

### 3-2. ⚠️ 가장 큰 함정: ROT로 얻은 객체는 "동적 Dispatch"다
- 이 객체는 **선택 인자를 채워 주지 않는다.** 인자를 생략하면 아래 오류가 난다. 보안 차단처럼 보이지만 **호출 형식 문제**다.
  - `com_error -2147352562 '매개 변수의 개수가 잘못되었습니다'`(`DISP_E_BADPARAMCOUNT`)
- 실제로 걸린 호출과 고친 방법:

| 호출 | 증상 | 고친 방법 |
|---|---|---|
| `MovePos(2)` | 인자 수 오류 | 인자 하나짜리 **액션**으로: `hwp.HAction.Run("MoveDocBegin")` / `"MoveDocEnd"` |
| `InitScan()` | 인자 수 오류 | 인자 6개 모두 명시: `InitScan(0x07, 0x0077, 0, 0, -1, -1)` |
| `Close()` | (예방) | `Close(False)`처럼 인자 명시 |

- 원칙은 두 가지다. ① 이동·선택은 `HAction.Run("액션이름")`으로 한다. ② 메서드는 **모든 인자를 명시**한다. 사내 한글 매크로도 이동은 전부 액션으로 하고 `MovePos`를 쓰지 않았다.

### 3-3. 본문 읽기: `InitScan` → `GetText` 반복 → `ReleaseScan`
```python
INITSCAN_CANDIDATES = [            # 첫 후보가 실기에서 성공. 다른 한글 판을 위해 후보를 남겨 둠
    (0x07, 0x0077, 0, 0, -1, -1),  # option 0x07 = 본문 글자, Range 0x0077 = 문서 전체
    (0x07, 0x0077),
    (0x0077,),
    (0xFF, 0xFF, 0, 0, -1, -1),
]

def scan_text(hwp, init_args):
    hwp.InitScan(*init_args)        # 인자가 틀리면 여기서 예외 → 다음 후보
    try:
        parts = []
        while True:
            state, text = hwp.GetText()
            if state in (0, 1):     # 0 = 정보 없음, 1 = 끝
                break
            parts.append(text)
        return "".join(parts)
    finally:
        try: hwp.ReleaseScan()
        except Exception: pass
```
- `InitScan`과 `GetTextFile("UNICODE", "")`의 글자 수는 2자 다를 수 있다(63자 대 61자). 문단·줄 구분을 세는 방식의 차이이고, 본문 내용은 같다.
- 모든 후보가 실패하면 `GetTextFile("UNICODE", "")`로 되돌린다. 이때는 Fasoo 알림이 뜰 수 있다.
- **한글은 활성 탭만 읽고 쓸 수 있다.**
  - 다른 탭을 읽을 때는 `SetActive_XHwpDocument()` 후 읽고, 사용자가 보던 탭으로 되돌린다.
  - 읽을 문서가 **이미 활성이면 다시 활성화하지 않는다.** 활성화는 한글 창을 앞으로 끌어오는 계기다.

### 3-4. Fasoo 알림 — 어느 호출이 띄우는지 찾은 방법
- 처음에는 "보안 정책상 사용할 수 없는 기능입니다" 알림이 떴다. 한글이 띄운 것인지 DRM이 띄운 것인지 알 수 없었다.
- 그래서 **단계별 진단 명령**을 만들었다. 호출을 한 단계씩 하고 Enter를 기다린다. 단계 사이에 새로 생긴 최상위 창의 제목·창 종류·**주인 exe 경로**를 출력한다.
  - 사용한 API: `EnumWindows` + `QueryFullProcessImageNameW`(`PROCESS_QUERY_LIMITED_INFORMATION`)
- 결과
  - `GetTextFile` 직후 `fclient.exe`가 알림을 띄웠다. 저장 안 된 새 문서에서도 떠서, 문서와 무관하게 **호출 자체를 감지**한 것이다. 글은 정상으로 돌려준다.
  - `InitScan`에서는 알림이 뜨지 않았다.
- 판정 원칙(미리 정해 둠)
  - 연결 단계나 텍스트 꺼내기 단계 **전부에서** 알림이 뜨면, 다른 API로 바꿔 피하지 않고 보안 담당에 허용 여부를 묻는다.
  - 한 API에서만 뜨면(오탐 확인됨) 표준 API 선택의 문제로 본다.
- 이 진단은 사람이 터미널에서 직접 돌린다. 창을 닫거나 누르지 않는다.

### 3-5. 어느 문서를 읽을지 — 추측하지 않는다
- 여러 창 × 여러 탭에 번호를 매겨 목록을 만든다. 저장 안 된 문서는 "(저장 안 된 문서)"로 표시한다.
- 고르는 방법은 네 가지다.
  - 생략: 문서가 1개일 때만
  - 번호
  - 파일 이름 일부: 하나만 맞을 때
  - `active`: 화면 맨 앞(Z-순서)에 있는 한글 창의 활성 탭
- **하나로 정해지지 않으면 목록을 보여 주고 끝낸다**(종료 코드 3). 호출한 쪽(사람·LLM)이 다시 고른다.
- `active`는 `GetForegroundWindow`로 찾지 않는다. 도구를 터미널에서 돌리면 맨 앞 창이 터미널이기 때문이다. 대신 `EnumWindows` 순서(위에서 아래)에서 처음 나오는 한글 pid를 쓴다.
- 출력 첫 줄에 `# 문서: <이름>`을 찍어 맞는 문서인지 확인하게 한다.

### 3-6. 창 포커스 되돌리기
- 탭을 활성화하면 한글 창이 앞으로 튀어나와 작업 중이던 창을 덮는다. 그래서 다음 순서로 되돌린다.
  1. 명령 시작 때 `GetForegroundWindow()`를 기억해 둔다.
  2. 끝나면 `AttachThreadInput` → `SetForegroundWindow` → 분리 순서로 되돌린다.
- Windows 포커스 규칙상 실패할 수 있다. 그래서 best-effort로 하고 예외는 삼킨다. 실패해도 읽기 결과에는 영향이 없다.

---

## 4. 닫힌 파일 읽기 — 한글로 열게 하고 읽고 닫기

### 4-1. 흐름(실기에서 3/3 동작)
1. 이미 열린 문서인지 확인한다(`FullName` 경로 비교). 열려 있으면 다시 열지 않고 읽기만 하고, **닫지 않는다.**
2. 열려 있지 않으면 `os.startfile(path)`로 연다. 1초마다 ROT 문서 목록을 다시 보며 최대 60초 기다린다.
   - 한글이 막 뜨는 중에는 자동화 호출이 거절될 수 있다. 예외는 삼키고 다시 본다.
   - 60초가 지나면 "열리지 않음"으로 적고 다음 파일로 간다. 권한·DRM·암호 문서의 대화 상자가 원인일 수 있다.
3. `InitScan`으로 읽는다.
4. **이번에 연 문서 중 수정되지 않은 것만** `Close(False)`로 저장 없이 닫는다. 수정된 문서와 사용자가 원래 열어 둔 문서는 그대로 둔다.
5. 한 파일의 오류는 그 파일만 실패로 남기고 다음 파일로 간다. 한 번에 여는 파일은 30개까지다.

- 왜 COM `Open()`이 아니라 `os.startfile`인가?
  - `os.startfile`은 더블클릭과 같다. 파일은 한글이 사용자 권한으로 열고, DRM도 한글·Fasoo가 평소대로 처리한다. 도구는 파일을 파싱하지 않는다.
  - COM `Open()`은 한글 보안 모듈의 "접근 허용" 창이 뜬다. 막으려면 `RegisterModule`(레지스트리 DLL 등록)이 필요한데, 이는 보안 확인을 건너뛰는 PC 설정 변경이라 하지 않았다.

### 4-2. 입력을 뺏지 않게 여는 방법 — 4가지를 실측
같은 업무 파일 3개를 썼다. 기준 창은 터미널이고, 20ms마다 `GetForegroundWindow`를 기록했다.

| 방식 | 여는 법 | 읽힘 | 앞 창 뺏긴 시간 합·최대 | 결과 |
|---|---|---|---|---|
| H3 숨긴 별도 한글 | `DispatchEx("HWPFrame.HwpObject")` → `Open` | 0/3 | 21,572·21,572ms | 만들 때부터 WPF 창(`HwndWrapper[hwp.exe;…]`, 보안 확인으로 추정)이 앞을 가져가고 `Open`에서 멈춤 → **제외** |
| H1 최소화로 열기 | `os.startfile(p, show_cmd=7)`(`SW_SHOWMINNOACTIVE`) | 3/3 | 10,810·6,763ms | 한글이 이 값을 무시하고 앞으로 나옴 → **제외** |
| **H2 바로 되찾기** | `os.startfile(p)` + 20ms 감시로 즉시 되돌림 | 3/3 | **539·248ms** | 파일당 2~3번, 한 번에 수십~250ms → **채택** |
| H0 기준선 | `os.startfile(p)`, 다 끝난 뒤 한 번 되돌림 | 3/3 | 5,879·2,744ms | 읽는 내내 한글이 앞 |

시도하지 않은 방식과 이유
- 사용자 한글 창 숨기기(`Visible=False`): 사용자가 보던 문서가 사라진다.
- 별도 데스크톱(`CreateDesktop`): COM·Fasoo가 어떻게 동작할지 모르고 복잡하다.
- `LockSetForegroundWindow`: 앞 창 프로세스만 부를 수 있다.

### 4-3. 채택한 감시 — `FocusGuard`
```text
시작: 보이는 창 목록(before)과 지금 앞 창(last_other)을 기억
20ms마다:
  앞 창이 한글이 아니면 → last_other = 그 창
  앞 창이 한글이면    → restore_foreground(last_other)
                        그 창이 before에 없던(새로 뜬) 한글 창이면 ShowWindow(SW_SHOWMINNOACTIVE)
끝: 2초 더 감시한 뒤 멈추고 한 번 더 되돌림
```
- **한글 창 판정은 프로세스 이름(`hwp.exe`)으로 한다.** 창 종류(클래스) 이름은 한글 판마다 다르다. 일반 창도 있고 WPF `HwndWrapper`도 있었다.
- **되돌릴 곳은 시작 때 창으로 고정하지 않는다.** 직전에 앞에 있던, 한글 아닌 창으로 되돌린다. 도중에 사용자가 다른 프로그램으로 옮겨 가도 맞는 곳으로 돌아간다.
- **최소화는 이번에 새로 뜬 한글 창만** 한다. 원래 떠 있던 사용자 한글 창은 건드리지 않는다.
- **한글 아닌 창은 건드리지 않는다.** 실측 중 사내 메신저(`EzQ.exe`) 알림이 앞 창을 가져간 기록이 섞였다.
- 감시가 실패해도 읽기 작업은 계속한다. 되찾기만 멈춘다.
- **끝난 뒤 2초 더 감시한다.** 한글은 문서를 닫은 직후 남은 문서를 활성화하며 창을 앞으로 낸다. 마지막 파일 직후 감시를 바로 멈췄더니 한글이 앞에 남았다.

실측(같은 파일 3개, 한글을 닫은 상태에서 시작)

| | 뺏긴 시간 합 | 파일별 |
|---|---|---|
| FocusGuard | 1,326ms | 986(한글 처음 켜기)·193·147ms |
| 기준선(H0) | 6,377ms | 1,482·2,417·2,478ms |

- 한글이 이미 떠 있는 2·3번째 파일만 보면 340ms 대 4,895ms로 약 93% 줄었다.
- **남는 한계:** 한글을 처음 켜는 첫 파일에서 약 1초(4회) 뺏긴다. 한글 시작 창이 떴다가 최소화된다. 그 사이 친 글자 몇 개는 한글로 갈 수 있다.

---

## 5. 한글 없이 직접 파싱 — 기술 메모(DRM 없는 환경용)

사내 PC에서는 DRM 때문에 쓰지 못했다. 하지만 빌드 머신에서 정확도까지 확인했다. 서버·DRM 없는 환경에서 필요하면 참고한다.

| 형식 | 구조 | 읽는 법 |
|---|---|---|
| .hwpx | zip + XML(OWPML, 국가표준) | `Contents/section*.xml`의 `<hp:t>`. 표준 라이브러리 `zipfile`·`xml.etree`만으로 읽힘 |
| .hwp 5.0 | OLE 복합 파일 | `olefile`(0.47, BSD)로 스트림을 연다 |

.hwp 5.0 읽는 순서(한컴 공개 문서 기준)
1. `FileHeader` 스트림을 본다. 앞 32바이트는 서명(`HWP Document File`), 오프셋 32의 4바이트는 판, 오프셋 36(0부터 셈)의 4바이트는 속성이다.
   - 비트 0: 압축 / 비트 1: 암호 / 비트 2: 배포용 / 비트 4: 한컴 DRM / 비트 10: 공인인증서 DRM
   - 암호·배포용·DRM이면 여기서 멈춘다.
2. `BodyText/Section0`부터 차례로 읽는다. 압축이면 `zlib.decompress(data, -15)`(raw deflate)로 푼다.
3. 레코드 머리는 4바이트다. 태그 10비트, 수준 10비트, 크기 12비트로 나뉜다. 크기 칸이 `0xFFF`면 다음 4바이트가 크기다.
4. 태그 67(`HWPTAG_PARA_TEXT`, UTF-16LE)만 쓴다. 제어 글자는 아래처럼 처리한다.
   - 1글자 제어: 10 줄 바꿈, 13 문단 끝, 24 하이픈, 30·31 빈칸
   - 그 밖의 1~31은 8글자(16바이트) 제어다. 표·그림·각주 자리표시라 건너뛴다. 9(탭)는 탭으로 바꾼다.
5. 본문·표 칸·글상자·머리말·각주가 모두 문단 레코드라서 파일 안 순서대로 다 나온다.

파일 머리로 형식을 가리는 법
- OLE: `d0cf11e0a1b11ae1` / zip: `PK\x03\x04` / 그 밖: 암호화로 추정
- DRM 판정에는 두 머리를 함께 봐야 한다. **디스크 머리는 PowerShell로, 프로그램이 받은 머리는 Python으로** 읽는다. Fasoo가 python.exe에 풀어 주는 경우 Python만으로는 이미 풀린 바이트를 보기 때문이다.

정확도(빌드 머신, 직접 파싱 대 kordoc)
- 양식 .hwpx 5종: 글자 오류율(CER) 0.00%(4종), 0.69%(1종).
  - 차이는 원문자 ①② 2자다. 한글이 보충 사용자 정의 영역(U+F02B1 등)에 저장하고, kordoc만 바꿔 준다.
- 공개 견본 .hwp: 0.00~1.12%.
  - 자동 번호(`1.`, `1.1.`)·글머리표·캡션 번호는 문단 글에 없어서 직접 파싱으로는 나오지 않는다. kordoc은 그려 낸다.

라이선스와 정책 메모

| 항목 | 내용 |
|---|---|
| 한컴 고지 | .hwp 파서를 배포하면 공개 문서 조건에 따라 소스·설명서·화면에 모두 넣는다: `본 제품은 한글과컴퓨터의 ᄒᆞᆫ글 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다.`(옛한글 "ᄒᆞᆫ글" 그대로) |
| 쓸 수 있는 라이브러리 | olefile(BSD), python-hwpx(Apache-2.0, .hwpx 전용, lxml 필요), hwpkit(MIT), kordoc(MIT, Node/Bun) |
| 제외 | pyhwp(AGPL), pyhwpxlib(비상업 라이선스) |
| 새 .hwp 만들기 | 오픈소스로는 불가. 새 문서는 .hwpx로 만든다 |
| kordoc 주의 | **배포용 문서를 풀어서 읽는다.** 풀지 않기로 했다면 배포용으로 판정된 파일은 넘기지 않는다 |
| DRM 재적용 | 사내 PC에서는 프로그램이 만든 .hwpx도 저장 직후 DRM이 걸린다. 만든 프로그램도 다시 읽지 못한다 |

---

## 6. 보안·DRM 원칙 (실제로 판단 기준이 된 것)

- **DRM 우회 금지.** 확장자를 바꾸거나 헤더를 조작해 DRM 적용을 피하는 방식은 검토했다가 철회했다. 예: 중간 파일을 `.hwpx_tmp`로 저장. DRM이 내용 기준이라 효과도 없다.
- **보안 확인 창을 자동으로 누르지 않는다.** 숨긴 한글이 멈추면 **그 도구가 띄운 한글 프로세스만** 끝낸다(시작 전후 `Hwp.exe` pid 차이로 가림). 사용자가 원래 띄운 한글은 건드리지 않는다.
- **저장하지 않는다.** `Save`를 부르지 않는다. 쓰기를 하더라도 사용자가 한글에서 확인하고 직접 저장한다.
- **임시 파일·클립보드를 쓰지 않는다.**
  - 단, 읽은 글을 LLM 대화에 넣으면 대화 기록(세션 저장소)에 남는다. "중간 파일 없음"을 주장할 때 함께 밝힌다.
- **사용자 승인 범위**(이 저장소에서 내린 결정 — 다른 프로젝트는 각자 보안 담당과 확인)
  - 허용
    - 사용자가 한글에 열어 둔 문서를 COM으로 읽기·쓰기
    - 사용자가 지정한 파일을 기본 프로그램(한글)으로 열게 한 뒤 읽기
  - 금지
    - 도구로 파일을 직접 파싱하기
    - DRM 우회
  - 열린 문서를 읽고 고치는 일은 통상적인 사용자 행위로 보고, 보안 담당에 따로 알리지 않기로 했다. 다만 Fasoo에 호출 로그는 남을 수 있다.

---

## 7. LLM(에이전트)과 붙일 때의 교훈

다른 프로젝트도 LLM이 셸로 도구를 부르는 구조라면 해당한다.

| 문제 | 원인 | 대응 |
|---|---|---|
| 60만 자 문서를 "전체 md로"라고 했더니 뒷부분 요약만 저장됨 | 셸 도구가 출력이 2000줄·51,200바이트를 넘으면 **끝부분만** 모델에 넘김(한글 약 1.7만 자). 모델 출력 한도도 부족 | 도구가 12,000자 부분으로 나눠 출력(`--part N`) + 전문 저장은 **스크립트가 원문 그대로**(`--out`). 모델이 옮겨 적지 않게 함 |
| 잘린 출력의 전문이 평문 파일로 남음 | 셸 도구가 잘린 원문을 별도 폴더(`tool-output`)에 저장 | 위처럼 상한 안으로 나눠 출력. "파일 없음"을 검증할 때 그 폴더도 본다 |
| 넣은 한글이 `???`로 깨짐 | Windows PowerShell 5.1의 파이프 인코딩 `$OutputEncoding` 기본값이 US-ASCII | 넣을 글은 here-string을 stdin으로 넘기고, 첫 줄에 `$OutputEncoding = New-Object Text.UTF8Encoding $false`를 둔다. 5.1은 BOM을 붙이므로 받는 쪽에서 지운다. 비ASCII 없이 `??`만 들어오면 넣지 않고 멈추는 안전망을 둔다 |
| 명령줄 인자의 큰따옴표가 망가짐 | PS 5.1 인자 전달 | 긴 글·따옴표 있는 글은 인자가 아니라 stdin으로 넘긴다 |
| `>`로 만든 파일을 못 읽음 | PS 5.1의 `>`는 UTF-16으로 쓴다 | 도구가 `-o 파일`로 UTF-8을 직접 쓴다 |
| `--methods E,H0`가 거부됨 | PowerShell에서 쉼표는 배열을 만들어 두 인자로 넘어감 | `'E,H0'`처럼 따옴표로 묶는다 |
| 저장 이름이 `이름.md\``가 됨 | 모델이 경로에 백틱을 섞음(PowerShell 이스케이프 문자) | 도구가 경로 앞뒤 백틱·따옴표를 벗긴다. 지침에 "작은따옴표, 백틱 금지" |
| 모델이 "보안 정책상 표를 만들 수 없다"며 거부 | 도구의 기능 한계를 보안 제약으로 오해 | 지침에 "기능 한계일 뿐 보안 제약 아님, 거부하지 말 것"을 명시 |
| 엉뚱한 문서를 고름 | 모호한 요청 | 도구가 추측하지 않고 목록 + 종료 3. 모델은 사용자에게 묻는다 |
| 쓰기 사고 | — | 먼저 `--check`(문서를 안 바꾸고 대상·위치·앞뒤 30자만 출력) → 사용자 승인 → 실행. 찾을 문구는 문서에 **정확히 1번** 있을 때만 |
| 묻는 단계가 있는 일을 하위 에이전트에 맡겨 막힘 | 하위 에이전트는 사용자에게 물을 수 없고, 읽기 전용 권한이라 파일을 열 수 없음 | 고르기·묻기·승인이 필요한 일은 상위(총괄)가 직접 한다 |

---

## 8. 개발·검증 방법에서 얻은 교훈

1. **COM 호출과 순수 로직을 분리한다.**
   - 빌드 머신(Linux)에서는 한글 COM을 돌릴 수 없다.
   - 문서 고르기, 문구 위치 찾기, 부분 나누기, 경로 정리, 표 파싱은 순수 함수로 둔다.
   - COM 쪽은 가짜 `HwpObject`로 단위 시험한다. 가짜는 `MovePos`·`Save`를 부르면 실패하게 만들어, 금지 호출을 시험이 잡는다.
2. **시그니처가 불확실한 COM API는 후보 목록을 차례로 시험하게 짠다.**
   - 실기 한 번 왕복이 비싸다(반입 → 실행 → 결과 회신).
   - `InitScan` 인자, '문자열을 표로' 설정처럼 정답을 모르는 값은 후보를 넣어 한 번에 탐색한다. 성공한 후보를 출력하게 한다.
3. **오류 메시지에 실패한 호출 줄을 찍는다.** pywin32 내부 프레임을 건너뛰고 내 코드의 줄과 코드를 보여 준다(`실패한 호출: hwp_live.py:<줄> <코드>`). 인자 수 오류를 보안 차단과 바로 구별할 수 있다.
4. **시험 PC 실행은 "한 번 실행 = 전부"로 만든다.**
   - 사람 손을 줄인다: zip 풀기 → 파일 넣기 → `run.cmd` 더블클릭.
   - 한 단계가 실패해도 끝까지 간다.
   - 결과 파일에는 **숫자와 파일 이름만** 남긴다. 본문이 든 상세 결과는 PC 밖으로 가져가지 않는다.
5. **포커스 측정은 사람 대신 기계로 한다.**
   - 20ms마다 `GetForegroundWindow`를 기록하고, 뺏긴 횟수·시간 합·최대와 뺏은 프로그램 이름을 낸다.
   - 창 제목은 기록하지 않는다. 다른 프로그램의 문서 이름·메일 제목이 들 수 있다.
   - 측정하는 동안 키보드·마우스를 쓰지 말라고 화면에 띄운다.
6. **측정 구간 밖도 본다.** 파일 구간 안만 재서 "끝난 뒤 한글이 앞에 남는" 문제를 놓쳤다. 작업 전체 + 끝난 뒤 몇 초까지 잰다.
7. **반입 단위(폴더)끼리 import하지 않는다.** 다른 폴더의 함수를 import했더니, PC에 놓인 그 폴더가 예전 판이라 `ImportError`로 시작조차 못 했다. 반입 단위마다 혼자 돌게 하고, 같은 코드는 주석으로 짝을 표시한다.
8. **오탐 알림도 기록한다.** 알림이 무해한 오탐이어도 DRM 쪽에 로그는 남는다. 어떤 API를 왜 골랐는지 남겨 둔다.

---

## 9. 새 프로젝트에 권하는 구현 순서

1. [ ] 대상 PC에서 **DRM 상태부터 확인**한다. 디스크 머리(PowerShell)와 Python이 받은 머리를 견준다. 평문이면 직접 파싱(5절)도 후보가 된다.
2. [ ] pywin32 반입·설치(2절), 한글 일반 권한 실행 확인, ROT 목록 출력(3-1).
3. [ ] 단계별 진단 명령을 먼저 만든다. 연결 → 목록 → 활성화 → `InitScan` 읽기 순서로, 단계 사이에 새 창의 주인 exe를 출력한다(3-4).
4. [ ] 읽기 본체를 만든다. `InitScan` 후보 탐색, 이미 활성인 문서는 활성화하지 않기, 원래 탭·앞 창 되돌리기.
5. [ ] 닫힌 파일이 필요하면 다음을 만든다.
   - `os.startfile` → ROT 대기(1초 간격·60초)
   - 읽기 → 이번에 연 수정 안 된 문서만 `Close(False)`
   - `FocusGuard`(20ms, 끝난 뒤 2초)
6. [ ] LLM과 붙이면 다음을 적용한다(7절).
   - 출력 상한 안으로 나눠 출력
   - 원문 저장은 스크립트로
   - stdin UTF-8
   - `--check` → 승인
   - 모호하면 종료 3

### 아직 확정되지 않은 것 (2026-12-14 기준)
- 끝난 뒤 2초 더 감시하는 것(§205)은 구현·배포까지 했다. PC 확인은 대기 중이다.
- 사용자가 한글을 이미 켜 둔 채 여러 파일을 읽을 때, 끝난 뒤 그 창의 포커스 처리는 PC에서 보지 않았다.
- 마크다운 표 → 탭 문단 → `TableStringToTable`(파라미터셋 `TableStrToTbl`) 변환은 실기 결과를 받지 못했다. 설정 값과 변환 뒤 커서 위치가 미확정이다.
- 숨긴 별도 한글(H3)이 띄운 창의 문구는 보지 못했다. 보안 확인 창으로 추정한다.
- 실측에 쓴 한글 판 번호는 기록하지 않았다. 다른 판에서는 `InitScan` 인자와 창 종류가 다를 수 있다. 후보 탐색과 프로세스 이름 판정을 유지하는 이유다.

---

## 10. 참고 — 이 저장소의 원본

| 무엇 | 위치 |
|---|---|
| 읽기·쓰기·여러 파일 추출 구현(약 1,100줄, `FocusGuard`·`InitScan` 후보·진단 포함). 읽기에 필요한 부분은 아래 부록에 실음 | [poc/opencode-client2/skills/hwp-live/hwp_live.py](../opencode-client2/skills/hwp-live/hwp_live.py) |
| LLM에게 주는 사용 지침 | [poc/opencode-client2/skills/hwp-live/SKILL.md](../opencode-client2/skills/hwp-live/SKILL.md) |
| 열린 문서 실험 절차·진단 단계표·pywin32 주의 이유 | [poc/hwptest/README.md](../hwptest/README.md) |
| 직접 파싱·DRM·여는 방식 4가지 측정 PoC. 파싱·DRM 판정 부분은 아래 부록 B에 실음 | [poc/hwpfile_test/README.md](../hwpfile_test/README.md), [hwp_file_check.py](../hwpfile_test/hwp_file_check.py) |
| 단위 시험(가짜 HwpObject) | [tests/test_hwp_live.py](../../tests/test_hwp_live.py), [tests/test_hwp_file_check.py](../../tests/test_hwp_file_check.py) |

plan.md 근거 절

| 절 | 내용 |
|---|---|
| §26 | 오픈소스 한글 라이브러리 조사(python-hwpx·hwpkit·kordoc, 라이선스 제외 사유) |
| §30·§35 | DRM이 내용 기준으로 걸림, 우회 금지, 직접 읽기 금지 정책 |
| §52 | 열린 한글 COM 실험 1~6차 실기(`MovePos` 인자 오류, Fasoo 알림 출처, `InitScan` 채택, 포커스 되돌림) |
| §54 | 정책 예외로 정식 기능 편입 |
| §56 | 마크다운 표 → 한글 표(실기 미확정) |
| §68 | 긴 문서 나눠 읽기·전문 저장(셸 출력 잘림) |
| §70 | 닫힌 파일을 기본 프로그램으로 열어 읽기(`export`) |
| §191 | PowerShell 5.1 파이프 인코딩으로 한글 `???` |
| §203 | 직접 파싱 PoC(DRM 8/8 암호문)와 여는 방식 H0~H3 실측 |
| §204·§205 | `FocusGuard` 실측과 끝난 뒤 2초 감시 |

---

## 부록. 참고 코드

본문에서 설명한 함수를 원본에서 **고치지 않고 그대로** 옮겼다. 원본이 바뀌어도 이 부록은 따라 바뀌지 않는다.

| 묶음 | 내용 | 원본 |
|---|---|---|
| A | 열린 한글에 COM으로 붙어 읽기, 닫힌 파일 열고 읽고 닫기, 포커스 되찾기 | [hwp_live.py](../opencode-client2/skills/hwp-live/hwp_live.py), 커밋 `3c8202d`(2026-12-12) |
| B | 한글 없이 .hwp·.hwpx 직접 파싱, DRM 판정 | [hwp_file_check.py](../hwpfile_test/hwp_file_check.py), 커밋 `cde6708`(2026-12-11) |

A에 대한 메모(B는 B절 머리에 따로 적었다)

- 이 저장소에서 쓴 명령줄 처리, 쓰기(`write`), 표 변환, 진단(`diagnose`), 긴 문서 나누기는 뺐다. 필요하면 원본을 본다.
- A-1~A-5를 순서대로 한 파일에 붙이면 그대로 돈다. 맨 끝 A-6 사용 예만 부록용으로 새로 썼다.
- 필요한 것: Windows, Python 3.10+(`int | None` 표기, `os.startfile`), `pywin32`. `pythoncom`·`win32*`는 함수 안에서 import하므로, Windows가 아닌 곳에서도 모듈을 불러와 순수 함수를 시험할 수 있다.
- 주석의 `plan.md §번호`·`opencode`는 이 저장소의 기록과 도구 이름이다. 본문 10절의 표에서 찾는다.
- 확인한 것: 부록 코드 전체가 컴파일되고 정의되지 않은 이름이 없다. A-6은 가짜 한글로 돌려 봤다(문서 고르기, 모호하면 멈춤, 앞 창 되돌리기, 한 파일 오류 격리). 원본 함수는 [tests/test_hwp_live.py](../../tests/test_hwp_live.py)로 시험되고 시험 PC에서 동작을 확인했다.

### A-1. 상수·자료형
```python
import os
import threading
import time
from dataclasses import dataclass

HWP_ROT_PREFIX = "!HwpObject."  # 한글이 ROT(실행 중 객체 표)에 올리는 이름: !HwpObject.<버전>.<pid>
UNSAVED_NAME = "(저장 안 된 문서)"
OPEN_POLL_SECONDS = 1  # 연 파일이 한글 문서 목록에 나타났는지 다시 보는 간격
OPEN_TIMEOUT_SECONDS = 60  # 파일 하나가 열리기를 기다리는 시간 — DRM 복호화·큰 문서
NOT_OPENED = "열리지 않음(권한·DRM·암호 문서이거나 기본 연결 프로그램이 한글이 아닐 수 있음 — 한글에서 직접 열어 확인)"
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000  # 다른 계정·권한의 프로세스도 exe 경로만은 볼 수 있는 최소 권한
# export 동안 한글이 앞에 오면 바로 되찾는 감시(plan.md §204). §203 시험 PC에서 이 간격으로 파일당 약 0.2초만 뺏겼다
FOCUS_POLL_SECONDS = 0.02
# 마지막 파일을 닫은 뒤에도 감시하는 시간(plan.md §205). 한글은 문서를 닫은 직후 창을 다시 앞으로 내므로,
# 감시를 바로 멈추면 export가 끝난 뒤 한글이 opencode를 덮고 남는다(§204 PC 확인)
FOCUS_TAIL_SECONDS = 2
SW_SHOWMINNOACTIVE = 7  # 최소화해서 보이되 활성화하지 않음
HANGUL_EXE = "hwp.exe"  # 한글 창은 창 종류 이름이 판마다 달라(§203) 프로세스 이름으로 가린다
# Windows 기본 연결 프로그램으로 열기 — 탐색기에서 더블클릭한 것과 같다(§51 office-open과 같은 근거). 테스트에서 바꿔 끼운다
start_file = getattr(os, "startfile", None)


@dataclass
class OpenDocument:
    number: int
    name: str
    path: str
    active: bool  # 그 창의 활성 탭인가
    modified: bool
    pid: int | None  # 한글 창(프로세스) 구분
    instance: object = None  # HwpObject
    index: int = 0  # XHwpDocuments 안의 순번


class NeedChoice(Exception):
    """고르기·찾기가 하나로 정해지지 않음 — 추측하지 않고 사용자에게 되묻는다."""
```

### A-2. 연결과 문서 목록 (3-1·3-5절)
```python
def pid_from_rot_name(display_name):
    last = display_name.rsplit(".", 1)[-1]
    return int(last) if last.isdigit() else None


def select_document(docs, pick, frontmost_pid=None):
    """--pick 규칙. 하나로 정해지지 않으면 None."""
    if pick is None:
        return docs[0] if len(docs) == 1 else None
    if pick.isdigit():
        return next((d for d in docs if d.number == int(pick)), None)
    if pick == "active":
        windows = {d.pid for d in docs}
        pid = next(iter(windows)) if len(windows) == 1 else frontmost_pid
        matches = [d for d in docs if d.active and d.pid == pid]
    else:
        matches = [d for d in docs if pick.casefold() in d.name.casefold()]
    return matches[0] if len(matches) == 1 else None


def find_running_hwp_instances():
    import pythoncom
    import win32com.client

    context = pythoncom.CreateBindCtx(0)
    rot = pythoncom.GetRunningObjectTable()
    instances = []
    for moniker in rot.EnumRunning():
        name = moniker.GetDisplayName(context, None)
        if name.startswith(HWP_ROT_PREFIX):
            unknown = rot.GetObject(moniker)
            hwp = win32com.client.Dispatch(unknown.QueryInterface(pythoncom.IID_IDispatch))
            instances.append((hwp, pid_from_rot_name(name)))
    return instances


def list_open_documents(instances):
    docs = []
    for hwp, pid in instances:
        documents = hwp.XHwpDocuments
        active_id = documents.Active_XHwpDocument.DocumentID
        for index in range(documents.Count):
            item = documents.Item(index)
            path = item.FullName or ""
            name = path.replace("/", "\\").rsplit("\\", 1)[-1] if path else UNSAVED_NAME
            docs.append(OpenDocument(len(docs) + 1, name, path, item.DocumentID == active_id,
                                     bool(item.Modified), pid, hwp, index))
    return docs


def frontmost_hwp_pid(pids):
    """화면 맨 앞(Z-순서)에 있는 한글 창의 pid. opencode에서 돌면 맨 앞 창은 터미널이라 Z-순서로 찾는다."""
    import win32gui
    import win32process

    found = []

    def visit(hwnd, _):
        if not found and win32gui.IsWindowVisible(hwnd):
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid in pids:
                found.append(pid)
        return True

    win32gui.EnumWindows(visit, None)  # 위(앞)에서 아래 순서
    return found[0] if found else None
```

### A-3. 본문 읽기 — InitScan 우선 (3-3절)
```python
def activate(doc):
    doc.instance.XHwpDocuments.Item(doc.index).SetActive_XHwpDocument()


def get_text_via_file(doc):
    return doc.instance.GetTextFile("UNICODE", "")


def get_text(doc):
    """열린 문서의 본문을 읽는다. InitScan을 먼저 쓴다 — 클립보드·임시 파일이 없고, 4차 실기에서
    Fasoo DRM 알림("보안 정책상 사용할 수 없는 기능입니다")이 뜨지 않았다(GetTextFile은 뜸).
    InitScan이 안 되는 환경(한글 버전/인자 차이)에서는 GetTextFile로 되돌린다 — 이때는 알림이 뜰 수 있다."""
    for init_args in INITSCAN_CANDIDATES:
        try:
            return scan_text(doc.instance, init_args)
        except Exception:  # 인자 수·값이 안 맞는 후보는 건너뛴다
            continue
    return get_text_via_file(doc)


# InitScan은 ROT로 얻은 동적 Dispatch에서 인자를 생략하면 "매개 변수의 개수" 오류가 난다(MovePos와 같은 문제,
# 2026-10-10 3차 실기). 정확한 인자 수·값을 이 저장소(Linux)에서 확인할 수 없어, 후보를 차례로 시험해 동작하는
# 것을 쓴다. 4차 실기에서 첫 후보 (0x07,0x0077,0,0,-1,-1)가 성공(알림 없음). (option, Range[, spara, spos, epara, epos])
#   option 0x07 = 본문 글자, Range 0x0077 = 문서 전체
INITSCAN_CANDIDATES = [
    (0x07, 0x0077, 0, 0, -1, -1),
    (0x07, 0x0077),
    (0x0077,),
    (0xFF, 0xFF, 0, 0, -1, -1),
]


def scan_text(hwp, init_args):
    """InitScan/GetText/ReleaseScan으로 읽는다(클립보드·임시 파일 없음). init_args가 틀리면 InitScan에서 예외.
    GetText 반환은 (상태, 텍스트)로 보고 상태 0(정보 없음)·1(리스트의 끝)을 끝으로 본다."""
    hwp.InitScan(*init_args)  # 실패하면 여기서 예외 — 아래 try로 들어가지 않으므로 ReleaseScan 안 함
    try:
        parts = []
        while True:
            state, text = hwp.GetText()
            if state in (0, 1):
                break
            parts.append(text)
        return "".join(parts)
    finally:
        try:
            hwp.ReleaseScan()
        except Exception:  # 스캔이 열리지 않았거나 이미 닫혔을 때까지 삼켜 다음 후보를 깨끗이 시험
            pass


def read_document_text(doc):
    documents = doc.instance.XHwpDocuments
    original = documents.Active_XHwpDocument
    if original.DocumentID == documents.Item(doc.index).DocumentID:
        return get_text(doc)  # 이미 활성 — 다시 활성화하지 않는다(한글이 앞으로 나오는 계기 하나를 줄임, plan.md §204)
    activate(doc)
    try:
        return get_text(doc)
    finally:
        original.SetActive_XHwpDocument()  # 사용자가 보던 탭으로 되돌림
```

### A-4. 창·포커스와 FocusGuard (3-6·4-3절)
```python
def visible_windows():
    """보이는 최상위 창: 핸들 → (제목, 창 종류, pid). 읽기만 하고 창에 아무것도 보내지 않는다."""
    import win32gui
    import win32process

    windows = {}

    def visit(hwnd, _):
        if win32gui.IsWindowVisible(hwnd):
            windows[hwnd] = (win32gui.GetWindowText(hwnd), win32gui.GetClassName(hwnd),
                             win32process.GetWindowThreadProcessId(hwnd)[1])
        return True

    win32gui.EnumWindows(visit, None)
    return windows


def process_image_path(pid):
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                    ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return "(확인 불가)"
    try:
        size = wintypes.DWORD(1024)
        buffer = ctypes.create_unicode_buffer(size.value)
        return buffer.value if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)) else "(확인 불가)"
    finally:
        kernel32.CloseHandle(handle)


def foreground_window():
    """지금 화면 맨 앞 창(대개 opencode/터미널). 문서를 건드리기 전에 기억해 뒀다가 끝나고 되돌린다."""
    import win32gui

    return win32gui.GetForegroundWindow()


def restore_foreground(hwnd):
    """문서를 활성화하면 한글 창이 앞으로 튀어나와 opencode를 덮으므로, 명령 시작 때 앞에 있던 창을 다시 앞으로.
    Windows 포커스 규칙상 실패할 수 있어 best-effort로 삼킨다(실패해도 읽기·쓰기 결과에는 영향 없음)."""
    if not hwnd:
        return
    import win32api
    import win32gui
    import win32process

    try:
        if win32gui.GetForegroundWindow() == hwnd:
            return
        # 다른 프로세스 창으로 포커스를 넘기려면 입력 큐를 잠시 붙여야 SetForegroundWindow가 먹는다
        this_thread = win32api.GetCurrentThreadId()
        front_thread = win32process.GetWindowThreadProcessId(win32gui.GetForegroundWindow())[0]
        attached = False
        try:
            win32process.AttachThreadInput(this_thread, front_thread, True)
            attached = True
        except Exception:
            pass
        try:
            win32gui.SetForegroundWindow(hwnd)
        finally:
            if attached:
                try:
                    win32process.AttachThreadInput(this_thread, front_thread, False)
                except Exception:
                    pass
    except Exception:
        pass


def window_pid(hwnd):
    import win32process

    return win32process.GetWindowThreadProcessId(hwnd)[1]


def is_hangul_window(hwnd):
    return bool(hwnd) and process_image_path(window_pid(hwnd)).replace("/", "\\").rsplit("\\", 1)[-1].lower() == HANGUL_EXE


def minimize_quietly(hwnd):
    import win32gui

    win32gui.ShowWindow(hwnd, SW_SHOWMINNOACTIVE)


class FocusGuard:
    """export 동안 한글 창이 앞에 오면 곧바로 직전의 한글 아닌 창으로 되돌린다(plan.md §204, §203 H2).
    되돌릴 곳은 시작 때 창으로 고정하지 않는다 — 도중에 사용자가 다른 프로그램으로 옮기면 그 창으로 돌아가야 한다.
    시작 때 없던(이번에 새로 뜬) 한글 창은 활성화하지 않고 최소화한다. 원래 있던 사용자 한글 창은 그대로 둔다.
    일이 끝난 뒤에도 tail초 더 감시한다(§205) — 그동안의 되찾기 횟수는 tail_returns.
    감시가 실패해도 하던 일은 그대로 한다(되찾기만 멈추고, 끝날 때 한 번은 되돌린다)."""

    def __init__(self, poll=FOCUS_POLL_SECONDS, tail=FOCUS_TAIL_SECONDS):
        self.poll, self.tail, self.returns, self.tail_returns, self.error = poll, tail, 0, 0, ""
        self.last_other, self.before, self.hangul = None, set(), {}
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.watch, daemon=True)

    def prepare(self):
        self.last_other = foreground_window()
        self.before = set(visible_windows())

    def step(self):
        """앞 창을 한 번 본다. 같은 창은 한글인지 다시 묻지 않는다."""
        hwnd = foreground_window()
        if not hwnd:
            return
        if hwnd not in self.hangul:
            self.hangul[hwnd] = is_hangul_window(hwnd)
        if not self.hangul[hwnd]:
            self.last_other = hwnd
            return
        restore_foreground(self.last_other)
        if hwnd not in self.before:
            minimize_quietly(hwnd)
        self.returns += 1

    def watch(self):
        while not self.stop.wait(self.poll):
            try:
                self.step()
            except Exception as error:  # 감시 실패는 하던 일을 막지 않는다
                self.error = f"{type(error).__name__}: {error}"
                return

    def __enter__(self):
        try:
            self.prepare()
            self.thread.start()
        except Exception as error:
            self.error = f"{type(error).__name__}: {error}"
        return self

    def __exit__(self, *exc):
        returns_before_tail = self.returns
        if self.thread.is_alive():  # 감시가 살아 있을 때만 — 멈춘 감시로 기다릴 이유가 없다
            time.sleep(self.tail)
        self.stop.set()
        if self.thread.is_alive():
            self.thread.join()
        self.tail_returns = self.returns - returns_before_tail
        restore_foreground(self.last_other)
```

### A-5. 닫힌 파일 열고 읽고 닫기 (4-1절)
```python
def path_key(path):
    """같은 파일인지 비교하는 열쇠 — Windows에서는 대소문자·/ 와 \\ 차이를 없앤다."""
    return os.path.normcase(os.path.abspath(path))


def save_text(path, text):
    """본문을 그대로 새 파일에 쓴다. 있는 파일은 덮어쓰지 않는다(원본 보존)."""
    try:
        with open(path, "x", encoding="utf-8", newline="") as file:
            file.write(text)
    except FileExistsError:
        raise NeedChoice(f"이미 있는 파일입니다(덮어쓰지 않음): {os.path.abspath(path)}\n다른 이름으로 다시 실행하세요.")
    except FileNotFoundError:
        raise NeedChoice(f"저장할 폴더가 없습니다: {os.path.abspath(path)}")


def find_open(path):
    """그 경로로 열린 문서(없으면 None). 한글이 떠 있지 않으면 목록이 비어 None."""
    key = path_key(path)
    docs = list_open_documents(find_running_hwp_instances())
    return next((d for d in docs if d.path and path_key(d.path) == key), None)


def wait_until_open(path):
    """기본 프로그램에 넘긴 파일이 한글 문서 목록에 나타날 때까지 기다린다. 시간 초과면 None."""
    deadline = time.monotonic() + OPEN_TIMEOUT_SECONDS
    while True:
        try:
            doc = find_open(path)
        except Exception:  # 한글이 막 뜨는 중에는 자동화 호출이 거절될 수 있다 — 다시 본다
            doc = None
        if doc is not None or time.monotonic() >= deadline:
            return doc
        time.sleep(OPEN_POLL_SECONDS)


def close_if_unmodified(path):
    """이번에 연 문서를 저장하지 않고 닫는다 — 수정됐으면 두고 알린다. 목록을 다시 읽어 순번·수정 여부를 새로."""
    doc = find_open(path)
    if doc is None:
        return "-"
    if doc.modified:
        return "아니오(수정됨 — 한글에서 확인)"
    try:
        doc.instance.XHwpDocuments.Item(doc.index).Close(False)  # isDirty=False: 저장 묻지 않고 닫기(동적 Dispatch라 인자 명시)
        return "예"
    except Exception:
        return "아니오(닫지 못함)"


def export_document(path, out_path):
    """파일 하나: 이미 열려 있으면 그 문서를, 아니면 기본 프로그램으로 열고 기다려 읽어 저장. (결과, 닫음)."""
    doc = find_open(path)
    opened_here = doc is None
    if opened_here:
        start_file(path)
        doc = wait_until_open(path)
        if doc is None:
            return NOT_OPENED, "-"
    text = read_document_text(doc)
    save_text(out_path, text)
    result = f"저장 {len(text)}자"
    return (result, close_if_unmodified(path)) if opened_here else (result, "아니오(원래 열려 있던 문서)")
```

### A-6. 사용 예 (부록용으로 새로 씀)
```python
def read_open_document(pick):
    """예 1: 한글에 열어 둔 문서 하나를 읽는다. pick = None(1개일 때) | "번호" | "이름 일부" | "active"."""
    docs = list_open_documents(find_running_hwp_instances())
    if not docs:
        raise NeedChoice("실행 중인 한글에 열린 문서가 없습니다(관리자 권한 한글은 보이지 않음).")
    frontmost = frontmost_hwp_pid({d.pid for d in docs}) if pick == "active" else None
    doc = select_document(docs, pick, frontmost)
    if doc is None:  # 추측하지 않는다 — 목록을 보여 주고 다시 고르게
        raise NeedChoice("어느 문서인지 정해지지 않았습니다: " + ", ".join(f"{d.number}. {d.name}" for d in docs))
    front = foreground_window()  # 탭을 활성화하면 한글이 앞으로 나오므로 끝나고 되돌린다
    try:
        return doc.name, read_document_text(doc)
    finally:
        restore_foreground(front)


def export_files(paths, out_dir):
    """예 2: 닫힌 한글 파일들을 한글로 열게 해 읽고 파일마다 .md로 저장한다(이번에 연 문서만 닫음)."""
    if start_file is None:
        raise NeedChoice("Windows에서만 됩니다(기본 프로그램으로 엽니다).")
    os.makedirs(out_dir, exist_ok=True)
    rows = []
    with FocusGuard() as guard:  # 한글이 앞에 올 때마다 바로 되찾고, 끝난 뒤 2초 더 본다
        for path in paths:
            out = os.path.join(out_dir, os.path.splitext(os.path.basename(path))[0] + ".md")
            try:
                result, closed = export_document(path, out)
            except Exception as error:  # 한 파일의 오류는 그 파일만 실패로
                result, closed = f"읽기 실패: {error}", "-"
            rows.append((path, result, closed))
    print(f"한글 창 되찾기 {guard.returns}회(끝난 뒤 {guard.tail_returns}회)" + (f" · 감시 오류: {guard.error}" if guard.error else ""))
    return rows
```

---

### B. 한글 없이 직접 파싱 — 머리 노트

> ⚠️ 사내 PC(Fasoo DRM)에서는 이 코드로 업무 한글 파일을 읽을 수 없다. Python이 받는 바이트가 암호문이기 때문이다(본문 0·5절). DRM이 없는 환경(서버, 빌드 머신, DRM 해제가 허용된 경로)에서만 쓴다. DRM을 피하려고 쓰지 않는다.

- **한컴 고지(필수).** 이 코드를 배포하면 소스·설명서·화면에 `HANCOM_NOTICE` 문구를 그대로 넣는다. 한컴 공개 문서의 사용 조건이다.
- **보호 문서는 풀지 않는다.** 암호, 배포용, 한컴 DRM, 공인인증서 DRM이면 `hwp_text_from_streams`가 글 없이 상태만 돌려준다. 배포용 본문(`ViewText`)은 보지 않는다.
- **필요한 것**
  - .hwpx: 표준 라이브러리만
  - .hwp: `olefile`(0.47, BSD)
  - B-4 `disk_heads`: Windows PowerShell
- **이 PoC에서 쓴 것만 옮겼다.**
  - 결과 표, kordoc 대조, 한글 대조, 앞 창 감시는 뺐다.
  - B-1의 상수 줄 `ON_WINDOWS`·`POWERSHELL_TIMEOUT_SEC`는 원본의 다른 자리에서 가져와 붙였다.
  - B-5 사용 예만 부록용으로 새로 썼다. 원본 `read_direct`의 형식 고르기를 줄인 것이다.
- **한계**
  - 자동 번호(`1.`, `1.1.`)·글머리표·캡션 번호는 문단 글에 없어서 나오지 않는다.
  - 한글 고유 코드로 저장된 원문자(①)는 사용자 정의 영역 글자로 남는다.
  - 표는 칸 구분 없이 칸마다 한 줄로 나온다.
- **확인한 것**
  - 부록 B 코드 전체가 컴파일되고, 정의되지 않은 이름이 없다.
  - 옮긴 코드로 저장소의 양식 .hwpx 5종을 읽으면 커밋된 정답 글(`poc/hwpfile_test/samples/*.expected.txt`)과 5/5 같다.
  - 손으로 만든 .hwp 구역(압축, 긴 레코드, 탭·표 제어 글자)과 보호 속성 4종에서 기대대로 동작한다.
  - 원본은 [tests/test_hwp_file_check.py](../../tests/test_hwp_file_check.py)로 시험된다. 빌드 머신에서 공개 견본 .hwp를 kordoc 글과 대조했다(본문 5절 정확도).

### B-1. 상수
```python
import os
import re
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib



# 파일 머리(앞 8바이트) — 확장자가 아니라 머리로 형식을 고른다
HEAD_BYTES = 8
OLE_MAGIC = bytes.fromhex("d0cf11e0a1b11ae1")    # HWP 5.0 = OLE 복합 파일
ZIP_MAGIC = b"PK\x03\x04"                         # HWPX = zip
HWP3_MAGIC = b"HWP Docu"                          # HWP 3.x는 "HWP Document File V3.00"으로 바로 시작(OLE 아님)
ENCRYPTED_GUESS = "그 밖(암호화 추정)"

# HWP 5.0 (한컴 공개 문서) — FileHeader 스트림: 서명 32바이트, 판 4바이트, 속성 4바이트
HWP_SIGNATURE = b"HWP Document File"
VERSION_OFFSET, PROPS_OFFSET = 32, 36
PROP_COMPRESSED, PROP_PASSWORD, PROP_DISTRIBUTION, PROP_DRM, PROP_CERT_DRM = 0x1, 0x2, 0x4, 0x10, 0x400
PROTECTED = ((PROP_PASSWORD, "암호 문서"), (PROP_DISTRIBUTION, "배포용 문서"), (PROP_DRM, "한컴 DRM 문서"),
             (PROP_CERT_DRM, "공인인증서 DRM 문서"))   # 풀지 않는다
HANCOM_NOTICE = "본 제품은 한글과컴퓨터의 ᄒᆞᆫ글 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다."   # 한컴 공개 문서의 사용 조건 — 소스·설명서·화면에 적는다
PROTECTED_STATUSES = {status for _, status in PROTECTED}
HWPTAG_PARA_TEXT = 67                             # HWPTAG_BEGIN(0x10) + 51: 문단 글(UTF-16LE)
HWPTAG_TABLE = 77                                 # HWPTAG_BEGIN + 61: 표 개체 하나에 하나
LONG_SIZE = 0xFFF                                 # 레코드 머리의 크기 칸이 이 값이면 다음 4바이트가 크기
CHAR_CONTROLS = {0, 10, 13, 24, 25, 26, 27, 28, 29, 30, 31}   # 1글자 제어. 그 밖의 1~31은 8글자(인라인·확장) 제어
CONTROL_UNITS = 8
CONTROL_TEXT = {9: "\t", 10: "\n", 24: "-", 30: " ", 31: " "}  # 탭·줄 바꿈·하이픈·묶음 빈칸·고정폭 빈칸. 13(문단 끝)·표 등 자리표시는 글 없음
STATUS_READ = "읽음"

# HWPX(OWPML) — 본문은 Contents/section<n>.xml의 문단(p) → run → t
HWPX_SECTION = re.compile(r"Contents/section(\d+)\.xml$")
HWPX_INLINE = {"tab": "\t", "lineBreak": "\n", "nbSpace": " ", "fwSpace": " ", "hyphen": "-"}   # <hp:t> 안의 빈 요소


ON_WINDOWS = sys.platform == "win32"              # 앞 창 기록·한글·PowerShell은 Windows에서만(시험에서 바꿔 끼운다)


POWERSHELL_TIMEOUT_SEC = 60
```

### B-2. .hwp 5.0 — FileHeader 속성, 레코드 풀기, 문단 글 (5절)
```python
def head_kind(head):
    if not head:
        return "빈 파일"
    if head.startswith(OLE_MAGIC):
        return "OLE"
    if head.startswith(ZIP_MAGIC):
        return "zip"
    if head.startswith(HWP3_MAGIC):
        return "HWP 3.x"
    return ENCRYPTED_GUESS


def file_props(header):
    flags = struct.unpack_from("<I", header, PROPS_OFFSET)[0] if len(header) >= PROPS_OFFSET + 4 else 0
    v = header[VERSION_OFFSET:VERSION_OFFSET + 4].ljust(4, b"\0")       # 0xMMnnPPrr을 작은 쪽부터 저장
    return {"signature": header.startswith(HWP_SIGNATURE), "version": f"{v[3]}.{v[2]}.{v[1]}.{v[0]}", "flags": flags,
            "compressed": bool(flags & PROP_COMPRESSED), "password": bool(flags & PROP_PASSWORD),
            "distribution": bool(flags & PROP_DISTRIBUTION), "drm": bool(flags & PROP_DRM)}


def props_note(props):
    marks = [name for key, name in (("compressed", "압축"), ("password", "암호"), ("distribution", "배포용"), ("drm", "한컴 DRM"))
             if props[key]]
    return " ".join([props["version"], *marks])


def iter_records(data):
    """(태그, 수준, 내용) — 레코드 머리 4바이트: 태그 10비트·수준 10비트·크기 12비트. 잘린 레코드에서 멈춘다."""
    pos = 0
    while pos + 4 <= len(data):
        head = struct.unpack_from("<I", data, pos)[0]
        pos += 4
        tag, level, size = head & 0x3FF, (head >> 10) & 0x3FF, head >> 20
        if size == LONG_SIZE:
            if pos + 4 > len(data):
                return
            size = struct.unpack_from("<I", data, pos)[0]
            pos += 4
        if pos + size > len(data):
            return
        yield tag, level, data[pos:pos + size]
        pos += size


def para_text(payload):
    """문단 글 레코드(UTF-16LE)의 글. 8글자 제어(표·그림·각주 자리표시 등)는 건너뛰고 탭만 남긴다."""
    codes = struct.unpack(f"<{len(payload) // 2}H", payload[:len(payload) // 2 * 2])
    out, i = bytearray(), 0
    while i < len(codes):
        code = codes[i]
        if code >= 32:
            out += struct.pack("<H", code)
            i += 1
            continue
        out += CONTROL_TEXT.get(code, "").encode("utf-16-le")
        i += 1 if code in CHAR_CONTROLS else CONTROL_UNITS
    return out.decode("utf-16-le", errors="replace")


def hwp_text_from_streams(header, sections):
    """(글, 정보) — FileHeader와 BodyText/Section 스트림들에서. 암호·배포용·한컴 DRM 문서는 풀지 않고 멈춘다."""
    props = file_props(header)
    info = {"status": STATUS_READ, "tables": 0, "sections": len(sections), "props": props_note(props)}
    if not props["signature"]:
        info["status"] = "FileHeader 서명 없음"
        return "", info
    for flag, status in PROTECTED:
        if props["flags"] & flag:
            info["status"] = status
            return "", info
    lines = []
    for data in sections:
        if props["compressed"]:
            data = zlib.decompressobj(-15).decompress(data)      # 머리 없는 deflate
        for tag, _, payload in iter_records(data):
            if tag == HWPTAG_PARA_TEXT:
                line = para_text(payload)
                if line.strip():
                    lines.append(line)
            elif tag == HWPTAG_TABLE:
                info["tables"] += 1
    return "\n".join(lines), info


def section_names(entries):
    """olefile listdir() 항목에서 본문 구역 스트림 이름을 번호 순으로(ViewText = 배포용 본문은 보지 않는다)."""
    found = []
    for entry in entries:
        match = re.fullmatch(r"Section(\d+)", entry[1]) if len(entry) == 2 and entry[0] == "BodyText" else None
        if match:
            found.append((int(match[1]), "/".join(entry)))
    return [name for _, name in sorted(found)]


def read_hwp(path):
    import olefile
    ole = olefile.OleFileIO(path)
    try:
        header = ole.openstream("FileHeader").read()
        sections = [ole.openstream(name).read() for name in section_names(ole.listdir())]
    finally:
        ole.close()
    return hwp_text_from_streams(header, sections)
```

### B-3. .hwpx — zip 안 section XML의 문단 글 (5절)
```python
def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def top_paragraphs(element):
    """element 아래에서 가장 가까운 문단(p)들 — 표 칸·글상자·머리말 안의 문단은 그 문단이 다시 내려가 찾는다."""
    for child in element:
        if local_name(child.tag) == "p":
            yield child
        else:
            yield from top_paragraphs(child)


def t_text(element):
    parts = [element.text or ""]
    for child in element:
        parts += [HWPX_INLINE.get(local_name(child.tag), ""), child.tail or ""]
    return "".join(parts)


def hwpx_paragraph_lines(paragraph):
    """[이 문단의 글, 그 안(표 칸·글상자 등)의 문단 글…]."""
    own, nested = [], []
    for run in paragraph:
        if local_name(run.tag) != "run":
            continue
        for child in run:
            if local_name(child.tag) == "t":
                own.append(t_text(child))
            else:
                for inner in top_paragraphs(child):
                    nested += hwpx_paragraph_lines(inner)
    return ["".join(own), *nested]


def read_hwpx(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if "META-INF/manifest.xml" in names and b"encryption-data" in z.read("META-INF/manifest.xml"):
            return "", {"status": "암호 문서", "tables": 0, "sections": 0, "props": ""}
        sections = sorted((int(m[1]), name) for name in names if (m := HWPX_SECTION.match(name)))
        lines, tables = [], 0
        for _, name in sections:
            root = ET.fromstring(z.read(name))
            tables += sum(local_name(el.tag) == "tbl" for el in root.iter())
            for paragraph in top_paragraphs(root):
                lines += hwpx_paragraph_lines(paragraph)
    text = "\n".join(line for line in lines if line.strip())
    return text, {"status": STATUS_READ, "tables": tables, "sections": len(sections), "props": ""}
```

### B-4. DRM 판정 — 디스크 머리(PowerShell)와 Python이 받은 머리 견주기 (5절)
```python
def disk_heads(paths):
    """{경로: 디스크 위 앞 8바이트 또는 None} — PowerShell로 읽는다. Fasoo는 PowerShell에는 복호화해 주지 않았다(§195)."""
    if not ON_WINDOWS or not paths:
        return {p: None for p in paths}
    script = ("$p = @(Get-Content -LiteralPath $env:HWPCHECK_LIST -Encoding UTF8); for ($i = 0; $i -lt $p.Count; $i++) { "
              "try { $f = [IO.File]::OpenRead($p[$i]); $b = New-Object byte[] 8; $n = $f.Read($b, 0, 8); $f.Close(); "
              "$h = if ($n -gt 0) { ($b[0..($n - 1)] | ForEach-Object { $_.ToString('x2') }) -join '' } else { '' } } "
              "catch { $h = 'ERR' }; '{0} {1}' -f $i, $h }")       # 큰따옴표 없이 — 명령줄 인용에 흔들리지 않게
    heads = {p: None for p in paths}
    with tempfile.TemporaryDirectory() as work:
        listing = os.path.join(work, "list.txt")
        with open(listing, "w", encoding="utf-8-sig") as f:
            f.write("\n".join(paths))
        try:
            done = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True,
                                  text=True, timeout=POWERSHELL_TIMEOUT_SEC, env=dict(os.environ, HWPCHECK_LIST=listing))
        except (OSError, subprocess.TimeoutExpired):
            return heads
    for line in done.stdout.splitlines():
        index, _, value = line.strip().partition(" ")
        if index.isdigit() and int(index) < len(paths) and value != "ERR":
            heads[paths[int(index)]] = bytes.fromhex(value)
    return heads


def drm_verdict(disk_head, python_kind):
    if disk_head is None:
        return "확인 못 함"
    disk_kind = head_kind(disk_head)
    if disk_kind == ENCRYPTED_GUESS:
        return "풀어 줌" if python_kind in ("OLE", "zip") else "못 받음(암호문)"
    return "DRM 없음" if disk_kind == python_kind else f"디스크 {disk_kind}"
```

### B-5. 사용 예 (부록용으로 새로 씀)
```python
def read_hangul_file(path):
    """예: 파일 머리로 형식을 골라 읽는다. 확장자는 보지 않는다. (글, 정보)."""
    with open(path, "rb") as f:
        kind = head_kind(f.read(HEAD_BYTES))
    if kind == "OLE":
        return read_hwp(path)          # olefile 필요
    if kind == "zip":
        return read_hwpx(path)
    return "", {"status": kind}        # 빈 파일·HWP 3.x·그 밖(암호화 추정) — 풀지 않는다
```
