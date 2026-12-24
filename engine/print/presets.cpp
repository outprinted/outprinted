// OrcaSlicer's presets (print.hpp): each maker's profiles its release ships, as
// many as the checkout's `.cache/orcaslicer` install keeps (`pnpm setup:orca`),
// Bambu Lab's among them, and the library of filaments beside them. Merges
// preset inheritance chains, finds the presets that are for a printer as
// OrcaSlicer's app lists them, and applies per-project overrides for slicing.
#include <algorithm>
#include <array>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <regex>
#include <stdexcept>
#include <unordered_map>

#include "platform/platform.hpp"
#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

/// Every preset of a release's profiles, by kind and name ("filament:Bambu PLA Basic @BBL A1"), in the order each name was first read, a name read again its last preset.
struct Index {
    std::vector<std::pair<std::string, Json>> presets;
    std::unordered_map<std::string, std::size_t> at;
    const Json* get(const std::string& key) const {
        const auto it = at.find(key);
        return it == at.end() ? nullptr : &presets[it->second].second;
    }
    void set(std::string key, Json preset) {
        const auto [it, fresh] = at.try_emplace(key, presets.size());
        if (fresh) presets.emplace_back(std::move(key), std::move(preset));
        else presets[it->second].second = std::move(preset);
    }
};

/// A process preset as process_for weighs it: its name, itself merged with its parents, which says the printers it is for, its family ("High Quality") and its layers.
struct ProcessPreset {
    std::string name;
    Json merged;
    std::string family;
    double height, first;
};

/// The library of filaments OrcaSlicer ships beside its makers' profiles: a maker's filament may inherit from it, and any printer prints its own.
const std::string LIBRARY = "OrcaFilamentLibrary";
/// Bambu Lab's profiles, whose filaments' ids are what a Bambu printer reports of a spool.
const std::string BAMBU = "BBL";

/// A release's profiles: each maker's presets, by its folder ("BBL", "Prusa"), the library's among them; the maker of each printer a person picks, by its preset's name; and each maker's processes, weighed once asked.
struct Release {
    std::map<std::string, Index> makers;
    std::unordered_map<std::string, std::string> maker_of;
    std::once_flag listed;
    std::mutex weighing;
    std::map<std::string, std::vector<ProcessPreset>> processes;
};

/// The presets a maker's preset may name as its parent, as OrcaSlicer's app resolves them: the maker's own, then the library's.
struct Profiles {
    const Index& own;
    const Index* library;
    const Json* get(const std::string& key) const {
        if (const Json* p = own.get(key)) return p;
        return library ? library->get(key) : nullptr;
    }
};

bool truthy(const Json& v) {
    if (v.absent() || v.is_null()) return false;
    if (v.is_bool()) return v.boolean();
    if (v.is_number()) return v.number() != 0 && !std::isnan(v.number());
    if (v.is_string()) return !v.string().empty();
    return true;
}

std::filesystem::path as_path(std::string_view p) { return std::filesystem::path(std::u8string_view(reinterpret_cast<const char8_t*>(p.data()), p.size())); }

std::string utf8_path(const std::filesystem::path& p) {
    const auto u = p.generic_u8string();
    return std::string(reinterpret_cast<const char*>(u.data()), u.size());
}

std::string read_file(const std::string& path) {
    std::ifstream f(as_path(path), std::ios::binary);
    if (!f) throw std::runtime_error("cannot read " + path);
    const std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    return utf8_text(bytes);
}

/// The files and folders under `dir`, breadth first: each folder's names in their bytes' order, a folder's listed after all of the one above; a name its path from `dir`.
std::vector<std::string> listed_under(const std::string& dir) {
    std::vector<std::string> out, queue{""};
    std::error_code ec;
    for (std::size_t q = 0; q < queue.size(); ++q) {
        const std::string rel = queue[q];
        const std::string path = rel.empty() ? dir : dir + "/" + rel;
        if (!std::filesystem::is_directory(as_path(path), ec)) {
            if (q == 0) throw std::runtime_error("cannot list " + path);
            continue;
        }
        std::vector<std::string> names = platform::names(path);
        std::sort(names.begin(), names.end(), [](const std::string& a, const std::string& b) { return std::strcmp(a.c_str(), b.c_str()) < 0; });
        for (const std::string& name : names) {
            const std::string at = rel.empty() ? name : rel + "/" + name;
            out.push_back(at);
            if (std::filesystem::is_directory(as_path(dir + "/" + at), ec)) queue.push_back(at);
        }
    }
    return out;
}

/**
 * A preset's file as OrcaSlicer takes it where that writes a setting as older
 * releases did, or as Bambu Studio does (its PrintConfigDef::handle_legacy and
 * ConfigBase::load_from_json): under the name and by the value it has now. Left
 * as written, the old name is read over whatever is set by the new one.
 */
void renew(Json& preset) {
    static constexpr std::array<std::pair<const char*, const char*>, 3> NAMES{{{"sparse_infill_anchor", "infill_anchor"}, {"sparse_infill_anchor_max", "infill_anchor_max"}, {"chamber_temperatures", "chamber_temperature"}}};
    for (const auto& [old, name] : NAMES)
        if (Json value = preset[old]; !value.absent()) preset.erase(old).set(name, std::move(value));
    // The walls and the infill had one order between them: "infill/outer wall/inner wall".
    if (const Json order = preset["wall_infill_order"]; order.is_string()) {
        std::string_view walls = order.string();
        preset.erase("wall_infill_order");
        if (walls.starts_with("infill/")) walls.remove_prefix(7), preset.set("is_infill_first", "1");
        else if (walls.ends_with("/infill")) walls.remove_suffix(7);
        if (preset["wall_sequence"].absent()) preset.set("wall_sequence", std::string(walls));
    }
    for (const char* key : {"sparse_infill_pattern", "top_surface_pattern", "bottom_surface_pattern", "internal_solid_infill_pattern", "ironing_pattern", "support_ironing_pattern"})
        if (preset[key].is_string() && preset[key].string() == "zig-zag") preset.set(key, "rectilinear");
    if (preset["wall_direction"].is_string() && preset["wall_direction"].string() == "auto") preset.set("wall_direction", "ccw");
    if (setting_text(preset["ironing_angle"]).starts_with('-')) preset.set("ironing_angle", "0");
    // A share, of a setting that takes none: of these it is no value, and the parent's stands; of those after, the number it starts with.
    const auto share = [&](const char* key) { return preset[key].is_string() && preset[key].string().ends_with('%'); };
    for (const char* key : {"initial_layer_print_height", "initial_layer_speed", "internal_solid_infill_speed", "top_surface_speed", "support_interface_speed", "outer_wall_speed", "support_object_xy_distance"})
        if (share(key)) preset.erase(key);
    for (const char* key : {"initial_layer_infill_speed", "ironing_speed"})
        if (share(key)) preset.set(key, preset[key].string().substr(0, preset[key].string().size() - 1));
}

std::mutex releases_mutex;
std::map<std::string, std::unique_ptr<Release>> releases;

/// OrcaSlicer beside the engine's install: its folder and its version, as orca.ts slicerUnder finds it; none where it is not installed.
struct Slicer {
    std::string dir, version;
};

std::optional<Slicer> slicer_under() {
    namespace fs = std::filesystem;
    std::error_code ec;
    const fs::path target = as_path(platform::installed_at()).parent_path() / "orcaslicer";
    const fs::path real = fs::canonical(target, ec);
    if (ec) return std::nullopt;
    const fs::path bin = real / "bin" / "orca-slicer";
    constexpr fs::perms EXEC = fs::perms::owner_exec | fs::perms::group_exec | fs::perms::others_exec;
    const bool has_bin = fs::is_regular_file(bin, ec) && ((fs::status(bin, ec).permissions() & EXEC) != fs::perms::none);
    const bool has_exe = fs::is_regular_file(real / "orca-slicer-cli.exe", ec);
    if (!has_bin && !has_exe) return std::nullopt;
    const std::string dir = utf8_path(real);
    try {
        return Slicer{dir, std::string(trim(read_file(dir + "/.orcaslicer-version")))};
    } catch (const std::exception&) {
        return std::nullopt;
    }
}

/// A preset merged with its parents, the nearest last, as OrcaSlicer's app would select it.
Json complete(const Profiles& index, const std::string& kind, const std::string& name) {
    std::vector<const Json*> chain;
    for (Json at = name; truthy(at); at = (*chain.back())["inherits"]) {
        const Json* preset = index.get(kind + ":" + setting_text(at));
        if (!preset || chain.size() > 20)
            throw std::runtime_error("OrcaSlicer's " + kind + " preset \"" + (chain.empty() ? name : (*chain.back())["name"].string()) + "\" inherits \"" + setting_text(at) + "\", which its profiles do not have");
        chain.push_back(preset);
    }
    Json out = Json::object();
    for (auto it = chain.rbegin(); it != chain.rend(); ++it) out.merge(**it);
    return out;
}

Release& release_of(const std::string& release) {
    Release* r;
    {
        const std::lock_guard lock(releases_mutex);
        auto& slot = releases[release];
        if (!slot) slot = std::make_unique<Release>();
        r = slot.get();
    }
    std::call_once(r->listed, [&] {
        const auto slicer = slicer_under();
        if (!slicer || slicer->version != release) throw std::runtime_error(slicer ? "the box has OrcaSlicer " + slicer->version + ", not " + release : "the box has no OrcaSlicer " + release);
        const std::string profiles = slicer->dir + "/resources/profiles";
        std::error_code ec;
        std::vector<std::string> makers = platform::names(profiles);
        std::sort(makers.begin(), makers.end(), [](const std::string& a, const std::string& b) { return std::strcmp(a.c_str(), b.c_str()) < 0; });
        for (const std::string& maker : makers) {
            if (!std::filesystem::is_directory(as_path(profiles + "/" + maker), ec)) continue;
            Index index;
            for (const char* kind : {"machine", "process", "filament"}) {
                const std::string dir = profiles + "/" + maker + "/" + kind;
                if (!std::filesystem::is_directory(as_path(dir), ec)) continue;
                for (const std::string& file : listed_under(dir)) {
                    if (file.size() < 5 || file.compare(file.size() - 5, 5, ".json") != 0) continue;
                    Json preset = Json::parse(read_file(dir + "/" + file));
                    if (!preset["name"].is_string()) continue;
                    renew(preset);
                    if (std::string(kind) == "machine" && preset["instantiation"].is_string() && preset["instantiation"].string() == "true") r->maker_of[preset["name"].string()] = maker;
                    std::string key = std::string(kind) + ":" + preset["name"].string();
                    index.set(std::move(key), std::move(preset));
                }
            }
            r->makers.emplace(maker, std::move(index));
        }
        if (!r->makers.contains(BAMBU)) throw std::runtime_error("the box's OrcaSlicer " + release + " has no Bambu Lab profiles: run pnpm setup:orca");
    });
    return *r;
}

/// A maker's presets as its own name their parents: the library's a filament of its own may inherit from, or the library's alone.
Profiles profiles_of(const Release& r, const std::string& maker) {
    const auto library = r.makers.find(LIBRARY);
    return {r.makers.at(maker), maker == LIBRARY || library == r.makers.end() ? nullptr : &library->second};
}

/// The maker whose profiles have a printer, by its preset's name; none where none has it.
const std::string* maker_of(const Release& r, const std::string& printer) {
    const auto it = r.maker_of.find(printer);
    return it == r.maker_of.end() ? nullptr : &it->second;
}

/// A maker's process presets a person can pick, merged.
const std::vector<ProcessPreset>& processes_of(Release& r, const std::string& maker) {
    const std::lock_guard lock(r.weighing);
    const auto [at, fresh] = r.processes.try_emplace(maker);
    if (!fresh) return at->second;
    const Profiles index = profiles_of(r, maker);
    for (const auto& [key, p] : index.own.presets) {
        if (key.rfind("process:", 0) != 0 || !p["instantiation"].is_string() || p["instantiation"].string() != "true") continue;
        Json merged = complete(index, "process", p["name"].string());
        const double height = setting_number(merged["layer_height"]), first = setting_number(merged["initial_layer_print_height"]);
        at->second.push_back({p["name"].string(), std::move(merged), family_of(p["name"].string()), height, first});
    }
    return at->second;
}

/// Whether a preset's list of printers names `x`: an array's element, or a string's part.
bool includes(const Json& list, const std::string& x) {
    if (list.is_string()) return list.string().find(x) != std::string::npos;
    if (!list.is_array()) return false;
    return std::any_of(list.items().begin(), list.items().end(), [&](const Json& v) { return v.is_string() && v.string() == x; });
}

/// A setting of a printer as a condition reads it: a list's first.
const Json& first_of(const Json& v) { return v.is_array() && !v.items().empty() ? v.items()[0] : v; }

/// Whether `text` matches all of `pattern`, as OrcaSlicer's conditions match (PlaceholderParser regex_op, Boost's Perl syntax): a `.` matching a line's end too.
bool matches(const std::string& text, std::string_view pattern) {
    static std::mutex cache_lock;
    static std::unordered_map<std::string, std::shared_ptr<const std::regex>> cache;
    const std::string key(pattern);
    std::shared_ptr<const std::regex> re;
    bool hit = false;
    {
        const std::lock_guard lock(cache_lock);
        if (const auto it = cache.find(key); it != cache.end()) {
            re = it->second;
            hit = true;
        }
    }
    if (!hit) {
        std::string ecma;
        bool escaped = false, in_class = false;
        for (const char c : pattern) {
            if (escaped) ecma += c, escaped = false;
            else if (c == '\\') ecma += c, escaped = true;
            else if (c == '[') ecma += c, in_class = true;
            else if (c == ']') ecma += c, in_class = false;
            else if (c == '.' && !in_class) ecma += "[\\s\\S]";
            else ecma += c;
        }
        try {
            re = std::make_shared<const std::regex>(ecma);
        } catch (const std::regex_error&) {
            re.reset();
        }
        const std::lock_guard lock(cache_lock);
        if (cache.size() >= 512) cache.clear();
        const auto [it, _] = cache.emplace(key, re);
        re = it->second;
    }
    if (!re) return false;
    try {
        return std::regex_match(text, *re);
    } catch (const std::regex_error&) {
        return false;
    }
}

/**
 * Whether a printer's settings meet a preset's compatible_printers_condition,
 * as OrcaSlicer's app weighs it, for the conditions its makers' profiles
 * write: terms joined by `and`, each a setting matching (`=~`) or not
 * (`!~`) a pattern, a number setting equal to a number, or a switch on. A
 * condition of any other words holds of no printer here.
 */
bool holds(std::string_view condition, const Json& machine) {
    static const std::regex AND(R"(\s+and\s+)");
    static const std::regex MATCH(R"(^\s*(\w+)(?:\[0\])?\s*([=!])~\s*/(.*)/\s*$)"), EQUAL(R"(^\s*(\w+)(?:\[0\])?\s*==\s*([-\d.]+)\s*$)"), ON(R"(^\s*(\w+)\s*$)");
    const std::string all(condition);
    for (std::sregex_token_iterator it(all.begin(), all.end(), AND, -1), end; it != end; ++it) {
        const std::string term = *it;
        std::smatch m;
        if (std::regex_match(term, m, MATCH)) {
            if (matches(setting_text(first_of(machine[m[1].str()])), m[3].str()) != (m[2].str() == "=")) return false;
        } else if (std::regex_match(term, m, EQUAL)) {
            if (std::abs(setting_number(first_of(machine[m[1].str()])) - number_of(m[2].str())) > 1e-9) return false;
        } else if (std::regex_match(term, m, ON)) {
            if (setting_number(first_of(machine[m[1].str()])) == 0 || std::isnan(setting_number(first_of(machine[m[1].str()])))) return false;
        } else
            return false;
    }
    return true;
}

/// Whether a preset, merged, is for a printer, as OrcaSlicer's app lists it: its compatible_printers name the printer; where they name none, its compatible_printers_condition holds of the printer's settings, merged; where it has neither, it is for every printer.
bool compatible(const Json& preset, const std::string& printer, const Json& machine) {
    const Json& listed = preset["compatible_printers"];
    if (listed.is_array() ? !listed.items().empty() : truthy(listed)) return includes(listed, printer);
    const Json& condition = preset["compatible_printers_condition"];
    return !truthy(condition) || holds(setting_text(condition), machine);
}

/// Each printable ASCII character's primary weight in ICU's root collation, the order a person reads names in: punctuation, then digits, then letters, each letter's two cases alike.
constexpr std::array<int, 95> PRIMARY = {0,  6,  10, 22, 32, 23, 21, 9,  11, 12, 18, 26, 3,  2,  8,  19, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 5,  4,  27, 28, 29, 7,
                                         17, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 13, 20, 14, 25, 1,
                                         24, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 15, 30, 16, 31};

/// Two names of printable ASCII in the order ICU's root collation gives them: by the characters' primary weights, a string before those it begins, then a lowercase letter before its capital; other bytes by their value.
int locale_compare(std::string_view a, std::string_view b) {
    const auto weight = [](char c) {
        const auto u = static_cast<unsigned char>(c);
        return u >= 0x20 && u <= 0x7E ? PRIMARY[u - 0x20] : 1000 + u;
    };
    for (std::size_t i = 0; i < a.size() && i < b.size(); ++i)
        if (weight(a[i]) != weight(b[i])) return weight(a[i]) < weight(b[i]) ? -1 : 1;
    if (a.size() != b.size()) return a.size() < b.size() ? -1 : 1;
    for (std::size_t i = 0; i < a.size(); ++i)
        if (a[i] != b[i]) return a[i] >= 'a' && a[i] <= 'z' ? -1 : 1;
    return 0;
}

/**
 * A preset with the settings a project changed from it set over it, as
 * Bambu Studio loads a project (PresetCollection::load_external_preset):
 * `slot` is the list's place in `different_settings_to_system` — 0 the
 * process, then each filament, then the printer — and a filament's value is
 * its own of the project's list, one per filament.
 */
Json changed_from(Json preset, const Json& project, std::size_t slot, std::optional<std::size_t> filament = std::nullopt) {
    const Json& lists = project["different_settings_to_system"];
    const Json* keys = lists.is_array() && slot < lists.items().size() ? &lists.items()[slot] : nullptr;
    if (!keys || !keys->is_string()) return preset;
    const std::string_view list = keys->string();
    for (std::size_t from = 0; from <= list.size();) {
        const std::size_t end = std::min(list.find(';', from), list.size());
        const std::string_view key = list.substr(from, end - from);
        from = end + 1;
        const Json& value = project[key];
        if (key.empty() || value.absent()) continue;
        if (!filament || !value.is_array()) {
            preset.set(key, value);
            continue;
        }
        // Its own of the list, or the list's first where it has none.
        const auto& each = value.items();
        const Json& own = *filament < each.size() ? each[*filament] : Json();
        preset.set(key, Json::Array{!own.absent() && !own.is_null() ? own : !each.empty() ? each[0] : Json(nullptr)});
    }
    return preset;
}

/// Bambu's plain line of processes, standard first: the ones a layer height means when nothing else is asked.
const std::vector<std::string> PLAIN = {"Standard", "Optimal", "Fine", "Extra Fine", "Draft", "Extra Draft"};

/// `name.replace(/\s*@.*$/, "")`: from the first `@` that nothing but the line runs to the end from, with the whitespace before it.
std::string before_at(std::string_view name) {
    const auto terminator_from = [&](std::size_t i) {
        for (; i < name.size(); ++i) {
            if (name[i] == '\n' || name[i] == '\r') return true;
            if (name.substr(i, 3) == "\xE2\x80\xA8" || name.substr(i, 3) == "\xE2\x80\xA9") return true;
        }
        return false;
    };
    for (std::size_t i = 0; i < name.size();) {
        std::size_t j = i;
        while (j < name.size() && is_space(name[j])) ++j;
        if (j < name.size() && name[j] == '@' && !terminator_from(j + 1)) return std::string(name.substr(0, i));
        const auto b = static_cast<unsigned char>(name[i]);
        i += b < 0x80 ? 1 : b >= 0xF0 ? 4 : b >= 0xE0 ? 3 : 2;
    }
    return std::string(name);
}

/// The name these profiles have a filament by: its own, or where a newer Bambu Studio names one for its printer that they lack (the P1S's, which here shares the X1 Carbon's), that of its family they give the printer.
std::string filament_here(const Profiles& index, const std::string& release, const std::string& printer, const std::string& name) {
    if (index.get("filament:" + name)) return name;
    const auto same = filament_for(release, printer, family_of(name));
    return same ? same->name : name;
}

}  // namespace

std::string family_of(std::string_view name) {
    // name.replace(/^[\d.]+mm\s+/, "").
    std::size_t i = 0;
    while (i < name.size() && ((name[i] >= '0' && name[i] <= '9') || name[i] == '.')) ++i;
    if (i > 0 && name.substr(i, 2) == "mm" && i + 2 < name.size() && is_space(name[i + 2])) {
        i += 2;
        while (i < name.size() && is_space(name[i])) ++i;
        name.remove_prefix(i);
    }
    return before_at(name);
}

std::optional<std::string> box_release() {
    const auto slicer = slicer_under();
    return slicer ? std::optional<std::string>(slicer->version) : std::nullopt;
}

std::vector<std::string> measured_colors() {
    const auto slicer = slicer_under();
    if (!slicer) return {};
    std::vector<std::string> out;
    for (const char* name : {"standard", "dual_standard", "dual_highflow"}) {
        const std::string path = slicer->dir + "/resources/flush/flush_data_" + name + ".txt";
        std::error_code ec;
        if (!std::filesystem::is_regular_file(as_path(path), ec)) throw std::runtime_error("the box's OrcaSlicer " + slicer->version + " has no " + path + ": run pnpm setup:orca");
        out.push_back(read_file(path));
    }
    return out;
}

Json slicer_presets(const std::string& release, const Value& settings) {
    Release& r = release_of(release);
    const Json project = Json::of(settings);
    const Json& named = project["filament_settings_id"];
    const std::string printer = project["printer_settings_id"].string();
    const std::string* maker = maker_of(r, printer);
    if (!maker) return Json::Object{{"missing", Json::Array{Json::Object{{"kind", "machine"}, {"name", printer}}}}};
    const Profiles index = profiles_of(r, *maker);
    std::vector<std::pair<std::string, std::string>> wanted{{"machine", printer}, {"process", project["print_settings_id"].string()}};
    if (named.is_array())
        for (const Json& f : named.items()) wanted.emplace_back("filament", filament_here(index, release, printer, f.string()));
    Json::Array missing;
    for (const auto& [kind, name] : wanted)
        if (!index.get(kind + ":" + name)) missing.push_back(Json::Object{{"kind", kind}, {"name", name}});
    if (!missing.empty()) return Json::Object{{"missing", std::move(missing)}};
    const std::size_t count = wanted.size() - 2;
    Json machine = complete(index, "machine", printer);
    const Json* model = index.get("machine:" + setting_text(machine["printer_model"]));
    // The plate the person picked, else the printer's own; one whose model names none prints on the one OrcaSlicer's app gives it then (Preset::get_default_bed_type).
    const Json bed = project["curr_bed_type"].is_string() ? project["curr_bed_type"] : model && truthy((*model)["default_bed_type"]) ? (*model)["default_bed_type"] : Json(std::string("High Temp Plate"));
    machine = changed_from(std::move(machine), project, count + 1);
    Json process = changed_from(complete(index, "process", wanted[1].second), project, 0);
    const Json layers = Json::Object{{"height", setting_number(process["layer_height"])}, {"first", setting_number(process["initial_layer_print_height"])}};
    Json::Array filaments;
    for (std::size_t i = 0; i < count; ++i) filaments.push_back(changed_from(complete(index, "filament", wanted[i + 2].second), project, i + 1, i));
    Json out = Json::Object{{"machine", std::move(machine)}, {"process", std::move(process)}, {"filaments", std::move(filaments)}};
    out.set("bed", bed);
    out.set("layers", layers);
    return out;
}

namespace {

/// A printer's maker's profiles and its own machine preset, merged; none where no maker has the printer.
struct Of {
    Release& release;
    const std::string& maker;
    Profiles own;
    Json machine;
};
std::optional<Of> printer_of(const std::string& release, const std::string& printer) {
    Release& r = release_of(release);
    const std::string* maker = maker_of(r, printer);
    if (!maker) return std::nullopt;
    const Profiles own = profiles_of(r, *maker);
    return Of{r, *maker, own, complete(own, "machine", printer)};
}

/// Whether a filament preset is a spool to pick for a 0.4 mm nozzle: one its maker ships (`instantiation`), not named for another nozzle.
bool pickable(const Json& preset) {
    if (!preset["instantiation"].is_string() || preset["instantiation"].string() != "true") return false;
    const std::string& name = preset["name"].string();
    // / 0\.[268] nozzle$/.
    const std::string_view end = name.size() >= 11 ? std::string_view(name).substr(name.size() - 11) : std::string_view();
    return !(end.size() == 11 && end.substr(0, 3) == " 0." && (end[3] == '2' || end[3] == '6' || end[3] == '8') && end.substr(4) == " nozzle");
}

Pick picked_of(const Json& filament) {
    const Json& type = filament["filament_type"];
    return {filament["name"].string(), setting_text(filament["filament_id"]), setting_text(first_of(type))};
}

bool takes(const Of& of, const std::string& bed) {
    if (of.maker != BAMBU) return false;
    const Json* model = of.own.get("machine:" + setting_text(of.machine["printer_model"]));
    const std::string refused = ";" + (model ? setting_text((*model)["not_support_bed_type"]) : "") + ";";
    const auto named = [&](const std::string& name) { return refused.find(";" + name + ";") != std::string::npos; };
    // The models say "Smooth Cool Plate" of the one a project is set to as "Cool Plate".
    return !named(bed) && !(bed == "Cool Plate" && named("Smooth Cool Plate"));
}

}  // namespace

std::optional<Pick> filament_for(const std::string& release, const std::string& printer, const std::string& family) {
    const auto of = printer_of(release, printer);
    if (!of) return std::nullopt;
    // The printer's maker's own, and where it has none of the family, the library's, which every printer prints.
    std::vector<Json> fits;
    for (const std::string* from : {&of->maker, &LIBRARY}) {
        if (!of->release.makers.contains(*from)) continue;
        const Profiles index = profiles_of(of->release, *from);
        for (const auto& [key, p] : index.own.presets) {
            if (key.rfind("filament:", 0) != 0 || !pickable(p) || family_of(p["name"].string()) != family) continue;
            Json merged = complete(index, "filament", p["name"].string());
            if (compatible(merged, printer, of->machine)) fits.push_back(std::move(merged));
        }
        if (!fits.empty()) break;
    }
    std::stable_sort(fits.begin(), fits.end(), [](const Json& a, const Json& b) { return a["name"].string().size() < b["name"].string().size(); });
    return fits.empty() ? std::nullopt : std::optional<Pick>(picked_of(fits[0]));
}

std::optional<Pick> filament_picked(const std::string& release, const std::string& printer, const std::string& name) {
    const auto of = printer_of(release, printer);
    if (!of) return std::nullopt;
    if (of->own.get("filament:" + name)) {
        const Json merged = complete(of->own, "filament", name);
        if (compatible(merged, printer, of->machine)) return picked_of(merged);
    }
    return filament_for(release, printer, family_of(name));
}

std::optional<Process> process_picked(const std::string& release, const std::string& printer, const std::string& name) {
    const auto of = printer_of(release, printer);
    if (!of) return std::nullopt;
    for (const ProcessPreset& p : processes_of(of->release, of->maker))
        if (p.name == name && compatible(p.merged, printer, of->machine)) return Process{p.name, p.height, p.first};
    // Another printer's, by the layer height and the family its name gives: "0.20mm Standard @BBL A1".
    const std::size_t mm = name.find("mm");
    const double height = mm == std::string::npos ? std::numeric_limits<double>::quiet_NaN() : number_of(name.substr(0, mm));
    if (std::isnan(height)) return std::nullopt;
    auto found = process_for(release, printer, height, family_of(name));
    return std::holds_alternative<Process>(found) ? std::optional<Process>(std::get<Process>(std::move(found))) : std::nullopt;
}

Json as_preset(const std::string& release, const std::string& printer, const std::string& process, const Pairs& changed) {
    const auto of = printer_of(release, printer);
    const Json preset = of && of->own.get("process:" + process) ? complete(of->own, "process", process) : Json::object();
    Json out = Json::object();
    for (const auto& [k, v] : changed) out.set(k, preset[k].is_array() ? Json(Json::Array(std::max<std::size_t>(1, preset[k].items().size()), Json(v))) : Json(v));
    return out;
}

bool takes_bed(const Printer& printer, const std::string& bed) {
    const auto release = box_release();
    const auto of = release ? printer_of(*release, printer.name) : std::nullopt;
    return !of || takes(*of, bed);
}

Json presets_for(const std::string& release, const std::string& printer, const cadeng::Value& beds) {
    const auto of = printer_of(release, printer);
    if (!of) return Json::Object{{"processes", Json::Array{}}, {"filaments", Json::Array{}}, {"beds", Json::Array{}}};
    std::vector<const ProcessPreset*> fits;
    for (const ProcessPreset& p : processes_of(of->release, of->maker))
        if (compatible(p.merged, printer, of->machine)) fits.push_back(&p);
    std::stable_sort(fits.begin(), fits.end(), [](const ProcessPreset* a, const ProcessPreset* b) { return a->height != b->height ? a->height < b->height : locale_compare(a->name, b->name) < 0; });
    Json::Array processes;
    for (const ProcessPreset* p : fits) processes.push_back(Json::Object{{"name", p->name}, {"height", p->height}});
    // The maker's own, then the library's, whose names its maker's profiles may already have.
    std::vector<Json> filaments;
    std::unordered_map<std::string, bool> listed;
    for (const std::string* from : {&of->maker, &LIBRARY}) {
        if (!of->release.makers.contains(*from)) continue;
        const Profiles index = profiles_of(of->release, *from);
        for (const auto& [key, p] : index.own.presets) {
            if (key.rfind("filament:", 0) != 0 || !pickable(p)) continue;
            const Json merged = complete(index, "filament", p["name"].string());
            if (!compatible(merged, printer, of->machine) || !listed.emplace(family_of(p["name"].string()), true).second) continue;
            filaments.push_back(Json::Object{{"name", p["name"].string()}, {"type", setting_text(first_of(merged["filament_type"]))}, {"maker", setting_text(first_of(merged["filament_vendor"]))}});
        }
    }
    std::stable_sort(filaments.begin(), filaments.end(), [](const Json& a, const Json& b) { return locale_compare(a["name"].string(), b["name"].string()) < 0; });
    Json::Array on;
    for (std::size_t i = 0; i < beds.size(); ++i)
        if (const std::string name(beds[i].string()); takes(*of, name)) on.emplace_back(name);
    return Json::Object{{"processes", std::move(processes)}, {"filaments", Json::Array(std::make_move_iterator(filaments.begin()), std::make_move_iterator(filaments.end()))}, {"beds", std::move(on)}};
}

HeadClearance head_clearance(const Printer& printer) {
    const auto release = box_release();
    const auto of = release ? printer_of(*release, printer.name) : std::nullopt;
    HeadClearance out;
    if (!of) return out;
    const auto read = [&](const char* key) {
        const Json& v = of->machine[key];
        return !v.absent() && !v.is_null() ? setting_number(v) : 0.0;
    };
    // Bambu's presets name the XY radius one way and OrcaSlicer's the other.
    out.radius = std::fmax(read("extruder_clearance_radius"), read("extruder_clearance_max_radius"));
    out.rod = read("extruder_clearance_height_to_rod");
    out.lid = read("extruder_clearance_height_to_lid");
    return out;
}

Json preset_values(const std::string& release, const std::string& printer, const std::string& kind, const std::string& name) {
    const auto of = printer_of(release, printer);
    if (!of) return nullptr;
    const std::string here = kind == "filament" ? filament_here(of->own, release, printer, name) : name;
    return of->own.get(kind + ":" + here) ? complete(of->own, kind, here) : Json(nullptr);
}

std::variant<Process, std::string> process_for(const std::string& release, const std::string& printer, double height, const std::optional<std::string>& family) {
    Release& r = release_of(release);
    const std::string* maker = maker_of(r, printer);
    if (!maker) return "OrcaSlicer " + release + "'s profiles have no printer \"" + printer + "\"";
    const Json machine = complete(profiles_of(r, *maker), "machine", printer);
    std::vector<const ProcessPreset*> fits;
    for (const ProcessPreset& p : processes_of(r, *maker))
        if (compatible(p.merged, printer, machine)) fits.push_back(&p);
    if (fits.empty()) return "OrcaSlicer " + release + "'s profiles have no process for the " + printer;
    const auto rank = [&](const ProcessPreset* p) {
        if (family && p->family == *family) return 0.0;
        const auto at = std::find(PLAIN.begin(), PLAIN.end(), p->family);
        return 1.0 + static_cast<double>(at - PLAIN.begin());
    };
    double nearest = INF;
    for (const ProcessPreset* p : fits) nearest = std::fmin(nearest, std::abs(p->height - height));
    std::vector<const ProcessPreset*> best;
    for (const ProcessPreset* p : fits)
        if (std::abs(std::abs(p->height - height) - nearest) < 1e-6) best.push_back(p);
    std::stable_sort(best.begin(), best.end(), [&](const ProcessPreset* a, const ProcessPreset* b) {
        const double ra = rank(a), rb = rank(b);
        if (ra != rb) return ra < rb;
        if (cadeng::less_double(a->height, b->height)) return true;
        if (cadeng::less_double(b->height, a->height)) return false;
        return locale_compare(a->name, b->name) < 0;
    });
    if (best.empty()) throw std::runtime_error("OrcaSlicer " + release + "'s profiles give the " + printer + "'s processes no layer height");
    return Process{best[0]->name, best[0]->height, best[0]->first};
}

Json filament_named(const std::string& release, const Value& ids) {
    Json out = Json::object();
    const auto asked = [&](const std::string& id) {
        for (std::size_t i = 0; i < ids.size(); ++i)
            if (ids[i].is_string() && ids[i].string() == id) return true;
        return false;
    };
    for (const auto& [key, preset] : release_of(release).makers.at(BAMBU).presets) {
        if (key.rfind("filament:", 0) != 0 || !preset["filament_id"].is_string()) continue;
        const std::string& id = preset["filament_id"].string();
        if (asked(id) && !truthy(out[id])) out.set(id, before_at(preset["name"].string()));
    }
    return out;
}

}  // namespace print
