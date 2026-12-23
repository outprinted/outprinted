#!/usr/bin/env bash
# Fetch OrcaSlicer, the slicer the BOM and check_print slice the Bambu 3MF
# with (src/cad/print/slice.ts), into .cache/orcaslicer: its Linux
# AppImage unpacked, so it runs without root and without FUSE, and only what
# its command line needs kept — the binary, its own libraries, the
# profiles of the makers whose printers the app slices for (`PROFILES`) and the
# purges it measured between colors (resources/flush). Linux,
# x86_64 or aarch64, as its release is built; and macOS,
# where its release is one app for both processors, copied whole out of its
# disk image so its signature holds, the binary and those resources
# named where Linux's are (bin/orca-slicer, resources/). For Windows
# x64, fetched on Linux (APP_SYSTEM=win-64) into .cache/win-64/orcaslicer:
# its portable release's program and libraries, which it finds beside it, and
# those resources in resources/, beside the program where
# Windows's OrcaSlicer looks for them; and beside them the program a
# slice runs there, its command line without the release's program's start
# (orca-slicer-cli.c).
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR=.cache/orcaslicer
if [ -n "${APP_SYSTEM:-}" ]; then
  [ "$APP_SYSTEM-$(uname -s)" = win-64-Linux ] || { echo "OrcaSlicer is fetched for win-64 on Linux alone, not for $APP_SYSTEM on $(uname -s)"; exit 1; }
  DIR=.cache/win-64/orcaslicer
fi

source scripts/from-main-checkout.sh
source scripts/setup-helpers.sh
from_main_checkout "$DIR"

# Pinned like build123d: print's .orcaslicer-version names the one release
# every install uses, so dev and CI slice alike. `pnpm bump`
# moves it. Print's first-run step: `pnpm setup:orca`, and `prepare` on
# `pnpm install` in a checkout.
PIN_FILE=scripts/orcaslicer/.orcaslicer-version
VERSION=$(tr -d '[:space:]' < "$PIN_FILE")
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "$PIN_FILE must hold a release like 2.4.2"; exit 1; }

# The makers whose printers the Print tab lists (src/cad/print/printers.ts),
# each by its profiles' folder, and the library of filaments their presets
# name. Each is its presets alone, as JSON: its pictures and bed models are
# its app's window's.
PROFILES=(BBL Prusa Voron Creality Anycubic Elegoo OrcaFilamentLibrary)
resources_kept() {
  local p
  for p in "${PROFILES[@]}"; do [ -d "$DIR/resources/profiles/$p" ] || return 1; done
  [ -d "$DIR/resources/flush" ]
}

# SHA-256 digests of the official OrcaSlicer release binaries pinned by `.orcaslicer-version`.
orca_sha256() {
  case "$VERSION:$1" in
    2.4.2:win-x64) printf '%s\n' feba3009dfb9d268779cca5758a1a5bc3b7d0722bf8fa48d5c57340de975d6be ;;
    2.4.2:mac-universal) printf '%s\n' e15e7bb1b66214ec6e96b169b388004179c4f5f705effcdaf8c80d4992ee0366 ;;
    2.4.2:linux-x86_64) printf '%s\n' d12fb8c8eac1aecd2dfb6377acd48f994f8fa439ed5292fa532dd82880f029fd ;;
    2.4.2:linux-aarch64) printf '%s\n' e1a07275a25f176626c55a5df39e91bc4476d8c28ee4a3192ff758e29dd5c3ba ;;
    *) echo "scripts/orcaslicer/setup.sh has no pinned SHA-256 for OrcaSlicer $VERSION ($1)" >&2; return 1 ;;
  esac
}

if [ "${APP_SYSTEM:-}" = win-64 ]; then
  if [ ! -f "$DIR/orca-slicer.exe" ] || [ "$(cat "$DIR/.orcaslicer-version" 2>/dev/null)" != "$VERSION" ] || ! resources_kept; then
    echo "fetching OrcaSlicer $VERSION for Windows"
    [ ! -d "$DIR" ] || find "$DIR" -mindepth 1 -maxdepth 1 ! -name .downloads -exec rm -rf {} +
    ZIP=$(downloaded "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v$VERSION/OrcaSlicer_Windows_V${VERSION}_x64_portable.zip" "$(orca_sha256 win-x64)" "OrcaSlicer_Windows_V${VERSION}_x64_portable.zip")
    WANTED=("resources/flush/*")
    for p in "${PROFILES[@]}"; do WANTED+=("resources/profiles/$p/*" "resources/profiles/$p.json"); done
    (cd "$DIR" && unzip -qo "$(basename "$(dirname "$ZIP")")/$(basename "$ZIP")" -x 'resources/*' 'include/*' 'lib/cmake/*' && unzip -qo "$(basename "$(dirname "$ZIP")")/$(basename "$ZIP")" "${WANTED[@]}")
    find "$DIR/resources/profiles" -type f ! -name '*.json' -delete
    rm -rf "$DIR/.downloads"
    put "$DIR/.orcaslicer-version" "$VERSION"
  fi
  # Its command line, run without the program's OpenGL check (orca-slicer-cli.c), built with
  # the engine's cross compiler: again when its source changes.
  CLI=scripts/orcaslicer/orca-slicer-cli.c
  BUILT=$(sha256sum "$CLI" | cut -c1-64)
  if [ ! -f "$DIR/orca-slicer-cli.exe" ] || [ "$(cat "$DIR/.cli" 2>/dev/null)" != "$BUILT" ]; then
    CC=.cache/win-64/cross/bin/x86_64-w64-mingw32-clang
    [ -x "$CC" ] || { echo "setup:orca builds OrcaSlicer's command line for win-64 with the engine's cross compiler: run APP_SYSTEM=win-64 pnpm setup:engine first"; exit 1; }
    "$CC" -O2 -municode -static -o "$DIR/orca-slicer-cli.exe.tmp" "$CLI"
    mv "$DIR/orca-slicer-cli.exe.tmp" "$DIR/orca-slicer-cli.exe"
    put "$DIR/.cli" "$BUILT"
  fi
  echo "OrcaSlicer $VERSION for Windows, with the profiles of ${PROFILES[*]}"
  exit 0
fi
if [ "$(uname -s)" = Darwin ]; then
  # The app is copied whole, every maker's profiles in it.
  if [ ! -x "$DIR/bin/orca-slicer" ] || [ "$(cat "$DIR/.orcaslicer-version" 2>/dev/null)" != "$VERSION" ]; then
    echo "fetching OrcaSlicer $VERSION"
    rm -rf "$DIR/OrcaSlicer.app" "$DIR/bin" "$DIR/.orcaslicer-version"
    IMAGE=$(downloaded "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v$VERSION/OrcaSlicer_Mac_universal_V$VERSION.dmg" "$(orca_sha256 mac-universal)" "OrcaSlicer_Mac_universal_V$VERSION.dmg")
    MOUNT=$(mktemp -d "${TMPDIR:-/tmp}/orcaslicer-XXXXXX")
    cleanup_mount() {
      hdiutil detach -quiet "$MOUNT" 2>/dev/null || true
      rmdir "$MOUNT" 2>/dev/null || true
    }
    trap cleanup_mount EXIT
    hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$MOUNT" "$IMAGE"
    ditto "$MOUNT/OrcaSlicer.app" "$DIR/OrcaSlicer.app"
    cleanup_mount
    trap - EXIT
    mkdir -p "$DIR/bin"
    ln -s ../OrcaSlicer.app/Contents/MacOS/OrcaSlicer "$DIR/bin/orca-slicer"
    rm -rf "$DIR/.downloads"
    put "$DIR/.orcaslicer-version" "$VERSION"
  fi
  # Named beside the app, which keeps them whole: what scripts/slim-installs.sh keeps of the app's.
  rm -rf "$DIR/resources"
  mkdir -p "$DIR/resources/profiles"
  ln -s ../OrcaSlicer.app/Contents/Resources/flush "$DIR/resources/flush"
  for p in "${PROFILES[@]}"; do
    ln -s "../../OrcaSlicer.app/Contents/Resources/profiles/$p" "$DIR/resources/profiles/$p"
    ln -s "../../OrcaSlicer.app/Contents/Resources/profiles/$p.json" "$DIR/resources/profiles/$p.json"
  done
  echo "OrcaSlicer $VERSION, with the profiles of ${PROFILES[*]}"
  exit 0
fi
if [ ! -x "$DIR/bin/orca-slicer" ] || [ "$(cat "$DIR/.orcaslicer-version" 2>/dev/null)" != "$VERSION" ] || ! resources_kept; then
  echo "fetching OrcaSlicer $VERSION"
  rm -rf "$DIR/squashfs-root" "$DIR/bin" "$DIR/lib" "$DIR/resources" "$DIR/.orcaslicer-version"
  case $(uname -m) in
    x86_64) ARCH= ; SHA_KEY=linux-x86_64 ;;
    aarch64) ARCH=_aarch64 ; SHA_KEY=linux-aarch64 ;;
    *) echo "OrcaSlicer has no Linux release for $(uname -m)"; exit 1 ;;
  esac
  APPIMAGE=$(downloaded "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v$VERSION/OrcaSlicer_Linux_AppImage_Ubuntu2404${ARCH}_V$VERSION.AppImage" "$(orca_sha256 "$SHA_KEY")" "OrcaSlicer_Linux_AppImage_Ubuntu2404${ARCH}_V$VERSION.AppImage")
  cp "$APPIMAGE" "$DIR/OrcaSlicer.AppImage"
  chmod +x "$DIR/OrcaSlicer.AppImage"
  (cd "$DIR" && ./OrcaSlicer.AppImage --appimage-extract >/dev/null)
  # 380 MB unpacked, nearly all of it the app's window: fonts, pictures,
  # translations, the printers of makers the app does not list. 142 MB stay.
  mv "$DIR/squashfs-root/bin" "$DIR/squashfs-root/lib" "$DIR/"
  mkdir -p "$DIR/resources/profiles"
  mv "$DIR/squashfs-root/resources/flush" "$DIR/resources/"
  for p in "${PROFILES[@]}"; do mv "$DIR/squashfs-root/resources/profiles/$p" "$DIR/squashfs-root/resources/profiles/$p.json" "$DIR/resources/profiles/"; done
  find "$DIR/resources/profiles" -type f ! -name '*.json' -delete
  rm -rf "$DIR/squashfs-root" "$DIR/OrcaSlicer.AppImage" "$DIR/.downloads"
  put "$DIR/.orcaslicer-version" "$VERSION"
fi

# OrcaSlicer is one binary for the app and its command line, linked against
# the app's web view, media and keyring libraries — 420 MB of packages in the
# image — which the command line never calls. It binds a function when it is
# first called, not when it loads, so an empty library of the same name
# stands in for each; GStreamer's one variable it reads at load is defined.
# OpenGL, GLU and the Wayland server go the same way, so every machine slices
# with the same set. Built once, with any C compiler.
STUBS="$DIR/stubs"
STUB_SRC="scripts/orcaslicer/stubs"
STUB_HASH=$(sha256sum "$STUB_SRC/empty.c" "$STUB_SRC/gstreamer.c" | sha256sum | cut -c1-64)
if [ ! -e "$STUBS/.complete" ] || [ "$(cat "$STUBS/.complete" 2>/dev/null)" != "$STUB_HASH" ]; then
  command -v cc >/dev/null || { echo "setup:orca builds stand-ins for libraries OrcaSlicer links but never calls, and needs a C compiler once: sudo apt install gcc"; exit 1; }
  rm -rf "$STUBS.tmp"; mkdir -p "$STUBS.tmp"
  for lib in libwebkit2gtk-4.1.so.0 libjavascriptcoregtk-4.1.so.0 libsoup-3.0.so.0 libsecret-1.so.0 libgstvideo-1.0.so.0 libgstbase-1.0.so.0 libGLU.so.1 libwayland-server.so.0 libOpenGL.so.0; do
    cc -shared -fPIC -o "$STUBS.tmp/$lib" -Wl,-soname,"$lib" "$STUB_SRC/empty.c"
  done
  cc -shared -fPIC -o "$STUBS.tmp/libgstreamer-1.0.so.0" -Wl,-soname,libgstreamer-1.0.so.0 "$STUB_SRC/gstreamer.c"
  printf '%s\n' "$STUB_HASH" > "$STUBS.tmp/.complete"
  rm -rf "$STUBS"; mv "$STUBS.tmp" "$STUBS"
fi

# What it still needs is the system's: GTK 3 and a few X11 and Wayland
# client libraries, which a desktop or WSL install has. Said here, not at the first slice.
MISSING=$(LD_LIBRARY_PATH="$DIR/lib/orca-runtime:$DIR/bin:$STUBS" ldd "$DIR/bin/orca-slicer" | sed -n 's/^[[:space:]]*\([^[:space:]]*\) => not found$/\1/p' | tr '\n' ' ')
if [ -n "$MISSING" ]; then
  echo "OrcaSlicer needs system libraries this machine lacks: $MISSING"
  echo "On Ubuntu 24.04 or Debian 13: sudo apt install libgl1 libegl1 libgtk-3-0t64 libsm6 libice6 libwayland-client0 libwayland-egl1 libwayland-cursor0 libunwind8 libdw1t64 libbsd0"
  exit 1
fi
echo "OrcaSlicer $VERSION, with the profiles of ${PROFILES[*]}"
