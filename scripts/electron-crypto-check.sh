#!/usr/bin/env bash
# Check the encrypted WebSocket inside the packaged app's Electron (BoringSSL), not plain Node.
# Needs: packages/desktop/release/win-unpacked (scripts/build-exe.sh) and Docker (electronuserland/builder:wine).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
"$repo/node_modules/esbuild/bin/esbuild" "$repo/scripts/electron-crypto-check.ts" --bundle --platform=node --format=cjs \
  --outfile="$work/check.cjs" --log-level=warning
# wine sometimes hangs without using any CPU (seen once, 2026-12-15: 20 minutes, then a rerun passed at once):
# each try is limited to 5 minutes inside the container (the container ends with it) and a hang is tried once more.
result='FAIL no result'
for try in 1 2; do
  rm -f "$work/result.txt"
  docker run --rm --network none -e ELECTRON_RUN_AS_NODE=1 -e WINEDEBUG=-all \
    -v "$repo/packages/desktop/release/win-unpacked":/app:ro -v "$work":/w \
    electronuserland/builder:wine bash -c 'timeout -k 10 300 wine /app/rhwp-cowork.exe "Z:\\w\\check.cjs" "Z:\\w\\result.txt" >/dev/null 2>&1 || true'
  result="$(cat "$work/result.txt" 2>/dev/null || echo 'FAIL no result (timed out or did not start)')"
  [[ "$result" == "FAIL no result"* && $try == 1 ]] || break
  echo "electron-crypto-check: no result, trying once more" >&2
done
echo "$result"
[[ "$result" == OK* ]]
