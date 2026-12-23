// Triangle mesh representation, welding, connected bodies, binary STL export,
// and binary VXOB object reader (core/mesh.cpp).
#pragma once

#include <array>
#include <cmath>
#include <cstdint>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "compute/bvh.hpp"
#include "core/work.hpp"

namespace cadeng {

using Vec3 = std::array<double, 3>;

constexpr double NaN = std::numeric_limits<double>::quiet_NaN();
constexpr double INF = std::numeric_limits<double>::infinity();

/// Hard cap on triangles accepted from a single 3MF or imported mesh file, checked before allocation
/// to bound memory against malformed files that declare huge vertex/triangle counts.
inline constexpr std::size_t MOST_READ_TRIANGLES = 10'000'000;

/// A number as a float32 holds it, as the mesh wire's Float32Array carries a corner.
inline double f32(double x) { return static_cast<double>(static_cast<float>(x)); }

/// The gray uncolored triangles are written as, under the name a reader maps back to no color.
inline constexpr std::string_view BARE_HEX = "#c8ccd4";

/// A color as a program gives it ("#rrggbb"), by its number among those this process met: 0 for none.
using Color = std::uint32_t;
Color color_of(std::string_view hex);
const std::string& hex_of(Color c);
/// A color as the viewport and the pictures shade it: in linear light, the bare gray for none.
const Vec3& light_of(Color c);
/// "#rrggbb" in linear light.
Vec3 linear_of(std::string_view hex);

/// How a face looks beyond its color: how opaque, where its program said, and the look as JSON text.
struct Look {
    std::optional<double> alpha;
    /// Its finish's name, where it has one.
    std::optional<std::string> finish;
    std::string json;
};

/// The mesh welded: each corner's vertex by position, numbered as first met, and each edge, as first met, with its corners: edge e's are corners[start[e]..start[e + 1]], each the corner the edge runs from.
struct Weld {
    std::vector<std::int32_t> vertex;
    std::int32_t vertices = 0;
    std::vector<std::int32_t> start, corners;
    /// The edge each corner runs along to the next corner of its triangle.
    std::vector<std::int32_t> edge;
    std::size_t edges() const { return start.size() - 1; }
};

/// Which body each triangle is of, numbered as first met.
struct Bodies {
    std::vector<std::int32_t> body;
    std::int32_t count = 0;
};

/// Letters a program drew (build123d's `Text`): their size, mm, and where the program draws them, its main file's where `file` is none.
struct Letters {
    double size = 0;
    std::optional<int> line;
    std::optional<std::string> file;
};

struct MeshData {
    /// Flat xyz per corner, 9 a triangle, each a float32's value.
    std::vector<double> tris;
    std::size_t count = 0;
    std::vector<Color> colors;
    std::optional<std::vector<std::int32_t>> faces;
    /// Each face's surface as JSON text, null for one the kernel did not say.
    std::optional<std::vector<std::shared_ptr<const std::string>>> surfaces;
    std::optional<std::vector<std::shared_ptr<const Look>>> looks;
    /// Each face's material, as its program named it, null for a face it named none: what a solid prints in where it is not the rest's (PLA plugs in a TPU case).
    std::optional<std::vector<std::shared_ptr<const std::string>>> materials;
    /// Each face's letters, null for a face of none: a glyph's face and the sides of its strokes (build123d/letters.py).
    std::optional<std::vector<std::shared_ptr<const Letters>>> letters;
    std::optional<std::string> name;
    bool aside = false;
};

/// A solid's volume, center of mass and box as its kernel measured the solid, not its triangles, whose chords fall inside its curved faces (a Ø20 cylinder's are 19.99 across).
struct Exact {
    double volume;
    Vec3 center, min, max;
};

/// A mesh, made once and never edited, so what is worked out of it is worked out once.
class Mesh : public MeshData {
public:
    explicit Mesh(MeshData d, std::optional<Exact> exact = std::nullopt) : MeshData(std::move(d)), exact(exact) {}
    const Weld& weld() const;
    const Bodies& bodies() const;
    /// Not in MeshData: a mesh made of another's triangles, moved or cut, is made of a copy of its MeshData, so made without them, as they no longer hold for it.
    const std::optional<Exact> exact;

private:
    mutable std::once_flag welded_, bodied_;
    mutable Weld weld_;
    mutable Bodies bodies_;
};

using MeshP = std::shared_ptr<const Mesh>;

MeshP make(MeshData d, std::optional<Exact> exact = std::nullopt);
/// The mesh with nothing in it.
MeshP empty();

/// Triangle t's unit normal into out, zero for a degenerate one; its length before, twice its area.
double tri_normal(const double* tris, std::size_t t, double* out);
inline double tri_area(const double* tris, std::size_t t) {
    double n[3];
    return tri_normal(tris, t, n) / 2;
}
/// The signed volume of the tetrahedron triangle t makes with the origin.
double tet_volume(const double* tris, std::size_t t);
/// Triangle t's tetrahedron added to a running volume and volume-weighted centroid; its volume.
double add_tetrahedron(const double* tris, std::size_t t, double& volume, Vec3& centroid);
void grow_point(Vec3& min, Vec3& max, const double* p, std::size_t o);
void grow_box(Vec3& min, Vec3& max, const double* tris, std::size_t t);
inline double dot(const Vec3& a, const Vec3& b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
inline Vec3 cross(const Vec3& a, const Vec3& b) { return {a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]}; }
inline Vec3 lowest() { return {INF, INF, INF}; }
inline Vec3 highest() { return {-INF, -INF, -INF}; }
/// Whether box `a` lies inside box `h`, within 0.1 mm and 1% of `h`'s size.
bool box_inside(const Vec3& amin, const Vec3& amax, const Vec3& hmin, const Vec3& hmax);
/// Strict weak ordering on doubles (NaNs last), safe for std::sort and std::stable_sort.
inline bool less_double(double a, double b) { return std::isnan(b) ? !std::isnan(a) : a < b; }
inline bool greater_double(double a, double b) { return std::isnan(b) ? !std::isnan(a) : a > b; }
/// The squared distance from p to the triangle whose corners start at tris[o].
double point_triangle2(const double* tris, std::size_t o, const Vec3& p);

/// Several meshes as one, in order; one is itself. Exact where every one is.
MeshP concat(const std::vector<MeshP>& meshes);

/// A mesh as a job sends one to another: its corners as float32s, its triangles' colors, its faces.
Out mesh_out(const Mesh& mesh);
/// A binary STL of a mesh, under `header`, as much of it as fits in 80 bytes in whole characters.
std::vector<std::uint8_t> binary_stl(const Mesh& mesh, std::string_view header);

/// A union-find over n things.
class UnionFind {
public:
    explicit UnionFind(std::size_t n);
    std::int32_t find(std::int32_t i);
    void unite(std::int32_t a, std::int32_t b);

private:
    std::vector<std::int32_t> parent_;
};

/// Which body each triangle is of where two triangles are of one body as they share a corner that `key` says alike (a corner by its triangle and its welded vertex), closed hollows joined to what holds them, numbered as first met.
Bodies bodies_by(const Mesh& m, const std::function<std::int64_t(std::size_t t, std::int32_t vertex)>& key);

/// A solid's look: its faces' first, none where it has none.
std::shared_ptr<const Look> look_of(const Mesh& m);

/// The color covering the most of a mesh's area; 0 when most has none.
Color dominant_color(const Mesh& m);

/**
 * Reads meshes from job arguments: either references to kept build objects
 * (cached per key within one job) or inline meshes.
 */
class Reader {
public:
    explicit Reader(cadeng::Job& job) : job_(job) {}
    /// A mesh: a name (Held) or a mesh sent.
    MeshP mesh(const cadeng::Value& v);
    /// A mesh, or none for null.
    MeshP mesh_or_null(const cadeng::Value& v);
    /// A list of meshes: a name of a build's objects (HeldObjects) or an array of meshes.
    std::vector<MeshP> meshes(const cadeng::Value& v);
    /// Each object held under `key`, those held aside after the rest.
    const std::vector<MeshP>& objects(std::string_view key);

private:
    MeshP mesh_at(const cadeng::Value& v, int depth);
    cadeng::Job& job_;
    std::unordered_map<std::string, std::vector<MeshP>> read_;
};

/**
 * Binary VXOB build objects written by build123d/mesh.py `write_vxob` and held by the
 * engine in place of STEP. Each object stores welded vertices, triangle indices,
 * per-triangle face IDs, and metadata (color, look, material, surfaces, letters, aside,
 * its solid's exact measures).
 *
 *   "VXOB"  u32 version (1)  u32 head_len (multiple of 4)
 *   UTF-8 JSON header, space-padded:
 *     {objects: [{name, count, vertices, color, aside?, surfaces?, look?, material?,
 *                 letters?: [{size, line?, file?, faces}],
 *                 exact?: {volume, center: [x, y, z], min: [x, y, z], max: [x, y, z]}}]}
 *   each object in turn: float32 × vertices × 3, uint32 × count × 3, int32 × count
 *
 * Little-endian, 4-byte aligned.
 */
std::vector<MeshP> objects_of(std::span<const std::uint8_t> bytes);

/// A build's objects as written (preserving raw colors, faces, and per-face looks); nullopt if malformed.
std::optional<std::vector<std::pair<std::string, MeshP>>> read_objects(std::span<const std::uint8_t> bytes);

}  // namespace cadeng
