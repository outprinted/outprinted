// print-agpl: what OrcaSlicer says of a part sliced with supports off — "It
// seems object … has floating regions" or "… has floating cantilever. Please
// re-orient the object or enable support generation." — worked out the way
// OrcaSlicer works it out (PrintObject::is_support_necessary and
// TreeSupport::detect_overhangs with check_support_necessity), its rules
// ported line for line, on Manifold and Clipper2, on a piece as it stands on
// the plate.
//
// Each layer is the object cut at its middle, less what is narrower than a
// line. A floating region is a piece of a layer that nothing in the layer
// below touches. An overhang is what a layer holds out past the one below by
// more than the support angle's slope from the horizontal; it is a cantilever
// when its edge reaches more than 3 mm from where it is held. OrcaSlicer warns
// of any floating region, and of a cantilever reaching more than 6 mm. The
// numbers are those of its 0.20mm Standard process for a Bambu Lab printer.
//
// What OrcaSlicer has no word for: the supports made with a piece (`props`),
// which print beside it and stop a layer or two short of it, so that they
// break off, and the blanks laid into it while it prints. Each is a solid of
// its own, its layers joined to the piece's as they print, a blank's to none;
// and what lies no more than PROP_GAP over either is held up by it.
//
// A piece's layers are cut and read side by side, each on a thread of its
// own, what each layer found put together in the layers' order, so the same
// piece is said the same whatever the threads.
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/PrintObject.cpp and src/libslic3r/Support/TreeSupport.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-10 by Contributors to print-agpl: ported to standalone
// C++23 on Manifold and Clipper2, parallelized per-layer checks, and guarded
// empty overhang contours.
// Modified 2026-12-17 by Contributors to print-agpl: reads the supports made
// with a piece and the blanks laid into it as holding up what lies over them.
// Modified 2026-12-20 by Contributors to print-agpl: the rules are
// OrcaSlicer's, which were Bambu Studio v02.07.01.62's.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#include "support.hpp"

#include <manifold/cross_section.h>
#include <manifold/manifold.h>
#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <cmath>
#include <limits>
#include <numbers>
#include <numeric>

namespace print_agpl {
namespace {

using manifold::CrossSection;
using manifold::Manifold;
using manifold::MeshGL;
using manifold::Polygons;
using manifold::SimplePolygon;
using manifold::vec2;
using Join = CrossSection::JoinType;

/// Layer height, mm; the first layer is as high.
constexpr double LAYER = 0.2;
/// Line width, mm.
constexpr double LINE = 0.42;
/// An overhang whose edge reaches further than this from its hold is a cantilever, mm.
constexpr double CANTILEVER_REACH = 3;
/// OrcaSlicer warns of a cantilever reaching further than this, mm (is_support_necessary).
constexpr double WARN_REACH = 6;
/// A layer with more overhangs than this is not checked, as OrcaSlicer skips it.
constexpr std::size_t MAX_OVERHANGS = 100;
/// How far under a layer what holds it up may stop, mm: two layers of 0.28, as far as a support that breaks off flexible filament does.
constexpr double PROP_GAP = 0.6;

double round1(double v) { return std::round(v * 10) / 10; }

/// A piece as a solid: its triangles as they come, welded by Manifold's merge; none where it is not a closed solid.
std::optional<Manifold> solid_of(std::span<const float> corners) {
    MeshGL mesh;
    mesh.numProp = 3;
    mesh.vertProperties.assign(corners.begin(), corners.end());
    mesh.triVerts.resize(mesh.vertProperties.size() / 3);
    std::iota(mesh.triVerts.begin(), mesh.triVerts.end(), 0U);
    mesh.Merge();
    Manifold solid(mesh);
    if (solid.Status() != Manifold::Error::NoError) return std::nullopt;
    return solid;
}

/// A solid cut at `z`, less what is narrower than a line.
CrossSection layer_at(const Manifold& solid, double z, double line) {
    const CrossSection cut(solid.Slice(z), CrossSection::FillRule::Positive);
    return cut ^ cut.Offset(-line / 2, Join::Miter, 3).Offset(line, Join::Miter, 3);
}

/// Whether two cross sections share any area (overlaps).
bool meets(const CrossSection& a, const CrossSection& b) { return !(a ^ b).IsEmpty(); }

/// A point's distance to the nearest edge of these contours; infinite when there are none.
double distance(const Polygons& contours, vec2 p) {
    double best = std::numeric_limits<double>::infinity();
    for (const SimplePolygon& c : contours) {
        if (c.empty()) continue;
        for (std::size_t i = 0, j = c.size() - 1; i < c.size(); j = i++) {
            const double ax = c[j].x, ay = c[j].y, bx = c[i].x, by = c[i].y;
            const double dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
            const double t = len != 0 && !std::isnan(len) ? std::fmax(0, std::fmin(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len)) : 0;
            best = std::fmin(best, std::hypot(p.x - (ax + t * dx), p.y - (ay + t * dy)));
        }
    }
    return best;
}

/// The farthest of the points from these contours, -∞ for none.
double farthest(const SimplePolygon& points, const Polygons& from) {
    double far = -std::numeric_limits<double>::infinity();
    for (const vec2& p : points) far = std::fmax(far, distance(from, p));
    return far;
}

/// Twice-signed area's sign: outlines run counter-clockwise, holes clockwise.
double signed_area(const SimplePolygon& c) {
    if (c.empty()) return 0;
    double a = 0;
    for (std::size_t i = 0, j = c.size() - 1; i < c.size(); j = i++) a += (c[j].x - c[i].x) * (c[j].y + c[i].y);
    return a;
}

std::array<double, 2> middle(const CrossSection& cs) {
    const auto box = cs.Bounds();
    return {round1((box.min.x + box.max.x) / 2), round1((box.min.y + box.max.y) / 2)};
}

/// What one layer found: its spots in their order, whether a region floats, and how far its cantilevers reach.
struct Found {
    std::vector<Spot> spots;
    bool floating = false;
    double reach = 0;
};

/// The layer `i` of `layers`, read against the one under it and what else it rests on.
Found read_layer(const std::vector<CrossSection>& layers, const CrossSection& rests, std::size_t i, double out, const SupportRules& rules) {
    Found f;
    const CrossSection &curr = layers[i], lower = rests.IsEmpty() ? layers[i - 1] : layers[i - 1] + rests;
    const double z = round1(rules.layer * static_cast<double>(i + 1));
    const CrossSection lowerOut = lower.Offset(out, Join::Square);
    const std::vector<CrossSection> overhangs = (curr - lowerOut).Decompose();
    if (overhangs.size() > MAX_OVERHANGS) return f;
    // Floating regions: a piece nothing in the layer below touches.
    for (const CrossSection& piece : curr.Decompose()) {
        if (meets(piece.Offset(0.1 * rules.line, Join::Miter, 3), lower) || piece.Offset(-0.1 * rules.line, Join::Miter, 3).IsEmpty()) continue;
        f.floating = true;
        f.spots.push_back({"floating", z, middle(piece), round1(piece.Area()), std::nullopt});
    }
    // Cantilevers: an overhang reaching past the cantilever's threshold from where the layer below holds it.
    const CrossSection holds = lowerOut.Offset(std::fmax(rules.line - out, 0) + 0.1, Join::Miter, 3);
    for (const CrossSection& overhang : overhangs) {
        const Polygons edges = (overhang ^ holds).ToPolygons(), contours = overhang.ToPolygons();
        if (edges.empty() || contours.empty()) continue;
        const SimplePolygon* outline = &contours[0];
        for (const SimplePolygon& c : contours)
            if (signed_area(c) > 0) {
                outline = &c;
                break;
            }
        const double far = farthest(*outline, edges);
        if (far <= rules.cantilever) continue;
        f.reach = std::fmax(f.reach, far);
        if (far > rules.warn) f.spots.push_back({"cantilever", z, middle(overhang), round1(overhang.Area()), round1(far)});
    }
    return f;
}

}  // namespace

Support object_support(std::span<const float> corners, const std::vector<std::span<const float>>& props, const std::vector<std::span<const float>>& blanks, double angle, const SupportRules& rules) {
    const std::optional<Manifold> solid = solid_of(corners);
    if (!solid) return {std::nullopt, {}, true};
    const SupportRules eff{
        rules.layer > 0 ? rules.layer : LAYER,
        rules.line > 0 ? rules.line : LINE,
        rules.cantilever > 0 ? rules.cantilever : CANTILEVER_REACH,
        rules.warn > 0 ? rules.warn : WARN_REACH,
    };
    // Each support and each blank that is a closed solid: one that is not cannot be cut into layers, and holds nothing up.
    const auto solids = [](const std::vector<std::span<const float>>& each) {
        std::vector<Manifold> out;
        for (const auto& one : each)
            if (const std::optional<Manifold> s = solid_of(one); s && !s->IsEmpty()) out.push_back(*s);
        return out;
    };
    std::vector<Manifold> standing = solids(props), inlaid = solids(blanks);
    double low = solid->BoundingBox().min.z, high = solid->BoundingBox().max.z;
    for (const Manifold& s : standing) low = std::fmin(low, s.BoundingBox().min.z), high = std::fmax(high, s.BoundingBox().max.z);
    // A slicer stands the object on the plate, its supports with it; moved once, before its layers are cut from it at once.
    const auto placed_of = [&](const Manifold& s) {
        Manifold placed = s.Translate({0, 0, -low});
        placed.NumTri();
        return placed;
    };
    const Manifold placed = placed_of(*solid);
    for (Manifold& s : standing) s = placed_of(s);
    for (Manifold& s : inlaid) s = placed_of(s);
    if (!std::isfinite(angle) || !(angle > 0.0 && angle < 90.0) || !std::isfinite(eff.layer) || eff.layer < 0.01 || eff.layer > 10.0 || !std::isfinite(eff.line) || eff.line <= 0.0 || !std::isfinite(eff.cantilever) || eff.cantilever < 0.0 || !std::isfinite(eff.warn) || eff.warn < 0.0) {
        return Support{.unread = true};
    }
    const double span = high - low;
    if (!std::isfinite(span) || span <= 0.0) return Support{};
    constexpr std::size_t MAX_SUPPORT_LAYERS = 50000;
    const double step = std::max(eff.layer, span / static_cast<double>(MAX_SUPPORT_LAYERS));
    std::vector<double> zs;
    for (double z = step / 2; z < span && zs.size() < MAX_SUPPORT_LAYERS; z += step) zs.push_back(z);
    std::vector<CrossSection> layers(zs.size()), under(zs.size());
    tbb::parallel_for(std::size_t(0), zs.size(), [&](std::size_t k) {
        layers[k] = layer_at(placed, zs[k], eff.line);
        for (const Manifold& s : standing) under[k] += layer_at(s, zs[k], eff.line);
        if (!standing.empty()) layers[k] += under[k];
        for (const Manifold& s : inlaid) under[k] += layer_at(s, zs[k], eff.line);
    });
    const double out = step / std::tan((angle * std::numbers::pi) / 180.0);
    const std::size_t gap = static_cast<std::size_t>(std::floor(PROP_GAP / step + 1e-9)) + 1;
    std::vector<Found> found(layers.size());
    const SupportRules layer_rules{step, eff.line, eff.cantilever, eff.warn};
    tbb::parallel_for(std::size_t(1), layers.size(), [&](std::size_t i) {
        CrossSection rests;
        for (std::size_t k = i - std::min(i, gap); k < i; ++k) rests += under[k];
        found[i] = read_layer(layers, rests, i, out, layer_rules);
    });
    Support s;
    bool floating = false;
    double reach = 0;
    for (std::size_t i = 1; i < found.size(); ++i) {
        for (Spot& spot : found[i].spots) s.spots.push_back(std::move(spot));
        floating = floating || found[i].floating;
        reach = std::fmax(reach, found[i].reach);
    }
    if (floating) s.warning = "floating regions";
    else if (reach > eff.warn) s.warning = "floating cantilever";
    return s;
}

}  // namespace print_agpl
