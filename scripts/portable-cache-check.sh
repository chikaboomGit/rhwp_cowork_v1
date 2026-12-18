#!/usr/bin/env bash
# Check the portable launcher (packages/desktop/nsis/portable.nsi) under wine: the first start unpacks the app into
# %LOCALAPPDATA%\rhwp-cowork\app-<version>-<id> and keeps it, the next start runs it without unpacking, a changed
# or an added file makes it unpack again, and another build's folder is removed.
# Needs: packages/desktop/release/rhwp-cowork.exe and win-unpacked (scripts/build-exe.sh) and Docker
# (electronuserland/builder:wine). The app runs as Node (ELECTRON_RUN_AS_NODE) with a probe that writes its path.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/probe.cjs" <<'EOF'
require('node:fs').writeFileSync(process.argv[2], process.execPath);
EOF
cat > "$work/check.sh" <<'EOF'
set -euo pipefail
fail() { echo "FAIL $*" >&2; exit 1; }
# one start of the launcher; prints the unix path of the folder the app ran from
start() {
  rm -f /w/out.txt
  ELECTRON_RUN_AS_NODE=1 timeout -k 10 300 wine /rel/rhwp-cowork.exe 'Z:\w\probe.cjs' 'Z:\w\out.txt' >/dev/null 2>&1 || true
  [ -s /w/out.txt ] || fail "the app did not start (or wine hung)"
  dirname "$(winepath -u "$(tr -d '\r' < /w/out.txt)")"
}
secs() { awk -v a="$1" -v b="$(date +%s%N)" 'BEGIN { printf "%.1f", (b - a) / 1e9 }'; }
wineboot -i >/dev/null 2>&1 || true

t=$(date +%s%N); app=$(start); first=$(secs "$t")
case "$app" in */rhwp-cowork/app-*) ;; *) fail "the app ran from $app, not from the kept folder";; esac
[ "$(find "$app" -type f | wc -l)" = "$(find /rel/win-unpacked -type f | wc -l)" ] || fail "the kept folder does not hold every file"
page="$app/resources/editor/index.html"
# unpacking gives new files (inode, change time); 7z keeps the modification time
before=$(stat -c "%i %Z" "$page"; stat -c "%i %Z" "$app/rhwp-cowork.exe")

t=$(date +%s%N); again=$(start); next=$(secs "$t")
[ "$again" = "$app" ] || fail "the second start ran from $again"
[ "$(stat -c "%i %Z" "$page"; stat -c "%i %Z" "$app/rhwp-cowork.exe")" = "$before" ] || fail "the second start unpacked again"

printf 'x' >> "$page"
start >/dev/null
cmp -s "$page" /rel/win-unpacked/resources/editor/index.html || fail "a changed file was kept"

touch "$app/version.dll"
start >/dev/null
[ ! -e "$app/version.dll" ] || fail "an added file was kept"

other="$(dirname "$app")/app-0.0.0-old"
mkdir -p "$other/resources"
touch "$other/rhwp-cowork.exe" "$other/resources/app.asar"
start >/dev/null
[ ! -e "$other" ] || fail "another build's folder was not removed"

echo "OK portable launcher keeps the app and checks it (first start ${first} s, next ${next} s under wine); a changed and an added file were unpacked again, another build's folder was removed"
EOF
docker run --rm --network none -e WINEDEBUG=-all \
  -v "$repo/packages/desktop/release":/rel:ro -v "$work":/w \
  electronuserland/builder:wine bash /w/check.sh 2>&1 | tail -n 1 | tee "$work/result"
grep -q '^OK' "$work/result"
