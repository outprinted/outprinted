#include "pictures.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdio>
#include <functional>
#include <limits>
#include <map>
#include <numbers>
#include <optional>
#include <stdexcept>
#include <string>

#include "compute/bvh.hpp"
#include "compute/kinds.hpp"
#include "core/font.hpp"
#include "core/images.hpp"
#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/text.hpp"
#include "fit.hpp"
#include "measure.hpp"
#include "solids.hpp"
#include "viewport.hpp"

namespace cad {

using namespace cadeng;

namespace {

using cadeng::Picture;
using cadeng::Screen;

/// An sRGB hex color as linear rgb.
Vec3 lin(std::uint32_t hex) {
    char s[8];
    std::snprintf(s, sizeof s, "#%06x", hex);
    return linear_of(s);
}

Vec3 norm(const Vec3& v) {
    const double h = std::hypot(v[0], v[1], v[2]);
    const double l = h == 0 || std::isnan(h) ? 1 : h;
    return {v[0] / l, v[1] / l, v[2] / l};
}


const Vec3 BACKGROUND = lin(0x15171b);
const Vec3 KEY_LIGHT = norm({1, -1.4, 2});
const Vec3 FILL_LIGHT = norm({-1.4, 1, -0.4});
const Vec3 FILL_TINT = lin(0x99bbff);
const Vec3 EDGE = lin(0x0a0c10);
constexpr double EDGE_ALPHA = 0.55;
/// Where the plane passes through the material, in the section view.
const Vec3 CUT_LINE = lin(0xffb454);
const Vec3 GRID_MAJOR = lin(0x2a2e36);
const Vec3 GRID_MINOR = lin(0x1d2026);
/// tan(FOV / 2), FOV 45°.
const double TAN_HALF_FOV = std::tan(45 * std::numbers::pi / 360);
/// The viewport's mark color.
const Vec3 MARK = lin(0xff5a5a);
const Vec3 WHITE = lin(0xffffff);
const Vec3 INK = lin(0x0b0c0e);
const Vec3 TENTHS = lin(0xffd54a);
const Vec3 CAPTION_INK = lin(0xaab2c0);
constexpr int CAPTION_HEIGHT = 22;
constexpr int CAPTION_SCALE = 2;
/// How much nearer the face seen from behind counts, as a share of its depth, through a cut.
constexpr double INSIDE_LEAD = 3e-4;
/// The triangles a line keeps at most.
constexpr std::size_t OWNERS = 4;
/// Where a pause's picture looks from.
constexpr Vec3 CUT_VIEW = {0.08, -0.3, 1};

const char* const VIEW_NAMES[] = {"isometric", "top", "front", "left", "section", "bottom", "back", "right"};

Vec3 isometric_from(std::string_view corner) { return {corner.ends_with("right") ? 1.0 : -1.0, corner.starts_with("front") ? -1.2 : 1.2, 0.9}; }

/// A view's viewpoint by its name; none for a name that is no view's (the section's is made apart).
std::optional<Vec3> viewpoint(std::string_view name) {
    if (name == "isometric") return isometric_from("front-right");
    if (name == "top") return Vec3{0, 0, 1};
    if (name == "front") return Vec3{0, -1, 0};
    if (name == "left") return Vec3{-1, 0, 0};
    if (name == "bottom") return Vec3{0, 0, -1};
    if (name == "back") return Vec3{0, 1, 0};
    if (name == "right") return Vec3{1, 0, 0};
    return std::nullopt;
}

/// An 8-bit sRGB channel, 0 to 1, as linear light, once per value.
const std::array<double, 256> LINEAR = [] {
    std::array<double, 256> out{};
    for (int v = 0; v < 256; ++v) {
        const double c = v / 255.0;
        out[static_cast<std::size_t>(v)] = f32(c <= 0.04045 ? c / 12.92 : std::pow((c + 0.055) / 1.055, 2.4));
    }
    return out;
}();

/// Under this brightest channel, in linear light, a color's faces in shadow are lit to within about twice the background's light: it is lifted by gray before it is shaded, black by DARK_FLOOR (the viewport without Finishes, ui/cad/viewportScene.ts DARK and DARK_FLOOR, the same).
constexpr double DARK = 0.12;
constexpr double DARK_FLOOR = 0.06;

/**
 * The albedo a color is shaded with: as it is, unless it is so dark that
 * its faces would be lit to about the background's shade (a part in a black
 * filament would read as a silhouette); then lifted by
 * gray, by DARK_FLOOR for black and less the lighter it is, to nothing at
 * DARK: charcoal, its faces apart by their light, its edges darker, and two
 * dark colors still apart. For drawing only: a part's color in its report
 * and its files is the program's.
 */
Vec3 shaded(const Vec3& c) {
    const double m = std::fmax(std::fmax(c[0], c[1]), c[2]);
    if (m >= DARK) return c;
    const double lift = DARK_FLOOR * (1 - m / DARK);
    return {c[0] + lift, c[1] + lift, c[2] + lift};
}

/// Linear to 8-bit sRGB, rounded to the nearest, by the least float of each byte, which it never gives less of for more light.
int srgb_of(double v) {
    const double c = std::fmin(1, std::fmax(0, v));
    const double s = c <= 0.0031308 ? c * 12.92 : 1.055 * std::pow(c, 1 / 2.4) - 0.055;
    return static_cast<int>(std::round(s * 255));
}

const std::array<float, 256> SRGB_FROM = [] {
    std::array<float, 256> from{};
    const std::uint32_t one = std::bit_cast<std::uint32_t>(1.0f);
    for (int b = 1; b < 256; ++b) {
        std::uint32_t lo = 0, hi = one;
        while (lo < hi) {
            const std::uint32_t mid = lo + (hi - lo) / 2;
            if (srgb_of(std::bit_cast<float>(mid)) >= b) hi = mid;
            else lo = mid + 1;
        }
        from[static_cast<std::size_t>(b)] = std::bit_cast<float>(lo);
    }
    return from;
}();

std::uint8_t srgb(float v) {
    if (!(v > 0)) return 0;
    return static_cast<std::uint8_t>(std::upper_bound(SRGB_FROM.begin() + 1, SRGB_FROM.end(), v) - SRGB_FROM.begin() - 1);
}

void set(Picture& t, std::size_t pixel, const Vec3& color) {
    for (std::size_t k = 0; k < 3; ++k) t.rgb[pixel * 3 + k] = static_cast<float>(color[k]);
}

constexpr int MAX_PICTURE_DIM = 16384;

Picture blank(int width, int height, bool depth) {
    width = std::clamp(width, 1, MAX_PICTURE_DIM);
    height = std::clamp(height, 1, MAX_PICTURE_DIM);
    Picture t;
    t.width = width;
    t.height = height;
    t.rgb.resize(static_cast<std::size_t>(width) * static_cast<std::size_t>(height) * 3);
    for (std::size_t i = 0; i < static_cast<std::size_t>(width) * static_cast<std::size_t>(height); ++i) set(t, i, BACKGROUND);
    if (depth) {
        t.depth.assign(static_cast<std::size_t>(width) * static_cast<std::size_t>(height), std::numeric_limits<float>::infinity());
        t.tri.assign(static_cast<std::size_t>(width) * static_cast<std::size_t>(height), -1);
    }
    return t;
}

/* ------------------------------------------------------------ scene */

struct Scene {
    MeshP mesh;
    std::size_t count = 0;
    /// Per triangle: its unit normal, its albedo as it is shaded, and its opacity where any is less than solid; float32 values.
    std::vector<double> normals, albedo, alpha;
    /// Crease and boundary edges, both ends; each one's triangles and its ends as welded vertices; the welded vertex of each corner.
    std::vector<double> edges;
    std::vector<std::int32_t> owners, ends, vertex;
    Vec3 min{}, max{}, center{};
    double radius = 0;
};

Scene empty_scene() {
    Scene s;
    s.min = lowest();
    s.max = highest();
    return s;
}

Scene prepare(const MeshP& mesh, bool with_alpha = true) {
    Scene s;
    s.mesh = mesh;
    s.count = mesh->count;
    const double* tris = mesh->tris.data();
    s.normals.resize(s.count * 3);
    s.albedo.resize(s.count * 3);
    s.min = lowest();
    s.max = highest();
    double n[3];
    // Adjacent triangles usually share a color; cache the last shaded albedo to avoid per-triangle palette mutex locks.
    Color last_color = 0;
    Vec3 last_shaded = shaded(light_of(0));
    for (std::size_t t = 0; t < s.count; ++t) {
        grow_box(s.min, s.max, tris, t);
        tri_normal(tris, t, n);
        const Color col = mesh->colors[t];
        if (col != last_color) {
            last_color = col;
            last_shaded = shaded(light_of(col));
        }
        for (std::size_t k = 0; k < 3; ++k) {
            s.normals[t * 3 + k] = f32(n[k]);
            s.albedo[t * 3 + k] = f32(last_shaded[k]);
        }
    }
    s.center = {(s.min[0] + s.max[0]) / 2, (s.min[1] + s.max[1]) / 2, (s.min[2] + s.max[2]) / 2};
    s.radius = std::fmax(1e-3, std::hypot(s.max[0] - s.min[0], s.max[1] - s.min[1], s.max[2] - s.min[2]) / 2);
    // Each triangle's opacity, from its face's look, where any is less than solid.
    if (with_alpha && mesh->faces && mesh->looks) {
        bool clear = false;
        for (const auto& l : *mesh->looks) clear = clear || (l && l->alpha && *l->alpha < 1);
        if (clear) {
            s.alpha.resize(s.count);
            for (std::size_t t = 0; t < s.count; ++t) {
                const std::int32_t f = (*mesh->faces)[t];
                const auto& l = f >= 0 && static_cast<std::size_t>(f) < mesh->looks->size() ? (*mesh->looks)[static_cast<std::size_t>(f)] : nullptr;
                s.alpha[t] = f32(l && l->alpha ? *l->alpha : 1);
            }
        }
    }
    // The lines the viewport draws, with each one's triangles and ends.
    if (s.count <= EDGE_LIMIT) {
        const Weld& w = mesh->weld();
        s.vertex = w.vertex;
        const auto corners = creases(w, s.normals);
        s.edges.resize(corners.size() * 6);
        s.owners.assign(corners.size() * OWNERS, -1);
        s.ends.resize(corners.size() * 2);
        for (std::size_t i = 0; i < corners.size(); ++i) {
            const std::int32_t c = corners[i], d = next_corner(c);
            for (std::size_t k = 0; k < 3; ++k) {
                s.edges[i * 6 + k] = tris[static_cast<std::size_t>(c) * 3 + k];
                s.edges[i * 6 + 3 + k] = tris[static_cast<std::size_t>(d) * 3 + k];
            }
            s.ends[i * 2] = w.vertex[static_cast<std::size_t>(c)];
            s.ends[i * 2 + 1] = w.vertex[static_cast<std::size_t>(d)];
            const std::int32_t e = w.edge[static_cast<std::size_t>(c)];
            for (std::int32_t k = 0; k < static_cast<std::int32_t>(OWNERS) && w.start[static_cast<std::size_t>(e)] + k < w.start[static_cast<std::size_t>(e) + 1]; ++k)
                s.owners[i * OWNERS + static_cast<std::size_t>(k)] = w.corners[static_cast<std::size_t>(w.start[static_cast<std::size_t>(e)] + k)] / 3;
        }
    }
    return s;
}

/* ------------------------------------------------------------ camera */

struct Camera {
    Vec3 pos, right, up, forward;
    double tanX, tanY;
    int width, height;
};

/// The camera's right and up for a view from `dir`, Z up on screen; looking straight down, +Y.
void axes(const Vec3& dir, Vec3& forward, Vec3& right, Vec3& up) {
    forward = {-dir[0], -dir[1], -dir[2]};
    Vec3 world{0, 0, 1};
    const Vec3 c = cross(forward, world);
    if (std::hypot(c[0], c[1], c[2]) < 1e-6) world = {0, 1, 0};
    right = norm(cross(forward, world));
    up = norm(cross(right, forward));
}

Camera camera(const Vec3& center, double radius, const Vec3& dir, int width, int height, double distance = 3) {
    const Vec3 d = norm(dir);
    Camera cam;
    cam.pos = {center[0] + d[0] * radius * distance, center[1] + d[1] * radius * distance, center[2] + d[2] * radius * distance};
    axes(d, cam.forward, cam.right, cam.up);
    cam.tanY = TAN_HALF_FOV;
    cam.tanX = cam.tanY * (static_cast<double>(width) / height);
    cam.width = width;
    cam.height = height;
    return cam;
}

Screen project(const Camera& cam, double x, double y, double z) {
    const double px = x - cam.pos[0], py = y - cam.pos[1], pz = z - cam.pos[2];
    const double depth = px * cam.forward[0] + py * cam.forward[1] + pz * cam.forward[2];
    const double vx = px * cam.right[0] + py * cam.right[1] + pz * cam.right[2];
    const double vy = px * cam.up[0] + py * cam.up[1] + pz * cam.up[2];
    const double w = cam.width, h = cam.height;
    return {(vx / (depth * cam.tanX)) * (w / 2) + w / 2, h / 2 - (vy / (depth * cam.tanY)) * (h / 2), depth};
}
Screen project(const Camera& cam, const Vec3& p) { return project(cam, p[0], p[1], p[2]); }

/* ------------------------------------------------------------ section */

struct Section {
    int axis;
    double offset;
    /// 0 uses default keep_of(axis); +1 keeps >= offset; -1 keeps <= offset.
    int keep = 0;
};

/// Which half stays, and the direction the section is seen from (section.ts CUT).
int keep_of(const Section& plane) { return plane.keep != 0 ? plane.keep : (plane.axis == 2 ? -1 : 1); }
Vec3 section_dir(const Section& plane) {
    const int k = keep_of(plane);
    return plane.axis == 0 ? Vec3{-static_cast<double>(k), 0, 0} : plane.axis == 1 ? Vec3{0, -static_cast<double>(k), 0} : Vec3{0, 0, -static_cast<double>(k)};
}
const char* axis_name(int axis) { return axis == 0 ? "x" : axis == 1 ? "y" : "z"; }

/// A plane that misses the part moved to the part's middle on its axis.
Section resolve_section(const Section& plane, const Vec3& min, const Vec3& max) {
    const int i = plane.axis;
    if (plane.offset >= min[i] && plane.offset <= max[i]) return plane;
    return {plane.axis, std::round(((min[i] + max[i]) / 2) * 100) / 100, plane.keep};
}

/// The section's camera: face-on along the plane's axis, far off and narrow, framed on what the cut leaves.
Camera section_camera(const Scene& scene, const Section& plane, int width, int height) {
    const int i = plane.axis, keep = keep_of(plane);
    Vec3 lo = scene.min, hi = scene.max;
    if (keep > 0) lo[i] = std::fmax(lo[i], plane.offset);
    else hi[i] = std::fmin(hi[i], plane.offset);
    Vec3 at;
    for (int k = 0; k < 3; ++k) at[k] = k == i ? plane.offset : (lo[k] + hi[k]) / 2;
    const double radius = std::fmax(scene.count == 0 ? 15.0 : 1e-3, std::hypot(scene.max[0] - scene.min[0], scene.max[1] - scene.min[1], scene.max[2] - scene.min[2]) / 2);
    const double before = std::fmax(0, keep > 0 ? plane.offset - scene.min[i] : scene.max[i] - plane.offset);
    const int u = i == 0 ? 1 : 0, v = i == 2 ? 1 : 2;
    const double aspect = static_cast<double>(width) / height;
    const double half = std::fmax(std::fmax((hi[v] - lo[v]) / 2, (hi[u] - lo[u]) / 2 / aspect), radius * 0.02) * 1.08;
    const double distance = before + 10 * radius;
    Camera cam = camera(at, 1, section_dir(plane), width, height, distance);
    cam.tanX = (half / distance) * aspect;
    cam.tanY = half / distance;
    return cam;
}

/* ------------------------------------------------------------ render */

struct Lights {
    Vec3 key = KEY_LIGHT, fill = FILL_LIGHT;
};

/// The lights on the viewer's side of the part, turned over on each axis the view is from the other side of. Where they stood still, what is seen from the left, the back or
/// below, and a section across X, was in their shade: a dark part's faces there were a third of the way from the background to what they are from the front.
Lights lights_of(const Camera& cam) {
    Lights on;
    for (std::size_t k = 0; k < 3; ++k) {
        if (cam.forward[k] * KEY_LIGHT[k] < 1e-9) continue;
        on.key[k] = -on.key[k];
        on.fill[k] = -on.fill[k];
    }
    return on;
}

/// A render of the scene from the camera, cut on `section` where there is one, but for the triangles from `uncut` on; nothing nearer than `front` drawn.
Picture render(const Scene& scene, const Camera& cam, const std::optional<Section>& section = std::nullopt, double uncut = INF, double front = 0) {
    Picture target = blank(cam.width, cam.height, true);
    const double near = scene.radius * 0.01;
    const Lights on = lights_of(cam);
    cadeng::Cut cut;
    const int axis = section ? section->axis : 0;
    if (section) {
        cut.k = keep_of(*section);
        cut.constant = -cut.k * section->offset;
    }
    // The ground grid: 10 mm squares on z = 0, larger for a big part, ten times larger again past 500 a side. Its squares
    // grew no further than 100 mm, so a part 10^11 mm across, or one stray corner as far, asked for billions of lines and
    // took the engine past its memory in seconds; a grid of no finite size is none.
    std::vector<cadeng::Line> grid;
    if (const double extent = std::fmax(200, std::ceil((scene.radius * 3) / 50) * 50); std::isfinite(extent)) {
        double step = extent >= 1000 ? 100 : 10;
        while (extent / step > 500) step *= 10;
        for (double v = -extent; v <= extent; v += step) {
            const Vec3& color = v == 0 ? GRID_MAJOR : GRID_MINOR;
            const Screen a = project(cam, v, -extent, 0), b = project(cam, v, extent, 0);
            if (a[2] >= near && b[2] >= near) grid.push_back({a, b, color, 1, 1});
            const Screen c = project(cam, -extent, v, 0), d = project(cam, extent, v, 0);
            if (c[2] >= near && d[2] >= near) grid.push_back({c, d, color, 1, 1});
        }
    }
    const double* tris = scene.mesh ? scene.mesh->tris.data() : nullptr;
    std::vector<cadeng::Fill> solid, through;
    const auto draw = [&](std::vector<cadeng::Fill>& fills, std::size_t t, double opacity) {
        const std::size_t o = t * 9;
        const bool cuts = section && static_cast<double>(t) < uncut;
        if (cuts) {
            bool kept = false;
            for (std::size_t c = 0; c < 3 && !kept; ++c)
                if (cut.k * tris[o + c * 3 + static_cast<std::size_t>(axis)] + cut.constant >= 0) kept = true;
            if (!kept) return;
        }
        const Screen a = project(cam, tris[o], tris[o + 1], tris[o + 2]);
        const Screen b = project(cam, tris[o + 3], tris[o + 4], tris[o + 5]);
        const Screen c = project(cam, tris[o + 6], tris[o + 7], tris[o + 8]);
        if (a[2] < near || b[2] < near || c[2] < near) return;
        if (a[2] < front && b[2] < front && c[2] < front) return;
        double nx = scene.normals[t * 3], ny = scene.normals[t * 3 + 1], nz = scene.normals[t * 3 + 2];
        const double toCam = (cam.pos[0] - tris[o]) * nx + (cam.pos[1] - tris[o + 1]) * ny + (cam.pos[2] - tris[o + 2]) * nz;
        if (toCam < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
        }
        const double key = std::fmax(0, nx * on.key[0] + ny * on.key[1] + nz * on.key[2]);
        const double fill = std::fmax(0, nx * on.fill[0] + ny * on.fill[1] + nz * on.fill[2]);
        cadeng::Fill f;
        f.a = a;
        f.b = b;
        f.c = c;
        for (std::size_t i = 0; i < 3; ++i) f.shade[i] = std::fmin(1, scene.albedo[t * 3 + i] * (0.3 + 0.7 * key + 0.25 * fill * FILL_TINT[i]));
        if (cuts) {
            f.cut = true;
            f.w = {tris[o + static_cast<std::size_t>(axis)], tris[o + 3 + static_cast<std::size_t>(axis)], tris[o + 6 + static_cast<std::size_t>(axis)]};
            f.lead = toCam < 0 ? INSIDE_LEAD : 0;
        }
        f.front = front;
        f.opacity = opacity;
        f.id = static_cast<std::int32_t>(t);
        fills.push_back(f);
    };
    std::vector<std::size_t> clear;
    for (std::size_t t = 0; t < scene.count; ++t) {
        if (!scene.alpha.empty() && scene.alpha[t] < 1) clear.push_back(t);
        else draw(solid, t, 1);
    }
    std::vector<cadeng::Crease> lines;
    {
        for (std::size_t e = 0; e < scene.edges.size(); e += 6) {
            const Screen p = project(cam, scene.edges[e], scene.edges[e + 1], scene.edges[e + 2]);
            const Screen q = project(cam, scene.edges[e + 3], scene.edges[e + 4], scene.edges[e + 5]);
            if (p[2] < near || q[2] < near) continue;
            cadeng::Crease l;
            l.p = p;
            l.q = q;
            if (section) {
                l.cut = true;
                l.wa = scene.edges[e + static_cast<std::size_t>(axis)];
                l.wb = scene.edges[e + 3 + static_cast<std::size_t>(axis)];
            }
            l.front = front;
            const std::size_t line = e / 6;
            for (std::size_t k = 0; k < OWNERS; ++k) l.owners[k] = scene.owners[line * OWNERS + k];
            l.a = scene.ends[line * 2];
            l.b = scene.ends[line * 2 + 1];
            lines.push_back(l);
        }
    }
    // A see-through piece last, its farthest triangles first.
    if (!clear.empty()) {
        std::vector<std::pair<double, std::size_t>> far;
        for (const std::size_t t : clear) {
            double d = 0;
            for (std::size_t k = 0; k < 3; ++k) d = d + ((tris[t * 9 + k] + tris[t * 9 + 3 + k] + tris[t * 9 + 6 + k]) / 3 - cam.pos[k]) * cam.forward[k];
            far.emplace_back(d, t);
        }
        std::stable_sort(far.begin(), far.end(), [](const auto& x, const auto& y) { return cadeng::greater_double(x.first, y.first); });
        for (const auto& [d, t] : far) draw(through, t, scene.alpha[t]);
    }
    // The exact outline of the material on the section plane.
    std::vector<cadeng::Line> profile;
    if (section) {
        const double count = std::fmin(uncut, static_cast<double>(scene.count));
        for (std::size_t i = 0; static_cast<double>(i) < count; ++i) {
            const std::size_t o = i * 9;
            double d[3];
            for (std::size_t c = 0; c < 3; ++c) d[c] = cut.k * tris[o + c * 3 + static_cast<std::size_t>(axis)] + cut.constant;
            Vec3 pts[3];
            int npts = 0;
            for (std::size_t e = 0; e < 3; ++e) {
                const std::size_t f = (e + 1) % 3;
                if ((d[e] < 0) == (d[f] < 0)) continue;
                const double s = d[e] / (d[e] - d[f]);
                Vec3 p;
                for (std::size_t k = 0; k < 3; ++k) p[k] = tris[o + e * 3 + k] + (tris[o + f * 3 + k] - tris[o + e * 3 + k]) * s;
                pts[npts++] = p;
            }
            if (npts != 2) continue;
            const Screen p = project(cam, pts[0]), q = project(cam, pts[1]);
            if (p[2] < near || q[2] < near) continue;
            // Two pixels wide, so the profile survives the downscale a model applies.
            profile.push_back({p, q, CUT_LINE, 1, 0.99});
            profile.push_back({{p[0] + 1, p[1], p[2]}, {q[0] + 1, q[1], q[2]}, CUT_LINE, 1, 0.99});
        }
    }
    const cadeng::Step steps[] = {std::span<const cadeng::Line>(grid), std::span<const cadeng::Fill>(solid), cadeng::Creases{lines, scene.vertex, (2 * cam.tanY) / cam.height, EDGE, EDGE_ALPHA}, std::span<const cadeng::Fill>(through), std::span<const cadeng::Line>(profile)};
    cadeng::draw(target, steps, cut);
    return target;
}

/* ------------------------------------------------------------ marks */

void line(Picture& t, const Screen& p, const Screen& q, const Vec3& color, double alpha, double bias) {
    const cadeng::Line one{p, q, color, alpha, bias};
    const cadeng::Step steps[] = {std::span<const cadeng::Line>(&one, 1)};
    cadeng::draw(t, steps, {});
}

/// A disc of `color`, laid over what is there by `alpha`.
void disc(Picture& t, double cx, double cy, double r, const Vec3& color, double alpha = 1) {
    if (std::isnan(cx) || std::isnan(cy) || std::isnan(r)) return;
    for (double y = std::floor(cy - r); y <= std::ceil(cy + r); ++y)
        for (double x = std::floor(cx - r); x <= std::ceil(cx + r); ++x) {
            const double dx = x + 0.5 - cx, dy = y + 0.5 - cy;
            if (x < 0 || y < 0 || x >= t.width || y >= t.height || dx * dx + dy * dy > r * r) continue;
            float* rgb = t.rgb.data() + (static_cast<std::size_t>(y) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(x)) * 3;
            for (std::size_t k = 0; k < 3; ++k) rgb[k] = static_cast<float>(rgb[k] + (color[k] - rgb[k]) * alpha);
        }
}

void ring(Picture& t, double cx, double cy, double outer, double inner, const Vec3& color) {
    if (std::isnan(cx) || std::isnan(cy) || std::isnan(outer)) return;
    for (double y = std::floor(cy - outer); y <= std::ceil(cy + outer); ++y)
        for (double x = std::floor(cx - outer); x <= std::ceil(cx + outer); ++x) {
            const double dx = x + 0.5 - cx, dy = y + 0.5 - cy, d = dx * dx + dy * dy;
            if (x < 0 || y < 0 || x >= t.width || y >= t.height || d > outer * outer || d < inner * inner) continue;
            set(t, static_cast<std::size_t>(y) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(x), color);
        }
}

/// A ring round the place a step is about, red on a white edge, with a dot at its middle.
void draw_ring(Picture& t, const Camera& cam, const Vec3& at) {
    const Screen p = project(cam, at);
    const double r = std::round(std::min(t.width, t.height) * 0.05);
    ring(t, p[0], p[1], r + 3.5, r - 3.5, WHITE);
    ring(t, p[0], p[1], r + 2, r - 2, MARK);
    disc(t, p[0], p[1], 5, WHITE);
    disc(t, p[0], p[1], 3.5, MARK);
}

/// A line of the pixel font with its top left at (x, y), on a dark box so it reads on any photo.
void text(Picture& t, std::string_view s, double x, double y, int scale, const Vec3& color) {
    const double x0 = std::round(x), y0 = std::round(y);
    const std::vector<std::uint32_t> points = *code_points(s, false);
    const double w = static_cast<double>(points.size() * 6 * static_cast<std::size_t>(scale)), h = 7.0 * scale;
    for (double yy = y0 - scale; yy < y0 + h + scale; ++yy)
        for (double xx = x0 - scale; xx < x0 + w; ++xx)
            if (xx >= 0 && yy >= 0 && xx < t.width && yy < t.height) set(t, static_cast<std::size_t>(yy) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(xx), INK);
    letter(points, scale, [&](int dx, int dy) {
        const double px = x0 + dx, py = y0 + dy;
        if (px >= 0 && py >= 0 && px < t.width && py < t.height) set(t, static_cast<std::size_t>(py) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(px), color);
    });
}

/// A line of text centered in the strip `w` wide whose top is at (x0, y0); a character the font lacks is a space.
void caption(Picture& t, std::string_view s, int x0, int y0, int w) {
    const std::vector<std::uint32_t> points = *code_points(s, false);
    const int left = x0 + static_cast<int>(std::fmax(0, std::floor((w - (static_cast<double>(points.size()) * 6 * CAPTION_SCALE - CAPTION_SCALE)) / 2)));
    const int top = y0 + (CAPTION_HEIGHT - 7 * CAPTION_SCALE) / 2;
    letter(points, CAPTION_SCALE, [&](int dx, int dy) {
        const int x = left + dx, y = top + dy;
        if (x < x0 + w && x < t.width && y < t.height) set(t, static_cast<std::size_t>(y) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(x), CAPTION_INK);
    });
}

/// How many views a sheet puts in a row: two rows at most (shapes.ts sheetColumns, which words the sheet's layout).
int sheet_columns(std::size_t views) { return static_cast<int>(std::min<double>(static_cast<double>(views), std::max(2.0, std::ceil(static_cast<double>(views) / 2)))); }

/// The pictures side by side, `cols` to a row, each with its name in a caption strip under it.
Picture tile(const std::vector<Picture>& targets, const std::vector<std::string>& labels, int cols) {
    const int gap = 4;
    const int w = targets[0].width, h = targets[0].height;
    const int cell = h + CAPTION_HEIGHT;
    const int rows = static_cast<int>(std::ceil(static_cast<double>(targets.size()) / cols));
    const int width = cols * w + (cols - 1) * gap, height = rows * cell + (rows - 1) * gap;
    Picture sheet = blank(width, height, false);
    for (std::size_t n = 0; n < targets.size(); ++n) {
        const int x0 = static_cast<int>(n % static_cast<std::size_t>(cols)) * (w + gap);
        const int y0 = static_cast<int>(n / static_cast<std::size_t>(cols)) * (cell + gap);
        for (int y = 0; y < h; ++y) std::copy_n(targets[n].rgb.begin() + static_cast<std::ptrdiff_t>(y) * w * 3, w * 3, sheet.rgb.begin() + (static_cast<std::ptrdiff_t>(y0 + y) * width + x0) * 3);
        caption(sheet, labels[n], x0, y0 + h, w);
    }
    return sheet;
}

/// A picture shrunk to fit width × height, whole, on the background, each pixel the average of those it covers.
Picture fit_into(const Picture& src, int width, int height) {
    Picture out = blank(width, height, false);
    const double s = std::fmin(std::fmin(static_cast<double>(width) / src.width, static_cast<double>(height) / src.height), 1);
    const double w = std::fmax(1, std::round(src.width * s)), h = std::fmax(1, std::round(src.height * s));
    const double x0 = std::floor((width - w) / 2), y0 = std::floor((height - h) / 2);
    for (double y = 0; y < h; ++y) {
        const double sy0 = std::floor(y / s), sy1 = std::fmin(src.height, std::fmax(sy0 + 1, std::floor((y + 1) / s)));
        for (double x = 0; x < w; ++x) {
            const double sx0 = std::floor(x / s), sx1 = std::fmin(src.width, std::fmax(sx0 + 1, std::floor((x + 1) / s)));
            double r = 0, g = 0, b = 0, n = 0;
            for (double yy = sy0; yy < sy1; ++yy)
                for (double xx = sx0; xx < sx1; ++xx) {
                    const std::size_t i = (static_cast<std::size_t>(yy) * static_cast<std::size_t>(src.width) + static_cast<std::size_t>(xx)) * 3;
                    r += src.rgb[i];
                    g += src.rgb[i + 1];
                    b += src.rgb[i + 2];
                    n++;
                }
            const std::size_t o = (static_cast<std::size_t>(y0 + y) * static_cast<std::size_t>(width) + static_cast<std::size_t>(x0 + x)) * 3;
            out.rgb[o] = static_cast<float>(r / n);
            out.rgb[o + 1] = static_cast<float>(g / n);
            out.rgb[o + 2] = static_cast<float>(b / n);
        }
    }
    return out;
}

/* ------------------------------------------------------------ files */

std::string base64(const std::vector<std::uint8_t>& bytes) {
    static const char* abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((bytes.size() + 2) / 3 * 4);
    std::size_t i = 0;
    for (; i + 2 < bytes.size(); i += 3) {
        const std::uint32_t v = (static_cast<std::uint32_t>(bytes[i]) << 16) | (static_cast<std::uint32_t>(bytes[i + 1]) << 8) | bytes[i + 2];
        out += abc[v >> 18];
        out += abc[(v >> 12) & 63];
        out += abc[(v >> 6) & 63];
        out += abc[v & 63];
    }
    if (i < bytes.size()) {
        const std::uint32_t v = (static_cast<std::uint32_t>(bytes[i]) << 16) | (i + 1 < bytes.size() ? static_cast<std::uint32_t>(bytes[i + 1]) << 8 : 0);
        out += abc[v >> 18];
        out += abc[(v >> 12) & 63];
        out += i + 1 < bytes.size() ? abc[(v >> 6) & 63] : '=';
        out += '=';
    }
    return out;
}

std::vector<std::uint8_t> unbase64(std::string_view s) {
    std::vector<std::uint8_t> out;
    out.reserve((s.size() * 3) / 4);
    std::uint32_t v = 0;
    int n = 0;
    for (const char c : s) {
        const int d = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
        if (d < 0) continue;
        v = (v << 6) | static_cast<std::uint32_t>(d);
        if (++n == 4) {
            out.push_back(static_cast<std::uint8_t>(v >> 16));
            out.push_back(static_cast<std::uint8_t>(v >> 8));
            out.push_back(static_cast<std::uint8_t>(v));
            v = 0;
            n = 0;
        }
    }
    if (n == 3) {
        out.push_back(static_cast<std::uint8_t>(v >> 10));
        out.push_back(static_cast<std::uint8_t>(v >> 2));
    } else if (n == 2) {
        out.push_back(static_cast<std::uint8_t>(v >> 4));
    }
    return out;
}

/// The picture as 8-bit sRGB rows, `channels` a pixel (4 with opaque alpha).
std::vector<std::uint8_t> encoded_rows(const Picture& t, int channels) {
    const std::size_t n = static_cast<std::size_t>(t.width) * static_cast<std::size_t>(t.height);
    std::vector<std::uint8_t> out(n * static_cast<std::size_t>(channels));
    for (std::size_t i = 0; i < n; ++i) {
        for (std::size_t k = 0; k < 3; ++k) out[i * static_cast<std::size_t>(channels) + k] = srgb(t.rgb[i * 3 + k]);
        if (channels == 4) out[i * 4 + 3] = 255;
    }
    return out;
}

std::vector<std::uint8_t> png_bytes(const Picture& t) {
    const auto rows = encoded_rows(t, 3);
    return cadeng::write_png(rows.data(), static_cast<std::size_t>(t.width), static_cast<std::size_t>(t.height), 3);
}

std::string png_url(const Picture& t) { return "data:image/png;base64," + base64(png_bytes(t)); }

std::string jpeg_url(const Picture& t) {
    const auto rows = encoded_rows(t, 4);
    return "data:image/jpeg;base64," + base64(cadeng::write_jpeg(rows.data(), static_cast<std::size_t>(t.width), static_cast<std::size_t>(t.height), 88));
}

/// Pixels read back into linear light: a PNG of these pictures, or a person's photo, each channel by LINEAR.
Picture linear_from(const cadeng::Pixels& p, bool depth) {
    Picture t;
    t.width = static_cast<int>(p.width);
    t.height = static_cast<int>(p.height);
    t.rgb.resize(p.width * p.height * 3);
    for (std::size_t i = 0; i < p.width * p.height; ++i)
        for (std::size_t k = 0; k < 3; ++k) t.rgb[i * 3 + k] = static_cast<float>(LINEAR[p.rgba[i * 4 + k]]);
    if (depth) t.depth.assign(p.width * p.height, std::numeric_limits<float>::infinity());
    return t;
}

Picture decode_png(std::string_view url) {
    const auto bytes = unbase64(url.substr(url.find(',') + 1));
    cadeng::Pixels p;
    std::string why;
    if (!cadeng::read_png(bytes, p, why)) throw std::runtime_error("a picture made before could not be read: " + why);
    return linear_from(p, false);
}

/// The longest side a person's photo is drawn on at, px: a phone's 12 MP photo whole. One of 16,384 px a side, a JPEG
/// of 7 MB, was drawn on at its size, as linear light and its depth, and took the engine's own process to 8.2 GB.
constexpr std::size_t PHOTO_LONGEST = 4096;

/// A person's photo as `photo` read it, in a child of its own (Job::ask): its pixels, drawn on.
Picture photo_of(cadeng::Job& job, std::span<const std::uint8_t> jpeg) {
    const auto read = job.ask("cad.photo", Out::Array{cadeng::Bytes{{jpeg.begin(), jpeg.end()}}});
    const auto rgba = (*read)["rgba"].bytes();
    cadeng::Pixels p{static_cast<std::size_t>((*read)["width"].number()), static_cast<std::size_t>((*read)["height"].number()), {rgba.begin(), rgba.end()}};
    if (p.rgba.size() != p.width * p.height * 4) throw std::runtime_error("the photo could not be read: its pixels came back short");
    return linear_from(p, true);
}

/* ------------------------------------------------------------ the jobs' parts */

Json snapshot(std::string view, std::string url, const std::optional<Section>& section) {
    Json o = Json::Object{{"view", std::move(view)}, {"dataUrl", std::move(url)}};
    if (section) {
        Json::Object s{{"axis", axis_name(section->axis)}, {"offset", section->offset}};
        if (section->keep != 0) s.emplace_back("keep", section->keep > 0 ? "above" : "below");
        o.set("section", std::move(s));
    }
    return o;
}

/// Each picture's data URL, made side by side.
std::vector<std::string> urls(const std::vector<Picture>& pictures, const std::vector<bool>* jpeg = nullptr) {
    std::vector<std::string> out(pictures.size());
    tbb::parallel_for(std::size_t(0), pictures.size(), [&](std::size_t i) { out[i] = jpeg && (*jpeg)[i] ? jpeg_url(pictures[i]) : png_url(pictures[i]); });
    return out;
}

std::optional<Section> section_of(const cadeng::Value& v) {
    if (!v.is_object() || !v["axis"].is_string()) return std::nullopt;
    const std::string_view a = v["axis"].string();
    int keep = 0;
    if (v["keep"].is_string()) {
        const std::string_view k = v["keep"].string();
        if (k == "above" || k == "+") keep = 1;
        else if (k == "below" || k == "-") keep = -1;
    }
    return Section{a == "x" ? 0 : a == "y" ? 1 : 2, v["offset"].number(), keep};
}

int number_or(const cadeng::Value& v, int fallback) {
    if (!v.is_number()) return fallback;
    const double n = v.number();
    return std::isfinite(n) ? std::clamp(static_cast<int>(std::round(n)), 1, MAX_PICTURE_DIM) : fallback;
}

}  // namespace

MeshP crop(const Mesh& m, const Vec3& min, const Vec3& max) {
    const double* src = m.tris.data();
    MeshData out;
    std::vector<std::size_t> from;
    const auto clip_at = [](const std::vector<Vec3>& poly, std::vector<Vec3>& kept, int axis, double at, double side) {
        kept.clear();
        for (std::size_t i = 0; i < poly.size(); ++i) {
            const Vec3 &p = poly[i], &q = poly[(i + 1) % poly.size()];
            const double dp = side * (p[axis] - at), dq = side * (q[axis] - at);
            if (dp >= 0) kept.push_back(p);
            if ((dp > 0 && dq < 0) || (dp < 0 && dq > 0)) {
                const double s = dp / (dp - dq);
                Vec3 c;
                for (int k = 0; k < 3; ++k) c[k] = p[k] + s * (q[k] - p[k]);
                c[axis] = at;
                kept.push_back(c);
            }
        }
    };
    std::vector<double> tris;
    std::vector<Vec3> poly, next;
    poly.reserve(16);
    next.reserve(16);
    for (std::size_t t = 0; t < m.count; ++t) {
        const std::size_t o = t * 9;
        bool apart = false, inside = true;
        for (int a = 0; a < 3 && !apart; ++a) {
            const double lo = std::fmin(std::fmin(src[o + a], src[o + 3 + a]), src[o + 6 + a]);
            const double hi = std::fmax(std::fmax(src[o + a], src[o + 3 + a]), src[o + 6 + a]);
            apart = hi < min[a] || lo > max[a];
            inside = inside && lo >= min[a] && hi <= max[a];
        }
        if (apart) continue;
        if (inside) {
            for (std::size_t i = 0; i < 9; ++i) tris.push_back(src[o + i]);
            from.push_back(t);
            continue;
        }
        poly.assign({{src[o], src[o + 1], src[o + 2]}, {src[o + 3], src[o + 4], src[o + 5]}, {src[o + 6], src[o + 7], src[o + 8]}});
        for (int a = 0; a < 3 && !poly.empty(); ++a) {
            clip_at(poly, next, a, min[a], 1);
            clip_at(next, poly, a, max[a], -1);
        }
        for (std::size_t i = 2; i < poly.size(); ++i) {
            for (const Vec3* p : {&poly[0], &poly[i - 1], &poly[i]})
                for (int k = 0; k < 3; ++k) tris.push_back((*p)[k]);
            from.push_back(t);
        }
    }
    out.count = from.size();
    out.tris.reserve(tris.size());
    for (const double v : tris) out.tris.push_back(f32(v));
    for (const std::size_t t : from) out.colors.push_back(m.colors[t]);
    if (m.faces && m.looks) {
        std::vector<std::int32_t> faces;
        for (const std::size_t t : from) faces.push_back((*m.faces)[t]);
        out.faces = std::move(faces);
        out.looks = m.looks;
    }
    return make(std::move(out));
}

namespace {

/// The camera's frame from `view` aimed at `at`: outside the whole part, `frame` mm from the picture's middle to its top there.
Camera aimed_at(const Scene& scene, const Vec3& at, const Vec3& view, double frame, int width, int height) {
    const Vec3 dir = norm(view);
    Camera cam;
    axes(dir, cam.forward, cam.right, cam.up);
    const double dist = std::hypot(at[0] - scene.center[0], at[1] - scene.center[1], at[2] - scene.center[2]) + scene.radius * 2 + frame;
    cam.tanY = frame / dist;
    cam.tanX = cam.tanY * (static_cast<double>(width) / height);
    cam.pos = {at[0] + dir[0] * dist, at[1] + dir[1] * dist, at[2] + dir[2] * dist};
    cam.width = width;
    cam.height = height;
    return cam;
}

Vec3 vec_of(const cadeng::Value& v) { return {v[0].number(), v[1].number(), v[2].number()}; }

/* ------------------------------------------------------------ ink */

/// How much of a drawing's ink shows where the part hides it.
constexpr double INK_HIDDEN = 0.3;
/// Ink is drawn at this share of its depth, so a stroke laid on the surface is in front of it.
constexpr double INK_LEAD = 0.995;
/// An arrowhead's barbs: how long, in pixels, and how far each turns from the shaft, in radians.
constexpr double BARB = 11;
constexpr double BARB_TURN = 0.45;

/// A stroke of a drawing (shapes.ts Ink): its points in world mm, its color in linear light, whether its last point joins its first, and whether an arrowhead ends it.
struct InkStroke {
    std::vector<Vec3> points;
    Vec3 color;
    bool closed = false;
    bool arrow = false;
};

/// A label of a drawing: its point, its words and its color in linear light.
struct InkLabel {
    Vec3 at;
    std::string text;
    Vec3 color;
};

/// The drawings laid over the pictures; none for a build's own.
struct Ink {
    std::vector<InkStroke> strokes;
    std::vector<InkLabel> labels;
    bool empty() const { return strokes.empty() && labels.empty(); }
};

Ink ink_of(const cadeng::Value& v) {
    Ink ink;
    if (!v.is_object()) return ink;
    if (const cadeng::Value strokes = v["strokes"]; strokes.is_array())
        for (std::size_t i = 0; i < strokes.size(); ++i) {
            const cadeng::Value s = strokes[i];
            InkStroke stroke;
            for (std::size_t k = 0; k < s["points"].size(); ++k) stroke.points.push_back(vec_of(s["points"][k]));
            stroke.color = linear_of(s["color"].string());
            stroke.closed = s["closed"].is_bool() && s["closed"].boolean();
            stroke.arrow = s["arrow"].is_bool() && s["arrow"].boolean();
            if (!stroke.points.empty()) ink.strokes.push_back(std::move(stroke));
        }
    if (const cadeng::Value labels = v["labels"]; labels.is_array())
        for (std::size_t i = 0; i < labels.size(); ++i) ink.labels.push_back({vec_of(labels[i]["at"]), std::string(labels[i]["text"].string()), linear_of(labels[i]["color"].string())});
    return ink;
}

/// The scene framed on the ink as well as the part: a stroke drawn beside it, or a label off it, is in the picture.
void frame_ink(Scene& scene, const Ink& ink) {
    const auto grow = [&scene](const Vec3& p) {
        for (std::size_t k = 0; k < 3; ++k) {
            scene.min[k] = std::fmin(scene.min[k], p[k]);
            scene.max[k] = std::fmax(scene.max[k], p[k]);
        }
    };
    for (const InkStroke& s : ink.strokes)
        for (const Vec3& p : s.points) grow(p);
    for (const InkLabel& l : ink.labels) grow(l.at);
    scene.center = {(scene.min[0] + scene.max[0]) / 2, (scene.min[1] + scene.max[1]) / 2, (scene.min[2] + scene.max[2]) / 2};
    const double span = std::hypot(scene.max[0] - scene.min[0], scene.max[1] - scene.min[1], scene.max[2] - scene.min[2]) / 2;
    // Without a part, a single dot or label has zero span; a 15 mm floor frames it legibly on the 10 mm grid.
    scene.radius = std::fmax(scene.count == 0 ? 15.0 : 1e-3, span);
}

/// The camera a drawing was begun from (drawings.ts Eye), the viewport's: at `from`, looking at `to`, `up` as near up the screen as it can be, its field of view the viewport's; none where it looks nowhere.
std::optional<Camera> eye_camera(const cadeng::Value& eye, int width, int height) {
    if (!eye.is_object() || !eye["from"].is_array() || !eye["to"].is_array() || !eye["up"].is_array()) return std::nullopt;
    const Vec3 from = vec_of(eye["from"]), to = vec_of(eye["to"]), up = vec_of(eye["up"]);
    const Vec3 along{to[0] - from[0], to[1] - from[1], to[2] - from[2]};
    if (!(std::hypot(along[0], along[1], along[2]) > 1e-9)) return std::nullopt;
    Camera cam;
    cam.pos = from;
    const Vec3 side = cross(norm(along), up);
    if (std::hypot(side[0], side[1], side[2]) < 1e-9) {
        axes(norm({-along[0], -along[1], -along[2]}), cam.forward, cam.right, cam.up);
    } else {
        cam.forward = norm(along);
        cam.right = norm(side);
        cam.up = norm(cross(cam.right, cam.forward));
    }
    cam.tanY = TAN_HALF_FOV;
    cam.tanX = cam.tanY * (static_cast<double>(width) / height);
    cam.width = width;
    cam.height = height;
    return cam;
}

/// The ink over a picture from `cam`: each stroke two pixels wide, faint where the part hides it, an arrowhead at its last point where it has one; a stroke of one point a dot on a white rim, faint where the part hides its middle; each label a dot at its point with its words beside it, in capitals; nothing nearer the camera than `nearest`.
void draw_ink(Picture& t, const Camera& cam, const Ink& ink, double nearest) {
    std::vector<cadeng::Line> hidden, seen;
    const auto segment = [&](const Screen& p, const Screen& q, const Vec3& color) {
        // The second pixel across the segment's run, so it is two wide whichever way it runs, as the section's profile is.
        const bool flat = std::fabs(q[0] - p[0]) >= std::fabs(q[1] - p[1]);
        const double dx = flat ? 0 : 1, dy = flat ? 1 : 0;
        const Screen p2{p[0] + dx, p[1] + dy, p[2]}, q2{q[0] + dx, q[1] + dy, q[2]};
        hidden.push_back({p, q, color, INK_HIDDEN, 0});
        hidden.push_back({p2, q2, color, INK_HIDDEN, 0});
        seen.push_back({p, q, color, 1, INK_LEAD});
        seen.push_back({p2, q2, color, 1, INK_LEAD});
    };
    for (const InkStroke& s : ink.strokes) {
        std::vector<Screen> on;
        for (const Vec3& p : s.points) on.push_back(project(cam, p));
        const std::size_t n = on.size();
        const std::size_t segments = s.closed && n > 2 ? n : n - 1;
        for (std::size_t i = 0; i < segments; ++i)
            if (on[i][2] >= nearest && on[(i + 1) % n][2] >= nearest) segment(on[i], on[(i + 1) % n], s.color);
        if (!s.arrow || n < 2) continue;
        // The shaft's way into the head, from a point a few pixels back along it.
        const Screen& tip = on[n - 1];
        std::size_t back = n - 2;
        while (back > 0 && std::hypot(tip[0] - on[back][0], tip[1] - on[back][1]) < 3) --back;
        const double ux = tip[0] - on[back][0], uy = tip[1] - on[back][1], run = std::hypot(ux, uy);
        if (tip[2] < nearest || on[back][2] < nearest || !(run > 0)) continue;
        for (const double turn : {BARB_TURN, -BARB_TURN}) {
            const double c = std::cos(turn), sn = std::sin(turn);
            segment(tip, {tip[0] - (ux * c - uy * sn) / run * BARB, tip[1] - (ux * sn + uy * c) / run * BARB, tip[2]}, s.color);
        }
    }
    const cadeng::Step steps[] = {std::span<const cadeng::Line>(hidden), std::span<const cadeng::Line>(seen)};
    cadeng::draw(t, steps, {});
    for (const InkStroke& s : ink.strokes) {
        if (s.points.size() != 1) continue;
        const Screen p = project(cam, s.points[0]);
        if (p[2] < nearest) continue;
        const long x = std::lround(p[0]), y = std::lround(p[1]);
        const bool hidden = !t.depth.empty() && x >= 0 && y >= 0 && x < t.width && y < t.height && p[2] * INK_LEAD >= t.depth[static_cast<std::size_t>(y) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(x)];
        if (!hidden) disc(t, p[0], p[1], 5.5, WHITE);
        disc(t, p[0], p[1], 4, s.color, hidden ? INK_HIDDEN : 1);
    }
    const int scale = t.width >= 320 ? 2 : 1;
    // The boxes of the labels lettered so far: left, top, right, bottom.
    std::vector<std::array<double, 4>> lettered;
    for (const InkLabel& l : ink.labels) {
        const Screen p = project(cam, l.at);
        if (p[2] < nearest) continue;
        disc(t, p[0], p[1], 4.5, WHITE);
        disc(t, p[0], p[1], 3, l.color);
        // Its words in lines of whole words, each as long as the wider side of the dot holds, so a label longer than the
        // picture is wide is read whole, not cut at its edge; a word longer than that is a line of its own.
        const double advance = 6.0 * scale, width = t.width;
        const auto fits = [&](double room) { return static_cast<std::size_t>(std::fmax(8, std::floor(room / advance))); };
        const std::size_t room = std::max(fits(width - p[0] - 6), fits(p[0] - 6));
        std::vector<std::string> lines;
        std::size_t widest = 0, at = 0;
        const std::string words = upper(l.text);
        while (at < words.size()) {
            std::size_t next = words.find(' ', at);
            if (next == std::string::npos) next = words.size();
            const std::string word = words.substr(at, next - at);
            at = next + 1;
            if (word.empty()) continue;
            if (!lines.empty() && code_points(lines.back(), false)->size() + 1 + code_points(word, false)->size() <= room) lines.back() += " " + word;
            else lines.push_back(word);
            widest = std::max(widest, code_points(lines.back(), false)->size());
        }
        const double w = static_cast<double>(widest) * advance, h = 7.0 * scale, step = h + 3.0 * scale;
        const double block = step * static_cast<double>(lines.size()) - 3.0 * scale;
        // Above the dot and right of it, as a callout, so the ink at its point shows; else above and left, below and right,
        // below and left: the first of those inside the picture and clear of the labels lettered before it, which a
        // model, who cannot turn the part, could not read through each other. Where none is, the first inside it, moved
        // down a line at a time until it is clear, or as it was.
        const double right = p[0] + 6, left = p[0] - 6 - w, above = p[1] - 6 - block, below = p[1] + 6 + scale;
        const double height = t.height;
        const auto inside = [&](double x, double y) { return x >= scale && x + w <= width - scale && y >= scale && y + block <= height - scale; };
        const auto clear = [&](double x, double y) {
            return std::none_of(lettered.begin(), lettered.end(), [&](const std::array<double, 4>& b) { return x < b[2] + 2 * scale && x + w + 2 * scale > b[0] && y < b[3] + 2 * scale && y + block + 2 * scale > b[1]; });
        };
        const std::array<std::array<double, 2>, 4> spots{{{right, above}, {left, above}, {right, below}, {left, below}}};
        double x = std::fmax(scale, std::fmin(right, width - w - scale)), y = above >= scale ? above : below;
        if (const auto open = std::find_if(spots.begin(), spots.end(), [&](const std::array<double, 2>& at) { return inside(at[0], at[1]) && clear(at[0], at[1]); }); open != spots.end()) {
            x = (*open)[0];
            y = (*open)[1];
        } else if (const auto within = std::find_if(spots.begin(), spots.end(), [&](const std::array<double, 2>& at) { return inside(at[0], at[1]); }); within != spots.end()) {
            x = (*within)[0];
            y = (*within)[1];
            for (int tries = 0; tries < 24 && !clear(x, y) && y + step + block <= height - scale; ++tries) y += step;
        }
        lettered.push_back({x, y, x + w, y + block});
        // Dark ink is lettered white on the label's box, so it reads.
        const bool dark = std::fmax(std::fmax(l.color[0], l.color[1]), l.color[2]) < 0.05;
        for (std::size_t i = 0; i < lines.size(); ++i) text(t, lines[i], x, y + step * static_cast<double>(i), scale, dark ? WHITE : l.color);
    }
}

/// A view to picture: its name, the cut it shows where it is a section, and its camera.
struct Made {
    std::string view;
    std::optional<Section> section;
    std::function<Camera()> camera;
};

/// The views' pictures as snapshots, or, where `sheet` and there are more than one, as one sheet of them, each captioned with its name and its cut.
Json snapshots_of(const std::vector<Made>& made, const std::vector<Picture>& targets, bool sheet) {
    Json out = Json::array();
    if (sheet && made.size() > 1) {
        std::string view;
        std::vector<std::string> labels;
        std::optional<Section> section;
        for (const Made& m : made) {
            view += (view.empty() ? "" : "+") + m.view;
            labels.push_back(upper(m.section ? m.view + " " + axis_name(m.section->axis) + " = " + number_text(m.section->offset) : m.view));
            if (m.section && !section) section = m.section;
        }
        out.push(snapshot(view, png_url(tile(targets, labels, sheet_columns(made.size()))), section));
        return out;
    }
    const auto made_urls = urls(targets);
    for (std::size_t i = 0; i < made.size(); ++i) out.push(snapshot(made[i].view, made_urls[i], made[i].section));
    return out;
}

}  // namespace

Json render_pictures(MeshP mesh, const PictureOptions& opts) {
    if (!mesh || mesh->count == 0) return Json::array();
    const int width = opts.width, height = opts.height;
    const Scene scene = prepare(mesh);
    std::vector<Made> made;
    for (const char* name : VIEW_NAMES) {
        if (!opts.views.empty() && std::find(opts.views.begin(), opts.views.end(), name) == opts.views.end()) continue;
        const std::string_view n(name);
        if (n != "section") {
            made.push_back({name, std::nullopt, [&, n] { return camera(scene.center, scene.radius, *viewpoint(n), width, height); }});
        } else {
            const Section plane = resolve_section(Section{1, 0}, scene.min, scene.max);
            made.push_back({"section", plane, [&, plane] { return section_camera(scene, plane, width, height); }});
        }
    }
    std::vector<Picture> targets(made.size());
    tbb::parallel_for(std::size_t(0), made.size(), [&](std::size_t i) {
        const Camera cam = made[i].camera();
        targets[i] = render(scene, cam, made[i].section);
    });
    return snapshots_of(made, targets, opts.sheet);
}

std::pair<std::vector<std::uint8_t>, std::vector<std::uint8_t>> render_thumbnails(MeshP mesh, int size, int small_size) {
    if (!mesh || mesh->count == 0 || size <= 0 || small_size <= 0) return {};
    // Print files ignore viewport finish and alpha; render opaque so changing looks leaves 3MF bytes and slice-cache hashes unchanged.
    const Scene scene = prepare(mesh, false);
    const Picture full = render(scene, camera(scene.center, scene.radius, *viewpoint("isometric"), size, size, 2.5));
    if (small_size < size) return {png_bytes(full), png_bytes(fit_into(full, small_size, small_size))};
    return {png_bytes(full), {}};
}

Json render_rows_sheet(const std::vector<std::pair<std::string, MeshP>>& rows, const std::vector<std::string>& wanted_views, int width, int height) {
    std::vector<std::pair<std::string, Scene>> scenes;
    for (const auto& [label, m] : rows)
        if (m && m->count > 0) scenes.emplace_back(label, prepare(m));
    if (scenes.empty()) return nullptr;
    Vec3 min, max;
    for (int k = 0; k < 3; ++k) {
        min[k] = INF;
        max[k] = -INF;
        for (const auto& [l, s] : scenes) {
            min[k] = std::fmin(min[k], s.min[k]);
            max[k] = std::fmax(max[k], s.max[k]);
        }
    }
    const Vec3 center{(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2};
    const double radius = std::fmax(1e-3, std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
    std::vector<std::string> views;
    for (const std::string& v : wanted_views)
        if (viewpoint(v)) views.push_back(v);
    std::vector<std::pair<std::size_t, std::size_t>> each;
    std::vector<std::string> labels;
    for (std::size_t s = 0; s < scenes.size(); ++s)
        for (std::size_t v = 0; v < views.size(); ++v) {
            each.emplace_back(s, v);
            labels.push_back(upper(scenes[s].first + " " + views[v]));
        }
    for (auto& [l, s] : scenes) {
        s.min = min;
        s.max = max;
        s.center = center;
        s.radius = radius;
    }
    std::vector<Picture> targets(each.size());
    tbb::parallel_for(std::size_t(0), each.size(), [&](std::size_t i) {
        const Scene& s = scenes[each[i].first].second;
        // Closer than a build's views: the differences are details, and the rows are small.
        targets[i] = render(s, camera(s.center, s.radius, *viewpoint(views[each[i].second]), width, height, 2.3));
    });
    std::string view;
    for (const std::string& v : views) view += (view.empty() ? "" : "+") + v;
    return snapshot(view, png_url(tile(targets, labels, static_cast<int>(views.size()))), std::nullopt);
}

Json render_cut_picture(MeshP pieces, MeshP parts, double z, int width, int height) {
    if (!pieces || !pieces->count) return nullptr;
    Scene scene = prepare(concat({pieces, parts}));
    scene.max = {scene.max[0], scene.max[1], std::fmin(scene.max[2], z)};
    scene.center = {(scene.min[0] + scene.max[0]) / 2, (scene.min[1] + scene.max[1]) / 2, (scene.min[2] + scene.max[2]) / 2};
    scene.radius = std::fmax(1e-3, std::hypot(scene.max[0] - scene.min[0], scene.max[1] - scene.min[1], scene.max[2] - scene.min[2]) / 2);
    const Section plane{2, z};
    const Picture t = render(scene, camera(scene.center, scene.radius, CUT_VIEW, width, height, 2.1), plane, static_cast<double>(pieces->count));
    return snapshot("cut", png_url(t), plane);
}

namespace {

/// Build the camera list for requested views, optional custom eye, corner override, and section plane.
std::vector<Made> plan_views(const Scene& scene, const cadeng::Value& opts, int width, int height, const char* eye_name) {
    std::vector<Made> made;
    if (const auto eye = eye_camera(opts["eye"], width, height)) made.push_back({eye_name, std::nullopt, [cam = *eye] { return cam; }});
    const cadeng::Value wanted = opts["views"];
    const std::string corner(opts["corner"].is_string() ? opts["corner"].string() : "");
    for (const char* name : VIEW_NAMES) {
        if (wanted.is_array()) {
            bool asked = false;
            for (std::size_t i = 0; i < wanted.size(); ++i) asked = asked || wanted[i].string() == name;
            if (!asked) continue;
        }
        const std::string_view n(name);
        if (n == "isometric" && !corner.empty() && corner != "front-right") {
            made.push_back({"isometric " + corner, std::nullopt, [&scene, corner, width, height] { return camera(scene.center, scene.radius, isometric_from(corner), width, height); }});
        } else if (n != "section") {
            made.push_back({name, std::nullopt, [&scene, n, width, height] { return camera(scene.center, scene.radius, *viewpoint(n), width, height); }});
        } else {
            const auto asked = section_of(opts["section"]);
            const Section plane = resolve_section(asked ? *asked : Section{1, 0}, scene.min, scene.max);
            made.push_back({"section", plane, [&scene, plane, width, height] { return section_camera(scene, plane, width, height); }});
        }
    }
    return made;
}

}  // namespace

cadeng::Out pictures(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    MeshP mesh = read.mesh_or_null(args[0]);
    const cadeng::Value opts = args[1];
    if (mesh && opts["box"].is_object()) mesh = crop(*mesh, vec_of(opts["box"]["min"]), vec_of(opts["box"]["max"]));
    const Ink ink = ink_of(opts["ink"]);
    if ((!mesh || mesh->count == 0) && ink.empty()) return cadeng::Out(cadeng::Out::Array{});
    const int width = number_or(opts["width"], 640), height = number_or(opts["height"], 480);
    Scene scene = mesh && mesh->count > 0 ? prepare(mesh) : empty_scene();
    if (!ink.empty()) frame_ink(scene, ink);
    const std::vector<Made> made = plan_views(scene, opts, width, height, "as drawn");
    std::vector<Picture> targets(made.size());
    tbb::parallel_for(std::size_t(0), made.size(), [&](std::size_t i) {
        const Camera cam = made[i].camera();
        targets[i] = render(scene, cam, made[i].section);
        if (!ink.empty()) draw_ink(targets[i], cam, ink, scene.radius * 0.01);
    });
    return snapshots_of(made, targets, opts["sheet"].is_bool() && opts["sheet"].boolean());
}

cadeng::Out thumbnails(cadeng::Job& job) {
    Reader read(job);
    auto [main, small] = render_thumbnails(read.mesh_or_null(job.args()[0]));
    Out::Array out;
    if (!main.empty()) {
        out.push_back(Bytes{std::move(main)});
        out.push_back(Bytes{std::move(small)});
    }
    return out;
}

/// The fit map of a build's printed pieces against its bought parts (fit.hpp), sent the pieces, the build's objects, those held
/// aside too, and how far each lies from its faces: its figures, and pictures of the printed pieces each place the color of its gap.
cadeng::Out fit_map(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const std::vector<Named> pieces = named_of(args[0]);
    const cadeng::Value opts = args[3];
    std::optional<std::pair<Vec3, Vec3>> box;
    if (opts["box"].is_object()) box = {vec_of(opts["box"]["min"]), vec_of(opts["box"]["max"])};
    const Fit fit = fit_of(pieces, read.meshes(args[1]), args[2], box);
    std::vector<MeshP> colored;
    for (const MeshP& m : fit.colored)
        if (m) colored.push_back(m);
    if (colored.empty()) return cadeng::Out(nullptr);
    const int width = number_or(opts["width"], 360), height = number_or(opts["height"], 270);
    Scene scene = prepare(concat(colored));
    const std::vector<Made> made = plan_views(scene, opts, width, height, "custom");
    std::vector<Picture> targets(made.size());
    tbb::parallel_for(std::size_t(0), made.size(), [&](std::size_t i) { targets[i] = render(scene, made[i].camera(), made[i].section); });
    return Out::Object{{"stats", fit_stats(fit, pieces)}, {"pictures", snapshots_of(made, targets, true)}};
}

/// The viewport's fit map, sent as `fit_map` is: every object of the build in its place, a printed piece's the color of its gap,
/// and the rest, the bought parts and the supports made with the part, which come off it, see-through and gray; and its figures.
cadeng::Out fit_map_mesh(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const std::vector<Named> pieces = named_of(args[0]);
    const std::vector<MeshP> objects = read.meshes(args[1]);
    const Fit fit = fit_of(pieces, objects, args[2]);
    if (std::none_of(fit.colored.begin(), fit.colored.end(), [](const MeshP& m) { return !!m; })) return cadeng::Out(nullptr);
    const Color gray = color_of("#9ca3af");
    const auto ghost = std::make_shared<Look>(Look{0.22, std::nullopt, "{\"alpha\":0.22}"});
    std::vector<MeshP> shown;
    for (std::size_t i = 0; i < objects.size(); ++i) {
        if (fit.colored[i]) {
            shown.push_back(fit.colored[i]);
            continue;
        }
        MeshData seen(*objects[i]);
        seen.colors.assign(seen.count, gray);
        seen.looks = std::vector<std::shared_ptr<const Look>>{ghost};
        shown.push_back(make(std::move(seen)));
    }
    return Out::Object{{"stats", fit_stats(fit, pieces)}, {"mesh", objects_mesh(shown)}};
}

cadeng::Out photo(cadeng::Job& job) {
    cadeng::Pixels p;
    std::string why;
    if (!cadeng::read_jpeg(job.args()[0].bytes(), p, why, PHOTO_LONGEST)) throw std::runtime_error("the photo could not be read: " + why);
    return Out::Object{{"width", static_cast<double>(p.width)}, {"height", static_cast<double>(p.height)}, {"rgba", cadeng::Bytes{std::move(p.rgba)}}};
}

cadeng::Out step_pictures(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const MeshP whole = read.mesh_or_null(args[0]);
    const cadeng::Value items = args[1], opts = args[2];
    const int width = number_or(opts["width"], 640), height = number_or(opts["height"], 480);
    const bool sheet = opts["sheet"].is_bool() && opts["sheet"].boolean();
    std::map<const Mesh*, std::shared_ptr<const Scene>> scenes;
    const auto scene_of = [&](const MeshP& m) -> std::shared_ptr<const Scene> {
        if (!m || !m->count) return nullptr;
        auto& s = scenes[m.get()];
        if (!s) s = std::make_shared<const Scene>(prepare(m));
        return s;
    };
    struct Item {
        std::string caption;
        std::function<Picture()> make;
        bool photo = false;
    };
    std::vector<Item> made;
    std::vector<MeshP> kept;
    for (std::size_t n = 0; n < items.size(); ++n) {
        const cadeng::Value it = items[n];
        const std::string caption(it["caption"].string());
        MeshP own = it["mesh"].is_object() ? read.mesh(it["mesh"]) : whole;
        kept.push_back(own);
        const auto scene = scene_of(own);
        if (it["png"].is_string()) {
            const std::string url(it["png"].string());
            made.push_back({caption, [url, sheet, width, height] {
                                const Picture t = decode_png(url);
                                return sheet ? fit_into(t, width, height) : t;
                            }});
        } else if (it["photo"].is_object()) {
            // Read here, on the job's thread, in a child of its own: a person's file is not ours to trust.
            Picture read = photo_of(job, it["photo"]["jpeg"].bytes());
            struct PhotoMark {
                std::array<double, 2> at;
                std::optional<std::array<double, 2>> to;
                std::string label;
            };
            std::vector<PhotoMark> marks;
            const cadeng::Value ms = it["photo"]["marks"];
            for (std::size_t i = 0; i < ms.size(); ++i) {
                PhotoMark m{{ms[i]["at"][0].number(), ms[i]["at"][1].number()}, std::nullopt, ms[i]["label"].is_string() ? std::string(ms[i]["label"].string()) : ""};
                if (ms[i]["to"].is_array()) m.to = std::array<double, 2>{ms[i]["to"][0].number(), ms[i]["to"][1].number()};
                marks.push_back(std::move(m));
            }
            made.push_back({caption, [read = std::move(read), marks = std::move(marks), sheet, width, height] {
                                Picture t = read;
                                // The agent's sheet gets a grid in tenths, to read off where its marks landed and move them.
                                if (sheet) {
                                    const int scale = static_cast<int>(std::fmax(2, std::round(std::max(t.width, t.height) / 480.0)));
                                    for (int k = 1; k < 10; ++k) {
                                        const double x = (k / 10.0) * t.width, y = (k / 10.0) * t.height;
                                        line(t, {x, 0, 1}, {x, static_cast<double>(t.height - 1), 1}, TENTHS, 0.45, 0);
                                        line(t, {0, y, 1}, {static_cast<double>(t.width - 1), y, 1}, TENTHS, 0.45, 0);
                                        text(t, std::to_string(k), x + 3, 3, scale, TENTHS);
                                        text(t, std::to_string(k), 3, y + 3, scale, TENTHS);
                                    }
                                }
                                // The marks, sized to the photo, each on a white edge, its number beside it.
                                const double size = std::max(t.width, t.height);
                                const double r = std::fmax(6, std::round(size * 0.012));
                                const double w = std::fmax(3, std::round(size * 0.004));
                                const auto at = [&](const std::array<double, 2>& m) { return Screen{m[0] * t.width, m[1] * t.height, 1}; };
                                const auto thick = [&](const Screen& p, const Screen& q, double lw, const Vec3& color) {
                                    const double h = std::floor(lw / 2);
                                    for (double dx = -h; dx <= h; ++dx)
                                        for (double dy = -h; dy <= h; ++dy) line(t, {p[0] + dx, p[1] + dy, 1}, {q[0] + dx, q[1] + dy, 1}, color, 1, 0);
                                };
                                for (const auto& m : marks)
                                    if (m.to) thick(at(m.at), at(*m.to), w + 4, WHITE);
                                for (const auto& m : marks) {
                                    disc(t, at(m.at)[0], at(m.at)[1], r + 2, WHITE);
                                    if (m.to) disc(t, at(*m.to)[0], at(*m.to)[1], r + 2, WHITE);
                                }
                                for (const auto& m : marks)
                                    if (m.to) thick(at(m.at), at(*m.to), w, MARK);
                                for (const auto& m : marks) {
                                    disc(t, at(m.at)[0], at(m.at)[1], r, MARK);
                                    if (m.to) disc(t, at(*m.to)[0], at(*m.to)[1], r, MARK);
                                }
                                const int scale = static_cast<int>(std::fmax(2, std::round(size / 320)));
                                for (const auto& m : marks)
                                    if (!m.label.empty()) text(t, m.label, at(m.at)[0] + r + 4, at(m.at)[1] - r - 7 * scale, scale, WHITE);
                                return sheet ? fit_into(t, width, height) : t;
                            },
                            true});
        } else if (it["line"].is_object() && scene) {
            const Vec3 from = vec_of(it["line"]["from"]), to = vec_of(it["line"]["to"]);
            const std::string view(it["line"]["view"].is_string() ? it["line"]["view"].string() : "");
            made.push_back({caption, [scene, from, to, view, width, height] {
                                const auto named = viewpoint(view);
                                const Vec3 dir = named ? *named : std::fabs(to[2] - from[2]) > std::fmax(std::fabs(to[0] - from[0]), std::fabs(to[1] - from[1])) ? Vec3{0, -1, 0} : Vec3{0, 0, 1};
                                Vec3 forward, right, up;
                                axes(norm(dir), forward, right, up);
                                const Vec3 mid{(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, (from[2] + to[2]) / 2};
                                const Vec3 along{to[0] - from[0], to[1] - from[1], to[2] - from[2]};
                                const double frame = std::fmax(std::fmax(std::fabs(dot(along, up)) / 2 / 0.65, std::fabs(dot(along, right)) / 2 / (0.65 * (static_cast<double>(width) / height))), std::fmax(8, scene->radius * 0.12));
                                const Camera cam = aimed_at(*scene, mid, dir, frame, width, height);
                                Picture t = render(*scene, cam);
                                // The line in red over everything, three pixels wide, with a dot at each end.
                                const Screen p = project(cam, from), q = project(cam, to);
                                for (const auto& [ox, oy] : std::array<std::pair<double, double>, 5>{{{0, 0}, {1, 0}, {-1, 0}, {0, 1}, {0, -1}}}) line(t, {p[0] + ox, p[1] + oy, p[2]}, {q[0] + ox, q[1] + oy, q[2]}, MARK, 1, 0);
                                for (const Screen& e : {p, q}) disc(t, e[0], e[1], 5, MARK);
                                return t;
                            }});
        } else if (it["mark"].is_object() && scene) {
            const cadeng::Value mark = it["mark"];
            const std::string view(mark["view"].is_string() ? mark["view"].string() : "");
            if (!mark["at"].is_array()) {
                made.push_back({caption, [scene, view, width, height] {
                                    const auto named = viewpoint(view);
                                    return render(*scene, camera(scene->center, scene->radius, named ? *named : *viewpoint("isometric"), width, height, 2.4));
                                }});
                continue;
            }
            const Vec3 at = vec_of(mark["at"]);
            const Vec3 around = mark["around"].is_array() ? vec_of(mark["around"]) : scene->center;
            made.push_back({caption, [scene, at, around, view, width, height] {
                                // Close, with room to see which part of the part it is; whatever stands well in front of the place left out.
                                const double frame = std::fmax(20, scene->radius * 0.4);
                                const auto mark_view = [&]() -> Vec3 {
                                    if (const auto named = viewpoint(view)) return *named;
                                    const Vec3 out = norm({at[0] - around[0], at[1] - around[1], at[2] - around[2]});
                                    if (!std::isfinite(out[0]) || std::hypot(at[0] - around[0], at[1] - around[1], at[2] - around[2]) < scene->radius * 0.02) return *viewpoint("isometric");
                                    const Vec3 lifted = norm({out[0], out[1], out[2] < -0.5 ? out[2] : std::fmax(out[2], 0.75)});
                                    const Vec3 iso = norm(*viewpoint("isometric"));
                                    return norm({lifted[0] + iso[0] * 0.3, lifted[1] + iso[1] * 0.3, lifted[2] + iso[2] * 0.3});
                                };
                                const Camera cam = aimed_at(*scene, at, mark_view(), frame, width, height);
                                Picture t = render(*scene, cam, std::nullopt, INF, project(cam, at)[2] - frame * 0.35);
                                draw_ring(t, cam, at);
                                return t;
                            }});
        }
    }
    std::vector<Picture> targets(made.size());
    tbb::parallel_for(std::size_t(0), made.size(), [&](std::size_t i) { targets[i] = made[i].make(); });
    Json out = Json::array();
    if (sheet && made.size() > 1) {
        std::string view;
        std::vector<std::string> labels;
        for (const Item& m : made) {
            view += (view.empty() ? "" : "+") + m.caption;
            labels.push_back(upper(m.caption));
        }
        out.push(snapshot(view, png_url(tile(targets, labels, sheet_columns(made.size()))), std::nullopt));
        return out;
    }
    // A photo for the person stays a photo: as a JPEG, at its own size.
    std::vector<bool> jpeg;
    for (const Item& m : made) jpeg.push_back(m.photo && !sheet);
    const auto made_urls = urls(targets, &jpeg);
    for (std::size_t i = 0; i < made.size(); ++i) out.push(Json::Object{{"view", made[i].caption}, {"dataUrl", made_urls[i]}});
    return out;
}

}  // namespace cad
