// Bambu domain (`bambu.*`): parses Bambu Studio / OrcaSlicer .3mf project
// settings and plate layouts, for print's half in-process and in an isolated
// child job (`bambu.project`).
#include <algorithm>
#include <cmath>
#include <map>

#include "bambu.hpp"
#include "core/text.hpp"
#include "core/threemf.hpp"
#include "core/xml.hpp"
#include "core/zip.hpp"

namespace bambu {

namespace {

using namespace cadeng;

/// The settings a plate keeps of its own (Bambu Studio's bbs_3mf.cpp): its name, its bed, the order it prints its objects in, and spiral vase.
const std::vector<std::string> PLATE_KEYS = {"plater_name", "bed_type", "print_sequence", "first_layer_print_sequence", "other_layers_print_sequence", "other_layers_print_sequence_nums", "spiral_mode"};

const Json& member(const Json& o, std::string_view key) {
    static const Json none;
    return o.is_object() ? o[key] : none;
}

std::string text(const Json& v) { return v.is_string() ? v.string() : ""; }

/// A file of the package as text, a byte-order mark first left out; none where it has none.
std::optional<std::string> text_of(const std::vector<ZipFile>& files, std::string_view name) {
    for (const ZipFile& f : files)
        if (f.name == name) return utf8_text(f.data, true);
    return std::nullopt;
}

Json::Array list(const Json& project, std::string_view key) {
    const Json& v = member(project, key);
    return v.is_array() ? v.items() : Json::Array{};
}

Json record(const Record& r) {
    Json o = Json::object();
    for (const auto& [k, v] : r) o.set(k, v);
    return o;
}

std::vector<std::string_view> split(std::string_view s, char by) {
    std::vector<std::string_view> out;
    for (std::size_t at = 0;;) {
        const std::size_t e = s.find(by, at);
        out.push_back(s.substr(at, e == std::string_view::npos ? std::string_view::npos : e - at));
        if (e == std::string_view::npos) return out;
        at = e + 1;
    }
}

/// Each object's variable layer profile, by its place among the model's objects, from 1.
std::map<double, std::vector<double>> layer_profiles(std::string_view t) {
    std::map<double, std::vector<double>> out;
    for (const std::string_view raw : split(t, '\n')) {
        const std::string_view line = trim(raw);
        if (line.rfind("object_id=", 0) != 0) continue;
        std::size_t i = 10, d = i;
        while (d < line.size() && line[d] >= '0' && line[d] <= '9') ++d;
        if (d == i || d >= line.size() || line[d] != '|') continue;
        const std::string_view rest = line.substr(d + 1);
        if (rest.find('\r') != std::string_view::npos) continue;
        std::vector<double> values;
        bool finite = true;
        for (const std::string_view v : split(rest, ';')) {
            values.push_back(number_of(v));
            finite = finite && std::isfinite(values.back());
        }
        if (values.size() >= 4 && values.size() % 2 == 0 && finite) out[number_of(line.substr(i, d - i))] = values;
    }
    return out;
}

double number_attribute(const XmlAttributes& a, std::string_view key) {
    const std::string* v = attribute(a, key);
    return v ? number_of(*v) : NaN;
}

/// An XML text read, what it read standing where it went wrong: a file broken partway still gives what comes before the break.
void read_xml(std::string_view xml, const std::function<void(std::string_view, const XmlAttributes&)>& open, const std::function<void(std::string_view)>& close, const std::function<void(std::string_view)>& text = {}) {
    if (xml.empty()) return;
    try {
        parse_xml(xml, open, close, text);
    } catch (const std::exception&) {
    }
}

/// Each object's settings for ranges of heights, by its place among the model's objects, from 1.
std::map<double, std::vector<Range>> layer_ranges(std::string_view xml) {
    std::map<double, std::vector<Range>> out;
    std::optional<double> object;
    std::optional<std::string> key;
    std::string t;
    read_xml(
        xml,
        [&](std::string_view name, const XmlAttributes& a) {
            if (name == "object") {
                const double n = number_attribute(a, "id");
                object = std::isfinite(n) ? std::optional<double>(n) : std::nullopt;
            } else if (name == "range" && object) out[*object].push_back(Range{number_attribute(a, "min_z"), number_attribute(a, "max_z"), {}});
            else if (name == "option") {
                const std::string* k = attribute(a, "opt_key");
                key = k ? std::optional<std::string>(*k) : std::nullopt;
                t.clear();
            }
        },
        [&](std::string_view name) {
            if (name == "option" && key && object) {
                const auto it = out.find(*object);
                if (it != out.end() && !it->second.empty()) it->second.back().options.emplace_back(*key, std::string(trim(t)));
            }
            if (name == "option") key.reset();
            if (name == "object") object.reset();
        },
        [&](std::string_view s) {
            if (key) t += s;
        });
    return out;
}

/// What each plate does at a height, by its id, from 1: each `<layer>`'s attributes as written, and its `<mode>`.
std::map<double, Json> custom_gcodes(std::string_view xml) {
    struct Plate {
        Json::Array layers;
        std::string mode;
    };
    std::vector<Plate> plates;
    std::vector<std::pair<double, std::size_t>> ids;
    std::optional<std::size_t> plate;
    read_xml(
        xml,
        [&](std::string_view name, const XmlAttributes& a) {
            if (name == "plate") {
                plates.emplace_back();
                plate = plates.size() - 1;
            } else if (!plate) {
                return;
            } else if (name == "plate_info") {
                if (const std::string* id = attribute(a, "id"); id && !id->empty()) {
                    const double n = number_of(*id);
                    if (std::isfinite(n)) {
                        const auto it = std::find_if(ids.begin(), ids.end(), [&](const auto& x) { return x.first == n; });
                        if (it == ids.end()) ids.emplace_back(n, *plate);
                        else it->second = *plate;
                    }
                }
            } else if (name == "layer") {
                Json layer = Json::object();
                for (const auto& [k, v] : a) layer.set(k, v);
                plates[*plate].layers.push_back(std::move(layer));
            } else if (name == "mode") {
                const std::string* v = attribute(a, "value");
                plates[*plate].mode = v ? *v : "";
            }
        },
        [&](std::string_view name) {
            if (name == "plate") plate.reset();
        });
    std::map<double, Json> out;
    for (const auto& [id, p] : ids)
        if (!plates[p].layers.empty()) out[id] = Json::Object{{"layers", plates[p].layers}, {"mode", plates[p].mode}};
    return out;
}

/// A project's plates and what stands on them, of its files.
Layout layout_of(const std::vector<ZipFile>& files, const Json& project, const SlicerObjects& objects) {
    double bx = 0, by = 0;
    for (const Json& c : list(project, "printable_area")) {
        const auto xy = split(setting_text(c), 'x');
        const double x = number_of(xy[0]), y = xy.size() > 1 ? number_of(xy[1]) : NaN;
        bx = std::fmax(bx, x == 0 || std::isnan(x) ? 0 : x);
        by = std::fmax(by, y == 0 || std::isnan(y) ? 0 : y);
    }
    const auto at = [&](std::string_view key, std::size_t plate) {
        const Json& v = member(project, key);
        return v.is_array() && plate < v.items().size() ? setting_number(v.items()[plate]) : NaN;
    };
    const auto gcodes = custom_gcodes(text_of(files, CUSTOM_GCODES_FILE).value_or(""));
    Layout out{{bx, by}, {}, {}};
    for (std::size_t i = 0; i < objects.plates.size(); ++i) {
        Json settings = Json::object();
        for (const auto& [k, v] : objects.plates[i].settings)
            if (std::find(PLATE_KEYS.begin(), PLATE_KEYS.end(), k) != PLATE_KEYS.end()) settings.set(k, v);
        Plate p{std::move(settings), std::nullopt, std::nullopt};
        const double tx = at("wipe_tower_x", i), ty = at("wipe_tower_y", i);
        if (std::isfinite(tx) && std::isfinite(ty)) p.tower = std::array<double, 2>{tx, ty};
        if (const auto own = gcodes.find(static_cast<double>(i + 1)); own != gcodes.end()) p.gcodes = own->second;
        out.plates.push_back(std::move(p));
    }
    const auto profiles = layer_profiles(text_of(files, LAYER_PROFILES_FILE).value_or(""));
    const auto ranges = layer_ranges(text_of(files, LAYER_RANGES_FILE).value_or(""));
    std::map<std::string, double> seen;
    for (const Read3MFObject& o : read_3mf(files, &objects)) {
        const double instance = seen.count(o.id) ? seen[o.id] : 0;
        seen[o.id] = instance + 1;
        int plate = -1;
        for (std::size_t p = 0; p < objects.plates.size() && plate < 0; ++p)
            for (const auto& [id, i] : objects.plates[p].instances)
                if (id == o.id && i == instance) {
                    plate = static_cast<int>(p);
                    break;
                }
        if (plate < 0 || !o.mesh->count) continue;
        Vec3 min = lowest(), max = highest();
        for (std::size_t t = 0; t < o.mesh->count; ++t) grow_box(min, max, o.mesh->tris.data(), t);
        const auto s = objects.settings.find(o.id);
        Placed one{o.name, s == objects.settings.end() ? Json::object() : record(s->second), static_cast<double>(plate), min, max, {}, std::nullopt, std::nullopt, o.painted};
        for (const auto& v : o.volumes) {
            const auto part = objects.parts.find(o.id + "/" + v.id);
            one.volumes.push_back(Volume{v.kind, part == objects.parts.end() ? std::string() : part->second.name, part == objects.parts.end() ? Json::object() : record(part->second.settings), v.mesh});
        }
        if (const auto pr = profiles.find(static_cast<double>(o.index + 1)); pr != profiles.end()) one.profile = pr->second;
        if (const auto r = ranges.find(static_cast<double>(o.index + 1)); r != ranges.end()) one.ranges = r->second;
        out.objects.push_back(std::move(one));
    }
    return out;
}

}  // namespace

SlicerFile parse_slicer_file(std::span<const std::uint8_t> bytes, bool include_layout) {
    // The package unzipped once, of the files read of it alone: those of its settings, and of its layout where it is asked for.
    std::vector<ZipFile> files;
    try {
        files = unzip(bytes, [&](std::string_view n) { return n == PROJECT_SETTINGS_FILE || n == MODEL_SETTINGS_FILE || (include_layout && (read_by_3mf(n) || n == CUSTOM_GCODES_FILE || n == LAYER_PROFILES_FILE || n == LAYER_RANGES_FILE)); });
    } catch (const std::exception& e) {
        return {std::string("is not a Bambu Studio or OrcaSlicer project: ") + e.what(), Json::object(), std::nullopt};
    }
    Json project;
    try {
        project = Json::parse(text_of(files, PROJECT_SETTINGS_FILE).value_or("null"));
    } catch (const std::invalid_argument&) {
        project = Json::object();
    }
    if (!project.is_object() || text(project["print_settings_id"]).empty() || text(project["printer_settings_id"]).empty())
        return {"is not a Bambu Studio or OrcaSlicer project: it names no printer and process (Metadata/project_settings.config)", Json::object(), std::nullopt};
    std::vector<std::string> colors, differ, inherits;
    for (const Json& c : list(project, "filament_colour")) colors.push_back(text(c));
    for (const Json& c : list(project, "different_settings_to_system")) differ.push_back(text(c));
    for (const Json& c : list(project, "inherits_group")) inherits.push_back(text(c));
    const std::size_t n = colors.size();
    const auto of = [&](const std::string& key, std::optional<std::size_t> slot) -> Json {
        const Json& v = project[key];
        if (slot && v.is_array()) return *slot < v.items().size() ? v.items()[*slot] : Json();
        return v;
    };
    const auto named = [&](const std::string& name, std::size_t at, std::optional<std::size_t> slot) {
        Json changed = Json::object();
        for (const std::string_view k : split(at < differ.size() ? differ[at] : "", ';'))
            if (!k.empty())
                for (const auto& [key, _] : project.members())
                    if (key == k) {
                        changed.set(k, of(key, slot));
                        break;
                    }
        return Json::Object{{"base", at < inherits.size() && !inherits[at].empty() ? inherits[at] : name}, {"name", name}, {"changed", std::move(changed)}};
    };
    const SlicerObjects objects = slicer_objects(text_of(files, MODEL_SETTINGS_FILE).value_or(""));
    std::vector<double> uses(n, 0);
    for (const auto& [object, slot] : objects.extruders)
        if (object.find('/') == std::string::npos && slot <= static_cast<double>(n) && slot == std::floor(slot)) ++uses[static_cast<std::size_t>(slot) - 1];
    double most = -INF;
    for (const double u : uses) most = std::fmax(most, u);
    const auto found = std::find(uses.begin(), uses.end(), most);
    const double main = found == uses.end() ? 0 : static_cast<double>(found - uses.begin());
    Json printer = named(text(project["printer_settings_id"]), n + 1, std::nullopt);
    printer.set("nozzles", std::max(1.0, static_cast<double>(list(project, "nozzle_diameter").size())));
    Json process = named(text(project["print_settings_id"]), 0, std::nullopt);
    process.set("height", setting_number(project["layer_height"]));
    process.set("first", setting_number(project["initial_layer_print_height"]));
    const auto settings_ids = list(project, "filament_settings_id"), types = list(project, "filament_type");
    Json::Array filaments;
    for (std::size_t i = 0; i < n; ++i) {
        Json f = named(text(i < settings_ids.size() ? settings_ids[i] : Json()), i + 1, i);
        const auto color = color_hex(colors[i]);
        f.set("color", color ? Json(*color) : Json(nullptr));
        const std::string type = text(i < types.size() ? types[i] : Json());
        f.set("type", type.empty() ? std::string("PLA") : type);
        filaments.push_back(std::move(f));
    }
    Json settings = Json::Object{{"printer", std::move(printer)}, {"process", std::move(process)}, {"filaments", std::move(filaments)}, {"main", std::max(0.0, main)}};
    std::optional<Layout> layout;
    if (include_layout) {
        try {
            layout = layout_of(files, project, objects);
        } catch (const std::exception& e) {
            return {std::string("is not a Bambu Studio or OrcaSlicer project: ") + e.what(), Json::object(), std::nullopt};
        }
    }
    return {std::nullopt, std::move(settings), std::move(layout)};
}

void register_jobs(cadeng::Registry& registry) {
    using namespace cadeng;
    registry.child("project", [](Job& job) -> Out {
        const SlicerFile read = parse_slicer_file(job.args()[0].bytes(), false);
        if (read.error) return nullptr;
        return Out::Object{{"printer", read.settings["printer"]["base"]}, {"process", read.settings["process"]["base"]}, {"height", read.settings["process"]["height"]}};
    });
}

}  // namespace bambu
