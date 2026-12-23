// Solid boolean operations via Manifold (manifold-3d 3.5.4, engine/setup.sh):
// overlap volumes, part comparisons, and solid cuts. Manifold's internal
// threading is disabled for deterministic results; jobs parallelize across
// solids on TBB threads instead.
#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "core/mesh.hpp"

namespace cad {

using namespace cadeng;

/// Less than this, mm³, of the part in two places at once is rounding, not two pieces sharing
/// space. Rigid motion moves triangles without changing a piece's volume, so the pieces weighed
/// each by itself and the union of a mechanism that runs clear agree to a hundredth; a pawl
/// 0.1 mm into ratchet teeth loses 0.4.
constexpr double SHARED_FLOOR = 0.05;

/// How much volume pieces weighing `whole` mm³ each by itself, the smallest `smallest`, may lose
/// together before two of them share space: 1% of the smallest piece (or 0.1% of the whole, if
/// that is less), not a share of the whole alone — a 28 mm³ pawl buried in a 70 000 mm³
/// screwdriver's teeth is well under a thousandth of it — and never less than SHARED_FLOOR, the
/// faceting of curved faces meeting. An assembly at rest is held to it (assembly.cpp), the motion
/// check holds every position of a motion to it (`overlaps_at`), and a setting's sitting each two
/// of its solids (sitting.cpp).
double shared_limit(double whole, double smallest);

/// A solid's volume, and its surface, as its triangles have them.
double volume_of(const Mesh& m);
double area_of(const Mesh& m);

/// A piece of an assembly as what pieces share is asked of it: its name, the places of its
/// meshes in the build (`statements`), and whether it is bought, drawn where it goes but not printed.
struct Named {
    std::string name;
    std::vector<double> statements;
    bool bought = false;
};

/// Pieces as a job sends them: each `{name, statements, bought?}`.
std::vector<Named> named_of(const Value& pieces);

/// Two pieces in one place: their names, how much they share, mm³, and the middle of it, to 0.1 mm (pieces.ts Overlap).
struct Overlap {
    std::string a, b;
    double volume;
    Vec3 at;
};

/**
 * Which of an assembly's `pieces` sit inside each other, its meshes by
 * their places in the build (null for one that builds nothing) and how far
 * each may lie from its faces (`chords`, by its place, or null): each two
 * pieces of other names whose meshes share more than SHARED_FLOOR, how much
 * and where, largest first; `across`, each printed piece and bought part
 * instead, whatever their names.
 */
std::vector<Overlap> overlaps_of(const std::vector<Named>& pieces, const std::vector<MeshP>& meshes, const Value& chords, cadeng::Job& job, bool across = false);

/// Overlaps as a job answers them, each `{a, b, volume, at}`.
cadeng::Out overlaps_out(const std::vector<Overlap>& overlaps);

/**
 * What an assembly's pieces share at each of a mechanism's positions, in
 * one job: sent `pieces` (each a name, its `statements` and whether it is
 * `bought`), their meshes as built and at each position, by name, and
 * `chords`, it answers `built`, `overlaps_of` as built, `at`, what counts of
 * it at each position, and the `limit` the printed pieces are held to
 * together. A mesh named at several positions alike (a piece that does not
 * move) is one solid for all of them.
 *
 * Of two pieces one of which is bought, a position counts only what it adds to
 * what they share as built, which the check of the part at rest holds them to
 * (`bought_overlaps`). Two bought parts that sit together as built (`seated`)
 * are a joint off a shelf, simply drawn: a laptop's lid on its base, a
 * microphone on its ball head. What those share as they turn is none of the
 * print's. And where a printed piece sits on a bought part, a layer thinner
 * than SEAT is the fit between them: a motor's shaft, drawn as one with the
 * motor, whose flat the hub turns past, or a button under the lever that
 * presses it.
 */
cadeng::Out overlaps_at(cadeng::Job& job);

/**
 * What each printed piece shares with each bought part drawn where it goes,
 * in one job: sent `pieces` (each a name, its `statements` and whether it is
 * `bought`), the build's objects, those held aside too, and `chords`, it answers
 * `overlaps_of` of those two kinds of pair alone. Printed, a piece cannot
 * give way to the part it is made to take, so each share counts, however
 * small beside the two: the floor and the chords leave out only faceting.
 */
cadeng::Out bought_overlaps(cadeng::Job& job);

/**
 * What each of `pairs` of `meshes` (float32 corners) shares past
 * SHARED_FLOOR mm³, `chord` the finer of their cuts, as `overlaps_of` finds
 * it: its volume, or 0 where it shares that or less or either is not a
 * closed solid. What an assembly's sitting asks (sitting.cpp).
 */
std::vector<double> shared_volumes(const std::vector<std::vector<float>>& meshes, const std::vector<std::pair<std::size_t, std::size_t>>& pairs, double chord);

/** One connected difference region between two solids: volume, bounding box, and center. */
struct SolidRegion {
    double volume;
    Vec3 min, max, at;
};

/** Direct C++ comparison of `part` against `model` bodies using Manifold. */
struct SolidsCompared {
    double part, model, shared;
    std::vector<SolidRegion> missing, extra;
};

/** Compare `part` against `model` bodies directly in-process; nullopt if any is not a closed solid. */
std::optional<SolidsCompared> compare_solids(const Mesh& part, const std::vector<MeshP>& model, double floor);

/** Subtract `cut` from `solid` directly in-process, coloring every triangle `color`; nullptr if either is not a closed solid. */
MeshP solid_cut_mesh(const Mesh& solid, const Mesh& cut, Color color = 0);

/** What of a solid lies in a box: its triangles, and for each the triangle of the solid it was cut from, -1 for one of the box's faces. */
struct Within {
    MeshP mesh;
    std::vector<std::int64_t> from;
};

/** What of `solid` lies in the box from `min` to `max`, each triangle of its surface the color of the one it was cut from, each of the box's faces `color`: no triangles where none of it does; nullopt where it is not a closed solid. */
std::optional<Within> solid_within(const Mesh& solid, const Vec3& min, const Vec3& max, Color color = 0);

}  // namespace cad
