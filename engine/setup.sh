#!/usr/bin/env bash
# The engine's first-run step: everything the engine needs, in .cache/engine,
# and nothing outside it but the system's own libraries. The toolchain
# (toolchain/: GCC, CMake, Ninja, mold and the engine's libraries, from
# conda-forge, the explicit list of the platform's lock, engine/<platform>.lock,
# made with micromamba; on osx-arm64 the compiler the lock names besides,
# LLVM's own release, its clang, lld and the tools a build runs in
# toolchain/llvm, told by its configuration files the SDK, the oldest macOS
# the toolchain's libc++), the libraries the engine links that no lock has
# (libraries/: Manifold and Clipper2, from their sources at the releases pinned here),
# then the engine built from its sources (prefix/:
# bin/cad-engine, bin/print-agpl, and the tests' bin/standin helper),
# each finding the others and the toolchain by where it is. Each stage is
# built again only where what it is built from moved: its lock; the lock and
# the pins; the lock, the pins and the engine's sources, every file of engine/
# but its tests and then every file of agpl/ but its tests, by
# name and text, in the byte order of the
# names, the first 12 hex digits of their SHA-256, which the engine is built
# with and says in its version (src/engine/build/engine.ts hashes the same
# files to know an engine built from others). `.installed` is what it names
# itself. A linked
# worktree starts from the main checkout's copy, hard-linked; a stage built
# again is replaced, never rewritten in place, so the main checkout's stays its
# own. Needs curl where no micromamba is on the PATH or named by $MICROMAMBA,
# and on a Mac Xcode or its Command Line Tools, whose SDK xcrun names.
# `pnpm setup:engine`, run from the checkout's root. `engine/setup.sh toolchain`
# stops once the toolchain is made, reading nothing of the engine's sources.
# `engine/setup.sh engine` makes the libraries and the engine alone, on the
# toolchain made before, and stops, saying so, where it is not this checkout's:
# how pnpm check (scripts/check.sh) builds.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/from-main-checkout.sh
source scripts/setup-helpers.sh
DIR=.cache/engine
STEP=${1:-}
case $STEP in
  "" | toolchain | engine) ;;
  *) echo "engine/setup.sh makes everything, stops after the toolchain, or makes the engine alone: no $STEP"; exit 1 ;;
esac

PLATFORM=$(host_platform "the engine")
# Windows x64 (win-64) is cross-built on linux-64 (APP_SYSTEM=win-64) into .cache/win-64, laid
# out as a Windows machine's .cache is, with linux-64's CMake and Ninja (this script without
# APP_SYSTEM first) and the compiler its lock names, kept apart in .cache/win-64/cross.
if [ -n "${APP_SYSTEM:-}" ] && [ "$APP_SYSTEM" != "$PLATFORM" ]; then
  [ "$PLATFORM-$APP_SYSTEM" = linux-64-win-64 ] || { echo "the engine is cross-built for win-64 on linux-64 alone, not for $APP_SYSTEM on $PLATFORM"; exit 1; }
  [ -x .cache/engine/toolchain/bin/cmake ] || { echo "the engine for win-64 is built with linux-64's CMake and Ninja: run pnpm setup:engine first"; exit 1; }
  PLATFORM=win-64
  DIR=.cache/win-64/engine
fi

from_main_checkout "$DIR"
# win-64's compiler, beside the install.
[ "$PLATFORM" != win-64 ] || from_main_checkout .cache/win-64/cross
HERE=$PWD/$DIR
LOCKFILE=engine/$PLATFORM.lock

# Manifold (mesh booleans and solid operations) and Clipper2 (2D cross-section polygons),
# pinned at manifold-3d 3.5.4 with Manifold's Decompose patched to linear time (manifold/decompose.cmake).
MANIFOLD_VERSION=3.5.4
MANIFOLD_SOURCE=https://github.com/elalish/manifold/archive/refs/tags/v$MANIFOLD_VERSION.tar.gz
MANIFOLD_SHA256=ce2f8b7798409b9f07e092c0ec0524ed0806431e01aea4020b65d0e934ea9438
CLIPPER2_COMMIT=46f639177fe418f9689e8ddb74f08a870c71f5b4
CLIPPER2_SOURCE=https://github.com/AngusJohnson/Clipper2/archive/$CLIPPER2_COMMIT.tar.gz
CLIPPER2_SHA256=73f5783e0c88299976334f48e3e356c756b96212c652ecc8bceec3bd99455bcb

# Files by their names, from where they are listed, and texts.
hashed() { while IFS= read -r f; do printf '%s\0' "$f"; cat "$f"; printf '\0'; done; }
LOCK=$(sha256sum < "$LOCKFILE" | cut -c1-12)

# What compiles, and what each platform's libraries are named and the folder of an install they are
# in: GCC on linux-64, LLVM's clang on osx-arm64, llvm-mingw's clang on win-64, beside the install
# (../cross), never part of it.
case $PLATFORM in
  linux-64) COMPILER=toolchain/bin/g++ SO=so SHARED=lib ;;
  osx-arm64) COMPILER=toolchain/llvm/bin/clang++ SO=dylib SHARED=lib ;;
  win-64) COMPILER=../cross/bin/x86_64-w64-mingw32-clang++ SO=dll SHARED=bin ;;
esac
T=$HERE/toolchain
# The toolchain whose CMake, Ninja and tools run: linux-64's where win-64 is cross-built.
TOOLS=$T
[ "$PLATFORM" != win-64 ] || TOOLS=$PWD/.cache/engine/toolchain
tool() { env -i HOME="$HOME" PATH="$TOOLS/bin:/usr/bin:/bin" LC_ALL=C "$@"; }
JOBS=$(nproc 2>/dev/null || sysctl -n hw.ncpu)
# Each platform's compilers, its archiver, its linker, and how a library or a program names the
# folder it is in, which its rpaths start from.
case $PLATFORM in
  linux-64)
    CC=$T/bin/gcc CXX=$T/bin/g++ AR=$T/bin/gcc-ar ORIGIN='$ORIGIN'
    COMPILERS=(-DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CXX" -DCMAKE_AR="$AR" -DCMAKE_RANLIB="$T/bin/gcc-ranlib" -DCMAKE_LINKER_TYPE=MOLD)
    ;;
  osx-arm64)
    CC=$T/llvm/bin/clang CXX=$T/llvm/bin/clang++ AR=$T/llvm/bin/llvm-ar ORIGIN=@loader_path
    # No C++ module is built here, which CMake would scan every C++20 source for with clang-scan-deps.
    COMPILERS=(-DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CXX" -DCMAKE_AR="$AR" -DCMAKE_RANLIB="$T/llvm/bin/llvm-ranlib" -DCMAKE_CXX_SCAN_FOR_MODULES=OFF)
    ;;
  win-64)
    # Windows has no search path in a program: DLLs are copied beside each executable (`beside`).
    X=$HERE/../cross/bin CC=$HERE/../cross/bin/x86_64-w64-mingw32-clang CXX=$HERE/../cross/bin/x86_64-w64-mingw32-clang++ AR=$HERE/../cross/bin/llvm-ar ORIGIN=
    COMPILERS=(-DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=AMD64 -DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CXX" -DCMAKE_AR="$AR"
      -DCMAKE_RANLIB="$X/llvm-ranlib" -DCMAKE_RC_COMPILER="$X/x86_64-w64-mingw32-windres" -DCMAKE_CXX_SCAN_FOR_MODULES=OFF
      -DCMAKE_FIND_ROOT_PATH="$T;$HERE/libraries" -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER
      -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY)
    ;;
esac
# A step, what it says added to <log>, which ends the setup where the step fails with the steps
# that failed and the compiler's errors, which a compile's warnings would push out of its last
# lines, then those.
logged() {
  local log=$1
  shift
  "$@" >> "$log" 2>&1 || { grep -A2 -E '^FAILED: | error: |^(error|critical)[[:space:]]' "$log" | head -60 || true; echo ...; tail -40 "$log"; exit 1; }
}
configured() { tool "$TOOLS/bin/cmake" -G Ninja -DCMAKE_MAKE_PROGRAM="$TOOLS/bin/ninja" "${COMPILERS[@]}" -DCMAKE_BUILD_TYPE=Release "$@"; }
built() { tool "$TOOLS/bin/cmake" --build "$1" -j "$JOBS" && tool "$TOOLS/bin/cmake" --install "$1"; }

# A source the win-64 lock pins (`<name> <version> <address> <SHA-256>`), downloaded: its path.
pinned_source() {
  local url sum
  read -r _ url sum <<< "$(sed -n "s/^$1 //p" "$LOCKFILE")"
  [ -n "$url" ] && [ -n "$sum" ] || { echo "$LOCKFILE pins no $1" >&2; exit 1; }
  downloaded "$url" "$sum" "$1-${url##*/}"
}

# win-64's toolchain (engine/win-64.lock): the compiler, llvm-mingw's Linux build, unpacked whole
# beside the install (cross/); the toolchain's own files, llvm-mingw's for an x86_64 Windows target
# (its mingw-w64 and libc++ headers, its libraries and its runtime's DLLs), copied without links,
# which Windows unpacks none of; then each library of the lock, built from its source into it, every
# DLL in toolchain/bin. libjpeg-turbo without its SIMD, which is NASM's (only the engine's pictures
# read a JPEG); RapidJSON's headers from conda-forge's package; oneTBB with its allocator.
windows_toolchain() {
  local cross=$HERE/../cross B=$HERE/build/toolchain src
  rm -rf "$cross" "$B"
  mkdir -p "$cross" "$B" "$HERE/toolchain/bin"
  tar -xJf "$(pinned_source llvm-mingw)" -C "$cross" --strip-components=1
  cp -rL "$cross/x86_64-w64-mingw32" "$HERE/toolchain/"
  cp "$cross"/x86_64-w64-mingw32/bin/lib{c++,unwind,winpthread-1}.dll "$HERE/toolchain/bin/"
  local W=(-DCMAKE_INSTALL_PREFIX="$HERE/toolchain" -DCMAKE_PREFIX_PATH="$HERE/toolchain" -DCMAKE_INSTALL_LIBDIR=lib
    -DCMAKE_C_FLAGS="-O2 -ffp-contract=off" -DCMAKE_CXX_FLAGS="-O2 -ffp-contract=off")
  unpacked() { rm -rf "$B/$1"; mkdir -p "$B/$1"; tar -xf "$(pinned_source "$1")" -C "$B/$1" --strip-components=1; }
  library() { local name=$1; shift; unpacked "$name"; logged "$B.log" configured -S "$B/$name" -B "$B/$name/out" "${W[@]}" "$@"; logged "$B.log" built "$B/$name/out"; }
  library zlib -DZLIB_BUILD_EXAMPLES=OFF -DZLIB_BUILD_TESTING=OFF -DZLIB_BUILD_STATIC=OFF
  library libpng -DPNG_TESTS=OFF -DPNG_TOOLS=OFF -DPNG_STATIC=OFF
  library libjpeg-turbo -DWITH_SIMD=OFF -DENABLE_STATIC=OFF -DWITH_TURBOJPEG=OFF
  # oneTBB names a flag of LoadLibraryEx's that mingw-w64's headers do not have yet (Windows's own SDK's, its value).
  library onetbb -DTBB_TEST=OFF -DTBB_EXAMPLES=OFF -DTBB_STRICT=OFF -DTBBMALLOC_BUILD=ON -DCMAKE_CXX_FLAGS="-O2 -ffp-contract=off -DLOAD_LIBRARY_SAFE_CURRENT_DIRS=0x00002000"
  # RapidJSON, headers and license: conda-forge's package is a zip whose pkg/info tars hold them.
  src=$(pinned_source rapidjson)
  mkdir -p "$B/rapidjson" "$HERE/toolchain/share/licenses/rapidjson"
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); [z.extract(n, sys.argv[2]) for n in z.namelist() if n.startswith(("pkg-", "info-"))]' "$src" "$B/rapidjson"
  "$TOOLS/bin/zstd" -dcq "$B"/rapidjson/pkg-*.tar.zst | tar -x -C "$B/rapidjson" include lib/cmake
  "$TOOLS/bin/zstd" -dcq "$B"/rapidjson/info-*.tar.zst | tar -x -C "$B/rapidjson" info/licenses
  cp -r "$B/rapidjson/info/licenses/." "$HERE/toolchain/share/licenses/rapidjson/"
  cp -r "$B/rapidjson/include/rapidjson" "$HERE/toolchain/include/"
  cp -r "$B/rapidjson/lib/cmake/RapidJSON" "$HERE/toolchain/lib/cmake/"
  # Its prefix where conda-forge built it, which an install rewrites: here the toolchain's, by where the file is.
  sed -i 's|^set(_IMPORT_PREFIX "/.*placehold.*")$|get_filename_component(_IMPORT_PREFIX "${CMAKE_CURRENT_LIST_DIR}/../../.." ABSOLUTE)|' "$HERE/toolchain/lib/cmake/RapidJSON/RapidJSON-targets.cmake"
  rm -rf "$B" "$B.log"
}

# The DLLs the programs and libraries of <folder> load, and those they load in turn, found in the
# folders after it and copied beside them: Windows looks for a program's DLLs in its own folder, and
# has no search path written in it.
beside() {
  local into=$1 dll found f
  shift
  local again=1
  while [ $again = 1 ]; do
    again=0
    for f in "$into"/*.exe "$into"/*.dll; do
      [ -f "$f" ] || continue
      for dll in $("$X/llvm-readobj" --coff-imports "$f" | sed -n 's/^ *Name: //p' | tr -d '\r'); do
        [ -e "$into/$dll" ] && continue
        for d in "$@"; do
          found=$(find "$d" -maxdepth 1 -iname "$dll" -print -quit 2>/dev/null)
          if [ -n "$found" ]; then cp "$found" "$into/$dll"; again=1; break; fi
        done
      done
    done
  done
}

# LLVM's release the lock names (osx-arm64), into <folder>: clang, with its own headers and the
# runtime every link takes, lld, and the tools a build runs (an archive's, its profiles' merger,
# a debug map's and a stack's readers); clang++-<major> beside clang, as the host runs it, and
# a configuration for each driver beside it, which every compile and link of the toolchain's
# reads: the SDK xcrun names, the oldest macOS, no fused multiply-add, the toolchain's libc++
# (its headers, in place of the SDK's, their marks for the system's own libc++ off, and its
# library), and lld. A part's compile reads none of it (the host's --no-default-config).
llvm_into() {
  local into=$1 url sum archive top sdk
  read -r url sum <<< "$(sed -n 's/^# compiler //p' "$LOCKFILE")"
  [ -n "$url" ] && [ -n "$sum" ] || { echo "$LOCKFILE names no compiler (a line: # compiler <address> <SHA-256>)"; exit 1; }
  archive=$(downloaded "$url" "$sum" "${url##*/}")
  top=${url##*/}
  top=${top%.tar.zst}
  sdk=$(/usr/bin/xcrun --show-sdk-path) || { echo "the engine is built against Apple's SDK: install Xcode or its Command Line Tools (xcode-select --install)"; exit 1; }
  mkdir -p "$into"
  "$HERE/toolchain/bin/zstd" -dcq --long=30 "$archive" | tar -x -C "$into" --strip-components=1 \
    "$top/bin/clang-23" "$top/bin/clang" "$top/bin/clang++" "$top/bin/lld" "$top/bin/ld64.lld" "$top/bin/llvm-ar" "$top/bin/llvm-ranlib" \
    "$top/bin/llvm-nm" "$top/bin/llvm-profdata" "$top/bin/dsymutil" "$top/bin/llvm-symbolizer" "$top/lib/clang/23/include" \
    "$top/lib/clang/23/lib/darwin/libclang_rt.osx.a" "$top/lib/clang/23/lib/darwin/libclang_rt.profile_osx.a"
  ln -s clang-23 "$into/bin/clang++-23"
  local common="-isysroot \"$sdk\"
-mmacosx-version-min=12.0
-ffp-contract=off
-L<CFGDIR>/../../lib
-fuse-ld=lld
-Wno-unused-command-line-argument"
  printf '%s\n' "$common" > "$into/bin/clang.cfg"
  printf '%s\n' "$common" "-stdlib++-isystem <CFGDIR>/../../include/c++/v1" -D_LIBCPP_DISABLE_AVAILABILITY > "$into/bin/clang++.cfg"
}

# micromamba: the one $MICROMAMBA names, one on the PATH, or a pinned release verified by SHA-256.
micromamba_bin() {
  local mamba=${MICROMAMBA:-$(command -v micromamba || true)}
  if [ -z "$mamba" ]; then
    mamba=$DIR/.micromamba/micromamba
    if [ ! -x "$mamba" ]; then
      mkdir -p "$DIR/.micromamba"
      local ver=2.5.0-2 mamba_sha mamba_tar
      case "$PLATFORM" in
        linux-64) mamba_sha=cec496f2299f9ceb5f5e23fc2ccf081fffda0c4bc87a6fdab575bf1e04f103b6 ;;
        osx-arm64) mamba_sha=74d1f250b1505cd4d78728bd8b0b7f0ffbaa660b18042f15f7b610c16102d201 ;;
        *) echo "no pinned micromamba binary for $PLATFORM" >&2; exit 1 ;;
      esac
      mamba_tar=$(downloaded "https://github.com/mamba-org/micromamba-releases/releases/download/$ver/micromamba-$PLATFORM.tar.bz2" "$mamba_sha" "micromamba-$ver-$PLATFORM.tar.bz2")
      tar -xjf "$mamba_tar" -C "$DIR/.micromamba" --strip-components=1 bin/micromamba
    fi
  fi
  printf '%s\n' "$mamba"
}

# Whether the toolchain is there as this checkout makes it.
toolchain_made() { [ "$(cat "$DIR/.toolchain" 2>/dev/null)" = "$LOCK" ] && [ -x "$DIR/$COMPILER" ] && { [ "$PLATFORM" != win-64 ] || { [ -f "$DIR/toolchain/lib/libz.dll.a" ] && [ -f "$DIR/toolchain/share/licenses/rapidjson/license.txt" ]; }; }; }
if [ "$STEP" = engine ] && ! toolchain_made; then
  echo "$DIR has no toolchain made from this checkout's lock ($LOCK; it has $(cat "$DIR/.toolchain" 2>/dev/null || echo none)), and the engine is built on it here without making it: ${APP_SYSTEM:+APP_SYSTEM=$APP_SYSTEM }pnpm setup:engine makes it"
  exit 1
fi

# The toolchain, from its lock, with micromamba; win-64's from its sources (`windows_toolchain`).
if ! toolchain_made; then
  echo "making the engine's toolchain in $DIR/toolchain from $LOCKFILE"
  rm -rf "$DIR/toolchain" "$DIR/libraries" "$DIR/prefix" "$DIR/.toolchain" "$DIR/.libraries" "$DIR/.engine" "$DIR/.installed"
  if [ "$PLATFORM" = win-64 ]; then
    windows_toolchain
  else
    mamba=$(micromamba_bin)
    rm -f "$HERE/toolchain.log"
    logged "$HERE/toolchain.log" env MAMBA_ROOT_PREFIX="${MAMBA_ROOT_PREFIX:-$HERE/.mamba}" "$mamba" create -y -p "$HERE/toolchain" --file "$LOCKFILE"
    rm -f "$HERE/toolchain.log"
    # micromamba's log of when it made the toolchain, the one file that differs between two made from one lock.
    rm -f "$HERE/toolchain/conda-meta/history"
  fi
  if [ "$PLATFORM" = osx-arm64 ]; then llvm_into "$HERE/toolchain/llvm"; fi
  put "$DIR/.toolchain" "$LOCK"
fi

[ "$STEP" != toolchain ] || exit 0
LIBRARIES="$LOCK manifold $MANIFOLD_VERSION+$(echo engine/manifold/decompose.cmake | hashed | sha256sum | cut -c1-12) clipper2 ${CLIPPER2_COMMIT:0:12}"

# Manifold and Clipper2, shared libraries the engine links, each finding the other and the toolchain by
# where it is. Manifold's own threads are off: its parallel sums come out in whatever order its threads
# end, and its booleans' answers with them, so the same solids would not answer the same each time; the engine runs
# its jobs' solids side by side instead, each on one thread. No fused multiply-add, as the engine.
if [ "$(cat "$DIR/.libraries" 2>/dev/null)" != "$LIBRARIES" ] || [ ! -f "$DIR/libraries/$SHARED/libmanifold.$SO" ]; then
  echo "building Manifold $MANIFOLD_VERSION and Clipper2 ${CLIPPER2_COMMIT:0:12} into $DIR/libraries"
  rm -rf "$DIR/libraries" "$DIR/prefix" "$DIR/build" "$DIR/.libraries" "$DIR/.engine" "$DIR/.installed"
  B=$HERE/build/libraries
  mkdir -p "$B/manifold" "$B/clipper2"
  MANIFOLD_TAR=$(downloaded "$MANIFOLD_SOURCE" "$MANIFOLD_SHA256" "manifold-$MANIFOLD_VERSION.tar.gz")
  CLIPPER2_TAR=$(downloaded "$CLIPPER2_SOURCE" "$CLIPPER2_SHA256" "clipper2-$CLIPPER2_COMMIT.tar.gz")
  tar -xzf "$MANIFOLD_TAR" -C "$B/manifold" --strip-components=1
  logged "$B.log" tool "$TOOLS/bin/cmake" -DSOURCE="$B/manifold" -P engine/manifold/decompose.cmake
  tar -xzf "$CLIPPER2_TAR" -C "$B/clipper2" --strip-components=1
  # Clipper2 at its commit uses std::back_inserter without <iterator>, which libstdc++'s <algorithm> brings in and libc++'s does not.
  case $PLATFORM in
    linux-64) LIBRARY_FLAGS=-ffp-contract=off ;;
    osx-arm64 | win-64) LIBRARY_FLAGS="-ffp-contract=off -include iterator" ;;
  esac
  LIBS=(-DCMAKE_INSTALL_PREFIX="$HERE/libraries" -DCMAKE_PREFIX_PATH="$HERE/libraries" -DCMAKE_CXX_FLAGS="$LIBRARY_FLAGS" -DBUILD_SHARED_LIBS=ON
    -DCMAKE_INSTALL_RPATH="$ORIGIN;$ORIGIN/../../toolchain/lib")
  logged "$B.log" configured -S "$B/clipper2/CPP" -B "$B/clipper2/out" "${LIBS[@]}" -DCLIPPER2_UTILS=OFF -DCLIPPER2_EXAMPLES=OFF -DCLIPPER2_TESTS=OFF -DCLIPPER2_USINGZ=OFF
  logged "$B.log" built "$B/clipper2/out"
  logged "$B.log" configured -S "$B/manifold" -B "$B/manifold/out" "${LIBS[@]}" -DMANIFOLD_PAR=OFF -DMANIFOLD_CROSS_SECTION=ON -DMANIFOLD_USE_BUILTIN_CLIPPER2=OFF \
    -DMANIFOLD_DOWNLOADS=OFF -DMANIFOLD_CBIND=OFF -DMANIFOLD_PYBIND=OFF -DMANIFOLD_JSBIND=OFF -DMANIFOLD_TEST=OFF
  logged "$B.log" built "$B/manifold/out"
  # Manifold's CMake writes its install folder as its search path, a whole path into the checkout: on
  # osx-arm64 the folder it is in instead, so the install works wherever it is unpacked (Linux's
  # runtime pack rewrites its own, apps/product/runtime/elf.ts). Apple's tool signs it again.
  if [ "$PLATFORM" = osx-arm64 ]; then
    for f in "$HERE"/libraries/lib/libmanifold*.dylib; do [ -L "$f" ] || logged "$B.log" /usr/bin/install_name_tool -rpath "$HERE/libraries/lib" @loader_path "$f"; done
  fi
  rm -rf "$DIR/build"
  put "$DIR/.libraries" "$LIBRARIES"
fi

# The engine, from its sources (engine/ and agpl/): their names and texts.
SOURCES=$({
  (cd engine && find . -type f ! -name '*.test.ts' | sed 's|^\./||' | LC_ALL=C sort | hashed)
  find agpl -type f ! -name '*.test.ts' | LC_ALL=C sort | hashed
} | sha256sum | cut -c1-12)

# The engine, from its sources.
STAMP="$LIBRARIES $SOURCES"
# What the engine there names itself: win-64's, which this machine does not run, by the sources it
# is built with, which its version is.
named() {
  if [ "$PLATFORM" = win-64 ]; then
    if grep -qaF "$SOURCES" "$DIR/prefix/bin/cad-engine.exe" 2>/dev/null; then echo "cad-engine $SOURCES"; fi
  else
    env -i "$DIR/prefix/bin/cad-engine" --version 2>/dev/null
  fi
}
ENGINE_BINARY=$DIR/prefix/bin/cad-engine
[ "$PLATFORM" != win-64 ] || ENGINE_BINARY=$ENGINE_BINARY.exe
# Built again where the stamp differs, and where the engine there names other sources than these
# whatever the stamp says.
if [ "$(cat "$DIR/.engine" 2>/dev/null)" != "$STAMP" ] || [ ! -x "$ENGINE_BINARY" ] || [ "$(named)" != "cad-engine $SOURCES" ]; then
  echo "building the engine ($SOURCES) into $DIR/prefix"
  rm -rf "$DIR/prefix" "$DIR/build" "$DIR/.engine" "$DIR/.installed"
  mkdir -p "$DIR/build"
  rm -f "$DIR/build.log"
  : > "$DIR/build.log"
  logged "$DIR/build.log" configured -S engine -B "$DIR/build" -DCMAKE_PREFIX_PATH="$T;$HERE/libraries" -DCMAKE_INSTALL_PREFIX="$HERE/prefix" \
    -DCAD_ENGINE_SOURCES="$SOURCES"
  logged "$DIR/build.log" built "$DIR/build"
  # On Windows, copy every transitive DLL each executable in prefix/bin loads beside it.
  if [ "$PLATFORM" = win-64 ]; then beside "$HERE/prefix/bin" "$HERE/libraries/bin" "$T/bin"; fi
  rm -rf "$DIR/build"
  put "$DIR/.engine" "$STAMP"
fi

VERSION=$(named)
[ "$(cat "$DIR/.installed" 2>/dev/null)" = "$VERSION" ] || put "$DIR/.installed" "$VERSION"
echo "$VERSION"
