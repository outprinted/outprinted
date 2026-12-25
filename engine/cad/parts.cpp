// The objects of a print (parts.hpp).
#include "parts.hpp"

#include <algorithm>
#include <iterator>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <unordered_map>

#include "core/mesh.hpp"
#include "core/text.hpp"
#include "measure.hpp"

namespace cad {

using namespace cadeng;

namespace {

std::string hex(Color c) { return c ? hex_of(c) : ""; }

/// The material triangle `t`'s face is given, as its program wrote it; none where it gives none.
const std::string* own_material(const Mesh& m, std::size_t t) {
    if (!m.faces || !m.materials) return nullptr;
    const std::int32_t f = (*m.faces)[t];
    if (f < 0 || static_cast<std::size_t>(f) >= m.materials->size()) return nullptr;
    const auto& material = (*m.materials)[static_cast<std::size_t>(f)];
    return material && !trim(*material).empty() ? material.get() : nullptr;
}

/// What tells a triangle's filament from another's: its color, and its material, its own or else `rest_upper`, in uppercase.
std::string filament_key(Color color, const std::string* own, const std::string& rest_upper) {
    const std::string material = own ? upper(std::string(trim(*own))) : rest_upper;
    return material.empty() ? hex(color) : hex(color) + "\n" + material;
}

/// One shell of a mesh of one color and material: its color, its filament (`filament_key`), the volume it encloses, whether every edge of it is used an even number of times (a solid), and its box.
struct Shell {
    std::size_t index;
    Color color = 0;
    std::string filament;
    double volume = 0;
    bool closed = true;
    Vec3 min = lowest(), max = highest();
};

struct Shells {
    std::vector<std::int32_t> shell;
    std::vector<Shell> shells;
    /// Distinct filament keys (index 0 is always empty string) and per-triangle index into `filaments`.
    std::vector<std::string> filaments;
    std::vector<std::int32_t> tri_filament;
};

/// A mesh's shells: its bodies, a body of one color and material each.
Shells color_shells(const Mesh& m, const std::optional<std::string>& rest) {
    const std::string rest_upper = rest ? upper(std::string(*rest)) : std::string();
    std::vector<std::string> filaments{""};
    std::map<std::string, std::int32_t> palette{{"", 0}};
    struct Key {
        Color color;
        const std::string* own;
        bool operator==(const Key&) const = default;
    };
    struct KeyHash {
        std::size_t operator()(const Key& k) const {
            return std::hash<Color>{}(k.color) ^ (std::hash<const std::string*>{}(k.own) * 0x9E3779B97F4A7C15ULL);
        }
    };
    // Memoize (color, face material pointer) -> filament index so large meshes avoid per-triangle mutex locks and string copies.
    std::unordered_map<Key, std::int32_t, KeyHash> seen_key;
    std::vector<std::int32_t> tri_filament(m.count, 0);
    for (std::size_t t = 0; t < m.count; ++t) {
        const Key k{m.colors[t], own_material(m, t)};
        auto [it, fresh] = seen_key.try_emplace(k, 0);
        if (fresh) {
            std::string f = filament_key(k.color, k.own, rest_upper);
            auto [pit, pfresh] = palette.try_emplace(f, static_cast<std::int32_t>(filaments.size()));
            if (pfresh) filaments.push_back(std::move(f));
            it->second = pit->second;
        }
        tri_filament[t] = it->second;
    }
    const auto colors = static_cast<std::int64_t>(filaments.size());
    const Bodies b = bodies_by(m, [&](std::size_t t, std::int32_t vertex) {
        return static_cast<std::int64_t>(vertex) * colors + tri_filament[t];
    });
    Shells out{b.body, {}, std::move(filaments), std::move(tri_filament)};
    for (std::int32_t i = 0; i < b.count; ++i) out.shells.push_back({static_cast<std::size_t>(i)});
    for (std::size_t t = 0; t < m.count; ++t) {
        Shell& s = out.shells[static_cast<std::size_t>(b.body[t])];
        s.color = m.colors[t];
        s.filament = out.filaments[static_cast<std::size_t>(out.tri_filament[t])];
        s.volume += tet_volume(m.tris.data(), t);
        grow_box(s.min, s.max, m.tris.data(), t);
    }
    const Weld& w = m.weld();
    std::vector<std::pair<std::int32_t, int>> uses;
    for (std::size_t e = 0; e < w.edges(); ++e) {
        uses.clear();
        for (auto c = static_cast<std::size_t>(w.start[e]); c < static_cast<std::size_t>(w.start[e + 1]); ++c) {
            const std::int32_t s = b.body[static_cast<std::size_t>(w.corners[c]) / 3];
            const auto it = std::find_if(uses.begin(), uses.end(), [&](const auto& u) { return u.first == s; });
            if (it == uses.end()) uses.emplace_back(s, 1);
            else ++it->second;
        }
        for (const auto& [s, used] : uses)
            if (used % 2) out.shells[static_cast<std::size_t>(s)].closed = false;
    }
    for (Shell& s : out.shells) s.volume = std::abs(s.volume);
    return out;
}

double volume_of(const std::vector<const Shell*>& g) {
    double n = 0;
    for (const Shell* s : g) n = n + s->volume;
    return n;
}

/// The shells that touch, within CONTACT, as one piece each, the largest of each first and the largest piece first.
std::vector<std::vector<const Shell*>> group_shells(const std::vector<Shell>& shells) {
    UnionFind uf(shells.size());
    for (std::size_t i = 0; i < shells.size(); ++i)
        for (std::size_t j = i + 1; j < shells.size(); ++j) {
            const Shell &a = shells[i], &b = shells[j];
            bool apart = false;
            for (int k = 0; k < 3; ++k)
                if (a.min[k] > b.max[k] + CONTACT || b.min[k] > a.max[k] + CONTACT) {
                    apart = true;
                    break;
                }
            if (!apart) uf.unite(static_cast<std::int32_t>(i), static_cast<std::int32_t>(j));
        }
    std::vector<std::vector<const Shell*>> groups;
    std::map<std::int32_t, std::size_t> at;
    for (std::size_t i = 0; i < shells.size(); ++i) {
        const auto [it, fresh] = at.try_emplace(uf.find(static_cast<std::int32_t>(i)), groups.size());
        if (fresh) groups.emplace_back();
        groups[it->second].push_back(&shells[i]);
    }
    for (auto& g : groups) std::stable_sort(g.begin(), g.end(), [](const Shell* a, const Shell* b) { return larger_first(a->volume, b->volume); });
    std::stable_sort(groups.begin(), groups.end(), [](const auto& a, const auto& b) { return larger_first(volume_of(a), volume_of(b)); });
    return groups;
}

/// Each filament's slot, of a color and a material, the one with the most material across the meshes first.
std::vector<std::string> filament_slots(const std::vector<Shells>& all_shells) {
    std::vector<std::pair<std::string, double>> by;
    for (const Shells& cs : all_shells)
        for (const Shell& s : cs.shells) {
            const std::string& k = s.filament;
            const auto it = std::find_if(by.begin(), by.end(), [&](const auto& x) { return x.first == k; });
            if (it == by.end()) by.emplace_back(k, 0 + s.volume);
            else it->second += s.volume;
        }
    std::stable_sort(by.begin(), by.end(), [](const auto& a, const auto& b) { return larger_first(a.second, b.second); });
    std::vector<std::string> out;
    for (const auto& [k, _] : by) out.push_back(k);
    return out;
}

double slot_of(const std::vector<std::string>& slots, const std::string& k) {
    const auto it = std::find(slots.begin(), slots.end(), k);
    return it == slots.end() ? 0 : static_cast<double>(it - slots.begin() + 1);
}

/// A mesh's objects. With `together`, all shells stay in one PrintObject so print-in-place pieces are never split apart on the plate.
void print_parts(const Mesh& m, const Shells& cs, const std::string& title_given, const std::vector<std::string>& slots, std::vector<PrintObject>& out, bool together) {
    if (m.count == 0) return;
    std::vector<double> slot_by_fil(cs.filaments.size());
    for (std::size_t i = 0; i < cs.filaments.size(); ++i) slot_by_fil[i] = slot_of(slots, cs.filaments[i]);
    std::vector<std::vector<const Shell*>> groups;
    if (together) {
        std::vector<const Shell*> all;
        all.reserve(cs.shells.size());
        for (const Shell& s : cs.shells) all.push_back(&s);
        std::stable_sort(all.begin(), all.end(), [](const Shell* a, const Shell* b) { return larger_first(a->volume, b->volume); });
        if (!all.empty()) groups.push_back(std::move(all));
    } else {
        groups = group_shells(cs.shells);
    }
    const std::string trimmed(trim(title_given));
    const std::string title = trimmed.empty() ? "part" : trimmed;
    for (std::size_t n = 0; n < groups.size(); ++n) {
        const auto& group = groups[n];
        std::size_t closed = 0;
        std::set<Color> colors;
        for (const Shell* s : group) closed += s->closed, colors.insert(s->color);
        const bool painted = closed > 0 && closed < group.size() && colors.size() > 1;
        const Shell* carrier = group[0];
        for (const Shell* s : group)
            if (s->closed) {
                carrier = s;
                break;
            }
        std::vector<std::pair<const Shell*, std::vector<std::size_t>>> parts;
        for (const Shell* s : group) {
            const Shell* own = s->closed ? s : carrier;
            const auto it = std::find_if(parts.begin(), parts.end(), [&](const auto& p) { return p.first->filament == own->filament; });
            if (it == parts.end()) parts.push_back({own, {s->index}});
            else it->second.push_back(s->index);
        }
        std::vector<PrintPart> built;
        for (const auto& [shell, members] : parts) {
            const std::set<std::size_t> keep(members.begin(), members.end());
            const std::string k = hex(shell->color);
            MeshData md;
            std::vector<double> paint;
            const double extruder = slot_of(slots, shell->filament);
            bool repainted = false;
            // Its own material, as the program first wrote it; none where it prints in the rest's.
            std::optional<std::string> material;
            for (std::size_t t = 0; t < m.count; ++t) {
                if (!keep.count(static_cast<std::size_t>(cs.shell[t]))) continue;
                for (int c = 0; c < 9; ++c) md.tris.push_back(f32(m.tris[t * 9 + static_cast<std::size_t>(c)]));
                md.colors.push_back(m.colors[t]);
                const auto fi = static_cast<std::size_t>(cs.tri_filament[t]);
                const double slot = slot_by_fil[fi];
                repainted = repainted || slot != extruder;
                paint.push_back(slot);
                if (!material) {
                    if (const std::string* own = own_material(m, t); own && cs.filaments[fi] == shell->filament) material = std::string(trim(*own));
                }
            }
            md.count = md.colors.size();
            built.push_back(PrintPart{
                (k.empty() ? std::string("bare") : k) + (material ? " " + *material : ""),
                k.empty() ? std::nullopt : std::optional<std::string>(k),
                material,
                extruder,
                make(std::move(md)),
                repainted ? std::optional<std::vector<double>>(std::move(paint)) : std::nullopt,
            });
        }
        out.push_back(PrintObject{groups.size() > 1 ? title + " " + number_text(static_cast<double>(n + 1)) : title, std::move(built), painted || (closed == 0 && colors.size() > 1)});
    }
}

/// The object of `out` from `first` on that a mesh lies nearest, and how far from it, mm.
std::pair<std::size_t, double> nearest_object(const std::vector<PrintObject>& out, std::size_t first, const Mesh& mesh) {
    const auto tree_of = [](const Mesh& m) { return Bvh(std::span<const double>(m.tris.data(), m.count * 9)); };
    const auto box = box_of(mesh);
    const Bvh tree = tree_of(mesh);
    std::size_t at = first;
    double nearest = INF;
    for (std::size_t k = first; k < out.size(); ++k)
        for (const PrintPart& p : out[k].parts) {
            if (p.support || box_gap(box, box_of(*p.mesh)) >= nearest) continue;
            if (const double gap = tree.distance_to(tree_of(*p.mesh)); gap < nearest) at = k, nearest = gap;
        }
    return {at, nearest};
}

/// What prints for an object, a support of it or a blank laid into it, as a part named `name`: in the object's filament, or in one of its own where its program gives it a material the object is not of, which is then a slot after the rest's.
PrintPart part_for(const PrintObject& object, std::string name, const Mesh& mesh, const std::optional<std::string>& rest, std::vector<std::string>& slots) {
    const PrintPart& of = object.parts[0];
    PrintPart part{std::move(name), of.color, of.material, of.extruder, nullptr, std::nullopt};
    const std::string* own = own_material(mesh, 0);
    MeshData md;
    md.count = mesh.count;
    if (own && upper(std::string(trim(*own))) != upper(std::string(trim(of.material ? *of.material : rest.value_or(""))))) {
        const std::string k = hex(mesh.colors[0]), filament = filament_key(mesh.colors[0], own, "");
        if (std::find(slots.begin(), slots.end(), filament) == slots.end()) slots.push_back(filament);
        part.color = k.empty() ? std::nullopt : std::optional<std::string>(k);
        part.material = std::string(trim(*own));
        part.extruder = slot_of(slots, filament);
        md.colors = mesh.colors;
    } else {
        md.colors.assign(mesh.count, of.color ? color_of(*of.color) : 0);
    }
    md.tris.reserve(mesh.count * 9);
    for (std::size_t i = 0; i < mesh.count * 9; ++i) md.tris.push_back(f32(mesh.tris[i]));
    part.mesh = make(std::move(md));
    return part;
}

}  // namespace

std::vector<PrintObject> print_objects(const std::vector<PrintMesh>& meshes, const std::optional<std::string>& rest) {
    // Compute color shells once per mesh and reuse them for both global filament slot ordering and per-mesh splitting.
    std::vector<Shells> all_shells;
    all_shells.reserve(meshes.size());
    for (const auto& m : meshes) all_shells.push_back(color_shells(*m.mesh, rest));
    auto slots = filament_slots(all_shells);
    std::vector<PrintObject> out;
    for (std::size_t i = 0; i < meshes.size(); ++i) {
        const std::size_t first = out.size();
        print_parts(*meshes[i].mesh, all_shells[i], meshes[i].name, slots, out, meshes[i].together);
        // Release each mesh's shells as soon as its objects are built so peak memory stays bounded to one mesh at a time.
        all_shells[i] = Shells{};
        for (std::size_t k = first; k < out.size(); ++k) out[k].mesh = i;
        if (first == out.size()) continue;
        for (const MeshP& support : meshes[i].supports) {
            if (!support->count) continue;
            const auto [k, gap] = nearest_object(out, first, *support);
            PrintPart part = part_for(out[k], support->name.value_or("support"), *support, rest, slots);
            part.support = gap;
            out[k].parts.push_back(std::move(part));
        }
        for (const PrintMesh::Blank& blank : meshes[i].blanks) {
            if (!blank.mesh->count) continue;
            PrintObject& into = out[nearest_object(out, first, *blank.inside).first];
            into.blanks.push_back({part_for(into, blank.name, *blank.mesh, rest, slots), blank.inside, blank.z});
        }
    }
    return out;
}

void add_blanks(std::vector<PrintObject>& objects) {
    std::vector<PrintObject> each;
    for (const PrintObject& o : objects)
        for (const PrintBlank& b : o.blanks) each.push_back({b.part.name, {b.part}, false, {}, true, o.mesh});
    std::move(each.begin(), each.end(), std::back_inserter(objects));
}

}  // namespace cad
