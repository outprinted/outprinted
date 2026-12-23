# print-agpl (README.md), on its own or as a part of a larger build:
#
#   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=<Manifold, Clipper2, oneTBB and RapidJSON>
#   cmake --build build
#
# Its arithmetic has no fused multiply-add, so its numbers are the same
# whichever machine it is built for.
cmake_minimum_required(VERSION 3.29)
project(print_agpl LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(manifold REQUIRED)
find_package(TBB REQUIRED)
find_package(RapidJSON REQUIRED)

add_executable(print-agpl main.cpp layers.cpp purge.cpp support.cpp)
target_compile_options(print-agpl PRIVATE -ffp-contract=off -Wall -Wextra)
target_link_libraries(print-agpl PRIVATE manifold::manifold TBB::tbb RapidJSON)
install(TARGETS print-agpl RUNTIME DESTINATION bin)
