#include "solids.hpp"

#include "core/mesh.hpp"
#include "measure.hpp"

#include <manifold/manifold.h>
#include <oneapi/tbb/parallel_for.h>
#include <oneapi/tbb/parallel_invoke.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <string>
#include <numeric>
#include <optional>
#include <stdexcept>
#include <tuple>
#include <utility>
#include <vector>

namespace cad {

using namespace cadeng;
namespace {

using manifold::Manifold;
using manifold::MeshGL;
using cadeng::Out;
using cadeng::Value;

/**
 * A piece as a solid: its triangles as
 * they come, float32 corners, welded by Manifold's merge; none where it is
 * not a closed solid. `original` numbers it among the job's solids: the
 * order of a boolean's triangles follows its solids' numbers (Manifold's
 * GetMeshGL sorts them so), which are given in the order a job's pairs
 * first name them, whichever thread makes each, so the same pairs answer
 * the same each time. `traced`, each triangle is a face of its own, by
 * its number, which a boolean's triangles keep as the one each was cut from
 * (MeshGL faceID); it keeps Manifold from joining them where they are flat.
 */
std::optional<Manifold> solid_of(std::span<const float> corners, std::uint32_t original, bool traced = false) {
    MeshGL mesh;
    mesh.numProp = 3;
    mesh.vertProperties.assign(corners.begin(), corners.end());
    mesh.triVerts.resize(mesh.vertProperties.size() / 3);
    std::iota(mesh.triVerts.begin(), mesh.triVerts.end(), 0U);
    mesh.runOriginalID = {original};
    if (traced) {
        mesh.faceID.resize(mesh.triVerts.size() / 3);
        std::iota(mesh.faceID.begin(), mesh.faceID.end(), 0U);
    }
    mesh.Merge();
    Manifold solid(mesh);
    if (solid.Status() != Manifold::Error::NoError) return std::nullopt;
    return solid;
}

std::optional<Manifold> solid_of(const Mesh& m, std::uint32_t original, bool traced = false) {
    std::vector<float> corners(m.count * 9);
    for (std::size_t i = 0; i < corners.size(); ++i) corners[i] = static_cast<float>(m.tris[i]);
    return solid_of(corners, original, traced);
}

/** A solid's volume-weighted center, to 0.1 mm, from the tetrahedra its triangles make with the origin, its corners float32. */
Vec3 center_of(const Manifold& m) {
    const MeshGL g = m.GetMeshGL();
    const auto& T = g.triVerts;
    const auto P = [&](std::size_t i) -> double { return g.vertProperties[i]; };
    const std::size_t n = g.numProp;
    double V = 0;
    double c[3] = {0, 0, 0};
    for (std::size_t t = 0; t < T.size(); t += 3) {
        const std::size_t p = T[t] * n, q = T[t + 1] * n, r = T[t + 2] * n;
        const double w = (P(p) * (P(q + 1) * P(r + 2) - P(q + 2) * P(r + 1)) - P(p + 1) * (P(q) * P(r + 2) - P(q + 2) * P(r)) + P(p + 2) * (P(q) * P(r + 1) - P(q + 1) * P(r))) / 6;
        V += w;
        for (std::size_t k = 0; k < 3; ++k) c[k] += (w * (P(p + k) + P(q + k) + P(r + k))) / 4;
    }
    const double by = V == 0 || std::isnan(V) ? 1 : V;
    return {round1(c[0] / by), round1(c[1] / by), round1(c[2] / by)};
}

/** Solids' volume-weighted center together, `volume` being theirs, to 0.1 mm. */
Vec3 middle_of(const std::vector<const Manifold*>& ms, double volume) {
    std::vector<std::pair<double, Vec3>> centers;
    for (const Manifold* m : ms) centers.emplace_back(m->Volume(), center_of(*m));
    Vec3 out{};
    for (std::size_t k = 0; k < 3; ++k) {
        double c = 0;
        for (const auto& [v, at] : centers) c = c + v * at[k];
        out[k] = round1(c / volume);
    }
    return out;
}

/** What two solids share: how much, and the volume-weighted center of it, to 0.1 mm. */
struct Share {
    double volume;
    Vec3 at;
};

/**
 * What two solids share past `floor` mm³, `chord` the finer of their cuts
 * (0 where none), or none: where they are cut from exact faces, each piece
 * of what they share thinner on average than the chord is their triangles
 * crossing along a face they share, and left out.
 */
std::optional<Share> shared(const Manifold& a, const Manifold& b, double chord, double floor) {
    const Manifold x = a ^ b;
    std::vector<Manifold> parts;
    if (chord > 0 && x.Volume() > floor) parts = x.Decompose();
    std::vector<const Manifold*> kept;
    if (chord > 0) {
        for (const Manifold& p : parts)
            if ((2 * p.Volume()) / p.SurfaceArea() > chord) kept.push_back(&p);
    } else {
        kept.push_back(&x);
    }
    double volume = 0;
    for (const Manifold* p : kept) volume = volume + p->Volume();
    if (volume <= floor) return std::nullopt;
    return Share{volume, kept.size() == 1 ? center_of(*kept[0]) : middle_of(kept, volume)};
}

/** A solid's connected pieces over `floor` mm³, largest first, those of a volume in their order. */
std::vector<SolidRegion> regions_of(const Manifold& m, double floor) {
    const std::vector<Manifold> pieces = m.Decompose();
    std::vector<std::optional<SolidRegion>> found(pieces.size());
    tbb::parallel_for(std::size_t(0), pieces.size(), [&](std::size_t k) {
        const double volume = pieces[k].Volume();
        if (volume > floor) {
            const manifold::Box b = pieces[k].BoundingBox();
            found[k] = SolidRegion{volume, {b.min.x, b.min.y, b.min.z}, {b.max.x, b.max.y, b.max.z}, center_of(pieces[k])};
        }
    });
    std::vector<SolidRegion> kept;
    for (auto& r : found)
        if (r) kept.push_back(*r);
    std::stable_sort(kept.begin(), kept.end(), [](const SolidRegion& x, const SolidRegion& y) { return larger_first(x.volume, y.volume); });
    return kept;
}

/** Two meshes by their places, and the finer of their cuts, 0 where none says. */
struct Pair {
    std::size_t a, b;
    double chord;
};

/**
 * What each list's pairs of `meshes` (float32 corners; empty where no pair
 * names it) share past `floor` mm³. Each mesh is numbered among the solids
 * as a pair first names it, in the lists' order; the lists are read `most`
 * at a time, in their order, while the
 * solids they make first stay under MOST_TRIANGLES between them, a solid
 * made with the first that has its mesh and let go after the last, so a
 * mechanism's positions are not all held at once.
 */
std::vector<std::vector<std::optional<Share>>> shares_of(const std::vector<std::vector<float>>& meshes, const std::vector<std::vector<Pair>>& lists, double floor, std::size_t most, cadeng::Job* job) {
    const std::size_t count = meshes.size();
    constexpr std::size_t NONE = std::numeric_limits<std::size_t>::max();
    std::vector<std::size_t> rank(count, NONE), last(count, 0);
    std::uint32_t ranked = 0;
    for (std::size_t l = 0; l < lists.size(); ++l)
        for (const Pair& p : lists[l])
            for (const std::size_t m : {p.a, p.b}) {
                if (rank[m] == NONE) rank[m] = ranked++;
                last[m] = l;
            }
    const std::uint32_t first = ranked ? Manifold::ReserveIDs(ranked) : 0;
    std::vector<std::optional<Manifold>> solids(count);
    std::vector<bool> made(count, false);
    std::vector<std::vector<std::optional<Share>>> out;
    constexpr std::size_t MOST_TRIANGLES = 2'000'000;
    most = std::max<std::size_t>(1, most);
    for (std::size_t from = 0; from < lists.size();) {
        if (job && job->stopped()) throw std::runtime_error("stopped");
        std::vector<std::size_t> fresh;
        std::size_t to = from, triangles = 0;
        while (to < lists.size() && to - from < most && (to == from || triangles < MOST_TRIANGLES)) {
            for (const Pair& p : lists[to])
                for (const std::size_t m : {p.a, p.b})
                    if (!made[m]) {
                        made[m] = true;
                        fresh.push_back(m);
                        triangles += meshes[m].size() / 9;
                    }
            ++to;
        }
        tbb::parallel_for(std::size_t(0), fresh.size(), [&](std::size_t k) { solids[fresh[k]] = solid_of(meshes[fresh[k]], first + static_cast<std::uint32_t>(rank[fresh[k]])); });
        std::vector<std::pair<std::size_t, std::size_t>> each;
        for (std::size_t l = from; l < to; ++l) {
            out.emplace_back(lists[l].size());
            for (std::size_t k = 0; k < lists[l].size(); ++k) each.emplace_back(l, k);
        }
        tbb::parallel_for(std::size_t(0), each.size(), [&](std::size_t n) {
            const auto [l, k] = each[n];
            const Pair& p = lists[l][k];
            if (solids[p.a] && solids[p.b]) out[l][k] = shared(*solids[p.a], *solids[p.b], p.chord, floor);
        });
        for (std::size_t l = from; l < to; ++l)
            for (const Pair& p : lists[l])
                for (const std::size_t m : {p.a, p.b})
                    if (last[m] < to) solids[m].reset();
        from = to;
    }
    return out;
}

/** A mesh's triangles as a solid is made of them: its corners, float32. */
std::vector<float> corners_of(const Mesh& m) {
    std::vector<float> out(m.count * 9);
    for (std::size_t k = 0; k < out.size(); ++k) out[k] = static_cast<float>(m.tris[k]);
    return out;
}

/** Two pieces of an assembly whose meshes' boxes meet, by their places among those asked of, and those meshes' places in the build. */
struct Meeting {
    std::size_t a, b, i, j;
};

/** The places of a piece's meshes in the build, those that build something. */
std::vector<std::size_t> solids_in(const cad::Named& piece, const std::vector<MeshP>& meshes) {
    std::vector<std::size_t> out;
    for (const double at : piece.statements)
        if (at >= 0 && at == std::floor(at) && at < static_cast<double>(meshes.size()) && meshes[static_cast<std::size_t>(at)]) out.push_back(static_cast<std::size_t>(at));
    return out;
}

/**
 * Which meshes to intersect: those of two pieces of other names whose boxes
 * meet, each mesh of a piece named by its statements, a mesh none builds
 * left out, in the pieces' order and their statements'; `across`, those of
 * a printed piece and a bought one instead.
 */
std::vector<Meeting> meetings(const std::vector<cad::Named>& pieces, const std::vector<MeshP>& meshes, bool across = false) {
    struct Boxed {
        std::size_t piece, i;
        Vec3 min, max;
    };
    std::vector<Boxed> named;
    for (std::size_t p = 0; p < pieces.size(); ++p)
        for (const std::size_t i : solids_in(pieces[p], meshes)) {
            Boxed n{p, i, {INFINITY, INFINITY, INFINITY}, {-INFINITY, -INFINITY, -INFINITY}};
            for (std::size_t t = 0; t < meshes[i]->count; ++t) grow_box(n.min, n.max, meshes[i]->tris.data(), t);
            named.push_back(n);
        }
    const auto apart = [](const Boxed& u, const Boxed& v) {
        for (int k = 0; k < 3; ++k)
            if (u.max[k] <= v.min[k] + 1e-3 || v.max[k] <= u.min[k] + 1e-3) return true;
        return false;
    };
    std::vector<Meeting> out;
    for (std::size_t x = 0; x < named.size(); ++x)
        for (std::size_t y = x + 1; y < named.size(); ++y) {
            const cad::Named &a = pieces[named[x].piece], &b = pieces[named[y].piece];
            // A printed piece and a bought part may bear one name (a bracket and the screws grouped under it): across, which kind each is tells them apart.
            if ((across ? a.bought != b.bought : a.name != b.name) && !apart(named[x], named[y])) out.push_back({named[x].piece, named[y].piece, named[x].i, named[y].i});
        }
    return out;
}

/** What two meshes of the build share, by their places. */
struct Found {
    std::size_t i, j;
    Share share;
};

/** Two meshes by their places, either way round. */
std::pair<std::size_t, std::size_t> either(std::size_t i, std::size_t j) { return {std::min(i, j), std::max(i, j)}; }

/** The meetings' shares as overlaps between the pieces they are of, largest first, a share by its two places, the last of the same two. */
std::vector<cad::Overlap> named_overlaps(const std::vector<cad::Named>& pieces, const std::vector<Meeting>& meetings, const std::vector<Found>& found) {
    std::map<std::pair<std::size_t, std::size_t>, const Share*> by;
    for (const Found& f : found) by[either(f.i, f.j)] = &f.share;
    std::vector<std::pair<const Meeting*, const Share*>> kept;
    for (const Meeting& m : meetings)
        if (const auto it = by.find(either(m.i, m.j)); it != by.end()) kept.emplace_back(&m, it->second);
    std::stable_sort(kept.begin(), kept.end(), [](const auto& x, const auto& y) { return larger_first(x.second->volume, y.second->volume); });
    std::vector<cad::Overlap> out;
    for (const auto& [m, s] : kept) out.push_back({pieces[m->a].name, pieces[m->b].name, s->volume, s->at});
    return out;
}

/** The finer of two meshes' cuts by their places in the build, as each may lie from its faces (`chords`, by the build's solids), 0 where none says. */
double chord_of(const Value& chords, std::size_t i, std::size_t j) {
    if (!chords.is_array()) return 0;
    const auto at = [&](std::size_t k) { return k < chords.size() && chords[k].is_number() ? chords[k].number() : 0.0; };
    return std::min(at(i), at(j));
}

/** A position's meshes by their names, null for a piece that builds nothing. */
std::vector<MeshP> position_of(Reader& read, const Value& names) {
    std::vector<MeshP> out;
    for (std::size_t k = 0; k < names.size(); ++k) out.push_back(read.mesh_or_null(names[k]));
    return out;
}

/** What each position's meetings share (`shares_of`), `chord` the finer of two meshes' cuts by their places. */
std::vector<std::vector<std::optional<Share>>> shares_at(const std::vector<std::vector<MeshP>>& at, const std::vector<std::vector<Meeting>>& met, const std::function<double(std::size_t, std::size_t)>& chord, cadeng::Job& job) {
    // Each mesh once, by the place it is first named at, whichever positions have it: a piece that does not move is one solid.
    std::map<const Mesh*, std::size_t> places;
    std::vector<std::vector<float>> corners;
    const auto place_of = [&](const MeshP& m) {
        const auto [it, fresh] = places.emplace(m.get(), places.size());
        if (fresh) corners.push_back(corners_of(*m));
        return it->second;
    };
    // Deduplicate identical (mesh a, mesh b, chord) pairs across frames so static-vs-static pairs run Manifold once.
    using PairKey = std::tuple<std::size_t, std::size_t, std::uint64_t>;
    std::map<PairKey, std::pair<std::size_t, std::size_t>> seen;
    std::vector<std::vector<Pair>> lists(at.size());
    std::vector<std::vector<std::pair<std::size_t, std::size_t>>> refs(at.size());
    for (std::size_t p = 0; p < at.size(); ++p)
        for (const Meeting& m : met[p]) {
            const std::size_t a = place_of(at[p][m.i]), b = place_of(at[p][m.j]);
            const double finer = chord(m.i, m.j);
            const auto [it, fresh] = seen.try_emplace(PairKey{std::min(a, b), std::max(a, b), std::bit_cast<std::uint64_t>(finer)}, p, lists[p].size());
            if (fresh) lists[p].push_back({a, b, finer});
            refs[p].push_back(it->second);
        }
    const auto shares = shares_of(corners, lists, SHARED_FLOOR, job.threads(), &job);
    std::vector<std::vector<std::optional<Share>>> out(at.size());
    for (std::size_t p = 0; p < at.size(); ++p)
        for (const auto& [fp, fk] : refs[p]) out[p].push_back(shares[fp][fk]);
    return out;
}

}  // namespace

std::vector<Named> named_of(const Value& pieces) {
    std::vector<Named> out;
    for (std::size_t p = 0; p < pieces.size(); ++p) {
        Named n{std::string(pieces[p]["name"].string()), {}, pieces[p]["bought"].is_bool() && pieces[p]["bought"].boolean()};
        const Value statements = pieces[p]["statements"];
        for (std::size_t s = 0; s < statements.size(); ++s) n.statements.push_back(statements[s].number());
        out.push_back(std::move(n));
    }
    return out;
}

double shared_limit(double whole, double smallest) { return std::fmax(SHARED_FLOOR, std::fmin(whole * 0.001, smallest * 0.01)); }

double volume_of(const Mesh& m) {
    double volume = 0;
    for (std::size_t t = 0; t < m.count; ++t) volume += tet_volume(m.tris.data(), t);
    return std::fabs(volume);
}

double area_of(const Mesh& m) {
    double area = 0;
    for (std::size_t t = 0; t < m.count; ++t) area += tri_area(m.tris.data(), t);
    return area;
}

Out overlaps_out(const std::vector<Overlap>& overlaps) {
    Out::Array out;
    for (const Overlap& o : overlaps) out.push_back(Out::Object{{"a", o.a}, {"b", o.b}, {"volume", o.volume}, {"at", xyz<Out>(o.at)}});
    return out;
}

std::vector<Overlap> overlaps_of(const std::vector<Named>& pieces, const std::vector<MeshP>& meshes, const Value& chords, cadeng::Job& job, bool across) {
    const std::vector<Meeting> met = meetings(pieces, meshes, across);
    std::vector<std::vector<float>> corners(meshes.size());
    std::vector<Pair> pairs;
    for (const Meeting& m : met) {
        for (const std::size_t k : {m.i, m.j})
            if (corners[k].empty()) corners[k] = corners_of(*meshes[k]);
        pairs.push_back({m.i, m.j, chord_of(chords, m.i, m.j)});
    }
    const auto shares = shares_of(corners, {pairs}, SHARED_FLOOR, job.threads(), &job);
    std::vector<Found> found;
    for (std::size_t k = 0; k < met.size(); ++k)
        if (shares[0][k]) found.push_back({met[k].i, met[k].j, *shares[0][k]});
    return named_overlaps(pieces, met, found);
}

Out overlaps_at(cadeng::Job& job) {
    const Value& args = job.args();
    Reader read(job);
    const std::vector<Named> pieces = named_of(args[0]);
    const Value positions = args[2], chords = args[3];
    // The pieces as built, then at each position.
    std::vector<std::vector<MeshP>> at{position_of(read, args[1])};
    for (std::size_t p = 0; p < positions.size(); ++p) at.push_back(position_of(read, positions[p]));
    const std::vector<MeshP>& built = at[0];
    std::vector<std::vector<Meeting>> met;
    for (const auto& meshes : at) met.push_back(meetings(pieces, meshes));
    const auto shares = shares_at(at, met, [&](std::size_t i, std::size_t j) { return chord_of(chords, i, j); }, job);

    std::map<std::pair<std::size_t, std::size_t>, double> before;
    for (std::size_t k = 0; k < met[0].size(); ++k)
        if (shares[0][k]) before[either(met[0][k].i, met[0][k].j)] = shares[0][k]->volume;
    // What a position adds to what two solids share as built, past their facets turning against each other.
    const auto added = [&](const Meeting& m, const Share& s) -> std::optional<Share> {
        const auto it = before.find(either(m.i, m.j));
        const double was = it == before.end() ? 0 : it->second;
        if (s.volume - was <= std::fmax(SHARED_FLOOR, was * 0.01)) return std::nullopt;
        return Share{s.volume - was, s.at};
    };
    std::vector<std::optional<Bvh>> trees(built.size());
    std::map<std::pair<std::size_t, std::size_t>, bool> sitting;
    const auto sit = [&](std::size_t i, std::size_t j) {
        const auto [it, fresh] = sitting.try_emplace(either(i, j), false);
        if (!fresh) return it->second;
        for (const std::size_t k : {i, j}) {
            if (k >= built.size() || !built[k] || !built[k]->count) return false;
            if (!trees[k]) trees[k].emplace(std::span<const double>(built[k]->tris.data(), built[k]->count * 9));
        }
        return it->second = seated(*built[i], *trees[i], *built[j], *trees[j]);
    };
    const auto sit_together = [&](const Named& a, const Named& b) {
        const auto of_b = solids_in(b, built);
        for (const std::size_t i : solids_in(a, built))
            if (std::any_of(of_b.begin(), of_b.end(), [&](std::size_t j) { return sit(i, j); })) return true;
        return false;
    };

    std::vector<std::vector<Found>> found(at.size());
    std::vector<std::vector<Meeting>> seats(at.size());
    for (std::size_t p = 0; p < at.size(); ++p)
        for (std::size_t k = 0; k < met[p].size(); ++k) {
            if (!shares[p][k]) continue;
            const Meeting& m = met[p][k];
            const int bought = pieces[m.a].bought + pieces[m.b].bought;
            if (p == 0 || !bought) {
                found[p].push_back({m.i, m.j, *shares[p][k]});
            } else if (const auto more = added(m, *shares[p][k])) {
                if (bought == 1 && sit(m.i, m.j)) seats[p].push_back(m);
                else if (bought == 1 || !sit_together(pieces[m.a], pieces[m.b])) found[p].push_back({m.i, m.j, *more});
            }
        }
    // How thick a layer at a seat may be: under SEAT, and under half of what the bought part is through, as a cover slid through a thin pin takes all of it.
    std::vector<double> layer(built.size(), SEAT);
    for (const Named& piece : pieces)
        if (piece.bought)
            for (const std::size_t i : solids_in(piece, built)) layer[i] = std::fmin(SEAT, volume_of(*built[i]) / area_of(*built[i]));
    const auto layers = shares_at(at, seats, [&](std::size_t i, std::size_t j) { return std::fmin(layer[i], layer[j]); }, job);
    for (std::size_t p = 0; p < at.size(); ++p)
        for (std::size_t k = 0; k < seats[p].size(); ++k)
            if (const auto more = layers[p][k] ? added(seats[p][k], *layers[p][k]) : std::nullopt) found[p].push_back({seats[p][k].i, seats[p][k].j, *more});

    double whole = 0, smallest = INF;
    for (const Named& piece : pieces) {
        if (piece.bought) continue;
        for (const std::size_t i : solids_in(piece, built)) {
            const double volume = volume_of(*built[i]);
            whole += volume;
            smallest = std::fmin(smallest, volume);
        }
    }
    Out::Array each;
    for (std::size_t p = 1; p < at.size(); ++p) each.push_back(overlaps_out(named_overlaps(pieces, met[p], found[p])));
    return Out::Object{{"limit", shared_limit(whole, smallest)}, {"built", overlaps_out(named_overlaps(pieces, met[0], found[0]))}, {"at", std::move(each)}};
}

Out bought_overlaps(cadeng::Job& job) {
    const Value& args = job.args();
    Reader read(job);
    return overlaps_out(overlaps_of(named_of(args[0]), read.meshes(args[1]), args[2], job, true));
}

std::vector<double> shared_volumes(const std::vector<std::vector<float>>& meshes, const std::vector<std::pair<std::size_t, std::size_t>>& pairs, double chord) {
    std::vector<Pair> list;
    for (const auto& [a, b] : pairs) list.push_back({a, b, chord});
    const auto found = shares_of(meshes, {list}, SHARED_FLOOR, 1, nullptr);
    std::vector<double> out;
    for (const auto& s : found[0]) out.push_back(s ? s->volume : 0);
    return out;
}

std::optional<SolidsCompared> compare_solids(const Mesh& part, const std::vector<MeshP>& model, double floor) {
    const std::size_t n = model.size();
    if (n == 0) return std::nullopt;
    const std::uint32_t first = Manifold::ReserveIDs(static_cast<std::uint32_t>(n + 1));
    std::vector<std::optional<Manifold>> made(n + 1);
    tbb::parallel_for(std::size_t(0), n + 1, [&](std::size_t k) { made[k] = solid_of(k == 0 ? part : *model[k - 1], first + static_cast<std::uint32_t>(k)); });
    if (std::any_of(made.begin(), made.end(), [](const std::optional<Manifold>& m) { return !m; })) return std::nullopt;
    const Manifold& a = *made[0];
    std::vector<Manifold> bodies;
    for (std::size_t k = 1; k <= n; ++k) bodies.push_back(*made[k]);
    const Manifold b = n == 1 ? bodies[0] : Manifold::BatchBoolean(bodies, manifold::OpType::Add);
    b.NumTri();
    double together = 0;
    std::vector<SolidRegion> missing, extra;
    tbb::parallel_invoke([&] { together = (a ^ b).Volume(); }, [&] { missing = regions_of(b - a, floor); }, [&] { extra = regions_of(a - b, floor); });
    return SolidsCompared{a.Volume(), b.Volume(), together, std::move(missing), std::move(extra)};
}

namespace {

/** A solid's triangles as a mesh, uncolored. */
MeshData triangles_of(const MeshGL& left) {
    MeshData m;
    m.count = left.triVerts.size() / 3;
    m.tris.resize(m.count * 9);
    for (std::size_t k = 0; k < left.triVerts.size(); ++k) {
        const float* p = left.vertProperties.data() + std::size_t(left.triVerts[k]) * left.numProp;
        m.tris[k * 3] = p[0];
        m.tris[k * 3 + 1] = p[1];
        m.tris[k * 3 + 2] = p[2];
    }
    return m;
}

}  // namespace

MeshP solid_cut_mesh(const Mesh& solid, const Mesh& cut, Color color) {
    const std::uint32_t first = Manifold::ReserveIDs(2);
    std::optional<Manifold> a, b;
    tbb::parallel_invoke([&] { a = solid_of(solid, first); }, [&] { b = solid_of(cut, first + 1); });
    if (!a || !b) return nullptr;
    MeshData m = triangles_of((*a - *b).GetMeshGL());
    m.colors.assign(m.count, color);
    return make(std::move(m));
}

std::optional<Within> solid_within(const Mesh& solid, const Vec3& min, const Vec3& max, Color color) {
    const std::uint32_t id = Manifold::ReserveIDs(1);
    const auto a = solid_of(solid, id, true);
    if (!a) return std::nullopt;
    const Manifold box = Manifold::Cube({max[0] - min[0], max[1] - min[1], max[2] - min[2]}).Translate({min[0], min[1], min[2]});
    const MeshGL left = (*a ^ box).GetMeshGL();
    MeshData m = triangles_of(left);
    std::vector<std::int64_t> from(m.count, -1);
    for (std::size_t r = 0; r < left.runOriginalID.size(); ++r)
        if (left.runOriginalID[r] == id)
            for (std::size_t t = left.runIndex[r] / 3; t < left.runIndex[r + 1] / 3; ++t) from[t] = left.faceID[t];
    m.colors.resize(m.count);
    for (std::size_t t = 0; t < m.count; ++t) m.colors[t] = from[t] >= 0 && static_cast<std::size_t>(from[t]) < solid.colors.size() ? solid.colors[static_cast<std::size_t>(from[t])] : color;
    return Within{make(std::move(m)), std::move(from)};
}

}  // namespace cad
