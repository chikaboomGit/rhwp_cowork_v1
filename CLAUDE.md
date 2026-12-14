# rhwp-cowork

LAN real-time co-editing utility for HWP/HWPX on top of upstream rhwp (Rust + WASM editor).
The approved design is in `docs/plan.md`; rhwp internals found in Phase 0 are in `docs/rhwp-internals.md`.
Unfinished work agreed in conversation (pending releases, plans waiting for input) is in `docs/남은-일.md`: start there.

## Rules
- NEVER modify upstream rhwp under `vendor/rhwp/`. It is a pinned, git-ignored checkout (`vendor/rhwp.lock`, `scripts/fetch-rhwp.sh`).
  If runtime wrapping cannot reach something, add a minimal patch under `patches/` applied at build time, document it, and ask the user first.
  `scripts/fetch-rhwp.sh` / `.ps1` apply `patches/*.patch` (skipped when already applied). Current patches:
  `0001-typed-figure-space-is-fixed-width-blank.patch` (typed U+2007 = Hangul fixed-width blank, HWP code 31, 0.25em;
  upstream marks it literal; contradicts upstream test `issue_7881 ... literal_space_origin_survives_scalar_edits_split_and_merge`).
  After an rhwp upgrade, re-check each patch still applies and is still needed.
- All access to rhwp-studio internals goes through `packages/client/src/rhwp-adapter.ts` (single place to re-check on rhwp upgrades).
- `packages/protocol` is pure TypeScript shared by server and client: no DOM, no Node APIs, no rhwp imports.
  Use only erasable TS syntax (no enums, namespaces or parameter properties) so Node runs it directly.
- Target runtime: Windows 10 LTSC 2019/2021 (offline, standard user, no Edge/WebView2 on 2019). No external CDN or network access at runtime.
- Never write session authorship/highlights into the HWP file; they live in the authorship layer only.
- The WebSocket is encrypted end to end on the LAN (`docs/lan-encryption.md`): the session key travels only in the link
  fragment `#k=` (invite key per link, a separate host key), hello/hello + sealed `{"t":"auth"}` before `hub.attach`, then
  ChaCha20-Poly1305 frames. Layout lives in `packages/protocol/src/secure.ts`; the cipher is `@noble/ciphers` 2.5.0 on both
  sides (Electron's Node uses BoringSSL: `node:crypto` has no `chacha20-poly1305` there, which broke 0.7.0), HKDF is
  `node:crypto` on the server and `@noble/hashes` in the editor (no `crypto.subtle` on plain http). Unit tests and e2e run
  the host in plain Node, so `scripts/electron-crypto-check.sh` (run by `build-exe.sh`) checks it inside the packaged Electron. Never send the key to the server or log it,
  and keep `#k=` intact wherever links are built or parsed (`http.ts`, `join.js`, `links.ts`).
- The original document is never overwritten by default (`<name>_공동편집.hwpx`, confirmed versions under `확인본/`).
  Saved files are always HWPX (`SAVE_FORMAT`, user decision 2026-12-14): "저장" and confirmed versions ask an editor for an
  HWPX snapshot, while the session base (compaction, newcomers) stays in the original's format.
  "빈 문서로 시작" (`--new`, `startHost({ blank })`) starts from `vendor/rhwp/saved/blank2010.hwp` and saves to the `.hwpx`
  chosen at the start (`SessionMeta.workFile`).
- Files next to the document are written only on request and are Hangul files: "저장" (`DocStore.saveWork`, share panel,
  host Ctrl+S, "저장하고 종료") and confirmed copies. DRM agents may encrypt them; they are opened again through the Hangul
  import. No JSON intermediate files are written any more (0.4.x ones still open, `saved-file.ts`). Autosave goes only to the
  session directory, which never holds raw HWP/HWPX (base64). "저장하지 않고 종료" (`hub.end({ save: false })`) deletes the session.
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

## Layout
- `packages/protocol/` — paragraph addresses, structure deltas, transform, locks, authorship layer, sequencer, client sync.
- `packages/server/` — HTTP/WebSocket hub (runs inside Electron main; also standalone Node for dev/tests).
- `packages/client/` — Vite entry that wraps rhwp-studio: `main.ts` (wiring), `capture.ts` + `op-catalog.ts` (recording edits),
  `remote-apply.ts` (in-place replay, undo policy), `gates.ts` (lock acquisition before edits), `session.ts` (WebSocket/ClientSync),
  `overlays.ts` (lock bars, author highlights), `share-panel.ts`, `hwp-keymap.ts`.
- `packages/join-page/` — ES5 join page (must render in IE11).
- `packages/desktop/` — Electron shell (host/participant modes, start screen, tray, `rhwp-cowork://`, installed fonts `fonts.ts`,
  Hangul import `hangul-import.ts`), bundled with esbuild
  (`scripts/build-desktop.mjs`) and packaged as a portable exe: on Linux `scripts/build-exe.sh` (Docker `electronuserland/builder:wine`),
  on Windows `scripts/build-exe.ps1` (native, no Docker; Korean guide `docs/윈도우-빌드.md`).
- `tests/unit/` — `node --test`; `tests/unit/sim.test.ts` is the randomised convergence simulation.
- `tests/e2e/coedit.e2e.ts` — real browsers against a real host: `node tests/e2e/coedit.e2e.ts [--headful] [--blank]` (needs the client build;
  Chrome from `$CHROME` or `.tools/browsers/chrome-headless-shell`; puppeteer-core from rhwp-studio's node_modules). Run it after
  any change to capture, catalog, gates, remote apply or the adapter; failures leave screenshots and print each client's state.
- `docs/사용설명서.md` — Korean end-user manual; keep it in sync with UI texts and behaviour.

## Commands
- Node 24+ is required. Unit tests: `npm test` (runs `node --test "tests/unit/**/*.test.ts"`).
- Fetch upstream: `scripts/fetch-rhwp.sh` (build set) or `scripts/fetch-rhwp.sh --studio` (editor sources only).
  Windows: `powershell -ExecutionPolicy Bypass -File scripts\fetch-rhwp.ps1 [-Studio]`.
- Windows exe without Docker: `powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 [-Wasm [-DevWasm]]`
  (needs Node 24, and for `-Wasm` rustup + `wasm-pack@0.15.0`; uses upstream's `scripts\wasm-pack-locked.ps1`).
  Keep the `.ps1` files ASCII only (Windows PowerShell 5.1 reads BOM-less scripts in the system code page) and pass
  native arguments without double quotes (5.1 strips them).
- WASM build with Docker (Linux), from `vendor/rhwp`: `cp .env.docker.example .env.docker && docker compose --env-file .env.docker run --rm wasm`.
  Upstream's release profile (LTO, 1 codegen unit) takes hours; for development add
  `-e CARGO_PROFILE_RELEASE_LTO=off -e CARGO_PROFILE_RELEASE_CODEGEN_UNITS=8` to `run`. Release packages use the upstream profile.
- Studio build flags for offline use: `RHWP_DISABLE_EXTERNAL_WEBFONTS=1 RHWP_WITHOUT_AI=1`.
- Editor (client) build: `npm run build:client` → `packages/client/dist` (uses rhwp-studio's own Vite/tsc; runs `npm ci` there once).
  Type-check: `npm run typecheck:client` (needs `vendor/rhwp/pkg`).
- New HwpDocument methods after an rhwp upgrade: classify them in `packages/client/src/op-catalog.ts` (unknown mutations fall back to
  class C, i.e. a document lock, and log `[cowork] uncatalogued mutation` once).
- Dev host: `npm run host -- <doc.hwp>` (serves `packages/client/dist`, prints host and invite URLs).
- A local Node 24 may live in the git-ignored `.tools/node/bin` (survives reboots, unlike temp dirs).
