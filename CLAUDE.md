# rhwp-cowork

LAN real-time co-editing utility for HWP/HWPX on top of upstream rhwp (Rust + WASM editor).
The approved design is in `docs/plan.md`; rhwp internals found in Phase 0 are in `docs/rhwp-internals.md`.
Unfinished work agreed in conversation (pending releases, plans waiting for input) is in `docs/남은-일.md`: start there.

## Rules
- NEVER modify upstream rhwp under `vendor/rhwp/`. It is a pinned, git-ignored checkout (`vendor/rhwp.lock`, `scripts/fetch-rhwp.sh`).
  If runtime wrapping cannot reach something, add a minimal patch under `patches/` applied at build time, document it, and ask the user first.
  `scripts/fetch-rhwp.sh` / `.ps1` apply `patches/*.patch` (skipped when already applied). Current patches:
  `0001-typed-figure-space-is-fixed-width-blank.patch` (typed U+2007 = Hangul fixed-width blank, HWP code 31, 0.25em;
  upstream marks it literal; contradicts upstream test `issue_7881 ... literal_space_origin_survives_scalar_edits_split_and_merge`);
  `0002-substitute-fonts-for-missing-faces.patch` (bundled substitutes the user chose on 2026-12-15 for faces missing on the PC:
  HY울릉도M → Cafe24 Ssurround, HY헤드라인M → NanumGothic ExtraBold, 휴먼명조 → RHWP Public Batang, 맑은 고딕 → Noto Sans KR,
  한컴 윤고딕 240 → Pretendard Medium; edits the generated `webfont-supply.ts`, so regenerate-and-reapply on upgrades; installed
  faces still win); `0003-click-here-field-in-numbered-paragraphs.patch` (user decision 2026-12-22: 누름틀 into paragraphs
  with 새 번호 지정, a plain 8-unit slot no longer refused by `raw_slot_gaps`, which hyperlinks and memos share, and, for field
  insertion only, with 자동 번호, whose placeholder space counts as its slot; refused right after a number; Rust tests
  `cowork0003_tests` in `field_query.rs`, docs/rhwp-internals.md 12-5). After an rhwp upgrade, re-check each patch still
  applies and is still needed.
- All access to rhwp-studio internals goes through `packages/client/src/rhwp-adapter.ts` (single place to re-check on rhwp upgrades).
- `packages/protocol` is pure TypeScript shared by server and client: no DOM, no Node APIs, no rhwp imports.
  Use only erasable TS syntax (no enums, namespaces or parameter properties) so Node runs it directly.
- Target runtime: Windows 10 LTSC 2019/2021 (offline, standard user, no Edge/WebView2 on 2019). No external CDN or network access at runtime.
- The desktop app starts Chromium with `--disable-renderer-accessibility` in every mode (the institution's security agent
  conflicts with renderer accessibility and slows everything down, user report 2026-12-15); `rendererAccessibility: true` in
  `rhwp-cowork.json` keeps it for screen readers. Browser participants need the same flag on their Chrome/Edge shortcut (manual ch.3).
- Never write session authorship/highlights into the HWP file; they live in the authorship layer only.
- The WebSocket is encrypted end to end on the LAN (`docs/lan-encryption.md`): the session key travels only in the link
  fragment `#k=` (invite key per link, a separate host key), hello/hello + sealed `{"t":"auth"}` before `hub.attach`, then
  ChaCha20-Poly1305 frames. Layout lives in `packages/protocol/src/secure.ts`; the cipher is `@noble/ciphers` 2.5.0 on both
  sides (Electron's Node uses BoringSSL: `node:crypto` has no `chacha20-poly1305` there, which broke 0.7.0), HKDF is
  `node:crypto` on the server and `@noble/hashes` in the editor (no `crypto.subtle` on plain http). Unit tests and e2e run
  the host in plain Node, so `scripts/electron-crypto-check.sh` (run by `build-exe.sh`) checks it inside the packaged Electron. Never send the key to the server or log it,
  and keep `#k=` intact wherever links are built or parsed (`http.ts`, `join.js`, `links.ts`).
- Organisation defaults live in `site-defaults.json` at the repository root (`relayDefault`, `manifestUrl`, `manifestAllowHttp`, `updateKeys`),
  read by `scripts/site-defaults.mjs` and baked in by `build-desktop.mjs` (`__RHWP_TRUST__`, `__RHWP_RELAY_DEFAULT__`); env
  `RHWP_RELAY_DEFAULT` / `RHWP_MANIFEST_URL` (build-exe `--relay-default` / `--manifest-url`, `-RelayDefault` / `-ManifestUrl`)
  override them for one build. Do not hard-code these values elsewhere.
- The original document is never overwritten by default (`<name>_공동편집.hwpx`, confirmed versions under `확인본/`).
  Saved files are always HWPX (`SAVE_FORMAT`, user decision 2026-12-14): "저장" and confirmed versions ask an editor for an
  HWPX snapshot, while the session base (compaction, newcomers) stays in the original's format.
  "빈 문서로 시작" (`--new`, `startHost({ blank })`) starts from `vendor/rhwp/saved/blank2010.hwp` and saves to the `.hwpx`
  chosen at the start (`SessionMeta.workFile`).
- Files next to the document are written only on request and are Hangul files: "저장" (`DocStore.saveWork`, share panel,
  host Ctrl+S, "저장하고 종료") and confirmed copies. DRM agents may encrypt them; they are opened again through the Hangul
  import. No JSON intermediate files are written any more (0.4.x ones still open, `saved-file.ts`). Autosave goes only to the
  session directory, which never holds raw HWP/HWPX (base64). "저장하지 않고 종료" (`hub.end({ save: false })`) deletes the session.
- Forms (양식, 0.9.5, user decisions 2026-12-22, `packages/server/src/forms.ts`): the start screen has four modes (빈 문서,
  양식, 이전 작업한 파일 = 문서 열기 + recent/recover, 협업 URL). The editor has a top-level 양식 menu (`addTopMenu`, built
  before the studio boots: [필드 입력] = rhwp's `insert:field`, [양식으로 저장…] = `form-dialog.ts`). Named fields
  `<kind>[:<format>]` (오늘, 이번주, 다음주, 지난주, 주차, 이번달, 작성자; `field-format.ts`, drop-downs `field-picker.ts`
  in 필드 입력 / 누름틀 고치기 / 표/셀 속성) are filled once when a session starts from a form (`SessionMeta.form`,
  "양식 채우기" `form-fill.ts`, admin `form/filled`; one snapshot edit `cowork:fill-fields`, `setFieldValueByName` class C,
  first field of each name). Only the host saves a form (hidden for participants; admin `form`), from `Hub.exportHwpx()`, into `<exe dir>/forms/<name>.json` (format
  `rhwp-cowork-form` v1: HWPX base64 + size + SHA-256): the one JSON file written on purpose, unencrypted, so never for DRM
  sessions (`formsDir` not passed). Starting from a form works like "빈 문서로 시작" with the form's bytes. The relay offers
  its exe folder's `forms` to `--allow-hosts` only (`/relay/forms[/<id>]`, checked and rebuilt by `encodeForm`), download only.
- Editing never stops for good (user report 2026-12-30, 0.9.6; docs/rhwp-internals.md 12-6). Alone (one connected person): no region /
  range / document lock is asked for, the hub accepts class C without one (`mayEditAll`, 10 s grace after someone joins).
  Every `lock` request is answered (`id`), ends after 10 s in the editor and is dropped with the connection or a resync
  (`ClientSync.control(send, drop)`); all locks but the document lock expire when idle, and an editor nobody touched for that long asks for none (`Gates.lastInput`; every remote edit draws the caret again). Longest hold: a paragraph / table
  somebody waits for (a refused `para` request stays as a want) changes hands after `maxHoldMs` (3 min; `rhwp-cowork.json`
  `maxHoldMinutes`, 0 = no limit): `{t:'yield'}` to the holder, who sends their typing and unlocks; taken after `yieldMs`
  (5 s) otherwise (`settleWants`). Nobody waiting: no limit. rhwp-studio blocks all editing after a failed edit it cannot
  prove intact (`blockedSession`, `core/command-error.ts`): `installEditRecovery` (adapter) lifts that when nothing had changed
  or its snapshot took it back, else `session.reload()` loads the document again and puts the caret back. A refused undo
  keeps its history entry. New operations made of class C calls belong in `DOC_SNAPSHOTS` / `DOC_COMMANDS` / `HF_DOC_COMMANDS`
  (`gates.ts`); one that is missing is refused once and run again with the document lock (`retryRefused`).
  Batches that only keep or drop the engine's own notes (`changesNothing`, `ops.ts`: active field, snapshots, fragments)
  are never refused by a lock and do not empty anybody's undo history (docs/rhwp-internals.md 12-10). A caret that moved
  while someone else had the document lock asks for its paragraph once that ends (`Gates.missed`).
- Shortcuts and dialog keys (user report 2026-12-30): shortcuts the Korean IME hides (key "Process", or a syllable being
  composed) are sent again as ordinary keys after the syllable is committed (`shortcut-keys.ts`, `hwp-keymap.ts`); `format:*`
  shortcuts also work in headers, footers, footnotes and F5 cell blocks. Hangul's keys rhwp has a command but no key for go into
  `HANCOM_FORMAT_KEYS` (`shortcut-keys.ts`, put into rhwp's own `defaultShortcuts` by `addShortcuts`; Alt+Shift+B / I / U / P / S,
  Ctrl+Shift+C / R / T, user report 2026-12-31); letters for a block of cells (H W L C B F P, as in Hangul) into `CELL_BLOCK_KEYS` (`hwp-keymap.ts`). In a dialog a letter works without Alt where no
  text can be typed, digits on a list or radio button go to its number field, and a dialog that opens takes the focus
  (`installDialogFocus`; 문자표 keeps it in the document on purpose); Tab goes round its fields and buttons (rhwp dropped it on a button). Line spacing in points is pt x 200 in the document
  (`LINE_SPACING_RAW_PER_PT`; rhwp's 문단 모양 wrote x 100), Alt+Shift+Z / A step it by 1 pt, percentages by 10 %.
- Tables (user reports 2026-12-30/31, docs/rhwp-internals.md 12-7 to 12-9, 12-11, 12-12): sizes by the mouse (lines between cells, the eight
  handles of a selected table, a press on any outer edge selects it) are worked out from what is drawn, not from what the
  cells store (`table-size.ts`); the operation names its table for the region lock (`operationTable`). Copied tables and
  cell blocks travel as Hangul's clipboard model plus our notes (`table-clip.ts`, `data-rhwp-model` / `data-rhwp-cells`
  comments beside the HTML): pasted in the body by the engine, built again cell by cell inside cells, always one snapshot
  op in a batch. Shape ids in the notes count only in the same loaded document (`docName`). Objects left out are named in a
  message, never dropped silently. Colours and lines over several cells ("하나의 셀처럼 적용", cell zones) are kept by the table,
  not its cells: `tableZones` finds them with a call the engine always refuses before changing anything, `putZones` puts them
  back; cells pasted onto others also give them colour, lines and margins (`pastedLook`; user report 2026-12-31). A command given while the lock of a just selected object is still asked for waits for
  the answer (`Gates.early`). Author highlights of a table that take over 30 ms to measure are drawn by cells.
  셀 높이 / 너비를 같게 (H / W with a block of cells, `installEqualCells`): the engine divides tables of the body and numbers
  the cells anew; tables inside a cell get whole rows / columns of one size (`equalTracks`). A call whose result depends on
  what this PC draws carries it (`WireCall.expect`, `drawnOutcome`): a PC that gets something else loads the document
  again, and the hub takes a new base at once instead of having it replayed.
  셀 테두리/배경 (L C B F; user report 2026-12-31): the 테두리 tab is ours (`border-dialog.ts`, `installCellBorderDialog`), as in
  Hangul: outside and inside lines of the block apart, only pressed directions and used tabs are applied (rhwp gave every
  cell the lines, fill and diagonals of the first). Lines of a zone hide those of its cells, so a zone gives up a side that
  would hide a new line (`planLines`, `cell-borders.ts`). Several commands, one undo step (`TableBorderCommand`).
  표/셀 속성 (P; user request 2026-12-31, `installCellPropsDialog`): rhwp's dialog, for all cells of the block and only the
  items changed in it (a new item of its 셀 tab must be added to `fieldsOf`); 셀 크기 goes to whole rows and columns
  (`setCellSize`), as in Hangul.
- Presenter mode (0.9.5, user decisions 2026-12-22, `presenter.ts`): a button above the [공동편집] chip. Anyone takes the
  presenter role (`present`), pressing again or leaving ends it (`hub.setPresenter`); the presenter's screen centre goes out
  as a `ViewSpot` (page index + position in the page at zoom 1; `viewSpot`/`scrollForSpot` in the adapter), at most every
  120 ms (hub drops < 40 ms), to everyone else, who glide it to their centre (300 ms ease-out, a jump first when farther
  than two screens; user request: smooth, need not be instant) and keep their own zoom; attendees scroll freely until the next move (their own scrolling ends a running glide). Nothing is stored; newcomers get the presenter and the last spot after their welcome.
- 편집 용지 per section (user decision 2026-12-23, `installPageSetupScope` in the adapter): F7 opens the caret's section (rhwp's
  `file:page-setup` always opened section 0) and 적용 범위 is 현재 구역 / 문서 전체 / 새 구역으로 (rhwp ignored it). 새 구역으로
  is one snapshot op (one undo step): `splitSection` at the caret, then `setPageDef` of the new section. `setPageDef`,
  `splitSection` and `mergeSection` are class C; when the section count changes, `diffBody` asks `sectionEffects`
  (`capture-rules.ts`) for a `SecDelta` (`{ t: 'sec' }`, `structure.ts`) plus the ctrl deltas of the moved SectionDef/ColumnDef
  controls, so authorship, locks, carets and undo tracking follow the paragraphs into the new section (and back on undo).
  A SecDelta against another SecDelta is a conflict (null); header/footer addresses (`HF_SEC_BASE`/`HF_SEC_STRIDE`, now in
  `para-addr.ts`) move with their section.
- Windows Firewall (user request 2026-12-23, `packages/desktop/src/firewall.ts`): LAN participants connect to the host, so
  `process.execPath` (the unpacked exe that listens, never the portable launcher; a new folder per build) needs an inbound
  allow rule. Every hosting start checks it (PowerShell NetSecurity on the ActiveStore, ASCII script, exe path in an
  environment variable; verdict in TS: ok / blocked / missing / public / unknown for the link address's network and the
  host's TCP port). Not ok: a dialog once per hosting session (missing/public only after a 30 s re-check, Windows' own
  question may be open), the share panel's 같은 망 card keeps a warning (`firewallBox`) and the check runs every minute
  until ok; unknown (rules not readable) shows a grey note only. [허용 설정] runs the fix elevated (UAC through
  ShellExecute runas; the exe path travels inside the encoded command, environment variables do not cross UAC): removes this
  exe's inbound Block rules and `rhwp-cowork` rules of this exe or of vanished paths (any rule of an exe gone from the
  unpack folder or from 0.9.2's `%LOCALAPPDATA%\Temp\rhwp-cowork`), adds `rhwp-cowork` Allow, TCP, for Domain,Private,Public
  (user decision 2026-12-23, replacing "never Public": staff PCs see the LAN as a public network, and a rule without
  Public left Windows asking at every listen and a cancelled question as a block rule reported at every start). [안내 복사] copies the path, port and commands for IT. `--firewall` runs the
  same fix for the user who runs it. `tests/unit/firewall.test.ts` runs the scripts against fake cmdlets (pwsh or Docker).
- DRM-encrypted documents are taken from the Hangul program (`packages/desktop/src/hangul-import.ts`, rules from
  `docs/hwp_lesson_learn/README.md`): open with ShellExecute, attach through the ROT, `GetTextFile("HWP","")`; never COM Open(),
  Save/SaveAs, clipboard or temp document files, never click security dialogs; close only what it opened and left unmodified
  ("unmodified" is read right before `GetTextFile`, which itself marks the document modified; user decision 2026-12-14).
  Single exception: the Fasoo popup `KNOWN_DRM_POPUP` ("보안 정책상 사용할 수 없는 기능입니다"), which the security team and Fasoo
  confirmed to be a DRM bug (2026-12-14), is closed with WM_CLOSE while the import runs (exact phrase only, no buttons;
  setting `dismissDrmPopup`). Do not widen it to other dialogs or shorter phrases without the user's confirmation.
  The PowerShell script stays ASCII (Korean text reaches it through environment variables) and must keep passing
  `tests/unit/hangul-import.test.ts` (fake Hangul, needs pwsh or Docker). It travels in the environment variable
  `RHWP_HANGUL_SCRIPT` (run by a one-line `-EncodedCommand`), since it no longer fits the command line.
- Relay server ("우체부", `docs/relay-server.md`, `rhwp-cowork.exe --relay`, launched by `rhwp-cowork-relay.bat`, which starts
  the newest `rhwp*.exe` in its folder since 0.9.6, so an update needs only the new exe; settings come from `run_config.ini` next to it (user request 2026-12-30:
  `name=value` → `--name=value`, `vllm-key` → env `RHWP_VLLM_KEY`, `manifest-dir` = where the .bat moves `<version>.json`
  files lying next to it; example `relay/run_config.ini.example`, both ASCII + CRLF; `runConfigArguments` mirrors the loop): an allowlist
  gateway, not a byte pipe. It forwards only `relayRoute()` (`packages/protocol/src/relay.ts`): its own hash-checked editor and
  join page, the two join-page JSON calls (answers rebuilt by `checkInviteBody`/`checkJoinBody`, the cookie header built by the
  relay) and `/ws` (hello, then sealed binary frames only). Since 0.9.0 (user decision 2026-12-17) every session shares one
  port (`--port 7800`; `--session-port` splits participants off, an old `--ports A-B` means `--session-port A`,
  `--max-sessions` default 100): the relay gives each host a room (12 hex) and a session's requests live under `/s/<room>/`
  (`roomPath`/`roomBase`; join page, `api/invite`, `api/join`, `edit/` page, `ws`), cookies `Path=/s/<room>/`; the editor's
  and join page's other files stay absolute (`/edit/...`, `/join/...`) and shared. Editor code must build session URLs with
  `roomBase(location.pathname)` (WebSocket, the per-room sessionStorage key) and the join page with its own prefix. Never pass files, headers or executables from a host, never let a
  relayed request reach `/host` or `/api/admin` (the host side calls `CoworkHttp.relayApi`/`attachRelayed`, never 127.0.0.1),
  and keep `#k=` out of the relay. The registration port also serves a download page (`GET /`, `download.html` +
  `download.js` from its own hash list, ES5) and `/relay/app` only to `--allow-clients`/`--allow-hosts` addresses,
  without session or host details. The share panel's relay box is prefilled with `otmgt.fss.or.kr` (`relayDefault`; prefill only, the host presses
  [연결]; [끊기] sticks per PC). Default version policy `same` (only hosts of the relay's version; others are told to update);
  `verified` is not implemented and refused. Direct (P2P) links stay as they are. Session cookies are named `rc_sid_<8 hex>`.
- Entry approval (0.8.5, user decisions 2026-12-16): on by default (`rhwp-cowork.json` `"approveJoins": false`, share panel
  switch per session, `startHost({ approval })`; library default off). A joiner is a pending participant (`auth.ts`
  `approved: false`): after the sealed auth `hub.admit()` holds the connection (`entry` message only, no document, no user
  list, its messages ignored) until the host's `entry/approve` (admin API, host only); `entry/deny`, and `kick` while approval is
  on, ban the name for the session (`denied`, also in the relay's `JOIN_REASONS`); requests end after 10 min (`expired`).
  Approved names cannot change while approval is on (colours can). Keep the waiting state before `hub.attach`.
- Saving and printing are the host's (0.9.3, user decision 2026-12-18): anyone who joined as a participant (admins and
  tablets too) cannot run `file:save` or `HOST_ONLY_COMMANDS` (save-as ×3, print, print-to-pdf, export-html/doc) in
  `main.ts` `beforeCommand`, even after the session ends; the items are hidden through the adapter (`hideCommands`) and
  `html.rc-no-print` blanks the browser's own print. [현재 버전 확인] stays (written on the host). Copy, screenshots and
  developer tools are not blocked (manual ch.3, ch.10).
  The host may let participants save (user decision 2026-12-31): share panel [참여자 저장 허용(이 공동편집)], `guestSave`
  (hub, host only; in the welcome and as a message), off at every start and after a recovery, a second question for DRM
  documents. `GUEST_SAVE_COMMANDS` then write an HWPX copy on the participant's own PC (`saveCopy` in `main.ts`: the browser's
  save dialog where it has one, over the LAN a download); printing, exports and HWP stay the host's. Never on tablets and
  phones, whatever the host allows (`isTablet`, `guest-save.ts`: by name, or any touch screen that is not Windows, since
  iPads and Android tablets ask for the desktop page as a Mac or Linux PC). The state stays when the session ends, not
  after a kick; no copy while the document is being loaded again (`session.fetching`).
- Memo authors (0.9.4, user decision 2026-12-19): memos (new ones, replies) are written under the co-editing name, not
  what rhwp-studio's memo forms ask for. `installMemoAuthor` (adapter) puts the name into `WasmBridge.insertMemo` /
  `insertMemoReply` (so the recorded edit carries it to everyone) and shows it read-only in the memo dialog and the
  margin's inline editor. Participants use their current shared name; the host types a memo name in that field once
  (`memo-author.ts`), kept as `memoName` in `profile.json` (browser: localStorage). Memos are document content and are
  saved in the Hangul file, unlike authorship highlights. Replies, memo texts and removals (`insertMemoReply`,
  `setMemoText`, `removeMemo`) are class B edits of the memo's paragraph; rhwp numbers memos per PC, so a memo id travels
  as `{ $memo: k }` (memo k of `step.addrs[0]`, `memo-ref.ts`): new id-taking memo methods must use addressing `memo`.
  A failed snapshot command's `restoreSnapshot` to the snapshot saved in the same batch runs locally only and drops the
  steps since (`capture.ts`); recorded as class C it stopped the editor (0.9.4, user decision 2026-12-19).
- Autocomplete (`docs/autocomplete.md`, user decisions 2026-12-15): the **relay** exe holds the model server (`--vllm-url`,
  `--vllm-key` or env `RHWP_VLLM_KEY`, never from `rhwp-cowork.json`; `--vllm-model`) and answers hosts over the tunnel
  (`TUN_LLM_*`, `llm-gateway.ts`, Electron `net.fetch`); editors ask their host hub over the encrypted WebSocket
  (`complete`/`completeCancel`, one per user). The relay builds the prompt itself (`complete.ts`): hosts send only
  prefix/suffix within limits. Suggestions (up to 5; ↑/↓ choose, Ctrl+Space asks at once) show in a box under the caret (no ghost text).
  The relay picks them (0.8.4, user decisions 2026-12-16, docs/autocomplete.md 13): vLLM `n` (`--vllm-n`, default 8), three
  stream (`StreamSlots`, the tunnel chunk byte is the slot), `pickSuggestions` ends the list: at least three when there are any
  (count first, then short variants, then the host's dictionary, marked "· 단어"), places 4-5 only over the quality bar
  (`--suggest-min-support`/`--suggest-min-prob`; unset = shadow, scores recorded only), streamed lines never pushed out;
  `--suggest-floor-prob` holds back automatic boxes, never Ctrl+Space (`explicit`). Suggestions are inserted only through
  `insertAtCaret` (the editor's typing path: locks, capture, one undo step), never while the IME composes, after a 400 ms
  pause, and any key cancels the request up to the model. The relay reads this context (not end to end); the tunnel itself
  is encrypted (user decision 2026-12-16, tunnel v2, `tunnel-cipher.ts`: per-connection X25519 + HKDF from `node:crypto`,
  ChaCha20-Poly1305 from `@noble/ciphers` over whole tunnel frames, no pinned relay key), and the model server is reached
  over https (`--vllm-url=https://...`).
  LLM suggestions need consent per session (0.9.3, user decision 2026-12-18, docs/autocomplete.md 14): an editor sends
  `complete.model: true` only after its user accepted the share panel's warning ([LLM 추천 사용(이 공동편집)], off at every
  start and reload); without it the hub never asks the model (dictionary answer, else `model-off`), so nothing is recorded.
  Turned on while recording was off, it goes off again when the host turns recording on.
  The warning (user decision 2026-12-19) says what is sent (`COMPLETE_MAX_PREFIX`/`SUFFIX`, 500/200 since 0.9.4) and that
  every hop is encrypted, ends with "원내 AI 학습에 포함시키길 원하지 않는다면 켜지 마세요.", and says nothing about
  storage, not even on a recording relay (recording shows in the share panel and as "기록 중" in the box); keep the relay's `--vllm-url` on https (or the same PC) for "encrypted" to hold.
  Without a model, the host hub answers from the host PC's word dictionary (`local-suggest.ts`, `lexicon.ts`,
  `userData/autocomplete-local.sqlite` via `node:sqlite`: word and word-sequence counts plus paragraph hashes, no
  sentences; never learns from DRM sessions, `SessionMeta.drm`; `"localSuggest": false` turns it off). Next words are
  scored by stupid backoff with a level for the word's other particle forms (`stemOf`), and each editor puts its own
  document's phrases first (`phrases.ts`; nothing stored or sent, DRM documents too). Measure changes to either with
  `scripts/suggest-eval.ts` (keystroke saving, docs/autocomplete.md 15, user decision 2026-12-19).
  Training record (phase B, `train-store.ts`, `--train-db`, docs/autocomplete.md 10): the one place document text is
  stored on the relay, and only when the relay has `--train-db` AND the host has not turned it off for the session (share panel,
  on by default since user decision 2026-12-16, the host can turn it off; never DRM sessions). The relay writes a row only for its own answered requests whose shown text is a
  prefix of its own `cleanCompletion`; users are per-session hash tags, no names or addresses; logs stay text-free.
  Phase C (`scripts/export-training.ts`, outside the product, `docs/autocomplete-data.md`, `docs/자동완성-모델-학습.md`) turns
  the record into TRL JSONL (kto/dpo/sft) and per-model acceptance (`stats`, text-free); it rebuilds each prompt with
  `promptMessages(prompt_version)`, so when `buildCompletionMessages` changes, raise `PROMPT_VERSION` and keep the old wording there.
  Relay logging: `--relay-log-file`, `--relay-log-level error|info|debug` (not `--log-*`: Chromium switches); never log
  document text, suggestions or keys. Start failures go to relay.log and an error dialog, never a silent exit.
- Windows Electron ends the exe before any JS (exit code 255, no window, no log) when any argument follows a URL-like
  one (`https://h`, `h.corp:8443`): write URL values as `--flag=https://...`, keep a link the last argument when
  spawning the exe (`launchUpdate`), and check new command lines with `electronRefusesArgs` (`relay-config.ts`).
- Portable launcher (user decision 2026-12-19): `packages/desktop/nsis/portable.nsi` replaces electron-builder's
  `templates/nsis/portable.nsi` during the build (bind mount in `build-exe.sh`, copy and restore in `build-exe.ps1`; the path is
  fixed inside app-builder-lib, so the `afterSign` hook `nsis/cache-hashes.cjs` refuses any app-builder-lib but 26.18.0 and
  electron-builder's own template: re-check the template on upgrades). The app is unpacked once into
  `%LOCALAPPDATA%\rhwp-cowork\app`, the same folder for every version (user request 2026-12-23: Windows Firewall allows a
  program by its path, so the allow rule is given once), and kept (not deleted at exit). Every start compares the
  file count and each file's SHA-256 (CNG through the System plugin) with the list the hook bakes in (`cache-hashes.nsh`,
  plus `resources\elevate.exe`, which electron-builder adds after the hook) and unpacks again on any difference (another
  build too), but only once no program runs from the folder (its exe can be deleted; up to 30 s after `--after-update`, else
  3 s); while another version still runs from it, the build uses `app-<version>-<16 hex of APP_64_HASH>` of its own. Other
  `app-*` folders are removed only when their exe can be deleted (not running). Do not make the path depend on the version
  again. Two launchers take turns (mutex `Local\rhwp-cowork-unpack`) and each holds the exe in its folder open until its app ends.
  `scripts/portable-cache-check.sh` (run by `build-exe.sh`) checks this under wine. Chromium locales are cut to `ko` and `en-US` (`electronLanguages`).
- Trust server for hash lists (manifests): `https://otmgt.fss.or.kr/rhwp/manifests/<version>.json` (user decision 2026-12-15;
  default in `site-defaults.json`, baked into the desktop bundle; https only). The build writes `release/<version>.json` (with the
  exe hash) for the administrator to take in and upload. Desktop updates (`updater.ts`) download from the relay, check against the
  trust server's exe hash, save `rhwp-cowork-<version>.exe` next to the exe and offer [새 버전으로 열기]; an unconfirmed exe is
  never kept or started, and the running exe is never replaced.
- Automatic updates (0.9.6, user decision 2026-12-30: fetch by itself, ask before using it, docs/relay-server.md 3.7): the portable
  exe looks at the relay as soon as it starts and every 4 h (`checkAuto`, `watchUpdates`), takes a newer **release** by itself (test builds only
  where a test build runs already, user decision 2026-12-30, or with `"autoUpdate": "test"`), asks right before editing starts (`updateGate`, user decision 2026-12-30: document, blank, form,
  recovery, direct link; once per run, never while somebody edits; the new version opens the same document or link) or on the
  idle start page, and at the next start hands over without a question
  (`handOver`, given up after two starts that never came up; not when the relay went back to an older version). The new version
  repoints this user's shortcuts (`shortcuts.ts`) and offers the old file for the recycle bin. What an
  update rests on (user decision 2026-12-30: no key, the server's certificate): only a hash list the trust server itself
  gave over https at that moment counts (`fromTrust`), when downloading and again before the hand-over at the next start;
  never the list kept on the PC or the `manifests` folder, no automatic updates from an `http://` trust server
  (`updatesByItself`) and none at all with `--ignore-certificate-errors`. Do not loosen that. An Ed25519 signature of
  `<version>.json` is implemented but off (`sig`, `update-signature.ts`, `scripts/update-key.mjs`): it turns on with public keys in
  `updateKeys` (`site-defaults.json`); then every update needs it, a release build stops without the key
  (`~/.rhwp-cowork/update-key.pem`; never commit, print or upload it), and a change of what is signed needs a new version line
  (`rhwp-cowork-manifest-v1`).

## Layout
- `packages/protocol/` — paragraph addresses, structure deltas, transform, locks, authorship layer, sequencer, client sync.
- `packages/server/` — HTTP/WebSocket hub (runs inside Electron main; also standalone Node for dev/tests); relay server
  `relay-server.ts` + host side `relay-client.ts` + `relay-config.ts`, hash lists `asset-manifest.ts`, trust server `manifest-source.ts`,
  model server `llm-gateway.ts`, relay log `log-file.ts`, tunnel encryption `tunnel-cipher.ts`.
- `packages/client/` — Vite entry that wraps rhwp-studio: `main.ts` (wiring), `capture.ts` + `op-catalog.ts` (recording edits),
  `remote-apply.ts` (in-place replay, undo policy), `gates.ts` (lock acquisition before edits), `session.ts` (WebSocket/ClientSync),
  `overlays.ts` (lock bars, author highlights, change strip next to the scroll bar), `share-panel.ts` (one card per section; + `qr-dialog.ts`, invite link QR codes), `form-dialog.ts` (양식 > 양식으로 저장…), `page-margins.ts` (F7 편집 용지 margins around a page preview, as in Hangul; rhwp's own boxes moved, Tab in reading order), `symbol-favorites.ts` (문자표 자주 쓰는 문자: kept per PC in the profile, `favoriteSymbols` in protocol; `profile.json` `symbols`), `zoom-buttons.ts` (zoom − % + left of the chip), `table-size.ts` / `table-clip.ts` (pure: table sizes by the mouse, tables on the clipboard), `border-dialog.ts` / `cell-borders.ts` (테두리 tab of 셀 테두리/배경; pure: which line goes where), `hwp-keymap.ts`, `autocomplete.ts` (suggestion box, Tab/Esc, feedback watch),
  `guest-save.ts` (pure: which devices are tablets, a participant's copy's file name), `format-copy.ts` (Alt+C "모양 복사" dialog; keeps the copied format, InputHandler internals in the adapter).
- `packages/join-page/` — ES5 join page (must render in IE11).
- `packages/desktop/` — Electron shell (host/participant modes, start screen, tray, `rhwp-cowork://`, installed fonts `fonts.ts`,
  Hangul import `hangul-import.ts`, Windows Firewall `firewall.ts`, relay mode `--relay`, updates `updater.ts` + `shortcuts.ts`, `relay/rhwp-cowork-relay.bat`), bundled with esbuild
  (`scripts/build-desktop.mjs`) and packaged as a portable exe: on Linux `scripts/build-exe.sh` (Docker `electronuserland/builder:wine`),
  on Windows `scripts/build-exe.ps1` (native, no Docker; Korean guide `docs/윈도우-빌드.md`).
- `tests/unit/` — `node --test`; `tests/unit/sim.test.ts` is the randomised convergence simulation.
- `tests/e2e/coedit.e2e.ts` — real browsers against a real host: `node tests/e2e/coedit.e2e.ts [--headful] [--blank] [--relay] [--locks] [--tables]` (needs the client build;
  `--locks` runs only the checks of locks, recovery, shortcuts and dialog keys in 20 s, `--tables` those of tables in 15 s; the five runs are independent, start them together;
  Chrome from `$CHROME` or `.tools/browsers/chrome-headless-shell`; puppeteer-core from rhwp-studio's node_modules). Run it after
  any change to capture, catalog, gates, remote apply or the adapter; failures leave screenshots and print each client's state.
- `docs/사용설명서.md` — Korean end-user manual; keep it in sync with UI texts and behaviour.

## Commands
- Node 24+ is required. Unit tests: `npm test` (runs `node --test "tests/unit/**/*.test.ts"`).
- Fetch upstream: `scripts/fetch-rhwp.sh` (build set) or `scripts/fetch-rhwp.sh --studio` (editor sources only).
  Windows: `powershell -ExecutionPolicy Bypass -File scripts\fetch-rhwp.ps1 [-Studio]`.
- Exes built with the quick (no LTO) WASM are test builds and carry the version `<next>-dev-build<YYYYMMDDHHMMSS>` (the build
  PC's local time; user decisions 2026-12-15, 2026-12-23, from 0.9.6): `scripts/build-exe.sh --dev`, `build-exe.ps1 -Dev`
  (implied by `-DevWasm`); `scripts/dev-version.mjs` computes it and electron-builder gets it via `-c.extraMetadata.version`,
  so the `package.json` files keep the release version. Every test build is its own version (its own `release/<version>.json`,
  and the relay's `same` policy needs hosts of that very build); `APP_VERSION_RE`/`compareVersions` (`relay.ts`) order test
  builds of a version by build time, before the release (plain `-dev` of older builds still parses).
- Windows exe without Docker: `powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 [-Wasm [-DevWasm]] [-Dev]`
  (needs Node 24, and for `-Wasm` rustup + `wasm-pack@0.15.0`; uses upstream's `scripts\wasm-pack-locked.ps1`).
  Keep the `.ps1` files ASCII only (Windows PowerShell 5.1 reads BOM-less scripts in the system code page) and pass
  native arguments without double quotes (5.1 strips them).
- WASM build with Docker (Linux): `scripts/build-wasm.sh [--quick]` (upstream's `docker compose ... run --rm wasm`; `--quick` adds
  `CARGO_PROFILE_RELEASE_LTO=off`, `CODEGEN_UNITS=8`). Release packages use upstream's release profile (LTO, 1 codegen unit; 32 min
  on an 8-thread PC, hours on Windows). Every WASM build is kept in the git-ignored `.cache/wasm/<rhwp commit>-<hash of the patches
  outside rhwp-studio/>-<release|quick>/` (`scripts/wasm-cache.mjs`, user decision 2026-12-19) and taken back instead of building
  again (`--quick` and `-DevWasm` take a kept release build); delete that folder to force a rebuild. A release exe (`build-exe.sh`
  without `--dev`, `build-exe.ps1` without `-Dev`) stops unless `vendor/rhwp/pkg` is (or is restored to) the kept release build.
  Both build scripts set 7z level 5 (`ELECTRON_BUILDER_COMPRESSION_LEVEL`; 9 took twice the time for 1.2 % less).
- Studio build flags for offline use: `RHWP_DISABLE_EXTERNAL_WEBFONTS=1 RHWP_WITHOUT_AI=1`.
- Editor (client) build: `npm run build:client` → `packages/client/dist` (uses rhwp-studio's own Vite/tsc; runs `npm ci` there once).
  Type-check: `npm run typecheck:client` (needs `vendor/rhwp/pkg`).
- New HwpDocument methods after an rhwp upgrade: classify them in `packages/client/src/op-catalog.ts` (unknown mutations fall back to
  class C, i.e. a document lock, and log `[cowork] uncatalogued mutation` once).
- Dev host: `npm run host -- <doc.hwp> [--relay 127.0.0.1:7800]` (serves `packages/client/dist`, prints host and invite URLs).
- Dev relay: `npm run relay -- [--port 7800] [--session-port 7801] [--vllm-url=http://h:8000] [--relay-log-level debug]` (serves `packages/client/dist` without a hash list).
- `scripts/build-exe.sh [--dev] [--manifest-url <url>]` also writes `release/<version>.json` and copies `rhwp-cowork-relay.bat` and `run_config.ini.example`;
  `electron-crypto-check.sh` checks direct and relayed encrypted joins inside the packaged Electron. It leaves one exe
  (user decision 2026-12-23): once the checks passed, electron-builder's `rhwp-cowork.exe` becomes `release/rhwp-cowork-<version>.exe`
  and older `rhwp*.exe` in `release/` are deleted (`build-exe.ps1` too; `<version>.json` files stay).
- Training data from a relay's record: `node scripts/export-training.ts <train.sqlite> --format kto|dpo|sft|stats [--out f.jsonl]`
  (read-only; `--since`/`--until`/`--model`, `--eval-share 0.1 --eval-out eval.jsonl`).
- Suggestion settings against recorded contexts: `RHWP_VLLM_KEY=... node scripts/replay-eval.ts <train.sqlite> --vllm-url=<url>
  [--n 8] [--logprobs on] [--min-support 2] [--min-prob 0.3] [--limit 200]` (numbers only; the model server sees the contexts again).
- Word-suggestion check: `node scripts/suggest-eval.ts <folder|files> [--no-phrases] [--no-dictionary]` (.txt one paragraph
  per line, or .hwp/.hwpx; leave one out, numbers only).
- A local Node 24 may live in the git-ignored `.tools/node/bin` (survives reboots, unlike temp dirs).
