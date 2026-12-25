#!/usr/bin/env bash
# Isolated FEA runtime setup: installs standalone CPython (build123d/python.pin)
# and locked Netgen/NGSolve packages (build123d/fea/requirements.lock) into
# .cache/fea/python (or .cache/win-64/fea/python when APP_SYSTEM=win-64 on
# linux-64). Kept strictly separate from .cache/build123d/python because
# netgen-occt==7.8.1 aborts if loaded in the same process as build123d's
# cadquery-ocp-novtk (OCCT 8.0.1).
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/from-main-checkout.sh
source scripts/setup-helpers.sh

DIR=.cache/fea
PLATFORM=$(host_platform fea)

if [ -n "${APP_SYSTEM:-}" ] && [ "$APP_SYSTEM" != "$PLATFORM" ]; then
  [ "$PLATFORM-$APP_SYSTEM" = linux-64-win-64 ] || { echo "fea is cross-installed for win-64 on linux-64 alone, not for $APP_SYSTEM on $PLATFORM"; exit 1; }
  [ -x .cache/fea/python/bin/python3 ] || { echo "fea for win-64 needs linux-64's fea first (for pre-compiling site-packages): run build123d/fea/setup.sh first"; exit 1; }
  PLATFORM=win-64
  DIR=.cache/win-64/fea
fi

from_main_checkout "$DIR"

PYTHON_VER=$(sed -n 's/^version //p' build123d/python.pin)
PYTHON_HASH=$(sha256sum < build123d/python.pin | cut -c1-12)
NGSOLVE_VER=$(sed -n 's/^ngsolve==\([^[:space:]\\]*\).*/\1/p' build123d/fea/requirements.lock)
LOCK_HASH=$(sha256sum < build123d/fea/requirements.lock | cut -c1-12)
PY_STAMP="$PYTHON_HASH $LOCK_HASH $PLATFORM"
INSTALLED="ngsolve $NGSOLVE_VER, python $PYTHON_VER, packages $LOCK_HASH, system $PLATFORM"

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

if [ "$(cat "$DIR/.python" 2>/dev/null)" != "$PY_STAMP" ] || [ ! -e "$PY_BIN" ]; then
  echo "installing CPython $PYTHON_VER and ngsolve $NGSOLVE_VER ($PLATFORM) into $DIR/python"
  read -r PY_URL PY_SHA <<< "$(sed -n "s/^$PLATFORM //p" build123d/python.pin)"
  [ -n "$PY_URL" ] && [ -n "$PY_SHA" ] || { echo "build123d/python.pin has no entry for $PLATFORM" >&2; exit 1; }
  PY_TAR=$(downloaded "$PY_URL" "$PY_SHA" "cpython-$PYTHON_VER-$PLATFORM.tar.gz")
  UV_BIN=$(uv_bin)
  rm -rf "$DIR/python" "$DIR/.python" "$DIR/.installed"
  mkdir -p "$DIR/python"
  tar -xzf "$PY_TAR" -C "$DIR/python" --strip-components=1
  mkdir -p "$SITE"
  "$UV_BIN" pip install --require-hashes --no-deps --only-binary :all: --target "$SITE" \
    --python-version "${PYTHON_VER%.*}" --python-platform "$UV_PLATFORM" -r build123d/fea/requirements.lock
  # Drop bundled pip and wheel test suites to keep the isolated FEA runtime slim.
  rm -rf "$SITE/pip" "$SITE"/pip-*.dist-info "$DIR/python/bin/pip"* "$DIR/python/Scripts/pip"*
  find "$SITE" -type d -name tests -prune -exec rm -rf {} +
  # Pre-compile .pyc bytecode so runtime imports are fast and read-only packs write nothing.
  COMPILE_PY=$PY_BIN
  [ "$PLATFORM" != win-64 ] || COMPILE_PY=.cache/fea/python/bin/python3
  "$COMPILE_PY" -I -m compileall -q "$SITE" > /dev/null 2>&1 || true
  put "$DIR/.python" "$PY_STAMP"
fi

[ "$(cat "$DIR/.installed" 2>/dev/null)" = "$INSTALLED" ] || put "$DIR/.installed" "$INSTALLED"
echo "$INSTALLED"
