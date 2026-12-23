// print-agpl: a plate's layers (layers.hpp). Variable layers thin where a
// surface is close to flat, so a dome or a gently sloped roof does not print
// as rings of steps, and thick where the walls are steep: OrcaSlicer's
// variable layer height tool with Adaptive and then Smooth pressed at their
// defaults, quality 0.5 (a deviation of the process's layer height) and
// radius 5 (SlicingAdaptive.cpp; Slicing.cpp
// layer_height_profile_adaptive and smooth_height_profile). The layers the
// slicer then cuts of a profile are generate_object_layers', and a
// process's own profile where nothing varies it is what that cuts over
// layer_height_profile_from_ranges.
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/SlicingAdaptive.cpp and src/libslic3r/Slicing.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-10 by Contributors to print-agpl: ported to standalone
// C++23 for print-agpl, added profile point insertion, and hardened adaptive,
// smoothing, and layer cutting against degenerate nozzle and profile inputs.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#include "layers.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <numbers>

namespace print_agpl {

namespace {

constexpr double INF = std::numeric_limits<double>::infinity();
constexpr double NaN = std::numeric_limits<double>::quiet_NaN();
/// The slicer's own tolerance (libslic3r.h).
constexpr double EPSILON = 1e-4;
/// How much one layer may differ from the one below, mm (LAYER_HEIGHT_CHANGE_STEP).
constexpr double STEP = 0.04;
/// Smooth's radius, in layers, and its passes over the profile.
constexpr int RADIUS = 5;
constexpr int PASSES = 6;
/// Safety ceiling on generated layers so extreme Z heights or tiny layer heights cannot loop unboundedly.
constexpr std::size_t MAX_LAYERS = 50'000;

/// A triangle as the adaptive layers read it: the heights it spans, |n.z| and the length of the normal's horizontal part.
struct Face {
    double lo, hi, cos, sin;
};

double lerp(double a, double b, double t) { return (1 - t) * a + t * b; }
double clamp(double v, double lo, double hi) { return std::fmin(hi, std::fmax(lo, v)); }

double slope(const Face& f, double deviation) { return std::fmin(deviation / 0.184, f.cos > 1e-5 ? 1.44 * deviation * std::sqrt(f.sin / f.cos) : INF); }

std::vector<Face> faces_of(const std::vector<Piece>& pieces) {
    std::vector<Face> faces;
    for (const auto& [corners, z] : pieces) {
        const std::vector<double> tris(corners.begin(), corners.end());
        const double* t = tris.data();
        for (std::size_t i = 0; i + 9 <= tris.size(); i += 9) {
            const double ax = t[i + 3] - t[i], ay = t[i + 4] - t[i + 1], az = t[i + 5] - t[i + 2];
            const double bx = t[i + 6] - t[i], by = t[i + 7] - t[i + 1], bz = t[i + 8] - t[i + 2];
            const double nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
            double len = std::hypot(nx, ny, nz);
            if (len == 0 || std::isnan(len)) len = 1;
            const double lo = std::fmin(std::fmin(t[i + 2], t[i + 5]), t[i + 8]) + z;
            const double hi = std::fmax(std::fmax(t[i + 2], t[i + 5]), t[i + 8]) + z;
            if (!std::isfinite(lo) || !std::isfinite(hi)) continue;
            faces.push_back({lo, hi, std::abs(nz) / len, std::hypot(nx, ny) / len});
        }
    }
    std::stable_sort(faces.begin(), faces.end(), [](const Face& a, const Face& b) {
        if (a.lo != b.lo) return a.lo < b.lo;
        return a.hi < b.hi;
    });
    return faces;
}

std::vector<double> adaptive(const std::vector<Face>& faces, double top, const Layers& layers, const Nozzle& nozzle) {
    const double deviation = layers.height, first = layers.first;
    std::vector<double> profile{0, first, first, first};
    std::size_t current = 0;
    const auto next = [&](double z) {
        double height = nozzle.max;
        std::size_t id = current;
        bool hit = false;
        for (; id < faces.size(); ++id) {
            const Face& f = faces[id];
            if (f.lo >= z) break;
            if (f.hi > z) {
                if (!hit) hit = true, current = id;
                if (f.hi < z + EPSILON) continue;
                height = std::fmin(height, slope(f, deviation));
            }
        }
        height = std::fmax(height, nozzle.min);
        if (height > nozzle.min) {
            for (; id < faces.size(); ++id) {
                const Face& f = faces[id];
                if (f.lo >= z + height) break;
                if (f.hi < z + EPSILON) continue;
                const double reduced = slope(f, deviation), below = f.lo - z;
                if (reduced < below) height = below;
                else if (reduced < height) height = reduced;
            }
            height = std::fmax(height, nozzle.min);
        }
        return height;
    };
    double z = first;
    while (z + EPSILON < top && profile.size() / 2 < MAX_LAYERS) {
        double height = std::fmin(next(z), nozzle.max);
        const double last = profile.back();
        if (height - last > STEP) height = last + STEP;
        else if (last - height > STEP) height = last - STEP;
        if (!(height > EPSILON / 10) || !std::isfinite(height)) break;
        profile.push_back(z);
        profile.push_back(height);
        if (!(z + height > z)) break;
        z += height;
    }
    const double gap = top - profile[profile.size() - 2];
    if (gap > 0) profile.push_back(top), profile.push_back(clamp(gap, nozzle.min, nozzle.max));
    return profile;
}

/// The Gaussian weights of a blur RADIUS layers each way (smooth_height_profile's gauss_kernel).
const std::array<double, 2 * RADIUS + 1> WEIGHTS = [] {
    const double sigma = 0.3 * (RADIUS - 1) + 0.8, two_sq = 2 * sigma * sigma;
    std::array<double, 2 * RADIUS + 1> w{};
    for (int i = 0; i <= 2 * RADIUS; ++i) w[static_cast<std::size_t>(i)] = std::exp(-((i - RADIUS) * (i - RADIUS)) / two_sq) / std::sqrt(std::numbers::pi * two_sq);
    return w;
}();

std::vector<double> blur(const std::vector<double>& profile, const Nozzle& nozzle) {
    const std::size_t skip = 4;
    const double span = nozzle.max - nozzle.min;
    if (static_cast<double>(profile.size()) - skip < 6 || !(span > 0) || !std::isfinite(span)) return profile;
    std::vector<double> out(profile.begin(), profile.begin() + skip);
    const auto n = static_cast<std::ptrdiff_t>(profile.size());
    for (std::ptrdiff_t i = skip; i < n; i += 2) {
        double sum = 0, total = 0;
        for (std::ptrdiff_t j = std::max<std::ptrdiff_t>(i - 2 * RADIUS, skip); j <= std::min<std::ptrdiff_t>(i + 2 * RADIUS, n - 2); j += 2) {
            if (std::abs(profile[static_cast<std::size_t>(i)] - profile[static_cast<std::size_t>(j)]) > RADIUS) continue;
            const double w = WEIGHTS[static_cast<std::size_t>(RADIUS + (j - i) / 2)] * std::sqrt(std::abs(nozzle.max - profile[static_cast<std::size_t>(j + 1)]) / span);
            sum += w * profile[static_cast<std::size_t>(j + 1)];
            total += w;
        }
        // A last point with no thickness after it has none to keep.
        const double own = static_cast<std::size_t>(i + 1) < profile.size() ? profile[static_cast<std::size_t>(i + 1)] : NaN;
        out.push_back(profile[static_cast<std::size_t>(i)]);
        out.push_back(clamp(total == 0 ? own : sum / total, nozzle.min, nozzle.max));
    }
    return out;
}

/// The layer thickness a profile gives at `z`, as the slicer reads it between two of its points.
double thickness_at(const std::vector<double>& profile, double z) {
    if (profile.size() < 2) return 0;
    std::size_t i = 0;
    while (i + 3 < profile.size() && profile[i + 2] <= z) i += 2;
    if (i + 3 >= profile.size()) return profile[i + 1];
    const double dz = profile[i + 2] - profile[i];
    if (!(dz > 0) || !std::isfinite(dz)) return profile[i + 1];
    return lerp(profile[i + 1], profile[i + 3], (z - profile[i]) / dz);
}

}  // namespace

std::optional<std::vector<double>> variable_profile(const std::vector<Piece>& pieces, double top, const Layers& layers, const Nozzle& nozzle) {
    if (!std::isfinite(top) || !std::isfinite(layers.height) || !std::isfinite(layers.first) || !std::isfinite(nozzle.min) || !std::isfinite(nozzle.max)) return std::nullopt;
    if (!(nozzle.min > 0) || !(nozzle.max >= nozzle.min) || !(layers.first > 0) || !(layers.height > 0)) return std::nullopt;
    if (top <= layers.first + EPSILON) return std::nullopt;
    std::vector<double> profile = adaptive(faces_of(pieces), top, layers, nozzle);
    for (int i = 0; i < PASSES; ++i) profile = blur(profile, nozzle);
    return profile;
}

/// Ending the first's height at the top instead had the layers thin or thicken all the way up, off the slicer's: at 0.28 mm
/// a magnet's pause came a layer late, after the layer that sealed it in.
std::vector<double> fixed_profile(double top, const Layers& layers) { return {0, layers.first, layers.first, layers.height, std::fmax(top, layers.first), layers.height}; }

std::vector<double> with_point(const std::vector<double>& profile, double z) {
    std::size_t i = 0;
    while (i < profile.size() && !(i % 2 == 0 && profile[i] >= z - 1e-6)) ++i;
    if (i < profile.size() && std::abs(profile[i] - z) <= 1e-6) return profile;
    std::vector<double> out(profile.begin(), profile.begin() + static_cast<std::ptrdiff_t>(i));
    out.push_back(z);
    out.push_back(thickness_at(profile, z));
    out.insert(out.end(), profile.begin() + static_cast<std::ptrdiff_t>(i), profile.end());
    return out;
}

std::vector<std::array<double, 2>> layers_of(const std::vector<double>& profile, double top, const Nozzle& nozzle) {
    if (profile.size() < 2 || !std::isfinite(top) || !std::isfinite(nozzle.min) || !(nozzle.min >= 0)) return {};
    const double first = profile[1];
    if (!(first > 0) || !std::isfinite(first)) return {};
    std::vector<std::array<double, 2>> out{{0, first}};
    double z = first;
    std::size_t idx = 0;
    double slice = z + 0.5 * nozzle.min;
    while (slice < top && out.size() < MAX_LAYERS) {
        std::size_t next = idx + 2;
        while (next + 1 < profile.size() && slice >= profile[next]) idx = next, next += 2;
        double height = profile[idx + 1];
        if (next + 1 < profile.size()) {
            const double dz = profile[next] - profile[idx];
            if (dz > 0 && std::isfinite(dz)) height = lerp(profile[idx + 1], profile[next + 1], (slice - profile[idx]) / dz);
        }
        if (!(height > 0) || !std::isfinite(height)) break;
        slice = z + 0.5 * height;
        if (slice >= top) break;
        out.push_back({z, z + height});
        if (!(z + height > z)) break;
        z += height;
        slice = z + 0.5 * nozzle.min;
    }
    return out;
}

}  // namespace print_agpl
