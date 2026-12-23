// A part as a GLB, to look at: each piece a node under its groups' nodes, its triangles a
// primitive for each color and look it is drawn in, each vertex shaded by
// the faces it is on (a solid's own, else those bending less than 30°),
// each look a material of its finish; each of its motions an animation of
// its pieces' moves; the part turned from Z up to glTF's Y up and scaled
// from millimeters to meters.
#pragma once

#include <array>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

#include "core/mesh.hpp"

namespace exports {

/// PBR parameters for a named surface finish (src/cad/mesh/triangles.ts FINISHES).
struct Finish {
    double roughness, metalness;
    std::optional<double> clearcoat, clearcoat_roughness;
};

/// A motion as keyframes: each one's time, in seconds from 0, rising, and each piece's move there (a 3×4 matrix by rows), none at rest.
struct Animation {
    std::string name;
    std::vector<double> times;
    std::vector<std::vector<std::optional<std::array<double, 12>>>> moves;
};

/// A piece of a GLB: its name (group path), its mesh, whether it is bought hardware, and its optional full explode offset in mm (Z-up).
struct GlbPiece {
    std::string name;
    cadeng::MeshP mesh;
    bool hardware = false;
    std::optional<std::array<double, 3>> explode;
};

std::vector<std::uint8_t> write_glb(const std::vector<GlbPiece>& pieces, const std::string& name, const std::string& application, const std::vector<Animation>& animations, const std::map<std::string, Finish>& finishes);

}  // namespace exports
