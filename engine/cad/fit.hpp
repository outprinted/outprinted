// How a part's printed pieces fit the bought parts drawn where they go, for
// the fit map (pictures.cpp fit_map, fit_map_mesh): each place on a printed
// surface by how far it lies from the nearest of them, and each printed
// piece and bought part at their tightest, by name. A surface is judged at
// its triangles' middles, so it is first cut finely where it comes near a
// bought part: judged as it was triangulated, a plate a 3 mm screw ran
// straight through was 9 mm from the screw at the middles of its two large
// triangles, and the map called it clear.
#pragma once

#include <cstddef>
#include <optional>
#include <utility>
#include <vector>

#include "core/json.hpp"
#include "core/mesh.hpp"
#include "solids.hpp"

namespace cad {

using namespace cadeng;

/// The fit map's bounds, mm: a surface deeper inside a bought part than INTO interferes with it, one up to TOUCH from it touches
/// it, and one up to CLOSE from it is a close fit; past that it is clear.
constexpr double INTO = 0.02, TOUCH = 0.05, CLOSE = 0.5;

/**
 * A printed piece and a bought part at their tightest, each by its place
 * among the pieces asked of: how far apart they are, and where on the
 * piece. Less than 0, how deep the piece's surface goes into the part; for
 * one `buried`, which lies wholly inside the piece's plastic with no room
 * made for it, how far it lies under the piece's surface, `at` its middle.
 */
struct Tightest {
    std::size_t printed, bought;
    double gap;
    Vec3 at;
    bool buried = false;
};

/** A part's fit to its bought parts. */
struct Fit {
    /// Each of the build's objects that is of a printed piece, cut finely near the bought parts, each triangle the color of its gap; null for the rest.
    std::vector<MeshP> colored;
    /// How much of the printed surface, mm², goes into a bought part, touches one, is a close fit to one, and is clear of them.
    double interfering = 0, touching = 0, close = 0, clear = 0;
    /// Each printed piece and bought part within CLOSE of each other, or buried, those buried first and then the tightest; where none are, the nearest two.
    std::vector<Tightest> tightest;
};

/**
 * How `pieces` (as a job sends them, `named_of`) of a build whose objects
 * are `objects`, those held aside too, fit, each object as far from its
 * faces as `chords` says (by its place, or null), and with `box`, what of
 * the printed pieces lies in it alone. Nothing colored where there is no
 * printed piece or no bought part.
 */
Fit fit_of(const std::vector<Named>& pieces, const std::vector<MeshP>& objects, const Value& chords, const std::optional<std::pair<Vec3, Vec3>>& box = std::nullopt);

/// A fit's figures as a job answers them (cad/shared.ts FitMapStats), its pieces by name.
Out::Object fit_stats(const Fit& fit, const std::vector<Named>& pieces);

}  // namespace cad
