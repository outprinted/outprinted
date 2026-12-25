// What print reads of the shapes themselves (print.hpp): the bought parts
// a print closes over, by rays out of each along the plate's axes, which a
// pause is made for only where every way out is closed; each piece's
// better way down of the five others, by the support it would want; each
// piece that may tip over as it prints, by what it stands on and where its
// weight is; and the pieces as the bill lists them, those alike in name,
// triangles, colors and volume one row, and as many of each as the program
// counts.
#include <algorithm>
#include <cmath>
#include <map>
#include <stdexcept>

#include "cad/printability.hpp"
#include "compute/bvh.hpp"
#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

/// Rays per direction from one part's faces, how near a hit counts, and how far outside a piece's box a part may reach and still be inside it, mm.
constexpr std::size_t SAMPLES = 24;
constexpr double NEAR = 1e-3, SLACK = 0.5;

struct Box {
    Vec3 min = lowest(), max = highest();
};

Box box(const Mesh& mesh, const std::vector<std::size_t>& tris) {
    Box b;
    for (const std::size_t t : tris) grow_box(b.min, b.max, mesh.tris.data(), t);
    return b;
}

MeshP sub_mesh(const Mesh& mesh, const std::vector<std::size_t>& tris) {
    MeshData out;
    out.count = tris.size();
    out.tris.reserve(tris.size() * 9);
    for (const std::size_t t : tris) {
        out.tris.insert(out.tris.end(), mesh.tris.begin() + static_cast<std::ptrdiff_t>(t * 9), mesh.tris.begin() + static_cast<std::ptrdiff_t>(t * 9 + 9));
        out.colors.push_back(mesh.colors[t]);
    }
    return make(std::move(out));
}

/// Up to SAMPLES centers of the part's triangles that face along `axis` in `sign`'s direction, evenly picked.
std::vector<Vec3> facing(const Mesh& mesh, const std::vector<std::size_t>& tris, int axis, double sign) {
    std::vector<Vec3> centers;
    const double* m = mesh.tris.data();
    for (const std::size_t t : tris) {
        const std::size_t o = t * 9;
        const Vec3 e1{m[o + 3] - m[o], m[o + 4] - m[o + 1], m[o + 5] - m[o + 2]};
        const Vec3 e2{m[o + 6] - m[o], m[o + 7] - m[o + 1], m[o + 8] - m[o + 2]};
        const Vec3 n{e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]};
        const double len = std::hypot(n[0], n[1], n[2]);
        if (len == 0 || std::isnan(len) || (n[static_cast<std::size_t>(axis)] / len) * sign < 0.5) continue;
        Vec3 c;
        for (std::size_t k = 0; k < 3; ++k) c[k] = (m[o + k] + m[o + 3 + k] + m[o + 6 + k]) / 3;
        centers.push_back(c);
    }
    if (centers.size() <= SAMPLES) return centers;
    std::vector<Vec3> out;
    for (std::size_t i = 0; i < SAMPLES; ++i) out.push_back(centers[static_cast<std::size_t>(std::floor(static_cast<double>(i * centers.size()) / SAMPLES))]);
    return out;
}

/// Where a ray from `o` along `axis` in `sign`'s direction first meets the mesh (allowing up to NEAR behind `o`), as that coordinate; none where it meets nothing.
std::optional<double> first_hit(const Bvh& bvh, const Vec3& o, int axis, double sign) {
    const auto x = static_cast<std::size_t>(axis);
    Point3 start = o;
    start[x] -= sign * NEAR;
    Point3 dir{0, 0, 0};
    dir[x] = sign;
    const auto hit = bvh.ray_nearest(start, dir, 0, INF);
    if (!hit) return std::nullopt;
    return start[x] + sign * hit->distance;
}

struct Direction {
    int axis;
    double sign;
    const char* way;
};
constexpr std::array<Direction, 6> DIRECTIONS = {{{2, 1, "up"}, {2, -1, "down"}, {0, 1, "+x"}, {0, -1, "-x"}, {1, 1, "+y"}, {1, -1, "-y"}}};

/// A way a piece stands: its support's area and its height, mm² and mm, and how much of it lies on the bed.
struct Stance {
    double support, height, footing;
};

/// The five other ways down: each given by the world axis pointing up when turned, the side put on the bed, and how it is said.
struct Side {
    const char *by, *down;
    Vec3 up;
};
const std::array<Side, 5> SIDES = {{
    {"180° about X", "its top", {0, 0, -1}},
    {"90° about Y", "its +X side", {-1, 0, 0}},
    {"-90° about Y", "its -X side", {1, 0, 0}},
    {"-90° about X", "its +Y side", {0, -1, 0}},
    {"90° about X", "its -Y side", {0, 1, 0}},
}};

/// A face this close to the bed, mm, lies on it; a side is offered only for at least WORTH mm² less support, and this much footing will do.
constexpr double ON_BED = 0.05, WORTH = 100;
/// A face on the bed whose normal points further down than this is one the piece stands on.
const double STANDS = cad::UNHELD.hangs();
/// How far over the piece's own material a hanging face rests on it, mm: within a layer the slicer's layers join them, as
/// an inlay's underside a fit's gap over its pocket's floor, which the support check (agpl/support.cpp) finds holds up.
constexpr double RESTS = 0.2;

/// Precomputed triangle normals, areas, and lazily built BVH shared across all 6 orientations of one piece.
struct PieceGeo {
    const Mesh& mesh;
    std::vector<double> normals, area;
    mutable std::optional<Bvh> bvh_;
    explicit PieceGeo(const Mesh& m) : mesh(m), normals(m.count * 3), area(m.count) {
        for (std::size_t t = 0; t < m.count; ++t) area[t] = tri_normal(m.tris.data(), t, normals.data() + t * 3) / 2;
    }
    const Bvh& bvh() const {
        if (!bvh_) bvh_.emplace(std::span<const double>(mesh.tris.data(), mesh.count * 9));
        return *bvh_;
    }
};

Stance stance(const PieceGeo& geo, const Vec3& up, double hangs) {
    const Mesh& mesh = geo.mesh;
    const double* tris = mesh.tris.data();
    const auto z = [&](std::size_t o) { return up[0] * tris[o] + up[1] * tris[o + 1] + up[2] * tris[o + 2]; };
    double low = INF, high = -INF;
    for (std::size_t c = 0; c < mesh.count * 3; ++c) {
        const double v = z(c * 3);
        low = std::fmin(low, v);
        high = std::fmax(high, v);
    }
    const Point3 down{-up[0], -up[1], -up[2]};
    std::vector<double> nz(mesh.count);
    for (std::size_t t = 0; t < mesh.count; ++t) nz[t] = up[0] * geo.normals[t * 3] + up[1] * geo.normals[t * 3 + 1] + up[2] * geo.normals[t * 3 + 2];
    double support = 0, footing = 0;
    for (std::size_t t = 0; t < mesh.count; ++t) {
        if (nz[t] >= hangs) continue;
        bool on_bed = true;
        for (std::size_t k = 0; k < 3 && on_bed; ++k) on_bed = z(t * 9 + k * 3) - low <= ON_BED;
        if (on_bed) {
            footing += geo.area[t] * -nz[t];
            continue;
        }
        const double* o = tris + t * 9;
        const Point3 start{(o[0] + o[3] + o[6]) / 3 + up[0] * NEAR, (o[1] + o[4] + o[7]) / 3 + up[1] * NEAR, (o[2] + o[5] + o[8]) / 3 + up[2] * NEAR};
        if (!geo.bvh().ray_any(start, down, 0, RESTS + NEAR, [&](std::uint32_t f) { return nz[f] > 0; })) support += geo.area[t] * -nz[t];
    }
    return {support, high - low, footing};
}

Json stance_json(const Stance& s) { return Json::Object{{"support", s.support}, {"height", s.height}, {"footing", s.footing}}; }

}  // namespace

Found captive_in(const std::vector<MeshP>& pieces, const Mesh& hardware) {
    std::vector<Box> boxes;
    for (const MeshP& m : pieces) {
        std::vector<std::size_t> all(m->count);
        for (std::size_t t = 0; t < m->count; ++t) all[t] = t;
        boxes.push_back(box(*m, all));
    }
    const Bodies& bodies = hardware.bodies();
    std::vector<std::vector<std::size_t>> members(static_cast<std::size_t>(bodies.count));
    for (std::size_t t = 0; t < hardware.count; ++t) members[static_cast<std::size_t>(bodies.body[t])].push_back(t);
    std::vector<std::optional<Bvh>> bvhs(pieces.size());
    Found found;
    for (const auto& tris : members) {
        const Box b = box(hardware, tris);
        int object = -1;
        for (std::size_t o = 0; o < boxes.size() && object < 0; ++o) {
            bool inside = true;
            for (std::size_t k = 0; k < 3 && inside; ++k) inside = b.min[k] >= boxes[o].min[k] - SLACK && b.max[k] <= boxes[o].max[k] + SLACK;
            if (inside) object = static_cast<int>(o);
        }
        if (object < 0) {
            found.loose.push_back({std::nullopt, {}, sub_mesh(hardware, tris)});
            continue;
        }
        const auto obj = static_cast<std::size_t>(object);
        if (!bvhs[obj]) bvhs[obj].emplace(std::span<const double>(pieces[obj]->tris.data(), pieces[obj]->count * 9));
        double cover = INF;
        std::vector<std::string> open;
        for (const Direction& d : DIRECTIONS) {
            std::vector<double> blocked;
            for (const Vec3& o : facing(hardware, tris, d.axis, d.sign))
                if (const auto hit = first_hit(*bvhs[obj], o, d.axis, d.sign)) blocked.push_back(*hit);
            if (blocked.empty()) {
                open.emplace_back(d.way);
            } else if (d.axis == 2 && d.sign > 0) {
                cover = INF;
                for (const double h : blocked) cover = std::fmin(cover, h);
            }
        }
        if (open.empty() && std::isfinite(cover)) found.captive.push_back({object, cover, sub_mesh(hardware, tris)});
        else found.loose.push_back({object, std::move(open), sub_mesh(hardware, tris)});
    }
    return found;
}

namespace {

/// A piece this many times taller than the narrowest width of what it stands on may be knocked over by the nozzle: below a
/// 140 mm stand on a 12 mm base, which tips unsupported, and well below 20x, which only holds on a 2 mm facet with a stabilizing fin.
constexpr double TALL = 10;

using Point = std::array<double, 2>;

double cross(const Point& o, const Point& a, const Point& b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

/// The convex hull of points on the plate, counterclockwise (Andrew's monotone chain).
std::vector<Point> hull_of(std::vector<Point> points) {
    points.erase(std::remove_if(points.begin(), points.end(), [](const Point& p) { return !std::isfinite(p[0]) || !std::isfinite(p[1]); }), points.end());
    std::sort(points.begin(), points.end());
    points.erase(std::unique(points.begin(), points.end()), points.end());
    if (points.size() < 3) return points;
    std::vector<Point> hull(2 * points.size());
    std::size_t k = 0;
    for (std::size_t i = 0; i < points.size(); ++i) {
        while (k >= 2 && cross(hull[k - 2], hull[k - 1], points[i]) <= 0) --k;
        hull[k++] = points[i];
    }
    for (std::size_t i = points.size() - 1, low = k + 1; i-- > 0;) {
        while (k >= low && cross(hull[k - 2], hull[k - 1], points[i]) <= 0) --k;
        hull[k++] = points[i];
    }
    hull.resize(k - 1);
    return hull;
}

/// The narrowest width of a convex polygon: the least, over its edges, of how far its farthest corner stands from the edge.
double narrowest(const std::vector<Point>& hull) {
    double least = INF;
    for (std::size_t i = 0; i < hull.size(); ++i) {
        const Point& a = hull[i];
        const Point& b = hull[(i + 1) % hull.size()];
        const double length = std::hypot(b[0] - a[0], b[1] - a[1]);
        if (length == 0) continue;
        double far = 0;
        for (const Point& p : hull) far = std::fmax(far, std::abs(cross(a, b, p)) / length);
        least = std::fmin(least, far);
    }
    return least;
}

/// How far a point stands outside a counterclockwise convex polygon, 0 inside it or on its edge.
double outside(const std::vector<Point>& hull, const Point& p) {
    bool in = true;
    double nearest = INF;
    for (std::size_t i = 0; i < hull.size(); ++i) {
        const Point& a = hull[i];
        const Point& b = hull[(i + 1) % hull.size()];
        if (cross(a, b, p) < 0) in = false;
        const double dx = b[0] - a[0], dy = b[1] - a[1], length = dx * dx + dy * dy;
        const double along = length == 0 ? 0 : std::clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length, 0.0, 1.0);
        nearest = std::fmin(nearest, std::hypot(p[0] - a[0] - along * dx, p[1] - a[1] - along * dy));
    }
    return in ? 0 : nearest;
}

/// How a piece stands with the axis `up` up: its height and the narrowest width of what it stands on, mm, and how far its
/// center of mass stands past the edge of that, 0 over it.
struct Balance {
    double height, base, past;
    bool falls() const { return past > ON_BED; }
    bool tall() const { return height > TALL * base; }
};

/// None where nothing flat of it lies on the bed, the report's own finding (a part with no base), or an open mesh has no center of mass.
std::optional<Balance> balance(const Mesh& mesh, const Vec3& up) {
    const double* tris = mesh.tris.data();
    // The axis up, and the bed's two.
    const std::size_t axis = up[0] != 0 ? 0 : up[1] != 0 ? 1 : 2, wide = (axis + 1) % 3, deep = (axis + 2) % 3;
    double low = INF, high = -INF;
    for (std::size_t c = axis; c < mesh.count * 9; c += 3) low = std::fmin(low, up[axis] * tris[c]), high = std::fmax(high, up[axis] * tris[c]);
    // What it stands on: the faces lying on the bed, as the support check finds them (stance).
    std::vector<Point> footing;
    double n[3];
    for (std::size_t t = 0; t < mesh.count; ++t) {
        tri_normal(tris, t, n);
        if (up[axis] * n[axis] >= STANDS) continue;
        bool on_bed = true;
        for (std::size_t k = 0; k < 3 && on_bed; ++k) on_bed = up[axis] * tris[t * 9 + k * 3 + axis] - low <= ON_BED;
        if (on_bed)
            for (std::size_t k = 0; k < 3; ++k) footing.push_back({tris[t * 9 + k * 3 + wide], tris[t * 9 + k * 3 + deep]});
    }
    const std::vector<Point> hull = hull_of(std::move(footing));
    double volume = 0;
    Vec3 center{0, 0, 0};
    for (std::size_t t = 0; t < mesh.count; ++t) add_tetrahedron(tris, t, volume, center);
    if (hull.size() < 3 || std::abs(volume) < 1e-9) return std::nullopt;
    return Balance{high - low, narrowest(hull), outside(hull, {center[wide] / volume, center[deep] / volume})};
}

/// A name and the number a piece of several is named with (name.replace(/ \d+$/, "")), none where it has none.
std::pair<std::string, std::optional<double>> numbered(const std::string& name) {
    std::size_t d = name.size();
    while (d > 0 && name[d - 1] >= '0' && name[d - 1] <= '9') --d;
    if (d == name.size() || d == 0 || name[d - 1] != ' ') return {name, std::nullopt};
    try {
        const double n = std::stod(name.substr(d));
        if (!std::isfinite(n)) return {name, std::nullopt};
        return {name.substr(0, d - 1), n};
    } catch (const std::out_of_range&) {
        return {name, std::nullopt};
    }
}

/// One row of the bill: the objects alike in name but its number, triangles, colors and volume, in the program's order; its colors and size those of the piece, not of the supports made with it.
struct Row {
    std::string name;
    std::vector<std::size_t> members;
    std::vector<std::optional<std::string>> colors;
    Vec3 size;
    std::string base;
    std::size_t triangles;
    double volume;
};

std::vector<Row> rows_of(const std::vector<Object>& objects) {
    const auto joined = [](const std::vector<std::optional<std::string>>& colors) {
        std::string s;
        for (std::size_t i = 0; i < colors.size(); ++i) s += (i ? "," : "") + colors[i].value_or("");
        return s;
    };
    std::vector<Row> rows;
    for (std::size_t i = 0; i < objects.size(); ++i) {
        const Object& object = objects[i];
        Vec3 min = lowest(), max = highest();
        std::size_t triangles = 0;
        double volume = 0;
        for (const Part& part : object.parts) {
            double v = 0;
            for (std::size_t t = 0; t < part.mesh->count; ++t) {
                v += tet_volume(part.mesh->tris.data(), t);
                if (!part.support) grow_box(min, max, part.mesh->tris.data(), t);
            }
            volume += std::abs(v);
            triangles += part.mesh->count;
        }
        std::vector<std::optional<std::string>> colors;
        for (const Part& p : object.parts)
            if (!p.support) colors.push_back(p.color);
        const std::string base = numbered(object.name).first;
        const auto same = std::find_if(rows.begin(), rows.end(), [&](const Row& r) { return r.base == base && r.triangles == triangles && joined(r.colors) == joined(colors) && std::abs(r.volume - volume) <= r.volume * 0.01; });
        if (same != rows.end()) {
            same->members.push_back(i);
            same->name = base;
            continue;
        }
        rows.push_back({object.name, {i}, colors, {max[0] - min[0], max[1] - min[1], max[2] - min[2]}, base, triangles, volume});
    }
    return rows;
}

/// How many of a row `counts` sets, none where it sets none.
std::optional<double> count_of(const Row& row, const Counts& counts) {
    const auto setting = count_setting(row.name);
    const auto it = setting ? counts.find(*setting) : counts.end();
    return it == counts.end() ? std::nullopt : std::optional<double>(it->second);
}

/// How many of each object are printed, its row's copies after the last of the row: as many of a row as `counts` sets, else as the program makes; and of a blank nothing counts, one for each of what it is laid into.
std::vector<double> times_of(const std::vector<Object>& objects, const std::vector<Row>& rows, const Counts& counts) {
    std::vector<double> times(objects.size(), 1);
    for (const Row& r : rows) {
        auto n = count_of(r, counts);
        if (!n && objects[r.members[0]].before) {
            // The blanks come after the pieces they are laid into (cad/parts.hpp add_blanks), each the mesh its piece names it by.
            n = 0;
            for (std::size_t i = 0; i < objects.size(); ++i)
                for (const cad::PrintBlank& b : objects[i].blanks)
                    if (std::any_of(r.members.begin(), r.members.end(), [&](std::size_t m) { return objects[m].parts[0].mesh == b.part.mesh; })) *n += times[i];
        }
        if (!n) continue;
        const double capped = std::isfinite(*n) ? std::clamp(std::floor(*n), 0.0, 1000.0) : 0.0;
        const double have = static_cast<double>(r.members.size());
        for (std::size_t k = 0; k < r.members.size(); ++k) times[r.members[k]] = static_cast<double>(k) < capped ? 1 : 0;
        if (capped > have) times[r.members.back()] += capped - have;
    }
    return times;
}

}  // namespace

std::vector<Json> turns_of(const std::vector<std::pair<std::string, MeshP>>& objects, const std::vector<std::string>& materials) {
    std::vector<Json> out;
    for (std::size_t k = 0; k < objects.size(); ++k) {
        const auto& [name, mesh] = objects[k];
        const double hangs = cad::unheld_in(materials[k]).hangs();
        const PieceGeo geo(*mesh);
        const Stance laid = stance(geo, {0, 0, 1}, hangs);
        if (laid.support < WORTH) {
            out.emplace_back(nullptr);
            continue;
        }
        const double firm = std::fmin(laid.footing / 2, WORTH);
        struct Turned {
            Stance s;
            const Side* side;
        };
        std::vector<Turned> better;
        for (const Side& side : SIDES) {
            const Stance s = stance(geo, side.up, hangs);
            if (s.support > laid.support / 2 || laid.support - s.support < WORTH || s.footing < firm) continue;
            // A thin plate on its edge needs no support and is knocked over.
            const auto stands = balance(*mesh, side.up);
            if (stands && !stands->falls() && !stands->tall()) better.push_back({s, &side});
        }
        std::stable_sort(better.begin(), better.end(), [](const Turned& a, const Turned& b) {
            if (cadeng::less_double(a.s.support, b.s.support)) return true;
            if (cadeng::less_double(b.s.support, a.s.support)) return false;
            return cadeng::less_double(a.s.height, b.s.height);
        });
        if (better.empty()) {
            out.emplace_back(nullptr);
            continue;
        }
        Json turned = stance_json(better[0].s);
        turned.set("by", better[0].side->by);
        turned.set("down", better[0].side->down);
        out.push_back(Json::Object{{"name", name}, {"laid", stance_json(laid)}, {"turned", std::move(turned)}});
    }
    return out;
}

std::vector<Json> tipping_of(const std::vector<std::pair<std::string, MeshP>>& objects, const Settings& print, const std::vector<PieceOverride>& overrides) {
    std::vector<Json> out;
    for (std::size_t k = 0; k < objects.size(); ++k) {
        const auto& [name, mesh] = objects[k];
        const PieceOverride* own = k < overrides.size() ? &overrides[k] : nullptr;
        const auto stands = balance(*mesh, {0, 0, 1});
        // Supports reach the bed under what hangs past the footing and hold it there; a brim is the fix for a tall piece. Either, the piece's own where it has one.
        const bool falls = stands && stands->falls() && !(own && own->supports() ? *own->supports() : print.supports.value_or(false));
        const bool tall = stands && stands->tall() && !(own && own->brim() ? *own->brim() : print.brim.value_or(false));
        if (!falls && !tall) {
            out.emplace_back(nullptr);
            continue;
        }
        Json tips = Json::Object{{"name", name}, {"height", stands->height}, {"base", stands->base}};
        if (falls) tips.set("past", stands->past);
        out.push_back(std::move(tips));
    }
    return out;
}

std::optional<std::string> piece_key(std::string_view name) {
    std::string out;
    bool apart = false;
    for (const char c : name) {
        const bool letter = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        if (!letter) {
            apart = true;
            continue;
        }
        if (apart && !out.empty()) out += '_';
        out += c >= 'A' && c <= 'Z' ? static_cast<char>(c - 'A' + 'a') : c;
        apart = false;
    }
    return out.empty() ? std::nullopt : std::optional<std::string>(std::move(out));
}

std::optional<std::string> count_setting(std::string_view name) {
    auto key = piece_key(name);
    return key ? std::optional<std::string>("count_" + *key) : std::nullopt;
}

Json printed_rows(const std::vector<Object>& objects, const Counts& counts) {
    Json::Array out;
    const std::vector<Row> rows = rows_of(objects);
    const std::vector<double> times = times_of(objects, rows, counts);
    for (const Row& r : rows) {
        Json::Array colors;
        for (const auto& c : r.colors) colors.push_back(c ? Json(*c) : Json(nullptr));
        double count = 0;
        for (const std::size_t m : r.members) count += times[m];
        Json row = Json::Object{{"name", r.name}, {"count", count}, {"colors", std::move(colors)}, {"size", Json::Array{r.size[0], r.size[1], r.size[2]}}};
        if (const auto setting = count_setting(r.name)) row.set("setting", *setting);
        out.push_back(std::move(row));
    }
    return out;
}

Counted counted(const std::vector<Object>& objects, const Counts& counts) {
    const std::vector<Row> rows = rows_of(objects);
    const std::vector<double> times = times_of(objects, rows, counts);
    std::vector<std::string> named(objects.size());
    std::vector<std::string> row_name(objects.size());
    for (const Row& r : rows) {
        named[r.members.back()] = r.base;
        for (const std::size_t m : r.members) row_name[m] = r.name;
    }
    // A copy is named as the program names a piece of several, numbered on from the highest of its name.
    std::map<std::string, double> highest;
    for (const Object& o : objects) {
        const auto [base, n] = numbered(o.name);
        highest[base] = std::fmax(highest[base], n.value_or(1));
    }
    Counted out;
    for (std::size_t i = 0; i < objects.size(); ++i) {
        for (double k = 0; k < times[i]; ++k) {
            Object o = objects[i];
            if (k > 0) o.name = named[i] + " " + number_text(++highest[named[i]]);
            out.objects.push_back(std::move(o));
            out.from.push_back(static_cast<int>(i));
            out.rows.push_back(row_name[i]);
            out.keys.push_back(piece_key(row_name[i]).value_or(""));
        }
    }
    return out;
}

}  // namespace print
