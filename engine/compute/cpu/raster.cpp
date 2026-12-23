// Pictures drawn on the CPU (compute/kinds.hpp), primitive by primitive in the
// order they come, each over its pixels in rows, each line step by step. A
// triangle is filled where a pixel's center is inside each of its edges, one
// on an edge the triangle's that walks it up the screen, or rightward where it
// is level, with its depth in perspective, tested against the depth drawn
// there, and on a cut, against the plane; a line stepped pixel by pixel, each
// step rounded to the nearest pixel. Numbers are doubles; the picture's colors
// and depths are float32, stored as they are drawn.
#include "compute/kinds.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <limits>

namespace cadeng {

namespace {

/// A picture's pixels where they are drawn: no depth (nullptr) for no depth test, no triangles for none kept.
struct Pixels {
    float* rgb;
    float* depth;
    std::int32_t* tri;
    int width, height;
};

/// The depth drawn at a pixel, where the picture keeps depths; past every depth where it does not.
double depth_at(const Pixels& t, std::size_t i) { return t.depth ? t.depth[i] : std::numeric_limits<double>::quiet_NaN(); }

/// One edge of a screen triangle as a pixel's center is tested against it: measured from its lesser end whichever way the triangle walks it, so the two triangles on it agree, one negated; `owns` it where a center on it is this triangle's.
struct Edge {
    double x, y, dx, dy, k;
    bool owns;
};

Edge edge_of(const Screen& p, const Screen& q, double winding) {
    const bool flip = p[0] > q[0] || (p[0] == q[0] && p[1] > q[1]);
    const Screen& u = flip ? q : p;
    const Screen& v = flip ? p : q;
    const double dx = winding * (q[0] - p[0]), dy = winding * (q[1] - p[1]);
    return {u[0], u[1], v[0] - u[0], v[1] - u[1], flip ? -winding : winding, dy < 0 || (dy == 0 && dx > 0)};
}

double inward(const Edge& e, double px, double py) { return e.k * (e.dx * (py - e.y) - e.dy * (px - e.x)); }

/// What a triangle sets up before its pixels: the pixels it may cover, its edges and its corners' inverse depths.
struct Setup {
    int minX, maxX, minY, maxY;
    double inv, ia, ib, ic;
    Edge ea, eb, ec;
};

/// A triangle's setup on a picture `width` × `height`; false where it draws nothing.
bool setup_of(const Fill& f, int width, int height, Setup& s) {
    const Screen &a = f.a, &b = f.b, &c = f.c;
    const double x0 = std::max(0.0, std::floor(std::fmin(std::fmin(a[0], b[0]), c[0])));
    const double x1 = std::min(static_cast<double>(width - 1), std::ceil(std::fmax(std::fmax(a[0], b[0]), c[0])));
    const double y0 = std::max(0.0, std::floor(std::fmin(std::fmin(a[1], b[1]), c[1])));
    const double y1 = std::min(static_cast<double>(height - 1), std::ceil(std::fmax(std::fmax(a[1], b[1]), c[1])));
    if (std::isnan(x0) || std::isnan(x1) || std::isnan(y0) || std::isnan(y1) || x0 > x1 || y0 > y1) return false;
    const double area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (std::fabs(area) < 1e-9) return false;
    const double winding = area > 0 ? 1.0 : area < 0 ? -1.0 : area;
    s.inv = 1 / std::fabs(area);
    s.ea = edge_of(b, c, winding);
    s.eb = edge_of(c, a, winding);
    s.ec = edge_of(a, b, winding);
    s.ia = 1 / a[2];
    s.ib = 1 / b[2];
    s.ic = 1 / c[2];
    s.minX = static_cast<int>(x0);
    s.maxX = static_cast<int>(x1);
    s.minY = static_cast<int>(y0);
    s.maxY = static_cast<int>(y1);
    return true;
}

/// A triangle drawn at pixel x, y of its setup's.
void fill_pixel(const Pixels& t, const Fill& f, const Setup& s, const Cut& cut, int x, int y) {
    const double py = y + 0.5, px = x + 0.5;
    const double sa = inward(s.ea, px, py), sb = inward(s.eb, px, py), sc = inward(s.ec, px, py);
    if (sa < 0 || sb < 0 || sc < 0 || (sa == 0 && !s.ea.owns) || (sb == 0 && !s.eb.owns) || (sc == 0 && !s.ec.owns)) return;
    const double w0 = sa * s.inv, w1 = sb * s.inv, w2 = sc * s.inv;
    const double iz = w0 * s.ia + w1 * s.ib + w2 * s.ic;
    const double z = f.cut ? (1 - f.lead) / iz : 1 / iz;
    const std::size_t i = static_cast<std::size_t>(y) * static_cast<std::size_t>(t.width) + static_cast<std::size_t>(x);
    if (z >= depth_at(t, i) || z < f.front) return;
    if (f.cut) {
        const double w = (w0 * f.w[0] * s.ia + w1 * f.w[1] * s.ib + w2 * f.w[2] * s.ic) / iz;
        if (cut.k * w + cut.constant < 0) return;
    }
    float* rgb = t.rgb + i * 3;
    if (f.opacity < 1) {
        for (int k = 0; k < 3; ++k) rgb[k] = static_cast<float>(rgb[k] + (f.shade[k] - rgb[k]) * f.opacity);
        return;
    }
    if (t.depth) t.depth[i] = static_cast<float>(z);
    if (t.tri) t.tri[i] = f.id;
    for (int k = 0; k < 3; ++k) rgb[k] = static_cast<float>(f.shade[k]);
}

/// A line from p to q as it is stepped, its pixels one a step; none (`steps` 0) for one with no length or past 8192.
struct Walk {
    double dx, dy, ip, iq;
    int steps;
};

Walk walk_of(const Screen& p, const Screen& q) {
    const double dx = q[0] - p[0], dy = q[1] - p[1];
    const double steps = std::ceil(std::max(std::fabs(dx), std::fabs(dy)));
    if (std::isnan(steps) || steps == 0 || steps > 8192) return {dx, dy, 0, 0, 0};
    return {dx, dy, 1 / p[2], 1 / q[2], static_cast<int>(steps)};
}

/// Step s of a line from p: the pixel it is at, `i`, and how far along the line, `f`; false where it is off the picture.
bool step_at(const Screen& p, const Walk& w, int s, int width, int height, std::size_t& i, double& f) {
    f = static_cast<double>(s) / w.steps;
    const double x = std::round(p[0] + w.dx * f), y = std::round(p[1] + w.dy * f);
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    i = static_cast<std::size_t>(y) * static_cast<std::size_t>(width) + static_cast<std::size_t>(x);
    return true;
}

/// A line's step at pixel i, `f` along it.
void line_pixel(const Pixels& t, const Line& l, const Walk& w, const Cut& cut, std::size_t i, double f) {
    const double iz = w.ip + (w.iq - w.ip) * f;
    const double z = (1 / iz) * l.bias;
    if (z >= depth_at(t, i) || z < l.front) return;
    if (l.cut) {
        const double at = (l.wa * w.ip + (l.wb * w.iq - l.wa * w.ip) * f) / iz;
        if (cut.k * at + cut.constant < 0) return;
    }
    float* rgb = t.rgb + i * 3;
    for (int k = 0; k < 3; ++k) rgb[k] = static_cast<float>(rgb[k] + (l.color[k] - rgb[k]) * l.alpha);
}

/// A feature line's step at pixel i, `f` along it: seen where it is in front of what is drawn, or where what is drawn is one of its triangles, or, within a pixel and a half of depth, one with a corner at either of its ends.
void crease_pixel(const Pixels& t, const Crease& l, const Walk& w, const Cut& cut, const std::int32_t* vertex, double per_pixel, const Point3& color, double alpha, std::size_t i, double f) {
    const double iz = w.ip + (w.iq - w.ip) * f;
    const double z = 1 / iz;
    const double depth = depth_at(t, i);
    if (z < l.front) return;
    if (!(z < depth)) {
        const std::int32_t drawn = t.tri[i];
        if (drawn < 0) return;
        bool seen = false;
        for (int k = 0; k < 4; ++k) {
            const std::int32_t o = l.owners[k];
            if (o < 0) break;
            if (o == drawn) {
                seen = true;
                break;
            }
        }
        if (!seen) {
            if (z - depth > 1.5 * per_pixel * z) return;
            for (int k = 0; k < 3 && !seen; ++k) {
                const std::int32_t v = vertex[static_cast<std::size_t>(drawn) * 3 + static_cast<std::size_t>(k)];
                seen = v == l.a || v == l.b;
            }
            if (!seen) return;
        }
    }
    if (l.cut) {
        const double at = (l.wa * w.ip + (l.wb * w.iq - l.wa * w.ip) * f) / iz;
        if (cut.k * at + cut.constant < 0) return;
    }
    float* rgb = t.rgb + i * 3;
    for (int k = 0; k < 3; ++k) rgb[k] = static_cast<float>(rgb[k] + (color[k] - rgb[k]) * alpha);
}

void fill(const Pixels& t, std::span<const Fill> triangles, const Cut& cut) {
    for (const Fill& f : triangles) {
        Setup s;
        if (!setup_of(f, t.width, t.height, s)) continue;
        for (int y = s.minY; y <= s.maxY; ++y)
            for (int x = s.minX; x <= s.maxX; ++x) fill_pixel(t, f, s, cut, x, y);
    }
}

void lines(const Pixels& t, std::span<const Line> lines, const Cut& cut) {
    for (const Line& l : lines) {
        const Walk w = walk_of(l.p, l.q);
        std::size_t i;
        double f;
        for (int s = 0; s <= w.steps && w.steps; ++s)
            if (step_at(l.p, w, s, t.width, t.height, i, f)) line_pixel(t, l, w, cut, i, f);
    }
}

void creases(const Pixels& t, const Creases& c, const Cut& cut) {
    for (const Crease& l : c.lines) {
        const Walk w = walk_of(l.p, l.q);
        std::size_t i;
        double f;
        for (int s = 0; s <= w.steps && w.steps; ++s)
            if (step_at(l.p, w, s, t.width, t.height, i, f)) crease_pixel(t, l, w, cut, c.vertex.data(), c.per_pixel, c.color, c.alpha, i, f);
    }
}

}  // namespace

void draw(Picture& picture, std::span<const Step> steps, const Cut& cut) {
    const Pixels t{picture.rgb.data(), picture.depth.empty() ? nullptr : picture.depth.data(), picture.tri.empty() ? nullptr : picture.tri.data(), picture.width, picture.height};
    for (const Step& step : steps) {
        if (const auto* f = std::get_if<std::span<const Fill>>(&step)) fill(t, *f, cut);
        else if (const auto* l = std::get_if<std::span<const Line>>(&step)) lines(t, *l, cut);
        else creases(t, std::get<Creases>(step), cut);
    }
}

}  // namespace cadeng
