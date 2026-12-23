// A model measured as inspect.hpp says, each list in the order its first member came and each
// sort stable, so a model is measured alike each time.
#include "inspect.hpp"

#include "core/text.hpp"
#include "cad/measure.hpp"

#include <algorithm>
#include <cmath>
#include <map>
#include <numbers>
#include <set>
#include <unordered_map>

namespace import {
namespace {

using cadeng::cross;
using cadeng::dot;
using cadeng::Mesh;
using cadeng::number_text;
using cadeng::Out;
using cadeng::round2;
using cadeng::xyz;
using cadeng::xyz_of;

constexpr double PI = std::numbers::pi;
// cos 25°, 0.5° and 1°.
const double SMOOTH = std::cos(25 * PI / 180);
const double FLAT_COS = std::cos(0.5 * PI / 180);
const double FACE_FLAT_COS = std::cos(1 * PI / 180);


struct Tri {
    Vec3 n;
    double area;
    Vec3 c;
};

Tri tri(const Mesh& m, std::size_t t) {
    double unit[3];
    const double area = cadeng::tri_normal(m.tris.data(), t, unit) / 2;
    const double* p = m.tris.data() + t * 9;
    return {{unit[0], unit[1], unit[2]}, area, {(p[0] + p[3] + p[6]) / 3, (p[1] + p[4] + p[7]) / 3, (p[2] + p[5] + p[8]) / 3}};
}

/// Members grouped by a key in the order each key first came, as a Map of lists is.
template <typename K>
std::vector<std::vector<std::size_t>> grouped(std::size_t n, const std::function<K(std::size_t)>& key, const std::function<bool(std::size_t)>& keep = nullptr) {
    std::vector<std::vector<std::size_t>> out;
    std::map<K, std::size_t> at;
    for (std::size_t t = 0; t < n; ++t) {
        if (keep && !keep(t)) continue;
        const K k = key(t);
        const auto [it, added] = at.try_emplace(k, out.size());
        if (added) out.emplace_back();
        out[it->second].push_back(t);
    }
    return out;
}

std::vector<std::vector<std::size_t>> faces_of(const Mesh& mesh) {
    if (mesh.faces) return grouped<std::int32_t>(mesh.count, [&](std::size_t t) { return (*mesh.faces)[t]; });
    std::vector<Tri> T(mesh.count);
    for (std::size_t t = 0; t < mesh.count; ++t) T[t] = tri(mesh, t);
    const cadeng::Weld& w = mesh.weld();
    const double size = diagonal(mesh);
    const double tol = std::fmax(1e-3, size * 1e-5);
    cadeng::UnionFind flat(mesh.count);
    struct Pair {
        std::int32_t a, b, edge;
    };
    std::vector<Pair> pairs;
    for (std::size_t e = 0; e < w.edges(); ++e) {
        if (w.start[e + 1] - w.start[e] != 2) continue;
        const std::int32_t a = w.corners[static_cast<std::size_t>(w.start[e])] / 3, b = w.corners[static_cast<std::size_t>(w.start[e]) + 1] / 3;
        pairs.push_back({a, b, static_cast<std::int32_t>(e)});
        const double d = dot(T[a].n, T[b].n);
        if (d > FLAT_COS && std::abs(dot(T[a].n, {T[b].c[0] - T[a].c[0], T[b].c[1] - T[a].c[1], T[b].c[2] - T[a].c[2]})) < tol) flat.unite(a, b);
    }
    std::vector<std::int32_t> root(mesh.count);
    for (std::size_t t = 0; t < mesh.count; ++t) root[t] = flat.find(static_cast<std::int32_t>(t));
    const auto groups = grouped<std::int32_t>(mesh.count, [&](std::size_t t) { return root[t]; });
    std::unordered_map<std::int32_t, double> area_of;
    for (const auto& list : groups) {
        double s = 0;
        for (const std::size_t t : list) s += T[t].area;
        area_of[root[list[0]]] = s;
    }
    const auto edge_length = [&](std::int32_t corner) {
        const std::size_t t = static_cast<std::size_t>(corner / 3), k = static_cast<std::size_t>(corner % 3);
        const std::size_t o = t * 9 + k * 3, p = t * 9 + ((k + 1) % 3) * 3;
        return std::hypot(mesh.tris[p] - mesh.tris[o], mesh.tris[p + 1] - mesh.tris[o + 1], mesh.tris[p + 2] - mesh.tris[o + 2]);
    };
    struct Boundary {
        double smooth = 0, all = 0, neighbor = 0;
    };
    std::unordered_map<std::int32_t, Boundary> boundary;
    for (const Pair& p : pairs) {
        const std::int32_t ra = root[p.a], rb = root[p.b];
        if (ra == rb) continue;
        const double len = edge_length(w.corners[static_cast<std::size_t>(w.start[p.edge])]);
        const double d = dot(T[p.a].n, T[p.b].n);
        const bool shallow = d > SMOOTH && d <= FLAT_COS;
        for (const auto& [r, other] : {std::pair{ra, rb}, std::pair{rb, ra}}) {
            Boundary& e = boundary[r];
            e.all += len;
            if (shallow) {
                e.smooth += len;
                e.neighbor = std::fmax(e.neighbor, area_of[other]);
            }
        }
    }
    std::vector<std::uint8_t> is_face(mesh.count, 0);
    std::vector<std::vector<std::size_t>> out;
    for (const auto& list : groups) {
        const std::int32_t r = root[list[0]];
        const auto e = boundary.find(r);
        const bool facet = e != boundary.end() && e->second.all > 0 && e->second.smooth / e->second.all > 0.5 && area_of[r] < e->second.neighbor * 3;
        if (facet) continue;
        for (const std::size_t t : list) is_face[t] = 1;
        out.push_back(list);
    }
    cadeng::UnionFind curved(mesh.count);
    for (const Pair& p : pairs)
        if (!is_face[p.a] && !is_face[p.b] && dot(T[p.a].n, T[p.b].n) > SMOOTH) curved.unite(p.a, p.b);
    const auto rest = grouped<std::int32_t>(mesh.count, [&](std::size_t t) { return curved.find(static_cast<std::int32_t>(t)); }, [&](std::size_t t) { return !is_face[t]; });
    out.insert(out.end(), rest.begin(), rest.end());
    return out;
}

/// A number's key: its ten-thousandths, rounded.
std::string key_of(double x) { return number_text(std::round(x * 1e4)); }

std::vector<Vec3> points_of(const Mesh& mesh, const std::vector<std::size_t>& tris) {
    std::set<std::string> seen;
    std::vector<Vec3> out;
    for (const std::size_t t : tris)
        for (int k = 0; k < 3; ++k) {
            const std::size_t o = t * 9 + static_cast<std::size_t>(k) * 3;
            const Vec3 p{mesh.tris[o], mesh.tris[o + 1], mesh.tris[o + 2]};
            const std::string key = key_of(p[0]) + "," + key_of(p[1]) + "," + key_of(p[2]);
            if (!seen.insert(key).second) continue;
            out.push_back(p);
        }
    return out;
}

Vec3 snap(const Vec3& n) {
    for (int k = 0; k < 3; ++k)
        if (std::abs(n[k]) > 0.99996) {
            Vec3 out{0, 0, 0};
            out[k] = std::copysign(1.0, n[k]);
            return out;
        }
    return n;
}

std::pair<Vec3, Vec3> basis(const Vec3& a) {
    const Vec3 helper = std::abs(a[0]) < 0.9 ? Vec3{1, 0, 0} : Vec3{0, 1, 0};
    const Vec3 u = cross(a, helper);
    const double ul = std::hypot(u[0], u[1], u[2]);
    const Vec3 uu{u[0] / ul, u[1] / ul, u[2] / ul};
    return {uu, cross(a, uu)};
}

struct Fit {
    double x, y, r, rms;
};

std::optional<Fit> circle_fit(const std::vector<std::array<double, 2>>& p) {
    double sx = 0, sy = 0;
    for (const auto& q : p) sx += q[0];
    for (const auto& q : p) sy += q[1];
    const double n = static_cast<double>(p.size());
    const double mx = sx / n, my = sy / n;
    double suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
    for (const auto& [x, y] : p) {
        const double u = x - mx, v = y - my;
        suu += u * u;
        svv += v * v;
        suv += u * v;
        suuu += u * u * u;
        svvv += v * v * v;
        suvv += u * v * v;
        svuu += v * u * u;
    }
    const double det = suu * svv - suv * suv;
    if (std::abs(det) < 1e-12) return std::nullopt;
    const double a = (suuu + suvv) / 2, b = (svvv + svuu) / 2;
    const double uc = (a * svv - b * suv) / det, vc = (b * suu - a * suv) / det;
    const double r = std::sqrt(uc * uc + vc * vc + (suu + svv) / n);
    const double x = uc + mx, y = vc + my;
    double s = 0;
    for (const auto& [px, py] : p) {
        const double d = std::hypot(px - x, py - y) - r;
        s += d * d;
    }
    return Fit{x, y, r, std::sqrt(s / n)};
}

double arc_of(const std::vector<std::array<double, 2>>& p, const Fit& c) {
    std::vector<double> angles;
    for (const auto& [x, y] : p) angles.push_back(std::atan2(y - c.y, x - c.x));
    std::stable_sort(angles.begin(), angles.end(), [](double a, double b) { return cadeng::less_double(a, b); });
    double gap = angles[0] + 2 * PI - angles.back();
    for (std::size_t i = 1; i < angles.size(); ++i) gap = std::fmax(gap, angles[i] - angles[i - 1]);
    const double arc = 360 - (gap * 180) / PI;
    return arc > 340 ? 360 : std::round(arc);
}

void eigen(const std::array<double, 9>& m, std::array<double, 3>& values, std::array<Vec3, 3>& vectors) {
    double a[3][3] = {{m[0], m[1], m[2]}, {m[3], m[4], m[5]}, {m[6], m[7], m[8]}};
    double v[3][3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
    for (int sweep = 0; sweep < 50; ++sweep) {
        const double off = std::abs(a[0][1]) + std::abs(a[0][2]) + std::abs(a[1][2]);
        if (off < 1e-15) break;
        for (const auto& [p, q] : {std::pair{0, 1}, std::pair{0, 2}, std::pair{1, 2}}) {
            if (std::abs(a[p][q]) < 1e-18) continue;
            const double theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
            const double t = (theta == 0 || std::isnan(theta) ? 1 : std::copysign(1.0, theta)) / (std::abs(theta) + std::sqrt(theta * theta + 1));
            const double c = 1 / std::sqrt(t * t + 1), s = t * c;
            for (int k = 0; k < 3; ++k) {
                const double akp = a[k][p], akq = a[k][q];
                a[k][p] = c * akp - s * akq;
                a[k][q] = s * akp + c * akq;
            }
            for (int k = 0; k < 3; ++k) {
                const double apk = a[p][k], aqk = a[q][k];
                a[p][k] = c * apk - s * aqk;
                a[q][k] = s * apk + c * aqk;
            }
            for (int k = 0; k < 3; ++k) {
                const double vkp = v[k][p], vkq = v[k][q];
                v[k][p] = c * vkp - s * vkq;
                v[k][q] = s * vkp + c * vkq;
            }
        }
    }
    std::array<int, 3> order{0, 1, 2};
    std::stable_sort(order.begin(), order.end(), [&](int i, int j) { return cadeng::less_double(a[i][i], a[j][j]); });
    for (int k = 0; k < 3; ++k) {
        values[k] = a[order[k]][order[k]];
        vectors[k] = {v[0][order[k]], v[1][order[k]], v[2][order[k]]};
    }
}

Face classify(const Mesh& mesh, const std::vector<std::size_t>& tris, int body) {
    std::vector<Tri> T;
    for (const std::size_t t : tris) T.push_back(tri(mesh, t));
    double area = 0;
    for (const Tri& t : T) area += t.area;
    const std::vector<Vec3> pts = points_of(mesh, tris);
    Vec3 min = cadeng::lowest(), max = cadeng::highest();
    for (const Vec3& p : pts)
        for (int k = 0; k < 3; ++k) {
            min[k] = std::fmin(min[k], p[k]);
            max[k] = std::fmax(max[k], p[k]);
        }
    Face f;
    f.body = body;
    f.area = area;
    f.min = min;
    f.max = max;
    const double size = [&] {
        const double h = std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
        return h == 0 || std::isnan(h) ? 1 : h;
    }();
    const double tol = std::fmax(1e-3, size * 1e-4);
    Vec3 mean{0, 0, 0};
    for (const Tri& t : T)
        for (int k = 0; k < 3; ++k) mean[k] += t.n[k] * t.area;
    const double ml = std::hypot(mean[0], mean[1], mean[2]);
    if (ml > 0) {
        const Vec3 n{mean[0] / ml, mean[1] / ml, mean[2] / ml};
        if (std::all_of(T.begin(), T.end(), [&](const Tri& t) { return dot(t.n, n) > FACE_FLAT_COS; })) {
            double s = 0;
            for (const Vec3& p : pts) s += dot(n, p);
            const double offset = s / static_cast<double>(pts.size());
            if (std::all_of(pts.begin(), pts.end(), [&](const Vec3& p) { return std::abs(dot(n, p) - offset) < tol * 10; })) {
                f.kind = Face::Kind::FLAT;
                f.normal = snap(n);
                f.offset = offset;
                return f;
            }
        }
    }
    std::array<double, 9> M{};
    for (const Tri& t : T)
        for (int r = 0; r < 3; ++r)
            for (int c = 0; c < 3; ++c) M[r * 3 + c] += t.area * t.n[r] * t.n[c];
    std::array<double, 3> values;
    std::array<Vec3, 3> vectors;
    eigen(M, values, vectors);
    const double trace = values[0] + values[1] + values[2];
    if (trace > 0 && values[0] / trace < 0.01 && pts.size() >= 6) {
        const Vec3 axis = snap(vectors[0]);
        const auto [u, v] = basis(axis);
        std::vector<std::array<double, 2>> flat2;
        for (const Vec3& p : pts) flat2.push_back({dot(p, u), dot(p, v)});
        const auto fit = circle_fit(flat2);
        if (fit && fit->r > 0 && fit->rms / fit->r < 0.02) {
            double facing = 0;
            for (const Tri& t : T) {
                const double radial[2] = {dot(t.c, u) - fit->x, dot(t.c, v) - fit->y};
                const double h = std::hypot(radial[0], radial[1]);
                const double len = h == 0 || std::isnan(h) ? 1 : h;
                facing += t.area * ((dot(t.n, u) * radial[0] + dot(t.n, v) * radial[1]) / len);
            }
            double lo = cadeng::INF, hi = -cadeng::INF;
            for (const Vec3& p : pts) {
                const double a = dot(p, axis);
                lo = std::fmin(lo, a);
                hi = std::fmax(hi, a);
            }
            const double mid = (lo + hi) / 2;
            f.kind = Face::Kind::ROUND;
            f.axis = axis;
            for (int k = 0; k < 3; ++k) f.at[k] = fit->x * u[k] + fit->y * v[k] + mid * axis[k];
            f.radius = fit->r;
            f.span = {lo, hi};
            f.arc = arc_of(flat2, *fit);
            f.hole = facing < 0;
            return f;
        }
    }
    return f;
}

std::vector<Face> merge_rounds(const std::vector<Face>& faces) {
    std::vector<const Face*> rounds;
    for (const Face& f : faces)
        if (f.kind == Face::Kind::ROUND) rounds.push_back(&f);
    std::set<const Face*> used;
    std::vector<Face> out;
    for (const Face* f : rounds) {
        if (used.count(f)) continue;
        used.insert(f);
        Face cur = *f;
        for (const Face* g : rounds) {
            if (used.count(g) || g->body != f->body || g->hole != f->hole) continue;
            if (std::abs(dot(cur.axis, g->axis)) < 0.9995) continue;
            const double tol = std::fmax(0.01, cur.radius * 0.005);
            if (std::abs(cur.radius - g->radius) > tol) continue;
            const Vec3 d{g->at[0] - cur.at[0], g->at[1] - cur.at[1], g->at[2] - cur.at[2]};
            const double along = dot(d, cur.axis);
            const double off = std::hypot(d[0] - along * cur.axis[0], d[1] - along * cur.axis[1], d[2] - along * cur.axis[2]);
            if (off > tol * 4) continue;
            const double sign = std::copysign(1.0, dot(cur.axis, g->axis));
            std::array<double, 2> gs{g->span[0] * sign, g->span[1] * sign};
            if (gs[1] < gs[0]) std::swap(gs[0], gs[1]);
            if (gs[0] > cur.span[1] + tol * 4 || gs[1] < cur.span[0] - tol * 4) continue;
            used.insert(g);
            const std::array<double, 2> span{std::fmin(cur.span[0], gs[0]), std::fmax(cur.span[1], gs[1])};
            const double overlap = std::fmin(cur.span[1], gs[1]) - std::fmax(cur.span[0], gs[0]);
            const double mid = (span[0] + span[1]) / 2;
            const double shift = mid - (cur.span[0] + cur.span[1]) / 2;
            Face next = cur;
            next.area = cur.area + g->area;
            for (int k = 0; k < 3; ++k) {
                next.min[k] = std::fmin(cur.min[k], g->min[k]);
                next.max[k] = std::fmax(cur.max[k], g->max[k]);
                next.at[k] = cur.at[k] + shift * cur.axis[k];
            }
            next.span = span;
            next.arc = overlap > tol ? std::fmin(360, cur.arc + g->arc) : std::fmax(cur.arc, g->arc);
            cur = next;
        }
        out.push_back(cur);
    }
    std::vector<Face> all;
    for (const Face& f : faces)
        if (f.kind != Face::Kind::ROUND) all.push_back(f);
    all.insert(all.end(), out.begin(), out.end());
    return all;
}

using P2 = std::array<double, 2>;

double shoelace(const std::vector<P2>& p) {
    double a = 0;
    for (std::size_t n = 0; n < p.size(); ++n) {
        const P2& q = p[n];
        const P2& r = p[(n + 1) % p.size()];
        a += q[0] * r[1] - r[0] * q[1];
    }
    return a / 2;
}

bool point_in(const P2& pt, const std::vector<P2>& poly) {
    bool inside = false;
    const double x = pt[0], y = pt[1];
    for (std::size_t a = 0, b = poly.size() - 1; a < poly.size(); b = a++) {
        const double xa = poly[a][0], ya = poly[a][1], xb = poly[b][0], yb = poly[b][1];
        if ((ya > y) != (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
    }
    return inside;
}

std::vector<P2> douglas(const std::vector<P2>& p, double tol) {
    if (p.size() < 3) return p;
    std::vector<bool> keep(p.size(), false);
    keep.front() = true;
    keep.back() = true;
    // Iterative stack prevents call-stack overflow on dense curved contours.
    std::vector<std::pair<std::size_t, std::size_t>> work{{0, p.size() - 1}};
    while (!work.empty()) {
        const auto [lo, hi] = work.back();
        work.pop_back();
        if (hi <= lo + 1) continue;
        const double ax = p[lo][0], ay = p[lo][1], bx = p[hi][0], by = p[hi][1];
        const double len = std::hypot(bx - ax, by - ay);
        double worst = 0;
        std::size_t at = lo;
        for (std::size_t n = lo + 1; n < hi; ++n) {
            const double x = p[n][0], y = p[n][1];
            const double d = len != 0 && !std::isnan(len) ? std::abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / len : std::hypot(x - ax, y - ay);
            if (d > worst) {
                worst = d;
                at = n;
            }
        }
        if (worst > tol && at > lo && at < hi) {
            keep[at] = true;
            work.emplace_back(at, hi);
            work.emplace_back(lo, at);
        }
    }
    std::vector<P2> out;
    out.reserve(p.size());
    for (std::size_t i = 0; i < p.size(); ++i)
        if (keep[i]) out.push_back(p[i]);
    return out;
}

constexpr std::size_t SECTION_POINTS = 120;

std::vector<P2> simplify(const std::vector<P2>& loop) {
    double tol = 0.01;
    for (;;) {
        std::vector<P2> closed = loop;
        closed.push_back(loop[0]);
        std::vector<P2> kept = douglas(closed, tol);
        if (!kept.empty()) kept.pop_back();
        if (kept.size() <= SECTION_POINTS || tol > 10) return kept;
        tol *= 2;
    }
}

Section section_of(const Mesh& mesh, const std::string& axis, double offset) {
    const int k = axis == "x" ? 0 : axis == "y" ? 1 : 2;
    int ij[2], n = 0;
    for (int x = 0; x < 3; ++x)
        if (x != k) ij[n++] = x;
    const int i = ij[0], j = ij[1];
    std::vector<std::pair<P2, P2>> segs;
    const auto side = [](double d) { return std::abs(d) < 1e-9 ? 1e-9 : d; };
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const std::size_t o = t * 9;
        double d[3];
        for (int c = 0; c < 3; ++c) d[c] = side(mesh.tris[o + static_cast<std::size_t>(c) * 3 + static_cast<std::size_t>(k)] - offset);
        std::vector<P2> cut;
        for (int c = 0; c < 3; ++c) {
            const int nx = (c + 1) % 3;
            if ((d[c] > 0) == (d[nx] > 0)) continue;
            const double f = d[c] / (d[c] - d[nx]);
            const std::size_t a = o + static_cast<std::size_t>(c) * 3, b = o + static_cast<std::size_t>(nx) * 3;
            cut.push_back({mesh.tris[a + i] + f * (mesh.tris[b + i] - mesh.tris[a + i]), mesh.tris[a + j] + f * (mesh.tris[b + j] - mesh.tris[a + j])});
        }
        if (cut.size() == 2) segs.emplace_back(cut[0], cut[1]);
    }
    const auto key = [](const P2& p) { return key_of(p[0]) + "," + key_of(p[1]); };
    std::unordered_map<std::string, std::vector<std::pair<P2, std::size_t>>> next;
    for (std::size_t s = 0; s < segs.size(); ++s) {
        next[key(segs[s].first)].push_back({segs[s].second, s});
        next[key(segs[s].second)].push_back({segs[s].first, s});
    }
    std::vector<std::uint8_t> used(segs.size(), 0);
    std::vector<std::vector<P2>> loops;
    for (std::size_t s = 0; s < segs.size(); ++s) {
        if (used[s]) continue;
        used[s] = 1;
        std::vector<P2> loop{segs[s].first, segs[s].second};
        for (;;) {
            const auto it = next.find(key(loop.back()));
            const std::pair<P2, std::size_t>* step = nullptr;
            if (it != next.end())
                for (const auto& e : it->second)
                    if (!used[e.second]) {
                        step = &e;
                        break;
                    }
            if (!step) break;
            used[step->second] = 1;
            if (key(step->first) == key(loop[0])) break;
            loop.push_back(step->first);
        }
        if (loop.size() >= 3) loops.push_back(std::move(loop));
    }
    struct Out1 {
        const std::vector<P2>* loop;
        double area;
    };
    std::vector<Out1> out;
    for (const auto& l : loops) out.push_back({&l, shoelace(l)});
    std::stable_sort(out.begin(), out.end(), [](const Out1& a, const Out1& b) { return cadeng::greater_double(std::abs(a.area), std::abs(b.area)); });
    Section sec{axis, offset, {}};
    for (const Out1& o : out) {
        int inside = 0;
        for (const Out1& q : out)
            if (q.loop != o.loop && std::abs(q.area) > std::abs(o.area) && point_in((*o.loop)[0], *q.loop)) ++inside;
        Loop l;
        for (const P2& p : simplify(*o.loop)) l.points.push_back({round2(p[0]), round2(p[1])});
        l.area = std::abs(o.area);
        l.hole = inside % 2 == 1;
        const auto fit = circle_fit(*o.loop);
        if (fit && fit->rms < std::fmax(0.01, fit->r * 0.005) && o.loop->size() >= 8) l.circle = std::pair{P2{round2(fit->x), round2(fit->y)}, round2(fit->r)};
        sec.loops.push_back(std::move(l));
    }
    return sec;
}

}  // namespace

double diagonal(const Mesh& mesh) {
    Vec3 min = cadeng::lowest(), max = cadeng::highest();
    for (std::size_t t = 0; t < mesh.count; ++t) cadeng::grow_box(min, max, mesh.tris.data(), t);
    const double h = std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    return h == 0 || std::isnan(h) ? 1 : h;
}

Inspection inspect_model(const std::vector<Body>& bodies, const cadeng::Value& opts) {
    Inspection ins;
    ins.min = cadeng::lowest();
    ins.max = cadeng::highest();
    double measured = 0, regular = 0;
    const std::string only = opts["only"].is_string() ? std::string(opts["only"].string()) : "";
    for (std::size_t i = 0; i < bodies.size(); ++i) {
        const Body& b = bodies[i];
        const cadeng::Json m = cad::measure_mesh(*b.mesh, nullptr);
        const cadeng::Weld& w = b.mesh->weld();
        bool closed = true;
        for (std::size_t e = 0; e < w.edges(); ++e) closed = closed && w.start[e + 1] - w.start[e] == 2;
        const double volume = m["volume"].is_number() ? m["volume"].number() : 0, area = m["area"].is_number() ? m["area"].number() : 0;
        const Vec3 bmin = xyz_of(m["bbox"]["min"]), bmax = xyz_of(m["bbox"]["max"]);
        ins.bodies.push_back({b.name, b.color, volume, area, bmin, bmax, b.mesh->count, closed, b.mesh->bodies().count});
        for (int k = 0; k < 3; ++k) {
            ins.min[k] = std::fmin(ins.min[k], bmin[k]);
            ins.max[k] = std::fmax(ins.max[k], bmax[k]);
        }
        ins.volume += volume;
        ins.area += area;
        if (!only.empty() && b.name != only) continue;
        std::vector<Face> found;
        for (const auto& tris : faces_of(*b.mesh)) found.push_back(classify(*b.mesh, tris, static_cast<int>(i)));
        found = merge_rounds(found);
        ins.faces.insert(ins.faces.end(), found.begin(), found.end());
        measured += area;
        double r = 0;
        for (const Face& f : found)
            if (f.kind != Face::Kind::CURVED) r += f.area;
        regular += r;
    }
    std::stable_sort(ins.faces.begin(), ins.faces.end(), [](const Face& a, const Face& b) { return cadeng::greater_double(a.area, b.area); });
    ins.regular = measured != 0 ? regular / measured : 0;
    if (opts["section"].is_object()) {
        std::vector<cadeng::MeshP> all;
        for (const Body& b : bodies)
            if (only.empty() || b.name == only) all.push_back(b.mesh);
        ins.section = section_of(*cadeng::concat(all), std::string(opts["section"]["axis"].string()), opts["section"]["offset"].number());
    }
    return ins;
}

cadeng::Out inspection_out(const Inspection& ins) {
    Out::Array bodies, faces;
    for (const BodyFacts& b : ins.bodies)
        bodies.push_back(Out::Object{{"name", b.name}, {"color", b.color ? Out(cadeng::hex_of(b.color)) : Out(nullptr)}, {"volume", b.volume}, {"area", b.area}, {"min", xyz<Out>(b.min)}, {"max", xyz<Out>(b.max)},
                                     {"triangles", static_cast<double>(b.triangles)}, {"closed", b.closed}, {"shells", static_cast<double>(b.shells)}});
    for (const Face& f : ins.faces) {
        Out::Object o{{"body", static_cast<double>(f.body)}, {"area", f.area}, {"min", xyz<Out>(f.min)}, {"max", xyz<Out>(f.max)}};
        if (f.kind == Face::Kind::FLAT) {
            o.emplace_back("kind", "flat");
            o.emplace_back("normal", xyz<Out>(f.normal));
            o.emplace_back("offset", f.offset);
        } else if (f.kind == Face::Kind::ROUND) {
            o.emplace_back("kind", "round");
            o.emplace_back("axis", xyz<Out>(f.axis));
            o.emplace_back("at", xyz<Out>(f.at));
            o.emplace_back("radius", f.radius);
            o.emplace_back("span", Out::Array{f.span[0], f.span[1]});
            o.emplace_back("arc", f.arc);
            o.emplace_back("hole", f.hole);
        } else {
            o.emplace_back("kind", "curved");
        }
        faces.push_back(std::move(o));
    }
    Out::Object out{{"bodies", std::move(bodies)}, {"min", xyz<Out>(ins.min)}, {"max", xyz<Out>(ins.max)}, {"volume", ins.volume}, {"area", ins.area}, {"faces", std::move(faces)}, {"regular", ins.regular}};
    if (ins.section) {
        Out::Array loops;
        for (const Loop& l : ins.section->loops) {
            Out::Array points;
            for (const auto& p : l.points) points.push_back(Out::Array{p[0], p[1]});
            Out::Object lo{{"points", std::move(points)}, {"area", l.area}, {"hole", l.hole}};
            if (l.circle) lo.emplace_back("circle", Out::Object{{"at", Out::Array{l.circle->first[0], l.circle->first[1]}}, {"radius", l.circle->second}});
            loops.push_back(std::move(lo));
        }
        out.emplace_back("section", Out::Object{{"axis", ins.section->axis}, {"offset", ins.section->offset}, {"loops", std::move(loops)}});
    }
    return out;
}

}  // namespace import
