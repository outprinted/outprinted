// Unified triangle BVH implementation (compute/bvh.hpp): midpoint-split tight
// AABB tree with ray-padded slab tests, watertight Woop-Benthin-Wald
// ray-triangle intersection, nearer-first point-to-mesh closest point, and
// dual-BVH triangle-triangle distance.
#include "compute/bvh.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <limits>
#include <stdexcept>
#include <tuple>
#include <utility>

namespace cadeng {

namespace {

constexpr double INF = std::numeric_limits<double>::infinity();
constexpr std::uint32_t LEAF = 4;
constexpr int MAX_SPLIT_DEPTH = 64;
constexpr int STACK = 128;

double reach_of(double far, double length) { return far == INF ? far : far / length * (1 + 1e-9) + 1e-12; }

bool crosses(const Bvh::Node& n, const double* o, const double* d, double reach, double& t_enter) {
    double lo = 0, hi = reach;
    for (int k = 0; k < 3; ++k) {
        // Grown past the tight box by more than a rounding of where a ray meets a triangle.
        const double pad = (std::fabs(n.min[k]) + std::fabs(n.max[k]) + (n.max[k] - n.min[k])) * 1e-7 + 1e-9;
        const double mn = n.min[k] - pad, mx = n.max[k] + pad;
        if (d[k] == 0) {
            if (o[k] < mn || o[k] > mx) return false;
            continue;
        }
        double a = (mn - o[k]) / d[k], b = (mx - o[k]) / d[k];
        if (a > b) std::swap(a, b);
        if (a > lo) lo = a;
        if (b < hi) hi = b;
        if (lo > hi) return false;
    }
    t_enter = lo;
    return true;
}

/// Each leaf of the tree whose box the ray passes as far as `reach` along it, stopping early if `leaf` returns true.
template <typename Leaf>
bool each_leaf_crossed(const std::vector<Bvh::Node>& nodes, const double* o, const double* d, double reach, Leaf&& leaf) {
    std::uint32_t stack[STACK];
    int top = 0;
    stack[top++] = 0;
    while (top) {
        const Bvh::Node& node = nodes[stack[--top]];
        double t_enter = 0;
        if (!crosses(node, o, d, reach, t_enter)) continue;
        if (node.second == 0) {
            if (leaf(node)) return true;
            continue;
        }
        if (top + 2 > STACK) throw std::runtime_error("a BVH tree is too deep");
        stack[top++] = node.second;
        stack[top++] = node.first;
    }
    return false;
}

/// Watertight ray-triangle intersection (Woop, Benthin & Wald 2013), matching three.js Ray.intersectTriangle.
bool meets(const double* o, const double* d, const double* a, const double* b, const double* c, double& distance) {
    const double dx = d[0], dy = d[1], dz = d[2];
    const double aox = a[0] - o[0], aoy = a[1] - o[1], aoz = a[2] - o[2];
    const double box = b[0] - o[0], boy = b[1] - o[1], boz = b[2] - o[2];
    const double cox = c[0] - o[0], coy = c[1] - o[1], coz = c[2] - o[2];
    const double adx = std::fabs(dx), ady = std::fabs(dy), adz = std::fabs(dz);
    double dkx, dky, dkz, akx, aky, akz, bkx, bky, bkz, ckx, cky, ckz;
    if (adx >= ady && adx >= adz) {
        dkz = dx; akz = aox; bkz = box; ckz = cox;
        if (dx >= 0) {
            dkx = dy; dky = dz; akx = aoy; aky = aoz; bkx = boy; bky = boz; ckx = coy; cky = coz;
        } else {
            dkx = dz; dky = dy; akx = aoz; aky = aoy; bkx = boz; bky = boy; ckx = coz; cky = coy;
        }
    } else if (ady >= adz) {
        dkz = dy; akz = aoy; bkz = boy; ckz = coy;
        if (dy >= 0) {
            dkx = dz; dky = dx; akx = aoz; aky = aox; bkx = boz; bky = box; ckx = coz; cky = cox;
        } else {
            dkx = dx; dky = dz; akx = aox; aky = aoz; bkx = box; bky = boz; ckx = cox; cky = coz;
        }
    } else {
        dkz = dz; akz = aoz; bkz = boz; ckz = coz;
        if (dz >= 0) {
            dkx = dx; dky = dy; akx = aox; aky = aoy; bkx = box; bky = boy; ckx = cox; cky = coy;
        } else {
            dkx = dy; dky = dx; akx = aoy; aky = aox; bkx = boy; bky = box; ckx = coy; cky = cox;
        }
    }
    if (dkz == 0) return false;
    const double sx = dkx / dkz, sy = dky / dkz, sz = 1 / dkz;
    const double ax = akx - sx * akz, ay = aky - sy * akz;
    const double bx = bkx - sx * bkz, by = bky - sy * bkz;
    const double cx = ckx - sx * ckz, cy = cky - sy * ckz;
    const double u = cx * by - cy * bx;
    const double v = ax * cy - ay * cx;
    const double w = bx * ay - by * ax;
    if ((u < 0 || v < 0 || w < 0) && (u > 0 || v > 0 || w > 0)) return false;
    const double det = u + v + w;
    if (det == 0) return false;
    const double scaled = sz * (u * akz + v * bkz + w * ckz);
    if (det > 0 ? scaled < 0 : scaled > 0) return false;
    const double t = scaled / det;
    const double px = o[0] + d[0] * t, py = o[1] + d[1] * t, pz = o[2] + d[2] * t;
    const double ex = o[0] - px, ey = o[1] - py, ez = o[2] - pz;
    distance = std::sqrt(ex * ex + ey * ey + ez * ez);
    return true;
}

double point_box_sq(const Bvh::Node& n, const Point3& p) {
    double s = 0;
    for (int k = 0; k < 3; ++k) {
        const double q = std::fmax(n.min[k], std::fmin(n.max[k], p[k]));
        const double d = q - p[k];
        s += d * d;
    }
    return s;
}

// Exact triangle-triangle intersection and distance (three-mesh-bvh ExtendedTriangle).
struct V {
    double x = 0, y = 0, z = 0;
};
V sub(const V& a, const V& b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
double dot(const V& a, const V& b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
V cross(const V& a, const V& b) { return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x}; }
V scaled(const V& a, const V& v, double s) { return {a.x + v.x * s, a.y + v.y * s, a.z + v.z * s}; }
double distance_sq(const V& a, const V& b) {
    const double dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
}
double component(const V& v, int k) { return k == 0 ? v.x : k == 1 ? v.y : v.z; }

constexpr double ZERO_EPSILON = 1e-15;
constexpr double ZERO_EPSILON_SQR = ZERO_EPSILON * ZERO_EPSILON;
bool near_zero(double v) { return std::fabs(v) < ZERO_EPSILON; }

struct Bounds {
    double min = INF, max = -INF;
    void from(const V& axis, const V* points) {
        double lo = INF, hi = -INF;
        for (int i = 0; i < 3; ++i) {
            const double v = dot(axis, points[i]);
            lo = v < lo ? v : lo;
            hi = v > hi ? v : hi;
        }
        min = lo;
        max = hi;
    }
    bool separated(const Bounds& o) const { return min > o.max || o.min > max; }
};

struct Segment {
    V start, end;
    V delta() const { return sub(end, start); }
    V at(double t) const {
        const V d = delta();
        return {d.x * t + start.x, d.y * t + start.y, d.z * t + start.z};
    }
    V closest(const V& point) const {
        const V sp = sub(point, start), se = sub(end, start);
        const double se2 = dot(se, se);
        double t = 0;
        if (se2 != 0) {
            t = dot(se, sp) / se2;
            t = std::fmax(0, std::fmin(1, t));
        }
        return at(t);
    }
};

struct Tri {
    V p[3];
    V axes[4];
    Bounds bounds[4];
    V normal;
    double constant = 0;
    bool point = false, segment = false;
    Segment degenerate;

    void set(const double* t) {
        for (int i = 0; i < 3; ++i) p[i] = {t[i * 3], t[i * 3 + 1], t[i * 3 + 2]};
        const V &a = p[0], &b = p[1], &c = p[2];
        V n = cross(sub(c, b), sub(a, b));
        const double sq = n.x * n.x + n.y * n.y + n.z * n.z;
        if (sq > 0) {
            const double s = 1 / std::sqrt(sq);
            n = {n.x * s, n.y * s, n.z * s};
        } else {
            n = {0, 0, 0};
        }
        axes[0] = n;
        axes[1] = sub(a, b);
        axes[2] = sub(b, c);
        axes[3] = sub(c, a);
        for (int i = 0; i < 4; ++i) bounds[i].from(axes[i], p);
        const auto length = [](const V& v) { return std::sqrt(v.x * v.x + v.y * v.y + v.z * v.z); };
        const double ab = length(axes[1]), bc = length(axes[2]), ca = length(axes[3]);
        const double max_edge = std::fmax(ab, std::fmax(bc, ca));
        point = segment = false;
        if (ab < ZERO_EPSILON) {
            if (bc < ZERO_EPSILON || ca < ZERO_EPSILON) point = true;
            else segment = true, degenerate = {a, c};
        } else if (bc < ZERO_EPSILON) {
            if (ca < ZERO_EPSILON) point = true;
            else segment = true, degenerate = {b, a};
        } else if (ca < ZERO_EPSILON) {
            segment = true, degenerate = {c, b};
        } else if (sq == 0 || !std::isfinite(sq) || std::sqrt(sq) <= max_edge * max_edge * 1e-12) {
            // Three distinct collinear (or collinear-to-rounding) points have no well-defined plane;
            // classify as the longest spanning edge so plane tests never degrade on a zero normal.
            segment = true;
            degenerate = ab >= bc && ab >= ca ? Segment{a, b} : bc >= ca ? Segment{b, c} : Segment{c, a};
        }
        normal = n;
        constant = -dot(a, normal);
    }

    double plane_distance(const V& q) const { return dot(normal, q) + constant; }

    bool contains(const V& q) const {
        const V v0 = sub(p[2], p[0]), v1 = sub(p[1], p[0]), v2 = sub(q, p[0]);
        const double d00 = dot(v0, v0), d01 = dot(v0, v1), d02 = dot(v0, v2), d11 = dot(v1, v1), d12 = dot(v1, v2);
        const double denom = d00 * d11 - d01 * d01;
        if (denom == 0) return false;
        const double inv = 1 / denom;
        const double u = (d11 * d02 - d01 * d12) * inv;
        const double v = (d00 * d12 - d01 * d02) * inv;
        const double x = 1 - u - v, y = v;
        return x >= 0 && y >= 0 && x + y <= 1;
    }

    V closest(const V& q) const {
        if (point) return p[0];
        if (segment) return degenerate.closest(q);
        const double a[3] = {p[0].x, p[0].y, p[0].z}, b[3] = {p[1].x, p[1].y, p[1].z}, c[3] = {p[2].x, p[2].y, p[2].z};
        const Point3 r = closest_point_on_triangle(a, b, c, {q.x, q.y, q.z});
        return {r[0], r[1], r[2]};
    }
};

bool coplanar(const Tri& self, const Tri& other) {
    const V n = !self.point && !self.segment ? self.normal : other.normal;
    Bounds b1, b2;
    for (int i = 1; i < 4; ++i) {
        b1.from(self.axes[i], other.p);
        if (self.bounds[i].separated(b1)) return false;
        const V d = cross(n, self.axes[i]);
        b1.from(d, self.p);
        b2.from(d, other.p);
        if (b1.separated(b2)) return false;
    }
    for (int i = 1; i < 4; ++i) {
        b1.from(other.axes[i], self.p);
        if (other.bounds[i].separated(b1)) return false;
        const V d = cross(n, other.axes[i]);
        b1.from(d, self.p);
        b2.from(d, other.p);
        if (b1.separated(b2)) return false;
    }
    return true;
}

bool triangle_segment(const Tri& triangle, const Tri& degenerate) {
    const Segment& s = degenerate.degenerate;
    const double start = triangle.plane_distance(s.start), end = triangle.plane_distance(s.end);
    if (near_zero(start)) return near_zero(end) ? coplanar(triangle, degenerate) : triangle.contains(s.start);
    if (near_zero(end)) return triangle.contains(s.end);
    const V direction = s.delta();
    const double denominator = dot(triangle.normal, direction);
    if (denominator == 0) return triangle.plane_distance(s.start) == 0 && triangle.contains(s.start);
    const double t = -(dot(s.start, triangle.normal) + triangle.constant) / denominator;
    if (t < 0 || t > 1) return false;
    return triangle.contains(scaled(s.start, direction, t));
}

bool triangle_point(const Tri& triangle, const Tri& degenerate) { return near_zero(triangle.plane_distance(degenerate.p[0])) && triangle.contains(degenerate.p[0]); }
bool segment_point(const Tri& segment, const Tri& point) { return distance_sq(point.p[0], segment.degenerate.closest(point.p[0])) < ZERO_EPSILON_SQR; }

std::optional<bool> degenerate_cases(const Tri& self, const Tri& other) {
    if (self.segment) {
        if (other.segment) {
            const Segment &s1 = self.degenerate, &s2 = other.degenerate;
            const V d1 = s1.delta(), d2 = s2.delta(), sd = sub(s2.start, s1.start);
            const double denom = d1.x * d2.y - d1.y * d2.x;
            if (near_zero(denom)) return false;
            const double t = (sd.x * d2.y - sd.y * d2.x) / denom;
            const double u = -(d1.x * sd.y - d1.y * sd.x) / denom;
            if (t < 0 || t > 1 || u < 0 || u > 1) return false;
            const double z1 = s1.start.z + d1.z * t, z2 = s2.start.z + d2.z * u;
            return near_zero(z1 - z2);
        }
        if (other.point) return segment_point(self, other);
        return triangle_segment(other, self);
    }
    if (self.point) {
        if (other.point) return distance_sq(other.p[0], self.p[0]) < ZERO_EPSILON_SQR;
        if (other.segment) return segment_point(other, self);
        return triangle_point(other, self);
    }
    if (other.point) return triangle_point(self, other);
    if (other.segment) return triangle_segment(self, other);
    return std::nullopt;
}

bool line_bounds(double aP, double bP, double cP, double ab, double ac, double a, double b, double c, double& x, double& y) {
    const auto single = [&](double p0, double p1, double p2, double d0, double d1, double d2) {
        double t = d0 / (d0 - d1);
        x = p0 + (p1 - p0) * t;
        t = d0 / (d0 - d2);
        y = p0 + (p2 - p0) * t;
    };
    if (ab > 0) single(cP, aP, bP, c, a, b);
    else if (ac > 0) single(bP, aP, cP, b, a, c);
    else if (b * c > 0 || a != 0) single(aP, bP, cP, a, b, c);
    else if (b != 0) single(bP, aP, cP, b, a, c);
    else if (c != 0) single(cP, aP, bP, c, a, b);
    else return true;
    return false;
}

bool intersects(const Tri& self, const Tri& other) {
    if (const auto d = degenerate_cases(self, other)) return *d;
    double a1 = other.plane_distance(self.p[0]), b1 = other.plane_distance(self.p[1]), c1 = other.plane_distance(self.p[2]);
    if (near_zero(a1)) a1 = 0;
    if (near_zero(b1)) b1 = 0;
    if (near_zero(c1)) c1 = 0;
    const double a1b1 = a1 * b1, a1c1 = a1 * c1;
    if (a1b1 > 0 && a1c1 > 0) return false;
    double a2 = self.plane_distance(other.p[0]), b2 = self.plane_distance(other.p[1]), c2 = self.plane_distance(other.p[2]);
    if (near_zero(a2)) a2 = 0;
    if (near_zero(b2)) b2 = 0;
    if (near_zero(c2)) c2 = 0;
    const double a2b2 = a2 * b2, a2c2 = a2 * c2;
    if (a2b2 > 0 && a2c2 > 0) return false;
    const V line = cross(self.normal, other.normal);
    int key = 0;
    double most = std::fabs(line.x);
    const double c1abs = std::fabs(line.y);
    if (c1abs > most) {
        most = c1abs;
        key = 1;
    }
    if (std::fabs(line.z) > most) key = 2;
    double x1, y1, x2, y2;
    if (line_bounds(component(self.p[0], key), component(self.p[1], key), component(self.p[2], key), a1b1, a1c1, a1, b1, c1, x1, y1)) return coplanar(self, other);
    if (line_bounds(component(other.p[0], key), component(other.p[1], key), component(other.p[2], key), a2b2, a2c2, a2, b2, c2, x2, y2)) return coplanar(self, other);
    if (y1 < x1) std::swap(x1, y1);
    if (y2 < x2) std::swap(x2, y2);
    return !(y1 < x2 || y2 < x1);
}

std::pair<V, V> closest_points(const Segment& l1, const Segment& l2) {
    const V v02 = sub(l1.start, l2.start), d1 = sub(l1.end, l1.start), d2 = sub(l2.end, l2.start);
    const double d0232 = dot(v02, d2), d3210 = dot(d2, d1), d3232 = dot(d2, d2), d0210 = dot(v02, d1), d1010 = dot(d1, d1);
    const double denom = d1010 * d3232 - d3210 * d3210;
    const double d = denom != 0 ? (d0232 * d3210 - d0210 * d3232) / denom : 0;
    const double e = (d0232 + d * d3210) / d3232;
    if (d >= 0 && d <= 1 && e >= 0 && e <= 1) return {l1.at(d), l2.at(e)};
    if (d >= 0 && d <= 1) {
        const V t2 = e < 0 ? l2.at(0) : l2.at(1);
        return {l1.closest(t2), t2};
    }
    if (e >= 0 && e <= 1) {
        const V t1 = d < 0 ? l1.at(0) : l1.at(1);
        return {t1, l2.closest(t1)};
    }
    const V p = d < 0 ? l1.start : l1.end;
    const V p2 = e < 0 ? l2.start : l2.end;
    const V c1 = l1.closest(p2), c2 = l2.closest(p);
    if (distance_sq(c1, p2) <= distance_sq(c2, p)) return {c1, p2};
    return {p, c2};
}

/// How far apart two triangles are, 0 where they meet, and the point of `self` nearest `other` (its middle where they meet).
double tri_distance(const Tri& self, const Tri& other, V& at) {
    if (intersects(self, other)) {
        at = {(self.p[0].x + self.p[1].x + self.p[2].x) / 3, (self.p[0].y + self.p[1].y + self.p[2].y) / 3, (self.p[0].z + self.p[1].z + self.p[2].z) / 3};
        return 0;
    }
    double best = INF;
    for (int i = 0; i < 3; ++i) {
        const V mine = self.closest(other.p[i]);
        double d = distance_sq(other.p[i], mine);
        if (d < best) best = d, at = mine;
        d = distance_sq(self.p[i], other.closest(self.p[i]));
        if (d < best) best = d, at = self.p[i];
    }
    for (int i = 0; i < 3; ++i)
        for (int j = 0; j < 3; ++j) {
            const auto [p, q] = closest_points({self.p[i], self.p[(i + 1) % 3]}, {other.p[j], other.p[(j + 1) % 3]});
            const double d = distance_sq(p, q);
            if (d < best) best = d, at = p;
        }
    return std::sqrt(best);
}

double tri_distance(const Tri& self, const Tri& other) {
    V at;
    return tri_distance(self, other, at);
}

/// Node pairs to open, the nearest first and, of those as near, the one with the least in it, deepest in the trees, by `w`.
class Pairs {
public:
    bool empty() const { return d_.empty(); }
    void push(double d, std::uint32_t i, std::uint32_t j, std::uint32_t w = 0) {
        std::size_t k = d_.size();
        d_.push_back(d);
        i_.push_back(i);
        j_.push_back(j);
        w_.push_back(w);
        while (k > 0) {
            const std::size_t p = (k - 1) >> 1;
            if (!less(d, w, d_[p], w_[p])) break;
            put(k, d_[p], i_[p], j_[p], w_[p]);
            k = p;
        }
        put(k, d, i, j, w);
    }
    std::tuple<double, std::uint32_t, std::uint32_t> pop() {
        const auto top = std::tuple{d_[0], i_[0], j_[0]};
        const double d = d_.back();
        const std::uint32_t i = i_.back(), j = j_.back(), w = w_.back();
        d_.pop_back();
        i_.pop_back();
        j_.pop_back();
        w_.pop_back();
        const std::size_t n = d_.size();
        if (!n) return top;
        std::size_t k = 0;
        for (;;) {
            const std::size_t l = 2 * k + 1, r = l + 1;
            std::ptrdiff_t m = -1;
            if (l < n && less(d_[l], w_[l], d, w)) m = static_cast<std::ptrdiff_t>(l);
            if (r < n && (m < 0 ? less(d_[r], w_[r], d, w) : less(d_[r], w_[r], d_[l], w_[l]))) m = static_cast<std::ptrdiff_t>(r);
            if (m < 0) break;
            const auto um = static_cast<std::size_t>(m);
            put(k, d_[um], i_[um], j_[um], w_[um]);
            k = um;
        }
        put(k, d, i, j, w);
        return top;
    }

private:
    std::vector<double> d_;
    std::vector<std::uint32_t> i_, j_, w_;
    static bool less(double d, std::uint32_t w, double e, std::uint32_t v) { return d < e || (d == e && w < v); }
    void put(std::size_t k, double d, std::uint32_t i, std::uint32_t j, std::uint32_t w) {
        d_[k] = d;
        i_[k] = i;
        j_[k] = j;
        w_[k] = w;
    }
};

}  // namespace

Bvh::Bvh(std::span<const double> corners) : tris_(corners) {
    const std::size_t n = tris_.size() / 9;
    if (n == 0) return;
    order_.resize(n);
    for (std::size_t i = 0; i < n; ++i) order_[i] = static_cast<std::uint32_t>(i);
    std::vector<double> mid(n * 3);
    for (std::size_t i = 0; i < n; ++i)
        for (int k = 0; k < 3; ++k) mid[i * 3 + k] = (tris_[i * 9 + k] + tris_[i * 9 + 3 + k] + tris_[i * 9 + 6 + k]) / 3;
    nodes_.reserve(2 * n);
    build(0, static_cast<std::uint32_t>(n), mid, 0);
}

Bvh::Bvh(std::span<const double> corners, std::span<const std::uint32_t> subset) : tris_(corners), order_(subset.begin(), subset.end()) {
    const std::size_t n = order_.size();
    if (n == 0) return;
    std::vector<double> mid((tris_.size() / 9) * 3);
    for (const std::uint32_t t : order_) {
        const std::size_t o = static_cast<std::size_t>(t) * 9;
        for (int k = 0; k < 3; ++k) mid[static_cast<std::size_t>(t) * 3 + k] = (tris_[o + k] + tris_[o + 3 + k] + tris_[o + 6 + k]) / 3;
    }
    nodes_.reserve(2 * n);
    build(0, static_cast<std::uint32_t>(n), mid, 0);
}

std::uint32_t Bvh::build(std::uint32_t lo, std::uint32_t hi, const std::vector<double>& mid, int depth) {
    const auto at = static_cast<std::uint32_t>(nodes_.size());
    nodes_.emplace_back();
    Node n;
    double cmin[3] = {INF, INF, INF}, cmax[3] = {-INF, -INF, -INF};
    for (int k = 0; k < 3; ++k) {
        n.min[k] = INF;
        n.max[k] = -INF;
    }
    for (std::uint32_t i = lo; i < hi; ++i) {
        const std::size_t o = static_cast<std::size_t>(order_[i]) * 9;
        for (int k = 0; k < 3; ++k) {
            for (int c = 0; c < 3; ++c) {
                const double v = tris_[o + static_cast<std::size_t>(c) * 3 + static_cast<std::size_t>(k)];
                n.min[k] = std::min(n.min[k], v);
                n.max[k] = std::max(n.max[k], v);
            }
            const double m = mid[static_cast<std::size_t>(order_[i]) * 3 + static_cast<std::size_t>(k)];
            cmin[k] = std::min(cmin[k], m);
            cmax[k] = std::max(cmax[k], m);
        }
    }
    n.count = hi - lo;
    if (hi - lo <= LEAF) {
        n.first = lo;
        n.second = 0;
        nodes_[at] = n;
        return at;
    }
    std::uint32_t pivot = lo + (hi - lo) / 2;
    if (depth < MAX_SPLIT_DEPTH) {
        int axis = 0;
        for (int k = 1; k < 3; ++k)
            if (cmax[k] - cmin[k] > cmax[axis] - cmin[axis]) axis = k;
        const double split = (cmin[axis] + cmax[axis]) / 2;
        auto* first = order_.data() + lo;
        auto* last = order_.data() + hi;
        auto* middle = std::partition(first, last, [&](std::uint32_t t) { return mid[static_cast<std::size_t>(t) * 3 + static_cast<std::size_t>(axis)] < split; });
        const auto p = static_cast<std::uint32_t>(middle - order_.data());
        if (p != lo && p != hi) pivot = p;
    }
    n.first = build(lo, pivot, mid, depth + 1);
    n.second = build(pivot, hi, mid, depth + 1);
    nodes_[at] = n;
    return at;
}

void Bvh::ray_hits(const Point3& o, const Point3& d, double near, double far, std::vector<Hit>& out) const {
    out.clear();
    if (nodes_.empty() || std::isnan(far)) return;
    const double length = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    if (!(length > 0)) return;
    each_leaf_crossed(nodes_, o.data(), d.data(), reach_of(far, length), [&](const Node& node) {
        for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
            const std::uint32_t f = order_[i];
            const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
            double distance;
            if (meets(o.data(), d.data(), t, t + 3, t + 6, distance) && !(distance < near || distance > far)) out.push_back({distance, f});
        }
        return false;
    });
    std::sort(out.begin(), out.end(), [](const Hit& a, const Hit& b) { return a.face < b.face; });
}

bool Bvh::ray_parity(const Point3& o, const Point3& d, double near, double far) const {
    if (nodes_.empty() || std::isnan(far)) return false;
    const double length = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    if (!(length > 0)) return false;
    bool odd = false;
    each_leaf_crossed(nodes_, o.data(), d.data(), reach_of(far, length), [&](const Node& node) {
        for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
            const std::uint32_t f = order_[i];
            const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
            double distance;
            if (meets(o.data(), d.data(), t, t + 3, t + 6, distance) && !(distance < near || distance > far)) odd = !odd;
        }
        return false;
    });
    return odd;
}

bool Bvh::ray_any(const Point3& o, const Point3& d, double near, double far, const std::function<bool(std::uint32_t)>& match) const {
    if (nodes_.empty() || std::isnan(far)) return false;
    const double length = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    if (!(length > 0)) return false;
    return each_leaf_crossed(nodes_, o.data(), d.data(), reach_of(far, length), [&](const Node& node) {
        for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
            const std::uint32_t f = order_[i];
            if (!match(f)) continue;
            const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
            double distance;
            if (meets(o.data(), d.data(), t, t + 3, t + 6, distance) && !(distance < near || distance > far)) return true;
        }
        return false;
    });
}

std::optional<Hit> Bvh::ray_nearest(const Point3& o, const Point3& d, double near, double far) const {
    if (nodes_.empty() || std::isnan(far)) return std::nullopt;
    const double length = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    if (!(length > 0)) return std::nullopt;
    double best = far;
    double reach = reach_of(best, length);
    double root_t = 0;
    if (!crosses(nodes_[0], o.data(), d.data(), reach, root_t)) return std::nullopt;
    struct Entry {
        std::uint32_t node;
        double t_enter;
    };
    Entry stack[STACK];
    int top = 0;
    stack[top++] = {0, root_t};
    std::optional<Hit> hit;
    while (top) {
        const Entry e = stack[--top];
        if (e.t_enter > reach) continue;
        const Node& node = nodes_[e.node];
        if (node.second == 0) {
            for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
                const std::uint32_t f = order_[i];
                const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
                double distance;
                if (meets(o.data(), d.data(), t, t + 3, t + 6, distance) && !(distance < near || distance > best)) {
                    if (!hit || distance < hit->distance || (distance == hit->distance && f < hit->face)) {
                        hit = Hit{distance, f};
                        best = distance;
                        reach = reach_of(best, length);
                    }
                }
            }
            continue;
        }
        double t1 = 0, t2 = 0;
        const bool h1 = crosses(nodes_[node.first], o.data(), d.data(), reach, t1);
        const bool h2 = crosses(nodes_[node.second], o.data(), d.data(), reach, t2);
        if (h1 && h2) {
            if (top + 2 > STACK) throw std::runtime_error("a BVH tree is too deep");
            if (t1 <= t2) {
                stack[top++] = {node.second, t2};
                stack[top++] = {node.first, t1};
            } else {
                stack[top++] = {node.first, t1};
                stack[top++] = {node.second, t2};
            }
        } else if (h1) {
            if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
            stack[top++] = {node.first, t1};
        } else if (h2) {
            if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
            stack[top++] = {node.second, t2};
        }
    }
    return hit;
}

std::optional<Closest> Bvh::closest(const Point3& p) const {
    if (nodes_.empty()) return std::nullopt;
    double best_sq = INF;
    Point3 best_pt{};
    std::uint32_t best_face = 0;
    bool found = false;
    struct Entry {
        std::uint32_t node;
        double lb_sq;
    };
    Entry stack[STACK];
    int top = 0;
    stack[top++] = {0, point_box_sq(nodes_[0], p)};
    while (top) {
        const Entry e = stack[--top];
        if (e.lb_sq >= best_sq) continue;
        const Node& node = nodes_[e.node];
        if (node.second == 0) {
            for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
                const std::uint32_t f = order_[i];
                const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
                const Point3 c = closest_point_on_triangle(t, t + 3, t + 6, p);
                const double dx = p[0] - c[0], dy = p[1] - c[1], dz = p[2] - c[2];
                const double d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < best_sq || (d2 == best_sq && (!found || f < best_face))) {
                    best_sq = d2;
                    best_pt = c;
                    best_face = f;
                    found = true;
                }
            }
            continue;
        }
        const double s1 = point_box_sq(nodes_[node.first], p);
        const double s2 = point_box_sq(nodes_[node.second], p);
        if (s1 <= s2) {
            if (s2 < best_sq) {
                if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
                stack[top++] = {node.second, s2};
            }
            if (s1 < best_sq) {
                if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
                stack[top++] = {node.first, s1};
            }
        } else {
            if (s1 < best_sq) {
                if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
                stack[top++] = {node.first, s1};
            }
            if (s2 < best_sq) {
                if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
                stack[top++] = {node.second, s2};
            }
        }
    }
    if (!found) return std::nullopt;
    return Closest{std::sqrt(best_sq), best_pt, best_face};
}

bool Bvh::near(const Point3& p, double max_dist) const {
    if (nodes_.empty() || max_dist < 0) return false;
    const double max_sq = max_dist * max_dist;
    if (point_box_sq(nodes_[0], p) > max_sq) return false;
    std::uint32_t stack[STACK];
    int top = 0;
    stack[top++] = 0;
    while (top) {
        const Node& node = nodes_[stack[--top]];
        if (node.second == 0) {
            for (std::uint32_t i = node.first; i < node.first + node.count; ++i) {
                const std::uint32_t f = order_[i];
                const double* t = tris_.data() + static_cast<std::size_t>(f) * 9;
                const Point3 c = closest_point_on_triangle(t, t + 3, t + 6, p);
                const double dx = p[0] - c[0], dy = p[1] - c[1], dz = p[2] - c[2];
                if (dx * dx + dy * dy + dz * dz <= max_sq) return true;
            }
            continue;
        }
        const double s1 = point_box_sq(nodes_[node.first], p);
        const double s2 = point_box_sq(nodes_[node.second], p);
        if (s1 <= max_sq && s2 <= max_sq) {
            if (top + 2 > STACK) throw std::runtime_error("a BVH tree is too deep");
            if (s1 <= s2) {
                stack[top++] = node.second;
                stack[top++] = node.first;
            } else {
                stack[top++] = node.first;
                stack[top++] = node.second;
            }
        } else if (s1 <= max_sq) {
            if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
            stack[top++] = node.first;
        } else if (s2 <= max_sq) {
            if (top + 1 > STACK) throw std::runtime_error("a BVH tree is too deep");
            stack[top++] = node.second;
        }
    }
    return false;
}

namespace {

double tri_box_dist_sq(const double* a, const double* b) {
    double s = 0;
    for (std::size_t k = 0; k < 3; ++k) {
        const double amin = std::fmin(std::fmin(a[k], a[3 + k]), a[6 + k]);
        const double amax = std::fmax(std::fmax(a[k], a[3 + k]), a[6 + k]);
        const double bmin = std::fmin(std::fmin(b[k], b[3 + k]), b[6 + k]);
        const double bmax = std::fmax(std::fmax(b[k], b[3 + k]), b[6 + k]);
        const double d = std::fmax(std::fmax(0.0, bmin - amax), amin - bmax);
        s += d * d;
    }
    return s;
}

}  // namespace

std::optional<Closest> Bvh::closest_to(const Bvh& other, double finest, double rel_tol, double enough, double reach) const {
    if (nodes_.empty() || other.nodes_.empty()) return std::nullopt;
    const auto within_tol = [finest, rel_tol, reach](double gap) { return std::fmin(reach, gap == INF ? INF : gap - std::fmax(finest, gap * rel_tol)); };
    double best = INF;
    V at;
    std::uint32_t face = 0;
    const auto leaves_gap = [&](const Node& na, const Node& nb) {
        Tri ta, tb;
        V here;
        for (std::uint32_t x = na.first; x < na.first + na.count; ++x) {
            const std::size_t o = static_cast<std::size_t>(order_[x]) * 9;
            ta.set(tris_.data() + o);
            for (std::uint32_t y = nb.first; y < nb.first + nb.count; ++y) {
                const std::size_t q = static_cast<std::size_t>(other.order_[y]) * 9;
                if (tri_box_dist_sq(tris_.data() + o, other.tris_.data() + q) >= best * best) continue;
                tb.set(other.tris_.data() + q);
                if (const double d = tri_distance(ta, tb, here); d < best) best = d, at = here, face = order_[x];
                if (best <= enough) return;
            }
        }
    };
    const auto found = [&] { return Closest{best, {at.x, at.y, at.z}, face}; };
    Pairs heap;
    heap.push(aabb_distance(nodes_[0].min, nodes_[0].max, other.nodes_[0].min, other.nodes_[0].max), 0, 0);
    while (!heap.empty()) {
        const auto [d, i, j] = heap.pop();
        if (d >= within_tol(best)) break;
        const Node& na = nodes_[i];
        const Node& nb = other.nodes_[j];
        const bool leafA = na.second == 0, leafB = nb.second == 0;
        if (leafA && leafB) {
            leaves_gap(na, nb);
            if (best <= enough) return found();
            continue;
        }
        const bool openA = !leafA && (leafB || na.count >= nb.count);
        const std::uint32_t c0 = openA ? na.first : nb.first;
        const std::uint32_t c1 = openA ? na.second : nb.second;
        for (const std::uint32_t c : {c0, c1}) {
            const Node& a_node = openA ? nodes_[c] : na;
            const Node& b_node = openA ? nb : other.nodes_[c];
            const double g = aabb_distance(a_node.min, a_node.max, b_node.min, b_node.max);
            // Where two near enough are all that is asked, the deepest are opened first, so two triangles are met at once.
            if (g < within_tol(best)) heap.push(g, openA ? c : i, openA ? j : c, enough > 0 ? a_node.count + b_node.count : 0);
        }
    }
    if (best > reach || best == INF) return std::nullopt;
    return found();
}

double Bvh::distance_to(const Bvh& other, double finest, double rel_tol) const {
    const auto c = closest_to(other, finest, rel_tol);
    return c ? c->distance : INF;
}

bool Bvh::within(const Bvh& other, double max_dist) const {
    if (nodes_.empty() || other.nodes_.empty() || max_dist < 0) return false;
    const double root_d = aabb_distance(nodes_[0].min, nodes_[0].max, other.nodes_[0].min, other.nodes_[0].max);
    if (root_d > max_dist) return false;
    const double max_sq = max_dist * max_dist;
    const auto leaves_within = [&](const Node& na, const Node& nb) {
        Tri ta, tb;
        for (std::uint32_t x = na.first; x < na.first + na.count; ++x) {
            const std::size_t o = static_cast<std::size_t>(order_[x]) * 9;
            ta.set(tris_.data() + o);
            for (std::uint32_t y = nb.first; y < nb.first + nb.count; ++y) {
                const std::size_t q = static_cast<std::size_t>(other.order_[y]) * 9;
                if (tri_box_dist_sq(tris_.data() + o, other.tris_.data() + q) > max_sq) continue;
                tb.set(other.tris_.data() + q);
                if (tri_distance(ta, tb) <= max_dist) return true;
            }
        }
        return false;
    };
    Pairs heap;
    heap.push(root_d, 0, 0);
    while (!heap.empty()) {
        const auto [d, i, j] = heap.pop();
        if (d > max_dist) return false;
        const Node& na = nodes_[i];
        const Node& nb = other.nodes_[j];
        const bool leafA = na.second == 0, leafB = nb.second == 0;
        if (leafA && leafB) {
            if (leaves_within(na, nb)) return true;
            continue;
        }
        const bool openA = !leafA && (leafB || na.count >= nb.count);
        const std::uint32_t c0 = openA ? na.first : nb.first;
        const std::uint32_t c1 = openA ? na.second : nb.second;
        for (const std::uint32_t c : {c0, c1}) {
            const Node& a_node = openA ? nodes_[c] : na;
            const Node& b_node = openA ? nb : other.nodes_[c];
            const double g = aabb_distance(a_node.min, a_node.max, b_node.min, b_node.max);
            if (g <= max_dist) heap.push(g, openA ? c : i, openA ? j : c);
        }
    }
    return false;
}

Point3 Bvh::face_normal(std::uint32_t face) const {
    const double* a = tris_.data() + static_cast<std::size_t>(face) * 9;
    const double* b = a + 3;
    const double* c = a + 6;
    const double ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const double vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const Point3 n{uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx};
    const double h = std::hypot(n[0], n[1], n[2]);
    const double l = h == 0 || std::isnan(h) ? 1 : h;
    return {n[0] / l, n[1] / l, n[2] / l};
}

}  // namespace cadeng
