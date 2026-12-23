# Built by engine/setup.sh against the locked toolchain into the install prefix:
#   bin/cad-engine    single-binary native engine (all domains compiled in)
#   bin/standin       the tests' helper program, which Job::run starts (testing/program.cpp)
#   bin/print-agpl    separate AGPL-3.0 executable built from ../agpl (agpl/README.md)
# Floating-point contraction is disabled so geometry numbers match across CPUs.
cmake_minimum_required(VERSION 3.29)
project(cad_engine LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CAD_ENGINE_SOURCES "dev" CACHE STRING "The hash of the engine's sources, which names it (setup.sh)")
# Deterministic PE outputs on Windows: omit link timestamps from headers and debug GUIDs.
if(MINGW)
  add_link_options(-Wl,--no-insert-timestamp)
endif()

find_package(TBB REQUIRED)
find_package(RapidJSON REQUIRED)
find_package(PNG REQUIRED)
find_package(ZLIB REQUIRED)
find_package(JPEG REQUIRED)
find_package(manifold REQUIRED)

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  set(CAD_PLATFORM linux)
  set(CAD_ORIGIN "$ORIGIN")
  set(CAD_PLATFORM_SOURCES platform/linux/platform.cpp platform/posix/platform.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Darwin")
  set(CAD_PLATFORM macos)
  set(CAD_ORIGIN "@loader_path")
  set(CAD_PLATFORM_SOURCES platform/macos/platform.cpp platform/posix/platform.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Windows")
  set(CAD_PLATFORM windows)
  set(CAD_ORIGIN "")
  set(CAD_PLATFORM_SOURCES platform/windows/platform.cpp platform/windows/files.cpp platform/windows/process.cpp platform/windows/ahead.cpp)
else()
  message(FATAL_ERROR "the engine has no platform for ${CMAKE_SYSTEM_NAME}")
endif()

add_compile_options(-ffp-contract=off -Wall -Wextra)

add_executable(cad-engine
  main.cpp
  ${CAD_PLATFORM_SOURCES}
  compute/cpu/pool.cpp compute/cpu/bvh.cpp compute/cpu/rays.cpp compute/cpu/raster.cpp
  core/frames.cpp core/kept.cpp core/line.cpp core/table.cpp core/job.cpp core/zygote.cpp core/engine.cpp core/program.cpp core/picture.cpp core/font.cpp core/images.cpp core/text.cpp core/sha256.cpp core/json.cpp core/mesh.cpp core/zip.cpp core/threemf.cpp core/xml.cpp core/read3mf.cpp
  cad/cad.cpp cad/solids.cpp cad/fit.cpp cad/measure.cpp cad/printability.cpp cad/sitting.cpp cad/viewport.cpp cad/assembly.cpp cad/pictures.cpp cad/parts.cpp
  exports/exports.cpp exports/glb.cpp
  import/import.cpp import/models.cpp import/inspect.cpp import/compare.cpp
  print/print.cpp print/printing.cpp print/project.cpp print/presets.cpp print/ported.cpp print/shapes.cpp print/gcode.cpp
  bambu/bambu.cpp
  testing/standin.cpp)
target_include_directories(cad-engine PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_compile_definitions(cad-engine PRIVATE CAD_ENGINE_SOURCES="${CAD_ENGINE_SOURCES}")
target_link_libraries(cad-engine PRIVATE TBB::tbb RapidJSON PNG::PNG JPEG::JPEG ZLIB::ZLIB manifold::manifold)

if(CAD_PLATFORM STREQUAL "linux")
  # Link oneTBB's malloc proxy first with --no-as-needed so all engine and child allocations use it.
  find_library(TBBMALLOC_PROXY NAMES libtbbmalloc_proxy.so.2 REQUIRED)
  target_link_libraries(cad-engine PRIVATE -Wl,--push-state,--no-as-needed ${TBBMALLOC_PROXY} -Wl,--pop-state)
  set_target_properties(cad-engine PROPERTIES INSTALL_RPATH "${CAD_ORIGIN}/../../libraries/lib;${CAD_ORIGIN}/../../toolchain/lib")
elseif(CAD_PLATFORM STREQUAL "windows")
  target_link_libraries(cad-engine PRIVATE advapi32 bcrypt psapi shell32)
else()
  target_link_libraries(cad-engine PRIVATE "-framework CoreFoundation" "-framework IOKit")
  set_target_properties(cad-engine PROPERTIES INSTALL_RPATH "${CAD_ORIGIN}/../../libraries/lib;${CAD_ORIGIN}/../../toolchain/lib")
endif()

add_executable(standin testing/program.cpp)
if(CAD_PLATFORM STREQUAL "windows")
  target_link_libraries(standin PRIVATE ntdll)
endif()
set_target_properties(standin PROPERTIES INSTALL_RPATH "${CAD_ORIGIN}/../../toolchain/lib")
install(TARGETS standin RUNTIME DESTINATION bin)

add_subdirectory("${CMAKE_CURRENT_SOURCE_DIR}/../agpl" agpl)
set_target_properties(print-agpl PROPERTIES INSTALL_RPATH "${CAD_ORIGIN}/../../libraries/lib;${CAD_ORIGIN}/../../toolchain/lib")

install(TARGETS cad-engine RUNTIME DESTINATION bin)
