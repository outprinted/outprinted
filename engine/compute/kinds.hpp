// What a half computes with directly on the engine's CPU implementation:
// rays cast at triangles (RayScene) and pictures drawn (draw), which a half
// reaches directly. Their primary user is `cad`, for its
// walls, insides and pictures: a ray meets a triangle as three.js's
// Ray.intersectTriangle, its watertight test, meets it, and a picture is
// filled with each number a double and each pixel's color and depth a
// float32.
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>
#include <utility>
#include <variant>
#include <vector>

#include "compute/bvh.hpp"

namespace cadeng {

/// A ray from `origin` along `direction`, met from `near` to `far` along it.
struct Ray {
    Point3 origin, direction;
    double near, far;
};

/// Non-owning ray-casting scene over caller-held triangles, backed by `Bvh`.
class RayScene {
public:
    RayScene() = default;
    /// A scene of triangles, nine numbers each (float32 corners, as doubles); caller keeps `corners` alive.
    explicit RayScene(std::span<const double> corners);

    /**
     * Every triangle the ray from `origin` along `direction` meets from
     * either side, at a distance from `near` to `far` from the origin to
     * where it meets it, as three.js's Ray.intersectTriangle and
     * Vector3.distanceTo say, into `out`, by the triangles' numbers.
     */
    void hits(const Point3& origin, const Point3& direction, double near, double far, std::vector<Hit>& out) const;
    /// Whether any triangle matching `match(face)` is hit along `origin` + t * `direction` in [near, far].
    bool any(const Point3& origin, const Point3& direction, double near, double far, const std::function<bool(std::uint32_t)>& match) const;
    /// Each ray's hits, as `hits` gives them, one ray's after another's into `out`, `ends[i]` past ray i's last: a batch, cast at once on the job's threads.
    void cast(std::span<const Ray> rays, std::vector<Hit>& out, std::vector<std::size_t>& ends) const;

private:
    Bvh bvh_;
};

/// A picture as it is drawn: linear RGB, three floats a pixel, each pixel's depth (none: no depth test), and the opaque triangle drawn at each, -1 where none is (none: not kept).
struct Picture {
    int width = 0;
    int height = 0;
    std::vector<float> rgb;
    std::vector<float> depth;
    std::vector<std::int32_t> tri;
};

/// A point on the screen: x and y in pixels, and its depth along the view.
using Screen = std::array<double, 3>;

/// A plane a picture is cut on, pixel by pixel: nothing is drawn where k × w + constant < 0, w being the world coordinate on its axis, as the point's corners have it in perspective.
struct Cut {
    double k = 0;
    double constant = 0;
};

/// A triangle filled: its corners on the screen and its color; cut on the picture's plane where `cut`, its corners' world coordinates on the plane's axis `w`, counted nearer by `lead` of its depth; nothing nearer than `front`; laid over what is there where less than opaque, else drawn there as triangle `id`.
struct Fill {
    Screen a, b, c;
    Point3 shade;
    bool cut = false;
    Point3 w{};
    double lead = 0;
    double front = 0;
    double opacity = 1;
    std::int32_t id = -1;
};

/// A line laid over what is there by `alpha`, where it is in front of it, pulled `bias` of its depth nearer; cut where `cut`, its ends' world coordinates on the plane's axis `wa` and `wb`.
struct Line {
    Screen p, q;
    Point3 color;
    double alpha = 1;
    double bias = 0;
    bool cut = false;
    double wa = 0, wb = 0;
    double front = 0;
};

/// A feature line of a mesh: seen where it is in front of what is drawn, or where what is drawn is one of its triangles (`owners`, -1 past the last), or, within a pixel and a half of depth, one with a corner at either of its ends (`a`, `b`, welded vertices).
struct Crease {
    Screen p, q;
    bool cut = false;
    double wa = 0, wb = 0;
    double front = 0;
    std::array<std::int32_t, 4> owners;
    std::int32_t a = -1, b = -1;
};

/// A mesh's feature lines drawn in `color` by `alpha`: `vertex` the welded vertex of each corner of the triangles drawn (t × 3 + k), `per_pixel` a pixel's size at unit depth.
struct Creases {
    std::span<const Crease> lines;
    std::span<const std::int32_t> vertex;
    double per_pixel = 0;
    Point3 color{};
    double alpha = 1;
};

/// What a picture is drawn with: triangles filled, lines, or a mesh's feature lines.
using Step = std::variant<std::span<const Fill>, std::span<const Line>, Creases>;

/// The steps drawn on the picture, each step's primitives in their order, as the one before them left it, every one cut on `cut`.
void draw(Picture& picture, std::span<const Step> steps, const Cut& cut);

}  // namespace cadeng
