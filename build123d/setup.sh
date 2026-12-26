#!/usr/bin/env bash
# build123d's first-run step: installs standalone CPython (build123d/python.pin),
# build123d + bd_warehouse + cadquery-ocp-novtk (build123d/requirements.lock), the
# shipped Liberation fonts (build123d/fonts.pin), and the library_docs index
# (docs.json) into .cache/build123d (or .cache/win-64/build123d when
# APP_SYSTEM=win-64 on linux-64).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/from-main-checkout.sh
source scripts/setup-helpers.sh

DIR=.cache/build123d
PLATFORM=$(host_platform build123d)

if [ -n "${APP_SYSTEM:-}" ] && [ "$APP_SYSTEM" != "$PLATFORM" ]; then
  [ "$PLATFORM-$APP_SYSTEM" = linux-64-win-64 ] || { echo "build123d is cross-installed for win-64 on linux-64 alone, not for $APP_SYSTEM on $PLATFORM"; exit 1; }
  [ -x .cache/build123d/python/bin/python3 ] || { echo "build123d for win-64 needs linux-64's build123d first (for docs.json and pre-compiling site-packages): run pnpm setup:build123d first"; exit 1; }
  PLATFORM=win-64
  DIR=.cache/win-64/build123d
fi

from_main_checkout "$DIR"

PYTHON_VER=$(sed -n 's/^version //p' build123d/python.pin)
PYTHON_HASH=$(sha256sum < build123d/python.pin | cut -c1-12)
BUILD123D_VER=$(sed -n 's/^build123d==\([^[:space:]\\]*\).*/\1/p' build123d/requirements.lock)
LOCK_HASH=$(sha256sum < build123d/requirements.lock | cut -c1-12)
STUBS_HASH=$(find build123d/stubs -type f | LC_ALL=C sort | while IFS= read -r f; do printf '%s\0' "$f"; cat "$f"; done | sha256sum | cut -c1-12)
FONTS_HASH=$(sha256sum < build123d/fonts.pin | cut -c1-12)
# docs.py documents the runner's query, size, link, support, load, physics, making, study, and assembly helpers by their docstrings.
DOCS_HASH=$(cat build123d/docs.py build123d/queries.py build123d/sizes.py build123d/links.py build123d/supports.py build123d/loads.py build123d/physics.py build123d/making.py build123d/studies.py build123d/assembly.py | sha256sum | cut -c1-12)
PY_STAMP="$PYTHON_HASH $LOCK_HASH $STUBS_HASH $PLATFORM"
DOCS_STAMP="$PY_STAMP $DOCS_HASH"
INSTALLED="build123d $BUILD123D_VER, python $PYTHON_VER, packages $LOCK_HASH, fonts $FONTS_HASH, system $PLATFORM"

case $PLATFORM in
  linux-64)
    UV_PLATFORM="x86_64-unknown-linux-gnu"
    PY_BIN="$DIR/python/bin/python3"
    SITE="$DIR/python/lib/python${PYTHON_VER%.*}/site-packages"
    ;;
  osx-arm64)
    UV_PLATFORM="aarch64-apple-darwin"
    PY_BIN="$DIR/python/bin/python3"
    SITE="$DIR/python/lib/python${PYTHON_VER%.*}/site-packages"
    ;;
  win-64)
    UV_PLATFORM="x86_64-pc-windows-msvc"
    PY_BIN="$DIR/python/python.exe"
    SITE="$DIR/python/Lib/site-packages"
    ;;
esac

uv_bin() {
  local bin=${UV:-$(command -v uv || true)}
  if [ -z "$bin" ]; then
    bin=$DIR/.uv/uv
    if [ ! -x "$bin" ]; then
      mkdir -p "$DIR/.uv"
      local host_triple uv_sha uv_tar
      case "$(uname -s)-$(uname -m)" in
        Linux-x86_64)
          host_triple=x86_64-unknown-linux-gnu
          uv_sha=30ccbf0a66dc8727a02b0e245c583ee970bdafecf3a443c1686e1b30ec4939e8
          ;;
        Darwin-arm64)
          host_triple=aarch64-apple-darwin
          uv_sha=fcf0a9ea6599c6ae28a4c854ac6da76f2c889354d7c36ce136ef071f7ab9721f
          ;;
        *) echo "no pinned uv binary for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
      esac
      uv_tar=$(downloaded "https://github.com/astral-sh/uv/releases/download/0.9.26/uv-$host_triple.tar.gz" "$uv_sha" "uv-0.9.26-$host_triple.tar.gz")
      tar -xzf "$uv_tar" -C "$DIR/.uv" --strip-components=1 "uv-$host_triple/uv"
    fi
  fi
  printf '%s\n' "$bin"
}

# 1. Standalone CPython + locked packages.
if [ "$(cat "$DIR/.python" 2>/dev/null)" != "$PY_STAMP" ] || [ ! -e "$PY_BIN" ]; then
  echo "installing CPython $PYTHON_VER and build123d $BUILD123D_VER ($PLATFORM) into $DIR/python"
  read -r PY_URL PY_SHA <<< "$(sed -n "s/^$PLATFORM //p" build123d/python.pin)"
  [ -n "$PY_URL" ] && [ -n "$PY_SHA" ] || { echo "build123d/python.pin has no entry for $PLATFORM" >&2; exit 1; }
  PY_TAR=$(downloaded "$PY_URL" "$PY_SHA" "cpython-$PYTHON_VER-$PLATFORM.tar.gz")
  UV_BIN=$(uv_bin)
  rm -rf "$DIR/python" "$DIR/.python" "$DIR/.docs" "$DIR/.installed"
  mkdir -p "$DIR/python"
  tar -xzf "$PY_TAR" -C "$DIR/python" --strip-components=1
  mkdir -p "$SITE"
  "$UV_BIN" pip install --require-hashes --no-deps --only-binary :all: --target "$SITE" \
    --python-version "${PYTHON_VER%.*}" --python-platform "$UV_PLATFORM" -r build123d/requirements.lock
  # Install tiny stubs for optional build123d imports pruned from requirements.lock, and drop bundled pip + wheel test suites.
  cp -R build123d/stubs/. "$SITE/"
  rm -rf "$SITE/pip" "$SITE"/pip-*.dist-info "$DIR/python/bin/pip"* "$DIR/python/Scripts/pip"*
  find "$SITE" -type d -name tests -prune -exec rm -rf {} +
  # Pre-compile .pyc bytecode so runtime imports are fast and read-only packs write nothing.
  COMPILE_PY=$PY_BIN
  [ "$PLATFORM" != win-64 ] || COMPILE_PY=.cache/build123d/python/bin/python3
  "$COMPILE_PY" -I -m compileall -q "$SITE" > /dev/null 2>&1 || true
  put "$DIR/.python" "$PY_STAMP"
fi

# 2. Shipped Liberation fonts (build123d/fonts.pin).
if [ "$(cat "$DIR/.fonts" 2>/dev/null)" != "$FONTS_HASH" ] || [ ! -f "$DIR/fonts/LiberationSans-Regular.ttf" ]; then
  echo "installing Liberation fonts into $DIR/fonts"
  read -r FONTS_URL FONTS_SHA <<< "$(sed -n 's/^source //p' build123d/fonts.pin)"
  FONTS_TAR=$(downloaded "$FONTS_URL" "$FONTS_SHA" "${FONTS_URL##*/}")
  rm -rf "$DIR/fonts" "$DIR/.fonts" "$DIR/.fonts.tmp" "$DIR/.installed"
  mkdir -p "$DIR/fonts" "$DIR/.fonts.tmp"
  tar -xzf "$FONTS_TAR" -C "$DIR/.fonts.tmp" --strip-components=1
  cp "$DIR/.fonts.tmp"/*.ttf "$DIR/.fonts.tmp/LICENSE" "$DIR/.fonts.tmp/AUTHORS" "$DIR/fonts/"
  rm -rf "$DIR/.fonts.tmp"
  put "$DIR/.fonts" "$FONTS_HASH"
fi

# 3. library_docs index (docs.json).
if [ "$(cat "$DIR/.docs" 2>/dev/null)" != "$DOCS_STAMP" ] || [ ! -f "$DIR/docs.json" ]; then
  echo "indexing build123d and bd_warehouse into $DIR/docs.json"
  rm -f "$DIR/docs.json" "$DIR/.docs" "$DIR/.installed"
  if [ "$PLATFORM" = win-64 ]; then
    .cache/build123d/python/bin/python3 -I -B -X utf8 build123d/docs.py > "$DIR/docs.json.$$"
  else
    "$PY_BIN" -I -B -X utf8 build123d/docs.py > "$DIR/docs.json.$$"
  fi
  mv "$DIR/docs.json.$$" "$DIR/docs.json"
  put "$DIR/.docs" "$DOCS_STAMP"
fi

[ "$(cat "$DIR/.installed" 2>/dev/null)" = "$INSTALLED" ] || put "$DIR/.installed" "$INSTALLED"
echo "$INSTALLED"
