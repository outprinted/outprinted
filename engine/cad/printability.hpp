// The numbers a 3D-printing user asks about that volume and the box do not
// answer: whether the surface is closed, how much of it hangs in the air
// and what it stands on as it lies to print, and how thin it gets, its
// walls measured by rays cast inward from its faces on the engine's
// RayScene (compute/kinds.hpp), each meeting a triangle as three.js's
// Ray.intersectTriangle meets it.
#pragma once

#include <cmath>
#include <functional>
#include <numbers>
#include <optional>
#include <string>

#include "core/json.hpp"
#include "core/mesh.hpp"

namespace cad {

using namespace cadeng;

/// What a printer can make of a wall, mm (shapes.ts PRINT_WALL).
struct PrintWall {
    static constexpr double line = 0.4, advice = 0.8;
};

/// How a part is printed, as its program asks (group.ts printedAs), which says what of it needs support and which walls are thinner than a layer; the standard print where a job is told nothing.
struct PrintedAs {
    double layer = 0.2;
    std::string material = "PLA";
};

/// What a job is told of how its part prints (jobs.ts PrintedAs).
PrintedAs printed_as(const Value& said);

/// What a material prints with nothing under it: the least slope from the horizontal, degrees, and how far a flat ledge reaches from where it is held before it counts (`ledge`) and before it is warned of (`warn`), mm.
struct Unheld {
    double angle, ledge, warn;
    /// How far down the normal of a face points, its z, that slopes less than `angle`: past this it hangs. A tenth of a degree is let by, as a mesh holds floats, and a face drawn at the very angle falls to either side of it.
    double hangs() const { return -std::cos((angle - 0.1) * std::numbers::pi / 180); }
};
/// PLA's, and any other's not known: OrcaSlicer's own numbers, its support_threshold_angle of 30° with the 1° its detect_overhangs adds.
constexpr Unheld UNHELD{31, 3, 6};
/// A material's, by its family, so PETG-CF's are PETG's: what the agent designs by (build123d/supports.py material_rules), which printability.test.ts holds the angles to.
Unheld unheld_in(std::string_view material);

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
Printability assess_printability(const MeshP& m, const Against* against, const MeshP& laid, const PrintedAs& as);

/// An assembly's solids assessed each on its own and said as one; `laid` each one's, where it is given; `in` the piece each
/// is printed in (measure.hpp `printed_in`); `labels` the label of its own each has in that piece, empty where it has none.
Printability assess_pieces(const std::vector<std::pair<std::string, MeshP>>& pieces, const std::optional<std::vector<MeshP>>& laid, const std::vector<std::size_t>& in, const std::vector<std::string>& labels, const PrintedAs& as);

/// A printed piece: its name, empty for a part of one solid, which nothing said of it is named for, its solids, and how it prints.
struct Printed {
    std::string name;
    std::vector<MeshP> solids;
    PrintedAs as;
};
/// Watertightness and walls piece by piece, each piece as its own solids, of the pieces where one is a problem.
Json piece_faults_of(const std::vector<Printed>& pieces);

/// A diagnostic as the report reads one (src/shared/types.ts Diagnostic), its fields in their order.
Json diagnostic(std::string_view code, std::string_view category, std::string_view severity, std::string message);

}  // namespace cad
