#!/usr/bin/env bash
# Slims <root>/.cache in a staged pack or image copy (never a checkout's own .cache), after
# apps/product/runtime/pack.ts `toolchainKept` has cut the toolchain to what runs, so
# only what ships is stripped and signed. Linux's strip is the one of <installs>' toolchain, the
# staged toolchain keeping no programs.
set -euo pipefail
usage="usage: scripts/slim-installs.sh <root> <linux-x64|darwin-arm64|win32-x64> <installs>"
root=${1:?$usage}
system=${2:?$usage}
installs=${3:?$usage}
rm -rf "$root/.cache/build123d/.downloads" "$root/.cache/build123d/.uv" "$root/.cache/orcaslicer/.downloads"
T=$root/.cache/engine/toolchain
case $system in
  win32-x64) ;;
  darwin-arm64)
    stripped=()
    for dir in "$T" "$root/.cache/engine/libraries"; do
      [ ! -d "$dir" ] || stripped+=("$dir")
    done
    # A file strip does not take (a script in bin/, a link) is left as it is.
    if (( ${#stripped[@]} )); then
      find "${stripped[@]}" -type f \( -name '*.dylib' -o -path '*/bin/*' \) -print0 \
        | xargs -0 -n 1 sh -c '/usr/bin/strip -x -S "$0" 2> /dev/null && /usr/bin/codesign --force --sign - "$0" 2> /dev/null || true'
    fi
    app=$root/.cache/orcaslicer/OrcaSlicer.app
    if [ -d "$app" ]; then
      bin=$app/Contents/MacOS/OrcaSlicer
      /usr/bin/lipo "$bin" -thin arm64 -output "$bin.arm64"
      mv "$bin.arm64" "$bin"
      find "$app/Contents/Resources" -mindepth 1 -maxdepth 1 ! -name profiles ! -name flush -exec rm -rf {} +
      # The profiles setup:orca names beside the app (scripts/orcaslicer/setup.sh PROFILES), each its presets alone.
      for p in "$app/Contents/Resources/profiles"/*; do
        [ -e "$root/.cache/orcaslicer/resources/profiles/$(basename "$p")" ] || rm -rf "$p"
      done
      find "$app/Contents/Resources/profiles" -type f ! -name '*.json' -delete
      /usr/bin/codesign --force --sign - "$app" 2> /dev/null
    fi
    ;;
  linux-x64)
    strip=$installs/engine/toolchain/bin/x86_64-conda-linux-gnu-strip
    [ -x "$strip" ] || { echo "$installs/engine/toolchain is no toolchain of engine/linux-64.lock"; exit 1; }
    # The sanitizers' runtimes are shared libraries the toolchain list's lib/*.so keeps, and nothing the pack runs loads them.
    rm -rf "$T"/lib/libasan.* "$T"/lib/libtsan.* "$T"/lib/libhwasan.* "$T"/lib/liblsan.* "$T"/lib/libubsan.*
    stripped=()
    for dir in "$T" "$root/.cache/engine/libraries" "$root/.cache/orcaslicer"; do
      [ ! -d "$dir" ] || stripped+=("$dir")
    done
    # A file strip does not take (a script in bin/) is left as it is.
    if (( ${#stripped[@]} )); then
      find "${stripped[@]}" -type f \( -name '*.so' -o -name '*.so.*' -o -path '*/bin/*' \) -print0 \
        | xargs -0 -r "$strip" --strip-unneeded 2>/dev/null || true
    fi
    ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
