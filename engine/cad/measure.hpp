// A build read back and measured: its report's numbers, bodies, inserts
// and printability, a sweep's setting's reading, the piece an insert is set
// in, the piece a point is on, and an exact build's solids by their names.
#pragma once

#include <array>
#include <functional>

#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/text.hpp"

namespace cad {

using namespace cadeng;

/// Solids of two colors this close, mm, print as one: a color set in its pocket, or stacked on
/// the next, a fit apart — the guide's 0.02 mm — is a solid of its own in the mesh and fused to
/// its neighbor in the printer. So the export puts the two in one object (parts.cpp) and the
/// report makes the one an insert of the other (measure.cpp body_info); and two pieces this
/// close touch, as a setting's sitting says (sitting.cpp).
constexpr double CONTACT = 0.05;

/// How far apart two pieces may sit, mm, and still sit together within a fit: a pin in its bore,
/// a gear in mesh, a lid on its box. A fit a printer makes or a mechanism runs with is a few
/// tenths of a millimeter, and none is past one. It is the same whatever the part's size: a gap
/// that does not move has to sit as it did whatever a setting grows, and a bound that grew with
/// the part would call a fit that never moved loose as the Wera's tool went from 71 to 284 mm.
constexpr double SEAT = 1;

/// One body of a render: how big, where in words and its middle, its size, whether it is an insert, and the largest body read with it.
struct BodyInfo {
    double volume;
    std::string where;
    Vec3 middle;
    Vec3 size;
    bool insert;
    double largest;
    bool letterOnly = false;
    Json json() const;
};

/// Whether a volume or an area `a` comes before `b`, the larger first, as every system orders
/// them: each to 20 significant bits, about six digits, so two that differ only in the last bits
/// their triangles leave them (two equal pins, which two systems' OpenCascades cut a few bits
/// apart) are equal, and keep the order they came in, a stable sort's: the program's. One that
/// is not a number is equal to every other, as `b - a < 0` has it.
bool larger_first(double a, double b);

/// A volume, an area or a wall's thickness to 20 significant bits (`larger_first`).
double coarse(double v);

/// Where something is, in words a model can find it by: its center and its size, to 0.1 mm.
std::string place(const Vec3& min, const Vec3& max);

/// The piece each of `count` solids is printed in, by the first solid of it: as a run says them (`hosts`, -1 for that first one), else each its own.
std::vector<std::size_t> printed_in(const std::optional<std::vector<int>>& hosts, std::size_t count);

/// Whether each solid, its volume in `volumes`, is set in another of its piece (`in`, `printed_in`): all but the piece's largest, whichever its program lists first.
std::vector<bool> set_in_piece(const std::vector<double>& volumes, const std::vector<std::size_t>& in);

/// Each solid's name: its label, and where solids of two pieces share one, the label numbered by its piece (`own`, the
/// solid it is set in or itself), the pieces counted in the order their solids come, past a number that would make it
/// another's name: a piece is known by its own.
std::vector<std::string> names_of(const std::vector<std::string>& labels, const std::function<std::size_t(std::size_t)>& own);

/// Whether a point lies inside a closed mesh via watertight BVH ray-parity.
bool inside(const Vec3& p, const Bvh& tree);

/// A mesh's box, its lowest corner and then its highest, mm.
std::array<double, 6> box_of(const Mesh& m);

/// How far apart two boxes are, mm, which nothing in them can be nearer than: 0 where they meet.
double box_gap(const std::array<double, 6>& a, const std::array<double, 6>& b);

/// Whether two solids, neither of them empty, sit together: within SEAT of each other, or one in the other.
bool seated(const Mesh& a, const Bvh& ta, const Mesh& b, const Bvh& tb);

/// The numbers the agent steers by, its bodies told apart already: its volume, box and center of mass its solid's where its kernel measured them (Mesh::exact), else its triangles', as its area is.
Json measure_mesh(const Mesh& m, const std::vector<BodyInfo>* bodies);

/// Jobs.
cadeng::Out measure_build(cadeng::Job& job);

/// Sent a part's printed pieces, each its name, its solids and how it prints: the faults of each (printability.hpp piece_faults_of), as `assembly` finds them, for a print that is not as the program asks.
cadeng::Out piece_faults(cadeng::Job& job);
cadeng::Out measure_setting(cadeng::Job& job);
cadeng::Out nearest_of(cadeng::Job& job);
/// An exact build's solids by name, in the file's order.
cadeng::Out piece_names(cadeng::Job& job);

}  // namespace cad
