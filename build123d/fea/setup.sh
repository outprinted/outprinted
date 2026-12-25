#!/usr/bin/env bash
# Optional FEA site-packages setup: installs locked Netgen/NGSolve/OCCT 8.0.1
# packages (build123d/fea/requirements.lock) into .cache/fea/site-packages (or
# .cache/win-64/fea/site-packages when APP_SYSTEM=win-64 on linux-64). Shares
# the standalone CPython and NumPy runtime in .cache/build123d/python instead
# of duplicating them.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/from-main-checkout.sh
source scripts/setup-helpers.sh

DIR=.cache/fea
PLATFORM=$(host_platform fea)

if [ -n "${APP_SYSTEM:-}" ] && [ "$APP_SYSTEM" != "$PLATFORM" ]; then
  [ "$PLATFORM-$APP_SYSTEM" = linux-64-win-64 ] || { echo "fea is cross-installed for win-64 on linux-64 alone, not for $APP_SYSTEM on $PLATFORM"; exit 1; }
  PLATFORM=win-64
  DIR=.cache/win-64/fea
fi

from_main_checkout "$DIR"

PYTHON_VER=$(sed -n 's/^version //p' build123d/python.pin)
PYTHON_HASH=$(sha256sum < build123d/python.pin | cut -c1-12)
NGSOLVE_VER=$(sed -n 's/^ngsolve==\([^[:space:]\\]*\).*/\1/p' build123d/fea/requirements.lock)
OCCT_VER=$(sed -n 's/^netgen-occt==\([^[:space:]\\]*\).*/\1/p' build123d/fea/requirements.lock)
LOCK_HASH=$(sha256sum < build123d/fea/requirements.lock | cut -c1-12)
SETUP_HASH=$(sha256sum < build123d/fea/setup.sh | cut -c1-12)
SITE_STAMP="$PYTHON_HASH $LOCK_HASH $SETUP_HASH $PLATFORM"
INSTALLED="ngsolve $NGSOLVE_VER, occt $OCCT_VER, python $PYTHON_VER, packages $LOCK_HASH, system $PLATFORM"
SITE="$DIR/site-packages"

case $PLATFORM in
  linux-64) UV_PLATFORM="x86_64-unknown-linux-gnu" ;;
  osx-arm64) UV_PLATFORM="aarch64-apple-darwin" ;;
  win-64) UV_PLATFORM="x86_64-pc-windows-msvc" ;;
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

if [ "$(cat "$DIR/.site" 2>/dev/null)" != "$SITE_STAMP" ] || [ ! -d "$SITE/ngsolve" ]; then
  echo "installing ngsolve $NGSOLVE_VER (OCCT $OCCT_VER, $PLATFORM) into $SITE"
  UV_BIN=$(uv_bin)
  rm -rf "$DIR/python" "$DIR/.python" "$SITE" "$DIR/.site" "$DIR/.installed"
  mkdir -p "$SITE"
  "$UV_BIN" pip install --require-hashes --no-deps --only-binary :all: --target "$SITE" \
    --python-version "${PYTHON_VER%.*}" --python-platform "$UV_PLATFORM" -r build123d/fea/requirements.lock
  # Drop C++ headers, CMake configs, link-only Windows .lib archives, Linux GUI-only X11/OpenGL libs, and wheel test suites.
  rm -rf "$SITE/include" "$SITE/netgen/include" "$SITE/netgen/cmake" "$SITE/ngsolve/cmake" "$SITE/lib/cmake"
  find "$SITE" -type f -name '*.lib' -delete
  rm -f "$SITE"/netgen/libngguipy*.so* "$SITE"/netgen_mesher.libs/libnggui*.so* \
    "$SITE"/netgen_mesher.libs/libXmu*.so* "$SITE"/netgen_mesher.libs/libXt*.so* "$SITE"/netgen_mesher.libs/libGLU*.so*
  find "$SITE" -type d -name tests -prune -exec rm -rf {} +
  # Pre-compile .pyc bytecode with the shared build123d interpreter so read-only packs write nothing.
  COMPILE_PY=.cache/build123d/python/bin/python3
  if [ -x "$COMPILE_PY" ]; then
    "$COMPILE_PY" -I -m compileall -q "$SITE" > /dev/null 2>&1 || true
  fi
  put "$DIR/.site" "$SITE_STAMP"
fi

[ "$(cat "$DIR/.installed" 2>/dev/null)" = "$INSTALLED" ] || put "$DIR/.installed" "$INSTALLED"
echo "$INSTALLED"
