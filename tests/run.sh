#!/usr/bin/env bash
# Runs Busted's automatic checks (Linux/macOS/Git Bash; needs node, go, ffmpeg).
# The Windows-only parts (screen capture, WASAPI, Discord drag) still need a real PC.
set -e
cd "$(dirname "$0")"
echo "== sound helper (go test)"; ( cd ../audio && go test ./... )
for f in ../app/*.js; do node --check "$f"; done
echo "== editor engine"; node editor.test.js
echo "== recorder"; node recorder.test.js
bash app-selftest.sh
echo "All checks passed."
