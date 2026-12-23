// The viewport's mesh of a build: its triangles in face groups (a solid's
// faces, or triangles meeting smoothly in one color), its feature lines
// chained into the edges a person means, and the bytes the page reads them
// from (MESH_FORMAT 3, ../mesh/meshbin.ts readMesh); an exact build's numbered by its
// solids, each as it looks, which its assembly pulled apart is drawn as too
// (assembly.cpp).
#pragma once

#include "core/mesh.hpp"

namespace cad {

using namespace cadeng;

/// The corners each feature line starts from, a line running to the next corner of its triangle; `normals` each triangle's, three numbers from t × 3.
std::vector<std::int32_t> creases(const Weld& w, const std::vector<double>& normals);

/// The next corner of the same triangle.
inline std::int32_t next_corner(std::int32_t c) { return c - c % 3 + (c % 3 + 1) % 3; }

/// The viewport's mesh of an exact build's solids, numbered by them, each as it looks.
cadeng::Bytes objects_mesh(const std::vector<MeshP>& objects);

/// Jobs.
cadeng::Out mesh_bytes(cadeng::Job& job);
cadeng::Out exact_mesh(cadeng::Job& job);

}  // namespace cad
