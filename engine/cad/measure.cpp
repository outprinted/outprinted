#include "measure.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <format>
#include <unordered_map>

#include "printability.hpp"
#include "sitting.hpp"
#include "solids.hpp"

namespace cad {

using namespace cadeng;

namespace {

/// A body far smaller than the largest read with it is a fragment candidate when it is small in itself too (`fragment`).
constexpr double FRAGMENT_SHARE = 0.002;
/// More bodies than any assembly has pieces; past this the list is cut.
constexpr std::size_t LISTED = 8;
/// A body this small, mm³, is a fragment whatever else is in the render.
constexpr double FRAGMENT_VOLUME = 5;
/// A body thinner than this, mm, is a sliver.
constexpr double FRAGMENT_THICKNESS = 0.5;
/// A part of more triangles than this is said to be heavy: of 1,700 builds one part's alone were, 3.6 million at its
/// heaviest, and no other part had 0.8 million.
constexpr double HEAVY = 1e6;
/// The share of a heavy part's triangles that has a piece named with it.
constexpr double HEAVY_SHARE = 0.1;

/// The way a ray is cast to tell inside from outside: up, leaning a little off both other axes.
const Vec3 RAY = [] {
    const double l = std::hypot(0.0123, 0.0071, 1);
    return Vec3{0.0123 / l, 0.0071 / l, 1 / l};
}();

/// One body's triangles in the mesh they are of, and its box.
struct Body {
    const Mesh* mesh;
    std::vector<std::uint32_t> tris;
    Vec3 min, max;
};

/// Whether any unique vertex of `from` inside `[lo, hi]` satisfies `pred`.
template <typename Pred>
bool any_corner(const Body& from, const Vec3& lo, const Vec3& hi, Pred&& pred) {
    const auto& vertex = from.mesh->weld().vertex;
    const double* corners = from.mesh->tris.data();
    std::vector<bool> tried(static_cast<std::size_t>(from.mesh->weld().vertices), false);
    for (const std::uint32_t t : from.tris) {
        for (int k = 0; k < 3; ++k) {
            const auto v = static_cast<std::size_t>(vertex[t * 3 + static_cast<std::uint32_t>(k)]);
            if (tried[v]) continue;
            tried[v] = true;
            const std::size_t o = static_cast<std::size_t>(t) * 9 + static_cast<std::size_t>(k) * 3;
            const Vec3 p{corners[o], corners[o + 1], corners[o + 2]};
            if (p[0] < lo[0] || p[0] > hi[0] || p[1] < lo[1] || p[1] > hi[1] || p[2] < lo[2] || p[2] > hi[2]) continue;
            if (pred(p)) return true;
        }
    }
    return false;
}

/// Whether a corner of body `from`, inside lo..hi, lies within CONTACT of body `to`.
bool corner_on(const Body& from, const Bvh& to_bvh, const Vec3& lo, const Vec3& hi) {
    return any_corner(from, lo, hi, [&](const Vec3& p) { return to_bvh.near(p, CONTACT); });
}

/// Whether a corner of body `from`, inside lo..hi, lies inside body `to`.
bool corner_in(const Body& from, const Bvh& to_bvh, const Vec3& lo, const Vec3& hi) {
    return any_corner(from, lo, hi, [&](const Vec3& p) { return inside(p, to_bvh); });
}

/// Where two bodies' boxes meet, grown by `grow`; none where they do not.
std::optional<std::pair<Vec3, Vec3>> meeting(const Body& a, const Body& b, double grow) {
    Vec3 lo, hi;
    for (int k = 0; k < 3; ++k) {
        lo[k] = std::fmax(a.min[k], b.min[k]) - grow;
        hi[k] = std::fmin(a.max[k], b.max[k]) + grow;
    }
    for (int k = 0; k < 3; ++k)
        if (lo[k] > hi[k]) return std::nullopt;
    return std::pair{lo, hi};
}

/// Whether two bodies come within CONTACT of each other.
template <typename GetBvh>
bool touching(const Body& a, std::size_t ai, const Body& b, std::size_t bi, GetBvh&& bvh_of) {
    const auto m = meeting(a, b, CONTACT);
    return m && (corner_on(a, bvh_of(bi), m->first, m->second) || corner_on(b, bvh_of(ai), m->first, m->second));
}

/// Whether two closed bodies share space.
template <typename GetBvh>
bool sharing_space(const Body& a, std::size_t ai, const Body& b, std::size_t bi, GetBvh&& bvh_of) {
    const auto m = meeting(a, b, 0);
    return m && (corner_in(a, bvh_of(bi), m->first, m->second) || corner_in(b, bvh_of(ai), m->first, m->second));
}

template <typename GetBvh>
bool set_in(const Body& a, std::size_t ai, const Body& h, std::size_t hi, GetBvh&& bvh_of) {
    return box_inside(a.min, a.max, h.min, h.max) && (touching(a, ai, h, hi, bvh_of) || sharing_space(a, ai, h, hi, bvh_of));
}

/// A whole mesh as one body.
Body whole_body(const Mesh& m, const Vec3& min, const Vec3& max) {
    Body b{&m, std::vector<std::uint32_t>(m.count), min, max};
    for (std::size_t t = 0; t < m.count; ++t) b.tris[t] = static_cast<std::uint32_t>(t);
    return b;
}

/// The bodies' volumes, those that are not inserts or that are, in their order.
std::vector<double> volumes_of(const std::vector<BodyInfo>& bodies, bool inserts) {
    std::vector<double> out;
    for (const BodyInfo& b : bodies)
        if (b.insert == inserts) out.push_back(b.volume);
    return out;
}

/// A volume as the report words it: to a hundredth under 1 mm³, whole above.
std::string volume_words(double v) { return v < 1 ? std::format("{:.2f}", v) : number_text(std::round(v)); }

/// Bodies by volume and place, the first few.
std::string placed(const std::vector<const BodyInfo*>& bodies) {
    std::string s;
    for (std::size_t i = 0; i < bodies.size() && i < LISTED; ++i) s += (i ? "; " : "") + volume_words(bodies[i]->volume) + " mm³ " + bodies[i]->where;
    if (bodies.size() > LISTED) s += "; … " + std::to_string(bodies.size() - LISTED) + " more";
    return s;
}

/// Whether a body is a fragment, the one rule for it: not an insert, under
/// 0.2% of the largest body read with it (an exact build's solid is read by
/// itself, so none of its pieces is another's fragment), and tiny or a
/// sliver in itself. What the report warns of (`fragment-candidate`), the
/// status line counts and the parameter sweep calls a stray body or no piece.
bool fragment(const BodyInfo& b) { return !b.insert && !b.letterOnly && b.volume < b.largest * FRAGMENT_SHARE && (b.volume < FRAGMENT_VOLUME || std::fmin(std::fmin(b.size[0], b.size[1]), b.size[2]) < FRAGMENT_THICKNESS); }

/// Several bodies as the report says them, `pieces` an assembly's.
std::vector<Json> body_diagnostics(const std::vector<BodyInfo>& bodies, std::optional<double> pieces) {
    std::vector<Json> out;
    if (bodies.size() < 2) return out;
    std::vector<const BodyInfo*> small, counted;
    for (const BodyInfo& b : bodies)
        if (fragment(b)) small.push_back(&b);
    for (const BodyInfo& b : bodies)
        if (std::find(small.begin(), small.end(), &b) == small.end() && !b.insert) counted.push_back(&b);
    const std::size_t own = counted.size();
    const std::string listed = placed(counted);
    double inserts = 0;
    for (const BodyInfo& b : bodies) inserts += b.insert ? 1 : 0;
    if (own > 1) {
        const std::string message = own > LISTED && !(pieces && static_cast<double>(own) <= *pieces)
                                        ? std::to_string(own) + " separate bodies besides any colored inserts (" + listed + ") — more than most objects have pieces; a repeated feature (ribs, teeth, knurling) may not be touching the body it belongs to"
                                        : std::to_string(own) + " separate bodies besides any colored inserts (" + listed + ")" + (pieces ? ", in an assembly of " + number_text(*pieces) + " pieces" : "") + " — separate pieces if the request is for pieces; if these should be one piece, nothing joins them";
        Json d = diagnostic("separate-bodies", "geometry", "info", message);
        d.set("measurements", Json::Object{{"bodies", static_cast<double>(own)}, {"inserts", inserts}});
        out.push_back(std::move(d));
    }
    for (std::size_t i = 0; i < small.size() && i < 4; ++i) {
        const BodyInfo& b = *small[i];
        Json d = diagnostic("fragment-candidate", "geometry", "warning", "a small disconnected body of " + volume_words(b.volume) + " mm³" + (b.where.empty() ? "" : " " + b.where) + " — a leftover of a cut or a feature that does not touch the body, unless it is meant to be a small piece");
        if (!b.where.empty()) d.set("where", b.where);
        d.set("at", xyz(b.middle));
        d.set("measurements", Json::Object{{"volume", round2(b.volume)}});
        d.set("size", Json::Object{{"of", "volume"}, {"worse", "more"}});
        out.push_back(std::move(d));
    }
    if (small.size() > 4) {
        std::vector<std::string> where;
        for (std::size_t i = 4; i < small.size() && i < 7; ++i)
            if (!small[i]->where.empty()) where.push_back(small[i]->where);
        std::string message = std::to_string(small.size() - 4) + " more small disconnected bodies";
        if (!where.empty()) {
            message += ", ";
            for (std::size_t i = 0; i < where.size(); ++i) message += (i ? "; " : "") + where[i];
            if (small.size() > 7) message += "; …";
        }
        Json d = diagnostic("fragment-candidate", "geometry", "warning", message);
        d.set("measurements", Json::Object{{"count", static_cast<double>(small.size() - 4)}});
        out.push_back(std::move(d));
    }
    return out;
}

/// A heavy part as the report says it, with the pieces most of its triangles are in, the solids of one name together: which
/// piece it is shows in no picture, only in how long every build and look takes. Information, never a fault: one of those
/// would have detail the part needs taken out to be rid of it.
std::optional<Json> heavy(const std::vector<MeshP>& objects) {
    double total = 0;
    std::vector<std::pair<std::string, double>> pieces;
    for (const MeshP& o : objects) {
        const auto count = static_cast<double>(o->count);
        total += count;
        if (!o->name) continue;
        const auto it = std::find_if(pieces.begin(), pieces.end(), [&](const auto& p) { return p.first == *o->name; });
        if (it == pieces.end()) pieces.emplace_back(*o->name, count);
        else it->second += count;
    }
    if (total <= HEAVY) return std::nullopt;
    std::stable_sort(pieces.begin(), pieces.end(), [](const auto& a, const auto& b) { return a.second > b.second; });
    const auto millions = [](double n) { return number_text(round1(n / 1e6)) + " million"; };
    std::string most;
    for (const auto& [name, count] : pieces)
        if (objects.size() > 1 && count >= total * HEAVY_SHARE) most += (most.empty() ? "" : ", ") + name + " " + millions(count);
    Json d = diagnostic("heavy-part", "geometry", "info", "a heavy part of " + millions(total) + " triangles" + (most.empty() ? "" : " (" + most + ")") + ", so every build and look of it takes longer. That is no fault, and no reason to leave out detail it needs");
    d.set("measurements", Json::Object{{"triangles", total}});
    return d;
}

/// Each distinct color the triangles have, in the order met.
std::vector<Color> palette_of(const Mesh& m) {
    std::vector<Color> out;
    for (std::size_t t = 0; t < m.count; ++t)
        if (m.colors[t] && std::find(out.begin(), out.end(), m.colors[t]) == out.end()) out.push_back(m.colors[t]);
    return out;
}

Json colors_json(const std::vector<Color>& colors) {
    Json::Array a;
    for (const Color c : colors) a.emplace_back(hex_of(c));
    return a;
}

/// Every body of a mesh, largest first, each with where it is and whether it is an insert.
std::vector<BodyInfo> body_info(const MeshP& m, bool assembly);

/// The bodies' info, each object's own read alone, side by side.
std::vector<std::vector<BodyInfo>> each_body_info(const std::vector<MeshP>& objects) {
    std::vector<std::vector<BodyInfo>> each(objects.size());
    tbb::parallel_for(std::size_t(0), objects.size(), [&](std::size_t i) { each[i] = body_info(objects[i], true); });
    return each;
}

/// A mesh's volume, center of mass and box: its solid's where its kernel measured them, else as its triangles have them.
Exact measures_of(const Mesh& m) {
    if (m.exact) return *m.exact;
    Exact out{0, {0, 0, 0}, lowest(), highest()};
    double volume = 0;
    Vec3 c{0, 0, 0};
    for (std::size_t t = 0; t < m.count; ++t) {
        grow_box(out.min, out.max, m.tris.data(), t);
        add_tetrahedron(m.tris.data(), t, volume, c);
    }
    out.volume = std::fabs(volume);
    if (volume != 0 && !std::isnan(volume))
        for (int k = 0; k < 3; ++k) out.center[k] = c[k] / volume;
    return out;
}

/// A build's printed solids as its program says them (build123d/tree.ts saidSolids): the part's own, and the supports made with
/// it, each by its place; and the piece each of the part's own is set in, by its place among them, -1 for the first of a
/// piece: none where the program says none, and the insert rule does; and the label of its own each has in that piece, empty
/// where it has none.
struct Solids {
    std::vector<std::size_t> own, supports;
    std::optional<std::vector<int>> hosts;
    std::vector<std::string> labels;
    std::vector<MeshP> own_of(const std::vector<MeshP>& all) const {
        std::vector<MeshP> out;
        for (const std::size_t i : own)
            if (i < all.size()) out.push_back(all[i]);
        return out;
    }
};

Solids solids_in(const cadeng::Value& said, std::size_t count) {
    Solids out;
    std::vector<char> support(count, 0);
    const Value supports = said["supports"], hosts = said["hosts"], labels = said["labels"];
    for (std::size_t i = 0; supports.is_array() && i < supports.size(); ++i) support.at(static_cast<std::size_t>(supports[i].number())) = 1;
    std::vector<int> place(count, -1);
    for (std::size_t i = 0; i < count; ++i) {
        if (!support[i]) place[i] = static_cast<int>(out.own.size());
        (support[i] ? out.supports : out.own).push_back(i);
    }
    for (const std::size_t i : out.own) out.labels.emplace_back(labels.is_array() && i < labels.size() && labels[i].is_string() ? labels[i].string() : "");
    if (!hosts.is_array()) return out;
    out.hosts.emplace();
    for (const std::size_t i : out.own) {
        const double host = i < hosts.size() ? hosts[i].number() : -1;
        out.hosts->push_back(host < 0 ? -1 : place.at(static_cast<std::size_t>(host)));
    }
    return out;
}

/// How a render's objects print, as its program says the solids they are.
Printability printability_of(const std::vector<MeshP>& objects, const MeshP& parsed, const std::optional<std::vector<MeshP>>& laid, const Solids& solids, const PrintedAs& as) {
    if (objects.size() > 1) {
        std::vector<std::string> pieces;
        for (std::size_t i = 0; i < objects.size(); ++i) pieces.push_back(objects[i]->name ? *objects[i]->name : "piece " + std::to_string(i + 1));
        const auto in = printed_in(solids.hosts, objects.size());
        const auto names = names_of(pieces, [&](std::size_t i) { return in[i]; });
        std::vector<std::pair<std::string, MeshP>> named;
        for (std::size_t i = 0; i < objects.size(); ++i) named.emplace_back(names[i], objects[i]);
        return assess_pieces(named, laid, in, solids.labels, as);
    }
    return assess_printability(parsed, nullptr, laid ? concat(*laid) : nullptr, as);
}

}  // namespace

double coarse(double v) {
    if (!std::isfinite(v) || v == 0) return v;
    int exponent = 0;
    const double mantissa = std::frexp(v, &exponent);
    return std::ldexp(std::round(std::ldexp(mantissa, 20)), exponent - 20);
}

bool larger_first(double a, double b) { return cadeng::greater_double(coarse(a), coarse(b)); }

std::vector<std::size_t> printed_in(const std::optional<std::vector<int>>& hosts, std::size_t count) {
    std::vector<std::size_t> out(count);
    for (std::size_t i = 0; i < count; ++i) out[i] = hosts && i < hosts->size() && (*hosts)[i] >= 0 ? static_cast<std::size_t>((*hosts)[i]) : i;
    return out;
}

std::vector<bool> set_in_piece(const std::vector<double>& volumes, const std::vector<std::size_t>& in) {
    std::vector<std::size_t> largest(volumes.size());
    for (std::size_t i = 0; i < volumes.size(); ++i) largest[i] = i;
    for (std::size_t i = 0; i < volumes.size(); ++i)
        if (larger_first(volumes[i], volumes[largest[in[i]]])) largest[in[i]] = i;
    std::vector<bool> out;
    for (std::size_t i = 0; i < volumes.size(); ++i) out.push_back(largest[in[i]] != i);
    return out;
}

std::vector<std::string> names_of(const std::vector<std::string>& labels, const std::function<std::size_t(std::size_t)>& own) {
    std::unordered_map<std::string, std::vector<std::size_t>> pieces_of;
    for (std::size_t i = 0; i < labels.size(); ++i) {
        auto& pieces = pieces_of[labels[i]];
        if (std::find(pieces.begin(), pieces.end(), own(i)) == pieces.end()) pieces.push_back(own(i));
    }
    std::unordered_map<std::string, std::vector<std::string>> named;
    for (const auto& [label, pieces] : pieces_of) {
        auto& names = named[label];
        for (std::size_t n = 1; pieces.size() > 1 && names.size() < pieces.size(); ++n)
            if (std::string name = label + " " + std::to_string(n); !pieces_of.contains(name) || pieces_of[name].size() > 1) names.push_back(std::move(name));
    }
    std::vector<std::string> out;
    for (std::size_t i = 0; i < labels.size(); ++i) {
        const auto& pieces = pieces_of[labels[i]];
        out.push_back(pieces.size() > 1 ? named[labels[i]][static_cast<std::size_t>(std::find(pieces.begin(), pieces.end(), own(i)) - pieces.begin())] : labels[i]);
    }
    return out;
}

Json BodyInfo::json() const { return Json::Object{{"volume", volume}, {"where", where}, {"size", xyz(size)}, {"insert", insert}, {"largest", largest}, {"fragment", fragment(*this)}}; }

std::string place(const Vec3& min, const Vec3& max) {
    std::string s = "at (";
    for (int i = 0; i < 3; ++i) s += (i ? ", " : "") + number_text(round1((min[i] + max[i]) / 2));
    s += "), ";
    for (int i = 0; i < 3; ++i) s += (i ? "×" : "") + number_text(round1(max[i] - min[i]));
    return s + " mm";
}

namespace {

std::vector<BodyInfo> body_info(const MeshP& mp, bool assembly) {
    const Mesh& m = *mp;
    const Bodies& bodies = m.bodies();
    struct Acc {
        Body body;
        double volume = 0;
        std::vector<Color> colors;
        std::vector<std::pair<Color, double>> area;
        bool letterOnly = true;
    };
    std::vector<Acc> acc(static_cast<std::size_t>(bodies.count));
    for (Acc& a : acc) a.body = Body{&m, {}, lowest(), highest()};
    for (std::size_t t = 0; t < m.count; ++t) {
        Acc& b = acc[static_cast<std::size_t>(bodies.body[t])];
        b.body.tris.push_back(static_cast<std::uint32_t>(t));
        b.volume += tet_volume(m.tris.data(), t);
        if (b.letterOnly) {
            const std::int32_t f = m.faces ? (*m.faces)[t] : -1;
            const bool isLetter = m.letters && f >= 0 && static_cast<std::size_t>(f) < m.letters->size() && (*m.letters)[static_cast<std::size_t>(f)] != nullptr;
            if (!isLetter) b.letterOnly = false;
        }
        const Color color = m.colors[t];
        if (std::find(b.colors.begin(), b.colors.end(), color) == b.colors.end()) b.colors.push_back(color);
        const double area = tri_area(m.tris.data(), t);
        auto it = std::find_if(b.area.begin(), b.area.end(), [&](const auto& x) { return x.first == color; });
        if (it == b.area.end()) b.area.emplace_back(color, 0 + area);
        else it->second = it->second + area;
        grow_box(b.body.min, b.body.max, m.tris.data(), t);
    }
    for (Acc& a : acc) a.volume = std::fabs(a.volume);
    // A solid of one body is said by its kernel's measures, as the whole is (measure_mesh), so the two agree.
    if (acc.size() == 1 && m.exact) {
        acc[0].volume = m.exact->volume;
        acc[0].body.min = m.exact->min;
        acc[0].body.max = m.exact->max;
    }
    std::vector<std::size_t> sorted(acc.size());
    for (std::size_t i = 0; i < sorted.size(); ++i) sorted[i] = i;
    std::stable_sort(sorted.begin(), sorted.end(), [&](std::size_t a, std::size_t b) { return larger_first(acc[a].volume, acc[b].volume); });
    // Each body's own color: the one most of its surface has.
    std::vector<Color> own;
    for (const std::size_t i : sorted) {
        auto area = acc[i].area;
        std::stable_sort(area.begin(), area.end(), [](const auto& x, const auto& y) { return larger_first(x.second, y.second); });
        own.push_back(area.empty() ? 0 : area[0].first);
    }
    UnionFind fused(sorted.size());
    std::vector<std::optional<Bvh>> bvhs(acc.size());
    const auto bvh_of = [&](std::size_t idx) -> const Bvh& {
        if (!bvhs[idx]) bvhs[idx].emplace(std::span<const double>(m.tris.data(), m.count * 9), acc[idx].body.tris);
        return *bvhs[idx];
    };
    for (std::size_t i = 0; i < sorted.size(); ++i)
        for (std::size_t j = i + 1; j < sorted.size(); ++j) {
            if (own[i] == own[j] || fused.find(static_cast<std::int32_t>(i)) == fused.find(static_cast<std::int32_t>(j))) continue;
            const std::size_t ai = sorted[i], bi = sorted[j];
            const Acc &a = acc[ai], &b = acc[bi];
            if ((!assembly && touching(a.body, ai, b.body, bi, bvh_of)) || (b.colors.size() == 1 && set_in(b.body, bi, a.body, ai, bvh_of))) fused.unite(static_cast<std::int32_t>(i), static_cast<std::int32_t>(j));
        }
    std::unordered_map<std::int32_t, std::size_t> piece;
    std::vector<BodyInfo> out;
    for (std::size_t i = 0; i < sorted.size(); ++i) {
        const Acc& b = acc[sorted[i]];
        const std::int32_t group = fused.find(static_cast<std::int32_t>(i));
        piece.try_emplace(group, i);
        Vec3 size;
        for (int k = 0; k < 3; ++k) size[k] = round2(b.body.max[k] - b.body.min[k]);
        Vec3 middle;
        for (int k = 0; k < 3; ++k) middle[k] = round1((b.body.min[k] + b.body.max[k]) / 2);
        out.push_back({b.volume, place(b.body.min, b.body.max), middle, size, piece.at(group) != i, acc[sorted[0]].volume, b.letterOnly && !b.body.tris.empty()});
    }
    return out;
}

}  // namespace

bool inside(const Vec3& p, const Bvh& tree) {
    return tree.in_bounds(p) && tree.ray_parity(p, RAY, std::numeric_limits<double>::min(), INF);
}

std::array<double, 6> box_of(const Mesh& m) {
    Vec3 min = lowest(), max = highest();
    for (std::size_t t = 0; t < m.count; ++t) grow_box(min, max, m.tris.data(), t);
    return {min[0], min[1], min[2], max[0], max[1], max[2]};
}

double box_gap(const std::array<double, 6>& a, const std::array<double, 6>& b) { return aabb_distance(a.data(), a.data() + 3, b.data(), b.data() + 3); }

bool seated(const Mesh& a, const Bvh& ta, const Mesh& b, const Bvh& tb) {
    return ta.within(tb, SEAT) || inside({a.tris[0], a.tris[1], a.tris[2]}, tb) || inside({b.tris[0], b.tris[1], b.tris[2]}, ta);
}

namespace {

/// The piece each of an assembly's solids is set in, or -1: the insert rule
/// (the job `measureBuild`), of solids whose language does not say its
/// pieces (an exact build's says them: `hosts`). An insert — a pad in its
/// pocket, an inlay flush with its face — is a piece of one color set in a
/// larger one of another (`set_in`: inside its box, and within the fit of it
/// or sharing space with it). Printed, it is part of that piece, in its own
/// filament; a lid resting on its box, or a cover on its base, stays a
/// piece. Set in the largest such piece, and where that is itself set in
/// another, in the one that is not, so an insert is never left out of the
/// piece it ends in.
std::vector<int> hosts_of(const std::vector<MeshP>& meshes, const std::vector<double>& volumes) {
    struct Box {
        Vec3 min = lowest(), max = highest();
        Color color;
        std::size_t colors;
    };
    std::vector<Box> boxes;
    std::vector<Body> bodies;
    for (const MeshP& m : meshes) {
        Box b;
        for (std::size_t t = 0; t < m->count; ++t) grow_box(b.min, b.max, m->tris.data(), t);
        b.color = dominant_color(*m);
        std::vector<Color> seen;
        for (std::size_t t = 0; t < m->count; ++t)
            if (std::find(seen.begin(), seen.end(), m->colors[t]) == seen.end()) seen.push_back(m->colors[t]);
        b.colors = seen.size();
        boxes.push_back(b);
        bodies.push_back(whole_body(*m, b.min, b.max));
    }
    std::vector<bool> need_bvh(meshes.size(), false);
    for (std::size_t i = 0; i < meshes.size(); ++i) {
        if (boxes[i].colors != 1) continue;
        for (std::size_t j = 0; j < meshes.size(); ++j) {
            if (j != i && volumes[j] > volumes[i] && boxes[j].color != boxes[i].color && box_inside(bodies[i].min, bodies[i].max, bodies[j].min, bodies[j].max)) {
                need_bvh[i] = true;
                need_bvh[j] = true;
            }
        }
    }
    std::vector<std::optional<Bvh>> bvhs(meshes.size());
    tbb::parallel_for(std::size_t(0), meshes.size(), [&](std::size_t k) {
        if (need_bvh[k]) bvhs[k].emplace(std::span<const double>(meshes[k]->tris.data(), meshes[k]->count * 9));
    });
    const auto bvh_of = [&](std::size_t k) -> const Bvh& { return *bvhs[k]; };
    std::vector<int> host(meshes.size(), -1);
    tbb::parallel_for(std::size_t(0), meshes.size(), [&](std::size_t i) {
        if (boxes[i].colors != 1) return;
        int best = -1;
        for (std::size_t j = 0; j < meshes.size(); ++j) {
            if (j == i || volumes[j] <= volumes[i] || boxes[j].color == boxes[i].color || !set_in(bodies[i], i, bodies[j], j, bvh_of)) continue;
            if (best < 0 || volumes[j] > volumes[static_cast<std::size_t>(best)]) best = static_cast<int>(j);
        }
        host[i] = best;
    });
    std::vector<int> out;
    for (int h : host) {
        while (h >= 0 && host[static_cast<std::size_t>(h)] >= 0) h = host[static_cast<std::size_t>(h)];
        out.push_back(h);
    }
    return out;
}

}  // namespace

Json measure_mesh(const Mesh& m, const std::vector<BodyInfo>* bodies) {
    if (m.count == 0) return Json::Object{{"volume", 0}, {"area", 0}, {"faceCount", 0}, {"solidCount", 0}, {"bbox", Json::Object{{"min", xyz({0, 0, 0})}, {"max", xyz({0, 0, 0})}, {"size", xyz({0, 0, 0})}}}, {"centerOfMass", xyz({0, 0, 0})}};
    const Exact s = measures_of(m);
    Json out = Json::Object{{"volume", s.volume},
                            {"area", area_of(m)},
                            {"bbox", Json::Object{{"min", xyz(s.min)}, {"max", xyz(s.max)}, {"size", xyz({s.max[0] - s.min[0], s.max[1] - s.min[1], s.max[2] - s.min[2]})}}},
                            {"centerOfMass", xyz(s.center)},
                            {"faceCount", static_cast<double>(m.count)}};
    // Its bodies as the caller told them apart: an assembly's are its solids' own.
    if (bodies) {
        out.set("solidCount", static_cast<double>(bodies->size()));
        out.set("bodyVolumes", numbers(volumes_of(*bodies, false)));
        const auto inserts = volumes_of(*bodies, true);
        if (!inserts.empty()) out.set("insertVolumes", numbers(inserts));
    }
    return out;
}

cadeng::Out measure_build(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const auto all = read.meshes(args[0]);
    const Solids solids = solids_in(args[2], all.size());
    const auto objects = solids.own_of(all);
    const auto& given = solids.hosts;
    std::optional<std::vector<MeshP>> laid;
    if (args[3].is_array()) laid = solids.own_of(read.meshes(args[3]));
    const MeshP parsed = concat(objects);
    const bool assembly = objects.size() > 1;
    std::vector<BodyInfo> bodies;
    double pieces = 0;
    if (assembly) {
        // An exact build's bodies: each solid's own, read alone, and a solid set in another that one's insert.
        const auto each = each_body_info(objects);
        std::vector<double> volumes;
        for (const auto& own : each) {
            double v = 0;
            for (const BodyInfo& b : own) v = v + b.volume;
            volumes.push_back(v);
        }
        const std::vector<int> hosts = given ? *given : hosts_of(objects, volumes);
        const std::vector<bool> inserts = set_in_piece(volumes, printed_in(hosts, volumes.size()));
        for (std::size_t i = 0; i < each.size(); ++i)
            for (BodyInfo b : each[i]) {
                if (inserts[i]) b.insert = true;
                bodies.push_back(std::move(b));
            }
        std::stable_sort(bodies.begin(), bodies.end(), [](const BodyInfo& a, const BodyInfo& b) { return larger_first(a.volume, b.volume); });
        for (const int h : hosts) pieces += h < 0 ? 1 : 0;
    } else {
        bodies = body_info(parsed, false);
    }
    const Json measured = measure_mesh(*parsed, &bodies);
    std::vector<Json> diagnostics;
    std::optional<Printability> printability;
    if (parsed->count) printability = printability_of(objects, parsed, laid, solids, printed_as(args[4]));
    if (printability && !solids.supports.empty())
        for (Json& d : printability->diagnostics)
            if (d["code"].string() == "overhang") d.set("message", d["message"].string() + ", where the supports made with it do not hold it up");
    if (parsed->count == 0) diagnostics.push_back(diagnostic("empty-geometry", "geometry", "error", "the program produced no geometry — it shows nothing, everything was subtracted away, or all it shows is marked bought, which nothing made to print holds"));
    if (printability)
        for (const Json& d : printability->diagnostics) diagnostics.push_back(d);
    for (Json& d : body_diagnostics(bodies, assembly ? std::optional<double>(pieces) : std::nullopt)) diagnostics.push_back(std::move(d));
    if (auto d = heavy(objects)) diagnostics.push_back(std::move(*d));
    const auto palette = palette_of(*parsed);
    Json out = Json::Object{{"ok", true}, {"build", std::string(args[1].string())}};
    out.merge(measured);
    if (printability) out.set("printability", printability->json());
    if (assembly) out.set("pieces", static_cast<double>(objects.size()));
    if (!solids.supports.empty()) {
        std::vector<double> volumes;
        for (const std::size_t i : solids.supports) volumes.push_back(measures_of(*all[i]).volume);
        std::stable_sort(volumes.begin(), volumes.end(), larger_first);
        out.set("supportVolumes", numbers(volumes));
    }
    out.set("diagnostics", Json::Array(diagnostics.begin(), diagnostics.end()));
    out.set("colors", palette.empty() ? Json() : colors_json(palette));
    return out;
}

namespace {

/// The solid's second moments about its center of mass per unit volume; none for nothing.
std::optional<std::vector<double>> spread_of(const Mesh& m) {
    double s[6] = {0, 0, 0, 0, 0, 0};
    double first[3] = {0, 0, 0};
    double volume = 0;
    static constexpr int pairs[6][2] = {{0, 0}, {1, 1}, {2, 2}, {0, 1}, {0, 2}, {1, 2}};
    for (std::size_t t = 0; t < m.count; ++t) {
        const double* o = m.tris.data() + t * 9;
        const double ax = o[0], ay = o[1], az = o[2], bx = o[3], by = o[4], bz = o[5], cx = o[6], cy = o[7], cz = o[8];
        const double v = (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
        const double p[3][3] = {{ax, ay, az}, {bx, by, bz}, {cx, cy, cz}};
        const double sum[3] = {ax + bx + cx, ay + by + cy, az + bz + cz};
        volume += v;
        for (int i = 0; i < 3; ++i) first[i] += (v * sum[i]) / 4;
        for (int k = 0; k < 6; ++k) {
            const int i = pairs[k][0], j = pairs[k][1];
            s[k] += (v / 20) * (p[0][i] * p[0][j] + p[1][i] * p[1][j] + p[2][i] * p[2][j] + sum[i] * sum[j]);
        }
    }
    if (volume == 0 || std::isnan(volume)) return std::nullopt;
    const double c[3] = {first[0] / volume, first[1] / volume, first[2] / volume};
    std::vector<double> out;
    for (int k = 0; k < 6; ++k) out.push_back(s[k] / volume - c[pairs[k][0]] * c[pairs[k][1]]);
    return out;
}

}  // namespace

cadeng::Out piece_faults(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    std::vector<Printed> pieces;
    for (std::size_t i = 0; i < args[0].size(); ++i) pieces.push_back({std::string(args[0][i]["name"].string()), read.meshes(args[0][i]["solids"]), printed_as(args[0][i]["as"])});
    return piece_faults_of(pieces);
}

cadeng::Out measure_setting(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const auto all = read.meshes(args[0]);
    const Solids solids = solids_in(args[3], all.size());
    const auto objects = solids.own_of(all);
    const std::string literal(args[1].string());
    const MeshP parsed = concat(objects);
    const bool assembly = objects.size() > 1;
    if (parsed->count == 0) return Json::Object{{"ok", true}, {"faults", Json::Array{Json::Object{{"kind", "empty"}, {"message", literal + ": nothing came out"}}}}};
    const auto& given = solids.hosts;
    std::vector<BodyInfo> bodies;
    if (assembly) {
        const auto own = each_body_info(objects);
        for (std::size_t i = 0; i < own.size(); ++i)
            for (BodyInfo b : own[i]) {
                if (given && i < given->size() && (*given)[i] >= 0) b.insert = true;
                bodies.push_back(std::move(b));
            }
        std::stable_sort(bodies.begin(), bodies.end(), [](const BodyInfo& a, const BodyInfo& b) { return larger_first(a.volume, b.volume); });
    } else {
        bodies = body_info(parsed, false);
    }
    const Json m = measure_mesh(*parsed, &bodies);
    const Printability print = printability_of(objects, parsed, std::nullopt, solids, printed_as(args[5]));
    Json bodyDetail = Json::array();
    for (const BodyInfo& b : bodies) bodyDetail.push(b.json());
    const auto spread = spread_of(*parsed);
    // Letters too small are as thin as a wall too thin.
    Json tooThin;
    for (const Json& d : print.diagnostics)
        if ((d["code"].string() == "thin-wall" || d["code"].string() == "small-letters") && (tooThin.absent() || d["measurements"]["minWall"].number() < tooThin.number())) tooThin = d["measurements"]["minWall"];
    auto colors = palette_of(*parsed);
    std::vector<std::string> names;
    for (const Color c : colors) names.push_back(hex_of(c));
    std::sort(names.begin(), names.end());
    Json::Array sorted(names.begin(), names.end());
    Json out = Json::Object{{"ok", true},
                            {"volume", m["volume"]},
                            {"size", m["bbox"]["size"]},
                            {"bodies", assembly ? Json(static_cast<double>(bodies.size())) : m["solidCount"]},
                            {"bodyDetail", std::move(bodyDetail)},
                            {"centroid", m["centerOfMass"]},
                            {"spread", spread ? numbers(*spread) : Json()},
                            {"triangles", m["faceCount"]},
                            {"manifold", print.openEdges == 0},
                            {"tooThin", tooThin},
                            {"colors", std::move(sorted)}};
    if (!solids.supports.empty()) {
        Json supports = Json::array();
        for (const std::size_t i : solids.supports) {
            const Exact e = measures_of(*all[i]);
            supports.push(Json::Array{e.volume, e.center[0], e.center[1], e.center[2]});
        }
        out.set("supports", std::move(supports));
    }
    if (assembly) {
        // The setting's bought parts, held aside: what holds its pieces together, though none of them prints.
        std::vector<MeshP> bought;
        if (args[4].is_object())
            for (const MeshP& o : read.meshes(args[4]))
                if (o->aside) bought.push_back(o);
        sitting_into(out, objects, args[2], given, bought, solids.labels);
    }
    out.set("faults", Json::array());
    return out;
}

cadeng::Out nearest_of(cadeng::Job& job) {
    Reader read(job);
    const auto meshes = read.meshes(job.args()[0]);
    const cadeng::Value at = job.args()[1];
    const Vec3 p{at[0].number(), at[1].number(), at[2].number()};
    int piece = -1;
    double best = INF;
    for (std::size_t i = 0; i < meshes.size(); ++i)
        for (std::size_t t = 0; t < meshes[i]->count; ++t) {
            const double d = point_triangle2(meshes[i]->tris.data(), t * 9, p);
            if (d < best) {
                best = d;
                piece = static_cast<int>(i);
            }
        }
    Vec3 min = lowest(), max = highest();
    if (piece >= 0)
        for (std::size_t t = 0; t < meshes[static_cast<std::size_t>(piece)]->count; ++t) grow_box(min, max, meshes[static_cast<std::size_t>(piece)]->tris.data(), t);
    return Json::Object{{"piece", piece}, {"middle", xyz({(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2})}};
}

cadeng::Out piece_names(cadeng::Job& job) {
    Reader read(job);
    Json names = Json::array();
    for (const MeshP& o : read.meshes(job.args()[0])) names.push(o->name ? *o->name : "part");
    return names;
}

}  // namespace cad
