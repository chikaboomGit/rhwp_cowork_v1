#!/usr/bin/env bash
# Check out the pinned upstream rhwp into vendor/rhwp without the multi-GB
# history and sample corpus (blob-less partial clone + sparse checkout).
#
#   scripts/fetch-rhwp.sh          # build set: everything except samples/test corpora and other app shells
#   scripts/fetch-rhwp.sh --studio # minimal set for reading/building the web editor only
#
# The pinned version lives in vendor/rhwp.lock. vendor/rhwp is git-ignored.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
lock="$root/vendor/rhwp.lock"
dest="$root/vendor/rhwp"
mode="${1:-build}"

url="$(sed -n 's/^url=//p' "$lock")"
tag="$(sed -n 's/^tag=//p' "$lock")"
commit="$(sed -n 's/^commit=//p' "$lock")"

if [ ! -d "$dest/.git" ]; then
  git clone --filter=blob:none --no-checkout --depth 1 --branch "$tag" "$url" "$dest"
fi

cd "$dest"
case "$mode" in
  --studio)
    # assets/fonts: rhwp-studio/public/fonts is a symlink to it (offline fonts)
    git sparse-checkout set --cone rhwp-studio src npm/editor npm/hwpctrl-ocx rhwp-shared vendor/npm assets/fonts assets/font-rules
    ;;
  build|--build)
    # Heavy folders not needed to build the WASM package and rhwp-studio.
    # If the WASM build complains about a missing path, remove it from this list.
    git sparse-checkout set --no-cone '/*' \
      '!/samples/' '!/pdf/' '!/gym/' '!/fuzz/' '!/saved/*.hwpx' \
      '!/rhwp-chrome/' '!/rhwp-firefox/' '!/rhwp-safari/' '!/rhwp-ios/' '!/rhwp-vscode/' \
      '!/rhwp-desk/' '!/apps/' '!/mydocs/' '/mydocs/manual/' '/mydocs/tech/agent_roadmap/'
    ;;
  *)
    echo "usage: $0 [--studio|--build]" >&2
    exit 2
    ;;
esac

git checkout -q "$commit"
actual="$(git rev-parse HEAD)"
if [ "$actual" != "$commit" ]; then
  echo "error: vendor/rhwp is at $actual, expected $commit" >&2
  exit 1
fi
# Minimal rhwp-cowork patches (patches/*.patch, see CLAUDE.md), applied once.
for patch in "$root"/patches/*.patch; do
  [ -e "$patch" ] || continue
  if git apply --reverse --check "$patch" 2>/dev/null; then
    echo "patch already applied: $(basename "$patch")"
  else
    git apply "$patch"
    echo "patch applied: $(basename "$patch")"
  fi
done
echo "vendor/rhwp at $tag ($commit), mode $mode"
du -sh "$dest" 2>/dev/null || true
