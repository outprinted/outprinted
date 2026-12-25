#include "printability.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <cctype>
#include <numbers>
#include <unordered_map>

#include "compute/kinds.hpp"
#include "measure.hpp"
#include "solids.hpp"

namespace cad {

using namespace cadeng;

namespace {

/// Overhang fraction of the surface above which a note is raised.
constexpr double OVERHANG_WARN = 0.1;
/// Walls thinner than this, mm, are a skin left by a flush cut.
constexpr double SKIN = 0.005;
/// Rays cast per build at most: one from every triangle, a stride through them in order of position beyond.
constexpr std::size_t WALL_RAYS = 60000;
/// The first run of a wall's rays cast at once, each run after twice the one before.
constexpr std::size_t WALL_RUN = 256;
/// cos 20°: a far face this close to facing the ray makes a wall with parallel faces.
const double PARALLEL_COS = std::cos(20 * std::numbers::pi / 180);
/// cos 60°: a wall sample counts only when the far side faces the ray within this angle.
const double WALL_EXIT_COS = std::cos(60 * std::numbers::pi / 180);
/// Faces this close to parallel a rounding error apart are a skin.
constexpr double SKIN_PARALLEL_COS = 0.999;
/// Two solids' faces this close, mm, lie against each other.
constexpr double SEAM = 0.05;
/// What a wall's thickness is off by at most as the report says it (`round2`), mm.
constexpr double ROUNDED = 0.005;
/// The least share of an inlay's surface, of what of it is by its piece, that stands off it where its pocket is cut wider than it is.
constexpr double STANDS_OFF = 0.03;

std::string point_at(const Vec3& p) { return "at (" + number_text(round1(p[0])) + ", " + number_text(round1(p[1])) + ", " + number_text(round1(p[2])) + ")"; }

/// A point to 0.1 mm, as its words have it (`point_at`).
Vec3 rounded(const Vec3& p) { return {round1(p[0]), round1(p[1]), round1(p[2])}; }

/// The letters triangle t is of, null for one of none.
const std::shared_ptr<const Letters>& letters_of(const Mesh& m, std::size_t t) {
    static const std::shared_ptr<const Letters> none;
    if (!m.letters || !m.faces) return none;
    const std::int32_t f = (*m.faces)[t];
    return f >= 0 && static_cast<std::size_t>(f) < m.letters->size() ? (*m.letters)[static_cast<std::size_t>(f)] : none;
}

/// How a mesh stands as it lies: what of its surface overhangs, and its base, and what of that base is letters, their
/// box taken in `rest`, the mesh as it is before it is laid, triangle for triangle.
void standing_of(const Mesh& m, const Mesh& rest, const PrintedAs& as, Printability& p) {
    const double overhangs = unheld_in(as.material).hangs();
    Vec3 min = lowest(), max = highest();
    for (std::size_t t = 0; t < m.count; ++t) grow_box(min, max, m.tris.data(), t);
    const double minZ = min[2];
    const double diag = std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const double zEps = std::fmax(1e-3, (diag == 0 || std::isnan(diag) ? 1 : diag) * 1e-5);
    double total = 0, overhang = 0, base = 0;
    LetteredBase& lettered = p.lettered;
    double n[3];
    for (std::size_t t = 0; t < m.count; ++t) {
        const auto& letters = letters_of(m, t);
        lettered.only = lettered.only && letters;
        const double area = tri_normal(m.tris.data(), t, n) / 2;
        total += area;
        if (n[2] >= overhangs || area == 0) continue;
        const double* o = m.tris.data() + t * 9;
        const bool bottom = std::fabs(o[2] - minZ) < zEps && std::fabs(o[5] - minZ) < zEps && std::fabs(o[8] - minZ) < zEps;
        if (bottom && n[2] < -0.9999) {
            base += area;
            if (letters) {
                lettered.area += area;
                if (!lettered.of) lettered.of = letters;
                if (rest.count == m.count) grow_box(lettered.min, lettered.max, rest.tris.data(), t);
            }
        }
        if (!bottom) overhang += area;
    }
    p.overhangArea = overhang;
    p.overhangFraction = total != 0 && !std::isnan(total) ? overhang / total : 0;
    if (base > 0) p.base = std::pair{base, minZ};
    else p.base.reset();
}

/// Whether a wall `dist` thick at `at` is thinner than one `than` thick at `than_at`, as every system
/// finds it: their thicknesses to 20 significant bits (measure.hpp `coarse`), and two of the same,
/// a wall between parallel faces met by more than one ray or two equal walls, by their places, the
/// lowest x first, then y, then z, so the same one is named whichever ray met it first, which hangs
/// on how each system's OpenCascade cut the faces.
bool thinner(double dist, const Vec3& at, double than, const Vec3& than_at) {
    const double a = coarse(dist), b = coarse(than);
    if (a != b) return a < b;
    return std::lexicographical_compare(at.begin(), at.end(), than_at.begin(), than_at.end());
}

/// How far past a wall a ray is cast to meet one as thin (`thinner`): a part in 2^19.
double as_thin(double dist) { return dist * (1 + std::ldexp(1.0, -19)); }

/// Whether two faces' letters are one Text's: the glyphs of one Text in solids of their own are each solid's letters.
bool same_text(const Letters& a, const Letters& b) { return a.size == b.size && a.line == b.line && a.file == b.file; }

/// A stroke too thin kept where it asks more of its Text's size than the one kept of that Text, if any.
void keep_stroke(std::vector<SmallStroke>& strokes, const SmallStroke& s) {
    const auto kept = std::find_if(strokes.begin(), strokes.end(), [&](const SmallStroke& k) { return same_text(*k.of, *s.of); });
    if (kept == strokes.end()) strokes.push_back(s);
    else if (thinner(s.dist / s.limit, s.at, kept->dist / kept->limit, kept->at)) *kept = s;
}

/// Where a diagnostic is: in words for a model to read, and as a point for the screen to turn to.
Json with(Json d, Json measurements, const std::optional<std::string>& where, const std::optional<Vec3>& point, const char* of, const char* worse) {
    if (!measurements.absent()) d.set("measurements", std::move(measurements));
    if (where) d.set("where", *where);
    if (point) d.set("at", xyz(*point));
    if (of) d.set("size", Json::Object{{"of", std::string(of)}, {"worse", std::string(worse)}});
    return d;
}

/// A diagnostic of letters at the line that draws them, as a warning of the program's own is.
Json drawn(Json d, const Letters& l) {
    if (l.line) d.set("line", *l.line);
    if (l.file) d.set("file", *l.file);
    return d;
}

/// The least a printer lays, in words: a layer up and down, a line sideways.
std::string least(double limit, bool vertical) { return "one " + number_text(limit) + " mm " + (vertical ? "layer" : "extrusion line"); }

/// A slicer cuts each layer at its middle, so a wall thinner than one prints or not by where it stands.
constexpr const char* BETWEEN = " where it falls between two layers";

/// Each Text's letters too small to print, as the size they need: the size at which their thinnest stroke is as thick as a printer lays.
void say_strokes(const std::vector<SmallStroke>& strokes, std::vector<Json>& out) {
    for (const SmallStroke& s : strokes) {
        const std::string where = point_at(s.at);
        const double needed = std::ceil(s.of->size * s.limit / s.dist);
        out.push_back(drawn(with(diagnostic("small-letters", "printing", "warning", "these letters are too small to print: make them at least " + number_text(needed) + " mm tall — a stroke only " + number_text(round2(s.dist)) + " mm thick " + where + ", thinner than " + least(s.limit, s.vertical) + ", which a slicer leaves out" + (s.vertical ? BETWEEN : "") + "; bolder letters can be smaller"), Json::Object{{"minWall", round2(s.dist)}, {"letterSize", s.of->size}, {"needed", needed}}, where, rounded(s.at), "minWall", "less"), *s.of));
    }
}

/// Raised letters a part stands on, where nearly all of its base (`base` mm²) is of them and it is more than letters: a flush bottom inlay beside the part's own base on minZ does not stand in the air over them.
void say_lettered(const LetteredBase& l, double base, bool laid, std::vector<Json>& out) {
    if (!l.of || l.only || l.area <= base * 0.9 || l.min[0] > l.max[0]) return;
    const Vec3 at = rounded({(l.min[0] + l.max[0]) / 2, (l.min[1] + l.max[1]) / 2, (l.min[2] + l.max[2]) / 2});
    const std::string where = point_at(at);
    out.push_back(drawn(with(diagnostic("letters-on-bed", "printing", "warning", "the part stands on its raised letters " + where + (laid ? " as it is laid out to print" : "") + ", the rest of it in the air over them — put the letters on a face that is up, or lay the part on another face"), Json(), where, at, nullptr, nullptr), *l.of));
}

/// What the whole surface says of printing it, as it lies.
std::vector<Json> standing(const Printability& p, bool laid, const PrintedAs& as) {
    std::vector<Json> out;
    const std::string lies = laid ? " as the part is laid out to print" : "";
    if (p.overhangFraction > OVERHANG_WARN) {
        Json d = diagnostic("overhang", "printing", "info", number_text(std::round(p.overhangFraction * 100)) + "% of the surface slopes less than " + number_text(unheld_in(as.material).angle) + "° from the horizontal" + lies + " and would need support in " + as.material);
        d.set("measurements", Json::Object{{"overhangFraction", round2(p.overhangFraction)}, {"overhangArea", round2(p.overhangArea)}});
        out.push_back(std::move(d));
    }
    if (!p.base) out.push_back(diagnostic("no-base", "printing", "info", "no flat downward face to stand on" + lies + " — print on supports, or add a flat base if it should stand"));
    return out;
}

/// Where the bad edges are: in words, the first place in words, and the middle of that place.
struct Located {
    std::string text;
    std::optional<std::string> first;
    std::optional<Vec3> at;
};

Located locate_edges(const Mesh& m, const std::vector<std::int32_t>& corners, const Weld& w, const std::vector<std::size_t>& bad) {
    if (bad.empty()) return {};
    UnionFind uf(bad.size());
    std::unordered_map<std::int32_t, std::int32_t> by_vertex;
    for (std::size_t i = 0; i < bad.size(); ++i) {
        const std::int32_t c = w.corners[static_cast<std::size_t>(w.start[bad[i]])];
        const std::int32_t t = c / 3, k = c % 3;
        for (const std::int32_t v : {corners[static_cast<std::size_t>(t * 3 + k)], corners[static_cast<std::size_t>(t * 3 + (k + 1) % 3)]}) {
            const auto [it, added] = by_vertex.try_emplace(v, static_cast<std::int32_t>(i));
            if (!added) uf.unite(static_cast<std::int32_t>(i), it->second);
        }
    }
    struct Group {
        std::int32_t root;
        int edges = 0;
        Vec3 min = lowest(), max = highest();
        std::vector<std::string> colors;
    };
    std::vector<Group> groups;
    std::unordered_map<std::int32_t, std::size_t> at;
    for (std::size_t i = 0; i < bad.size(); ++i) {
        const std::int32_t root = uf.find(static_cast<std::int32_t>(i));
        const auto [it, added] = at.try_emplace(root, groups.size());
        if (added) groups.push_back({root});
        Group& g = groups[it->second];
        ++g.edges;
        for (std::int32_t s = w.start[bad[i]]; s < w.start[bad[i] + 1]; ++s) {
            const std::int32_t c = w.corners[static_cast<std::size_t>(s)];
            const std::int32_t t = c / 3, k = c % 3;
            const Color color = m.colors[static_cast<std::size_t>(t)];
            const std::string name = color ? hex_of(color) : "bare";
            if (std::find(g.colors.begin(), g.colors.end(), name) == g.colors.end()) g.colors.push_back(name);
            for (const std::int32_t corner : {k, (k + 1) % 3}) grow_point(g.min, g.max, m.tris.data(), static_cast<std::size_t>(t * 9 + corner * 3));
        }
    }
    std::stable_sort(groups.begin(), groups.end(), [](const Group& a, const Group& b) { return a.edges > b.edges; });
    std::vector<std::string> words;
    for (std::size_t i = 0; i < groups.size() && i < 3; ++i) {
        std::string s = place(groups[i].min, groups[i].max);
        if (groups[i].colors.size() > 1) {
            s += ", where ";
            for (std::size_t c = 0; c < groups[i].colors.size(); ++c) s += (c ? " meets " : "") + groups[i].colors[c];
        }
        words.push_back(std::move(s));
    }
    std::string text;
    for (std::size_t i = 0; i < words.size(); ++i) text += (i ? "; " : "") + words[i];
    if (groups.size() > 3) text += ", and " + std::to_string(groups.size() - 3) + " more place" + (groups.size() == 4 ? "" : "s");
    const Group& g = groups[0];
    return {text, words[0], Vec3{round1((g.min[0] + g.max[0]) / 2), round1((g.min[1] + g.max[1]) / 2), round1((g.min[2] + g.max[2]) / 2)}};
}

/// Every triangle in order of position, x then y then z of its first corner, where a stride is taken through them.
std::vector<std::uint32_t> ray_order(const Mesh& m) {
    std::vector<std::uint32_t> order(m.count);
    for (std::size_t t = 0; t < m.count; ++t) order[t] = static_cast<std::uint32_t>(t);
    if (m.count <= WALL_RAYS) return order;
    const double* p = m.tris.data();
    std::stable_sort(order.begin(), order.end(), [&](std::uint32_t a, std::uint32_t b) {
        for (std::size_t k = 0; k < 3; ++k) {
            const double va = p[static_cast<std::size_t>(a) * 9 + k], vb = p[static_cast<std::size_t>(b) * 9 + k];
            if (cadeng::less_double(va, vb)) return true;
            if (cadeng::less_double(vb, va)) return false;
        }
        return false;
    });
    return order;
}

}  // namespace

Unheld unheld_in(std::string_view material) {
    // Its first word: a slicer's preset says what is mixed in after it, "PETG-CF", "ASA-AERO", "TPU for AMS".
    std::string family;
    for (const char c : material) {
        const auto letter = static_cast<unsigned char>(c);
        if (std::isalnum(letter)) family += static_cast<char>(std::toupper(letter));
        else if (!family.empty()) break;
    }
    if (family.starts_with("TPU")) return {45, 1.5, 3};
    if (family.starts_with("PA") || family == "PC") return {38, 2, 4};
    if (family == "PETG" || family == "ABS" || family == "ASA") return {35, 2.5, 5};
    return UNHELD;
}

PrintedAs printed_as(const Value& said) {
    PrintedAs as;
    if (!said.is_object()) return as;
    as.layer = said["layer"].number();
    as.material = said["material"].string();
    return as;
}

Json diagnostic(std::string_view code, std::string_view category, std::string_view severity, std::string message) {
    return Json::Object{{"code", std::string(code)}, {"category", std::string(category)}, {"severity", std::string(severity)}, {"message", std::move(message)}};
}

Json Printability::json() const {
    Json o = Json::Object{{"manifold", manifold}, {"openEdges", openEdges}, {"nonManifoldEdges", nonManifoldEdges}};
    o.set("overhangArea", overhangArea);
    o.set("overhangFraction", overhangFraction);
    o.set("base", base ? Json(Json::Object{{"area", base->first}, {"z", base->second}}) : Json(nullptr));
    o.set("minWall", minWall ? Json(*minWall) : Json(nullptr));
    if (minWallAt) o.set("minWallAt", xyz(*minWallAt));
    o.set("diagnostics", Json::Array(diagnostics.begin(), diagnostics.end()));
    return o;
}

Printability assess_printability(const MeshP& mp, const Against* against, const MeshP& laid, const PrintedAs& as) {
    const Mesh& m = *mp;
    Printability out;
    if (m.count == 0) return out;
    const std::size_t count = m.count;
    const double* tris = m.tris.data();
    std::vector<double> nx(count), ny(count), nz(count), area(count);
    Vec3 min = lowest(), max = highest();
    double n[3];
    for (std::size_t t = 0; t < count; ++t) {
        const double len = tri_normal(tris, t, n);
        area[t] = len / 2;
        nx[t] = n[0];
        ny[t] = n[1];
        nz[t] = n[2];
        grow_box(min, max, tris, t);
    }
    const double hyp = std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const double diag = hyp == 0 || std::isnan(hyp) ? 1 : hyp;

    const Weld& w = m.weld();
    std::vector<std::size_t> bad;
    for (std::size_t e = 0; e < w.edges(); ++e) {
        const std::int32_t on = w.start[e + 1] - w.start[e];
        if (on == 1) ++out.openEdges;
        else if (on > 2) ++out.nonManifoldEdges;
        else continue;
        bad.push_back(e);
    }
    out.manifold = out.openEdges == 0 && out.nonManifoldEdges == 0;
    const auto [places, first, firstAt] = locate_edges(m, w.vertex, w, bad);
    standing_of(laid ? *laid : m, m, as, out);

    const cadeng::RayScene scene(std::span<const double>(tris, count * 9));
    const auto order = ray_order(m);
    const std::size_t stride = std::max<std::size_t>(1, static_cast<std::size_t>(std::ceil(static_cast<double>(count) / WALL_RAYS)));
    std::optional<double> minWall;
    double minWallCos = 1;
    Vec3 minWallAt{0, 0, 0};
    std::shared_ptr<const Letters> minWallOf;
    struct Thin {
        double dist;
        Vec3 at;
        bool vertical;
    };
    // A stroke of letters too thin is said as the size the letters need (`out.strokes`), any other wall too thin as the wall it is.
    std::optional<Thin> tooThin;
    const double eps = diag * 1e-6;
    // The walls' rays in runs, each cast at once as far as any of its rays asks (`far`, never past the thinnest
    // wall found before the run, or a line or a layer, whichever is more), then each ray's hits kept to its own `far`:
    // whether a ray meets a triangle does not hang on how far it is cast.
    std::vector<cadeng::Ray> rays;
    std::vector<std::uint32_t> from;
    for (std::size_t i = 0; i < count; i += stride) {
        const std::uint32_t t = order[i];
        if (area[t] == 0) continue;
        const double* o = tris + static_cast<std::size_t>(t) * 9;
        const double dx = -nx[t], dy = -ny[t], dz = -nz[t];
        // From the surface itself, and past it by `near`: what is hit is then as far off as the wall is thick.
        rays.push_back({{(o[0] + o[3] + o[6]) / 3, (o[1] + o[4] + o[7]) / 3, (o[2] + o[5] + o[8]) / 3}, {dx, dy, dz}, eps, 0});
        from.push_back(t);
    }
    std::vector<cadeng::Hit> hits;
    std::vector<std::size_t> ends;
    for (std::size_t first = 0, run = WALL_RUN; first < rays.size(); first += run, run *= 2) {
        const std::size_t last = std::min(rays.size(), first + run);
        const double reach = std::fmin(diag, std::fmax(minWall ? as_thin(*minWall) : INF, std::fmax(PrintWall::line, as.layer)));
        for (std::size_t r = first; r < last; ++r) rays[r].far = reach;
        scene.cast(std::span<const cadeng::Ray>(rays).subspan(first, last - first), hits, ends);
        for (std::size_t r = first; r < last; ++r) {
            const std::uint32_t t = from[r];
            const Vec3& origin = rays[r].origin;
            const double dx = rays[r].direction[0], dy = rays[r].direction[1], dz = rays[r].direction[2];
            const double limit = std::fabs(dz) > 0.7 ? as.layer : PrintWall::line;
            const auto& letters = letters_of(m, t);
            // A stroke is measured up to the limit whatever is thinner elsewhere, so each Text's size is said by its own strokes.
            const double far = std::fmin(diag, std::fmax(minWall ? as_thin(*minWall) : INF, letters ? limit : std::fmin(limit, tooThin ? as_thin(tooThin->dist) : INF)));
            std::optional<std::tuple<double, double, std::uint32_t>> hit;
            for (std::size_t j = r > first ? ends[r - first - 1] : 0; j < ends[r - first]; ++j) {
                const cadeng::Hit& h = hits[j];
                const std::uint32_t f = h.face;
                const double cos = nx[f] * dx + ny[f] * dy + nz[f] * dz;
                if (h.distance > far || f == t || cos <= 0) continue;
                if (!hit || h.distance < std::get<0>(*hit)) hit = std::tuple{h.distance, cos, f};
            }
            if (!hit || std::get<1>(*hit) < WALL_EXIT_COS) continue;
            const auto [dist, cos, face] = *hit;
            const bool thinnest = !minWall || thinner(dist, origin, *minWall, minWallAt);
            const bool vertical = std::fabs(dz) > 0.7;
            // By more than the report rounds off: a mesh holds floats, and 3.2f - 2.4f is under 0.8.
            const bool thin = cos >= PARALLEL_COS && dist >= SKIN && dist < limit - ROUNDED;
            const bool dropped = thin && !letters && (!tooThin || thinner(dist, origin, tooThin->dist, tooThin->at));
            const bool small = thin && letters;
            if (!thinnest && !dropped && !small) continue;
            if (against) {
                const Vec3 far_side{origin[0] + dx * dist, origin[1] + dy * dist, origin[2] + dz * dist};
                const Backing backed = std::max((*against)(origin, {nx[t], ny[t], nz[t]}), (*against)(far_side, {nx[face], ny[face], nz[face]}));
                // A seam that tapers against a neighbor is no wall. Nor is an inlay printed into its own piece, which the piece backs, unless it is too thin to be laid at all.
                if (backed != Backing::none && cos < SKIN_PARALLEL_COS) continue;
                if (backed == Backing::same && dist >= SKIN && !thin) continue;
            }
            if (thinnest) {
                minWall = dist;
                minWallCos = cos;
                minWallAt = origin;
                minWallOf = letters;
            }
            if (dropped) tooThin = Thin{dist, origin, vertical};
            if (small) keep_stroke(out.strokes, {letters, dist, limit, origin, vertical});
        }
    }

    const std::string at = point_at(minWallAt);
    const Vec3 thinnestAt = rounded(minWallAt);
    const auto plural = [](double n, const char* one) { return number_text(n) + " " + one + (n == 1 ? "" : "s"); };
    if (out.openEdges) {
        std::string parts = plural(out.openEdges, "open edge");
        if (out.nonManifoldEdges) parts += ", " + plural(out.nonManifoldEdges, "non-manifold edge");
        out.diagnostics.push_back(with(diagnostic("open-surface", "geometry", "warning", "not watertight: " + parts + " " + places + " — the surface has holes, so it is not a closed solid"), Json::Object{{"openEdges", out.openEdges}, {"nonManifoldEdges", out.nonManifoldEdges}}, first, firstAt, "openEdges", "more"));
    } else if (out.nonManifoldEdges) {
        out.diagnostics.push_back(with(diagnostic("touching-edges", "geometry", "info", plural(out.nonManifoldEdges, "non-manifold edge") + " " + places + ": two of its walls only just meet along an edge there, which slicers repair; overlapping them slightly, or parting them, removes " + (out.nonManifoldEdges == 1 ? "it" : "them")), Json::Object{{"nonManifoldEdges", out.nonManifoldEdges}}, first, firstAt, "nonManifoldEdges", "more"));
    }
    for (Json& d : standing(out, laid != nullptr, as)) out.diagnostics.push_back(std::move(d));
    const bool touching = out.nonManifoldEdges && !out.openEdges;
    if (minWall && *minWall < SKIN && minWallCos < SKIN_PARALLEL_COS && !touching) {
        out.diagnostics.push_back(with(diagnostic("knife-edge", "printing", "info", "an edge tapers to nothing " + at + ", where a cut grazes a surface at a shallow angle — a slicer drops that sliver; a steeper or deeper cut gives it thickness if it matters"), Json::Object{{"minWall", 0}}, at, thinnestAt, nullptr, nullptr));
    } else if (minWall && *minWall < SKIN) {
        if (touching) out.diagnostics.push_back(with(diagnostic("touching-faces", "geometry", "info", "two faces meet with no gap between them " + at + ", where solids touch — not a thin wall; overlap them slightly if it matters"), Json::Object{{"minWall", 0}}, at, thinnestAt, nullptr, nullptr));
        else out.diagnostics.push_back(with(diagnostic("zero-skin", "geometry", "warning", "a zero-thickness skin " + at + ": two of its faces lie on each other there — run a cut that ends flush with a face, or only grazes it, well past it, and overlap shapes joined where they only just touch"), Json::Object{{"minWall", 0}}, at, thinnestAt, nullptr, nullptr));
    } else if (tooThin) {
        const std::string where = point_at(tooThin->at);
        const double limit = tooThin->vertical ? as.layer : PrintWall::line;
        out.diagnostics.push_back(with(diagnostic("thin-wall", "printing", "warning", "a wall only " + number_text(round2(tooThin->dist)) + " mm thick " + where + ", thinner than " + least(limit, tooThin->vertical) + ": a slicer leaves it out" + (tooThin->vertical ? BETWEEN : "") + " — make it at least " + number_text(limit) + " mm"), Json::Object{{"minWall", round2(tooThin->dist)}}, where, rounded(tooThin->at), "minWall", "less"));
    } else if (minWall && round2(*minWall) < PrintWall::advice && !(minWallOf && std::any_of(out.strokes.begin(), out.strokes.end(), [&](const SmallStroke& s) { return same_text(*s.of, *minWallOf); }))) {
        const bool taper = minWallCos < PARALLEL_COS;
        out.diagnostics.push_back(with(diagnostic("narrow-wall", "printing", "info", "thinnest wall is about " + number_text(round2(*minWall)) + " mm " + at + (taper ? ", where two faces meet at a tip or an edge that tapers — it prints rounded off" : "; under 0.8 mm prints poorly")), Json::Object{{"minWall", round2(*minWall)}}, at, thinnestAt, "minWall", "less"));
    }
    say_strokes(out.strokes, out.diagnostics);
    say_lettered(out.lettered, out.base ? out.base->first : 0, laid != nullptr, out.diagnostics);
    if (minWall) {
        out.minWall = round2(*minWall);
        out.minWallAt = thinnestAt;
    }
    return out;
}

namespace {

/// What lies against each solid of an assembly: the other solids' faces, in one scene over them all, those of its own piece (`groups`) told from other pieces'.
class Besides {
public:
    Besides(const std::vector<MeshP>& meshes, std::vector<std::size_t> groups) : groups_(std::move(groups)), rooms_(meshes.size(), 0), reach_(meshes.size(), SEAM) {
        if (meshes.size() < 2) return;
        all_ = concat(meshes);
        for (std::size_t i = 0; i < meshes.size(); ++i) owner_.insert(owner_.end(), meshes[i]->count, static_cast<std::int32_t>(i));
        normals_.resize(all_->count * 3);
        for (std::size_t t = 0; t < all_->count; ++t) tri_normal(all_->tris.data(), t, normals_.data() + t * 3);
        scene_.emplace(std::span<const double>(all_->tris.data(), all_->count * 9));
        const std::vector<bool> inlays = inlays_of(meshes);
        tbb::parallel_for(std::size_t(0), meshes.size(), [&](std::size_t i) {
            if (inlays[i]) rooms_[i] = room_of(*meshes[i], i);
        });
        // Where a piece's pockets are wider than its inlays, what stands across the gap still lies by it: the sliver between two arms of a letter's pocket.
        for (std::size_t i = 0; i < meshes.size(); ++i)
            if (rooms_[i] > 0) reach_[groups_[i]] = PrintWall::line;
    }
    /// What lies against solid `solid`, or none where there is one solid.
    std::optional<Against> of(std::size_t solid) const {
        if (!scene_) return std::nullopt;
        return Against([this, solid](const Vec3& p, const Vec3& out) {
            const auto faced = [&](bool same) {
                return scene_->any({p[0] - out[0] * SEAM, p[1] - out[1] * SEAM, p[2] - out[2] * SEAM}, out, 0, SEAM + (same ? reach_[groups_[solid]] : SEAM), [&](std::uint32_t face) {
                    const auto other = static_cast<std::size_t>(owner_[face]);
                    return other != solid && (groups_[other] == groups_[solid]) == same && facing(face, out);
                });
            };
            return faced(true) ? Backing::same : faced(false) ? Backing::other : Backing::none;
        });
    }
    /// How far solid `solid`, an inlay, stands off the pocket it is printed into, mm: half of what does stands off by no more. 0 where it fills it.
    double room(std::size_t solid) const { return rooms_[solid]; }

private:
    bool facing(std::uint32_t face, const Vec3& out) const { return normals_[face * 3] * out[0] + normals_[face * 3 + 1] * out[1] + normals_[face * 3 + 2] * out[2] < 0; }

    /// Which solids are inlays: set in a larger one of their piece, in a color of their own.
    std::vector<bool> inlays_of(const std::vector<MeshP>& meshes) const {
        std::vector<double> volumes;
        for (const MeshP& m : meshes) volumes.push_back(volume_of(*m));
        std::vector<bool> out = set_in_piece(volumes, groups_);
        if (std::find(out.begin(), out.end(), true) == out.end()) return out;
        std::vector<std::size_t> largest(meshes.size());
        for (std::size_t i = 0; i < meshes.size(); ++i)
            if (!out[i]) largest[groups_[i]] = i;
        for (std::size_t i = 0; i < meshes.size(); ++i) out[i] = out[i] && dominant_color(*meshes[i]) != dominant_color(*meshes[largest[groups_[i]]]);
        return out;
    }

    /// `room`, as the middles of the inlay's triangles see it, each looking out of it for its piece as far as a line is wide: a wider gap is a groove, and none at all against it is a part that rests on nothing of its piece.
    double room_of(const Mesh& m, std::size_t solid) const {
        const auto order = ray_order(m);
        const std::size_t stride = std::max<std::size_t>(1, static_cast<std::size_t>(std::ceil(static_cast<double>(m.count) / WALL_RAYS)));
        std::vector<cadeng::Ray> rays;
        std::vector<double> areas;
        for (std::size_t i = 0; i < m.count; i += stride) {
            const double* o = m.tris.data() + static_cast<std::size_t>(order[i]) * 9;
            Vec3 n;
            const double area = tri_normal(m.tris.data(), order[i], n.data()) / 2;
            if (area == 0) continue;
            Vec3 from;
            for (std::size_t k = 0; k < 3; ++k) from[k] = (o[k] + o[k + 3] + o[k + 6]) / 3 - n[k] * SEAM;
            rays.push_back({from, n, 0, SEAM + PrintWall::line});
            areas.push_back(area);
        }
        std::vector<cadeng::Hit> hits;
        std::vector<std::size_t> ends;
        scene_->cast(rays, hits, ends);
        double against = 0, off = 0;
        std::vector<std::pair<double, double>> gaps;
        for (std::size_t r = 0; r < rays.size(); ++r) {
            const cadeng::Hit* nearest = nullptr;
            for (std::size_t j = r ? ends[r - 1] : 0; j < ends[r]; ++j)
                if (groups_[static_cast<std::size_t>(owner_[hits[j].face])] == groups_[solid] && facing(hits[j].face, rays[r].direction) && (!nearest || hits[j].distance < nearest->distance)) nearest = &hits[j];
            // A face of its own across a notch hides what of its piece is past it.
            if (!nearest || static_cast<std::size_t>(owner_[nearest->face]) == solid) continue;
            const double gap = nearest->distance - SEAM;
            (gap > SEAM ? off : against) += areas[r];
            if (gap > SEAM) gaps.emplace_back(gap, areas[r]);
        }
        if (against == 0 || off < STANDS_OFF * (against + off)) return 0;
        std::sort(gaps.begin(), gaps.end());
        double past = 0;
        for (const auto& [gap, area] : gaps)
            if ((past += area) >= off / 2) return gap;
        return gaps.back().first;
    }

    MeshP all_;
    std::vector<std::size_t> groups_;
    std::vector<std::int32_t> owner_;
    std::vector<double> normals_;
    std::optional<cadeng::RayScene> scene_;
    std::vector<double> rooms_;
    /// How near, mm, a solid of its own piece lies against one of that piece, by the piece.
    std::vector<double> reach_;
};

/// The solids each assessed beside the others, printed as its own of `as`, side by side on the job's threads.
std::vector<Printability> each_assessed(const std::vector<MeshP>& meshes, const std::vector<MeshP>& laid, const std::vector<std::size_t>& groups, const std::vector<PrintedAs>& as) {
    const Besides beside(meshes, groups);
    std::vector<Printability> each(meshes.size());
    tbb::parallel_for(std::size_t(0), meshes.size(), [&](std::size_t i) {
        const auto against = beside.of(i);
        each[i] = assess_printability(meshes[i], against ? &*against : nullptr, laid[i], as[i]);
        each[i].room = beside.room(i);
    });
    return each;
}

/// The inlays of one piece (`of`, by their places) whose pockets are cut wider than they are, said once: none has room to be pressed into, printed with what is round it.
Json say_room(const std::vector<std::size_t>& of, const std::vector<Printability>& each, const std::vector<MeshP>& meshes, const std::vector<std::string>& labels) {
    double room = 0;
    Vec3 min = lowest(), max = highest();
    std::vector<std::string> names;
    for (const std::size_t i : of) {
        room = std::fmax(room, round2(each[i].room));
        for (std::size_t t = 0; t < meshes[i]->count; ++t) grow_box(min, max, meshes[i]->tris.data(), t);
        std::string name = i < labels.size() && !labels[i].empty() ? labels[i] : dominant_color(*meshes[i]) ? "in " + hex_of(dominant_color(*meshes[i])) : "";
        if (!name.empty() && std::find(names.begin(), names.end(), name) == names.end()) names.push_back(std::move(name));
    }
    std::string named;
    for (std::size_t i = 0; i < names.size() && i < 3; ++i) named += (i ? ", " : "") + names[i];
    if (names.size() > 3) named += " and " + std::to_string(names.size() - 3) + " more";
    const Vec3 at = rounded({(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2});
    const std::string where = point_at(at);
    const bool one = of.size() == 1;
    return with(diagnostic("inlay-gap", "printing", "info",
                           std::string("the pocket") + (one ? " of its inlay" : "s of its " + std::to_string(of.size()) + " inlays") + (named.empty() ? "" : " (" + named + ")") + (one ? " leaves a " : " leave a ") + number_text(room) + " mm gap round " + (one ? "it " : "them ") + where +
                               " — a piece and its inlays print in one go, so an inlay needs no room, and the gap only shows as a line and leaves slivers too thin to print where it pinches: cut the pocket with the inlay itself"),
                Json::Object{{"gap", room}}, where, at, "gap", "more");
}

/// A diagnostic of a piece's own, named for it where it has a name.
Json about(const Json& d, const std::string& name) {
    if (name.empty()) return d;
    Json a = d;
    a.set("about", name);
    return a;
}

/// Whether a diagnostic is a solid's own, not of how the whole it is printed in stands, which is said of that whole.
bool own(const Json& d) {
    const std::string& code = d["code"].string();
    return code != "overhang" && code != "no-base" && code != "letters-on-bed";
}

}  // namespace

Printability assess_pieces(const std::vector<std::pair<std::string, MeshP>>& pieces, const std::optional<std::vector<MeshP>>& laid, const std::vector<std::size_t>& in, const std::vector<std::string>& labels, const PrintedAs& as) {
    std::vector<MeshP> meshes;
    meshes.reserve(pieces.size());
    for (const auto& p : pieces) meshes.push_back(p.second);
    std::vector<MeshP> lay(pieces.size());
    if (laid)
        for (std::size_t i = 0; i < pieces.size() && i < laid->size(); ++i) lay[i] = (*laid)[i];
    const auto each = each_assessed(meshes, lay, in, std::vector<PrintedAs>(meshes.size(), as));
    double total = 0;
    for (const auto& p : pieces) total += area_of(*p.second);
    double overhang = 0;
    for (const Printability& p : each) overhang = overhang + p.overhangArea;
    double lowest_z = INF;
    for (const Printability& p : each)
        if (p.base) lowest_z = std::fmin(lowest_z, p.base->second);
    std::optional<std::pair<double, double>> base;
    double base_area = 0;
    bool any = false;
    for (const Printability& p : each)
        if (p.base && std::fabs(p.base->second - lowest_z) < 1e-3) {
            base_area = base_area + p.base->first;
            any = true;
        }
    if (any) base = std::pair{base_area, lowest_z};
    const Printability* thinnest = nullptr;
    for (const Printability& p : each)
        if (p.minWall && (!thinnest || *p.minWall < *thinnest->minWall)) thinnest = &p;
    Printability out;
    out.manifold = true;
    for (const Printability& p : each) {
        out.manifold = out.manifold && p.manifold;
        out.openEdges = out.openEdges + p.openEdges;
        out.nonManifoldEdges = out.nonManifoldEdges + p.nonManifoldEdges;
    }
    out.overhangArea = overhang;
    out.overhangFraction = total != 0 && !std::isnan(total) ? overhang / total : 0;
    out.base = base;
    if (thinnest) {
        out.minWall = thinnest->minWall;
        out.minWallAt = thinnest->minWallAt;
    }
    // Before what else is wrong with the piece, which is of its pockets too.
    for (std::size_t first = 0; first < each.size(); ++first) {
        std::vector<std::size_t> loose;
        for (std::size_t i = first; in[first] == first && i < each.size(); ++i)
            if (in[i] == first && each[i].room > 0) loose.push_back(i);
        if (!loose.empty()) out.diagnostics.push_back(about(say_room(loose, each, meshes, labels), pieces[first].first));
    }
    // A Text's letters are said once of a piece, however many solids their glyphs are.
    for (std::size_t i = 0; i < each.size(); ++i)
        for (const Json& d : each[i].diagnostics)
            if (own(d) && d["code"].string() != "small-letters") out.diagnostics.push_back(about(d, pieces[i].first));
    for (std::size_t first = 0; first < each.size(); ++first) {
        std::vector<SmallStroke> strokes;
        for (std::size_t i = first; in[first] == first && i < each.size(); ++i)
            if (in[i] == first)
                for (const SmallStroke& s : each[i].strokes) keep_stroke(strokes, s);
        std::vector<Json> letters;
        say_strokes(strokes, letters);
        for (const Json& d : letters) out.diagnostics.push_back(about(d, pieces[first].first));
    }
    for (Json& d : standing(out, laid.has_value(), as)) out.diagnostics.push_back(std::move(d));
    // What a piece stands on is of all the solids printed in it: a tag's letters in a color of their own are solids of their own.
    for (std::size_t first = 0; first < each.size(); ++first) {
        if (in[first] != first) continue;
        double z = INF;
        for (std::size_t i = first; i < each.size(); ++i)
            if (in[i] == first && each[i].base) z = std::fmin(z, each[i].base->second);
        LetteredBase lettered;
        double under = 0;
        for (std::size_t i = first; i < each.size(); ++i) {
            if (in[i] != first) continue;
            const Printability& p = each[i];
            lettered.only = lettered.only && p.lettered.only;
            if (!p.base || std::fabs(p.base->second - z) >= 1e-3) continue;
            under = under + p.base->first;
            lettered.area = lettered.area + p.lettered.area;
            if (!p.lettered.of) continue;
            if (!lettered.of) lettered.of = p.lettered.of;
            for (std::size_t k = 0; k < 3; ++k) {
                lettered.min[k] = std::fmin(lettered.min[k], p.lettered.min[k]);
                lettered.max[k] = std::fmax(lettered.max[k], p.lettered.max[k]);
            }
        }
        say_lettered(lettered, under, laid.has_value(), out.diagnostics);
    }
    return out;
}

Json piece_faults_of(const std::vector<Printed>& pieces) {
    // Solid by solid: joined, a one-piece part's flush color seams would read as edges three faces share and as gaps between curves cut apart.
    std::vector<MeshP> meshes;
    std::vector<std::size_t> groups;
    std::vector<PrintedAs> as;
    for (std::size_t p = 0; p < pieces.size(); ++p)
        for (const MeshP& m : pieces[p].solids) {
            meshes.push_back(m);
            groups.push_back(p);
            as.push_back(pieces[p].as);
        }
    const auto each = each_assessed(meshes, std::vector<MeshP>(meshes.size()), groups, as);
    Json out = Json::array();
    std::size_t at = 0;
    for (std::size_t i = 0; i < pieces.size(); ++i) {
        const std::size_t n = pieces[i].solids.size();
        bool manifold = true;
        double openEdges = 0, nonManifoldEdges = 0;
        std::optional<double> minWall;
        std::optional<Vec3> minWallAt;
        std::vector<SmallStroke> strokes;
        Json diagnostics = Json::array();
        for (std::size_t k = 0; k < n; ++k) {
            const Printability& p = each[at + k];
            manifold = manifold && p.manifold;
            openEdges += p.openEdges;
            nonManifoldEdges += p.nonManifoldEdges;
            if (p.minWall && (!minWall || *p.minWall < *minWall)) {
                minWall = p.minWall;
                minWallAt = p.minWallAt;
            }
            for (const Json& d : p.diagnostics)
                if (own(d) && d["code"].string() != "small-letters") diagnostics.push(about(d, pieces[i].name));
            for (const SmallStroke& s : p.strokes) keep_stroke(strokes, s);
        }
        at += n;
        std::vector<Json> strokeDiags;
        say_strokes(strokes, strokeDiags);
        for (const Json& d : strokeDiags) diagnostics.push(about(d, pieces[i].name));
        if (!(!manifold || (minWall && round2(*minWall) < std::fmax(PrintWall::advice, pieces[i].as.layer)) || !strokes.empty())) continue;
        out.push(Json::Object{{"name", pieces[i].name},
                              {"manifold", manifold},
                              {"openEdges", openEdges ? Json(openEdges) : Json()},
                              {"nonManifoldEdges", nonManifoldEdges ? Json(nonManifoldEdges) : Json()},
                              {"minWall", minWall ? Json(*minWall) : Json(nullptr)},
                              {"minWallAt", minWallAt ? xyz(*minWallAt) : Json()},
                              {"diagnostics", std::move(diagnostics)}});
    }
    return out;
}

}  // namespace cad
