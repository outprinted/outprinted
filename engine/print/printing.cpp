// Print jobs (print.hpp): Bambu Studio `.3mf` project generation (`print.bambuFile`),
// print plans (`print.printPlanOf`), and BOM pieces (`print.printedOf`), using
// `cad` and `bambu` domains in-process / via Job::ask, each piece as many
// times as the program counts it.
#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <functional>
#include <map>
#include <numeric>
#include <set>
#include <variant>

#include "core/mesh.hpp"
#include "core/sha256.hpp"
#include "core/threemf.hpp"
#include "core/zip.hpp"
#include "bambu/bambu.hpp"
#include "cad/measure.hpp"
#include "cad/parts.hpp"
#include "cad/pictures.hpp"
#include "cad/solids.hpp"
#include "cad/viewport.hpp"
#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

std::optional<std::string> string_of(const Value& v) { return v.is_string() ? std::optional<std::string>(std::string(v.string())) : std::nullopt; }
std::optional<double> number_of(const Value& v) { return v.is_number() ? std::optional<double>(v.number()) : std::nullopt; }
std::optional<bool> bool_of(const Value& v) { return v.is_bool() ? std::optional<bool>(v.boolean()) : std::nullopt; }

Counts counts_of(const Value& v) {
    Counts out;
    if (v.is_object())
        for (const std::string_view k : v.keys()) {
            const double raw = v[k].number();
            if (std::isfinite(raw)) out.emplace(std::string(k), std::clamp(std::floor(raw), 0.0, 1000.0));
        }
    return out;
}

Pairs pairs_of(const Value& v) {
    Pairs out;
    if (v.is_object())
        for (const std::string_view k : v.keys()) out.emplace_back(std::string(k), std::string(v[k].string()));
    return out;
}

Overrides overrides_of(const Value& v) {
    Overrides out;
    if (!v.is_object()) return out;
    for (const std::string_view k : v.keys()) {
        const Value e = v[k];
        if (!e.is_object()) continue;
        PieceOverride ov;
        if (e["walls"].is_number()) ov.walls = e["walls"].number();
        if (e["infill"].is_number()) ov.infill = e["infill"].number();
        if (e["plate"].is_number()) {
            const double raw_plate = e["plate"].number();
            if (std::isfinite(raw_plate) && raw_plate >= 1.0 && raw_plate <= 100.0) ov.plate = static_cast<int>(std::floor(raw_plate));
        }
        ov.changed = pairs_of(e["changed"]);
        out.emplace(std::string(k), ov);
    }
    return out;
}

Settings settings_of(const Value& v) {
    Settings s{string_of(v["material"]), string_of(v["supportMaterial"]), string_of(v["printSequence"]), number_of(v["walls"]), number_of(v["infill"]), number_of(v["layerHeight"]), bool_of(v["singleColor"]), bool_of(v["brim"]), bool_of(v["supports"]), bool_of(v["ironing"]), bool_of(v["variableLayers"]), {}, counts_of(v["counts"]), overrides_of(v["overrides"]), string_of(v["process"]).value_or(""), string_of(v["bed"]).value_or(""), pairs_of(v["changed"]), {}};
    if (v["filaments"].is_object())
        for (const std::string_view k : v["filaments"].keys()) s.filaments.emplace(std::string(k), FilamentPick{string_of(v["filaments"][k]["preset"]).value_or(""), pairs_of(v["filaments"][k]["changed"])});
    for (std::size_t i = 0; v["pauses"].is_array() && i < v["pauses"].size(); ++i) s.pauses.push_back(v["pauses"][i].number());
    // The two the layout and its warnings read: as the person set them, where they did.
    if (const std::string* on = s.set_to("enable_support")) s.supports = *on != "0";
    if (const std::string* brim = s.set_to("brim_type")) s.brim = brim_of(*brim);
    return s;
}

/// What each setting of the whole print goes back to where the person sets it no longer, but a preset's: what the program asks
/// of it (`supports` and `brim` as it has them, which `settings` has as the person does), and what comes with supports while they are on.
Pairs asked_under(const Settings& settings, std::optional<bool> supports, std::optional<bool> brim, bool process, const std::vector<Slot>& slots) {
    Settings under = settings;
    under.changed.clear();
    Pairs out;
    for (auto& [k, v] : asked_of(under, settings.variable_layers.value_or(false), process, slots)) {
        if (k == "enable_support" || k == "brim_type") continue;
        out.emplace_back(k, v);
    }
    if (supports) out.emplace_back("enable_support", *supports ? "1" : "0");
    if (brim) out.emplace_back("brim_type", *brim ? "outer_only" : "no_brim");
    if (settings.print_sequence) out.emplace_back("print_sequence", *settings.print_sequence);
    return out;
}

/// The nozzle's layers, as the server sends them.
Nozzle nozzle_of(const Value& v) { return {v["height"].number(), v["first"].number(), v["min"].number(), v["max"].number()}; }

Printer printer_of(const Value& v) {
    Printer p{v["make"].is_string() ? std::string(v["make"].string()) : "", std::string(v["name"].string()), {v["bed"][0].number(), v["bed"][1].number(), v["bed"][2].number()}, v["print"].is_string() ? std::string(v["print"].string()) : "", {}};
    if (v["filaments"].is_object())
        for (const std::string_view k : v["filaments"].keys())
            if (v["filaments"][k].is_string()) p.filaments.emplace_back(std::string(k), std::string(v["filaments"][k].string()));
    return p;
}

std::optional<std::string> string_of(const Json& v) { return v.is_string() ? std::optional<std::string>(v.string()) : std::nullopt; }

/// What a print's settings come from: the printer, the presets and where they came from, or why there are none; and what its
/// process is changed by under what the person changes of it (`under`): a settings file, or a layer height no process has.
struct Resolved {
    std::optional<Printer> printer;
    std::optional<Presets> presets;
    std::optional<Json> from;
    std::optional<std::string> refused;
    Json under = Json::object();
};

/// A preset's settings, each the first nozzle's where the file is for a printer of more than one.
Json first_nozzle(const Json& values, bool several) {
    if (!several) return values;
    Json out = Json::object();
    for (const auto& [k, v] : values.members()) out.set(k, v.is_array() ? Json(v.items().empty() ? Json::Array{} : Json::Array{v.items()[0]}) : v);
    return out;
}

std::vector<FilamentIds> filament_ids_of(const Value& v) {
    std::vector<FilamentIds> out;
    if (!v.is_array()) return out;
    out.reserve(v.size());
    for (std::size_t i = 0; i < v.size(); ++i) {
        const Value e = v[i];
        out.push_back({std::string(e["material"].string()), std::string(e["type"].string()), std::string(e["bambu"].string()), std::string(e["generic"].string()), std::string(e["genericId"].string())});
    }
    return out;
}

Resolved presets_of(const Value& input, const std::vector<FilamentIds>& catalog) {
    const Value named = input["printer"];
    const Settings settings = settings_of(input["settings"]);
    const Nozzle nozzle = nozzle_of(input["layers"]);
    const Value slicer_file = input["slicerFile"];
    std::optional<bambu::SlicerFile> parsed;
    if (slicer_file.is_object()) parsed = bambu::parse_slicer_file(slicer_file["bytes"].bytes(), true);
    const std::string path = slicer_file.is_object() ? std::string(slicer_file["path"].string()) : "";
    if (parsed && parsed->error) return {{}, {}, {}, "slicer_settings: " + path + " " + *parsed->error};
    const Json* file = parsed ? &parsed->settings : nullptr;
    const auto is_for = [&](const Printer& p) { return file && (p.name == (*file)["printer"]["base"].string() || p.name == (*file)["printer"]["name"].string()); };
    std::optional<Printer> printer;
    if (named.is_object()) printer = printer_of(named);
    // A bed alone takes nothing of a settings file or a layer height, which name a Bambu printer's presets: laid out on, not sliced.
    if (printer && !printer->presets()) return {printer, {}, {}, {}};
    if (!named.is_object())
        for (std::size_t i = 0; i < input["printers"].size() && !printer; ++i)
            if (const Printer p = printer_of(input["printers"][i]); is_for(p)) printer = p;
    if (!printer) {
        if (!file) return {};
        return {{}, {}, {}, "slicer_settings: " + path + " is for the " + (*file)["printer"]["base"].string() + ", which the Bambu export does not print for: pick your printer on the Print tab"};
    }
    const auto release = box_release();
    // What the program and person set over the process, and the layers it makes of the process's.
    const auto set_over = [&](Presets p) {
        if (settings.print_sequence && !settings.sets("print_sequence")) p.changed.set("print_sequence", *settings.print_sequence);
        if (settings.changed.empty()) return p;
        p.changed.merge(release ? as_preset(*release, printer->name, p.process, settings.changed) : Json(Json::Object(settings.changed.begin(), settings.changed.end())));
        for (const auto& [k, v] : settings.changed) {
            if (k == "layer_height") {
                if (const double h = cadeng::number_of(v); lays(h)) p.layers.height = h;
            }
            if (k == "initial_layer_print_height") {
                const double h = cadeng::number_of(v);
                if (std::isfinite(h) && h > 0) p.layers.first = h;
            }
        }
        return p;
    };
    std::optional<double> height = settings.layer_height;
    // A file whose layer height is none a printer lays has the standard one.
    const double filed = file ? (*file)["process"]["height"].number() : nozzle.height;
    if (!height && file) height = lays(filed) ? filed : nozzle.height;
    if (!height && settings.process.empty()) return {printer, set_over(standard_process(*printer, nozzle)), {}, {}};
    if (!release) return {{}, {}, {}, "a layer height, a process or a settings file names one of the printer's presets, which OrcaSlicer's profiles hold: run pnpm setup:orca"};
    // The process the person picked stands over the program's layer height, and over its settings file's process and what that changes of it.
    const auto picked = settings.process.empty() ? std::nullopt : process_picked(*release, printer->name, settings.process);
    if (!picked && !height) return {printer, set_over(standard_process(*printer, nozzle)), {}, {}};
    const auto found = picked ? std::variant<Process, std::string>(*picked) : process_for(*release, printer->name, *height, file ? std::optional<std::string>(family_of((*file)["process"]["base"].string())) : std::nullopt);
    if (const auto* missing = std::get_if<std::string>(&found)) return {{}, {}, {}, *missing};
    const Process& process = std::get<Process>(found);
    const bool several = file && (*file)["printer"]["nozzles"].number() > 1;
    Json changed = first_nozzle(file && !picked ? (*file)["process"]["changed"] : Json::object(), several);
    if (picked) height = process.height;
    if (settings.layer_height || !lays(filed)) changed.erase("layer_height");
    if (std::abs(process.height - *height) > 1e-6) changed.set("layer_height", number_text(*height));
    const Json& first = changed["initial_layer_print_height"];
    Presets presets = set_over({process.name, changed, {*height, first.absent() || first.is_null() ? process.first : setting_number(first)}, {}, {}, {}, {}});
    if (!file) return {printer, std::move(presets), {}, {}, std::move(changed)};
    std::vector<Filament> filaments;
    const Json& fs = (*file)["filaments"];
    for (const Json& f : fs.items()) {
        const auto same = filament_for(*release, printer->name, family_of(f["base"].string()));
        const auto own = material_of_type(f["type"].string(), catalog);
        const std::string kind = own && printer->filament(*own) && !printer->filament(*own)->empty() ? *own : "PLA";
        const std::string* of_kind = printer->filament(kind);
        const auto instead = same ? same : filament_for(*release, printer->name, family_of(of_kind ? *of_kind : ""));
        filaments.push_back({instead ? instead->name : of_kind ? *of_kind : f["name"].string(), instead ? instead->id : "", instead ? instead->type : kind, string_of(f["color"]), same ? first_nozzle(f["changed"], several) : Json::object()});
    }
    const double nozzles = (*file)["printer"]["nozzles"].number();
    Json::Array notes;
    if (nozzles > 1) notes.emplace_back(path + " is for a printer of " + number_text(nozzles) + " nozzles: each setting its maker changed is the first nozzle's");
    Json::Array keys;
    for (const auto& [k, v] : changed.members())
        if (!v.absent()) keys.emplace_back(k);
    Json from = Json::Object{{"path", path}, {"printer", (*file)["printer"]["base"].string()}, {"process", (*file)["process"]["base"].string()}, {"changed", std::move(keys)}, {"notes", std::move(notes)}};
    presets.filaments = std::move(filaments);
    presets.main = (*file)["main"].number();
    presets.printer = is_for(*printer) ? (*file)["printer"]["changed"] : Json::object();
    presets.layout = std::move(parsed->layout);
    return {printer, std::move(presets), std::move(from), {}, std::move(changed)};
}

/// The objects of a print as CAD finds them directly in-process, a piece with no material of its own of `rest`, the print's.
std::vector<Object> objects_of(Reader& read, const Value& meshes, const std::optional<std::string>& rest = std::nullopt) {
    std::vector<cad::PrintMesh> each;
    each.reserve(meshes.size());
    for (std::size_t i = 0; i < meshes.size(); ++i) {
        const Value given = meshes[i], blanks = given["blanks"];
        cad::PrintMesh one{std::string(given["name"].string()), read.mesh(given["mesh"]), given["together"].is_bool() && given["together"].boolean()};
        if (given["supports"].is_array()) one.supports = read.meshes(given["supports"]);
        for (std::size_t k = 0; blanks.is_array() && k < blanks.size(); ++k) one.blanks.push_back({std::string(blanks[k]["name"].string()), read.mesh(blanks[k]["mesh"]), read.mesh(blanks[k]["inside"]), number_of(blanks[k]["z"])});
        each.push_back(std::move(one));
    }
    return cad::print_objects(each, rest);
}

/// The objects of a print, as many of each as the program sets, and the bought parts among them the print closes over and those it does not: only for a printer, whose layers are known.
/// Or why its region cannot be cut from it (`within`).
struct Project {
    std::vector<Object> objects;
    /// Of each object, its row's name and slug (shapes.cpp `counted`), and what is asked of it.
    std::vector<std::string> rows, keys;
    std::vector<PieceOverride> overrides;
    Found found;
    std::optional<std::string> refused;
};

/// The color a part prints in where nothing is painted on it: that of a triangle on its own filament.
Color own_color(const Part& p) {
    const Mesh& m = *p.mesh;
    for (std::size_t t = 0; t < m.colors.size(); ++t)
        if (!p.paint || (*p.paint)[t] == p.extruder) return m.colors[t];
    return 0;
}

/// The objects cut to the box a test print is of (print's jobs.ts PrintInput `region`, `{min, max}`, mm, as the print is laid
/// out): each part to what of it lies inside, the surface it keeps painted as it was and the faces the box cuts in its own
/// filament; a part the box holds whole kept as it is, one with nothing inside left out, and an object with none. Or why it
/// cannot be cut: a piece the box cuts through that is no closed solid, which only one that holds it whole or misses it
/// leaves be. A blank laid into an object goes with what of it is left, where the box reaches it.
std::variant<std::vector<Object>, std::string> within(const std::vector<Object>& objects, const Value& region) {
    Vec3 min, max;
    for (std::size_t k = 0; k < 3; ++k) min[k] = region["min"][k].number(), max[k] = region["max"][k].number();
    /// Whether the box holds a mesh whole, and whether it misses it.
    const auto held = [&](const Mesh& m) {
        const auto box = cad::box_of(m);
        bool whole = true, missed = false;
        for (std::size_t k = 0; k < 3; ++k) whole = whole && box[k] >= min[k] && box[k + 3] <= max[k], missed = missed || box[k + 3] <= min[k] || box[k] >= max[k];
        return std::pair{whole, missed};
    };
    std::vector<Object> out;
    for (const Object& o : objects) {
        Object cut{o.name, {}, o.painted, {}, o.before, o.mesh};
        for (const cad::PrintBlank& b : o.blanks)
            if (!held(*b.inside).second) cut.blanks.push_back(b);
        for (const Part& p : o.parts) {
            const auto [whole, missed] = held(*p.mesh);
            if (missed) continue;
            if (whole) {
                cut.parts.push_back(p);
                continue;
            }
            const auto inside = cad::solid_within(*p.mesh, min, max, own_color(p));
            if (!inside) return o.name + " is not a closed solid, so the box cannot cut it: name a box that holds all of it or none of it";
            if (!inside->mesh->count) continue;
            std::optional<std::vector<double>> paint;
            if (p.paint) {
                paint.emplace();
                for (const std::int64_t t : inside->from) paint->push_back(t >= 0 ? (*p.paint)[static_cast<std::size_t>(t)] : p.extruder);
            }
            cut.parts.push_back(Part{p.name, p.color, p.material, p.extruder, inside->mesh, std::move(paint), p.support});
        }
        // A support with nothing left of what it holds up is no test of anything.
        if (std::any_of(cut.parts.begin(), cut.parts.end(), [](const Part& p) { return !p.support; })) out.push_back(std::move(cut));
    }
    return out;
}

/// An object as one mesh, of those of its parts that `of` takes.
MeshP joined(const Object& o, const std::function<bool(const Part&)>& of) {
    std::vector<MeshP> parts;
    for (const Part& p : o.parts)
        if (of(p)) parts.push_back(p.mesh);
    return concat(parts);
}
/// The object without the supports made with it, which come off.
MeshP bare(const Object& o) {
    return joined(o, [](const Part& p) { return !p.support; });
}
/// The object with the supports made with it that stand against it, as it stands while it prints: one across a gap steadies nothing.
MeshP propped(const Object& o) {
    return joined(o, [](const Part& p) { return !p.support || *p.support <= cad::SEAT; });
}

Project project_of(Reader& read, const Value& input, const Printer* printer) {
    const Settings settings = settings_of(input["settings"]);
    // The print's material, PLA where it names none and no settings file gives the filaments (write_bambu_3mf's `kind`).
    const auto rest = settings.material ? settings.material : input["slicerFile"].is_object() ? std::nullopt : std::optional<std::string>("PLA");
    std::vector<Object> made = objects_of(read, input["meshes"], rest);
    // A test print's pieces are what of them its box holds, and only the bought parts those still close over pause it.
    if (input["region"].is_object()) {
        auto cut = within(made, input["region"]);
        if (auto* why = std::get_if<std::string>(&cut)) return Project{{}, {}, {}, {}, {}, *why};
        made = std::move(std::get<std::vector<Object>>(cut));
    }
    Found found;
    const MeshP hardware = read.mesh_or_null(input["hardware"]);
    if (printer && hardware && hardware->count && !made.empty()) {
        std::vector<MeshP> pieces;
        for (const Object& o : made) pieces.push_back(bare(o));
        found = captive_in(pieces, *hardware);
    }
    // A blank is captive where what it is laid into prints over it: at the height its program names, or its own top.
    for (std::size_t k = 0; printer && k < made.size(); ++k) {
        double top = -INF;
        for (const Part& p : made[k].parts) top = std::fmax(top, cad::box_of(*p.mesh)[5]);
        for (const cad::PrintBlank& b : made[k].blanks)
            if (const double cover = b.z.value_or(cad::box_of(*b.inside)[5]); cover < top) found.captive.push_back({static_cast<int>(k), cover, b.inside});
    }
    cad::add_blanks(made);
    // Single-color print mode keeps CAD viewport colors intact while collapsing every piece onto one filament slot and plate.
    if (settings.single_color.value_or(false)) {
        for (Object& o : made) {
            o.painted = false;
            for (Part& p : o.parts) {
                p.color = std::nullopt;
                p.material = std::nullopt;
                p.extruder = 1;
                p.paint = std::nullopt;
            }
        }
    }
    // The bought parts are found where the program drew them, and each copy of a piece takes those of the piece; one left off, none.
    Counted c = counted(made, settings.counts);
    std::vector<PieceOverride> resolved_overrides;
    resolved_overrides.reserve(c.keys.size());
    for (const std::string& key : c.keys) {
        const auto it = key.empty() ? settings.overrides.end() : settings.overrides.find(key);
        resolved_overrides.push_back(it == settings.overrides.end() ? PieceOverride{} : it->second);
    }
    Project out{std::move(c.objects), std::move(c.rows), std::move(c.keys), std::move(resolved_overrides), {}, std::nullopt};
    const auto copies = [&](int object) {
        std::vector<int> out;
        for (std::size_t k = 0; k < c.from.size(); ++k)
            if (c.from[k] == object) out.push_back(static_cast<int>(k));
        return out;
    };
    for (const Captive& h : found.captive)
        for (const int k : copies(h.object)) out.found.captive.push_back({k, h.cover, h.mesh});
    for (const Loose& l : found.loose) {
        if (!l.object) {
            out.found.loose.push_back(l);
            continue;
        }
        for (const int k : copies(*l.object)) out.found.loose.push_back({k, l.open, l.mesh});
    }
    return out;
}

/// What OrcaSlicer says of each object with supports off, but for what the supports made with it and the blanks laid into it hold up, none where the print has supports: each `{name, bottom, warning, spots}`, `bottom` the lowest z of the object as laid out, which its spots' heights are measured from.
/// Each in the material and the layer height it prints in, its own of `materials` and `layers`.
std::vector<Json> supports_of(Job& job, const std::vector<Object>& objects, const std::vector<PieceOverride>& overrides, const Settings& settings, const std::vector<std::string>& materials, const std::vector<double>& layers) {
    const auto held = [&](std::size_t k) { return overrides[k].supports().value_or(settings.supports.value_or(false)); };
    std::vector<std::size_t> all(objects.size());
    std::iota(all.begin(), all.end(), std::size_t{0});
    if (std::all_of(all.begin(), all.end(), held)) return {};
    std::vector<Hung> pieces;
    for (const std::size_t k : all) {
        Hung h{{}, {}, {}, materials[k], layers[k]};
        for (const Part& p : objects[k].parts) (p.support ? h.supports : h.meshes).push_back(p.mesh);
        for (const cad::PrintBlank& b : objects[k].blanks) h.blanks.push_back(b.inside);
        pieces.push_back(std::move(h));
    }
    const std::vector<Json> said = supports_off(job, pieces);
    std::vector<Json> out;
    for (std::size_t k = 0; k < objects.size(); ++k) {
        double bottom = INF;
        for (const Part& p : objects[k].parts)
            for (std::size_t z = 2; z < p.mesh->count * 9; z += 3) bottom = std::fmin(bottom, p.mesh->tris[z]);
        Json of = Json(Json::Object{{"name", objects[k].name}, {"bottom", bottom == INF ? 0.0 : bottom}}).merge(said[k]);
        // One the person turned supports on for needs none said of it.
        if (held(k)) of.set("warning", nullptr);
        out.push_back(std::move(of));
    }
    return out;
}

bool warns(const std::vector<Json>& support, std::size_t object) {
    if (object >= support.size()) return false;
    const Json& w = support[object]["warning"];
    return w.is_string() && !w.string().empty();
}

/// Each object by its name, as the one mesh `as` makes of it.
std::vector<std::pair<std::string, MeshP>> named_as(const std::vector<Object>& objects, MeshP (*as)(const Object&)) {
    std::vector<std::pair<std::string, MeshP>> each;
    for (const Object& o : objects) each.emplace_back(o.name, as(o));
    return each;
}

/// A mesh moved by `at`, its corners float32s.
MeshP shifted(const Mesh& mesh, const std::array<double, 3>& at) {
    MeshData out{mesh};
    for (std::size_t i = 0; i < out.tris.size(); ++i) out.tris[i] = f32(mesh.tris[i] + at[i % 3]);
    return make(std::move(out));
}

/// A print laid out, as its jobs read it: its printer and process, its pieces, their filaments, and the plates they stand on.
struct Print {
    Resolved resolved;
    Settings settings;
    Nozzle nozzle;
    Project project;
    std::vector<Slot> slots;
    Purges purges;
    PlatePlan plan;
    /// The file for a bed alone is the file for no printer: the person's own slicer sets it out on its plates.
    bool file = false;
    const Printer* printer() const { return resolved.printer && (!file || resolved.printer->presets()) ? &*resolved.printer : nullptr; }
    const Presets* presets() const { return resolved.presets ? &*resolved.presets : nullptr; }
    /// An object as the project names it: as its settings file does, where it stands as one of that.
    const std::string& name(const PlatePlan::Placed& p) const { return p.file ? presets()->layout->objects[static_cast<std::size_t>(*p.file)].name : project.objects[static_cast<std::size_t>(p.object)].name; }
    /// The layer height of the print, mm.
    double height() const { return presets() ? presets()->layers.height : settings.layer_height.value_or(nozzle.height); }
    double layer(const PlatePlan::Placed& p) const { return layer_of(p, settings, presets(), project.overrides, height()); }
    /// The thickest layer it is cut into: of its variable profile, which the slicer goes by alone where it is of more than two points, each of a thickness, and leaves unread where it is not, else its own and those its settings file gives ranges of its height.
    double thickest(const PlatePlan::Placed& p) const {
        double most = 0;
        bool varies = p.profile && p.profile->size() > 4;
        for (std::size_t k = 1; varies && k < p.profile->size(); k += 2) varies = lays((*p.profile)[k]), most = std::fmax(most, (*p.profile)[k]);
        if (varies) return most;
        most = layer(p);
        if (!p.file || !p.same) return most;
        const bambu::Placed& was = presets()->layout->objects[static_cast<std::size_t>(*p.file)];
        for (const bambu::Range& r : was.ranges.value_or(std::vector<bambu::Range>{}))
            for (const auto& [k, v] : r.options)
                if (k == "layer_height" && lays(setting_number(v)) && r.min < was.max[2] - was.min[2]) most = std::fmax(most, setting_number(v));
        return most;
    }
    /// A plate pictured, as its file's cover: no part of what it is sliced by (`content_of`).
    auto cover(int plate) const {
        std::vector<MeshP> on;
        for (const auto& p : plan.placed)
            if (p.plate == plate)
                for (const Part& part : project.objects[static_cast<std::size_t>(p.object)].parts) on.push_back(shifted(*part.mesh, p.at));
        return cad::render_thumbnails(concat(on), 256, 128);
    }
    Bambu3MF write(const std::string& maker, const PlatePlan& of, const CoverThumbnails& thumbs = {}) const { return write_bambu_3mf(project.objects, maker, printer(), settings, presets(), of, nozzle, slots, purges, project.overrides, thumbs); }
};

/// The print of a job's input (jobs.ts PrintInput), `file` where it is written down; or what the job answers where there is none: why it is refused, or null for a print of nothing.
std::variant<Print, Out> print_of(Job& job, Reader& read, const Value& input, bool file) {
    const std::vector<FilamentIds> catalog = filament_ids_of(input["filamentIds"]);
    Print out{.resolved = presets_of(input, catalog), .settings = settings_of(input["settings"]), .nozzle = nozzle_of(input["layers"]), .project = {}, .slots = {}, .purges = {}, .plan = {}, .file = file};
    const auto refused = [](const std::string& why) { return Out(Out::Object{{"refused", why}}); };
    if (out.resolved.refused) return refused(*out.resolved.refused);
    out.project = project_of(read, input, out.printer());
    if (out.project.refused) return refused(*out.project.refused);
    if (const auto why = materials_refused(out.project.objects, out.printer(), catalog)) return refused(*why);
    out.slots = filament_slots(out.project.objects, out.printer(), out.settings, out.presets(), catalog);
    if (out.printer()) out.purges = purges_between(job, *out.printer(), out.presets(), out.slots);
    out.plan = plate_plan(job, out.project.objects, out.printer(), out.project.found.captive, out.settings, out.presets(), out.nozzle, out.slots, out.purges, out.project.overrides);
    if (out.plan.placed.empty()) return Out(nullptr);
    return out;
}

/// What a project holds, whatever its dates: each entry's name and bytes, in their names' order.
std::string content_of(std::vector<ZipFile> entries) {
    std::stable_sort(entries.begin(), entries.end(), [](const ZipFile& a, const ZipFile& b) { return a.name < b.name; });
    Sha256 sha;
    for (const ZipFile& e : entries) sha.update(std::string(1, '\0') + e.name + std::string(1, '\0')).update(e.data);
    return sha.hex();
}

/// Settings by their keys, as an answer gives them: the first nozzle's of one a preset has for each, `pairs` over `under`.
Out settings_out(const Pairs& pairs, const Json& under = Json::object()) {
    Out out = Out::object();
    for (const auto& [k, v] : under.members())
        if (!v.absent()) out.set(k, setting_text(v.is_array() && !v.items().empty() ? v.items()[0] : v));
    for (const auto& [k, v] : pairs) out.set(k, v);
    return out;
}

/// The plates the slots print on, from 0: each slot's, in order.
std::vector<std::set<int>> plates_of_slots(const Print& print) {
    std::vector<std::set<int>> out(print.slots.size());
    const auto add = [&](double slot, int plate) {
        if (slot >= 1 && slot <= static_cast<double>(out.size())) out[static_cast<std::size_t>(slot) - 1].insert(plate);
    };
    for (const auto& p : print.plan.placed) {
        for (const Part& part : print.project.objects[static_cast<std::size_t>(p.object)].parts) {
            add(part.extruder, p.plate);
            if (part.paint)
                for (const double slot : std::set<double>(part.paint->begin(), part.paint->end())) add(slot, p.plate);
        }
        if (!out.empty() && print.slots.back().support) out.back().insert(p.plate);
    }
    return out;
}

Out::Array indexes(const std::set<int>& of) { return {of.begin(), of.end()}; }

/// A picture's data URL, of what CAD answered: none where it made none.
std::optional<std::string> data_url(const Json& v) { return v.is_object() && v["dataUrl"].is_string() ? std::optional<std::string>(v["dataUrl"].string()) : std::nullopt; }

}  // namespace

Out bambu_file(Job& job) {
    Reader read(job);
    const Value input = job.args()[0];
    auto laid = print_of(job, read, input, true);
    if (auto* none = std::get_if<Out>(&laid)) return std::move(*none);
    const Print& print = std::get<Print>(laid);
    const auto [main, small] = print.cover(0);
    return Out::Object{{"file", Bytes{zip(print.write(std::string(input["maker"].string()), print.plan, {main, small}).entries)}}};
}

Out slice_plates(Job& job) {
    Reader read(job);
    const Value input = job.args()[0];
    auto laid = print_of(job, read, input, true);
    if (auto* none = std::get_if<Out>(&laid)) return std::move(*none);
    const Print& print = std::get<Print>(laid);
    // For no printer there is nothing to slice for: its file keeps whatever the person's slicer has.
    if (!print.printer() || !print.presets()) return Out::Object{{"project", Out::object()}, {"plates", Out::Array{}}};
    const std::string maker(input["maker"].string());
    const std::size_t count = print.plan.plates.size();
    std::vector<Out> plates(count);
    Json project;
    tbb::parallel_for(std::size_t(0), count, [&](std::size_t i) {
        const PlatePlan alone = only_plate(print.plan, static_cast<int>(i), *print.printer());
        Bambu3MF built = print.write(maker, alone);
        Out::Object plate{{"content", content_of(built.entries)}};
        for (const auto& c : print.plan.crowded) {
            if (c.plate != static_cast<int>(i)) continue;
            const auto placed = std::find_if(print.plan.placed.begin(), print.plan.placed.end(), [&](const auto& p) { return p.object == c.object; });
            plate.emplace_back("crowded", Out::Object{{"piece", print.name(*placed)}, {"room", c.room}, {"gap", c.gap}});
            break;
        }
        // The thinnest and thickest layer of the layer profiles the file carries, each as it writes it (profile_number): none without one.
        double thinnest = INF, thickest = -INF;
        for (const auto& p : alone.placed)
            for (std::size_t k = 1; p.profile && k < p.profile->size(); k += 2) {
                const double h = cadeng::number_of(profile_number((*p.profile)[k]));
                thinnest = std::fmin(thinnest, h), thickest = std::fmax(thickest, h);
            }
        if (thickest > -INF) plate.emplace_back("varied", Out::Array{thinnest, thickest});
        plates[i] = std::move(plate);
        if (i == 0) project = std::move(built.project);
    });
    return Out::Object{{"project", std::move(project)}, {"plates", std::move(plates)}};
}

Out plate_file(Job& job) {
    Reader read(job);
    const Value input = job.args()[0];
    auto laid = print_of(job, read, input, true);
    if (auto* none = std::get_if<Out>(&laid)) return std::move(*none);
    const Print& print = std::get<Print>(laid);
    const double at = job.args()[1].number();
    if (!print.printer() || !(at >= 0 && at < static_cast<double>(print.plan.plates.size()))) return nullptr;
    const int plate = static_cast<int>(at);
    const auto [main, small] = print.cover(plate);
    return Out::Object{{"file", Bytes{zip(print.write(std::string(input["maker"].string()), only_plate(print.plan, plate, *print.printer()), {main, small}).entries)}}};
}

Out plates_mesh(Job& job) {
    Reader read(job);
    auto laid = print_of(job, read, job.args()[0], false);
    if (auto* none = std::get_if<Out>(&laid)) return std::move(*none);
    const Print& print = std::get<Print>(laid);
    std::vector<MeshP> meshes;
    Out::Array pieces, plates;
    for (const auto& p : print.plan.placed) {
        std::vector<MeshP> parts;
        for (const Part& part : print.project.objects[static_cast<std::size_t>(p.object)].parts) parts.push_back(shifted(*part.mesh, p.at));
        meshes.push_back(concat(parts));
        pieces.push_back(Out::Object{{"name", print.name(p)}, {"key", print.project.keys[static_cast<std::size_t>(p.object)]}, {"plate", p.plate}});
    }
    const double count = static_cast<double>(print.plan.plates.size());
    const std::vector<std::set<int>> used = plates_of_slots(print);
    for (std::size_t i = 0; i < print.plan.plates.size(); ++i) {
        const auto origin = print.printer() ? plate_origin(static_cast<double>(i), count, {print.printer()->bed[0], print.printer()->bed[1]}) : std::array<double, 2>{0, 0};
        Out plate = Out::Object{{"origin", Out::Array{origin[0], origin[1]}}};
        // A plate that changes filament prints a prime tower, as wide as the presets or the export make it, unless the person turned it off.
        const auto filaments = std::count_if(used.begin(), used.end(), [&](const std::set<int>& on) { return on.contains(static_cast<int>(i)); });
        const std::string* towered = print.settings.set_to("enable_prime_tower");
        if (filaments > 1 && i < print.plan.towers.size() && !(towered && *towered == "0")) plate.set("tower", Out::Array{print.plan.towers[i][0], print.plan.towers[i][1], print.plan.tower_width.value_or(35)});
        plates.push_back(std::move(plate));
    }
    return Out::Object{{"plates", std::move(plates)}, {"pieces", std::move(pieces)}, {"mesh", cad::objects_mesh(meshes)}};
}

Out print_plan_of(Job& job) {
    Reader read(job);
    auto laid = print_of(job, read, job.args()[0], false);
    if (auto* none = std::get_if<Out>(&laid)) return std::move(*none);
    const Print& print = std::get<Print>(laid);
    const Printer* printer = print.printer();
    const Settings& settings = print.settings;
    const auto& objects = print.project.objects;
    const auto& captive = print.project.found.captive;
    const auto& loose = print.project.found.loose;
    const PlatePlan& plan = print.plan;
    // Each piece in the filament most of it prints in, its first part's, and the layers it is sliced in.
    std::vector<std::string> materials;
    for (const Object& o : objects) materials.push_back(print.slots.at(static_cast<std::size_t>(o.parts.at(0).extruder) - 1).material);
    std::vector<double> layers(objects.size(), print.height());
    for (const auto& p : plan.placed) layers[static_cast<std::size_t>(p.object)] = print.layer(p);
    const std::vector<Json> support = supports_of(job, objects, print.project.overrides, settings, materials, layers);
    const std::vector<Json> turned = turns_of(named_as(objects, bare), materials);
    const std::vector<Json> tipping = tipping_of(named_as(objects, propped), settings, print.project.overrides);
    std::map<int, std::string> named;
    for (const auto& p : plan.placed) named.emplace(p.object, print.name(p));
    // Render all plate and pause pictures via `cad` concurrently.
    std::vector<std::function<std::optional<std::string>()>> asks;
    struct Pause {
        double z;
        Out::Array pieces;
        double parts, colors;
        std::size_t picture;
    };
    struct Plate {
        Out::Array pieces, support, turns, tips;
        std::size_t picture;
        std::vector<Pause> pauses;
    };
    std::vector<Plate> plates;
    for (std::size_t plate = 0; plate < plan.pauses.size(); ++plate) {
        std::vector<int> on;
        std::map<int, std::array<double, 3>> at_of;
        for (const auto& p : plan.placed)
            if (p.plate == static_cast<int>(plate)) on.push_back(p.object), at_of.emplace(p.object, p.at);
        const auto at = [&](int object) {
            const auto it = at_of.find(object);
            if (it == at_of.end()) throw std::runtime_error("a plate's pause names a piece that is not on it");
            return it->second;
        };
        const auto pieces_of = [&](const std::vector<int>& into) {
            std::vector<MeshP> out;
            for (const int object : into)
                for (const Part& part : objects[static_cast<std::size_t>(object)].parts) out.push_back(shifted(*part.mesh, at(object)));
            return concat(out);
        };
        Plate planned{{}, {}, {}, {}, asks.size(), {}};
        asks.emplace_back([all = pieces_of(on)]() -> std::optional<std::string> {
            const Json pictures = cad::render_pictures(all, {{"isometric"}, 320, 240, false});
            return pictures.is_array() && !pictures.items().empty() ? data_url(pictures.items()[0]) : std::nullopt;
        });
        const auto& heights = plan.pauses[plate];
        for (std::size_t k = 0; k < heights.size(); ++k) {
            const auto& h = heights[k];
            const double before = k > 0 ? heights[k - 1].printed : 0;
            std::vector<MeshP> going;
            for (const int i : h.parts) going.push_back(shifted(*captive[static_cast<std::size_t>(i)].mesh, at(captive[static_cast<std::size_t>(i)].object)));
            if (h.parts.empty())
                for (const Loose& l : loose) {
                    if (!l.object || std::find(h.objects.begin(), h.objects.end(), *l.object) == h.objects.end()) continue;
                    MeshP part = shifted(*l.mesh, at(*l.object));
                    double lo = INF, hi = -INF;
                    for (std::size_t z = 2; z < part->count * 9; z += 3) lo = std::fmin(lo, part->tris[z]), hi = std::fmax(hi, part->tris[z]);
                    if (lo < h.printed && hi > before) going.push_back(std::move(part));
                }
            std::set<Color> colors;
            for (const MeshP& m : going) colors.insert(m->colors.begin(), m->colors.end());
            const std::size_t asked = asks.size();
            asks.emplace_back([pieces = pieces_of(h.objects), parts = concat(going), printed = h.printed]() -> std::optional<std::string> {
                return data_url(cad::render_cut_picture(pieces, parts, printed));
            });
            Out::Array pieces;
            for (const int i : h.objects) pieces.emplace_back(named.at(i));
            planned.pauses.push_back({h.z, std::move(pieces), static_cast<double>(going.size()), static_cast<double>(colors.size()), asked});
        }
        for (const int object : on) {
            planned.pieces.emplace_back(named.at(object));
            const bool hangs = warns(support, static_cast<std::size_t>(object));
            if (hangs) planned.support.push_back(support[static_cast<std::size_t>(object)]);
            // What its own supports and blanks hold up has no need of another way down.
            const Object& o = objects[static_cast<std::size_t>(object)];
            const bool held = !hangs && (!o.blanks.empty() || std::any_of(o.parts.begin(), o.parts.end(), [](const Part& p) { return p.support.has_value(); }));
            if (!held && !turned[static_cast<std::size_t>(object)].is_null()) planned.turns.push_back(turned[static_cast<std::size_t>(object)]);
            if (!tipping[static_cast<std::size_t>(object)].is_null()) planned.tips.push_back(tipping[static_cast<std::size_t>(object)]);
        }
        plates.push_back(std::move(planned));
    }
    std::vector<std::optional<std::string>> made(asks.size());
    tbb::parallel_for(std::size_t(0), asks.size(), [&](std::size_t i) { made[i] = asks[i](); });
    const auto picture = [&](std::size_t i) { return made[i] ? Out(*made[i]) : Out(nullptr); };
    Out::Array plates_out;
    for (Plate& p : plates) {
        Out::Array pauses;
        for (Pause& h : p.pauses) pauses.push_back(Out::Object{{"z", h.z}, {"pieces", std::move(h.pieces)}, {"parts", h.parts}, {"colors", h.colors}, {"picture", picture(h.picture)}});
        plates_out.push_back(Out::Object{{"pieces", std::move(p.pieces)}, {"pauses", std::move(pauses)}, {"picture", picture(p.picture)}, {"support", std::move(p.support)}, {"turns", std::move(p.turns)}, {"tips", std::move(p.tips)}});
    }
    Out::Array parts;
    for (const Loose& l : loose) {
        Out::Array open;
        for (const std::string& w : l.open) open.emplace_back(w);
        const auto it = l.object ? named.find(*l.object) : named.end();
        parts.push_back(Out::Object{{"piece", !l.object ? Out(nullptr) : Out(it != named.end() ? it->second : objects[static_cast<std::size_t>(*l.object)].name)}, {"open", std::move(open)}});
    }
    Out::Array unpaused;
    for (const double h : plan.unpaused) unpaused.emplace_back(h);
    Out::Array oversize;
    for (const auto& o : plan.oversize) oversize.push_back(Out::Object{{"piece", named.at(o.object)}, {"size", Out::Array{o.size[0], o.size[1], o.size[2]}}});
    Out::Object out{{"printer", printer ? Out(printer->name) : Out(nullptr)}};
    if (printer) out.emplace_back("bed", Out::Array{printer->bed[0], printer->bed[1], printer->bed[2]});
    if (print.resolved.from) {
        Json from = *print.resolved.from;
        Json notes = from["notes"];
        for (const std::string& n : plan.notes) notes.push(n);
        from.set("notes", std::move(notes));
        out.emplace_back("from", std::move(from));
    }
    if (const Presets* presets = print.presets()) out.emplace_back("process", Out::Object{{"name", presets->process}, {"height", presets->layers.height}, {"first", presets->layers.first}});
    const Pairs asked_of_all = asked_under(settings, bool_of(job.args()[0]["settings"]["supports"]), bool_of(job.args()[0]["settings"]["brim"]), print.presets() != nullptr, print.slots);
    out.emplace_back("asked", settings_out(asked_of_all, print.resolved.under));
    const std::vector<std::set<int>> used = plates_of_slots(print);
    Out::Array filaments;
    for (std::size_t i = 0; i < print.slots.size(); ++i) {
        const Slot& slot = print.slots[i];
        filaments.push_back(Out::Object{{"key", slot.key}, {"color", slot.color == upper(std::string(BARE_HEX)) ? Out(nullptr) : Out(slot.color)}, {"material", slot.material}, {"preset", slot.preset}, {"asked", settings_out({}, slot.under)}, {"plates", indexes(used[i])}});
        if (slot.support) filaments.back().set("support", true);
    }
    out.emplace_back("filaments", std::move(filaments));
    // Each row of the pieces once, with the plates its copies stand on, what they are called, and what the program asks of it alone.
    std::vector<std::pair<std::string, std::set<int>>> rows;
    std::map<std::string, Out> of_row;
    std::map<std::string, std::vector<std::string>> called;
    for (const auto& p : plan.placed) {
        const auto o = static_cast<std::size_t>(p.object);
        const std::string& key = print.project.keys[o];
        if (key.empty()) continue;
        auto at = std::find_if(rows.begin(), rows.end(), [&](const auto& r) { return r.first == key; });
        if (at == rows.end()) {
            at = rows.insert(rows.end(), {key, {}});
            const PieceOverride& ov = print.project.overrides[o];
            Pairs asked;
            if (ov.walls) asked.emplace_back("wall_loops", number_text(*ov.walls));
            if (ov.infill) asked.emplace_back("sparse_infill_density", number_text(*ov.infill) + "%");
            // What comes with supports the person turned on for it alone.
            if (ov.supports().value_or(false) && !settings.supports.value_or(false)) {
                Settings held = settings;
                held.supports = true;
                for (const auto& [k, v] : asked_under(held, std::nullopt, std::nullopt, print.presets() != nullptr, print.slots))
                    if (std::none_of(asked_of_all.begin(), asked_of_all.end(), [&, &name = k](const auto& a) { return a.first == name; })) asked.emplace_back(k, v);
            }
            // What a settings file sets of it alone, which what the program asks of every piece stands over (write_bambu_3mf).
            Json file = Json::object();
            if (p.file)
                for (const auto& [k, v] : settings.left_of(print.presets()->layout->objects[static_cast<std::size_t>(*p.file)].settings).members())
                    if (std::none_of(asked_of_all.begin(), asked_of_all.end(), [&, &name = k](const auto& a) { return a.first == name; })) file.set(k, v);
            of_row.emplace(key, Out::Object{{"key", key}, {"name", print.project.rows[o]}, {"asked", settings_out(asked, file)}});
        }
        at->second.insert(p.plate);
        // By the program, and on its plate, which calls one standing as a settings file's object by that one's name.
        auto& names = called[key];
        for (const std::string& name : {objects[o].name, print.name(p)})
            if (std::find(names.begin(), names.end(), name) == names.end()) names.push_back(name);
    }
    Out::Array rows_out;
    for (const auto& [key, on] : rows) {
        rows_out.push_back(std::move(of_row.at(key)));
        rows_out.back().set("names", Out::Array(called[key].begin(), called[key].end()));
        rows_out.back().set("plates", indexes(on));
    }
    // Of each mesh, the plates what prints of it stands on, and the thickest layer any of that is cut into. A blank laid into it is no wall of it.
    std::vector<std::pair<std::set<int>, double>> meshes(job.args()[0]["meshes"].size());
    for (const auto& p : plan.placed) {
        const Object& object = objects[static_cast<std::size_t>(p.object)];
        if (object.before) continue;
        auto& [on, thickest] = meshes[object.mesh];
        on.insert(p.plate);
        thickest = std::fmax(thickest, print.thickest(p));
    }
    Out::Array meshes_out;
    for (const auto& [on, thickest] : meshes) meshes_out.push_back(Out::Object{{"plates", indexes(on)}, {"layer", on.empty() ? print.height() : thickest}});
    out.emplace_back("pieces", std::move(rows_out));
    out.emplace_back("meshes", std::move(meshes_out));
    out.emplace_back("plates", std::move(plates_out));
    out.emplace_back("loose", std::move(parts));
    out.emplace_back("unpaused", std::move(unpaused));
    out.emplace_back("oversize", std::move(oversize));
    return out;
}

Out printed_of(Job& job) {
    Reader read(job);
    std::vector<Object> objects = objects_of(read, job.args()[0]);
    cad::add_blanks(objects);
    return printed_rows(objects, counts_of(job.args()[1]));
}

}  // namespace print
