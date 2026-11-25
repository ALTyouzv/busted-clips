#!/usr/bin/env bash
# Runs the whole Busted app (Electron) on a virtual screen with a fake screen
# source: records, saves a clip, makes a share copy, opens every page, and
# takes screenshots. Fails if the app logs an error.
# Needs: xvfb-run, ffmpeg, and Electron 33 (set ELECTRON=/path/to/electron).
set -e
cd "$(dirname "$0")"
ELECTRON=${ELECTRON:-$(command -v electron || true)}
[ -x "$ELECTRON" ] || { echo "skip: set ELECTRON=/path/to/electron to run the app self-test"; exit 0; }
W=$(mktemp -d); mkdir -p "$W/home/.config" "$W/home/Videos/Busted" "$W/out"
echo 'XDG_VIDEOS_DIR="$HOME/Videos"' > "$W/home/.config/user-dirs.dirs"
# one clip with 4 sound tracks so the editor has something to show
ffmpeg -loglevel error -f lavfi -i "testsrc2=size=1280x720:rate=30:d=6" $(for f in 220 440 660; do echo -f lavfi -i sine=f=$f:d=6; done) \
  -filter_complex "[1:a][2:a][3:a]amix=inputs=3[m]" -map 0:v -map "[m]" -map 1:a -map 2:a -map 3:a -c:v libx264 -pix_fmt yuv420p -c:a aac \
  -metadata:s:a:0 handler_name=Everything -metadata:s:a:1 handler_name=Game -metadata:s:a:2 "handler_name=Me (mic)" -metadata:s:a:3 handler_name=Discord \
  "$W/home/Videos/Busted/Busted_2026-01-01_12-00-00.mp4"
HOME="$W/home" XDG_CONFIG_HOME="$W/home/.config" BUSTED_TEST_SOURCE="testsrc2=size=1280x720:rate=60,format=yuv420p,realtime" \
  BUSTED_SELFTEST=6 BUSTED_FFMPEG=ffmpeg BUSTED_TEST_GAME=Valorant \
  timeout 240 xvfb-run -a -s "-screen 0 1920x1800x24" "$ELECTRON" --no-sandbox ../app > "$W/out/run.log" 2>&1 || true
LOG=$(ls "$W"/home/.config/*/busted.log | head -1)
cp "$W"/home/.config/*/selftest-*.png "$W/out/" 2>/dev/null || true
echo "screenshots: $W/out"
grep -q "selftest done" "$LOG" || { echo "FAIL: self-test did not finish"; tail -20 "$LOG"; exit 1; }
if grep -E "failed|is not defined|TypeError|ReferenceError" "$LOG"; then echo "FAIL: errors in the app log"; exit 1; fi
if grep -E "Uncaught|TypeError|ReferenceError" "$W/out/run.log"; then echo "FAIL: errors in the pages"; exit 1; fi
echo "App self-test passed."
