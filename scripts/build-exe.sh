#!/usr/bin/env bash
# Build the single portable Windows exe (packages/desktop/release/rhwp-cowork-<version>.exe) on Linux.
#   scripts/build-exe.sh            release: takes the release WASM of this rhwp and patch set from .cache/wasm
#                                   (scripts/build-wasm.sh builds and keeps it) and stops when there is none
#   scripts/build-exe.sh --dev      test build: version "<next>-dev-build<YYYYMMDDHHMMSS>" (scripts/dev-version.mjs), with whatever
#                                   vendor/rhwp/pkg holds (also the quick WASM, scripts/build-wasm.sh --quick)
#   scripts/build-exe.sh [--dev] [--relay-default <host[:port]>] [--manifest-url <https://...>]
#                                   override this build's organisation defaults ('' = none); the defaults
#                                   live in site-defaults.json (scripts/site-defaults.mjs, docs/윈도우-빌드.md)
# Steps: editor bundle -> desktop bundle (+ trust server default) -> hash list of the served files ->
# electron-builder (portable, x64) inside the electronuserland/builder:wine image, with our launcher
# packages/desktop/nsis/portable.nsi mounted over electron-builder's template -> trust server file
# release/<version>.json (with the exe hash) and the relay launcher rhwp-cowork-relay.bat -> checks inside the packaged
# Electron and of the launcher under wine -> one exe per build (user decision 2026-12-23): electron-builder's
# rhwp-cowork.exe becomes rhwp-cowork-<version>.exe and older exes in release/ are deleted (the .bat starts the newest
# rhwp*.exe next to it). A failed check leaves rhwp-cowork.exe and the older exes as they are.
# Needs Docker and Node 24 (npm install done).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"

dev=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dev) dev=1 ;;
    --manifest-url) [ $# -ge 2 ] || { echo "--manifest-url needs a value" >&2; exit 2; }; export RHWP_MANIFEST_URL="$2"; shift ;;
    --relay-default) [ $# -ge 2 ] || { echo "--relay-default needs a value" >&2; exit 2; }; export RHWP_RELAY_DEFAULT="$2"; shift ;;
    *) echo "usage: $0 [--dev] [--relay-default <host[:port]>] [--manifest-url <url>]" >&2; exit 2 ;;
  esac
  shift
done

builder_args=""
if [ "$dev" = 1 ]; then
  version="$(node scripts/dev-version.mjs)"
  builder_args="-c.extraMetadata.version=$version"
  echo "development build: version $version"
else
  version="$(node -p "require('./packages/desktop/package.json').version")"
fi

if [ "$dev" = 1 ]; then
  if [ ! -f vendor/rhwp/pkg/rhwp_bg.wasm ]; then
    echo "vendor/rhwp/pkg is missing: run scripts/build-wasm.sh --quick (or without --quick) first" >&2
    exit 1
  fi
  node scripts/wasm-cache.mjs status
else
  # a release exe carries upstream's release WASM of this rhwp and patch set only
  rc=0
  node scripts/wasm-cache.mjs restore release || rc=$?
  if [ "$rc" = 3 ]; then
    echo "a release exe needs the release WASM: run scripts/build-wasm.sh first (about 30 min), or build a test exe with --dev" >&2
    exit 1
  fi
  [ "$rc" = 0 ] || exit "$rc"
fi

# only with updateKeys in site-defaults.json: a release that cannot be signed stops here, not after the build
node scripts/update-key.mjs check --app "$version"

node scripts/build-client.mjs
node scripts/build-desktop.mjs
node scripts/build-manifest.mjs --app "$version"

# 7z level 5 instead of 9: half the time for +1.2 % size (2026-12-19, 380 MB app: 57 s / 140.9 MB against 110 s / 139.2 MB)
docker run --rm \
  -e ELECTRON_BUILDER_COMPRESSION_LEVEL=5 \
  -e ELECTRON_CACHE=/cache/electron \
  -e ELECTRON_BUILDER_CACHE=/cache/electron-builder \
  -v "$repo":/project \
  -v rhwp-cowork-builder-cache:/cache \
  -v "$repo/packages/desktop/nsis/portable.nsi":/project/node_modules/app-builder-lib/templates/nsis/portable.nsi:ro \
  -w /project/packages/desktop \
  electronuserland/builder:wine \
  bash -ec "node /project/node_modules/electron-builder/cli.js --win portable --x64 --config electron-builder.yml --publish never $builder_args; chown -R $(id -u):$(id -g) release"

rel=packages/desktop/release
ls -l "$rel/rhwp-cowork.exe"
cp packages/desktop/relay/rhwp-cowork-relay.bat packages/desktop/relay/run_config.ini.example "$rel/"
node scripts/build-manifest.mjs --app "$version" --exe "$rel/rhwp-cowork.exe"
node scripts/site-defaults.mjs
# the host runs in Electron's Node (BoringSSL): check the encrypted WebSocket there, not only in plain Node
scripts/electron-crypto-check.sh
# the launcher keeps the app and checks it before every start: check that under wine too
scripts/portable-cache-check.sh "$rel/rhwp-cowork.exe"

# one exe per build, named after its version (user decision 2026-12-23); the hash in <version>.json is of these bytes
exe="rhwp-cowork-$version.exe"
mv -f "$rel/rhwp-cowork.exe" "$rel/$exe"
find "$rel" -maxdepth 1 -type f -iname 'rhwp*.exe' ! -name "$exe" -printf 'removed older exe: %f\n' -delete
echo "exe: $rel/$exe ($(stat -c %s "$rel/$exe") B)"
echo "give $rel/$version.json to the administrator to take in and upload to the trust server"
