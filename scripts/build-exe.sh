#!/usr/bin/env bash
# Build the single portable Windows exe (packages/desktop/release/rhwp-cowork.exe) on Linux.
#   scripts/build-exe.sh            (expects vendor/rhwp/pkg from the WASM build)
#   scripts/build-exe.sh --dev      test build: version "<next>-dev" (scripts/dev-version.mjs). Use it
#                                   whenever vendor/rhwp/pkg comes from the quick (no LTO) WASM build.
#   scripts/build-exe.sh [--dev] [--relay-default <host[:port]>] [--manifest-url <https://...>]
#                                   override this build's organisation defaults ('' = none); the defaults
#                                   live in site-defaults.json (scripts/site-defaults.mjs, docs/윈도우-빌드.md)
# Steps: editor bundle -> desktop bundle (+ trust server default) -> hash list of the served files ->
# electron-builder (portable, x64) inside the electronuserland/builder:wine image, with our launcher
# packages/desktop/nsis/portable.nsi mounted over electron-builder's template -> trust server file
# release/<version>.json (with the exe hash), the relay launcher rhwp-cowork-relay.bat and a copy of the exe
# named after the version (rhwp-cowork-<version>.exe, kept when the next build overwrites rhwp-cowork.exe).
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

if [ ! -f vendor/rhwp/pkg/rhwp_bg.wasm ]; then
  echo "vendor/rhwp/pkg is missing: build the WASM package first (see CLAUDE.md)" >&2
  exit 1
fi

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

ls -l packages/desktop/release/*.exe
cp packages/desktop/relay/rhwp-cowork-relay.bat packages/desktop/release/
node scripts/build-manifest.mjs --app "$version" --exe packages/desktop/release/rhwp-cowork.exe
# same bytes, so the hash in <version>.json holds for the copy too
cp packages/desktop/release/rhwp-cowork.exe "packages/desktop/release/rhwp-cowork-$version.exe"
echo "versioned copy: packages/desktop/release/rhwp-cowork-$version.exe"
node scripts/site-defaults.mjs
echo "give packages/desktop/release/$version.json to the administrator to take in and upload to the trust server"
# the host runs in Electron's Node (BoringSSL): check the encrypted WebSocket there, not only in plain Node
scripts/electron-crypto-check.sh
# the launcher keeps the app and checks it before every start: check that under wine too
scripts/portable-cache-check.sh
