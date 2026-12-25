// A print as a Bambu Studio project (print.hpp): its objects laid out on as
// many of a printer's plates as they take, each standing where a settings
// file had it where it still fits there, with a prime tower's room where
// it prints in more than one filament, and the pauses for the bought parts
// it closes over and the heights the program asks (the plan); and the
// project's files, each part a 3MF of any slicer's (core/threemf.hpp), the
// rest Bambu Studio's own: its plates, its objects' and parts' settings,
// the project's settings, a filament per color and material (a part's own
// where its program gives it one, else the print's), pauses and color
// changes, variable layers and settings for ranges of heights. A plate's
// variable layers, the layers the slicer cuts, which a pause is placed on,
// and what is flushed between its filaments, are asked of the code ported
// from OrcaSlicer (ported.cpp).
#include <algorithm>
#include <cmath>
#include <format>
#include <map>
#include <numbers>
#include <numeric>
#include <set>

#include "core/threemf.hpp"
#include "core/zip.hpp"
#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

const FilamentIds& ids_of(const std::string& material, const std::vector<FilamentIds>& catalog) {
    for (const FilamentIds& i : catalog)
        if (material == i.material) return i;
    throw std::runtime_error("the export has no filament of " + material);
}

/// The room a plate keeps for its prime tower, mm, at the least: a two-color tower at the standard layer, with its brim and margin.
constexpr double TOWER = 45;

/// Conservative prime-tower depth floor for stability at `height`, mm (6:1 height-to-depth margin over a 5 mm base, capped at 60 mm).
double tower_depth(double height) {
    return std::fmax(5.0, std::fmin(60.0, 5.0 + std::fmax(0.0, height) / 6.0));
}

/// What a change flushed in the towers measured below, mm³, the least a tower's room is made for; and OrcaSlicer's share of it that it flushes (flush_multiplier).
constexpr double FLUSH = 280, FLUSHED = 0.3;

/// The room a plate keeps for its prime tower, mm, where it prints in `filaments`, its thinnest layer `thinnest` and its
/// tallest piece needing a tower `depth` deep to stand (`tower_depth`). The slicers' towers have rib walls: a square whose
/// area grows with what each layer's changes purge into it, so with the filaments and with thinner layers, and as deep as a
/// tower that tall needs. In OrcaSlicer's G-code, for 2 to 16 colors at 0.08 to 0.28 mm, its side inside its brim stayed
/// under √(230 + 450·(n − 1)·0.2/h), 49 mm with its brim for five colors, which crossed the first piece where every plate
/// kept 45 whatever its filaments; and beside a 150 mm piece under that depth and 5. The room is that side, its 3 mm brim
/// each way and the margin to the inset.
double tower_for(double thinnest, const Nozzle& nozzle, double filaments, double depth, double max_flush) {
    const double h = std::isfinite(thinnest) && thinnest > 0.01 ? thinnest : 0.2;
    const double thinner = std::fmax(1, nozzle.height / h);
    const double flush_scale = std::fmax(0.0, max_flush) / FLUSH;
    const double side = std::fmax(std::sqrt(std::fmax(0.0, 230 + 450 * std::fmax(0.0, filaments - 1) * thinner * flush_scale)), depth + 5);
    return std::fmax(TOWER * std::sqrt(thinner), side + 8);
}
/// How far the room keeps the tower from its edge, mm.
constexpr double TOWER_INSET = (TOWER - 35) / 2;

/// How far OrcaSlicer's own tower reaches past the box it is built in, mm: the end of a rib wall, 8 mm across at a corner
/// (wipe_tower_rib_width), 4 out where the box is flat, its 3 mm brim and half a line.
constexpr double OWN_REACH = 7.5;

/// The width, mm, the export builds the prime tower at for a printer of any make but Bambu Lab (prime_tower_width), whose
/// tower OrcaSlicer builds its own way (WipeTower2: Print::wipe_tower_type gives Bambu's printers their own): a box that
/// wide, as deep as the changes of filament on its fullest layer fill with lines across it, each change's rounded up to a
/// whole line. A change purges there at the most its flush, by OrcaSlicer's share of it, in lines half a
/// millimeter wide (a 0.4 nozzle's, by 1.25), and rams 50 mm³ before it (its filaments' filament_ramming_parameters at the
/// most) in lines 2.5 times that, each line as long as its volume_to_length makes it at the thinnest layer; so the box is
/// square where each layer changes once for each filament but one, the most a part in `filaments` changes.
double own_tower(double thinnest, double filaments, double max_flush) {
    constexpr double LINE = 0.5, RAMMED = 50, RAM_LINE = 2.5 * LINE;
    const double h = std::isfinite(thinnest) && thinnest > 0.01 ? thinnest : 0.2;
    const double purged = std::fmax(0.0, max_flush) * FLUSHED;
    const auto area = [&](double volume, double line) {
        const double denom = std::fmax(1e-6, h * (line - h * (1 - std::numbers::pi / 4)));
        return volume * line / denom;
    };
    const double changes = std::fmax(0.0, filaments - 1);
    return std::ceil(std::sqrt(changes * (area(purged, LINE) + area(RAMMED, RAM_LINE))) + (LINE + RAM_LINE) * changes + 2);
}
/// The gap between pieces on a plate, and with supports, mm; how much a piece's height may differ from its settings file's object's for what the file ties to heights to hold.
constexpr double GAP = 5, SUPPORT_GAP = 15, SAME_HEIGHT = 0.05;

const std::string BAMBU_VERSION = "02.00.00.00";
/// The identity transform, in the two spellings 3MF and Bambu's own config use.
const std::string IDENTITY_12 = "1 0 0 0 1 0 0 0 1 0 0 0";
const std::string IDENTITY_16 = "1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1";

/// The material a program's word names, in whatever case it is written (group.ts materialOf): none where the export has no filament of it.
const FilamentIds* named_ids(const std::string& material, const std::vector<FilamentIds>& catalog) {
    const std::string asked = upper(std::string(trim(material)));
    for (const FilamentIds& i : catalog)
        if (upper(i.material) == asked) return &i;
    return nullptr;
}

/// To 0.1 µm, -0 and NaN as 0.
double tidy(double v) {
    const double r = std::round(v * 1e4) / 1e4;
    return r == 0 || std::isnan(r) ? 0 : r;
}

struct Box {
    Vec3 min = lowest(), max = highest();
};

Box box_of(const std::vector<MeshP>& meshes) {
    Box b;
    for (const MeshP& m : meshes)
        for (std::size_t t = 0; t < m->count; ++t) grow_box(b.min, b.max, m->tris.data(), t);
    return b;
}

/// The support material's filament a print takes, where the program names one: its material, or none.
std::optional<std::string> support_of(const Settings& print) {
    if (print.supports.value_or(false) && print.support_material && !print.support_material->empty()) return print.support_material;
    return std::nullopt;
}

/// What Bambu Studio sets for a support material in `slot`: the interface in it, with no gap over
/// it. PLA under TPU is the whole support, base too, flush beside the part (SupportComboAdvisor.cpp,
/// Tab.cpp's "use PLA for both support interface and support base"): a TPU base at no distance
/// fused to a TPU part's walls and tore out of its ports, and Bambu's TPU guide
/// has PLA the support filament for TPU. Under PETG the interface alone, as Bambu's support wiki
/// pairs them, so only the layers with interface change filament.
Pairs support_settings(double slot, bool under_tpu) {
    Pairs out{{"support_interface_filament", number_text(slot)}, {"support_top_z_distance", "0"}, {"support_interface_spacing", "0"}, {"support_interface_pattern", "rectilinear_interlaced"}};
    if (under_tpu) out.emplace_back("support_filament", number_text(slot)), out.emplace_back("support_object_xy_distance", "0");
    return out;
}

/// Settings as Bambu Studio's config lists them: a metadata line each.
std::string metadata(const Json& set) {
    std::string out;
    if (!set.is_object()) return out;
    for (const auto& [key, value] : set.members())
        if (!value.absent()) out += "<metadata key=\"" + escape_xml(key) + "\" value=\"" + escape_xml(setting_text(value)) + "\"/>";
    return out;
}

/// Whether a triangle of the mesh, moved by `by`, seen from above, meets the rectangle [x0, y0, x1, y1]: apart only where one of the triangle's edges, or the rectangle's sides, separates them.
bool footprint_meets(const Mesh& mesh, const std::array<double, 2>& by, const std::array<double, 4>& r) {
    const double *t = mesh.tris.data(), x0 = r[0], y0 = r[1], x1 = r[2], y1 = r[3];
    double px[3], py[3];
    for (std::size_t k = 0; k < mesh.count * 9; k += 9) {
        for (std::size_t v = 0; v < 3; ++v) px[v] = t[k + v * 3] + by[0], py[v] = t[k + v * 3 + 1] + by[1];
        if (std::fmax(std::fmax(px[0], px[1]), px[2]) <= x0 || std::fmin(std::fmin(px[0], px[1]), px[2]) >= x1 || std::fmax(std::fmax(py[0], py[1]), py[2]) <= y0 || std::fmin(std::fmin(py[0], py[1]), py[2]) >= y1) continue;
        bool apart = false;
        for (std::size_t e = 0; e < 3 && !apart; ++e) {
            const double ax = px[e], ay = py[e], bx = px[(e + 1) % 3], byy = py[(e + 1) % 3];
            if (ax == bx && ay == byy) continue;
            const auto side = [&](double x, double y) { return (x - ax) * (byy - ay) + (y - ay) * (ax - bx); };
            const double third = side(px[(e + 2) % 3], py[(e + 2) % 3]);
            const double c[4] = {side(x0, y0), side(x0, y1), side(x1, y0), side(x1, y1)};
            const double most = std::fmax(std::fmax(c[0], c[1]), std::fmax(c[2], c[3])), least = std::fmin(std::fmin(c[0], c[1]), std::fmin(c[2], c[3]));
            apart = most <= std::fmin(0, third) || least >= std::fmax(0, third);
        }
        if (!apart) return true;
    }
    return false;
}

/// The plate's first corner, of the back two then the front two, whose room for the tower, with its gap, no piece's footprint meets.
std::optional<std::array<double, 2>> clear_corner(const std::vector<MeshP>& meshes, const std::array<double, 2>& by, double width, double depth, double room, double gap) {
    const std::array<std::array<double, 2>, 4> corners = {{{width - room, depth - room}, {0, depth - room}, {width - room, 0}, {0, 0}}};
    for (const auto& [cx, cy] : corners) {
        const bool met = std::any_of(meshes.begin(), meshes.end(), [&](const MeshP& m) { return footprint_meets(*m, by, {cx - gap, cy - gap, cx + room + gap, cy + room + gap}); });
        if (!met) return std::array<double, 2>{cx, cy};
    }
    return std::nullopt;
}

struct Laid {
    struct One {
        int plate;
        std::array<double, 3> at;
    };
    std::vector<One> placed;
    std::vector<std::array<double, 2>> towers;
    std::vector<int> crowded;
    int plates = 0;
};

/// An object's corner as it is drawn, its footprint's size, and its height.
struct Sized {
    Vec3 min;
    std::array<double, 2> size;
    double height = 0;
};

/// What an object or a tower takes of a plate.
struct Spot {
    int plate = -1;
    double x = 0, y = 0;
    std::array<double, 2> size{0, 0};
};

/// The lowest then leftmost place on a plate for a piece of this size, a gap from all that is `on` it; none where it has none.
std::optional<std::array<double, 2>> room_between(std::vector<Spot> on, const std::array<double, 2>& size, double width, double depth, double gap) {
    std::sort(on.begin(), on.end(), [](const Spot& a, const Spot& b) { return a.x < b.x; });
    std::vector<double> floors{0};
    for (const Spot& s : on) floors.push_back(s.y + s.size[1] + gap);
    std::sort(floors.begin(), floors.end());
    for (const double y : floors) {
        double x = 0;
        for (const Spot& s : on) {
            if (s.y >= y + size[1] + gap || y >= s.y + s.size[1] + gap) continue;
            if (x + size[0] + gap <= s.x) break;
            x = std::fmax(x, s.x + s.size[0] + gap);
        }
        if (x + size[0] <= width && y + size[1] <= depth) return std::array<double, 2>{x, y};
    }
    return std::nullopt;
}

/// The objects laid out in this order on as many plates as they take, in rows and then in what room the rows leave, each
/// plate's centered, with the prime tower's room first on each where `tower`, the tower `inset` into it. In sequential
/// `by_object` mode, objects keep their given print order, an object taller than the gantry rod (`rod`) closes its Y row so
/// no later object collides with the rod, and an object taller than the top clearance (`lid`) prints last on its plate.
Laid laid_in(const std::vector<std::size_t>& order, const std::vector<std::vector<MeshP>>& objects, const std::vector<Sized>& boxes, const std::array<double, 3>& bed, std::optional<double> tower, double inset, double gap, bool by_object = false, double rod = 0, double lid = 0) {
    const double width = bed[0], depth = bed[1];
    std::vector<Spot> spots(boxes.size()), tower_spots;
    std::map<int, std::array<double, 2>> cornered;
    std::vector<int> crowded;
    int plate = -1, pieces = 0;
    double x = 0, y = 0, row = 0;
    bool in_rows = true, row_tall = false, plate_lid = false;
    const bool towered = tower && *tower != 0 && !std::isnan(*tower);
    const auto put = [&](const std::array<double, 2>& size) {
        if (x > 0 && x + size[0] > width) x = 0, y += row + gap, row = 0;
        const Spot spot{plate, x, y, size};
        x += size[0] + gap;
        row = std::fmax(row, size[1]);
        return spot;
    };
    const auto new_plate = [&] {
        ++plate, x = 0, y = 0, row = 0, pieces = 0, in_rows = true, row_tall = false, plate_lid = false;
        if (towered) tower_spots.push_back(put({*tower, *tower}));
    };
    const auto on_plate = [&](int p) {
        std::vector<Spot> on;
        for (const auto* list : {&spots, &tower_spots})
            for (const Spot& s : *list)
                if (s.plate == p) on.push_back(s);
        return on;
    };
    // A plate with its tower in a corner has that corner taken, and one whose piece runs off it is moved to center it.
    const auto between = [&](const std::array<double, 2>& size) -> std::optional<Spot> {
        for (int p = 0; p <= plate; ++p) {
            const std::vector<Spot> on = on_plate(p);
            if (cornered.count(p) || std::any_of(on.begin(), on.end(), [&](const Spot& s) { return s.x + s.size[0] > width || s.y + s.size[1] > depth; })) continue;
            if (const auto at = room_between(on, size, width, depth, gap)) return Spot{p, (*at)[0], (*at)[1], size};
        }
        return std::nullopt;
    };
    new_plate();
    for (const std::size_t i : order) {
        const double w = boxes[i].size[0], d = boxes[i].size[1], h = boxes[i].height;
        if (by_object) {
            if (plate_lid) {
                new_plate();
            } else if (row_tall) {
                x = 0, y += row + gap, row = 0, row_tall = false;
            }
            if (pieces > 0 && (x > 0 && x + w > width ? y + row + gap : y) + d > depth) new_plate();
            spots[i] = put(boxes[i].size);
            ++pieces;
            if (rod > 0 && h > rod) row_tall = true;
            if (lid > 0 && h > lid) plate_lid = true;
            continue;
        }
        if (cornered.count(plate) || !in_rows || (pieces > 0 && (x > 0 && x + w > width ? y + row + gap : y) + d > depth)) {
            if (const auto spot = between(boxes[i].size)) {
                spots[i] = *spot;
                in_rows = in_rows && spot->plate != plate;
                continue;
            }
            new_plate();
        }
        const bool beside = x + w <= width ? d <= depth : w <= width && row + gap + d <= depth;
        if (towered && pieces == 0 && !beside && w <= width && d <= depth) {
            const auto corner = clear_corner(objects[i], {(width - w) / 2 - boxes[i].min[0], (depth - d) / 2 - boxes[i].min[1]}, width, depth, *tower, gap);
            if (corner) {
                tower_spots.pop_back();
                spots[i] = {plate, 0, 0, boxes[i].size};
                cornered[plate] = *corner;
                ++pieces;
                continue;
            }
            crowded.push_back(static_cast<int>(i));
        }
        spots[i] = put(boxes[i].size);
        ++pieces;
    }
    Laid out;
    out.plates = plate + 1;
    std::vector<std::array<double, 2>> center;
    for (int p = 0; p < out.plates; ++p) {
        double right = -INF, back = -INF;
        for (const Spot& s : on_plate(p)) right = std::fmax(right, s.x + s.size[0]), back = std::fmax(back, s.y + s.size[1]);
        center.push_back({(width - right) / 2, (depth - back) / 2});
    }
    for (std::size_t i = 0; i < spots.size(); ++i) {
        const Spot& s = spots[i];
        const Vec3& min = boxes[i].min;
        out.placed.push_back({s.plate, {tidy(center[static_cast<std::size_t>(s.plate)][0] + s.x - min[0]), tidy(center[static_cast<std::size_t>(s.plate)][1] + s.y - min[1]), tidy(-min[2])}});
    }
    for (int p = 0; towered && p < out.plates; ++p) {
        if (const auto room = cornered.find(p); room != cornered.end()) {
            out.towers.push_back({tidy(room->second[0] + inset), tidy(room->second[1] + inset)});
            continue;
        }
        const Spot& s = *std::find_if(tower_spots.begin(), tower_spots.end(), [&](const Spot& t) { return t.plate == p; });
        out.towers.push_back({tidy(center[static_cast<std::size_t>(p)][0] + s.x + inset), tidy(center[static_cast<std::size_t>(p)][1] + s.y + inset)});
    }
    out.crowded = std::move(crowded);
    return out;
}

/// The objects laid out in the program's order, or the biggest first where that takes fewer plates: small pieces laid
/// before a big one leave it no room. In `by_object` mode, `given_order` (height tier then filament slot) is preserved so
/// sequential printing avoids gantry collisions and minimizes filament swaps.
Laid on_plates(const std::vector<std::vector<MeshP>>& objects, const std::array<double, 3>& bed, std::optional<double> tower, double inset, double gap, bool by_object = false, const std::vector<std::size_t>* given_order = nullptr, double rod = 0, double lid = 0) {
    std::vector<Sized> boxes;
    for (const auto& meshes : objects) {
        const Box b = box_of(meshes);
        boxes.push_back({b.min, {b.max[0] - b.min[0], b.max[1] - b.min[1]}, b.max[2] - b.min[2]});
    }
    std::vector<std::size_t> order;
    if (given_order && given_order->size() == objects.size()) {
        order = *given_order;
    } else {
        order.resize(objects.size());
        std::iota(order.begin(), order.end(), std::size_t{0});
    }
    Laid laid = laid_in(order, objects, boxes, bed, tower, inset, gap, by_object, rod, lid);
    if (by_object || laid.plates == 1) return laid;
    std::stable_sort(order.begin(), order.end(), [&](std::size_t a, std::size_t b) { return cadeng::less_double(boxes[b].size[0] * boxes[b].size[1], boxes[a].size[0] * boxes[a].size[1]); });
    Laid biggest = laid_in(order, objects, boxes, bed, tower, inset, gap);
    return biggest.plates < laid.plates ? biggest : laid;
}

/// The settings file's object a piece stands as: the one sharing more than half the smaller of their boxes, the most.
std::optional<int> stands_as(const Box& box, const std::vector<bambu::Placed>& objects) {
    const auto volume = [](const Vec3& min, const Vec3& max) {
        double v = 1;
        for (std::size_t k = 0; k < 3; ++k) v = v * std::fmax(0, max[k] - min[k]);
        return v;
    };
    std::optional<int> best;
    double most = 0.5;
    for (std::size_t i = 0; i < objects.size(); ++i) {
        const bambu::Placed& o = objects[i];
        Vec3 lo, hi;
        for (std::size_t k = 0; k < 3; ++k) lo[k] = std::fmax(box.min[k], o.min[k]), hi[k] = std::fmin(box.max[k], o.max[k]);
        const double of = volume(lo, hi) / std::fmax(1e-9, std::fmin(volume(box.min, box.max), volume(o.min, o.max)));
        if (of > most) best = static_cast<int>(i), most = of;
    }
    return best;
}

/// The materials an object prints in: its parts' filaments'.
std::set<std::string> materials_of(const Object& object, const std::vector<Slot>& slots) {
    std::set<std::string> out;
    for (const Part& p : object.parts)
        if (p.extruder >= 1 && p.extruder <= static_cast<double>(slots.size())) out.insert(slots[static_cast<std::size_t>(p.extruder) - 1].material);
    return out;
}

/// A profile up to its point at `z`, which it has (with_point); its first point alone where it has none.
std::vector<double> up_to(const std::vector<double>& profile, double z) {
    std::ptrdiff_t i = 0;
    while (static_cast<std::size_t>(i) < profile.size() && !(i % 2 == 0 && std::abs(profile[static_cast<std::size_t>(i)] - z) <= 1e-6)) ++i;
    if (static_cast<std::size_t>(i) == profile.size()) i = -1;
    // slice(0, i + 2): with no such point, slice(0, 1).
    const auto end = std::min<std::ptrdiff_t>(i + 2, static_cast<std::ptrdiff_t>(profile.size()));
    return {profile.begin(), profile.begin() + end};
}

/// The filaments an object prints in, by slot: its parts' and the slots they paint.
std::set<double> slots_of(const Object& object) {
    std::set<double> out;
    for (const Part& p : object.parts) {
        out.insert(p.extruder);
        if (p.paint) out.insert(p.paint->begin(), p.paint->end());
    }
    return out;
}

/// Effective sequential mode: Print tab choice over `# [Print]` over a settings file's process.
bool is_by_object(const Settings& print, const Presets* process) {
    if (const std::string* s = print.set_to("print_sequence")) return *s == "by object";
    if (print.print_sequence) return *print.print_sequence == "by object";
    if (process && process->changed["print_sequence"].is_string()) return process->changed["print_sequence"].string() == "by object";
    return false;
}

/// Primary filament slot of an object (1-based), for grouping sequential by-object prints to minimize swaps.
double primary_slot(const Object& object) { return object.parts.empty() ? 1.0 : object.parts[0].extruder; }

/// Height tier for sequential by-object ordering: 0 clears the gantry rod, 1 clears the top lid (needs its own Y row), 2 must print last on its plate.
int height_tier(double h, const HeadClearance& head) {
    if (head.lid > 0 && h > head.lid) return 2;
    if (head.rod > 0 && h > head.rod) return 1;
    return 0;
}

/// Sequential print order for a group's objects: shortest clearance tier first, grouped by filament slot to minimize swaps.
std::vector<std::size_t> sequential_order(const std::vector<std::vector<MeshP>>& of, const std::vector<double>& slots, const HeadClearance& head) {
    std::vector<double> heights(of.size());
    std::vector<int> tiers(of.size());
    for (std::size_t i = 0; i < of.size(); ++i) {
        const Box b = box_of(of[i]);
        heights[i] = b.max[2] - b.min[2];
        tiers[i] = height_tier(heights[i], head);
    }
    std::vector<std::size_t> order(of.size());
    std::iota(order.begin(), order.end(), std::size_t{0});
    // Pick the first tall piece's slot so matching short pieces print right before it, saving a filament swap.
    std::optional<double> bridge_slot;
    for (const int target : {1, 2}) {
        std::vector<std::size_t> tall;
        for (std::size_t i = 0; i < of.size(); ++i)
            if (tiers[i] == target) tall.push_back(i);
        if (tall.empty()) continue;
        std::stable_sort(tall.begin(), tall.end(), [&](std::size_t a, std::size_t b) {
            if (slots[a] != slots[b]) return slots[a] < slots[b];
            return cadeng::less_double(heights[a], heights[b]);
        });
        bridge_slot = slots[tall[0]];
        break;
    }
    std::stable_sort(order.begin(), order.end(), [&](std::size_t a, std::size_t b) {
        if (tiers[a] != tiers[b]) return tiers[a] < tiers[b];
        if (tiers[a] == 0 && bridge_slot) {
            const bool a_bridge = slots[a] == *bridge_slot, b_bridge = slots[b] == *bridge_slot;
            if (a_bridge != b_bridge) return !a_bridge;
        }
        if (tiers[a] < 2 && slots[a] != slots[b]) return slots[a] < slots[b];
        if (std::abs(heights[a] - heights[b]) > 1e-6) return cadeng::less_double(heights[a], heights[b]);
        return a < b;
    });
    return order;
}

}  // namespace

std::string profile_number(double v) { return std::format("{:.6f}", v); }

const std::string* Printer::filament(std::string_view material) const {
    for (const auto& [m, name] : filaments)
        if (m == material) return &name;
    return nullptr;
}

std::optional<bool> PieceOverride::supports() const {
    for (const auto& [k, v] : changed)
        if (k == "enable_support") return v != "0";
    return std::nullopt;
}

std::optional<bool> brim_of(std::string_view brim_type) {
    return brim_type == "auto_brim" ? std::nullopt : std::optional<bool>(brim_type != "no_brim" && brim_type != "inner_only");
}

std::optional<bool> PieceOverride::brim() const {
    for (const auto& [k, v] : changed)
        if (k == "brim_type") return brim_of(v);
    return std::nullopt;
}

const std::string* Settings::set_to(std::string_view key) const {
    for (const auto& [k, v] : changed)
        if (k == key) return &v;
    return nullptr;
}

Json Settings::left_of(const Json& own) const {
    Json out = Json::object();
    if (own.is_object())
        for (const auto& [k, v] : own.members())
            if (!sets(k) && !(k == "bed_type" && !bed.empty()) && !(k == "print_sequence" && print_sequence)) out.set(k, v);
    return out;
}

std::array<double, 2> plate_origin(double plate, double plates, const std::array<double, 2>& bed) {
    const double cols = std::ceil(std::sqrt(plates) - 1e-9);
    return {std::fmod(plate, cols) * bed[0] * 1.2, -std::floor(plate / cols) * bed[1] * 1.2};
}

PlatePlan only_plate(const PlatePlan& plan, int plate, const Printer& printer) {
    const auto at = static_cast<std::size_t>(plate);
    const auto [x, y] = plate_origin(plate, static_cast<double>(plan.plates.size()), {printer.bed[0], printer.bed[1]});
    PlatePlan out;
    for (const PlatePlan::Placed& p : plan.placed)
        if (p.plate == plate) {
            out.placed.push_back(p);
            out.placed.back().plate = 0;
            out.placed.back().at = {tidy(p.at[0] - x), tidy(p.at[1] - y), p.at[2]};
        }
    if (at < plan.towers.size()) out.towers = {plan.towers[at]};
    out.tower_width = plan.tower_width;
    out.plates = {plan.plates[at]};
    out.pauses = {plan.pauses[at]};
    return out;
}

Presets standard_process(const Printer& printer, const Nozzle& nozzle) { return Presets{printer.print, Json::object(), nozzle.standard(), {}, {}, {}, {}}; }

std::optional<std::string> material_of_type(const std::string& type, const std::vector<FilamentIds>& catalog) {
    for (const FilamentIds& i : catalog)
        if (type == i.type) return i.material;
    return std::nullopt;
}

std::optional<std::string> materials_refused(const std::vector<Object>& objects, const Printer* named, const std::vector<FilamentIds>& catalog) {
    // A bed alone has no filament presets to want: any material the export knows is laid out on it.
    const Printer* printer = named && named->presets() ? named : nullptr;
    for (const Object& o : objects)
        for (const Part& p : o.parts) {
            if (!p.material) continue;
            const FilamentIds* ids = named_ids(*p.material, catalog);
            if (!ids) {
                std::string known;
                for (const FilamentIds& i : catalog) known += (known.empty() ? "" : ", ") + i.material;
                return "the material \"" + *p.material + "\" a part of " + o.name + " is given is not a material the export knows: " + known;
            }
            if (const std::string* preset = printer ? printer->filament(ids->material) : nullptr; printer && (!preset || preset->empty())) {
                std::string has;
                for (const auto& [m, name] : printer->filaments)
                    if (!name.empty()) has += (has.empty() ? "" : ", ") + m;
                return "OrcaSlicer has no " + ids->material + " preset for the " + printer->name + ", which a part of " + o.name + " is given: give it " + has + ", or pick another printer";
            }
        }
    return std::nullopt;
}

std::vector<Slot> filament_slots(const std::vector<Object>& objects, const Printer* printer, const Settings& print, const Presets* process, const std::vector<FilamentIds>& catalog) {
    // colors[slot - 1], and owned[slot - 1] the material of its parts where it is their own: an index that is no array index sets nothing the arrays list.
    std::vector<std::optional<std::string>> colors, owned;
    const auto index_of = [&](double slot) -> std::optional<std::size_t> {
        if (!(slot >= 1 && slot == std::floor(slot))) return std::nullopt;
        const auto i = static_cast<std::size_t>(slot - 1);
        if (colors.size() <= i) colors.resize(i + 1), owned.resize(i + 1);
        return i;
    };
    // A part's own material is its slot's, and the slots it paints, which are of its solid.
    const auto own = [&](std::size_t i, const Part& part) {
        if (const FilamentIds* ids = part.material && !owned[i] ? named_ids(*part.material, catalog) : nullptr) owned[i] = ids->material;
    };
    for (const Object& o : objects)
        for (const Part& part : o.parts) {
            if (const auto i = index_of(part.extruder)) colors[*i] = part.color.value_or(std::string(BARE_HEX)), own(*i, part);
            for (std::size_t t = 0; part.paint && t < part.paint->size(); ++t) {
                const auto i = index_of((*part.paint)[t]);
                if (!i) continue;
                if (!colors[*i]) colors[*i] = part.mesh->colors[t] ? hex_of(part.mesh->colors[t]) : std::string(BARE_HEX);
                own(*i, part);
            }
        }
    const std::vector<Filament>* file = (!print.material || print.material->empty()) && process && process->filaments ? &*process->filaments : nullptr;
    // A settings file's filament is a color's that the program gives no material of its own.
    const auto from_file = [&](const std::string& color) -> const Filament* {
        for (const Filament& x : *file)
            if (x.color && upper(*x.color) == color) return &x;
        const double main = process->main.value_or(0);
        return main >= 0 && main == std::floor(main) && main < static_cast<double>(file->size()) ? &(*file)[static_cast<std::size_t>(main)] : nullptr;
    };
    const auto release = print.filaments.empty() || !printer ? std::nullopt : box_release();
    // A filament per color and material: a part's own, else the print's, and after them the supports'.
    const auto slot_of = [&](const std::string& color, const std::optional<std::string>& material, bool support) {
        Slot s{.key = "", .color = color, .material = material.value_or(print.material.value_or("PLA")), .type = "", .preset = "", .id = "", .support = support};
        if (const Filament* f = file && !material ? from_file(color) : nullptr) {
            s.material = material_of_type(f->type, catalog).value_or(f->type), s.type = f->type, s.preset = f->name, s.id = f->id;
            if (f->changed.is_object()) s.changed = f->changed;
        } else {
            const FilamentIds& ids = ids_of(s.material, catalog);
            const std::string* named = printer ? printer->filament(s.material) : nullptr;
            const bool generic = named && named->starts_with("Generic ");
            s.type = ids.type, s.preset = named ? *named : ids.generic, s.id = printer && printer->bambu() && !generic ? ids.bambu : ids.generic_id;
        }
        s.key = (support ? "support " : "") + s.material + " " + color;
        const auto picked = print.filaments.find(s.key);
        if (const auto preset = release && picked != print.filaments.end() && !picked->second.preset.empty() ? filament_picked(*release, printer->name, picked->second.preset) : std::nullopt)
            s.material = material_of_type(preset->type, catalog).value_or(preset->type), s.type = preset->type, s.preset = preset->name, s.id = preset->id, s.changed = Json::object();
        s.under = s.changed;
        if (picked != print.filaments.end())
            for (const auto& [k, v] : picked->second.changed) s.changed.set(k, v);
        return s;
    };
    std::vector<Slot> out;
    for (std::size_t i = 0; i < colors.size(); ++i) out.push_back(slot_of(upper(colors[i].value_or(std::string(BARE_HEX))), owned[i], false));
    if (const auto support = support_of(print)) out.push_back(slot_of(out.empty() ? std::string() : out[0].color, support, true));
    return out;
}

/// Supports asked for hold up every overhang: by default Bambu Studio's, organic ones too, leave out
/// one that an erosion of 2.5 line widths takes away (TreeSupport.cpp check_small_overhang), the
/// ceiling of every hole through a wall thinner than about 2 mm, so a phone case's button slits had
/// none; and every bridge, which Bambu's own processes ask (max_bridge_length 0)
/// and a settings file's may not.
Pairs asked_of(const Settings& s, bool varied, bool process, const std::vector<Slot>& slots) {
    Pairs support;
    if (!slots.empty() && slots.back().support) {
        const bool under_tpu = std::any_of(slots.begin(), slots.end() - 1, [](const Slot& x) { return x.type == "TPU" || x.type == "TPU-AMS"; });
        support = support_settings(static_cast<double>(slots.size()), slots.back().type == "PLA" && under_tpu);
    }
    Pairs set;
    const auto ask = [&](const std::string& key, const std::string& value) {
        if (!s.sets(key)) set.emplace_back(key, value);
    };
    if (s.layer_height && !process) ask("layer_height", number_text(*s.layer_height));
    if (s.walls) ask("wall_loops", number_text(*s.walls));
    if (s.infill) ask("sparse_infill_density", number_text(*s.infill) + "%");
    if (s.brim) ask("brim_type", *s.brim ? "outer_only" : "no_brim");
    if (s.supports) ask("enable_support", *s.supports ? "1" : "0");
    const bool supports = s.supports.value_or(false);
    if (supports) ask("support_remove_small_overhang", "0"), ask("max_bridge_length", "0");
    if (supports && (varied || !support.empty())) ask("support_style", varied ? "tree_hybrid" : "tree_organic");
    if (supports)
        for (const auto& [k, v] : support) ask(k, v);
    if (s.ironing) ask("ironing_type", *s.ironing ? "top" : "no ironing");
    return set;
}

PlatePlan plate_plan(Job& job, const std::vector<Object>& objects, const Printer* printer, const std::vector<Captive>& captive, const Settings& print, const Presets* process, const Nozzle& nozzle, const std::vector<Slot>& slots, const Purges& purges, const std::vector<PieceOverride>& overrides) {
    const bool variable = print.variable_layers.value_or(false);
    const bool supports = print.supports.value_or(false) || std::any_of(overrides.begin(), overrides.end(), [](const PieceOverride& o) { return o.supports().value_or(false); });
    std::vector<int> kept;
    for (std::size_t i = 0; i < objects.size(); ++i)
        if (!objects[i].parts.empty()) kept.push_back(static_cast<int>(i));
    std::vector<std::vector<MeshP>> meshes_of;
    for (const int i : kept) {
        meshes_of.emplace_back();
        for (const Part& p : objects[static_cast<std::size_t>(i)].parts) meshes_of.back().push_back(p.mesh);
    }
    const std::optional<Presets> standard = !process && printer ? std::optional<Presets>(standard_process(*printer, nozzle)) : std::nullopt;
    const Presets* chosen = process ? process : standard ? &*standard : nullptr;
    const Layers layers = chosen ? chosen->layers : nozzle.standard();
    PlatePlan plan;
    if (!printer) {
        const auto at = on_plate(meshes_of);
        for (std::size_t n = 0; n < at.size(); ++n) plan.placed.push_back({kept[n], 0, at[n], {}, {}, false});
        plan.plates.emplace_back();
        if (!plan.placed.empty()) plan.pauses.emplace_back();
        return plan;
    }
    const double width = printer->bed[0], depth = printer->bed[1];
    for (std::size_t n = 0; n < kept.size(); ++n) {
        const Box b = box_of(meshes_of[n]);
        const std::array<double, 3> size{tidy(b.max[0] - b.min[0]), tidy(b.max[1] - b.min[1]), tidy(b.max[2] - b.min[2])};
        if (size[0] > width + 1e-6 || size[1] > depth + 1e-6 || size[2] > printer->bed[2] + 1e-6) plan.oversize.push_back({kept[n], size});
    }
    const bambu::Layout* layout = process && process->layout ? &*process->layout : nullptr;
    struct InFile {
        int at;
        bool fits, same;
        Vec3 local;
    };
    std::vector<std::optional<InFile>> file;
    // A piece printed again stands where the first of it stood in the file: each copy is laid out with the rest.
    const auto override_of = [&](int obj) -> const PieceOverride* {
        return obj >= 0 && static_cast<std::size_t>(obj) < overrides.size() ? &overrides[static_cast<std::size_t>(obj)] : nullptr;
    };
    std::set<int> taken;
    for (std::size_t n = 0; n < kept.size(); ++n) {
        const auto* ov = override_of(kept[n]);
        if (!layout || (ov && ov->plate)) {
            file.emplace_back();
            continue;
        }
        const Box box = box_of(meshes_of[n]);
        const auto at = stands_as(box, layout->objects);
        if (!at || !taken.insert(*at).second) {
            file.emplace_back();
            continue;
        }
        const bambu::Placed& was = layout->objects[static_cast<std::size_t>(*at)];
        const auto [x, y] = plate_origin(was.plate, static_cast<double>(layout->plates.size()), layout->bed);
        const bool fits = box.min[0] - x >= -1e-6 && box.min[1] - y >= -1e-6 && box.max[0] - x <= width + 1e-6 && box.max[1] - y <= depth + 1e-6;
        const bool same = std::abs(box.max[2] - box.min[2] - (was.max[2] - was.min[2])) <= SAME_HEIGHT;
        file.push_back(InFile{*at, fits, same, {-x, -y, -box.min[2]}});
    }
    std::vector<double> file_plates;
    for (const auto& f : file)
        if (f && f->fits) {
            const double p = layout->objects[static_cast<std::size_t>(f->at)].plate;
            if (std::find(file_plates.begin(), file_plates.end(), p) == file_plates.end()) file_plates.push_back(p);
        }
    std::stable_sort(file_plates.begin(), file_plates.end(), [](double a, double b) { return cadeng::less_double(a, b); });
    std::vector<int> rest;
    for (std::size_t n = 0; n < kept.size(); ++n)
        if (!(file[n] && file[n]->fits)) rest.push_back(static_cast<int>(n));
    // The rest laid out one plate group at a time: pieces in different materials, or monochrome pieces in different
    // filament colors, on one plate change filament on every layer they share (for example, a TPU liner among
    // PETG pieces triggers hundreds of swaps). Monochrome pieces share a plate only with pieces of the same material and filament
    // slot; multi-color pieces stay grouped by their material set. A plate keeps the prime tower's room only where
    // its pieces print in more than one filament. A blank is on none with what it is laid into, and its plate comes first.
    struct PlateKind {
        bool before;
        std::optional<int> plate;
        std::set<std::string> materials;
        std::optional<double> slot;
        bool operator==(const PlateKind&) const = default;
    };
    struct Group {
        std::optional<int> plate;
        std::vector<std::size_t> of_kind;
        std::vector<std::vector<MeshP>> of;
        double filaments = 0;
    };
    const bool by_object = is_by_object(print, process);
    const double extra_support = !slots.empty() && slots.back().support ? 1.0 : 0.0;
    std::vector<PlateKind> kinds;
    std::vector<Group> groups;
    for (std::size_t r = 0; r < rest.size(); ++r) {
        const auto n = static_cast<std::size_t>(rest[r]);
        const Object& obj = objects[static_cast<std::size_t>(kept[n])];
        const auto* ov = override_of(kept[n]);
        const std::optional<int> pinned = ov ? ov->plate : std::nullopt;
        const auto obj_slots = slots_of(obj);
        // Pieces pinned to the same explicit `plate_<piece>` share a plate even across colors; `own_slots` still reserves a prime tower when multiple filaments land together.
        // In by-object mode, monochrome pieces of different colors in the same material print sequentially on one plate with a single swap per color instead of swapping every layer.
        const std::optional<double> color_slot = !by_object && obj_slots.size() == 1 ? std::optional<double>(*obj_slots.begin()) : std::nullopt;
        const PlateKind k = pinned ? PlateKind{obj.before, pinned, {}, std::nullopt} : PlateKind{obj.before, std::nullopt, materials_of(obj, slots), color_slot};
        auto at = std::find(kinds.begin(), kinds.end(), k);
        if (at == kinds.end()) {
            at = kinds.insert(kinds.end(), k);
            groups.emplace_back().plate = pinned;
        }
        Group& g = groups[static_cast<std::size_t>(at - kinds.begin())];
        g.of_kind.push_back(r);
        g.of.push_back(meshes_of[n]);
    }
    std::stable_partition(groups.begin(), groups.end(), [&](const Group& g) { return objects[static_cast<std::size_t>(kept[static_cast<std::size_t>(rest[g.of_kind[0]])])].before; });
    double max_filaments = 0;
    for (Group& g : groups) {
        std::set<double> own_slots;
        for (const std::size_t r : g.of_kind) {
            const auto obj_slots = slots_of(objects[static_cast<std::size_t>(kept[static_cast<std::size_t>(rest[r])])]);
            own_slots.insert(obj_slots.begin(), obj_slots.end());
        }
        g.filaments = static_cast<double>(own_slots.size()) + extra_support;
        max_filaments = std::fmax(max_filaments, g.filaments);
    }
    for (const double p : file_plates) {
        std::set<double> own_slots;
        for (std::size_t n = 0; n < kept.size(); ++n) {
            if (file[n] && file[n]->fits && layout->objects[static_cast<std::size_t>(file[n]->at)].plate == p) {
                const auto obj_slots = slots_of(objects[static_cast<std::size_t>(kept[n])]);
                own_slots.insert(obj_slots.begin(), obj_slots.end());
            }
        }
        if (!own_slots.empty()) max_filaments = std::fmax(max_filaments, static_cast<double>(own_slots.size()) + extra_support);
    }
    const double thinnest = variable ? nozzle.min : layers.height;
    const auto tallest = [](const std::vector<std::vector<MeshP>>& of) {
        double most = 0;
        for (const auto& meshes : of) {
            const Box b = box_of(meshes);
            most = std::fmax(most, b.max[2] - b.min[2]);
        }
        return most;
    };
    const double max_flush = std::fmax(FLUSH, purges.most());
    // Another make's tower is as wide on every plate, the widest any plate's asks, so each keeps that one's room.
    // OrcaSlicer always disables the prime tower in by-object mode, so reserve no tower room and emit no tower coordinates.
    const bool orca_tower = !printer->bambu();
    const bool want_tower = !by_object && max_filaments > 1;
    std::optional<double> own_width = orca_tower && want_tower ? std::optional<double>(own_tower(thinnest, max_filaments, max_flush)) : std::nullopt;
    for (const auto& [k, v] : print.changed)
        if (own_width && k == "prime_tower_width" && number_of(v) > *own_width) own_width = number_of(v);
    const double inset = orca_tower ? OWN_REACH : TOWER_INSET;
    const std::optional<double> tower = !want_tower ? std::nullopt : own_width ? std::optional<double>(*own_width + 2 * OWN_REACH) : std::optional<double>(tower_for(thinnest, nozzle, max_filaments, tower_depth(tallest(meshes_of)), max_flush));
    // Printed one after another, each stands clear of the head printing the next.
    const HeadClearance head = by_object ? head_clearance(*printer) : HeadClearance{};
    const double gap = std::fmax(supports ? SUPPORT_GAP : GAP, head.radius);
    Laid laid;
    laid.placed.resize(rest.size());
    std::vector<std::size_t> seq_rank(kept.size(), 0);
    std::size_t next_rank = 0;
    int first = 0;
    // The room each crowded piece's plate kept for its tower, as laid.crowded lists them.
    std::vector<double> crowded_room;
    struct BuiltPlate {
        int id;
        std::optional<int> wanted;
    };
    std::vector<BuiltPlate> built_plates;
    bool any_pinned = false;
    for (const Group& g : groups) {
        const std::optional<double> room = !tower || g.filaments <= 1 ? std::nullopt : orca_tower ? tower : std::optional<double>(tower_for(thinnest, nozzle, g.filaments, tower_depth(tallest(g.of)), max_flush));
        std::optional<std::vector<std::size_t>> seq;
        if (by_object) {
            std::vector<double> group_slots;
            group_slots.reserve(g.of_kind.size());
            for (const std::size_t r : g.of_kind) group_slots.push_back(primary_slot(objects[static_cast<std::size_t>(kept[static_cast<std::size_t>(rest[r])])]));
            seq = sequential_order(g.of, group_slots, head);
            for (const std::size_t idx : *seq) seq_rank[static_cast<std::size_t>(rest[g.of_kind[idx]])] = next_rank++;
        }
        const Laid one = on_plates(g.of, printer->bed, room, inset, gap, by_object, seq ? &*seq : nullptr, head.rod, head.lid);
        for (std::size_t i = 0; i < g.of_kind.size(); ++i) laid.placed[g.of_kind[i]] = {first + one.placed[i].plate, one.placed[i].at};
        if (tower)
            for (int p = 0; p < one.plates; ++p) laid.towers.push_back(room ? one.towers[static_cast<std::size_t>(p)] : std::array<double, 2>{width - *tower, depth - *tower});
        for (int p = 0; p < one.plates; ++p) {
            std::optional<int> wanted;
            if (g.plate) {
                any_pinned = true;
                wanted = std::max(0, *g.plate - 1 - static_cast<int>(file_plates.size())) + p;
            }
            built_plates.push_back({first + p, wanted});
        }
        for (const int i : one.crowded) laid.crowded.push_back(static_cast<int>(g.of_kind[static_cast<std::size_t>(i)])), crowded_room.push_back(*room);
        first += one.plates;
    }
    if (any_pinned && first > 0) {
        std::vector<BuiltPlate> pinned_plates, auto_plates;
        for (const BuiltPlate& bp : built_plates) (bp.wanted ? pinned_plates : auto_plates).push_back(bp);
        std::stable_sort(pinned_plates.begin(), pinned_plates.end(), [](const BuiltPlate& a, const BuiltPlate& b) { return *a.wanted < *b.wanted; });
        std::map<int, int> slot_to_old;
        for (const BuiltPlate& bp : pinned_plates) {
            int s = *bp.wanted;
            while (slot_to_old.count(s)) ++s;
            slot_to_old[s] = bp.id;
        }
        int cursor = 0;
        for (const BuiltPlate& bp : auto_plates) {
            while (slot_to_old.count(cursor)) ++cursor;
            slot_to_old[cursor++] = bp.id;
        }
        // Compact out empty gaps so emitted plates stay contiguous 1..N for the slicer and UI.
        std::vector<int> old_to_new(static_cast<std::size_t>(first), 0);
        std::vector<std::array<double, 2>> new_towers;
        int next_plate = 0;
        for (const auto& [_, old_id] : slot_to_old) {
            old_to_new[static_cast<std::size_t>(old_id)] = next_plate++;
            if (tower) new_towers.push_back(laid.towers[static_cast<std::size_t>(old_id)]);
        }
        for (auto& pl : laid.placed) pl.plate = old_to_new[static_cast<std::size_t>(pl.plate)];
        if (tower) laid.towers = std::move(new_towers);
    }
    const double plates = static_cast<double>(file_plates.size()) + first;
    const auto index_in = [](const auto& list, const auto& x) { return static_cast<int>(std::find(list.begin(), list.end(), x) - list.begin()); };
    for (std::size_t n = 0; n < kept.size(); ++n) {
        const auto& f = file[n];
        int plate;
        Vec3 local;
        if (f && f->fits) {
            plate = index_in(file_plates, layout->objects[static_cast<std::size_t>(f->at)].plate);
            local = f->local;
        } else {
            const auto& at = laid.placed[static_cast<std::size_t>(index_in(rest, static_cast<int>(n)))];
            plate = static_cast<int>(file_plates.size()) + at.plate;
            local = at.at;
        }
        const auto origin = plate_origin(plate, plates, {printer->bed[0], printer->bed[1]});
        PlatePlan::Placed p{kept[n], plate, {tidy(origin[0] + local[0]), tidy(origin[1] + local[1]), tidy(local[2])}, {}, {}, false};
        if (f) p.file = f->at, p.same = f->same;
        plan.placed.push_back(std::move(p));
    }
    const auto name = [&](std::size_t n) { return layout->objects[static_cast<std::size_t>(file[n]->at)].name; };
    for (std::size_t n = 0; n < kept.size(); ++n) {
        const auto& f = file[n];
        if (!f) continue;
        const bambu::Placed& was = layout->objects[static_cast<std::size_t>(f->at)];
        if (!f->fits) plan.notes.push_back(was.name + " does not fit the " + printer->name + "'s bed where it stood in the file, so it is laid out on a plate of its own");
        if (!f->same && (was.profile || was.ranges)) {
            std::string what = was.profile ? "variable layers" : "";
            if (was.ranges) what += std::string(what.empty() ? "" : " and ") + "settings for a range of heights";
            plan.notes.push_back(was.name + " is not as tall as in the file, so its " + what + " are left out");
        }
        if (was.painted) plan.notes.push_back(was.name + "'s painted supports, seam or colors are not kept: a mesh made into a part keeps no paint");
    }
    for (std::size_t i = 0; i < file_plates.size(); ++i) {
        const bambu::Plate& own = layout->plates.at(static_cast<std::size_t>(file_plates[i]));
        std::vector<std::size_t> on;
        for (std::size_t n = 0; n < kept.size(); ++n)
            if (plan.placed[n].plate == static_cast<int>(i) && file[n]) on.push_back(n);
        const bool holds = std::all_of(on.begin(), on.end(), [&](std::size_t n) { return file[n]->same; });
        if (own.gcodes && !holds) {
            std::string all, short_of;
            for (const std::size_t n : on) all += (all.empty() ? "" : ", ") + name(n);
            for (const std::size_t n : on)
                if (!file[n]->same) short_of += (short_of.empty() ? "" : ", ") + name(n);
            plan.notes.push_back("the pauses and color changes of the plate with " + all + " are left out: " + short_of + " is not as tall as in the file");
        }
        plan.plates.push_back(PlatePlan::Own{own.settings, own.gcodes && holds ? own.gcodes : std::nullopt});
    }
    if (tower) {
        for (const double p : file_plates) {
            const auto& t = layout->plates.at(static_cast<std::size_t>(p)).tower;
            plan.towers.push_back(t ? *t : std::array<double, 2>{width - *tower, depth - *tower});
        }
        plan.towers.insert(plan.towers.end(), laid.towers.begin(), laid.towers.end());
    }
    plan.tower_width = own_width;
    plan.pauses.resize(static_cast<std::size_t>(plates));
    for (std::size_t c = 0; c < laid.crowded.size(); ++c) {
        const auto i = static_cast<std::size_t>(laid.crowded[c]);
        plan.crowded.push_back({kept[static_cast<std::size_t>(rest[i])], static_cast<int>(file_plates.size()) + laid.placed[i].plate, crowded_room[c], gap});
    }
    plan.plates.resize(static_cast<std::size_t>(plates));
    struct Span {
        double floor, top;
    };
    std::vector<Span> spans;
    for (const auto& meshes : meshes_of) {
        double lo = INF, hi = -INF;
        for (const MeshP& m : meshes)
            for (std::size_t k = 2; k < m->count * 9; k += 3) lo = std::fmin(lo, m->tris[k]), hi = std::fmax(hi, m->tris[k]);
        spans.push_back({lo, hi - lo});
    }
    // Each plate's layers: its variable profile, each piece's top a point of it and each piece's own up to its top; else
    // each piece's settings file's, where it stands as tall as it did there; and the layers the slicer cuts, of the
    // variable profile, else of the tallest piece's own, else of the process's: asked of the code ported from
    // OrcaSlicer, all plates at once, where the layers vary or a pause is placed on them.
    std::vector<std::vector<std::size_t>> ons;
    std::vector<std::vector<std::optional<std::vector<double>>>> owns;
    std::vector<PlateLayers> asked;
    for (int plate = 0; plate < static_cast<int>(plates); ++plate) {
        std::vector<std::size_t> on;
        for (std::size_t n = 0; n < plan.placed.size(); ++n)
            if (plan.placed[n].plate == plate) on.push_back(n);
        double top = -INF;
        for (const std::size_t n : on) top = std::fmax(top, spans[n].top);
        PlateLayers ask{top, {}, {}, {}};
        if (variable) {
            ask.variable.emplace();
            for (const std::size_t n : on)
                for (const MeshP& m : meshes_of[n]) ask.variable->emplace_back(m, -spans[n].floor);
            for (const std::size_t n : on) ask.points.push_back(spans[n].top);
        }
        std::vector<std::optional<std::vector<double>>> own;
        for (const std::size_t n : on) own.push_back(plan.placed[n].same ? layout->objects[static_cast<std::size_t>(*plan.placed[n].file)].profile : std::nullopt);
        std::vector<std::size_t> by_height(on.size());
        std::iota(by_height.begin(), by_height.end(), std::size_t(0));
        std::stable_sort(by_height.begin(), by_height.end(), [&](std::size_t a, std::size_t b) { return cadeng::greater_double(spans[on[a]].top, spans[on[b]].top); });
        const auto tallest = std::find_if(by_height.begin(), by_height.end(), [&](std::size_t k) { return own[k].has_value(); });
        if (tallest != by_height.end()) ask.profile = own[*tallest];
        ons.push_back(std::move(on));
        owns.push_back(std::move(own));
        asked.push_back(std::move(ask));
    }
    const std::vector<Cut> cuts = variable || !captive.empty() || !print.pauses.empty() ? plate_layers(job, asked, layers, nozzle) : std::vector<Cut>{};
    std::vector<std::vector<std::array<double, 2>>> cut;
    for (std::size_t plate = 0; plate < ons.size(); ++plate) {
        const auto& on = ons[plate];
        const std::optional<std::vector<double>> profile = cuts.empty() ? std::nullopt : cuts[plate].profile;
        if (profile && profile->size() >= 4) {
            for (const std::size_t n : on)
                if (spans[n].top > (*profile)[3]) plan.placed[n].profile = up_to(*profile, spans[n].top);
        } else {
            for (std::size_t k = 0; k < on.size(); ++k)
                if (owns[plate][k]) plan.placed[on[k]].profile = owns[plate][k];
        }
        cut.push_back(cuts.empty() ? std::vector<std::array<double, 2>>{} : cuts[plate].layers);
    }
    const auto round = [](double v) { return std::round(v * 1e4) / 1e4; };
    // The kept object `n` pauses before its first layer over `cover`, a height in its own coordinates, for the captive `part` where it is one.
    const auto pause_over = [&](std::size_t n, double cover, std::optional<int> part) {
        const int object = kept[n];
        const auto& on = cut[static_cast<std::size_t>(plan.placed[n].plate)];
        if (on.empty()) return;
        std::size_t i = on.size() - 1;
        for (std::size_t k = 0; k < on.size(); ++k)
            if ((on[k][0] + on[k][1]) / 2 >= cover - spans[n].floor - 0.01 - 1e-9) {
                i = k;
                break;
            }
        const double z = round(on[i][1]);
        auto& heights = plan.pauses[static_cast<std::size_t>(plan.placed[n].plate)];
        const double printed = i > 0 ? round((on[i - 1][0] + on[i - 1][1]) / 2) : 0;
        auto at = std::find_if(heights.begin(), heights.end(), [&](const PlatePlan::Pause& p) { return p.z == z; });
        if (at == heights.end()) {
            heights.push_back({z, printed, {}, {}});
            at = heights.end() - 1;
        }
        if (std::find(at->objects.begin(), at->objects.end(), object) == at->objects.end()) at->objects.push_back(object);
        if (part) at->parts.push_back(*part);
    };
    for (std::size_t part = 0; part < captive.size(); ++part) {
        const auto n = std::find(kept.begin(), kept.end(), captive[part].object);
        if (n != kept.end()) pause_over(static_cast<std::size_t>(n - kept.begin()), captive[part].cover, static_cast<int>(part));
    }
    for (const double h : print.pauses) {
        bool through = false;
        for (std::size_t n = 0; n < kept.size(); ++n)
            if (h > spans[n].floor + 1e-6 && h < spans[n].floor + spans[n].top - 1e-6) pause_over(n, h, std::nullopt), through = true;
        if (!through) plan.unpaused.push_back(h);
    }
    for (auto& heights : plan.pauses) std::stable_sort(heights.begin(), heights.end(), [](const auto& a, const auto& b) { return cadeng::less_double(a.z, b.z); });
    // OrcaSlicer prints by-object plates in model-instance order, so emit placed entries in sequential print order.
    if (by_object && plan.placed.size() > 1) {
        std::vector<std::size_t> order(plan.placed.size());
        std::iota(order.begin(), order.end(), std::size_t{0});
        std::stable_sort(order.begin(), order.end(), [&](std::size_t a, std::size_t b) {
            const auto &pa = plan.placed[a], &pb = plan.placed[b];
            if (pa.plate != pb.plate) return pa.plate < pb.plate;
            if (pa.file || pb.file) return a < b;
            return seq_rank[a] < seq_rank[b];
        });
        std::vector<PlatePlan::Placed> sorted;
        sorted.reserve(plan.placed.size());
        for (const std::size_t idx : order) sorted.push_back(std::move(plan.placed[idx]));
        plan.placed = std::move(sorted);
    }
    return plan;
}

bool lays(double height) { return height >= 0.01 && height <= 10; }

double layer_of(const PlatePlan::Placed& p, const Settings& print, const Presets* process, const std::vector<PieceOverride>& overrides, double height) {
    if (const auto of = static_cast<std::size_t>(p.object); of < overrides.size())
        for (const auto& [k, v] : overrides[of].changed)
            if (k == "layer_height" && lays(number_of(v))) return number_of(v);
    const double filed = p.file && process && process->layout ? setting_number(print.left_of(process->layout->objects.at(static_cast<std::size_t>(*p.file)).settings)["layer_height"]) : NAN;
    return lays(filed) ? filed : height;
}

Bambu3MF write_bambu_3mf(const std::vector<Object>& objects, const std::string& maker, const Printer* printer, const Settings& print, const Presets* process, const PlatePlan& plan, const Nozzle& nozzle, const std::vector<Slot>& slots, const Purges& purges, const std::vector<PieceOverride>& overrides, const CoverThumbnails& thumbs) {
    Palette palette;
    std::string meshes, wrappers, items;
    std::vector<std::string> settings;
    int next_id = 2;  // 1 is the material table
    std::vector<std::optional<std::string>> plates;

    const double height = process ? process->layers.height : nozzle.height;
    const bambu::Layout* layout = process && process->layout ? &*process->layout : nullptr;
    const auto ranges_of = [&](const PlatePlan::Placed& p) -> const std::vector<bambu::Range>* {
        if (!p.same || !p.file || !layout) return nullptr;
        const auto& r = layout->objects.at(static_cast<std::size_t>(*p.file)).ranges;
        return r ? &*r : nullptr;
    };
    const auto varies = [&](std::size_t n) {
        if (plan.placed[n].profile) return true;
        const auto* ranges = ranges_of(plan.placed[n]);
        if (!ranges) return false;
        const double own = layer_of(plan.placed[n], print, process, overrides, height);
        for (const auto& r : *ranges)
            for (const auto& [k, v] : r.options)
                if (k == "layer_height" && std::abs(number_of(v) - own) > 1e-6) return true;
        return false;
    };

    for (std::size_t n = 0; n < plan.placed.size(); ++n) {
        const Object& object = objects[static_cast<std::size_t>(plan.placed[n].object)];
        const bambu::Placed* was = plan.placed[n].file && layout ? &layout->objects.at(static_cast<std::size_t>(*plan.placed[n].file)) : nullptr;
        const std::string name = was ? was->name : object.name;
        std::vector<std::pair<int, const Part*>> ids;
        for (const Part& part : object.parts) {
            const int id = next_id++;
            std::vector<int> painted;
            if (part.paint)
                for (const double s : *part.paint) painted.push_back(static_cast<int>(s));
            const Paint paint{painted, static_cast<int>(part.extruder)};
            meshes += "<object id=\"" + std::to_string(id) + "\" name=\"" + escape_xml(part.name) + "\" type=\"model\">" + mesh_xml(*part.mesh, palette, part.paint ? &paint : nullptr) + "</object>";
            ids.emplace_back(id, &part);
        }
        std::vector<std::pair<int, const bambu::Volume*>> volumes;
        if (was)
            for (const bambu::Volume& v : was->volumes) {
                const int id = next_id++;
                MeshData colored{*v.mesh};
                colored.colors.assign(colored.count, ids[0].second->color ? color_of(*ids[0].second->color) : 0);
                meshes += "<object id=\"" + std::to_string(id) + "\" name=\"" + escape_xml(v.name.empty() ? v.kind : v.name) + "\" type=\"model\">" + mesh_xml(*make(std::move(colored)), palette) + "</object>";
                volumes.emplace_back(id, &v);
            }
        const int object_id = next_id++;
        wrappers += "<object id=\"" + std::to_string(object_id) + "\" name=\"" + escape_xml(name) + "\" type=\"model\"><components>";
        for (const auto& [id, _] : ids) wrappers += "<component objectid=\"" + std::to_string(id) + "\" transform=\"" + IDENTITY_12 + "\"/>";
        for (const auto& [id, _] : volumes) wrappers += "<component objectid=\"" + std::to_string(id) + "\" transform=\"" + IDENTITY_12 + "\"/>";
        wrappers += "</components></object>";
        items += "<item objectid=\"" + std::to_string(object_id) + "\" transform=\"" + moved(plan.placed[n].at) + "\" printable=\"1\"/>";
        const auto p = static_cast<std::size_t>(plan.placed[n].plate);
        if (plates.size() <= p) plates.resize(p + 1);
        if (!plates[p]) plates[p] = "";
        *plates[p] += "<model_instance><metadata key=\"object_id\" value=\"" + std::to_string(object_id) + "\"/><metadata key=\"instance_id\" value=\"0\"/></model_instance>";
        Json own = was ? print.left_of(was->settings) : Json::object();
        const auto of = static_cast<std::size_t>(plan.placed[n].object);
        const PieceOverride ov = of < overrides.size() ? overrides[of] : PieceOverride{};
        Settings asked = print;
        if (const auto supports = ov.supports()) asked.supports = supports;
        for (const auto& [k, v] : asked_of(asked, varies(n), process != nullptr, slots)) own.set(k, v);
        if (ov.walls) own.set("wall_loops", number_text(*ov.walls));
        if (ov.infill) own.set("sparse_infill_density", number_text(*ov.infill) + "%");
        for (const auto& [k, v] : ov.changed) own.set(k, v);
        std::string s = "<object id=\"" + std::to_string(object_id) + "\"><metadata key=\"name\" value=\"" + escape_xml(name) + "\"/>" + "<metadata key=\"extruder\" value=\"" + number_text(ids[0].second->extruder) + "\"/>" + metadata(own);
        for (const auto& [id, part] : ids)
            s += "<part id=\"" + std::to_string(id) + "\" subtype=\"normal_part\"><metadata key=\"name\" value=\"" + escape_xml(part->name) + "\"/>" + "<metadata key=\"matrix\" value=\"" + IDENTITY_16 + "\"/><metadata key=\"extruder\" value=\"" + number_text(part->extruder) + "\"/></part>";
        for (const auto& [id, v] : volumes)
            s += "<part id=\"" + std::to_string(id) + "\" subtype=\"" + escape_xml(v->kind) + "\"><metadata key=\"name\" value=\"" + escape_xml(v->name.empty() ? v->kind : v->name) + "\"/><metadata key=\"matrix\" value=\"" + IDENTITY_16 + "\"/>" + metadata(v->settings) + "</part>";
        settings.push_back(s + "</object>");
    }

    std::string table;
    for (const std::string& hex : palette.hexes()) table += "<m:color color=\"" + upper(hex) + "FF\"/>";
    const std::string model = std::string("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<model unit=\"millimeter\" xml:lang=\"en-US\" xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\" xmlns:m=\"http://schemas.microsoft.com/3dmanufacturing/material/2015/02\">") +
                              (printer ? "<metadata name=\"Application\">BambuStudio-" + BAMBU_VERSION + "</metadata><metadata name=\"BambuStudio:3mfVersion\">1</metadata>" : "<metadata name=\"Application\">" + escape_xml(maker) + "</metadata>") +
                              "<resources><m:colorgroup id=\"1\">" + table + "</m:colorgroup>" + meshes + wrappers + "</resources><build>" + items + "</build></model>";
    std::string model_settings = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<config>";
    for (const std::string& s : settings) model_settings += s;
    if (printer)
        for (std::size_t p = 0; p < plates.size(); ++p) {
            if (!plates[p]) continue;
            const Json own = p < plan.plates.size() && plan.plates[p] ? print.left_of(plan.plates[p]->settings) : Json::object();
            model_settings += "<plate><metadata key=\"plater_id\" value=\"" + std::to_string(p + 1) + "\"/><metadata key=\"locked\" value=\"false\"/>" + metadata(own) + *plates[p] + "</plate>";
        }
    model_settings += "</config>";

    // The project's settings: what is changed of its filaments, a value a filament, then the filaments, then the printer's and process's.
    const auto each = [&](const auto& of) {
        Json::Array a;
        for (const Slot& slot : slots) a.emplace_back(of(slot));
        return a;
    };
    std::vector<std::string> filament_keys;
    for (const Slot& slot : slots)
        for (const auto& [k, _] : slot.changed.members())
            if (std::find(filament_keys.begin(), filament_keys.end(), k) == filament_keys.end()) filament_keys.push_back(k);
    Json project = Json::Object{{"from", "project"}};
    for (const std::string& k : filament_keys) {
        const Slot& first = *std::find_if(slots.begin(), slots.end(), [&](const Slot& slot) { return !slot.changed[k].absent(); });
        project.set(k, each([&](const Slot& slot) { return slot.changed[k].absent() ? first.changed[k] : slot.changed[k]; }));
    }
    project.set("filament_colour", each([](const Slot& slot) { return slot.color; }));
    project.set("filament_type", each([](const Slot& slot) { return slot.type; }));
    project.set("filament_settings_id", each([](const Slot& slot) { return slot.preset; }));
    project.set("filament_ids", each([](const Slot& slot) { return slot.id; }));
    if (printer && process) {
        Json process_changed = Json::object();
        process_changed.merge(process->changed);
        if (!slots.empty() && slots.back().support && !print.sets("independent_support_layer_height")) process_changed.set("independent_support_layer_height", "0");
        if (plan.tower_width && !print.sets("prime_tower_width")) process_changed.set("prime_tower_width", number_text(*plan.tower_width));
        const auto keys = [](const Json& o) {
            std::string s;
            if (o.is_object())
                for (const auto& [k, v] : o.members())
                    if (!v.absent()) s += (s.empty() ? "" : ";") + k;
            return s;
        };
        if (process->printer) project.merge(*process->printer);
        project.merge(process_changed);
        // One picked for another printer stays picked, for the day that one is back.
        if (!print.bed.empty() && takes_bed(*printer, print.bed)) project.set("curr_bed_type", print.bed);
        project.set("printer_settings_id", printer->name);
        project.set("print_settings_id", process->process);
        Json::Array different{keys(process_changed)};
        for (const Slot& slot : slots) different.emplace_back(keys(slot.changed));
        different.emplace_back(process->printer ? keys(*process->printer) : std::string());
        project.set("different_settings_to_system", std::move(different));
        const std::string w = number_text(printer->bed[0]), d = number_text(printer->bed[1]);
        project.set("printable_area", Json::Array{"0x0", w + "x0", w + "x" + d, "0x" + d});
        project.set("printable_height", number_text(printer->bed[2]));
        const std::size_t nozzles = purges.nozzles.size();
        project.set("nozzle_diameter", Json::Array(nozzles, Json("0.4")));
        project.set("filament_diameter", each([](const Slot&) { return "1.75"; }));
        if (!plan.towers.empty()) {
            Json::Array xs, ys;
            for (const auto& [x, y] : plan.towers) xs.emplace_back(number_text(x)), ys.emplace_back(number_text(y));
            project.set("wipe_tower_x", std::move(xs));
            project.set("wipe_tower_y", std::move(ys));
        }
        Json::Array flush;
        for (const std::vector<int>& table : purges.nozzles)
            for (const int volume : table) flush.emplace_back(std::to_string(volume));
        project.set("flush_volumes_matrix", std::move(flush));
        // OrcaSlicer refuses tables that are not as many as their shares: the first nozzle's its default and the others' whole, as its app fills them (Plater::update_flush_volume_matrix). One nozzle's is left out, for each slicer to take its own default.
        if (nozzles > 1) {
            Json::Array shares(nozzles, Json("1"));
            shares[0] = Json(number_text(FLUSHED));
            project.set("flush_multiplier", std::move(shares));
        }
    }
    const std::string project_settings = project.text(4);

    // A filament of the file's, by its number there, as its slot here, from 1: the one of its color; none where none is.
    const auto slot_of = [&](const std::string& number) -> std::optional<std::string> {
        if (!process || !process->filaments) return std::nullopt;
        const double i = number_of(number) - 1;
        if (!(i >= 0 && i == std::floor(i) && i < static_cast<double>(process->filaments->size()))) return std::nullopt;
        const auto& color = (*process->filaments)[static_cast<std::size_t>(i)].color;
        if (!color || color->empty()) return std::nullopt;
        const auto at = std::find_if(slots.begin(), slots.end(), [&](const Slot& slot) { return slot.color == upper(*color); });
        return at == slots.end() ? std::nullopt : std::optional<std::string>(number_text(static_cast<double>(at - slots.begin() + 1)));
    };
    const bool single_color = print.single_color.value_or(false);
    std::string gcode_plates;
    bool any_gcode = false;
    for (std::size_t p = 0; p < plan.pauses.size(); ++p) {
        const std::optional<Json> own = p < plan.plates.size() && plan.plates[p] ? plan.plates[p]->gcodes : std::nullopt;
        std::vector<std::pair<double, std::string>> layers;
        if (own && (*own)["layers"].is_array())
            for (const Json& a : (*own)["layers"].items()) {
                // Under single_color, drop slicer_settings tool-change layers while preserving pauses (type 1).
                if (single_color && setting_text(a["type"]) != "1") continue;
                Json attributes = Json::object();
                attributes.merge(a);
                const Json& extruder = a["extruder"];
                if (extruder.is_string() && !extruder.string().empty()) {
                    if (single_color) attributes.set("extruder", "1");
                    else if (const auto slot = slot_of(extruder.string())) attributes.set("extruder", *slot);
                }
                const auto valid_xml_name = [](const std::string& s) {
                    if (s.empty()) return false;
                    const unsigned char c0 = static_cast<unsigned char>(s[0]);
                    if (!((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z') || c0 == '_')) return false;
                    for (std::size_t idx = 1; idx < s.size(); ++idx) {
                        const unsigned char c = static_cast<unsigned char>(s[idx]);
                        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.')) return false;
                    }
                    return true;
                };
                std::string xml = "<layer ";
                bool first = true;
                for (const auto& [k, v] : attributes.members()) {
                    if (v.absent() || !valid_xml_name(k)) continue;
                    xml += (first ? "" : " ") + k + "=\"" + escape_xml(setting_text(v)) + "\"";
                    first = false;
                }
                layers.emplace_back(setting_number(a["top_z"]), xml + "/>");
            }
        for (const auto& pause : plan.pauses[p]) layers.emplace_back(pause.z, "<layer top_z=\"" + number_text(pause.z) + "\" type=\"1\" extruder=\"1\" color=\"\" extra=\"\" gcode=\"M400 U1\"/>");
        std::stable_sort(layers.begin(), layers.end(), [](const auto& a, const auto& b) { return cadeng::less_double(a.first, b.first); });
        if (layers.empty()) continue;
        any_gcode = true;
        const Json& mode = own ? (*own)["mode"] : Json();
        const std::string own_mode = single_color ? std::string("SingleExtruder") : setting_text(mode);
        gcode_plates += "<plate><plate_info id=\"" + std::to_string(p + 1) + "\"/>";
        for (const auto& [_, xml] : layers) gcode_plates += xml;
        gcode_plates += "<mode value=\"" + escape_xml(own_mode.empty() ? std::string(slots.size() > 1 ? "MultiExtruder" : "SingleExtruder") : own_mode) + "\"/></plate>";
    }

    // The slicer cuts a range by its own layer height, which one that sets something else has of its piece.
    const auto range_options = [&](const PlatePlan::Placed& p, const std::vector<std::pair<std::string, std::string>>& options) {
        std::vector<std::pair<std::string, std::string>> out;
        if (std::none_of(options.begin(), options.end(), [](const auto& o) { return o.first == "layer_height"; })) out.emplace_back("layer_height", number_text(layer_of(p, print, process, overrides, height)));
        for (const auto& [k, v] : options) {
            if (k != "extruder") out.emplace_back(k, v);
            else if (!single_color)
                if (const auto slot = slot_of(v)) out.emplace_back(k, *slot);
        }
        return out;
    };
    std::string ranges;
    for (std::size_t n = 0; n < plan.placed.size(); ++n) {
        const auto* of = ranges_of(plan.placed[n]);
        if (!of) continue;
        ranges += "<object id=\"" + std::to_string(n + 1) + "\">";
        for (const auto& r : *of) {
            ranges += "<range min_z=\"" + number_text(r.min) + "\" max_z=\"" + number_text(r.max) + "\">";
            for (const auto& [k, v] : range_options(plan.placed[n], r.options)) ranges += "<option opt_key=\"" + escape_xml(k) + "\">" + escape_xml(v) + "</option>";
            ranges += "</range>";
        }
        ranges += "</object>";
    }
    std::string profiles;
    for (std::size_t n = 0; n < plan.placed.size(); ++n) {
        if (!plan.placed[n].profile) continue;
        profiles += "object_id=" + std::to_string(n + 1) + "|";
        for (std::size_t k = 0; k < plan.placed[n].profile->size(); ++k) profiles += (k ? ";" : "") + profile_number((*plan.placed[n].profile)[k]);
        profiles += "\n";
    }

    const auto file = [](std::string_view name, const std::string& text) { return ZipFile{std::string(name), std::vector<std::uint8_t>(text.begin(), text.end())}; };
    const bool has_thumbs = !thumbs.empty();
    std::vector<ZipFile> files{file(CONTENT_TYPES_FILE, has_thumbs ? CONTENT_TYPES_WITH_PNG : CONTENT_TYPES), file(RELS_FILE, has_thumbs ? RELS_WITH_THUMBNAIL : RELS), file(MODEL_FILE, model), file(MODEL_SETTINGS_FILE, model_settings), file(PROJECT_SETTINGS_FILE, project_settings)};
    if (any_gcode) files.push_back(file(CUSTOM_GCODES_FILE, "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<custom_gcodes_per_layer>" + gcode_plates + "</custom_gcodes_per_layer>"));
    if (!profiles.empty()) files.push_back(file(LAYER_PROFILES_FILE, profiles));
    if (!ranges.empty()) files.push_back(file(LAYER_RANGES_FILE, "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<objects>" + ranges + "</objects>"));
    append_thumbnails(files, thumbs);
    return {std::move(files), std::move(project)};
}

}  // namespace print
