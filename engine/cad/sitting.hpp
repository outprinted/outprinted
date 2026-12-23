// Pairwise solid clearances and shared overlap volumes (via BVH triangle
// distance and Manifold `shared_volumes`), plus regressions against default
// parameter settings (`otherwise`, consumed by `src/cad/checks/sweep.ts`).
#pragma once

#include <optional>
#include <vector>

#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/work.hpp"

namespace cad {

using namespace cadeng;

/// How the pieces of `objects` sit, two by two, as `out`'s `sitting`: solids sharing a `one_piece`
/// host (`hosts`, by first solid index, -1 for the first) are grouped as one printed piece whose
/// inserts are also checked for staying connected; the pairs whose boxes come within a fit's
/// clearance, and each two that sit together in `was`, the sitting a setting is held to, however
/// far apart they come; and, held to one, which of them sit otherwise than they do there, as its
/// `otherwise` (pieces.ts Otherwise), pieces of a kind told apart by the order the program lists them
/// in or by their places, and two that the parts `bought` hold together held still. An insert that comes
/// loose is said by its own label, where `labels` has one for its solid.
/// `was` null: held to none.
void sitting_into(Json& out, const std::vector<MeshP>& objects, const Value& was, const std::optional<std::vector<int>>& hosts = std::nullopt, const std::vector<MeshP>& bought = {}, const std::vector<std::string>& labels = {});

/// The bought parts a pose leaves behind as it moves the printed pieces they sit in (`cad.leftBehind`): sent a build's objects, those held
/// aside too, and its poses as build123d/behind.ts `LeftAsk` says them, it answers each lot that sits together, what it is bought as, with
/// the first piece it sits in (`Left`).
cadeng::Out left_behind(cadeng::Job& job);

}  // namespace cad
