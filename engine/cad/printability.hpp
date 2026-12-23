// The numbers a 3D-printing user asks about that volume and the box do not
// answer: whether the surface is closed, how much of it hangs in the air
// and what it stands on as it lies to print, and how thin it gets, its
// walls measured by rays cast inward from its faces on the engine's
// RayScene (compute/kinds.hpp), each meeting a triangle as three.js's
// Ray.intersectTriangle meets it.
#pragma once

#include <functional>

#include "core/json.hpp"
#include "core/mesh.hpp"

namespace cad {

using namespace cadeng;

/// What a printer can make of a wall, mm (shapes.ts PRINT_WALL).
struct PrintWall {
    static constexpr double line = 0.4, layer = 0.2, advice = 0.8;
};

/// What lies against a face of this solid in an assembly: nothing, another printed piece, or another solid of the same one_piece piece.
enum class Backing { none, other, same };

/// Whether another solid of an assembly lies against a face of this one at a point on it, the face's outward normal given.
using Against = std::function<Backing(const Vec3& at, const Vec3& outward)>;

/// The stroke of a Text's letters too thin to print that asks the most of their size: `dist` thick where `limit` is the least a printer lays.
struct SmallStroke {
    std::shared_ptr<const Letters> of;
    double dist = 0, limit = 0;
    Vec3 at{0, 0, 0};
    bool vertical = false;
};

/// What of a mesh's base, as it lies, is letters: their area, the first's letters, and their box at rest; and whether it is all letters.
struct LetteredBase {
    double area = 0;
    std::shared_ptr<const Letters> of;
    Vec3 min = lowest(), max = highest();
    bool only = true;
};

struct Printability {
    bool manifold = false;
    double openEdges = 0, nonManifoldEdges = 0;
    /// Its overhangs and base, as it lies to print.
    double overhangArea = 0, overhangFraction = 0;
    std::optional<std::pair<double, double>> base;  // area, z
    std::optional<double> minWall;
    std::optional<Vec3> minWallAt;
    /// Its letters too small to print, each Text's once, its base's letters, and the room its pocket leaves round it, mm, where it is an inlay: what an assembly's are said of all its solids by.
    std::vector<SmallStroke> strokes;
    LetteredBase lettered;
    double room = 0;
    std::vector<Json> diagnostics;
    Json json() const;
};

/// A mesh's printability, its overhangs and base as it lies to print: as `laid` lays it out, where it is given, else as it is.
Printability assess_printability(const MeshP& m, const Against* against, const MeshP& laid);

/// An assembly's solids assessed each on its own and said as one; `laid` each one's, where it is given; `in` the piece each
/// is printed in (measure.hpp `printed_in`); `labels` the label of its own each has in that piece, empty where it has none.
Printability assess_pieces(const std::vector<std::pair<std::string, MeshP>>& pieces, const std::optional<std::vector<MeshP>>& laid, const std::vector<std::size_t>& in, const std::vector<std::string>& labels);

/// Watertightness and walls piece by piece, each piece as its own solids, of the pieces where one is a problem.
Json piece_faults_of(const std::vector<std::pair<std::string, std::vector<MeshP>>>& pieces);

/// A diagnostic as the report reads one (src/shared/types.ts Diagnostic), its fields in their order.
Json diagnostic(std::string_view code, std::string_view category, std::string_view severity, std::string message);

}  // namespace cad
