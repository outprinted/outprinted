#include "assembly.hpp"

#include <oneapi/tbb/parallel_invoke.h>

#include <algorithm>
#include <cmath>
#include <functional>
#include <numeric>
#include <string>
#include <vector>

#include "core/mesh.hpp"
#include "measure.hpp"
#include "printability.hpp"
#include "solids.hpp"

namespace cad {

using namespace cadeng;

namespace {

/// The far end of the take-apart slider (the language's slider, 0 to 100): where the pieces are pulled apart to.
constexpr double FAR = 100;

/// A solid: its label, its volume and the middle of it.
struct Solid {
    std::string label;
    double volume;
    Vec3 centroid;
};

/// A piece at rest: its name, its volume and its solids by their places in the build, its own first.
struct Piece {
    std::string name;
    double volume;
    std::vector<std::size_t> statements;
};

/// The place among `pieces` of the piece each of `solids` stands by, all where `at` has them: of those within a fit of it, the
/// one standing at its own height, which a support reaches the bed beside, not one it stands on as an assembly is drawn; with
/// none that near, the nearest. A bought part held aside is none.
std::vector<std::size_t> stood_by(const std::vector<std::size_t>& solids, const std::vector<Piece>& pieces, const std::vector<MeshP>& at) {
    if (solids.empty()) return {};
    struct Standing {
        std::vector<std::pair<std::array<double, 6>, Bvh>> solids;
        double bottom = INF;
    };
    const auto tree_of = [](const MeshP& m) { return Bvh(std::span<const double>(m->tris.data(), m->count * 9)); };
    std::vector<Standing> standing(pieces.size());
    for (std::size_t k = 0; k < pieces.size(); ++k)
        for (const std::size_t i : pieces[k].statements) {
            if (i >= at.size() || at[i]->aside || !at[i]->count) continue;
            const auto box = box_of(*at[i]);
            standing[k].bottom = std::fmin(standing[k].bottom, box[2]);
            standing[k].solids.emplace_back(box, tree_of(at[i]));
        }
    std::vector<std::size_t> out;
    for (const std::size_t solid : solids) {
        const auto box = box_of(*at.at(solid));
        const Bvh tree = tree_of(at[solid]);
        std::size_t by = 0;
        double nearest = INF, level = INF;
        for (std::size_t k = 0; k < pieces.size(); ++k) {
            double gap = INF;
            for (const auto& [other, of] : standing[k].solids)
                if (box_gap(box, other) < gap) gap = std::fmin(gap, tree.distance_to(of));
            // Within a fit is as near as any.
            gap = std::fmax(gap, SEAT);
            const double off = std::fabs(standing[k].bottom - box[2]);
            if (gap < nearest || (gap == nearest && gap < INF && off < level)) by = k, nearest = gap, level = off;
        }
        out.push_back(by);
    }
    return out;
}

/// Where each solid goes at the far end of the slider: as `far` moves it, else straight out from the assembly's middle, a solid set in another moved as that one is; and the map the page pulls it apart by.
std::pair<std::vector<Vec3>, Json> pulled(const std::vector<MeshP>& objects, const std::vector<Solid>& solids, const std::function<int(std::size_t)>& host, const std::function<std::size_t(std::size_t)>& own, const Value& far) {
    Vec3 min = lowest(), max = highest();
    for (const MeshP& o : objects)
        for (std::size_t t = 0; t < o->count; ++t) grow_box(min, max, o->tris.data(), t);
    const double h = std::hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const double size = h == 0 || std::isnan(h) ? 1 : h;
    double total = 0;
    for (const Solid& s : solids) total = total + s.volume;
    if (total == 0 || std::isnan(total)) total = 1;
    Vec3 middle;
    for (int k = 0; k < 3; ++k) {
        double c = 0;
        for (const Solid& s : solids) c = c + s.centroid[k] * s.volume;
        middle[k] = c / total;
    }
    std::size_t largest = 0;
    for (std::size_t i = 0; i < solids.size(); ++i)
        if (larger_first(solids[i].volume, solids[largest].volume)) largest = i;
    double lifted = 0;
    std::vector<Vec3> dirs;
    for (std::size_t i = 0; i < solids.size(); ++i) {
        if (host(i) >= 0) {
            dirs.push_back({0, 0, 0});
            continue;
        }
        const Vec3 d{solids[i].centroid[0] - middle[0], solids[i].centroid[1] - middle[1], solids[i].centroid[2] - middle[2]};
        const double length = std::hypot(d[0], d[1], d[2]);
        if (length > size * 1e-3) dirs.push_back({d[0] / length, d[1] / length, d[2] / length});
        else dirs.push_back(i == largest ? Vec3{0, 0, 0} : Vec3{0, 0, ++lifted});
    }
    const double per = (size / 2) / FAR;
    std::vector<Vec3> slid;
    for (std::size_t i = 0; i < solids.size(); ++i) {
        if (far.is_array()) {
            if (!far[i].is_array()) {
                slid.push_back({0, 0, 0});
                continue;
            }
            Vec3 moved;
            const Vec3& p = solids[i].centroid;
            for (std::size_t r = 0; r < 3; ++r) moved[r] = far[i][r * 4].number() * p[0] + far[i][r * 4 + 1].number() * p[1] + far[i][r * 4 + 2].number() * p[2] + far[i][r * 4 + 3].number();
            slid.push_back({moved[0] - p[0], moved[1] - p[1], moved[2] - p[2]});
        } else {
            slid.push_back({dirs[i][0] * per * FAR, dirs[i][1] * per * FAR, dirs[i][2] * per * FAR});
        }
    }
    std::vector<Vec3> moves;
    for (std::size_t i = 0; i < slid.size(); ++i) moves.push_back(slid[own(i)]);
    Json vectors = Json::array(), names = Json::array();
    for (const Vec3& m : moves) vectors.push(Json::Array{m[0] / FAR, m[1] / FAR, m[2] / FAR});
    for (std::size_t i = 0; i < objects.size(); ++i) names.push(objects[own(i)]->name ? *objects[own(i)]->name : "part");
    return {moves, Json::Object{{"value", FAR}, {"rest", 0}, {"min", 0}, {"max", FAR}, {"vectors", vectors}, {"names", names}, {"statements", vectors}}};
}

}  // namespace

cadeng::Out assembly(cadeng::Job& job) {
    const cadeng::Value& args = job.args();
    Reader read(job);
    const auto objects = read.meshes(args[0]);
    if (objects.size() < 2) return nullptr;
    std::vector<int> hosts;
    for (std::size_t i = 0; i < args[1].size(); ++i) hosts.push_back(static_cast<int>(args[1][i].number()));
    const auto host = [&](std::size_t i) { return i < hosts.size() ? hosts[i] : -1; };
    const auto places = [](const Value& v) {
        std::vector<std::size_t> out;
        for (std::size_t i = 0; v.is_array() && i < v.size(); ++i) out.push_back(static_cast<std::size_t>(v[i].number()));
        return out;
    };
    // What prints to hold the part up and comes off it, or is laid into it and taken out: no piece of it, and free to touch one.
    const std::vector<std::size_t> supports = places(args[4]["supports"]), blanks = places(args[4]["blanks"]);
    std::vector<char> comes_off(objects.size(), 0);
    for (const auto& solids : {supports, blanks})
        for (const std::size_t i : solids) comes_off.at(i) = 1;
    const std::function<std::size_t(std::size_t)> own = [&](std::size_t i) { return host(i) >= 0 ? static_cast<std::size_t>(host(i)) : i; };
    std::vector<Solid> solids;
    for (const MeshP& o : objects) {
        double volume = 0;
        Vec3 c{0, 0, 0};
        for (std::size_t t = 0; t < o->count; ++t) add_tetrahedron(o->tris.data(), t, volume, c);
        solids.push_back({o->name ? *o->name : "part", std::fabs(volume), volume != 0 && !std::isnan(volume) ? Vec3{c[0] / volume, c[1] / volume, c[2] / volume} : Vec3{0, 0, 0}});
    }
    // What comes off takes no number from the pieces, which the report is measured without it and names so (measure.cpp printability_of).
    std::vector<std::size_t> stays;
    std::vector<std::string> labels, names(objects.size());
    for (std::size_t i = 0; i < solids.size(); ++i)
        if (!comes_off[i]) stays.push_back(i), labels.push_back(solids[i].label);
    const auto named = names_of(labels, [&](std::size_t k) { return own(stays[k]); });
    for (std::size_t k = 0; k < stays.size(); ++k) names[stays[k]] = named[k];

    // At rest, the largest first, each insert joined to the piece it is set in.
    std::vector<std::size_t> rest(objects.size());
    std::iota(rest.begin(), rest.end(), std::size_t(0));
    std::stable_sort(rest.begin(), rest.end(), [&](std::size_t a, std::size_t b) { return larger_first(solids[a].volume, solids[b].volume); });
    std::vector<int> place(objects.size());
    for (std::size_t k = 0; k < rest.size(); ++k) place[rest[k]] = static_cast<int>(k);
    const auto set_in = [&](std::size_t k) { return host(rest[k]) >= 0 && static_cast<std::size_t>(host(rest[k])) < objects.size() ? place[static_cast<std::size_t>(host(rest[k]))] : -1; };
    std::vector<Piece> pieces;
    for (std::size_t k = 0; k < rest.size(); ++k) {
        if (set_in(k) >= 0 || comes_off[rest[k]]) continue;
        Piece p{names[rest[k]], 0, {}};
        for (std::size_t j = 0; j < rest.size(); ++j) {
            if (j != k && set_in(j) != static_cast<int>(k)) continue;
            p.volume = p.volume + solids[rest[j]].volume;
            p.statements.push_back(rest[j]);
        }
        pieces.push_back(std::move(p));
    }

    const auto apart_by = pulled(objects, solids, host, own, args[2]);
    const std::vector<Vec3>& moves = apart_by.first;
    // What prints, which is checked and weighed: a bought part, held aside and drawn only with the Hardware switch, is neither, and is a piece of its own.
    std::vector<const Piece*> printed;
    for (const Piece& p : pieces)
        if (!objects[p.statements[0]]->aside) printed.push_back(&p);
    Json faults = Json::array();
    std::vector<Overlap> overlaps;
    tbb::parallel_invoke(
        [&] {
            if (printed.size() < 2) return;
            std::vector<Printed> each;
            for (const Piece* p : printed) {
                each.push_back({p->name, {}, printed_as(args[5])});
                for (const std::size_t i : p->statements) each.back().solids.push_back(objects[i]);
            }
            faults = piece_faults_of(each);
        },
        [&] {
            // Weighed each by itself, the pieces may lose no more than the limit together; where no solid says how finely it was cut, nothing is intersected unless they weigh more alone than together.
            double alone = 0, smallest = INF;
            for (const std::size_t i : rest) {
                if (objects[i]->aside || comes_off[i]) continue;
                alone = alone + solids[i].volume;
                smallest = std::fmin(smallest, solids[i].volume);
            }
            const double limit = shared_limit(alone, smallest);
            const Value chords = args[3];
            if (!chords.is_array()) {
                double whole = 0;
                Vec3 c{0, 0, 0};
                for (std::size_t i = 0; i < objects.size(); ++i) {
                    const MeshP& o = objects[i];
                    if (o->aside || comes_off[i]) continue;
                    for (std::size_t t = 0; t < o->count; ++t) add_tetrahedron(o->tris.data(), t, whole, c);
                }
                if (alone - std::fabs(whole) <= limit) return;
            }
            std::vector<Named> named;
            for (const Piece* p : printed) named.push_back({p->name, std::vector<double>(p->statements.begin(), p->statements.end())});
            overlaps = overlaps_of(named, objects, chords, job);
            double shared = 0;
            for (const Overlap& o : overlaps) shared = shared + o.volume;
            if (chords.is_array() && shared <= limit) overlaps.clear();
        });

    Out::Array out_pieces;
    for (const Piece& p : pieces) {
        Out::Array statements;
        for (const std::size_t i : p.statements) statements.emplace_back(static_cast<double>(i));
        out_pieces.push_back(Out::Object{{"name", p.name}, {"volume", p.volume}, {"statements", std::move(statements)}});
    }
    Out::Array moved;
    for (const Vec3& m : moves) moved.push_back(xyz<Out>(m));
    const auto by = [](const std::vector<std::size_t>& pieces) {
        Out::Array out;
        for (const std::size_t k : pieces) out.emplace_back(static_cast<double>(k));
        return out;
    };
    // A support holds its piece up as the print is laid out; a blank goes into its own as the part is drawn.
    const auto laid = args[4]["laid"].is_array() ? read.meshes(args[4]["laid"]) : objects;
    return Out::Object{{"pieces", std::move(out_pieces)}, {"map", std::move(apart_by.second)}, {"moves", std::move(moved)}, {"faults", std::move(faults)}, {"overlaps", overlaps_out(overlaps)}, {"supports", by(stood_by(supports, pieces, laid))}, {"blanks", by(stood_by(blanks, pieces, objects))}};
}

}  // namespace cad
