#!/usr/bin/env bash
# Check the portable launcher (packages/desktop/nsis/portable.nsi) under wine: the first start unpacks the app into
# %LOCALAPPDATA%\rhwp-cowork\app (the same folder for every version) and keeps it, the next start runs it without
# unpacking, a changed or an added file makes it unpack again, another build's app-* folder is removed, a version still
# running from the folder makes this one run from a folder of its own (and take the folder back later), and after an
# update (--after-update) it waits for the old version to close, and two starts at once take turns.
#   scripts/portable-cache-check.sh [<exe>]   default: packages/desktop/release/rhwp-cowork.exe (build-exe.sh runs it
#                                             before renaming it), afterwards e.g. release/rhwp-cowork-<version>.exe
# Needs the exe, packages/desktop/release/win-unpacked (scripts/build-exe.sh) and Docker
# (electronuserland/builder:wine). The app runs as Node (ELECTRON_RUN_AS_NODE) with a probe that writes its path.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
exe="$(realpath "${1:-$repo/packages/desktop/release/rhwp-cowork.exe}")"
[ -f "$exe" ] || { echo "portable-cache-check: no $exe (pass the built exe)" >&2; exit 2; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/probe.cjs" <<'EOF'
require('node:fs').writeFileSync(process.argv[2], process.execPath);
EOF
cat > "$work/hold.cjs" <<'EOF'
setTimeout(() => {}, Number(process.argv[2]));
EOF
cat > "$work/check.sh" <<'EOF'
set -euo pipefail
fail() { echo "FAIL $*" >&2; exit 1; }
# one start of the launcher (more arguments go to the app); prints the unix path of the folder the app ran from
start() {
  rm -f /w/out.txt
  ELECTRON_RUN_AS_NODE=1 timeout -k 10 300 wine /launcher/rhwp-cowork.exe 'Z:\w\probe.cjs' 'Z:\w\out.txt' "$@" >/dev/null 2>&1 || true
  [ -s /w/out.txt ] || fail "the app did not start (or wine hung)"
  dirname "$(winepath -u "$(tr -d '\r' < /w/out.txt)")"
}
secs() { awk -v a="$1" -v b="$(date +%s%N)" 'BEGIN { printf "%.1f", (b - a) / 1e9 }'; }
# a program that runs from the kept folder for $1 ms (another version still open); its pid in $holder
hold() {
  ELECTRON_RUN_AS_NODE=1 wine "$app/rhwp-cowork.exe" 'Z:\w\hold.cjs' "$1" >/dev/null 2>&1 &
  holder=$!
  sleep 6
}
same() { cmp -s "$page" /rel/win-unpacked/resources/editor/index.html; }
wineboot -i >/dev/null 2>&1 || true

t=$(date +%s%N); app=$(start); first=$(secs "$t")
case "$app" in */rhwp-cowork/app) ;; *) fail "the app ran from $app, not from the kept folder";; esac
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

# another version still runs from the folder (here: a changed file and a program from it): this build runs from a
# folder of its own, and takes the folder back once nothing runs from it
printf 'x' >> "$page"
hold 25000
t=$(date +%s%N); own=$(start); busy=$(secs "$t")
case "$own" in */rhwp-cowork/app-*) ;; *) fail "with the folder in use the app ran from $own";; esac
same && fail "the folder in use was unpacked again"
wait "$holder" || true
back=$(start)
[ "$back" = "$app" ] || fail "the folder was not taken back, the app ran from $back"
[ ! -e "$own" ] || fail "the build's own folder was not removed"
same || fail "the folder was not unpacked again"

# right after an update the old version is still closing: the launcher waits for it and keeps the folder
printf 'x' >> "$page"
hold 15000
t=$(date +%s%N); upd=$(start --after-update 1); waited=$(secs "$t")
[ "$upd" = "$app" ] || fail "after an update the app ran from $upd"
same || fail "after an update the folder was not unpacked again"
wait "$holder" || true

# two starts at once on a folder that must be unpacked again (a second double-click): both run, the folder is whole
printf 'x' >> "$page"
rm -f /w/a.txt /w/b.txt
t=$(date +%s%N)
for n in a b; do
  ELECTRON_RUN_AS_NODE=1 timeout -k 10 300 wine /launcher/rhwp-cowork.exe 'Z:\w\probe.cjs' "Z:\\w\\$n.txt" >/dev/null 2>&1 &
done
wait
twice=$(secs "$t")
[ -s /w/a.txt ] && [ -s /w/b.txt ] || fail "two starts at once: one did not run"
same || fail "two starts at once left a changed file"
[ "$(find "$app" -type f | wc -l)" = "$(find /rel/win-unpacked -type f | wc -l)" ] || fail "two starts at once left a broken folder"

echo "OK portable launcher keeps the app in one folder for every version and checks it (first start ${first} s, next ${next} s under wine); a changed and an added file were unpacked again, another build's folder was removed; a version still running from it made this one run from its own folder (${busy} s) and take the folder back later; after an update it waited for the old version (${waited} s); two starts at once both ran (${twice} s)"
EOF
docker run --rm --network none -e WINEDEBUG=-all \
  -v "$repo/packages/desktop/release":/rel:ro -v "$exe":/launcher/rhwp-cowork.exe:ro -v "$work":/w \
  electronuserland/builder:wine bash /w/check.sh 2>&1 | tail -n 1 | tee "$work/result"
grep -q '^OK' "$work/result"
