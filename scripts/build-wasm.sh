#!/usr/bin/env bash
# Build the rhwp WASM package (vendor/rhwp/pkg) with upstream's Docker setup, or take it from .cache/wasm when this
# rhwp commit and patch set were built before (scripts/wasm-cache.mjs); a new build is kept there.
#   scripts/build-wasm.sh           upstream's release profile (LTO, 1 codegen unit; 32 min on an 8-thread PC)
#   scripts/build-wasm.sh --quick   no LTO, 8 codegen units: test exes only (build-exe.sh --dev); takes a kept
#                                   release build when there is one
# To build again although a build is kept, delete its folder under .cache/wasm.
# Needs Docker and Node 24; vendor/rhwp from scripts/fetch-rhwp.sh.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"

profile=release
case "${1:-}" in
  "") ;;
  --quick) profile=quick ;;
  *) echo "usage: $0 [--quick]" >&2; exit 2 ;;
esac

rc=0
node scripts/wasm-cache.mjs restore "$profile" || rc=$?
[ "$rc" = 0 ] && exit 0
[ "$rc" = 3 ] || exit "$rc"

quick=()
if [ "$profile" = quick ]; then
  quick=(-e CARGO_PROFILE_RELEASE_LTO=off -e CARGO_PROFILE_RELEASE_CODEGEN_UNITS=8)
  echo "building the quick WASM (no LTO): test builds only"
else
  echo "building the release WASM (upstream profile): about half an hour"
fi
cd vendor/rhwp
[ -f .env.docker ] || cp .env.docker.example .env.docker
docker compose --env-file .env.docker run --rm "${quick[@]}" wasm
cd "$repo"
node scripts/wasm-cache.mjs save "$profile"
