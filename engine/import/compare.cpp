// A part against a model as compare.hpp says: each surface's signed gaps
// worked out over the job's threads using a single unified BVH (closest point
// and ray parity), beside CAD's comparison of the solids.
#include "compare.hpp"

#include "compute/bvh.hpp"
#include "core/mesh.hpp"
#include "core/text.hpp"
#include "cad/measure.hpp"
#include "cad/pictures.hpp"
#include "cad/solids.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <unordered_map>
#include <oneapi/tbb/blocked_range.h>
#include <oneapi/tbb/parallel_for.h>
#include <oneapi/tbb/parallel_invoke.h>

#include "inspect.hpp"
#include "models.hpp"

namespace import {
namespace {

using cadeng::Mesh;
using cadeng::MeshData;
using cadeng::MeshP;
using cadeng::Out;
using P3 = std::array<double, 3>;

constexpr double WITHIN = 0.98;
constexpr double REGION_SHARE = 0.001;
constexpr std::size_t MAX_TRIANGLES = 200000;
constexpr P3 RED{0.93, 0.2, 0.2};
constexpr P3 BLUE{0.2, 0.45, 0.95};
constexpr P3 GRAY{0.8, 0.82, 0.85};

float f32(double x) { return static_cast<float>(x); }

/// Each triangle's signed gap to `to`'s surface, a float32's: plus outside it, minus inside.
std::vector<float> signed_gaps(const Mesh& from, const Mesh& to) {
    const cadeng::Bvh bvh(std::span<const double>(to.tris.data(), to.count * 9));
    std::vector<float> out(from.count, 0);
    // new Vector3(0.5773, 0.5774, 0.5775).normalize(): each times 1 / its length.
    const double len = std::sqrt(0.5773 * 0.5773 + 0.5774 * 0.5774 + 0.5775 * 0.5775);
    const double inv = 1 / len;
    const P3 dir{0.5773 * inv, 0.5774 * inv, 0.5775 * inv};
    const double skip = diagonal(to) * 1e-6;
    const double after_skip = std::nextafter(skip, std::numeric_limits<double>::infinity());
    // Each triangle's gap is its own: worked out over the job's threads, each into its place.
    tbb::parallel_for(tbb::blocked_range<std::size_t>(0, from.count), [&](const tbb::blocked_range<std::size_t>& range) {
        for (std::size_t t = range.begin(); t < range.end(); ++t) {
            const double* q = from.tris.data() + t * 9;
            const P3 p{(q[0] + q[3] + q[6]) / 3, (q[1] + q[4] + q[7]) / 3, (q[2] + q[5] + q[8]) / 3};
            const auto found = bvh.closest(p);
            if (!found) continue;
            const double d = found->distance;
            if (d < 1e-9) continue;
            const P3 n = bvh.face_normal(found->face);
            const double along = (n[0] * (p[0] - found->point[0]) + n[1] * (p[1] - found->point[1]) + n[2] * (p[2] - found->point[2])) / d;
            bool outside;
            if (std::abs(along) > 0.5) {
                outside = along > 0;
            } else if (!bvh.in_bounds(p)) {
                outside = true;
            } else {
                outside = !bvh.ray_parity(p, dir, after_skip, std::numeric_limits<double>::infinity());
            }
            out[t] = f32(outside ? d : -d);
        }
    });
    return out;
}

Out gap_stats(const Mesh& mesh, const std::vector<float>& gaps, double tolerance) {
    double total = 0, within = 0, sum = 0, worst = 0;
    std::size_t at = 0;
    std::vector<std::pair<double, double>> weighted;
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const double a = cadeng::tri_area(mesh.tris.data(), t);
        const double g = std::abs(static_cast<double>(gaps[t]));
        total += a;
        sum += a * g;
        if (g <= tolerance) within += a;
        if (g > worst) {
            worst = g;
            at = t;
        }
        weighted.emplace_back(g, a);
    }
    std::stable_sort(weighted.begin(), weighted.end(), [](const auto& x, const auto& y) { return cadeng::less_double(x.first, y.first); });
    double acc = 0, p95 = 0;
    for (const auto& [g, a] : weighted) {
        acc += a;
        p95 = g;
        if (acc >= total * 0.95) break;
    }
    const std::size_t o = at * 9;
    const double* T = mesh.tris.data();
    const auto r = [](double x) { return std::isfinite(x) ? std::round(x * 100) / 100 : 0.0; };
    const bool some = total != 0 && !std::isnan(total);
    return Out::Object{{"within", some ? within / total : 1.0},
                       {"mean", some ? sum / total : 0.0},
                       {"p95", p95},
                       {"max", worst},
                       {"worst", mesh.count ? Out(Out::Array{r((T[o] + T[o + 3] + T[o + 6]) / 3), r((T[o + 1] + T[o + 4] + T[o + 7]) / 3), r((T[o + 2] + T[o + 5] + T[o + 8]) / 3)}) : Out(Out::Array{0.0, 0.0, 0.0})},
                       {"outside", mesh.count ? gaps[at] > 0 : false}};
}

int channel_byte(double x) { return static_cast<int>(std::round(x * 255)); }

std::string hex(const P3& c) {
    return cadeng::color_hex(channel_byte(c[0]), channel_byte(c[1]), channel_byte(c[2]));
}

MeshP painted(const Mesh& mesh, const std::vector<float>& gaps, double tolerance, int side) {
    MeshData m;
    m.count = mesh.count;
    m.tris.assign(mesh.tris.begin(), mesh.tris.begin() + static_cast<std::ptrdiff_t>(mesh.count * 9));
    m.colors.resize(mesh.count);
    const cadeng::Color gray = cadeng::color_of(hex(GRAY));
    // Cache quantized 24-bit RGB -> Color locally so large meshes avoid per-triangle palette mutex locks and string formatting.
    std::unordered_map<std::uint32_t, cadeng::Color> rgb_cache;
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const double g = static_cast<double>(gaps[t]) * side;
        if (std::abs(g) <= tolerance) {
            m.colors[t] = gray;
            continue;
        }
        const double f = std::fmin(1, (std::abs(g) - tolerance) / (4 * tolerance)) * 0.75 + 0.25;
        const P3& to = g > 0 ? RED : BLUE;
        const int r = channel_byte(GRAY[0] + (to[0] - GRAY[0]) * f);
        const int gr = channel_byte(GRAY[1] + (to[1] - GRAY[1]) * f);
        const int b = channel_byte(GRAY[2] + (to[2] - GRAY[2]) * f);
        const std::uint32_t key = (static_cast<std::uint32_t>(r & 0xFF) << 16) | (static_cast<std::uint32_t>(gr & 0xFF) << 8) | static_cast<std::uint32_t>(b & 0xFF);
        auto [it, fresh] = rgb_cache.try_emplace(key, 0);
        if (fresh) it->second = cadeng::color_of(cadeng::color_hex(r, gr, b));
        m.colors[t] = it->second;
    }
    return cadeng::make(std::move(m));
}

/// Triangles split at their long edges' middles until none is longer than `edge`, ten passes at most, and none past MAX_TRIANGLES.
MeshP refine(const Mesh& mesh, double edge) {
    std::vector<double> tris(mesh.tris.begin(), mesh.tris.begin() + static_cast<std::ptrdiff_t>(mesh.count * 9));
    std::vector<cadeng::Color> colors(mesh.colors.begin(), mesh.colors.begin() + static_cast<std::ptrdiff_t>(mesh.count));
    for (int pass = 0; pass < 10; ++pass) {
        std::vector<double> out;
        std::vector<cadeng::Color> out_colors;
        bool split = false;
        const std::size_t count = tris.size() / 9;
        if (count >= MAX_TRIANGLES) break;
        for (std::size_t t = 0; t < count; ++t) {
            const std::size_t o = t * 9;
            const auto len = [&](int a, int b) { return std::hypot(tris[o + b * 3] - tris[o + a * 3], tris[o + b * 3 + 1] - tris[o + a * 3 + 1], tris[o + b * 3 + 2] - tris[o + a * 3 + 2]); };
            const bool lng[3] = {len(0, 1) > edge, len(1, 2) > edge, len(2, 0) > edge};
            const int n = lng[0] + lng[1] + lng[2];
            const auto corner = [&](int k) { return P3{tris[o + k * 3], tris[o + k * 3 + 1], tris[o + k * 3 + 2]}; };
            const auto mid = [&](int a, int b) { return P3{(tris[o + a * 3] + tris[o + b * 3]) * 0.5, (tris[o + a * 3 + 1] + tris[o + b * 3 + 1]) * 0.5, (tris[o + a * 3 + 2] + tris[o + b * 3 + 2]) * 0.5}; };
            const auto push = [&](std::initializer_list<P3> ps) {
                for (const P3& p : ps) out.insert(out.end(), p.begin(), p.end());
                out_colors.push_back(colors[t]);
            };
            if (n == 0) {
                push({corner(0), corner(1), corner(2)});
                continue;
            }
            split = true;
            const int r = n == 1 ? (lng[0] ? 0 : lng[1] ? 1 : 2) : n == 2 ? (!lng[0] ? 0 : !lng[1] ? 1 : 2) + 1 : 0;
            const auto k = [&](int i) { return (i + r) % 3; };
            const P3 a = corner(k(0)), b = corner(k(1)), c = corner(k(2));
            if (n == 1) {
                const P3 m = mid(k(0), k(1));
                push({a, m, c});
                push({m, b, c});
            } else if (n == 2) {
                const P3 m1 = mid(k(0), k(1)), m2 = mid(k(1), k(2));
                push({m1, b, m2});
                push({a, m1, m2});
                push({a, m2, c});
            } else {
                const P3 m01 = mid(0, 1), m12 = mid(1, 2), m20 = mid(2, 0);
                push({a, m01, m20});
                push({m01, b, m12});
                push({m20, m12, c});
                push({m01, m12, m20});
            }
        }
        tris = std::move(out);
        colors = std::move(out_colors);
        if (!split) break;
    }
    MeshData m;
    m.count = tris.size() / 9;
    m.tris.resize(tris.size());
    for (std::size_t i = 0; i < tris.size(); ++i) m.tris[i] = static_cast<double>(f32(tris[i]));
    m.colors = std::move(colors);
    return cadeng::make(std::move(m));
}

Out regions_out(const std::vector<cad::SolidRegion>& rs) {
    Out::Array out;
    for (const cad::SolidRegion& r : rs) out.push_back(Out::Object{{"volume", r.volume}, {"min", cadeng::xyz<Out>(r.min)}, {"max", cadeng::xyz<Out>(r.max)}, {"at", cadeng::xyz<Out>(r.at)}});
    return out;
}

}  // namespace

Out compare_model(const MeshP& part, const std::vector<MeshP>& model, const cadeng::Value& opts) {
    const MeshP whole = cadeng::concat(model);
    const cadeng::Json pm = cad::measure_mesh(*part, nullptr);
    const cadeng::Json mm = cad::measure_mesh(*whole, nullptr);
    const cadeng::Vec3 size = cadeng::xyz_of(mm["bbox"]["size"]);
    const double diag = std::hypot(size[0], size[1], size[2]);
    const double tolerance = opts["tolerance"].is_number() ? opts["tolerance"].number() : std::fmax(0.05, std::round(diag * 0.001 * 100) / 100);
    const double model_volume = mm["volume"].is_number() ? mm["volume"].number() : 0;
    const double part_volume = pm["volume"].is_number() ? pm["volume"].number() : 0;
    const double floor = std::fmax(0.01, model_volume * 1e-5);
    // The solids compared directly in-process while each surface is measured against the other: none needs another's answer.
    std::optional<cad::SolidsCompared> solid;
    MeshP part_refined, model_refined;
    std::vector<float> to_model, to_part;
    tbb::parallel_invoke([&] { solid = cad::compare_solids(*part, model, floor); },
                         [&] {
                             part_refined = refine(*part, diag / 60);
                             to_model = signed_gaps(*part_refined, *whole);
                         },
                         [&] {
                             model_refined = refine(*whole, diag / 60);
                             to_part = signed_gaps(*model_refined, *part);
                         });
    Out part_to_model = gap_stats(*part_refined, to_model, tolerance);
    Out model_to_part = gap_stats(*model_refined, to_part, tolerance);
    const double limit = std::fmax(1, model_volume * REGION_SHARE);
    bool match = part_to_model["within"].number() >= WITHIN && model_to_part["within"].number() >= WITHIN;
    Out solids = nullptr;
    if (solid) {
        const double shared = solid->shared;
        bool small = true;
        for (const cad::SolidRegion& r : solid->missing) small = small && r.volume <= limit;
        for (const cad::SolidRegion& r : solid->extra) small = small && r.volume <= limit;
        match = match && small;
        solids = Out::Object{{"shared", shared}, {"overlap", shared / std::fmax(1e-9, solid->part + solid->model - shared)}, {"missing", regions_out(solid->missing)}, {"extra", regions_out(solid->extra)}};
    }
    Out::Object comparison{{"tolerance", tolerance},
                           {"part", Out::Object{{"volume", part_volume}, {"min", pm["bbox"]["min"]}, {"max", pm["bbox"]["max"]}}},
                           {"model", Out::Object{{"volume", model_volume}, {"min", mm["bbox"]["min"]}, {"max", mm["bbox"]["max"]}}},
                           {"solids", std::move(solids)},
                           {"partToModel", std::move(part_to_model)},
                           {"modelToPart", std::move(model_to_part)},
                           {"match", match}};
    Out::Object out{{"comparison", std::move(comparison)}};
    if (!opts["pictures"].is_object()) return out;
    const double raw_width = opts["pictures"]["width"].is_number() ? opts["pictures"]["width"].number() : 320.0;
    const int w = std::isfinite(raw_width) ? std::clamp(static_cast<int>(std::round(raw_width)), 1, 16384) : 320;
    const int h = std::clamp(static_cast<int>(std::round((static_cast<double>(w) * 3.0) / 4.0)), 1, 16384);
    const cadeng::Value labels = opts["pictures"]["labels"];
    const std::string a = labels.is_array() ? std::string(labels[0].string()) : "part", b = labels.is_array() ? std::string(labels[1].string()) : "reference";
    const cadeng::Json picture = cad::render_rows_sheet({{a, painted(*part_refined, to_model, tolerance, 1)}, {b, painted(*model_refined, to_part, tolerance, -1)}},
                                                       {"isometric", "top", "front", "left", "bottom"}, w, h);
    if (!picture.is_null()) out.emplace_back("picture", picture);
    return out;
}

}  // namespace import
