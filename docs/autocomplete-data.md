# 자동완성 학습 기록: 스키마와 내보내기 (C단계)

중계 서버가 `--train-db`로 쌓는 학습 기록(`docs/autocomplete.md` 10·11절)을 읽고, 모델 학습용 JSONL로 바꾸는 방법이다. 학습과 배포 절차는 [자동완성-모델-학습.md](자동완성-모델-학습.md)에 있다.

> **이 파일과 내보낸 JSONL에는 문서 글이 들어 있다.** 커서 앞뒤 글(최대 700자, 0.9.3까지의 기록은 2,600자), 추천 글, 사용자가 대신 쓴 글이다. 학습 기록 파일과 같은 곳에만 두고, 다 쓰면 지운다. DRM 문서와 호스트가 기록을 끈 세션은 처음부터 기록되지 않는다.

## 1. 파일

- 위치: 중계 서버 `--train-db <파일>`(exe 폴더 기준 상대 경로) 또는 `rhwp-cowork.json`의 `trainDb`.
- SQLite(WAL 모드)다. 중계 서버가 도는 동안에는 `<파일>`, `<파일>-wal`, `<파일>-shm` 세 개가 함께 있다.
- **다른 PC로 옮길 때**: 중계 서버를 잠깐 멈추고 옮기거나(멈추면 `-wal`이 본 파일에 합쳐짐), 세 파일을 함께 옮긴다. 하나만 옮기면 최근 몇 초에서 몇 분 치가 빠질 수 있다.
- 다른 프로그램은 **읽기 전용**으로 열고 **`v_events` 뷰**의 열 이름만 믿는다(표 `events`는 바뀔 수 있다).
- 보관: `--train-retention-days`(기본 180일)가 지난 줄과, `--train-max-mb`(기본 2048MB)를 넘을 때의 오래된 줄은 중계 서버가 지운다. 오래 모으려면 주기적으로 복사해 둔다.

## 2. `v_events` 열 (스키마 3, 0.8.4부터)

추천 상자가 한 번 보였다가 닫힐 때마다 한 줄이다(모델이 답한 요청만, 단어 사전 추천은 기록하지 않는다).

| 열 | 뜻 |
|---|---|
| `id`, `ts` | 순번, 기록한 때(ms, UTC 기준 Unix 시각) |
| `session`, `user` | 세션마다 새로 만드는 무작위 꼬리표, 세션 안 사용자의 해시 꼬리표. 이름·주소는 없다 |
| `model` | 답한 모델 이름(vLLM이 돌려준 이름, LoRA면 그 이름) |
| `prompt_version` | 프롬프트 판(`PROMPT_VERSION`). 내보낼 때 이 판으로 프롬프트를 다시 만든다 |
| `prefix`, `suffix` | 커서 앞 글(최대 500자, 0.9.3까지 2,000자), 뒤 글(최대 200자, 0.9.3까지 600자). 요청 때 모델에 보낸 그대로 |
| `raw` | 보인 추천을 만든 모델 출력 원문(정리 전) |
| `shown` | 사용자가 본(고른) 추천 글. 정리 후이고, 다 오기 전에 받으면 앞부분만이다 |
| `outcome` | `accepted`(Tab), `dismissed`(Esc), `ignored`(다른 키·클릭·이동), `expired`(볼 수 없었음) |
| `kept`, `undone` | 받은 경우: 지켜본 끝(최대 10초)에 그 글이 그대로 있었는가(1/0), 되돌려 없어졌는가(1/0) |
| `typed_match` | 받지 않은 경우: 직접 친 글이 추천들 중 하나와 앞에서 몇 자 같았는가 |
| `followup` | 받지 않은 경우: 그 자리에 대신 쓴 글(최대 120자) |
| `first_ms`, `total_ms`, `finish` | 첫 글자까지와 끝까지의 지연(ms), 모델의 끝난 까닭(`stop`, `length`) |
| `candidates` | (0.8.3) 함께 보인 추천들, JSON 배열, 위부터. 하나만 보였으면 비어 있다 |
| `rank` | (0.8.3) 고른 것의 순번(0이 맨 위). 하나만 보였으면 비어 있다 |
| `scores` | (0.8.4) `candidates`와 같은 순서의 점수, JSON 배열. 항목마다 `k`(`m` 모델 표본, `v` 짧은 변형), `s`(같은 첫 어절로 시작한 표본 수), `p`(토큰 확률의 기하 평균), `q`(가장 낮은 토큰 확률), `f`(끝난 까닭). `p`와 `q`는 `--vllm-logprobs on`일 때만 있다 |
| `samples` | (0.8.4) 그 요청에서 모델이 낸 표본 수 |

- `meta` 표의 `schema`가 판이다(지금 3).
- 옛 파일은 새 중계 서버가 열 때 열을 더한다. 스키마 1에는 0.8.3이 `candidates`, `rank`를, 스키마 2에는 0.8.4가 `scores`, `samples`를 더한다. 내보내기 스크립트는 모든 판을 읽는다.
- 0.8.4부터 `candidates`는 하나만 보였을 때도 남고, 단어 사전 줄은 들어가지 않는다.

## 3. 기록을 신호로 읽는 규칙

`scripts/export-training.ts`의 `signals()`다.

| 경우 | 판단 |
|---|---|
| `accepted`이고 되돌리지 않았고 `kept`가 0이 아님 | 추천이 **좋음** |
| `accepted`인데 `undone = 1` (Ctrl+Z) | 추천이 **나쁨** |
| `accepted`인데 `kept = 0`, `undone = 0` (받고 나서 고침) | 신호 없음 |
| 받지 않았는데 `followup`(정리 후)이 추천으로 시작함 | 손으로 추천대로 침 → **좋음** |
| 받지 않았고 `followup`이 추천과 다름(2자 이상) | **대신 쓴 글**이 있음 |
| `dismissed` (Esc) | 추천이 **나쁨** |
| `ignored` | 약한 신호라 기본으로 쓰지 않음(`--ignored-as-negative`면 나쁨) |
| `expired`, 모르는 `prompt_version` | 쓰지 않음 |

- `followup`은 모델 출력과 같은 정리(`cleanCompletion`: 한 줄, 80자, 앞뒤 글 되풀이 제거)를 거쳐 쓴다.
- 여러 개가 보였으면 `candidates` 중 고른 글과 겹치지 않는(어느 한쪽이 다른 쪽의 앞부분이 아닌) 것들이 "함께 보인 다른 추천"이다.

## 4. 내보내기

Node 24와 이 저장소가 있는 PC에서 돌린다(제품 exe에는 들어 있지 않다).

```
node scripts/export-training.ts <train.sqlite> --format kto|dpo|sft|stats
     [--out <파일.jsonl>]                       (없으면 화면으로)
     [--since YYYY-MM-DD] [--until YYYY-MM-DD]  (그날 포함, 이 PC의 날짜 기준)
     [--model <이름>]
     [--eval-share 0.1 --eval-out <eval.jsonl>]  (세션 단위로 평가용 나누기)
     [--ignored-as-negative] [--unchosen-as-negative]   (kto만)
     [--no-dedupe]
```

- 결과는 TRL 학습기(Unsloth가 쓰는 것)의 **대화형 형식**이다. 프롬프트는 user 턴 하나(Gemma에는 system 역할이 없다), 답은 assistant 턴 하나다.
- 똑같은 줄은 한 번만 쓴다(`--no-dedupe`로 끔). 끝나면 줄 수, 라벨 수, 뺀 줄 수를 stderr에 알린다.
- `--eval-share`는 세션 꼬리표의 해시로 나눈다. 같은 세션은 학습과 평가에 함께 들어가지 않는다.

| `--format` | 한 줄 | 들어가는 것 |
|---|---|---|
| `kto` (권장 시작점) | `{"prompt":[…], "completion":[{"role":"assistant","content":…}], "label":true\|false}` | 좋은 추천은 `true`, 나쁜 추천은 `false`. `--unchosen-as-negative`면 함께 보인 다른 추천도 `false` |
| `dpo` | `{"prompt":[…], "chosen":[…], "rejected":[…]}` | (1) 대신 쓴 글 > 보인 추천, (2) 여러 개 중 고른(좋은) 추천 > 함께 보인 다른 추천 각각 |
| `sft` | `{"messages":[user, assistant]}` | 좋은 추천, 없으면 대신 쓴 글 |
| `stats` | 표(탭 구분), 글 없음 | 모델별 보임, 받음, 남음, 되돌림, Esc, 무시, 손으로 침, 아래 순번 고름, 볼 수 없음, **남음/보임 비율**, 첫 글자 지연 중앙값. 목록이 기록된 줄이 있으면 "받음/보임" 표가 더 나온다: 상자 줄 수별, 위치별(1~5번째), 합의별(같은 첫 어절 표본 수), 확률 구간별(0.2 간격), 종류별(모델과 짧은 변형) |

예:

```
node scripts/export-training.ts train.sqlite --format stats
node scripts/export-training.ts train.sqlite --format kto --since 2027-01-01 \
     --out kto.jsonl --eval-share 0.1 --eval-out kto-eval.jsonl
node scripts/export-training.ts train.sqlite --format dpo --out dpo.jsonl
```

KTO는 좋음/나쁨 한쪽만 있는 신호로 학습하므로 이 기록에 가장 잘 맞는다. DPO는 짝이 있는 줄(대신 쓴 글, 여러 추천 중 고름)만 쓸 수 있어 줄 수가 적다. SFT는 "이렇게 쓰는 것이 맞다"만 배운다.

## 5. 프롬프트 판

- 프롬프트는 `packages/protocol/src/complete.ts`의 `buildCompletionMessages`이고, 판 번호는 `PROMPT_VERSION`이다. 기록마다 판이 남는다.
- 내보낼 때 `promptMessages(판, 문맥)`으로 **기록 당시의 프롬프트를 그대로** 다시 만든다. 그래서 학습 때와 서비스 때의 프롬프트가 같다.
- 프롬프트 문구를 바꿀 때는 `PROMPT_VERSION`을 올리고, 옛 문구는 `promptMessages`에 옛 번호로 남긴다. 그러지 않으면 옛 기록은 "모르는 판"으로 빠진다.

## 6. 시험

`tests/unit/export-training.test.ts`가 다음을 확인한다:
- 신호 판단(받음과 남음, 되돌림, 받은 뒤 고침, Esc, 무시, 손으로 침, 대신 씀, 너무 짧음, 볼 수 없음, 모르는 판)
- 세 형식의 줄 모양
- 겹치는 후보를 빼는 것
- 세션 단위 평가 나누기와 명령줄 검사
- 중계 서버의 `TrainStore`가 쓴 파일로부터의 끝에서 끝 내보내기(걸러내기, 같은 줄 빼기)
- `stats`에 문서 글이 없음
- 스키마 1 파일 읽기

## 7. 품질 기준 정하기와 재생 평가 (0.8.4)

**기준값은 그림자 기간의 기록으로 정한다**(`docs/autocomplete.md` 13절).
- 중계 서버를 `--suggest-*` 없이 1~2주 돌리면, 5개까지 다 보이고 점수만 기록된다.
- 그 뒤 `--format stats`의 합의별·확률 구간별 "받음/보임"을 보고, 받힌 비율이 크게 떨어지는 지점(예: 2~3% 밑)을 4·5번째 자리 기준(`--suggest-min-support`, `--suggest-min-prob`)으로 둔다.
- 저절로 뜨는 상자의 바닥(`--suggest-floor-prob`)은 1번째 자리의 확률 구간을 보고 정한다.

**재생 평가**(`scripts/replay-eval.ts`): 사용자 없이 설정을 비교한다.
- 기록 중 "사용자가 원한 글"이 분명한 줄을 쓴다(남은 추천, 손으로 친 추천, 대신 쓴 글).
- 그 문맥을 모델 서버에 다시 보내 중계 서버와 같은 방법(`StreamSlots`, `pickSuggestions`)으로 고르고, 다음을 센다:
  - 원한 글이 1·3·5위 안에 든 비율(한쪽이 다른 쪽의 앞부분이면 맞음)
  - 첫 어절이 맞은 비율
  - 상자 줄 수 분포, 서로 다른 추천 수
  - 첫 글자와 끝 지연(중앙값, p90)

```
RHWP_VLLM_KEY=... node scripts/replay-eval.ts train.sqlite --vllm-url=https://<모델 서버> [--vllm-model <이름>]
     [--n 8] [--temperature 0.7] [--top-p 0.95] [--min-p 0] [--logprobs on]
     [--min-support 2] [--min-prob 0.3] [--limit 200] [--since YYYY-MM-DD] [--concurrency 2] [--timeout 15]
```

- 키는 환경 변수 `RHWP_VLLM_KEY`로만 받는다.
- 결과는 숫자만 나온다(문서 글, 키 없음).
- 기록된 문맥이 모델 서버로 다시 간다. 그래서 중계 서버가 보내도 되는 곳에서만 돌린다.
- 예: `--n 5`와 `--n 8`과 `--n 10`, `--min-p 0`과 `0.05`, 기준 있음과 없음을 같은 `--limit`로 차례로 돌려 비교한다. `--concurrency`를 높이면 모델 서버 부하도 그만큼 늘어난다.

