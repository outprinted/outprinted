// CAD engine domain (`cad.*`): measurement, printability, sitting, viewport
// meshes, assembly breakdown, pictures, and Manifold solid operations.
// Expensive untrusted picture/photo jobs run in forked children on POSIX.
#include "cad.hpp"
#include "assembly.hpp"
#include "measure.hpp"
#include "pictures.hpp"
#include "sitting.hpp"
#include "solids.hpp"
#include "viewport.hpp"

namespace cadeng::cad {

void register_jobs(cadeng::Registry& registry) {
    registry.pool("overlapsAt", ::cad::overlaps_at);
    registry.pool("boughtOverlaps", ::cad::bought_overlaps);
    registry.pool("measureBuild", ::cad::measure_build);
    registry.pool("pieceFaults", ::cad::piece_faults);
    registry.pool("measureSetting", ::cad::measure_setting);
    registry.pool("leftBehind", ::cad::left_behind);
    registry.pool("nearestOf", ::cad::nearest_of);
    registry.pool("pieceNames", ::cad::piece_names);
    registry.pool("meshBytes", ::cad::mesh_bytes);
    registry.pool("exactMesh", ::cad::exact_mesh);
    registry.pool("assembly", ::cad::assembly);
    registry.forked("pictures", ::cad::pictures);
    registry.forked("thumbnails", ::cad::thumbnails);
    registry.forked("fitMap", ::cad::fit_map);
    registry.pool("fitMapMesh", ::cad::fit_map_mesh);
    registry.forked("stepPictures", ::cad::step_pictures);
    registry.child("photo", ::cad::photo);
}

}  // namespace cadeng::cad
