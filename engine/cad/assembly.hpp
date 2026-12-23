// An exact build's assembly, all that is known of it apart, in one job
// (`assembly`), of the solids the box holds of it and what its program says
// of them: its pieces at rest, each solid named by its label, numbered where
// solids of two pieces share one, and the solids its program says print as
// one with another joined to it as its inserts, the largest piece first;
// pulled apart, each piece as its program's `exploded()` moves it or
// straight out from the assembly's middle, with the viewport's mesh of them
// there (viewport.cpp objects_mesh); and of the pieces that print, each
// one's faults (printability.cpp piece_faults_of) and those that share
// space at rest, past what they may (solids.cpp overlaps_of, shared_limit),
// a bought part held aside, drawn only with the Hardware switch, being
// neither checked nor weighed here (solids.cpp bought_overlaps weighs the
// printed pieces against it).
#pragma once

#include "core/work.hpp"

namespace cad {

/**
 * Sent the solids (a build's objects by name), the solid each is set in by
 * its place, or -1, as the program says its pieces (`hosts`), each solid's
 * move at the far end of the slider, or null for one it leaves (`far`, null
 * where the program pulls none apart), and how far each solid's triangles
 * may lie from its faces (`chords`, or null): null for fewer than two
 * solids; else `{pieces, map, mesh, moves, faults, overlaps}`, each piece
 * `{name, volume, statements}` (pieces.ts Piece, its solids by their places
 * in the build), `moves` each solid's at the far end, mm.
 */
cadeng::Out assembly(cadeng::Job& job);

}  // namespace cad
