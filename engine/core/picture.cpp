// Core `pictureArea` job: crops, rescales, optionally brightens shadows, and
// overlays an original-pixel coordinate grid on a PNG or JPEG in a child
// process (untrusted user image) so small details and proportions can be read.
#include "core/picture.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <optional>
#include <string>
#include <vector>

#include "core/font.hpp"
#include "core/images.hpp"
#include "core/text.hpp"

namespace cadeng::core {

namespace {

/// Lift dark shadows with a smooth gamma curve without clipping highlights, preserving alpha.
void brighten_rgba(std::vector<std::uint8_t>& rgba) {
    std::array<std::uint8_t, 256> lut{};
    for (std::size_t i = 0; i < 256; ++i) {
        const double lifted = std::pow(static_cast<double>(i) / 255.0, 0.58) * 255.0;
        lut[i] = static_cast<std::uint8_t>(std::clamp(std::lround(lifted), 0L, 255L));
    }
    for (std::size_t i = 0; i + 3 < rgba.size(); i += 4) {
        rgba[i] = lut[rgba[i]];
        rgba[i + 1] = lut[rgba[i + 1]];
        rgba[i + 2] = lut[rgba[i + 2]];
    }
}

void blend_pixel(std::vector<std::uint8_t>& rgba, std::size_t ow, std::size_t oh, std::size_t x, std::size_t y, std::uint8_t r, std::uint8_t g, std::uint8_t b, double alpha) {
    if (x >= ow || y >= oh) return;
    std::uint8_t* p = rgba.data() + (y * ow + x) * 4;
    const double inv = 1.0 - alpha;
    p[0] = static_cast<std::uint8_t>(std::round(p[0] * inv + r * alpha));
    p[1] = static_cast<std::uint8_t>(std::round(p[1] * inv + g * alpha));
    p[2] = static_cast<std::uint8_t>(std::round(p[2] * inv + b * alpha));
    // Raise alpha too so grid lines and labels remain legible over transparent PNG areas.
    p[3] = static_cast<std::uint8_t>(std::round(p[3] * inv + 255.0 * alpha));
}

void fill_rect(std::vector<std::uint8_t>& rgba, std::size_t ow, std::size_t oh, int x0, int y0, int w, int h, std::uint8_t r, std::uint8_t g, std::uint8_t b, double alpha) {
    const int x_end = std::min(x0 + w, static_cast<int>(ow));
    const int y_end = std::min(y0 + h, static_cast<int>(oh));
    for (int y = std::max(0, y0); y < y_end; ++y)
        for (int x = std::max(0, x0); x < x_end; ++x)
            blend_pixel(rgba, ow, oh, static_cast<std::size_t>(x), static_cast<std::size_t>(y), r, g, b, alpha);
}

/// A grid's number lettered in white in the engine's font, its top left at (x0, y0).
void draw_digits(std::vector<std::uint8_t>& rgba, std::size_t ow, std::size_t oh, int x0, int y0, const std::string& text, int scale) {
    letter(*code_points(text, false), scale, [&](int x, int y) {
        if (x0 + x >= 0 && y0 + y >= 0) blend_pixel(rgba, ow, oh, static_cast<std::size_t>(x0 + x), static_cast<std::size_t>(y0 + y), 255, 255, 255, 1.0);
    });
}

/// Choose a round original-pixel grid spacing yielding <= 20 lines on the longer side and >= 32 output px between lines.
int choose_grid_step(double cw, double ch, std::size_t ow, std::size_t oh) {
    constexpr std::array<int, 8> STEPS = {10, 20, 25, 50, 100, 200, 250, 500};
    const double span = std::max(cw, ch);
    const double px_per_orig = std::min(static_cast<double>(ow) / cw, static_cast<double>(oh) / ch);
    for (const int step : STEPS)
        if (span / static_cast<double>(step) <= 20.0 && static_cast<double>(step) * px_per_orig >= 32.0) return step;
    return STEPS.back();
}

/// Overlay a numbered coordinate grid measured in original-image pixels and return its spacing.
int draw_grid(std::vector<std::uint8_t>& rgba, std::size_t ow, std::size_t oh, double x0, double y0, double cw, double ch) {
    const int step = choose_grid_step(cw, ch, ow, oh);
    const int first_x = static_cast<int>(std::ceil(x0 / static_cast<double>(step))) * step;
    const int first_y = static_cast<int>(std::ceil(y0 / static_cast<double>(step))) * step;
    const int end_x = static_cast<int>(x0 + cw);
    const int end_y = static_cast<int>(y0 + ch);
    const auto map_pos = [](int orig, double origin, double span, std::size_t out_size) -> std::size_t {
        const long mapped = std::lround((static_cast<double>(orig) - origin) * static_cast<double>(out_size) / span);
        return static_cast<std::size_t>(std::clamp(mapped, 0L, static_cast<long>(out_size - 1)));
    };
    // Draw dual-contrast lines (dark shadow + bright cyan) so lines stay visible on both black and white subjects.
    for (int px = first_x; px < end_x; px += step) {
        const std::size_t ox = map_pos(px, x0, cw, ow);
        const bool major = (px % (step * 5)) == 0;
        const double line_alpha = major ? 0.85 : 0.60;
        const double shadow_alpha = major ? 0.55 : 0.40;
        for (std::size_t oy = 0; oy < oh; ++oy) {
            if (ox + 1 < ow) blend_pixel(rgba, ow, oh, ox + 1, oy, 0, 0, 0, shadow_alpha);
            blend_pixel(rgba, ow, oh, ox, oy, 0, 229, 255, line_alpha);
        }
    }
    for (int py = first_y; py < end_y; py += step) {
        const std::size_t oy = map_pos(py, y0, ch, oh);
        const bool major = (py % (step * 5)) == 0;
        const double line_alpha = major ? 0.85 : 0.60;
        const double shadow_alpha = major ? 0.55 : 0.40;
        for (std::size_t ox = 0; ox < ow; ++ox) {
            if (oy + 1 < oh) blend_pixel(rgba, ow, oh, ox, oy + 1, 0, 0, 0, shadow_alpha);
            blend_pixel(rgba, ow, oh, ox, oy, 0, 229, 255, line_alpha);
        }
    }
    const int font_scale = std::max(ow, oh) >= 400 ? 2 : 1;
    const int glyph_w = 5 * font_scale, glyph_h = 7 * font_scale, gap = font_scale;
    const int pad_x = 2 * font_scale, pad_y = font_scale + 1, margin = 2 * font_scale;
    const int pill_h = glyph_h + 2 * pad_y;
    const auto pill_width = [&](const std::string& s) {
        const int n = static_cast<int>(s.size());
        return n * glyph_w + std::max(0, n - 1) * gap + 2 * pad_x;
    };
    const int max_y_pill = pill_width(std::to_string(std::max(0, end_y - 1)));
    // Reserve the top-left corner so x-axis and y-axis coordinate pills never collide.
    int last_x_right = margin + max_y_pill + 2 * font_scale;
    for (int px = first_x; px < end_x; px += step) {
        const std::string label = std::to_string(px);
        const int pw = pill_width(label);
        const int lx = static_cast<int>(map_pos(px, x0, cw, ow)) - pw / 2;
        if (lx < last_x_right || lx + pw + margin > static_cast<int>(ow) || margin + pill_h > static_cast<int>(oh)) continue;
        fill_rect(rgba, ow, oh, lx, margin, pw, pill_h, 0, 0, 0, 0.80);
        draw_digits(rgba, ow, oh, lx + pad_x, margin + pad_y, label, font_scale);
        last_x_right = lx + pw + 2 * font_scale;
    }
    int last_y_bottom = margin + pill_h + 2 * font_scale;
    for (int py = first_y; py < end_y; py += step) {
        const std::string label = std::to_string(py);
        const int pw = pill_width(label);
        const int ty = static_cast<int>(map_pos(py, y0, ch, oh)) - pill_h / 2;
        if (ty < last_y_bottom || ty + pill_h + margin > static_cast<int>(oh) || margin + pw > static_cast<int>(ow)) continue;
        fill_rect(rgba, ow, oh, margin, ty, pw, pill_h, 0, 0, 0, 0.80);
        draw_digits(rgba, ow, oh, margin + pad_x, ty + pad_y, label, font_scale);
        last_y_bottom = ty + pill_h + 2 * font_scale;
    }
    return step;
}

/// Bilinear, each pixel of the result sampled at its center.
std::vector<std::uint8_t> enlarged(const Pixels& p, std::size_t x0, std::size_t y0, double cw, double ch, std::size_t ow, std::size_t oh) {
    std::vector<std::uint8_t> out(ow * oh * 4);
    for (std::size_t oy = 0; oy < oh; ++oy) {
        const double sy = std::min(ch - 1, std::max(0.0, ((static_cast<double>(oy) + 0.5) * ch) / static_cast<double>(oh) - 0.5));
        const double iy = std::floor(sy), fy = sy - iy, ny = std::min(ch - 1, iy + 1);
        for (std::size_t ox = 0; ox < ow; ++ox) {
            const double sx = std::min(cw - 1, std::max(0.0, ((static_cast<double>(ox) + 0.5) * cw) / static_cast<double>(ow) - 0.5));
            const double ix = std::floor(sx), fx = sx - ix, nx = std::min(cw - 1, ix + 1);
            const auto at = [&](double y, double x) { return ((y0 + static_cast<std::size_t>(y)) * p.width + x0 + static_cast<std::size_t>(x)) * 4; };
            const std::size_t a = at(iy, ix), b = at(iy, nx), c = at(ny, ix), d = at(ny, nx);
            for (int k = 0; k < 4; ++k) {
                const double v = (p.rgba[a + k] * (1 - fx) + p.rgba[b + k] * fx) * (1 - fy) + (p.rgba[c + k] * (1 - fx) + p.rgba[d + k] * fx) * fy;
                out[(oy * ow + ox) * 4 + k] = static_cast<std::uint8_t>(std::round(v));
            }
        }
    }
    return out;
}

/// Each pixel of the result the mean of the picture's pixels it covers.
std::vector<std::uint8_t> shrunk(const Pixels& p, std::size_t x0, std::size_t y0, double cw, double ch, std::size_t ow, std::size_t oh) {
    std::vector<std::uint8_t> out(ow * oh * 4);
    const auto span = [](double o, double cut, double size) {
        const double from = std::floor((o * cut) / size);
        return std::pair<double, double>(from, std::max(from + 1, std::floor(((o + 1) * cut) / size)));
    };
    for (std::size_t oy = 0; oy < oh; ++oy) {
        const auto [ya, yb] = span(static_cast<double>(oy), ch, static_cast<double>(oh));
        for (std::size_t ox = 0; ox < ow; ++ox) {
            const auto [xa, xb] = span(static_cast<double>(ox), cw, static_cast<double>(ow));
            double sum[4] = {0, 0, 0, 0};
            for (auto y = static_cast<std::size_t>(ya); y < static_cast<std::size_t>(yb); ++y)
                for (auto x = static_cast<std::size_t>(xa); x < static_cast<std::size_t>(xb); ++x)
                    for (int k = 0; k < 4; ++k) sum[k] += p.rgba[((y0 + y) * p.width + x0 + x) * 4 + k];
            const double count = (yb - ya) * (xb - xa);
            for (int k = 0; k < 4; ++k) out[(oy * ow + ox) * 4 + k] = static_cast<std::uint8_t>(std::round(sum[k] / count));
        }
    }
    return out;
}

Out picture_area(Job& job) {
    const Value& args = job.args();
    const auto bytes = args[0].bytes();
    const std::string mime(args[1].string());
    const Value region = args[2];
    const double raw_longest = args[3].number(), raw_most = args[4].number();
    const double longest = std::isfinite(raw_longest) ? std::clamp(raw_longest, 1.0, 8192.0) : 1024.0;
    const double most = std::isfinite(raw_most) ? std::clamp(raw_most, 0.01, 32.0) : 1.0;
    bool want_grid = false, want_brighten = false;
    if (args.size() > 5 && args[5].is_object()) {
        const Value opts = args[5];
        if (opts["grid"].is_bool()) want_grid = opts["grid"].boolean();
        if (opts["brighten"].is_bool()) want_brighten = opts["brighten"].boolean();
    }
    const bool jpeg = mime == "image/jpeg";
    Pixels pixels;
    std::string why;
    if (!(jpeg ? read_jpeg(bytes, pixels, why) : read_png(bytes, pixels, why))) return Out::Object{{"unread", "it could not be decoded as a " + std::string(jpeg ? "JPEG" : "PNG") + ": " + why}};
    if (pixels.width == 0 || pixels.height == 0) return Out::Object{{"unread", "image has zero dimensions"}};
    const auto width = static_cast<double>(pixels.width), height = static_cast<double>(pixels.height);
    const auto clamp01 = [](double v, double fallback) { return std::isfinite(v) ? std::clamp(v, 0.0, 1.0) : fallback; };
    const double left = clamp01(region[0].number(), 0.0), top = clamp01(region[1].number(), 0.0);
    const double right = std::max(left, clamp01(region[2].number(), 1.0)), bottom = std::max(top, clamp01(region[3].number(), 1.0));
    const double x0 = std::clamp(std::floor(left * width), 0.0, width - 1);
    const double y0 = std::clamp(std::floor(top * height), 0.0, height - 1);
    const double cw = std::clamp(std::ceil(right * width) - x0, 1.0, width - x0);
    const double ch = std::clamp(std::ceil(bottom * height) - y0, 1.0, height - y0);
    const double scale = std::min(most, longest / std::max(cw, ch));
    const auto ow = static_cast<std::size_t>(std::max(1.0, std::round(cw * scale)));
    const auto oh = static_cast<std::size_t>(std::max(1.0, std::round(ch * scale)));
    const auto x = static_cast<std::size_t>(x0), y = static_cast<std::size_t>(y0);
    auto rgba = scale >= 1 ? enlarged(pixels, x, y, cw, ch, ow, oh) : shrunk(pixels, x, y, cw, ch, ow, oh);
    if (want_brighten) brighten_rgba(rgba);
    std::optional<int> grid_step;
    if (want_grid) grid_step = draw_grid(rgba, ow, oh, x0, y0, cw, ch);
    std::vector<std::uint8_t> written;
    if (jpeg) {
        written = write_jpeg(rgba.data(), ow, oh, 90);
    } else if (pixels.alpha) {
        written = write_png(rgba.data(), ow, oh, 4);
    } else {
        // Its fourth byte left out where the picture has no transparency.
        std::vector<std::uint8_t> rgb(ow * oh * 3);
        for (std::size_t i = 0; i < ow * oh; ++i) std::memcpy(rgb.data() + i * 3, rgba.data() + i * 4, 3);
        written = write_png(rgb.data(), ow, oh, 3);
    }
    Bytes data{std::move(written)};
    Out::Object out{
        {"mimeType", mime},
        {"data", std::move(data)},
        {"of", Out::Array{width, height}},
        {"cut", Out::Array{cw, ch}},
        {"size", Out::Array{static_cast<double>(ow), static_cast<double>(oh)}},
        {"scale", scale},
    };
    if (grid_step) {
        out.emplace_back("gridStep", *grid_step);
        out.emplace_back("origin", Out::Array{x0, y0});
    }
    return out;
}

}  // namespace

void picture_job(Registry& registry) { registry.child("pictureArea", picture_area); }

}  // namespace cadeng::core
