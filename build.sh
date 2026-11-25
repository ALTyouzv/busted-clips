#!/usr/bin/env bash
# Builds Busted for Windows from Linux or macOS (or Git Bash on Windows).
# Needs: Go 1.24.7+, curl, unzip, sha256sum, and zip (or Python 3). Output: dist/Busted-Setup-<version>.exe
# Go can also be a portable copy in .cache/go (no install needed).
set -euo pipefail
cd "$(dirname "$0")"

VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' app/package.json)
# Pinned Electron and its checksum (from Electron's SHASUMS256.txt, checked into this file so a
# swapped download or cache can't get in). To change it, set both ELECTRON and ELECTRON_SHA256.
# 45.4.1 was checked to run under Smart App Control (2026-11-23).
ELECTRON=${ELECTRON:-45.4.1}
ELECTRON_SHA256=${ELECTRON_SHA256:-2ba6223afa9121f42831fefe92c434334907540165294fc56697449d12e7cfe9}
# Pinned FFmpeg and its checksum. To change it, set both FFMPEG_URL and FFMPEG_SHA256.
# This is the exact build Busted has shipped since 1.1 (BtbN master N-128142,
# 2026-10-28), so the tests and real capture/NVENC use have all been with it. BtbN removes old dated
# builds after a while: keep .cache/ffmpeg-*.zip, or pick a new build and re-test.
FFMPEG_URL=${FFMPEG_URL:-https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-28-19-47/ffmpeg-N-128142-g28fda48e0b-win64-gpl.zip}
FFMPEG_SHA256=${FFMPEG_SHA256:-3b8088e8f0c6eb9cfc32fb7eddecd8ee8cb5657bc93bce876dc5c7a1580af736}
FFMPEG_KEY=$(printf '%s' "$FFMPEG_URL" | sha256sum | cut -c1-12)
DL=.cache
DIST=dist
mkdir -p "$DL" "$DIST"
# Portable Go in .cache/go, if Go isn't installed.
if ! command -v go >/dev/null && [ -x "$DL/go/bin/go.exe" ]; then export PATH="$(pwd)/$DL/go/bin:$PATH"; fi
command -v go >/dev/null || { echo "Go is needed (install it, or unpack a Go zip into $DL/go)"; exit 1; }
# zipit <level> <out.zip> <paths...>: zip from the current folder (Python if zip is missing).
zipit() {
  local lvl=$1 out=$2; shift 2
  if command -v zip >/dev/null; then zip -qr "-$lvl" "$out" "$@"; return; fi
  local py=""
  for c in python3 python py; do
    if command -v "$c" >/dev/null && "$c" -c 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)' 2>/dev/null; then py=$c; break; fi
  done
  [ -n "$py" ] || { echo "Needs zip or Python 3 to make the zip files"; exit 1; }
  "$py" - "$lvl" "$out" "$@" <<'PY'
import os, sys, zipfile
lvl, out, paths = int(sys.argv[1]), sys.argv[2], sys.argv[3:]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=lvl) as z:
    for top in paths:
        for root, dirs, files in os.walk(top):
            dirs.sort()
            for f in sorted(files):
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, '.').replace(os.sep, '/'))
PY
}

echo "== Busted $VERSION =="

# 1. Downloads (cached)
# Cached by version, so changing ELECTRON / FFMPEG_URL really downloads the new one.
fetch() { # url file sha256: download, check the checksum, then move into place
  if [ ! -s "$2" ]; then
    curl -fsSL --retry 3 -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet - || { echo "Checksum mismatch for $2 (deleted, run again)"; rm -f "$2"; exit 1; }
}
EZIP="$DL/electron-v$ELECTRON-win32-x64.zip"; FZIP="$DL/ffmpeg-$FFMPEG_KEY.zip"
fetch "https://github.com/electron/electron/releases/download/v$ELECTRON/electron-v$ELECTRON-win32-x64.zip" "$EZIP" "$ELECTRON_SHA256"
fetch "$FFMPEG_URL" "$FZIP" "$FFMPEG_SHA256"
# go-winres is always rebuilt from its pinned version (Go checks the module sums), never
# taken from the cache as it is: a changed cached copy would run during the build.
rm -f "$DL/go-winres" "$DL/go-winres.exe"
if true; then
  ( cd "$DL" && rm -rf wr && mkdir wr && cd wr && printf 'module wr\ngo 1.22\nrequire github.com/tc-hib/go-winres v0.3.3\nreplace golang.org/x/image => github.com/golang/image v0.24.0\n' > go.mod \
    && GOFLAGS=-mod=mod go build -o ../go-winres github.com/tc-hib/go-winres )
fi
WINRES="$(pwd)/$DL/go-winres"

# 2. Windows programs written in Go: sound helper, uninstaller
export GOOS=windows GOARCH=amd64 CGO_ENABLED=0
# AUDIO_EXE=/path/busted-audio.exe ships that helper instead of a fresh build (Smart App Control
# can block a newly built, unsigned helper on some PCs). Its sha256 goes into
# the release notes. The fresh build has the owner-only pipe security; an older helper does not.
if [ -n "${AUDIO_EXE:-}" ]; then cp "$AUDIO_EXE" "$DL/busted-audio.exe"; echo "sound helper: using $AUDIO_EXE"
else ( cd audio && go build -ldflags "-s -w -H windowsgui" -o ../$DL/busted-audio.exe . ); fi
( cd installer/uninstall && "$WINRES" simply --icon ../../app/assets/icon.png --manifest gui --product-name Busted --file-description "Remove Busted" --product-version "$VERSION" --file-version "$VERSION" --arch amd64 \
  && cd .. && go build -ldflags "-s -w -H windowsgui" -o ../$DL/uninstall.exe ./uninstall )

# 3. Put the app folder together
STAGE="$DL/stage/Busted"
rm -rf "$DL/stage" && mkdir -p "$STAGE"
unzip -q "$EZIP" -d "$STAGE"
mv "$STAGE/electron.exe" "$STAGE/Busted.exe"
rm -f "$STAGE/resources/default_app.asar"
# Busted.exe stays Electron's own electron.exe, untouched (only renamed). Changing its icon or
# version makes it a file Windows has never seen, and Smart App Control then blocks it. The window
# and the shortcuts show Busted's icon from app/assets/icon.ico instead.
mkdir -p "$STAGE/resources/app" "$STAGE/resources/ffmpeg" "$STAGE/resources/audio"
cp -r app/* "$STAGE/resources/app/"
cp res/README-portable.txt "$STAGE/README.txt"
unzip -qjo "$FZIP" "*/bin/ffmpeg.exe" "*/LICENSE*" -d "$STAGE/resources/ffmpeg/"
cp "$DL/busted-audio.exe" "$STAGE/resources/audio/"
cp "$DL/uninstall.exe" "$STAGE/"
cp LICENSE "$STAGE/LICENSE-Busted.txt" 2>/dev/null || true

# 4. Pack it into the installer
rm -f installer/setup/payload.zip
( cd "$STAGE" && zipit 6 ../../../installer/setup/payload.zip . )
( cd installer/setup && "$WINRES" simply --icon ../../app/assets/icon.png --manifest gui --product-name Busted --file-description "Busted setup" --product-version "$VERSION" --file-version "$VERSION" --arch amd64 \
  && cd .. && go build -ldflags "-s -w -H windowsgui -X main.version=$VERSION" -o "../$DIST/Busted-Setup-$VERSION.exe" ./setup )
rm -f installer/setup/payload.zip

# Also a portable zip (no install needed)
( cd "$DL/stage" && rm -f "../../$DIST/Busted-$VERSION-portable.zip" && zipit 9 "../../$DIST/Busted-$VERSION-portable.zip" Busted )
# What went into this release, so it can be checked later.
{
  echo "Busted $VERSION built $(date -u +%Y-%m-%dT%H:%MZ)"
  echo "Electron $ELECTRON"; echo "FFmpeg $FFMPEG_URL"; "$(command -v go)" version
  ( cd "$DIST" && sha256sum "Busted-Setup-$VERSION.exe" "Busted-$VERSION-portable.zip" )
  sha256sum "$EZIP" "$FZIP" "$DL/busted-audio.exe"
  if [ -n "${AUDIO_EXE:-}" ]; then echo "sound helper taken from $AUDIO_EXE (not rebuilt)"; fi
} > "$DIST/Busted-$VERSION-release.txt"
ls -la "$DIST"
