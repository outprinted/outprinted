// print-agpl: what is flushed out of the nozzle between two filaments, worked
// out the way OrcaSlicer works it out: FlushVolCalculator, the measured colors
// GenericFlushPredictor reads, get_min_flush_volumes, and the table its
// command line makes of them for a project that has none.
//
// A change flushes what the nozzle still holds of the filament before it, and
// on top of that the more the further apart the two colors are: the most from
// a dark one to a light one. Two colors that look like two of the measured
// ones (within 5 by CIEDE2000) take what was measured. Into a support material
// a fixed, small volume is enough, and out of one it is never less than a
// large one.
//
// The arithmetic is single precision where OrcaSlicer's is, and rounds down
// where it does, so a table is the same as its own to the cubic millimeter.
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/FlushVolCalc.cpp, src/libslic3r/FlushVolPredictor.cpp,
//   src/slic3r/Utils/ColorSpaceConvert.cpp, src/slic3r/GUI/Plater.cpp and
//   src/OrcaSlicer.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-20 by Contributors to print-agpl: ported to standalone
// C++23, the measured colors read from text the request brings.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#include "purge.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <map>
#include <numbers>
#include <sstream>

namespace print_agpl {
namespace {

constexpr double PI = std::numbers::pi;

/// Out of a support material, at the least, mm³ (g_min_flush_volume_from_support).
constexpr int LEAST_FROM_SUPPORT = 700;
/// Into a support material, mm³ (g_flush_volume_to_support).
constexpr int TO_SUPPORT = 230;
/// The most a change flushes, mm³ (g_max_flush_volume).
constexpr int MOST = 20000;
/// Where the filament has a say in how far it is drawn back (LongRectrationLevel's EnableFilament).
constexpr int FILAMENTS_SAY = 2;
/// How far apart two colors that are taken for the same may be, by CIEDE2000 (is_similar_color).
constexpr float SAME_COLOR = 5.0F;

using Rgb = std::array<unsigned char, 3>;

struct Color {
    Rgb rgb{0, 0, 0};
    bool clear = false;
};

/// A color as OrcaSlicer reads it (BitmapCache::parse_color4): black where it is none.
Color color_of(const std::string& hex) {
    const auto digit = [](char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; };
    Color out;
    if ((hex.size() != 7 && hex.size() != 9) || hex.front() != '#') return out;
    std::array<int, 4> bytes{0, 0, 0, 255};
    for (std::size_t i = 0; 2 * i + 2 < hex.size(); ++i) {
        const int high = digit(hex[2 * i + 1]), low = digit(hex[2 * i + 2]);
        if (high < 0 || low < 0) return out;
        bytes[i] = high * 16 + low;
    }
    // A clear filament is taken for a white one.
    out.clear = bytes[3] == 0;
    for (std::size_t i = 0; i < 3; ++i) out.rgb[i] = static_cast<unsigned char>(out.clear ? 255 : bytes[i]);
    return out;
}

using Lab = std::array<double, 3>;

Lab lab_of(const Rgb& color) {
    const auto linear = [](unsigned char byte) {
        const double x = static_cast<double>(byte) / 255.0;
        return (x > 0.04045 ? std::pow((x + 0.055) / 1.055, 2.4) : x / 12.92) * 100;
    };
    const double r = linear(color[0]), g = linear(color[1]), b = linear(color[2]);
    const auto f = [](double t) { return t > static_cast<double>(0.008856F) ? std::pow(t, 1.0 / 3.0) : 7.787 * t + 0.137931; };
    const double x = f((0.412453 * r + 0.357580 * g + 0.180423 * b) / 95.0489);
    const double y = f((0.212671 * r + 0.715160 * g + 0.072169 * b) / 100);
    const double z = f((0.019334 * r + 0.119193 * g + 0.950227 * b) / 108.8840);
    return {116.0 * y - 16.0, 500.0 * (x - y), 200.0 * (y - z)};
}

/// How far apart two colors look, by CIEDE2000 (calc_color_distance).
float distance_between(const Rgb& one, const Rgb& other) {
    const Lab a = lab_of(one), b = lab_of(other);
    const auto radians = [](double degrees) { return degrees * PI / 180.0; };
    const double far = std::pow(25, 7);
    const double mean = std::pow((std::hypot(a[1], a[2]) + std::hypot(b[1], b[2])) / 2.0, 7);
    const double g = 0.5 * (1 - std::sqrt(mean / (mean + far)));
    const double a1 = (1.0 + g) * a[1], a2 = (1.0 + g) * b[1];
    const double c1 = std::sqrt(a1 * a1 + a[2] * a[2]), c2 = std::sqrt(a2 * a2 + b[2] * b[2]);
    const auto hue = [](double along, double across) {
        if (along == 0 && across == 0) return 0.0;
        const double h = std::atan2(across, along);
        return h < 0 ? h + PI * 2 : h;
    };
    const double h1 = hue(a1, a[2]), h2 = hue(a2, b[2]);
    const bool grey = c1 * c2 == 0;
    double turn = 0;
    if (!grey) {
        turn = h2 - h1;
        if (turn < -PI) turn += 2 * PI;
        else if (turn > PI) turn -= 2 * PI;
        turn = 2 * std::sqrt(c1 * c2) * std::sin(turn / 2.);
    }
    const double l = (a[0] + b[0]) / 2.0, c = (c1 + c2) / 2.0, sum = h1 + h2;
    const double h = grey ? sum : std::fabs(h1 - h2) <= PI ? sum / 2 : sum < 2 * PI ? (sum + 2 * PI) / 2.0 : (sum - 2 * PI) / 2.0;
    const double t = 1 - 0.17 * std::cos(h - radians(30)) + 0.24 * std::cos(2 * h) + 0.32 * std::cos(3 * h + radians(6)) - 0.2 * std::cos(4 * h - radians(63));
    const double bend = radians(30) * std::exp(-std::pow((h - radians(275)) / radians(25), 2));
    const double rc = 2 * std::sqrt(std::pow(c, 7) / (std::pow(c, 7) + far));
    const double off = std::pow(l - 50, 2);
    const double sl = 1 + (0.015 * off) / std::sqrt(20 + off), sc = 1 + 0.045 * c, sh = 1 + 0.015 * c * t;
    const double dl = (b[0] - a[0]) / sl, dc = (c2 - c1) / sc, dh = turn / sh;
    return static_cast<float>(std::sqrt(dl * dl + dc * dc + dh * dh - std::sin(2 * bend) * rc * dc * dh));
}

/// A file of measured colors (FlushVolPredictor): the colors, and what each change between two of them was measured to flush.
class Measured {
  public:
    explicit Measured(const std::string& text) {
        std::istringstream in(text);
        std::string line, word;
        std::getline(in, line);  // "colors"
        std::getline(in, line);
        std::vector<Rgb> colors;
        for (std::istringstream words(line); words >> word;) {
            if (word.size() != 7 || word[0] != '#') return;
            colors.push_back(color_of(word).rgb);
        }
        std::getline(in, line);  // "src dst flush"
        std::map<std::pair<Rgb, Rgb>, float> flushed;
        while (std::getline(in, line)) {
            std::istringstream words(line);
            std::string from, to;
            float volume = 0;
            if (!(words >> from >> to >> volume) || !std::isfinite(volume) || from.size() != 7 || to.size() != 7) return;
            flushed.emplace(std::pair{color_of(from).rgb, color_of(to).rgb}, std::clamp(volume, 0.F, static_cast<float>(MOST)));
        }
        colors_ = std::move(colors);
        flushed_ = std::move(flushed);
    }

    /// What was measured between the two it has that look like these; none where it has no such two.
    std::optional<float> between(const Rgb& from, const Rgb& to) const {
        const auto like = [&](const Rgb& color) { return std::find_if(colors_.begin(), colors_.end(), [&](const Rgb& c) { return !(distance_between(c, color) > SAME_COLOR); }); };
        const auto one = like(from), other = like(to);
        if (one == colors_.end() || other == colors_.end()) return std::nullopt;
        const auto at = flushed_.find({*one, *other});
        return at == flushed_.end() ? std::nullopt : std::optional<float>(at->second);
    }

  private:
    std::vector<Rgb> colors_;
    std::map<std::pair<Rgb, Rgb>, float> flushed_;
};

struct Hsv {
    float h, s, v;
};

Hsv hsv_of(float r, float g, float b) {
    const float most = std::max(std::max(r, g), b), least = std::min(std::min(r, g), b), delta = most - least;
    Hsv out{0.F, 0.F, most};
    if (std::abs(delta) >= 0.001) {
        if (most == r) out.h = 60.F * std::fmod((g - b) / delta, 6.F);
        else if (most == g) out.h = 60.F * ((b - r) / delta + 2);
        else out.h = 60.F * ((r - g) / delta + 4);
    }
    if (std::abs(most) >= 0.001) out.s = delta / most;
    return out;
}

float radians_of(float degrees) { return static_cast<float>(degrees / 180.F * PI); }
float luminance(float r, float g, float b) { return static_cast<float>(r * 0.3 + g * 0.59 + b * 0.11); }

/// What the two colors alone ask for (calc_flush_vol_rgb).
int between_colors(const Rgb& from, const Rgb& to) {
    const auto unit = [](unsigned char byte) { return static_cast<float>(byte) / 255.F; };
    const float fr = unit(from[0]), fg = unit(from[1]), fb = unit(from[2]), tr = unit(to[0]), tg = unit(to[1]), tb = unit(to[2]);
    const Hsv f = hsv_of(fr, fg, fb), t = hsv_of(tr, tg, tb);
    const float fh = radians_of(f.h), th = radians_of(t.h);
    const float dx = std::cos(fh) * f.s * f.v - std::cos(th) * t.s * t.v, dy = std::sin(fh) * f.s * f.v - std::sin(th) * t.s * t.v;
    float tint = std::min(1.2F, std::sqrt(dx * dx + dy * dy));
    // A difference shows more on a light color, and more after a dark one.
    const float was = luminance(fr, fg, fb), is = luminance(tr, tg, tb);
    float light = 0.F;
    if (is >= was) light = std::pow(is - was, 0.7F) * 560.F;
    else {
        light = (was - is) * 80.F;
        tint = std::min(static_cast<float>(0.67 * t.v + 0.33 * f.v), tint);
    }
    const float tinted = 230.F * tint;
    const float volume = std::sqrt(tinted * tinted + light * light - 2 * tinted * light * std::cos(radians_of(120.F)));
    return static_cast<int>(std::max(volume, 60.F));
}

int clamp_int(double v, int lo, int hi) {
    if (!std::isfinite(v)) return lo;
    return static_cast<int>(std::clamp(v, static_cast<double>(lo), static_cast<double>(hi)));
}

/// What a change flushes (calc_flush_vol), `left` the last filament's still in the nozzle.
int between(const Color& from, const Color& to, int left, int dataset, const Measured* measured) {
    const std::optional<float> known = measured ? measured->between(from.rgb, to.rgb) : std::nullopt;
    if (dataset != 0 && known) return clamp_int(*known, 0, MOST);
    double volume = known ? static_cast<double>(clamp_int(*known, 0, MOST)) : static_cast<double>(between_colors(from.rgb, to.rgb));
    // Both weigh a luminance of 0 to 255 against a share of one, as OrcaSlicer does: any color but black counts as light, and black alone as dark.
    if (dataset != 0 && luminance(from.rgb[0], from.rgb[1], from.rgb[2]) > 180.F / 255.F && luminance(to.rgb[0], to.rgb[1], to.rgb[2]) < 75.F / 255.F) volume *= 1.3;
    return clamp_int(volume + static_cast<double>(left), 0, MOST);
}

/// What of a filament is still in the nozzle once it is cut, mm³ (get_min_flush_volumes): less than nothing where more is drawn back than the nozzle is said to hold.
int left_in(const PurgeNozzle& nozzle, int level, const PurgeFilament& filament) {
    int back = level != 0 && nozzle.retracts ? clamp_int(nozzle.retraction, 0, 10000) : 0;
    if (filament.retracts && !*filament.retracts) back = 0;
    else if (filament.retracts && level == FILAMENTS_SAY) back = clamp_int(filament.retraction.value_or(nozzle.retraction), 0, 10000);
    const int vol = clamp_int(nozzle.volume, 0, 100000);
    return clamp_int(static_cast<double>(vol) - PI * 1.75 * 1.75 / 4.0 * back, -100000, 100000);
}

}  // namespace

std::vector<std::vector<int>> purge_volumes(int level, const std::vector<PurgeNozzle>& nozzles, const std::vector<PurgeFilament>& filaments, const std::vector<std::string>& measured) {
    std::vector<Measured> files;
    for (const std::string& text : measured) files.emplace_back(text);
    std::vector<Color> colors;
    for (const PurgeFilament& f : filaments) colors.push_back(color_of(f.color));
    std::vector<std::vector<int>> out;
    for (const PurgeNozzle& nozzle : nozzles) {
        const Measured* known = nozzle.dataset >= 0 && static_cast<std::size_t>(nozzle.dataset) < files.size() ? &files[static_cast<std::size_t>(nozzle.dataset)] : nullptr;
        std::vector<int> table;
        for (std::size_t from = 0; from < filaments.size(); ++from)
            for (std::size_t to = 0; to < filaments.size(); ++to) {
                int volume = 0;
                if (from != to && filaments[to].support) volume = TO_SUPPORT;
                else if (from != to) {
                    volume = between(colors[from], colors[to], left_in(nozzle, level, filaments[from]), nozzle.dataset, known);
                    if (filaments[from].support) volume = std::max(volume, LEAST_FROM_SUPPORT);
                }
                table.push_back(volume);
            }
        out.push_back(std::move(table));
    }
    return out;
}

}  // namespace print_agpl
