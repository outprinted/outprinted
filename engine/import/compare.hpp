// A built part against a model, or one version's part against another's: their measures and the solids they share and miss, by CAD's half (`cad::measure_mesh`,
// `cad::compare_solids`); how far each one's surface lies from the other's, each surface refined
// first, each point's gap the distance to the other's nearest point, signed by which side of it
// the point is (three-mesh-bvh's closest point over its tree of boxes, and where its face's normal
// cannot say, a ray's crossings, compute/kinds.hpp's); whether they match; and on request a sheet of
// both painted by their gaps (`cad::render_rows_sheet`).
#pragma once

#include "core/work.hpp"
#include "core/mesh.hpp"

#include <vector>

namespace import {

/// `import.compare` and `import.versions`: `part` against the meshes of `model`, `opts` its `tolerance` and `pictures`.
cadeng::Out compare_model(const cadeng::MeshP& part, const std::vector<cadeng::MeshP>& model, const cadeng::Value& opts);

}  // namespace import
