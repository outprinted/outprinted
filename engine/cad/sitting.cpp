#include "sitting.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <numeric>
#include <optional>
#include <set>
#include <tuple>

#include "compute/bvh.hpp"
#include "measure.hpp"
#include "solids.hpp"

namespace cad {

using namespace cadeng;

namespace {

/// The closest a gap is worked out to, mm.
constexpr double FINEST = 0.005;

/// Each of an assembly's pieces by its name and which of that name it is in the render's order
/// (two named "screw": "screw#1", "screw#2"): what a piece at a setting is held to the defaults'
/// one by, a setting that adds or takes away a piece leaving the others theirs; but where its
/// program lists some alike in another order there (`keys_by_place`).
std::vector<std::string> keys_of(const std::vector<std::string>& names) {
    std::map<std::string, int> seen;
    std::vector<std::string> out;
    for (const std::string& name : names) out.push_back(name + "#" + std::to_string(++seen[name]));
    return out;
}

std::string pair_key(const std::string& x, const std::string& y) { return x < y ? x + "\n" + y : y + "\n" + x; }

/// Two solids as a sitting has them, by their places (pieces.ts Sitting `pairs`).
struct Pair {
    std::size_t a, b;
    std::string sits;
    double shared, gap;
};

/// A render's pieces as they sit, rounded as they are said: each one's name, volume, where its
/// middle lies in the box of them all, 0 to 1 along each axis (`places`), connected component
/// count (`parts`, > 1 when a one_piece insert detaches), those of them that are loose as they
/// are said, and the pairs weighed.
struct Seated {
    std::vector<std::string> names;
    std::vector<double> volumes;
    std::vector<Vec3> places;
    std::vector<int> parts;
    std::vector<Json::Array> loose;
    std::vector<Pair> pairs;
};

Seated seated_of(const Value& v) {
    Seated s;
    for (std::size_t i = 0; i < v["names"].size(); ++i) s.names.emplace_back(v["names"][i].string());
    for (std::size_t i = 0; i < v["volumes"].size(); ++i) s.volumes.push_back(v["volumes"][i].number());
    for (std::size_t i = 0; i < v["places"].size(); ++i) s.places.push_back({v["places"][i][0].number(), v["places"][i][1].number(), v["places"][i][2].number()});
    if (v["parts"].is_array())
        for (std::size_t i = 0; i < v["parts"].size(); ++i) s.parts.push_back(static_cast<int>(v["parts"][i].number()));
    else
        s.parts.assign(s.names.size(), 1);
    for (std::size_t i = 0; i < v["pairs"].size(); ++i) {
        const Value p = v["pairs"][i];
        s.pairs.push_back({static_cast<std::size_t>(p["a"].number()), static_cast<std::size_t>(p["b"].number()), std::string(p["sits"].string()), p["shared"].number(), p["gap"].number()});
    }
    return s;
}

Json json_of(const Seated& s) {
    Json::Array names(s.names.begin(), s.names.end()), volumes(s.volumes.begin(), s.volumes.end()), places;
    for (const Vec3& p : s.places) places.emplace_back(Json::Array{p[0], p[1], p[2]});
    Json pairs = Json::array();
    for (const Pair& p : s.pairs) pairs.push(Json::Object{{"a", static_cast<double>(p.a)}, {"b", static_cast<double>(p.b)}, {"sits", p.sits}, {"shared", p.shared}, {"gap", p.gap}});
    Json o = Json::Object{{"names", std::move(names)}, {"volumes", std::move(volumes)}, {"places", std::move(places)}, {"pairs", std::move(pairs)}};
    if (std::any_of(s.parts.begin(), s.parts.end(), [](int n) { return n > 1; })) {
        Json::Array parts;
        for (const int n : s.parts) parts.emplace_back(static_cast<double>(n));
        o.set("parts", std::move(parts));
    }
    return o;
}

/// What a name is the name of: the same for pieces it numbers, "foot_2" and "foot_10".
std::string kind_of(std::string name) {
    std::erase_if(name, [](char c) { return c >= '0' && c <= '9'; });
    return name;
}

/// The setting's pieces held to the defaults' by their places, where several are of a kind,
/// whatever order the program lists them in: the pads under a table's feet, by their angle for a
/// round top and by its corners for a square one; the solids a cut leaves, as the kernel has
/// them. Each is the one of its kind at the defaults nearest to where it is, in the box of the
/// whole assembly at each, so an assembly that grows keeps each its own; one in excess is of its
/// setting alone, and one whose name (`nk`) is the setting's alone is held to none whose name is
/// the defaults' alone. Two as near as each other are told apart by where they are, so a pad goes
/// with its foot.
std::vector<std::string> keys_by_place(const Seated& was, const std::vector<std::string>& wk, const Seated& now, const std::vector<std::string>& nk) {
    const auto at_of = [](const std::vector<std::string>& keys) {
        std::map<std::string, std::size_t> at;
        for (std::size_t i = 0; i < keys.size(); ++i) at.emplace(keys[i], i);
        return at;
    };
    const auto kinds_of = [](const std::vector<std::string>& names) {
        std::vector<std::string> kinds;
        for (const std::string& name : names) kinds.push_back(kind_of(name));
        return kinds;
    };
    const auto was_at = at_of(wk), now_at = at_of(nk);
    const auto was_kinds = kinds_of(was.names), now_kinds = kinds_of(now.names);
    struct Near {
        double off;
        Vec3 there, here;
        std::size_t i, j;
    };
    std::vector<Near> nearest;
    for (std::size_t i = 0; i < nk.size(); ++i) {
        const auto named = was_at.find(nk[i]);
        for (std::size_t j = 0; j < wk.size(); ++j) {
            if (now_kinds[i] != was_kinds[j]) continue;
            const auto other = now_at.find(wk[j]);
            if (named == was_at.end() && other == now_at.end()) continue;
            const Vec3 &there = was.places[j], &here = now.places[i];
            nearest.push_back({std::round(std::hypot(here[0] - there[0], here[1] - there[1], here[2] - there[2]) * 1000), there, here, i, j});
        }
    }
    std::sort(nearest.begin(), nearest.end(), [](const Near& a, const Near& b) { return std::tie(a.off, a.there, a.here, a.i, a.j) < std::tie(b.off, b.there, b.here, b.i, b.j); });
    std::vector<std::string> out(nk.size());
    std::set<std::size_t> taken;
    for (const Near& n : nearest)
        if (out[n.i].empty() && taken.insert(n.j).second) out[n.i] = wk[n.j];
    for (std::size_t i = 0; i < out.size(); ++i)
        if (out[i].empty()) out[i] = was_at.count(nk[i]) ? nk[i] + " of the setting" : nk[i];
    return out;
}

/// Two solids as they sit, with the smaller one's volume and its key (`keys_of`).
struct Sat {
    std::string sits;
    double shared, gap, small;
    std::string smaller;
};

/// How close two solids sit, the closest highest: what tells pieces coming apart from pieces coming together.
int closeness(const std::string& sits) { return sits == "shares" ? 3 : sits == "touches" ? 2 : sits == "near" ? 1 : 0; }

/// Whether two solids sit otherwise at a setting than at the defaults. Into
/// each other where they were not, or out of each other, is; so is a pair
/// that shares much more or much less of the smaller than it did, twice or
/// half its share and a tenth of the smaller more or less, as a share, not
/// a volume: a setting that scales the whole assembly scales what two share
/// by the cube, and keeps their share. Two that stay against each other, a
/// piece sunk in another coming up flush, are not; nor two that come nearer
/// each other without touching, which breaks no fit they had. Between
/// touching, a fit and further, the gap has to move by more than a fit
/// (CONTACT): two pieces 0.06 mm apart at the defaults, a Wera's end play,
/// are 0.04 mm at its shortest, as built to scale, and still sit as they did;
/// and past what the assembly grown as a whole (`grown`) makes of it.
bool sits_otherwise(const Sat& was, const Sat& now, double grown) {
    if (was.sits == now.sits) {
        if (was.sits != "shares") return false;
        const double x = was.shared / was.small, y = now.shared / now.small;
        return std::fmax(x, y) >= 2 * std::fmin(x, y) && std::fabs(x - y) >= 0.1;
    }
    if (was.sits == "shares" && now.sits == "touches") return false;
    if (was.sits == "shares" || now.sits == "shares") return true;
    if (was.sits == "apart" && now.sits == "near") return false;
    return now.gap < was.gap - CONTACT || now.gap > was.gap * grown + CONTACT;
}

/// How many times larger a setting makes the whole assembly, as a size it is all scaled by does: the same pieces at both,
/// each larger by the one factor and where it was in the box of them all. 1 where it does not, and where it makes it
/// smaller, which closes a fit it was given. Volumes to 3 %, as a curve cut into triangles at another size has another one.
double grown_by(const Seated& was, const std::vector<std::string>& wk, const Seated& now, const std::vector<std::string>& nk) {
    const double before = std::accumulate(was.volumes.begin(), was.volumes.end(), 0.0), after = std::accumulate(now.volumes.begin(), now.volumes.end(), 0.0);
    if (wk.size() != nk.size() || was.places.size() != wk.size() || before <= 0 || after <= before) return 1;
    const double cubed = after / before;
    for (std::size_t i = 0; i < nk.size(); ++i) {
        const auto at = std::find(wk.begin(), wk.end(), nk[i]);
        if (at == wk.end()) return 1;
        const auto j = static_cast<std::size_t>(at - wk.begin());
        // Both rounded to hundredths.
        if (const double scaled = was.volumes[j] * cubed; std::fabs(now.volumes[i] - scaled) > 0.03 * scaled + 0.01 * cubed) return 1;
        for (std::size_t k = 0; k < 3; ++k)
            if (std::fabs(now.places[i][k] - was.places[j][k]) > 0.01) return 1;
    }
    return std::cbrt(cubed);
}

/// Whether solids `a` and `b` of `s` (its keys `k`, `keys_of`) are joined by a chain of
/// solids, each against the next, touching, within a fit or in it, every one between them one that
/// `between` says: a piece a setting put in between two, docked to both, or the one it took out
/// from between two, which they sat against at the defaults.
bool chained(const Seated& s, const std::vector<std::string>& k, const std::string& a, const std::string& b, const std::set<std::string>& between) {
    std::set<std::string> reached{a};
    std::vector<std::string> next{a};
    while (!next.empty()) {
        const std::string at = next.back();
        next.pop_back();
        for (const Pair& p : s.pairs) {
            if (p.sits == "apart") continue;
            const std::string &x = k[p.a], &y = k[p.b];
            const std::string* other = x == at ? &y : y == at ? &x : nullptr;
            if (!other || reached.count(*other)) continue;
            if (*other == b) return true;
            if (!between.count(*other)) continue;
            reached.insert(*other);
            next.push_back(*other);
        }
    }
    return false;
}

/// Whether two solids that sit further apart or nearer at a setting than at the defaults, and
/// neither in the other, do so as pieces put in between them or taken out from between them have
/// them: a bay put in between two modules, docked to both, moves the end one off the bay it
/// docked to; a layer of a stack taken out brings the one above down onto the one below; a
/// count of slices grown lifts what lay on the top one onto the new top one. Further apart,
/// they are joined at the setting through pieces only it has; nearer,
/// they were joined at the defaults through pieces only the defaults have. Two that share space
/// are never: a layer sunk into the one below it. An inserted piece run into its neighbor is
/// said as that (`otherwise_of`'s `added`), not as the end one moved off its neighbor.
bool chain_changed(const Sat& was, const Sat& now, const std::string& a, const std::string& b, const Seated& defaults, const std::vector<std::string>& wk, const Seated& setting, const std::vector<std::string>& nk) {
    if (was.sits == "shares" || now.sits == "shares" || now.gap == was.gap) return false;
    const bool further = now.gap > was.gap;
    const auto& [s, k, other] = further ? std::tie(setting, nk, wk) : std::tie(defaults, wk, nk);
    std::set<std::string> only(k.begin(), k.end());
    for (const std::string& key : other) only.erase(key);
    return !only.empty() && chained(s, k, a, b, only);
}

/// Two solids a setting keeps that were held together at the defaults by one it takes out, each
/// against it or against another it takes out, touching, within a fit or in it, and the one the first
/// sat against (`through`): a layer of a stack between the one above and the one below, a module
/// between two.
struct Held {
    std::string a, b, through;
};

/// Each two solids of the defaults `s` (its keys `k`) that a setting keeping `kept` holds
/// together at the defaults through solids it takes out alone (`Held`).
std::vector<Held> held_through(const Seated& s, const std::vector<std::string>& k, const std::set<std::string>& kept) {
    std::set<std::string> seen;
    std::map<std::string, Held> out;
    for (const std::string& start : k) {
        if (kept.count(start) || seen.count(start)) continue;
        // The solids taken out that sit against each other, and each kept one against one of them, with the first it sits against.
        std::vector<std::string> next{start};
        std::vector<std::pair<std::string, std::string>> around;
        seen.insert(start);
        while (!next.empty()) {
            const std::string at = next.back();
            next.pop_back();
            for (const Pair& p : s.pairs) {
                if (p.sits == "apart") continue;
                const std::string &x = k[p.a], &y = k[p.b];
                const std::string* other = x == at ? &y : y == at ? &x : nullptr;
                if (!other) continue;
                if (kept.count(*other)) {
                    if (std::none_of(around.begin(), around.end(), [&](const auto& n) { return n.first == *other; })) around.emplace_back(*other, at);
                } else if (seen.insert(*other).second) {
                    next.push_back(*other);
                }
            }
        }
        for (std::size_t i = 0; i < around.size(); ++i)
            for (std::size_t j = i + 1; j < around.size(); ++j) out.emplace(pair_key(around[i].first, around[j].first), Held{around[i].first, around[j].first, around[i].second});
    }
    std::vector<Held> held;
    for (auto& [key, h] : out) held.push_back(std::move(h));
    return held;
}

/// The pieces of `now` that sit otherwise with each other than in `was`
/// (`sits_otherwise`), but as a piece the setting put in or took out from
/// between them has them (`chain_changed`); two the setting keeps that a
/// piece it takes out held together, which nothing holds together now, a
/// piece left on nothing (`held_through`, `through`); and a piece the
/// setting puts in that runs into one the defaults have (`added`): each with the pieces it sits otherwise with: a piece
/// that moved is said once, with what it moved from, so a bit left in front
/// of its chuck is one fault however many pieces it was set against. Which
/// piece of two is said is the one in more of the pairs that moved, the
/// smaller of two in as many. Else a pair one piece of which the setting leaves
/// out, or which the defaults do not have, is not compared. `moves`: the
/// setting moved them apart and changed no piece, each the volume it was and
/// none come nearer another: what a gap or a stroke does. With the fit and
/// the clearance two pieces are held to, which say how they sat where the
/// defaults weighed no pair of them. `bought`: two pieces of `now` the
/// setting's bought parts hold together (`held_by_bought`), as nothing
/// printed may. `wk` and `nk`: the pieces' keys (`keys_of`, `keys_by_place`),
/// the same for a piece at both; each is said by the name it has at the
/// setting. With how many sit otherwise, two by two, or come apart.
std::pair<Json, std::size_t> otherwise_of(const Seated& was, const std::vector<std::string>& wk, const Seated& now, const std::vector<std::string>& nk, const std::vector<std::pair<std::string, std::string>>& bought) {
    std::map<std::string, std::size_t> was_at;
    for (std::size_t i = 0; i < wk.size(); ++i) was_at.emplace(wk[i], i);
    std::map<std::string, const Pair*> before;
    for (const Pair& p : was.pairs) before.emplace(pair_key(wk[p.a], wk[p.b]), &p);
    std::set<std::string> several;
    for (const auto* names : {&was.names, &now.names})
        for (std::size_t i = 0; i < names->size(); ++i)
            if (std::find(names->begin(), names->end(), (*names)[i]) != names->begin() + static_cast<long>(i)) several.insert((*names)[i]);
    std::map<std::string, std::string> shown_as;
    const auto show = [&](const std::vector<std::string>& names, const std::vector<std::string>& keys) {
        const auto own = keys_of(names);
        for (std::size_t i = 0; i < names.size(); ++i) shown_as.insert_or_assign(keys[i], several.count(names[i]) ? names[i] + " " + own[i].substr(own[i].rfind('#') + 1) : names[i]);
    };
    show(was.names, wk);
    show(now.names, nk);
    const auto shown = [&](const std::string& key) { return shown_as.at(key); };
    const auto sat = [](const Pair& p, const std::string& a, const std::string& b, double va, double vb) { return Sat{p.sits, p.shared, p.gap, std::fmin(va, vb), vb < va ? b : a}; };
    // Two that share said with the smaller of them, which is judged by their share of it.
    const auto said = [&](const Sat& s) {
        Json one = Json::Object{{"sits", s.sits}, {"shared", s.shared}, {"gap", s.gap}};
        if (s.sits == "shares" && s.small > 0) one.set("of", Json::Object{{"piece", shown(s.smaller)}, {"volume", s.small}});
        return one;
    };
    struct Moved {
        std::string a, b;
        std::optional<Sat> was;
        Sat now;
        std::string through = {}, added = {};
    };
    std::vector<Moved> moved;
    const double grown = grown_by(was, wk, now, nk);
    for (const Pair& p : now.pairs) {
        const std::string &a = nk[p.a], &b = nk[p.b];
        const auto ia = was_at.find(a), ib = was_at.find(b);
        // A piece only the setting has, in one the defaults have.
        if ((ia == was_at.end()) != (ib == was_at.end()) && p.sits == "shares") moved.push_back({a, b, std::nullopt, sat(p, a, b, now.volumes[p.a], now.volumes[p.b]), "", ia == was_at.end() ? a : b});
        if (ia == was_at.end() || ib == was_at.end()) continue;
        const auto q = before.find(pair_key(a, b));
        std::optional<Sat> then;
        if (q != before.end()) then = sat(*q->second, a, b, was.volumes[ia->second], was.volumes[ib->second]);
        const Sat at = sat(p, a, b, now.volumes[p.a], now.volumes[p.b]);
        const Sat held = then ? *then : Sat{"apart", 0, std::numeric_limits<double>::infinity(), at.small, at.smaller};
        if (sits_otherwise(held, at, grown) && !chain_changed(held, at, a, b, was, wk, now, nk)) moved.push_back({a, b, then, at});
    }
    // Two a piece taken out held together, which nothing holds together now: the setting's
    // solids in groups, each two touching, within a fit or one in the other, or both held by
    // its bought parts — a top the setting buys holds the modules the printed one did.
    std::map<std::string, std::string> root;
    for (const std::string& key : nk) root[key] = key;
    const auto find = [&](std::string key) {
        while (root[key] != key) key = root[key] = root[root[key]];
        return key;
    };
    for (const Pair& p : now.pairs)
        if (p.sits != "apart") root[find(nk[p.a])] = find(nk[p.b]);
    for (const auto& [a, b] : bought) root[find(a)] = find(b);
    std::map<std::string, const Pair*> at_setting;
    for (const Pair& p : now.pairs) at_setting.emplace(pair_key(nk[p.a], nk[p.b]), &p);
    for (const Held& h : held_through(was, wk, std::set<std::string>(nk.begin(), nk.end()))) {
        const auto p = at_setting.find(pair_key(h.a, h.b));
        if (find(h.a) == find(h.b) || p == at_setting.end()) continue;
        if (std::any_of(moved.begin(), moved.end(), [&](const Moved& m) { return pair_key(m.a, m.b) == p->first; })) continue;
        const std::string &a = nk[p->second->a], &b = nk[p->second->b];
        moved.push_back({a, b, std::nullopt, sat(*p->second, a, b, now.volumes[p->second->a], now.volumes[p->second->b]), h.through});
    }
    Json pieces = Json::array();
    // Each piece said with all the pairs it is in that moved, the piece in most first.
    std::vector<const Moved*> left;
    for (const Moved& m : moved) left.push_back(&m);
    while (!left.empty()) {
        std::vector<std::pair<std::string, int>> count;
        for (const Moved* m : left)
            for (const std::string* k : {&m->a, &m->b}) {
                const auto at = std::find_if(count.begin(), count.end(), [&](const auto& c) { return c.first == *k; });
                if (at == count.end()) count.emplace_back(*k, 1);
                else ++at->second;
            }
        // Of two in as many, the smaller: what sits on or in another is mostly the smaller, a bit in its holder, a cap on its post.
        const auto volume = [&](const std::string& k) { return now.volumes[static_cast<std::size_t>(std::find(nk.begin(), nk.end(), k) - nk.begin())]; };
        auto piece = count.front();
        for (std::size_t i = 1; i < count.size(); ++i)
            if (count[i].second > piece.second || (count[i].second == piece.second && volume(count[i].first) < volume(piece.first))) piece = count[i];
        Json with = Json::array();
        for (const Moved* m : left) {
            if (m->a != piece.first && m->b != piece.first) continue;
            Json one = Json::Object{{"other", shown(m->a == piece.first ? m->b : m->a)}};
            if (m->was) one.set("was", said(*m->was));
            one.set("now", said(m->now));
            if (!m->through.empty()) one.set("through", shown(m->through));
            if (!m->added.empty()) one.set("added", shown(m->added));
            with.push(std::move(one));
        }
        pieces.push(Json::Object{{"piece", shown(piece.first)}, {"with", std::move(with)}});
        std::erase_if(left, [&](const Moved* m) { return m->a == piece.first || m->b == piece.first; });
    }
    Json::Array detached;
    for (std::size_t i = 0; i < nk.size(); ++i) {
        if (now.parts[i] <= 1) continue;
        const auto at = was_at.find(nk[i]);
        const int was_parts = at != was_at.end() && at->second < was.parts.size() ? was.parts[at->second] : 1;
        if (now.parts[i] > was_parts) detached.emplace_back(Json::Object{{"piece", shown(nk[i])}, {"was", static_cast<double>(was_parts)}, {"parts", static_cast<double>(now.parts[i])}, {"loose", now.loose[i]}});
    }
    // Allow small volume changes (up to 15%) when every moved pair stays clear and moves apart, e.g. a clearance or fit parameter enlarging a pocket or shrinking a pin.
    const auto near_volume = [](double x, double y) { return std::fabs(x - y) <= 0.15 * std::fmax(x, y); };
    bool rigid = wk.size() == nk.size() && detached.empty();
    for (std::size_t i = 0; rigid && i < nk.size(); ++i) {
        const auto at = was_at.find(nk[i]);
        rigid = at != was_at.end() && near_volume(now.volumes[i], was.volumes[at->second]);
    }
    bool apart = true;
    for (const Moved& m : moved)
        apart = apart && (closeness(m.now.sits) < closeness(m.was ? m.was->sits : "apart") || (m.now.sits == "shares" && m.was && m.was->sits == "shares" && m.now.shared / m.now.small < m.was->shared / m.was->small));
    Json res = Json::Object{{"pieces", std::move(pieces)}, {"moves", !moved.empty() && rigid && apart}, {"near", SEAT}, {"contact", CONTACT}};
    const std::size_t otherwise = moved.size() + detached.size();
    if (!detached.empty()) res.set("detached", std::move(detached));
    return {std::move(res), otherwise};
}

std::array<double, 6> join_box(const std::array<double, 6>& a, const std::array<double, 6>& b) {
    return {std::fmin(a[0], b[0]), std::fmin(a[1], b[1]), std::fmin(a[2], b[2]), std::fmax(a[3], b[3]), std::fmax(a[4], b[4]), std::fmax(a[5], b[5])};
}

/// Each two pieces (`keys`, a piece of each solid of `objects` by `group_of`) that the bought
/// parts `bought` hold together: each piece against one of them — touching, within a fit or in
/// it — or against another bought part that is, as a bought top holds the two modules a printed
/// one held.
std::vector<std::pair<std::string, std::string>> held_by_bought(const std::vector<MeshP>& objects, const std::vector<std::size_t>& group_of, const std::vector<std::string>& keys, const std::vector<MeshP>& bought) {
    std::vector<std::optional<std::array<double, 6>>> boxes;
    for (const MeshP& m : bought) boxes.push_back(m->count ? std::optional(box_of(*m)) : std::nullopt);
    // What to weigh, by box: each bought part against each solid and each other bought part,
    // the solids numbered first and the bought parts after them.
    const std::size_t n = objects.size();
    std::vector<std::pair<std::size_t, std::size_t>> weighed;
    std::vector<char> treed(n + bought.size(), 0);
    for (std::size_t b = 0; b < bought.size(); ++b) {
        if (!boxes[b]) continue;
        for (std::size_t s = 0; s < n; ++s)
            if (objects[s]->count && box_gap(*boxes[b], box_of(*objects[s])) <= SEAT) weighed.emplace_back(n + b, s);
        for (std::size_t c = b + 1; c < bought.size(); ++c)
            if (boxes[c] && box_gap(*boxes[b], *boxes[c]) <= SEAT) weighed.emplace_back(n + b, n + c);
    }
    const auto mesh = [&](std::size_t i) -> const Mesh& { return i < n ? *objects[i] : *bought[i - n]; };
    for (const auto& [x, y] : weighed) treed[x] = treed[y] = 1;
    std::vector<std::optional<Bvh>> trees(treed.size());
    tbb::parallel_for(std::size_t(0), treed.size(), [&](std::size_t i) {
        if (treed[i]) trees[i].emplace(std::span<const double>(mesh(i).tris.data(), mesh(i).count * 9));
    });
    std::vector<char> close(weighed.size(), 0);
    tbb::parallel_for(std::size_t(0), weighed.size(), [&](std::size_t k) {
        const auto [x, y] = weighed[k];
        close[k] = seated(mesh(x), *trees[x], mesh(y), *trees[y]);
    });
    // The pieces, then the bought parts: two pieces are held together only through bought parts.
    UnionFind held(keys.size() + bought.size());
    const auto node = [&](std::size_t i) { return static_cast<std::int32_t>(i < n ? group_of[i] : keys.size() + i - n); };
    for (std::size_t k = 0; k < weighed.size(); ++k)
        if (close[k]) held.unite(node(weighed[k].first), node(weighed[k].second));
    std::vector<std::pair<std::string, std::string>> out;
    std::map<std::int32_t, std::size_t> first;
    for (std::size_t g = 0; g < keys.size(); ++g) {
        const auto [at, fresh] = first.emplace(held.find(static_cast<std::int32_t>(g)), g);
        if (!fresh) out.emplace_back(keys[at->second], keys[g]);
    }
    return out;
}

}  // namespace

void sitting_into(Json& out, const std::vector<MeshP>& objects, const Value& was, const std::optional<std::vector<int>>& hosts, const std::vector<MeshP>& bought, const std::vector<std::string>& labels) {
    std::vector<double> solid_vols;
    solid_vols.reserve(objects.size());
    for (const MeshP& o : objects) solid_vols.push_back(volume_of(*o));
    std::vector<std::optional<std::array<double, 6>>> solid_boxes;
    solid_boxes.reserve(objects.size());
    for (const MeshP& o : objects) solid_boxes.push_back(o->count ? std::optional(box_of(*o)) : std::nullopt);

    // Group solids sharing a one_piece host into one printed piece so varying insert counts
    // never shift piece indices and intra-piece insert spacing is not judged as an assembly fit.
    struct Group {
        std::string name;
        std::vector<std::size_t> solids;
        double volume = 0;
        std::optional<std::array<double, 6>> box;
    };
    std::vector<Group> groups;
    std::vector<std::size_t> group_of(objects.size());
    for (std::size_t i = 0; i < objects.size(); ++i) {
        const bool hosted = hosts && i < hosts->size() && (*hosts)[i] >= 0 && static_cast<std::size_t>((*hosts)[i]) < i;
        if (hosted) {
            const std::size_t g = group_of[static_cast<std::size_t>((*hosts)[i])];
            group_of[i] = g;
            groups[g].solids.push_back(i);
            groups[g].volume += solid_vols[i];
            if (solid_boxes[i]) groups[g].box = groups[g].box ? join_box(*groups[g].box, *solid_boxes[i]) : solid_boxes[i];
        } else {
            group_of[i] = groups.size();
            groups.push_back({objects[i]->name ? *objects[i]->name : "part", {i}, solid_vols[i], solid_boxes[i]});
        }
    }

    std::vector<std::optional<Bvh>> trees(objects.size());
    /// Makes the trees of what some pieces are made of, where they have none yet.
    const auto plant = [&](const std::vector<std::size_t>& pieces) {
        std::set<std::size_t> bare;
        for (const std::size_t g : pieces)
            for (const std::size_t i : groups[g].solids)
                if (solid_boxes[i] && !trees[i]) bare.insert(i);
        const std::vector<std::size_t> treed(bare.begin(), bare.end());
        tbb::parallel_for(std::size_t(0), treed.size(), [&](std::size_t k) {
            const Mesh& m = *objects[treed[k]];
            trees[treed[k]].emplace(std::span<const double>(m.tris.data(), m.count * 9));
        });
    };

    Seated now;
    std::optional<std::array<double, 6>> all;
    for (const Group& g : groups)
        if (g.box) all = all ? join_box(*all, *g.box) : g.box;
    for (const Group& g : groups) {
        now.names.push_back(g.name);
        now.volumes.push_back(std::round(g.volume * 100) / 100);
        Vec3 place{0.5, 0.5, 0.5};
        for (std::size_t k = 0; g.box && k < 3; ++k)
            if (const double size = (*all)[k + 3] - (*all)[k]; size > 0) place[k] = std::round((((*g.box)[k] + (*g.box)[k + 3]) / 2 - (*all)[k]) / size * 10000) / 10000;
        now.places.push_back(place);
    }

    // Piece pairs to weigh, whose boxes come within a fit of each other, and every solid in a multi-solid one_piece group for connectivity checks.
    using Pieces = std::pair<std::size_t, std::size_t>;
    const auto apart = [&](std::size_t a, std::size_t b) { return !groups[a].box || !groups[b].box || box_gap(*groups[a].box, *groups[b].box) > SEAT; };
    std::vector<Pieces> near;
    std::vector<std::size_t> needed;
    for (std::size_t a = 0; a < groups.size(); ++a) {
        if (groups[a].solids.size() > 1) needed.push_back(a);
        for (std::size_t b = a + 1; b < groups.size(); ++b)
            if (!apart(a, b)) near.emplace_back(a, b), needed.insert(needed.end(), {a, b});
    }
    plant(needed);

    // Check that every multi-solid one_piece piece stays one connected component under CONTACT clearance.
    now.parts.assign(groups.size(), 1);
    now.loose.resize(groups.size());
    for (std::size_t gi = 0; gi < groups.size(); ++gi) {
        std::vector<std::size_t> non_empty;
        for (const std::size_t s : groups[gi].solids) if (solid_boxes[s]) non_empty.push_back(s);
        const std::size_t m = non_empty.size();
        if (m < 2) continue;
        UnionFind uf(m);
        for (std::size_t u = 0; u < m; ++u)
            for (std::size_t v = u + 1; v < m; ++v) {
                if (uf.find(u) == uf.find(v)) continue;
                const std::size_t a = non_empty[u], b = non_empty[v];
                if (box_gap(*solid_boxes[a], *solid_boxes[b]) > CONTACT) continue;
                if (trees[a]->distance_to(*trees[b], 0, 0) <= CONTACT) uf.unite(u, v);
            }
        // Its connected components, each said by its largest solid; the largest of them is the piece, and the others are loose.
        struct Component {
            std::size_t largest;
            double volume = 0;
            double gap = std::numeric_limits<double>::infinity();
        };
        std::map<std::int32_t, Component> components;
        for (std::size_t u = 0; u < m; ++u) {
            Component& c = components.try_emplace(uf.find(u), Component{u}).first->second;
            c.volume += solid_vols[non_empty[u]];
            if (solid_vols[non_empty[u]] > solid_vols[non_empty[c.largest]]) c.largest = u;
        }
        now.parts[gi] = static_cast<int>(components.size());
        if (components.size() < 2) continue;
        for (std::size_t u = 0; u < m; ++u)
            for (std::size_t v = 0; v < m; ++v) {
                if (uf.find(u) == uf.find(v)) continue;
                double& best = components.at(uf.find(u)).gap;
                const std::size_t a = non_empty[u], b = non_empty[v];
                if (box_gap(*solid_boxes[a], *solid_boxes[b]) < best) best = std::fmin(best, trees[a]->distance_to(*trees[b], 0, 0));
            }
        std::vector<Component> loose;
        for (const auto& [root, c] : components) loose.push_back(c);
        loose.erase(std::max_element(loose.begin(), loose.end(), [](const Component& a, const Component& b) { return a.volume < b.volume; }));
        std::stable_sort(loose.begin(), loose.end(), [](const Component& a, const Component& b) { return a.gap > b.gap; });
        for (const Component& c : loose) {
            const std::size_t solid = non_empty[c.largest];
            const auto& box = *solid_boxes[solid];
            Json one = Json::Object{{"at", xyz({round1((box[0] + box[3]) / 2), round1((box[1] + box[4]) / 2), round1((box[2] + box[5]) / 2)})}, {"gap", std::round(c.gap * 1000) / 1000}};
            if (solid < labels.size() && !labels[solid].empty()) one.set("label", labels[solid]);
            else if (const Mesh& of = *objects[solid]; !of.colors.empty() && of.colors[0]) one.set("color", hex_of(of.colors[0]));
            now.loose[gi].push_back(std::move(one));
        }
    }

    // Exact minimum gap and shared volume of each piece pair.
    const auto weighed = [&](const std::vector<Pieces>& pairs) {
        std::vector<double> gaps(pairs.size(), std::numeric_limits<double>::infinity());
        std::vector<std::vector<Pieces>> crossings(pairs.size());
        const auto corner = [](const Mesh& m) { return Vec3{m.tris[0], m.tris[1], m.tris[2]}; };
        tbb::parallel_for(std::size_t(0), pairs.size(), [&](std::size_t n) {
            const auto [ga, gb] = pairs[n];
            double best = std::numeric_limits<double>::infinity();
            for (const std::size_t a : groups[ga].solids) {
                if (!solid_boxes[a]) continue;
                for (const std::size_t b : groups[gb].solids) {
                    if (!solid_boxes[b]) continue;
                    const double bg = box_gap(*solid_boxes[a], *solid_boxes[b]);
                    if (bg > best && bg > FINEST) continue;
                    const double g = trees[a]->distance_to(*trees[b], 0, 0);
                    if (g < best) best = g;
                    if (g <= FINEST || (bg == 0 && (inside(corner(*objects[a]), *trees[b]) || inside(corner(*objects[b]), *trees[a]))))
                        crossings[n].emplace_back(a, b);
                }
            }
            gaps[n] = best;
        });

        std::vector<Pieces> intersect;
        std::vector<std::size_t> intersect_of;
        for (std::size_t n = 0; n < pairs.size(); ++n)
            for (const auto& pair : crossings[n]) {
                intersect.push_back(pair);
                intersect_of.push_back(n);
            }
        std::vector<std::vector<float>> corners(objects.size());
        for (const auto& [a, b] : intersect)
            for (const std::size_t i : {a, b})
                if (corners[i].empty()) corners[i].assign(objects[i]->tris.begin(), objects[i]->tris.end());
        const auto shares = intersect.empty() ? std::vector<double>{} : shared_volumes(corners, intersect, CONTACT);
        std::vector<double> pair_shares(pairs.size(), 0);
        for (std::size_t k = 0; k < intersect.size(); ++k) pair_shares[intersect_of[k]] += shares[k];

        std::vector<Pair> out;
        for (std::size_t n = 0; n < pairs.size(); ++n) {
            const auto [a, b] = pairs[n];
            const double share = pair_shares[n];
            const double limit = shared_limit(groups[a].volume + groups[b].volume, std::fmin(groups[a].volume, groups[b].volume));
            const double gap = gaps[n];
            const char* sits = share > limit ? "shares" : gap <= CONTACT ? "touches" : gap <= SEAT ? "near" : "apart";
            out.push_back({a, b, sits, std::round(share * 100) / 100, std::string(sits) == "shares" ? 0.0 : std::round(gap * 1000) / 1000});
        }
        return out;
    };
    now.pairs = weighed(near);
    if (!was.is_object()) {
        out.set("sitting", json_of(now));
        return;
    }

    const Seated defaults = seated_of(was);
    const auto wk = keys_of(defaults.names);
    struct Judged {
        Seated now;
        Json said;
        std::size_t otherwise;
    };
    // The setting held to the defaults, its pieces by their keys there.
    const auto judged = [&](const std::vector<std::string>& nk) {
        std::map<std::string, std::size_t> at;
        for (std::size_t i = 0; i < nk.size(); ++i) at.emplace(nk[i], i);
        std::set<Pieces> far;
        const auto ask = [&](const std::string& x, const std::string& y) {
            const auto a = at.find(x), b = at.find(y);
            if (a == at.end() || b == at.end() || !groups[a->second].box || !groups[b->second].box || !apart(a->second, b->second)) return;
            far.insert(std::minmax(a->second, b->second));
        };
        // Each two pieces that sit together at the defaults, weighed whatever their boxes' gap.
        for (const Pair& p : defaults.pairs)
            if (p.sits != "apart") ask(wk[p.a], wk[p.b]);
        // And each two a piece the setting takes out held together, however far apart they are now.
        const std::vector<Held> held = held_through(defaults, wk, std::set<std::string>(nk.begin(), nk.end()));
        for (const Held& h : held) ask(h.a, h.b);
        std::vector<std::size_t> in;
        for (const auto& [a, b] : far) in.insert(in.end(), {a, b});
        plant(in);
        Judged j{now, {}, 0};
        for (Pair& p : weighed({far.begin(), far.end()})) j.now.pairs.push_back(std::move(p));
        std::sort(j.now.pairs.begin(), j.now.pairs.end(), [](const Pair& x, const Pair& y) { return std::tie(x.a, x.b) < std::tie(y.a, y.b); });
        // Only where a piece the setting takes out held two together is it asked what holds them now.
        std::tie(j.said, j.otherwise) = otherwise_of(defaults, wk, j.now, nk, held.empty() ? std::vector<std::pair<std::string, std::string>>{} : held_by_bought(objects, group_of, nk, bought));
        return j;
    };
    const auto named = keys_of(now.names);
    Judged best = judged(named);
    // Pieces of a kind sit otherwise only where telling them apart by their places does not have them sit as they did.
    if (best.otherwise && defaults.places.size() == wk.size())
        if (const auto placed = keys_by_place(defaults, wk, now, named); placed != named)
            if (Judged other = judged(placed); other.otherwise < best.otherwise) best = std::move(other);
    out.set("sitting", json_of(best.now));
    out.set("otherwise", std::move(best.said));
}

cadeng::Out left_behind(cadeng::Job& job) {
    const Value& args = job.args();
    Reader read(job);
    const auto objects = read.meshes(args[0]);
    const Value ask = args[1];
    const auto ids_of = [](const Value& v) {
        std::vector<std::size_t> out;
        for (std::size_t i = 0; i < v.size(); ++i) out.push_back(static_cast<std::size_t>(v[i].number()));
        return out;
    };
    const auto printed = static_cast<std::size_t>(ask["printed"].number());
    const auto bought_of = ids_of(ask["boughtOf"]);
    const auto fixed = ids_of(ask["fixed"]);

    const std::size_t count = objects.size();
    std::vector<std::optional<std::array<double, 6>>> boxes(count);
    tbb::parallel_for(std::size_t(0), count, [&](std::size_t i) {
        if (objects[i]->count) boxes[i] = box_of(*objects[i]);
    });
    // A support made with the part comes off it, so nothing sits in it: as good as not there.
    for (const std::size_t i : ids_of(ask["supports"])) boxes[i].reset();
    // What each bought solid may sit against, by their boxes; whether it does, weighed once, where it is asked.
    std::vector<std::vector<std::size_t>> beside(count);
    for (std::size_t g = printed; g < count; ++g)
        for (std::size_t i = 0; i < count; ++i)
            if (i != g && boxes[g] && boxes[i] && box_gap(*boxes[g], *boxes[i]) <= SEAT) beside[g].push_back(i);
    std::vector<std::optional<Bvh>> trees(count);
    const auto tree = [&](std::size_t i) -> const Bvh& {
        if (!trees[i]) trees[i].emplace(std::span<const double>(objects[i]->tris.data(), objects[i]->count * 9));
        return *trees[i];
    };
    std::map<std::pair<std::size_t, std::size_t>, bool> weighed;
    const auto sits = [&](std::size_t a, std::size_t b) {
        const auto key = std::minmax(a, b);
        const auto it = weighed.find(key);
        return it != weighed.end() ? it->second : weighed.emplace(key, seated(*objects[a], tree(a), *objects[b], tree(b))).first->second;
    };
    const auto sits_against = [&](const std::vector<std::size_t>& solids, const auto& among) {
        for (const std::size_t g : solids)
            for (const std::size_t i : beside[g])
                if (among(i) && sits(g, i)) return true;
        return false;
    };
    const auto reach = [](const std::array<double, 6>& box) { return std::hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]); };

    Json found = Json::array();
    for (std::size_t p = 0; p < ask["poses"].size(); ++p) {
        const Value pose = ask["poses"][p];
        const auto gear = ids_of(pose["gear"]);
        const bool print = pose["print"].is_bool() && pose["print"].boolean();
        std::set<std::size_t> said;
        for (std::size_t k = 0; k < pose["moved"].size(); ++k) {
            std::vector<char> moves(count, 0), holds(count, 0);
            for (const std::size_t i : ids_of(pose["moved"][k])) moves[i] = 1;
            for (std::size_t i = 0; i < printed; ++i) holds[i] = !moves[i];
            for (const std::size_t i : fixed) holds[i] = !moves[i];
            // What each thing bought has that the pose leaves where it is; one it moves any of goes its own way.
            std::map<std::size_t, std::vector<std::size_t>> loose;
            for (const std::size_t g : gear)
                if (boxes[g]) loose[bought_of[g - printed]].push_back(g);
            std::erase_if(loose, [&](const auto& one) { return said.count(one.first) || std::any_of(one.second.begin(), one.second.end(), [&](std::size_t g) { return moves[g]; }); });
            // Held by what stays: a printed piece, a part that is fixed, or another bought part those hold, as a shaft in the bearings of a wall.
            for (bool grew = true; grew;) {
                grew = false;
                for (auto it = loose.begin(); it != loose.end();) {
                    if (sits_against(it->second, [&](std::size_t i) { return holds[i]; })) {
                        for (const std::size_t g : it->second) holds[g] = 1;
                        it = loose.erase(it);
                        grew = true;
                    } else {
                        ++it;
                    }
                }
            }
            // The rest by what of it sits together, a magnet and the plate behind it, each lot left behind as one.
            while (!loose.empty()) {
                std::vector<std::size_t> lot{loose.begin()->first}, solids = loose.begin()->second;
                loose.erase(loose.begin());
                for (bool grew = true; grew;) {
                    grew = false;
                    for (auto it = loose.begin(); it != loose.end();) {
                        if (sits_against(it->second, [&](std::size_t i) { return std::find(solids.begin(), solids.end(), i) != solids.end(); })) {
                            lot.push_back(it->first);
                            solids.insert(solids.end(), it->second.begin(), it->second.end());
                            it = loose.erase(it);
                            grew = true;
                        } else {
                            ++it;
                        }
                    }
                }
                std::optional<std::size_t> host;
                double widest = 0;
                for (std::size_t i = 0; i < printed; ++i) {
                    if (!moves[i] || !sits_against(solids, [&](std::size_t j) { return j == i; })) continue;
                    if (!host) host = i;
                    widest = std::fmax(widest, reach(*boxes[i]));
                }
                if (!host) continue;
                std::array<double, 6> box = *boxes[solids[0]];
                for (const std::size_t g : solids) box = join_box(box, *boxes[g]);
                // Longer than each piece that moves off it, it is what they come off or turn on: a camera under its shutter, a rod through its blocks. A print takes along whatever it closes over.
                if (!print && reach(box) > widest) continue;
                said.insert(lot.begin(), lot.end());
                found.push(Json::Object{{"pose", static_cast<double>(p)}, {"host", static_cast<double>(*host)}, {"gear", Json::Array(lot.begin(), lot.end())}});
            }
        }
    }
    return found;
}

}  // namespace cad
