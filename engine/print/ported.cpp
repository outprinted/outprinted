// Bridge to the separate AGPL-3.0 `print-agpl` executable (agpl/): runs via
// Job::run in an isolated child process, exchanging JSON + binary meshes over
// stdin/stdout to keep AGPL code strictly out-of-process.
#include <algorithm>
#include <cmath>
#include <cstring>
#include <stdexcept>

#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

/// The program, beside the engine in its install.
constexpr std::string_view PROGRAM = "print-agpl";

/// A request's meshes, each by its place among them, sent after its line of JSON.
struct Meshes {
    std::vector<MeshP> each;
    double add(const MeshP& m) {
        each.push_back(m);
        return static_cast<double>(each.size() - 1);
    }
};

/// What the program answers `asked`, its meshes' corners sent after it as the mesh wire carries them (float32s).
Json ask(Job& job, Json::Object asked, const Meshes& meshes) {
    Json::Array counts;
    std::size_t corners = 0;
    for (const MeshP& m : meshes.each) counts.emplace_back(static_cast<double>(m->count)), corners += m->count * 9;
    asked.insert(asked.begin(), {{"threads", job.threads()}, {"meshes", std::move(counts)}});
    const std::string line = Json(std::move(asked)).text() + "\n";
    std::vector<std::uint8_t> input(line.begin(), line.end());
    input.resize(line.size() + corners * sizeof(float));
    std::uint8_t* at = input.data() + line.size();
    for (const MeshP& m : meshes.each)
        for (std::size_t i = 0; i < m->count * 9; ++i, at += sizeof(float)) {
            const float f = static_cast<float>(m->tris[i]);
            std::memcpy(at, &f, sizeof f);
        }
    const std::vector<std::uint8_t> out = job.run(PROGRAM, input);
    try {
        return Json::parse(std::string_view(reinterpret_cast<const char*>(out.data()), out.size()));
    } catch (const std::invalid_argument&) {
        throw std::runtime_error(std::string(PROGRAM) + " answered no JSON");
    }
}

/// The answer's list `key`, as long as what was asked of it.
const Json::Array& answered(const Json& answer, std::string_view key, std::size_t asked) {
    const Json& list = answer[key];
    if (!list.is_array() || list.items().size() != asked) throw std::runtime_error(std::string(PROGRAM) + " answered " + std::string(key) + " other than it was asked");
    return list.items();
}

/// A number it answered: one JSON has no word for, as it writes it, is null.
double number_in(const Json& v) { return v.is_number() ? v.number() : NaN; }

std::vector<double> numbers_in(const Json& v) {
    std::vector<double> out;
    for (const Json& x : v.items()) out.push_back(number_in(x));
    return out;
}

Json::Array numbers_out(const std::vector<double>& v) {
    Json::Array out;
    for (const double x : v) out.emplace_back(x);
    return out;
}

/// What a nozzle holds, mm³, of a printer whose profile is not here to say (the A2L's, which its own app slices for): a Bambu Lab P1's.
constexpr double NOZZLE_HOLDS = 107;
/// The least flushed between two materials, mm³: OrcaSlicer weighs the colors alone, and what is left of one material weakens the other whatever their colors.
constexpr int BETWEEN_MATERIALS = 420;

/// A setting's value in one of its places: its list's there, or the list's first where it has fewer, as OrcaSlicer reads one; itself where it is no list.
const Json& value_at(const Json& v, std::size_t place) {
    static const Json none;
    if (!v.is_array()) return v;
    return v.items().empty() ? none : v.items()[place < v.items().size() ? place : 0];
}

/// A setting's number; null where a profile says "nil", which leaves it to another, and `otherwise`, OrcaSlicer's own default, where it does not say.
Json number_or(const Json& v, double otherwise) {
    if (v.absent() || v.is_null()) return otherwise;
    const double n = setting_number(v);
    return std::isnan(n) ? Json(nullptr) : Json(n);
}

/// The same of a switch.
Json switch_or(const Json& v, bool otherwise) {
    const Json n = number_or(v, otherwise ? 1 : 0);
    return n.is_number() ? Json(n.number() != 0) : n;
}

/// A printer's nozzles as a purge is worked out from them, each by its values in the machine's preset: where that lists them by what nozzles each extruder takes, its standard one's, which the export prints with.
Json::Array purge_nozzles(const Json& machine) {
    const Json &variants = machine["printer_extruder_variant"], &diameters = machine["nozzle_diameter"];
    Json::Array out;
    for (std::size_t e = 0; e < (diameters.is_array() ? std::max<std::size_t>(1, diameters.items().size()) : 1); ++e) {
        std::size_t at = e;
        if (variants.is_array()) {
            const std::string standard = setting_text(value_at(machine["extruder_type"], e)) + " Standard";
            const auto& each = variants.items();
            at = 0;
            for (std::size_t i = 0; i < each.size(); ++i)
                if (setting_text(each[i]) == standard && setting_number(value_at(machine["printer_extruder_id"], i)) == static_cast<double>(e + 1)) {
                    at = i;
                    break;
                }
        }
        const auto said = [&](const char* key) -> const Json& { return value_at(machine[key], at); };
        out.push_back(Json::Object{{"volume", number_or(said("nozzle_volume"), 0)}, {"retracts", switch_or(said("long_retractions_when_cut"), false)}, {"retraction", number_or(said("retraction_distances_when_cut"), 18)}, {"dataset", number_or(said("nozzle_flush_dataset"), 0)}});
    }
    return out;
}

}  // namespace

int Purges::most() const {
    int most = 0;
    for (const std::vector<int>& table : nozzles)
        for (const int v : table) most = std::max(most, v);
    return most;
}

Purges purges_between(Job& job, const Printer& printer, const Presets* process, const std::vector<Slot>& slots) {
    const auto release = box_release();
    const auto preset = [&](const char* kind, const std::string& name) {
        Json values = release ? preset_values(*release, printer.name, kind, name) : Json(nullptr);
        return values.is_object() ? values : Json::object();
    };
    Json machine = preset("machine", printer.name);
    if (machine.members().empty()) machine.set("nozzle_volume", NOZZLE_HOLDS);
    if (process && process->printer) machine.merge(*process->printer);
    Json::Array nozzles = purge_nozzles(machine), filaments;
    const std::size_t count = slots.size();
    Purges out{std::vector<std::vector<int>>(nozzles.size(), std::vector<int>(count * count, 0))};
    if (count < 2) return out;
    std::vector<bool> support;
    for (const Slot& slot : slots) {
        const Json values = preset("filament", slot.preset).merge(slot.changed);
        const auto said = [&](const char* key) -> const Json& { return value_at(values[key], 0); };
        const Json supports = switch_or(said("filament_is_support"), false);
        support.push_back(supports.is_bool() && supports.boolean());
        filaments.push_back(Json::Object{{"color", slot.color}, {"support", static_cast<bool>(support.back())}, {"retracts", switch_or(said("filament_long_retractions_when_cut"), false)}, {"retraction", number_or(said("filament_retraction_distances_when_cut"), 18)}});
    }
    Json::Array measured;
    for (std::string& text : measured_colors()) measured.emplace_back(std::move(text));
    const Json level = number_or(value_at(machine["enable_long_retraction_when_cut"], 0), 0);
    const Json answer = ask(job, {{"purges", Json::Object{{"level", level}, {"nozzles", std::move(nozzles)}, {"filaments", std::move(filaments)}, {"measured", std::move(measured)}}}}, {});
    const Json::Array& tables = answered(answer, "purges", out.nozzles.size());
    for (std::size_t k = 0; k < tables.size(); ++k) {
        const std::vector<double> table = numbers_in(tables[k]);
        if (table.size() != count * count) throw std::runtime_error(std::string(PROGRAM) + " answered a purge that is not from each filament to each");
        for (std::size_t from = 0; from < count; ++from)
            for (std::size_t to = 0; to < count; ++to) {
                int volume = static_cast<int>(table[from * count + to]);
                // Into and out of a support material OrcaSlicer's own volumes are its materials'.
                if (slots[from].material != slots[to].material && !support[from] && !support[to]) volume = std::max(volume, BETWEEN_MATERIALS);
                out.nozzles[k][from * count + to] = volume;
            }
    }
    return out;
}

struct MaterialSupport {
    double angle, cantilever, warn;
};

MaterialSupport support_for(const std::optional<std::string>& material) {
    if (!material) return {ANGLE, 3.0, 6.0};
    std::string m = *material;
    for (char& c : m) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    if (m.starts_with("TPU")) return {45.0, 1.5, 3.0};
    if (m.starts_with("PA") || m == "PC") return {38.0, 2.0, 4.0};
    if (m == "PETG" || m == "ABS" || m == "ASA") return {35.0, 2.5, 5.0};
    return {ANGLE, 3.0, 6.0};
}

std::vector<Json> supports_off(Job& job, const std::vector<Hung>& pieces, const std::optional<std::string>& material, std::optional<double> layer_height) {
    const MaterialSupport rule = support_for(material);
    Meshes meshes;
    const auto added = [&](const std::vector<MeshP>& each) {
        Json::Array of;
        for (const MeshP& m : each) of.emplace_back(meshes.add(m));
        return of;
    };
    Json::Array asked;
    for (const Hung& p : pieces) {
        Json::Object req{{"meshes", added(p.meshes)}, {"angle", rule.angle}, {"cantilever", rule.cantilever}, {"warn", rule.warn}};
        if (!p.supports.empty()) req.emplace_back("props", added(p.supports));
        if (!p.blanks.empty()) req.emplace_back("blanks", added(p.blanks));
        if (layer_height && *layer_height > 0) req.emplace_back("layer", *layer_height);
        asked.emplace_back(std::move(req));
    }
    const Json answer = ask(job, {{"supports", std::move(asked)}}, meshes);
    const Json::Array& said = answered(answer, "supports", pieces.size());
    return {said.begin(), said.end()};
}

std::vector<Cut> plate_layers(Job& job, const std::vector<PlateLayers>& plates, const Layers& layers, const Nozzle& nozzle) {
    Meshes meshes;
    Json::Array asked;
    for (const PlateLayers& p : plates) {
        Json one = Json::Object{{"top", p.top}, {"layers", Json::Array{layers.height, layers.first}}, {"nozzle", Json::Array{nozzle.min, nozzle.max}}};
        if (p.variable) {
            Json::Array pieces;
            for (const auto& [mesh, z] : *p.variable) pieces.emplace_back(Json::Array{meshes.add(mesh), z});
            one.set("variable", Json::Object{{"pieces", std::move(pieces)}, {"points", numbers_out(p.points)}});
        }
        if (p.profile) one.set("profile", numbers_out(*p.profile));
        asked.push_back(std::move(one));
    }
    const Json answer = ask(job, {{"plates", std::move(asked)}}, meshes);
    std::vector<Cut> out;
    for (const Json& p : answered(answer, "plates", plates.size())) {
        Cut cut;
        if (p["profile"].is_array()) cut.profile = numbers_in(p["profile"]);
        if (!p["layers"].is_array()) throw std::runtime_error(std::string(PROGRAM) + " answered a plate without its layers");
        for (const Json& l : p["layers"].items()) {
            const std::vector<double> ends = numbers_in(l);
            if (ends.size() != 2) throw std::runtime_error(std::string(PROGRAM) + " answered a layer that is not its two heights");
            cut.layers.push_back({ends[0], ends[1]});
        }
        out.push_back(std::move(cut));
    }
    return out;
}

}  // namespace print
