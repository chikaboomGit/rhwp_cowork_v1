# PC 확인: 0.9.4-dev (메모 작성자, 메모 댓글·편집·지우기)

상태: 끝 (2026-12-19, 0~3 모두 통과, 사용자 보고 "잘동작함")
무엇을: 0.9.4-dev 시험 exe를 사내 PC에서 확인한다. 남은 항목만 위에 순서대로 둔다.
어떻게: 항목마다 "할 일·붙여 넣을 명령 → 기대 결과 → 다르면 보낼 것". PowerShell 결과는 화면에서 복사해 보낸다(Fasoo DRM 때문에 파일로 저장하지 않는다).

## 남은 항목

(없음)

## 통과한 항목

- 0~3 모두 통과(2026-12-19, 사용자 보고 "잘동작함"). 아래는 그때 쓴 절차다.

### 준비

- PC A(호스트): `rhwp-cowork-0.9.4-dev.exe` (141,212,027 바이트, SHA-256 `a812b352…5fc7`)
- PC B(참여자): Chrome 또는 Edge. PC A의 공유 패널 **같은 망(직접 연결)** 링크로 들어온다. 시험판이라 중계 서버는 쓰지 않는다.
- 입장 승인이 켜져 있으면(기본) PC A의 공유 패널에서 참여자를 승인한다.

### 0. 실행 파일이 이번 빌드인지 (PC A)

붙여 넣을 명령(Windows PowerShell 5.1):

```powershell
Remove-Module PSReadLine -ErrorAction SilentlyContinue
$dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('MyDocuments'), (Join-Path $env:USERPROFILE 'Downloads'))
Get-ChildItem -Path $dirs -Filter 'rhwp-cowork*.exe' -Recurse -Depth 2 -ErrorAction SilentlyContinue | ForEach-Object { '{0}  {1,13:N0}  {2}' -f (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.Substring(0,16), $_.Length, $_.FullName }
```

- 기대 결과: `A812B3521597C7C8    141,212,027  …\rhwp-cowork-0.9.4-dev.exe` 줄이 있다.
- 다르면 보낼 것: 출력 전체. 아무것도 안 나오면 exe를 둔 폴더 위치.

### 1. 참여자 메모는 공유 이름으로 (PC A + PC B)

할 일:
1. PC A에서 0.9.4-dev exe로 공동편집을 시작한다(빈 문서도 된다).
2. PC B에서 링크로 들어온다. 이름은 예를 들어 `참여자1`로 한다.
3. PC B: 빈 줄에 낱말 하나(예: `참여자메모`)를 치고, 커서를 그 낱말 끝에 둔 채 **입력 → 메모 넣기**를 누른다.
4. 오른쪽 메모 칸의 작성자 칸에 다른 이름을 지워 쓰려고 해 보고, 메모 내용을 적고 [반영]한다.

기대 결과:
- 작성자 칸에 `참여자1`이 이미 들어 있고 고칠 수 없다(읽기 전용).
- PC A의 오른쪽 메모 칸에도 그 메모가 작성자 `참여자1`로 보인다.

다르면 보낼 것: 작성자 칸에 보인 이름, 고칠 수 있었는지, PC A에 보인 작성자.

### 2. 호스트 메모 이름은 한 번만 묻고 기억 (PC A)

할 일:
1. PC A: 다른 줄에 낱말 하나(예: `호스트메모`)를 치고 커서를 낱말 끝에 둔 채 **입력 → 메모 넣기**.
2. 작성자 칸이 비어 있고 "메모에 쓸 이름 (한 번 입력하면 기억합니다)"가 보이면, 메모에 쓸 이름(예: 본인 이름)과 내용을 적고 [반영]한다.
3. 다른 낱말에 메모를 하나 더 넣어 본다.
4. 프로그램을 끝낸다(**저장하지 않고 종료**도 된다). 다시 켜서 공동편집을 시작하고 메모를 하나 넣어 본다.
5. 아래 명령을 붙여 넣는다.

```powershell
Remove-Module PSReadLine -ErrorAction SilentlyContinue
Get-ChildItem $env:APPDATA -Directory -Filter 'rhwp*' | ForEach-Object { $p = Join-Path $_.FullName 'profile.json'; if (Test-Path -LiteralPath $p) { $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json; '{0} | name={1} | memoName={2} | modified={3}' -f $_.Name, $j.name, $j.memoName, (Get-Item -LiteralPath $p).LastWriteTime } else { '{0} | no profile.json' -f $_.Name } }
```

기대 결과:
- 2단계에서만 이름을 묻는다. 3·4단계에서는 작성자 칸에 2단계의 이름이 읽기 전용으로 들어 있다.
- 명령 출력: `rhwp 공동편집 | name=호스트 | memoName=<2단계의 이름> | modified=…` (name은 바꾸었으면 바꾼 이름)

다르면 보낼 것: 몇 단계에서 이름을 다시 물었는지, 명령 출력 전체.

### 3. 댓글·편집·지우기가 모두에게 같게, 편집기가 멈추지 않음 (PC A + PC B)

할 일(1·2의 메모를 그대로 쓴다):
1. PC B: 오른쪽 메모 칸에서 호스트 메모 카드의 **[댓글]** → 내용을 적고 [반영].
2. PC A: 호스트 메모 카드의 **[편집]** → 내용을 고치고 [반영].
3. PC B: 자기 메모 낱말 바로 뒤에 커서를 두고 **입력 → 메모 넣기** → 내용을 적고 [반영] → 안내를 읽고 Esc → 그 자리에서 글자 몇 개를 친다.
4. PC B: 자기 메모 카드를 오른쪽 단추로 눌러 **메모 지우기** → [확인].

기대 결과:
- 1·2·4가 상대 PC 화면에도 곧바로 같게 보인다(댓글은 "댓글 1개"로, 고친 내용, 지운 메모가 사라짐).
- 3: "선택한 범위에 이미 메모가 있습니다."가 뜨고, 그 뒤 친 글자가 PC A에도 들어간다.
- 어느 단계에서도 "편집 상태를 확인할 수 없습니다. 문서를 다시 열어 주세요."가 뜨지 않는다.

다르면 보낼 것: 몇 단계인지, 뜬 안내 문구 그대로, 그 뒤 글자가 들어가는지(PC A·B 각각).
