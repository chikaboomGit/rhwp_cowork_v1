#!/usr/bin/env bash
# Build the single portable Windows exe (packages/desktop/release/rhwp-cowork.exe) on Linux.
#   scripts/build-exe.sh            (expects vendor/rhwp/pkg from the WASM build)
# Steps: editor bundle -> desktop bundle -> electron-builder (portable, x64) inside
# the electronuserland/builder:wine image. Needs Docker and Node 24 (npm install done).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"

if [ ! -f vendor/rhwp/pkg/rhwp_bg.wasm ]; then
  echo "vendor/rhwp/pkg is missing: build the WASM package first (see CLAUDE.md)" >&2
  exit 1
fi

node scripts/build-client.mjs
node scripts/build-desktop.mjs

docker run --rm \
  -e ELECTRON_CACHE=/cache/electron \
  -e ELECTRON_BUILDER_CACHE=/cache/electron-builder \
  -v "$repo":/project \
  -v rhwp-cowork-builder-cache:/cache \
  -w /project/packages/desktop \
  electronuserland/builder:wine \
  bash -ec "node /project/node_modules/electron-builder/cli.js --win portable --x64 --config electron-builder.yml --publish never; chown -R $(id -u):$(id -g) release"

ls -l packages/desktop/release/*.exe
# the host runs in Electron's Node (BoringSSL): check the encrypted WebSocket there, not only in plain Node
scripts/electron-crypto-check.sh
