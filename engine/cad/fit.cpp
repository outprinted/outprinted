#include "fit.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <map>
#include <span>
#include <tuple>

#include "compute/bvh.hpp"
#include "measure.hpp"
#include "pictures.hpp"

namespace cad {

namespace {

/// The longest an edge of the printed surface is left within reach of a bought part, mm: a triangle's middle is then within
/// 0.3 mm of all of it.
constexpr double FINE = 0.5;

/// How many triangles cutting may add in all: past them, a case a phone lies in all over, cut to FINE, made 26 times the
/// triangles it was drawn in, and its map took the viewport as long to fetch and draw; at 60000, the top of a barrel a wire ran
/// through was left too coarse for the wire to be found in it.
constexpr std::size_t ADDED = 150000;

using P = std::array<double, 3>;

/**
 * How long the edge from `a` to `b` is where it is near enough a bought
 * part that a triangle it is the longest edge of may come within CLOSE of
 * one, no point of a triangle lying further from the middle of its longest
 * edge than √3/2 of that edge; 0 where it is not. A triangle within CLOSE
 * of one has its longest edge near it, and the two triangles of an edge ask
 * it alike, so they are cut alike and the surface stays closed.
 */
double near_length(const double* a, const double* b, const Bvh& bought) {
    const double dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
    const double sq = dx * dx + dy * dy + dz * dz;
    return bought.near({(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2}, std::sqrt(sq * 0.75) + CLOSE) ? std::sqrt(sq) : 0;
}

/// `tris` with each edge `marks` names (1 from a to b, 2 from b to c, 4 from c to a) cut at its middle, a triangle into two,
/// three or four that keep its winding; those made now are `open`, to be asked again, and of the rest those `near` stay so.
void cut(std::vector<double>& tris, std::vector<std::uint8_t>& open, const std::vector<std::uint8_t>& marks, const std::vector<std::uint8_t>& near) {
    std::vector<double> out;
    std::vector<std::uint8_t> made;
    out.reserve(tris.size() * 2);
    made.reserve(marks.size() * 2);
    const auto mid = [](const P& a, const P& b) { return P{f32((a[0] + b[0]) / 2), f32((a[1] + b[1]) / 2), f32((a[2] + b[2]) / 2)}; };
    const auto apart = [](const P& a, const P& b) { return (a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]); };
    for (std::size_t t = 0; t < marks.size(); ++t) {
        const double* p = tris.data() + t * 9;
        const P a{p[0], p[1], p[2]}, b{p[3], p[4], p[5]}, c{p[6], p[7], p[8]};
        const std::uint8_t m = marks[t];
        const auto put = [&](const P& x, const P& y, const P& z) {
            out.insert(out.end(), {x[0], x[1], x[2], y[0], y[1], y[2], z[0], z[1], z[2]});
            made.push_back(m != 0 || near[t]);
        };
        // Where two edges are cut, what is left beside the corner between them is cut on its shorter diagonal.
        switch (m) {
            case 0: put(a, b, c); break;
            case 1: {
                const P ab = mid(a, b);
                put(a, ab, c), put(ab, b, c);
                break;
            }
            case 2: {
                const P bc = mid(b, c);
                put(a, b, bc), put(a, bc, c);
                break;
            }
            case 4: {
                const P ca = mid(c, a);
                put(a, b, ca), put(ca, b, c);
                break;
            }
            case 3: {
                const P ab = mid(a, b), bc = mid(b, c);
                put(ab, b, bc);
                if (apart(a, bc) <= apart(ab, c)) put(a, ab, bc), put(a, bc, c);
                else put(a, ab, c), put(ab, bc, c);
                break;
            }
            case 6: {
                const P bc = mid(b, c), ca = mid(c, a);
                put(ca, bc, c);
                if (apart(a, bc) <= apart(b, ca)) put(a, b, bc), put(a, bc, ca);
                else put(a, b, ca), put(b, bc, ca);
                break;
            }
            case 5: {
                const P ab = mid(a, b), ca = mid(c, a);
                put(a, ab, ca);
                if (apart(ab, c) <= apart(b, ca)) put(ab, b, c), put(ab, c, ca);
                else put(ab, b, ca), put(b, c, ca);
                break;
            }
            default: {
                const P ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
                put(a, ab, ca), put(ab, b, bc), put(ca, bc, c), put(ab, bc, ca);
            }
        }
    }
    tris = std::move(out);
    open = std::move(made);
}

/**
 * The printed surfaces cut round after round until no edge within reach of
 * a bought part is longer than FINE, or as near that as ADDED triangles more
 * allow, and EDGE_LIMIT in all, so their pictures keep their lines: a round
 * that would make more is not cut. Each round cuts those edges longer than
 * half the longest, so the surfaces near the bought parts are cut down
 * evenly: the two triangles of a plate a screw runs through first, however
 * many a case a phone lies in has.
 */
void refine(const std::vector<std::vector<double>*>& surfaces, const Bvh& bought) {
    std::vector<std::vector<std::uint8_t>> open(surfaces.size()), marks(surfaces.size()), near(surfaces.size());
    std::vector<std::vector<std::array<double, 3>>> lengths(surfaces.size());
    for (std::size_t i = 0; i < surfaces.size(); ++i) open[i].assign(surfaces[i]->size() / 9, 1);
    std::size_t added = 0;
    for (;;) {
        double longest = 0;
        for (std::size_t i = 0; i < surfaces.size(); ++i) {
            const std::vector<double>& tris = *surfaces[i];
            const std::size_t n = tris.size() / 9;
            lengths[i].assign(n, {0, 0, 0});
            near[i].assign(n, 0);
            tbb::parallel_for(std::size_t(0), n, [&](std::size_t t) {
                if (!open[i][t]) return;
                const double* p = tris.data() + t * 9;
                lengths[i][t] = {near_length(p, p + 3, bought), near_length(p + 3, p + 6, bought), near_length(p + 6, p, bought)};
                near[i][t] = lengths[i][t][0] > 0 || lengths[i][t][1] > 0 || lengths[i][t][2] > 0;
            });
            for (const auto& l : lengths[i]) longest = std::max({longest, l[0], l[1], l[2]});
        }
        const double over = std::max(FINE, longest / 2);
        std::size_t now = 0, more = 0;
        for (std::size_t i = 0; i < surfaces.size(); ++i) {
            const std::size_t n = lengths[i].size();
            marks[i].assign(n, 0);
            for (std::size_t t = 0; t < n; ++t) {
                const auto& l = lengths[i][t];
                marks[i][t] = static_cast<std::uint8_t>((l[0] > over ? 1 : 0) | (l[1] > over ? 2 : 0) | (l[2] > over ? 4 : 0));
                more += static_cast<std::size_t>(std::popcount(marks[i][t]));
            }
            now += n;
        }
        if (!more || now + more > EDGE_LIMIT || added + more > ADDED) return;
        added += more;
        for (std::size_t i = 0; i < surfaces.size(); ++i) cut(*surfaces[i], open[i], marks[i], near[i]);
    }
}

/// A box round a mesh's triangles.
std::pair<Vec3, Vec3> box_of(std::span<const double> tris) {
    Vec3 lo = lowest(), hi = highest();
    for (std::size_t t = 0; t < tris.size() / 9; ++t) grow_box(lo, hi, tris.data(), t);
    return {lo, hi};
}

/// A bought object as the fit asks of it: its tree, its box, and the place of the bought piece it is of.
struct Part {
    std::size_t object, piece;
    MeshP mesh;
    Bvh tree;
    Vec3 min, max;
};

/// A printed object as the fit asks of it: what of it is judged (`shown`, the whole of it but where a box says less), its tree,
/// and its whole one's for what lies inside it; that cut finely (`fine`), and its box.
struct Surface {
    std::size_t object, piece;
    MeshP whole, shown;
    Bvh tree;
    std::optional<Bvh> whole_tree;
    std::vector<double> fine;
    Vec3 min, max;
    const Bvh& solid() const { return whole_tree ? *whole_tree : tree; }
};

/// How deep a printed surface goes into a bought object at most, and where.
struct Deep {
    double depth = 0;
    Vec3 at{};
};

bool boxes_meet(const Vec3& amin, const Vec3& amax, const Vec3& bmin, const Vec3& bmax) {
    for (int k = 0; k < 3; ++k)
        if (amax[k] < bmin[k] || bmax[k] < amin[k]) return false;
    return true;
}

/// How many steps along each edge `deeper` samples a triangle in.
constexpr int STEPS = 8;

/**
 * The deepest the surface `tris` goes into `part`, from `found`, the
 * deepest of its triangles' middles and corners: the triangles within FINE
 * of it sampled finely. Sampled at those points alone, a plate a 3 mm screw
 * ran through was said to go 1.31 mm into it, its deepest point lying
 * between them.
 */
Deep deeper(std::span<const double> tris, const Deep& found, const Bvh& part) {
    Deep most = found;
    const Vec3 lo{found.at[0] - FINE, found.at[1] - FINE, found.at[2] - FINE}, hi{found.at[0] + FINE, found.at[1] + FINE, found.at[2] + FINE};
    for (std::size_t t = 0; t < tris.size() / 9; ++t) {
        Vec3 tlo = lowest(), thi = highest();
        grow_box(tlo, thi, tris.data(), t);
        if (!boxes_meet(tlo, thi, lo, hi)) continue;
        const double* c = tris.data() + t * 9;
        for (int i = 0; i <= STEPS; ++i)
            for (int j = 0; i + j <= STEPS; ++j) {
                const double u = static_cast<double>(i) / STEPS, v = static_cast<double>(j) / STEPS, w = 1 - u - v;
                const Vec3 p{w * c[0] + u * c[3] + v * c[6], w * c[1] + u * c[4] + v * c[7], w * c[2] + u * c[5] + v * c[8]};
                if (!inside(p, part)) continue;
                if (const double d = part.closest(p)->distance; d > most.depth) most = {d, p};
            }
    }
    return most;
}

}  // namespace

Fit fit_of(const std::vector<Named>& pieces, const std::vector<MeshP>& objects, const Value& chords, const std::optional<std::pair<Vec3, Vec3>>& box) {
    Fit fit;
    fit.colored.assign(objects.size(), nullptr);
    const auto object_of = [&](double place) -> MeshP {
        const auto i = static_cast<std::size_t>(place);
        return i < objects.size() && objects[i] && objects[i]->count ? objects[i] : nullptr;
    };
    const auto chord_of = [&](std::size_t i) { return chords.is_array() && i < chords.size() && chords[i].is_number() ? chords[i].number() : 0.0; };
    std::vector<Part> parts;
    std::vector<Surface> surfaces;
    for (std::size_t p = 0; p < pieces.size(); ++p)
        for (const double place : pieces[p].statements) {
            const MeshP m = object_of(place);
            if (!m) continue;
            const auto object = static_cast<std::size_t>(place);
            if (pieces[p].bought) {
                parts.push_back({object, p, m, {}, {}, {}});
                continue;
            }
            const MeshP shown = box ? crop(*m, box->first, box->second) : m;
            if (shown->count) surfaces.push_back({object, p, m, shown, {}, std::nullopt, {}, {}, {}});
        }
    if (parts.empty() || surfaces.empty()) return fit;
    tbb::parallel_for(std::size_t(0), parts.size(), [&](std::size_t ki) {
        Part& k = parts[ki];
        k.tree = Bvh(std::span<const double>(k.mesh->tris.data(), k.mesh->count * 9));
        std::tie(k.min, k.max) = box_of(k.mesh->tris);
    });
    std::vector<MeshP> bought;
    for (const Part& k : parts) bought.push_back(k.mesh);
    const MeshP all = concat(bought);
    const Bvh hardware(std::span<const double>(all->tris.data(), all->count * 9));
    tbb::parallel_for(std::size_t(0), surfaces.size(), [&](std::size_t si) {
        Surface& s = surfaces[si];
        s.tree = Bvh(std::span<const double>(s.shown->tris.data(), s.shown->count * 9));
        if (box) s.whole_tree.emplace(std::span<const double>(s.whole->tris.data(), s.whole->count * 9));
        s.fine.assign(s.shown->tris.begin(), s.shown->tris.begin() + static_cast<std::ptrdiff_t>(s.shown->count * 9));
        std::tie(s.min, s.max) = box_of(s.shown->tris);
    });
    std::vector<std::vector<double>*> cuts;
    for (Surface& s : surfaces) cuts.push_back(&s.fine);
    refine(cuts, hardware);

    // How deep each surface goes into each bought object, judged at each triangle's middle and corners (a corner pressed into a
    // part goes deepest there), then finely about the deepest of them.
    struct Search {
        std::size_t surface, part;
        Deep most;
    };
    std::vector<Search> searches;
    const Color red = color_of("#ef4444"), amber = color_of("#f59e0b"), green = color_of("#22c55e"), blue = color_of("#3b82f6");
    for (std::size_t si = 0; si < surfaces.size(); ++si) {
        Surface& s = surfaces[si];
        const std::size_t n = s.fine.size() / 9;
        const double* tris = s.fine.data();
        std::vector<double> middle_deep(n, 0), depth(n);
        std::vector<Vec3> where(n);
        for (std::size_t ki = 0; ki < parts.size(); ++ki) {
            const Part& k = parts[ki];
            if (!boxes_meet(s.min, s.max, k.min, k.max)) continue;
            std::fill(depth.begin(), depth.end(), 0.0);
            tbb::parallel_for(std::size_t(0), n, [&](std::size_t t) {
                Vec3 lo = lowest(), hi = highest();
                grow_box(lo, hi, tris, t);
                if (!boxes_meet(lo, hi, k.min, k.max)) return;
                const double* c = tris + t * 9;
                const std::array<Vec3, 4> points{Vec3{(c[0] + c[3] + c[6]) / 3, (c[1] + c[4] + c[7]) / 3, (c[2] + c[5] + c[8]) / 3}, Vec3{c[0], c[1], c[2]}, Vec3{c[3], c[4], c[5]}, Vec3{c[6], c[7], c[8]}};
                for (std::size_t i = 0; i < points.size(); ++i) {
                    if (!inside(points[i], k.tree)) continue;
                    const double d = k.tree.closest(points[i])->distance;
                    if (i == 0) middle_deep[t] = std::fmax(middle_deep[t], d);
                    if (d > depth[t]) depth[t] = d, where[t] = points[i];
                }
            });
            Search search{si, ki, {}};
            for (std::size_t t = 0; t < n; ++t)
                if (depth[t] > search.most.depth) search.most = {depth[t], where[t]};
            if (search.most.depth > 0) searches.push_back(search);
        }
        // Each triangle by the gap at its middle: how deep it goes into the bought part it is deepest in, or how far it is from
        // the nearest of them.
        std::vector<double> gap(n);
        tbb::parallel_for(std::size_t(0), n, [&](std::size_t t) {
            const double* c = tris + t * 9;
            const Point3 m{(c[0] + c[3] + c[6]) / 3, (c[1] + c[4] + c[7]) / 3, (c[2] + c[5] + c[8]) / 3};
            gap[t] = middle_deep[t] > 0 ? -middle_deep[t] : hardware.near(m, CLOSE) ? hardware.closest(m)->distance : INF;
        });
        MeshData colored;
        colored.count = n;
        colored.tris = std::move(s.fine);
        colored.colors.resize(n);
        for (std::size_t t = 0; t < n; ++t) {
            const double area = tri_area(colored.tris.data(), t);
            if (gap[t] < -INTO) colored.colors[t] = red, fit.interfering += area;
            else if (gap[t] <= TOUCH) colored.colors[t] = amber, fit.touching += area;
            else if (gap[t] <= CLOSE) colored.colors[t] = green, fit.close += area;
            else colored.colors[t] = blue, fit.clear += area;
        }
        fit.colored[s.object] = make(std::move(colored));
    }
    tbb::parallel_for(std::size_t(0), searches.size(), [&](std::size_t i) {
        Search& at = searches[i];
        const Mesh& cut = *fit.colored[surfaces[at.surface].object];
        at.most = deeper(std::span<const double>(cut.tris.data(), cut.count * 9), at.most, parts[at.part].tree);
    });
    std::map<std::pair<std::size_t, std::size_t>, Deep> deep;
    for (const Search& search : searches) deep[{search.surface, search.part}] = search.most;

    // Each printed piece and bought part within reach of each other at their tightest: the deepest the piece goes into the part
    // past what their faceting makes; else, where the part lies wholly inside the piece's plastic, how far under its surface;
    // else how far apart they are, exactly.
    std::map<std::pair<std::size_t, std::size_t>, std::vector<std::pair<std::size_t, std::size_t>>> reach;
    for (std::size_t si = 0; si < surfaces.size(); ++si)
        for (std::size_t ki = 0; ki < parts.size(); ++ki)
            if (aabb_distance(surfaces[si].min.data(), surfaces[si].max.data(), parts[ki].min.data(), parts[ki].max.data()) <= CLOSE)
                reach[{surfaces[si].piece, parts[ki].piece}].emplace_back(si, ki);
    const std::vector<std::pair<std::pair<std::size_t, std::size_t>, std::vector<std::pair<std::size_t, std::size_t>>>> within(reach.begin(), reach.end());
    std::vector<std::optional<Tightest>> found(within.size());
    tbb::parallel_for(std::size_t(0), within.size(), [&](std::size_t i) {
        const auto& [named, objects] = within[i];
        Deep most;
        double allowed = INTO;
        for (const auto& [si, ki] : objects)
            if (const auto it = deep.find({si, ki}); it != deep.end() && it->second.depth > most.depth) {
                most = it->second;
                allowed = INTO + chord_of(surfaces[si].object) + chord_of(parts[ki].object);
            }
        if (most.depth > allowed) {
            found[i] = Tightest{named.first, named.second, -most.depth, most.at};
            return;
        }
        // How near they come, exactly where it is within reach and does not touch: past that how far is never said.
        std::optional<Closest> nearest;
        for (const auto& [si, ki] : objects)
            if (const auto c = surfaces[si].tree.closest_to(parts[ki].tree, 0.005, 0.02, TOUCH, CLOSE); c && (!nearest || c->distance < nearest->distance)) nearest = c;
        if (nearest && nearest->distance <= TOUCH) {
            found[i] = Tightest{named.first, named.second, nearest->distance, most.depth > 0 ? most.at : nearest->point};
            return;
        }
        // A part no surface of the piece goes into, and none comes near enough to touch, is either clear of it or buried in it.
        // One that touches sits in a slot it fits as often as it is buried flush, and where its corner lies is then a guess.
        for (const auto& [si, ki] : objects) {
            const Part& k = parts[ki];
            if (!inside({k.mesh->tris[0], k.mesh->tris[1], k.mesh->tris[2]}, surfaces[si].solid())) continue;
            const double under = nearest ? nearest->distance : surfaces[si].tree.closest_to(k.tree)->distance;
            found[i] = Tightest{named.first, named.second, -under, {(k.min[0] + k.max[0]) / 2, (k.min[1] + k.max[1]) / 2, (k.min[2] + k.max[2]) / 2}, true};
            return;
        }
        if (nearest) found[i] = Tightest{named.first, named.second, nearest->distance, nearest->point};
    });
    for (const auto& t : found)
        if (t) fit.tightest.push_back(*t);
    if (fit.tightest.empty()) {
        // Nothing within reach: the nearest two, by their objects nearest first, which ends where the next is further than the nearest yet.
        std::vector<std::tuple<double, std::size_t, std::size_t>> pairs;
        for (std::size_t si = 0; si < surfaces.size(); ++si)
            for (std::size_t ki = 0; ki < parts.size(); ++ki)
                pairs.emplace_back(aabb_distance(surfaces[si].min.data(), surfaces[si].max.data(), parts[ki].min.data(), parts[ki].max.data()), si, ki);
        std::sort(pairs.begin(), pairs.end());
        std::optional<Tightest> best;
        for (const auto& [reach, si, ki] : pairs) {
            if (best && reach >= best->gap) break;
            const auto c = surfaces[si].tree.closest_to(parts[ki].tree);
            if (c && (!best || c->distance < best->gap)) best = Tightest{surfaces[si].piece, parts[ki].piece, c->distance, c->point};
        }
        if (best) fit.tightest.push_back(*best);
    }
    std::stable_sort(fit.tightest.begin(), fit.tightest.end(), [](const Tightest& x, const Tightest& y) { return x.buried != y.buried ? x.buried : x.gap < y.gap; });
    return fit;
}

Out::Object fit_stats(const Fit& fit, const std::vector<Named>& pieces) {
    // Plus 0, so what rounds to nothing below it is said as 0.
    const auto at = [](const Vec3& v) { return xyz<Out>({round1(v[0]) + 0.0, round1(v[1]) + 0.0, round1(v[2]) + 0.0}); };
    Out::Array pairs;
    for (const Tightest& t : fit.tightest) {
        Out::Object pair{{"printed", pieces[t.printed].name}, {"bought", pieces[t.bought].name}, {"gap", round2(t.gap) + 0.0}, {"at", at(t.at)}};
        if (t.buried) pair.emplace_back("buried", true);
        pairs.emplace_back(std::move(pair));
    }
    return {
        {"pairs", std::move(pairs)},
        {"interferingAreaMm2", round1(fit.interfering)},
        {"touchingAreaMm2", round1(fit.touching)},
        {"closeFitAreaMm2", round1(fit.close)},
        {"clearAreaMm2", round1(fit.clear)},
    };
}

}  // namespace cad
