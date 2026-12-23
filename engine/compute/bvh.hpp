// Unified triangle BVH on the CPU: ray queries (watertight Woop-Benthin-Wald),
// point-to-mesh closest point, and dual-BVH mesh-to-mesh distance. Non-owning
// over a caller-held triangle soup (9 doubles per triangle).
#pragma once

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <limits>
#include <optional>
#include <span>
#include <vector>

namespace cadeng {

using Point3 = std::array<double, 3>;

/// Where a ray meets a triangle: how far along it, and which triangle, by its number.
struct Hit {
    double distance;
    std::uint32_t face;
};

/// Nearest point on a mesh to a query point, with its original triangle index.
struct Closest {
    double distance;
    Point3 point;
    std::uint32_t face;
};

/// The point on triangle (a, b, c) closest to p (three.js Triangle.closestPointToPoint).
inline Point3 closest_point_on_triangle(const double* a, const double* b, const double* c, const Point3& p) {
    const double abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
    const double acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
    const double apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];
    const double d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return {a[0], a[1], a[2]};
    const double bpx = p[0] - b[0], bpy = p[1] - b[1], bpz = p[2] - b[2];
    const double d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return {b[0], b[1], b[2]};
    const double vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const double v = d1 / (d1 - d3);
        return {a[0] + abx * v, a[1] + aby * v, a[2] + abz * v};
    }
    const double cpx = p[0] - c[0], cpy = p[1] - c[1], cpz = p[2] - c[2];
    const double d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return {c[0], c[1], c[2]};
    const double vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
        const double w = d2 / (d2 - d6);
        return {a[0] + acx * w, a[1] + acy * w, a[2] + acz * w};
    }
    const double va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
        const double w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return {b[0] + (c[0] - b[0]) * w, b[1] + (c[1] - b[1]) * w, b[2] + (c[2] - b[2]) * w};
    }
    const double denom = 1 / (va + vb + vc);
    const double v = vb * denom, w = vc * denom;
    return {a[0] + abx * v + acx * w, a[1] + aby * v + acy * w, a[2] + abz * v + acz * w};
}

/// Minimum Euclidean distance between two axis-aligned boxes; 0 where they meet or overlap.
inline double aabb_distance(const double* amin, const double* amax, const double* bmin, const double* bmax) {
    double s = 0;
    for (int k = 0; k < 3; ++k) {
        const double d = std::fmax(std::fmax(0.0, bmin[k] - amax[k]), amin[k] - bmax[k]);
        s += d * d;
    }
    return std::sqrt(s);
}

/// Non-owning bounding volume hierarchy over a flat triangle array (9 doubles per triangle).
class Bvh {
public:
    struct Node {
        double min[3], max[3];
        /// Leaf (`second == 0`): triangles order[first..first + count].
        /// Internal (`second != 0`): child indices `first` and `second`, `count` = subtree triangle count.
        std::uint32_t first = 0, second = 0, count = 0;
    };

    Bvh() = default;
    explicit Bvh(std::span<const double> corners);
    /// Build a BVH over a triangle index subset of `corners`.
    Bvh(std::span<const double> corners, std::span<const std::uint32_t> subset);

    bool empty() const { return nodes_.empty(); }

    /// Whether `p` lies inside (or on) the root AABB of this mesh.
    bool in_bounds(const Point3& p) const {
        if (nodes_.empty()) return false;
        const Node& r = nodes_[0];
        return p[0] >= r.min[0] && p[0] <= r.max[0] && p[1] >= r.min[1] && p[1] <= r.max[1] && p[2] >= r.min[2] && p[2] <= r.max[2];
    }

    /// Every triangle the ray from `origin` along `direction` meets from either side,
    /// at a distance in [near, far], sorted by original triangle index `face`.
    void ray_hits(const Point3& origin, const Point3& direction, double near, double far, std::vector<Hit>& out) const;

    /// Whether the ray from `origin` along `direction` hits an odd number of triangles in [near, far] (zero-allocation).
    bool ray_parity(const Point3& origin, const Point3& direction, double near, double far) const;

    /// Whether any triangle matching `match(face)` is hit along `origin` + t * `direction` in [near, far].
    bool ray_any(const Point3& origin, const Point3& direction, double near, double far, const std::function<bool(std::uint32_t)>& match) const;

    /// Nearest triangle hit along `origin` + t * `direction` with distance in [near, far].
    std::optional<Hit> ray_nearest(const Point3& origin, const Point3& direction, double near, double far) const;

    /// Closest point on the mesh to `p`, with the original triangle index `face`.
    std::optional<Closest> closest(const Point3& p) const;

    /// Whether any triangle of the mesh lies within `max_dist` of `p` (early-exiting).
    bool near(const Point3& p, double max_dist) const;

    /// Minimum Euclidean distance between this mesh and `other` (0 if any two triangles intersect),
    /// stopping once guaranteed within max(finest, gap * rel_tol).
    double distance_to(const Bvh& other, double finest = 0.005, double rel_tol = 0.02) const;

    /// The same, with where on this mesh, and its triangle: the middle of one that meets `other`, where they meet; or the first
    /// two found within `enough` of each other, where how near is all that is asked; none where none is within `reach`.
    std::optional<Closest> closest_to(const Bvh& other, double finest = 0.005, double rel_tol = 0.02, double enough = 0, double reach = std::numeric_limits<double>::infinity()) const;

    /// Whether any triangle of this mesh lies within `max_dist` of `other` (early-exiting).
    bool within(const Bvh& other, double max_dist) const;

    /// Unit normal of original triangle `face` (zero vector if degenerate).
    Point3 face_normal(std::uint32_t face) const;

private:
    std::span<const double> tris_;
    std::vector<std::uint32_t> order_;
    std::vector<Node> nodes_;
    std::uint32_t build(std::uint32_t lo, std::uint32_t hi, const std::vector<double>& mid, int depth);
};

}  // namespace cadeng
