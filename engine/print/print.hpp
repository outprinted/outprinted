// Print domain types and entry points: Bambu Studio project assembly, print
// plans, overhang/orientation analysis, OrcaSlicer presets, and G-code parsing.
// AGPL-3.0 code ported from OrcaSlicer runs out-of-process in `bin/print-agpl` (ported.cpp).
#pragma once

#include <array>
#include <map>
#include <optional>
#include <string>
#include <unordered_map>
#include <variant>
#include <vector>

#include "bambu/bambu.hpp"
#include "cad/parts.hpp"
#include "core/work.hpp"
#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/text.hpp"
#include "core/threemf.hpp"
#include "core/zip.hpp"

namespace print {

using cadeng::Json;
using cadeng::MeshP;

/// A process's layer height and first layer, mm.
struct Layers {
    double height, first;
};
/// The standard process's layer and first layer, and the thinnest and thickest layer the nozzle lays, mm, as print's server sends them (printers.ts LAYERS).
struct Nozzle {
    double height, first, min, max;
    Layers standard() const { return {height, first}; }
};

/// How many of each piece to print, by the setting that counts it (count_setting).
using Counts = std::map<std::string, double>;

/// Slicer settings by OrcaSlicer's keys, each value as its presets write one.
using Pairs = std::vector<std::pair<std::string, std::string>>;

/// What is asked of one piece: the program's `# [Print]` (`walls_<piece>`, `infill_<piece>`, `plate_<piece>`), and the settings the person changed of it on the Print tab (`changed`).
struct PieceOverride {
    std::optional<double> walls, infill;
    std::optional<int> plate;
    Pairs changed;
    /// Whether the person turned its supports on, or off; none where they left them as the print's.
    std::optional<bool> supports() const;
    /// Whether the person gave it a brim round its outside, or none; none where they left it as the print's, or to the slicer.
    std::optional<bool> brim() const;
};
/// Whether a `brim_type` puts a brim round a piece's outside; none where it leaves that to the slicer (`auto_brim`).
std::optional<bool> brim_of(std::string_view brim_type);
/// Per-piece overrides keyed by the piece's slug (`piece_key`).
using Overrides = std::map<std::string, PieceOverride>;

/// A filament as the person set it on the Print tab: the preset it prints with, none where it keeps the one it had, and what they changed of it.
struct FilamentPick {
    std::string preset;
    Pairs changed;
};

/// What is asked of the print (print's settings.ts PrintSettings): by the program, and over it by the person on the Print tab, the process preset by its name, the build plate by the slicer's name of it, the settings changed from them, and each filament by its slot's key (`Slot::key`).
struct Settings {
    std::optional<std::string> material, support_material, print_sequence;
    std::optional<double> walls, infill, layer_height;
    std::optional<bool> single_color, brim, supports, ironing, variable_layers;
    std::vector<double> pauses;
    Counts counts;
    Overrides overrides;
    std::string process, bed;
    Pairs changed;
    std::map<std::string, FilamentPick> filaments;
    /// What the person set `key` to for the whole print, which stands over what the program asks of it; null where they left it.
    const std::string* set_to(std::string_view key) const;
    bool sets(std::string_view key) const { return set_to(key); }
    /// What a settings file sets of one object or plate, but what the person set for the whole print, which stands over the file's as what the program asks does.
    Json left_of(const Json& own) const;
};

/// A printer as the export knows it (print's printers.ts Printer): who makes it, its bed, its standard process and its filaments by material;
/// or one the person gave by its bed alone (OwnPrinter), which has neither: laid out on, its file one of no printer's.
struct Printer {
    std::string make, name;
    std::array<double, 3> bed;
    std::string print;
    std::vector<std::pair<std::string, std::string>> filaments;
    /// Its filament of `material`, none where it has none.
    const std::string* filament(std::string_view material) const;
    /// It has presets to slice with: not a bed alone.
    bool presets() const { return !print.empty(); }
    /// Bambu Lab makes it, whose filaments' ids its spools are known by.
    bool bambu() const { return make == "Bambu Lab"; }
};

/// An object of a print and one filament's worth of it, as `cad` answers them (cad/parts.hpp): a part's material its own, as the program wrote it, none where it prints in the print's.
using Object = cad::PrintObject;
using Part = cad::PrintPart;

/// A settings file's filament as the export names it for the printer.
struct Filament {
    std::string name, id, type;
    std::optional<std::string> color;
    Json changed;
};

/// The process a print is sliced with and what it changes, and what a settings file brings.
struct Presets {
    std::string process;
    Json changed = Json::object();
    Layers layers;
    std::optional<std::vector<Filament>> filaments;
    std::optional<double> main;
    std::optional<Json> printer;
    /// The settings file's plates and what stands on them.
    std::optional<bambu::Layout> layout;
};
/// Each material's filament kind, Bambu's own filament id, and generic preset and id (printers.ts BAMBU_FILAMENTS).
struct FilamentIds {
    std::string material, type, bambu, generic, generic_id;
};

/// A printer's standard process, unchanged.
Presets standard_process(const Printer& printer, const Nozzle& nozzle);

/// A filament a print prints in, by its slot from 1: its color in capitals, BARE_HEX where the program set none, its material as the
/// export names it, or the filament's own type where the person's preset is of none it names, and the type, preset and id the
/// project gives it, with what is changed of the preset; `key` what the person's pick of it is kept by, its material as the
/// program has it and its color, so a program that moves to another material takes that one's own preset. `under` is what a
/// settings file changes of the preset, which the person's changes of it stand over.
struct Slot {
    std::string key, color, material, type, preset, id;
    Json changed = Json::object(), under = Json::object();
    /// The supports' own, where the program gives them one, which is the last slot.
    bool support = false;
};
/// The filaments of a print's objects, slot by slot.
std::vector<Slot> filament_slots(const std::vector<Object>& objects, const Printer* printer, const Settings& print, const Presets* process, const std::vector<FilamentIds>& catalog);
/// The material a filament of this kind is, none for a kind the export has no material of.
std::optional<std::string> material_of_type(const std::string& type, const std::vector<FilamentIds>& catalog);
/// Why the print's pieces cannot be written: one given a material of its own the export has no filament of, or, for a printer, no preset of; none where they can.
std::optional<std::string> materials_refused(const std::vector<Object>& objects, const Printer* printer, const std::vector<FilamentIds>& catalog);

/// What goes into a print's pieces: the bought parts the print closes over and the blanks laid into it, with the piece and the height it closes at, and the rest of the bought parts, with the piece they lie in, if any, and the ways out of it.
struct Captive {
    int object;
    double cover;
    MeshP mesh;
};
struct Loose {
    std::optional<int> object;
    std::vector<std::string> open;
    MeshP mesh;
};
struct Found {
    std::vector<Captive> captive;
    std::vector<Loose> loose;
};
Found captive_in(const std::vector<MeshP>& pieces, const cadeng::Mesh& hardware);

/// Each object's better way down, by what hangs in its own of `materials`, null for one that has none.
std::vector<Json> turns_of(const std::vector<std::pair<std::string, MeshP>>& objects, const std::vector<std::string>& materials);

/// Each object where it may tip over as it prints, standing as laid out, null where it stands firm or has no flat footing to
/// measure: `{name, height, base}`, mm, its height and the narrowest width of what it stands on, and `past`, how far its center
/// of mass stands past the edge of that, where it does.
std::vector<Json> tipping_of(const std::vector<std::pair<std::string, MeshP>>& objects, const Settings& print, const std::vector<PieceOverride>& overrides);

/// A piece's slug in `# [Print]` per-piece settings: lowercase, each run of anything but a letter or a digit one `_`; none where it has no letter or digit.
std::optional<std::string> piece_key(std::string_view name);
/// The setting in a program's `# [Print]` group that says how many of a piece to print (group.ts): `count_` and `piece_key(name)`.
std::optional<std::string> count_setting(std::string_view name);

/// The pieces to print as the bill lists them, of a print's objects as the program made them: each row as many as `counts` sets.
Json printed_rows(const std::vector<Object>& objects, const Counts& counts);

/// A print's objects as many of each as `counts` sets, in the program's order, a copy after the last of its row, named on
/// from the highest number its name has; the object each one is, by its place among the program's; and its row's name and slug (empty where none).
struct Counted {
    std::vector<Object> objects;
    std::vector<int> from;
    std::vector<std::string> rows, keys;
};
Counted counted(const std::vector<Object>& objects, const Counts& counts);

/// A piece as it is laid out to print: its own meshes, those of the supports made with it, which print beside it and hold up what is over them, and the blanks laid into it at a pause, which hold that up and do not print; the material it prints in, and its layer height, mm.
struct Hung {
    std::vector<MeshP> meshes, supports, blanks;
    std::string material;
    double layer;
};
/// What a print asks of the code ported from OrcaSlicer (ported.cpp), each ask one run of it, all it is asked at once: what OrcaSlicer says of each piece with supports off, its meshes joined, using material- and layer-aware overhang rules: `{warning, spots}` each, or `{warning: null, spots: [], unread: true}` for one that is not a closed solid.
std::vector<Json> supports_off(cadeng::Job& job, const std::vector<Hung>& pieces);
/// A plate's layers as asked: the variable profile of its pieces, each mesh raised by its height, where it is asked for one, each of `points` added to it; and the layers the slicer cuts of that, or where it has none of `profile`, or of the process's own where that is none.
struct PlateLayers {
    double top;
    std::optional<std::vector<std::pair<MeshP, double>>> variable;
    std::vector<double> points;
    std::optional<std::vector<double>> profile;
};
/// A plate's variable profile, none where it has none, and the layers the slicer cuts, each its bottom and its top.
struct Cut {
    std::optional<std::vector<double>> profile;
    std::vector<std::array<double, 2>> layers;
};
std::vector<Cut> plate_layers(cadeng::Job& job, const std::vector<PlateLayers>& plates, const Layers& layers, const Nozzle& nozzle);
/// What is flushed out of each of a printer's nozzles between a print's filaments, mm³: a nozzle's table from each slot to each, row by row.
struct Purges {
    std::vector<std::vector<int>> nozzles;
    /// The most a change flushes.
    int most() const;
};
/// As OrcaSlicer works it out of the colors and the printer's and the filaments' settings, with a floor of our own between two materials.
Purges purges_between(cadeng::Job& job, const Printer& printer, const Presets* process, const std::vector<Slot>& slots);
/// A profile's number as the project writes it: to six places, as Bambu Studio writes its own.
std::string profile_number(double v);

/// The plates a print's objects stand on, and its pauses.
struct PlatePlan {
    struct Placed {
        int object;
        int plate;
        std::array<double, 3> at;
        std::optional<std::vector<double>> profile;
        std::optional<int> file;
        bool same = false;
    };
    std::vector<Placed> placed;
    std::vector<std::array<double, 2>> towers;
    /// How wide the prime tower is built, mm, where the export sets it: for a printer whose tower is OrcaSlicer's own (own_tower).
    std::optional<double> tower_width;
    struct Own {
        Json settings;
        std::optional<Json> gcodes;
    };
    std::vector<std::optional<Own>> plates;
    std::vector<std::string> notes;
    struct Pause {
        double z, printed;
        std::vector<int> objects, parts;
    };
    std::vector<std::vector<Pause>> pauses;
    std::vector<double> unpaused;
    struct Crowded {
        int object, plate;
        double room, gap;
    };
    std::vector<Crowded> crowded;
    /// The objects larger than the printer's bed, width, depth or height, each with its size, mm.
    struct Oversize {
        int object;
        std::array<double, 3> size;
    };
    std::vector<Oversize> oversize;
};
PlatePlan plate_plan(cadeng::Job& job, const std::vector<Object>& objects, const Printer* printer, const std::vector<Captive>& captive, const Settings& print, const Presets* process, const Nozzle& nozzle, const std::vector<Slot>& slots, const Purges& purges, const std::vector<PieceOverride>& overrides = {});
/// Where a plate stands among a project's, as Bambu Studio sets them out: in a square's columns, 1.2 beds apart.
std::array<double, 2> plate_origin(double plate, double plates, const std::array<double, 2>& bed);
/// A plan's `plate` alone, as the only one of a project: what stands on it, where it stands on that plate.
PlatePlan only_plate(const PlatePlan& plan, int plate, const Printer& printer);
/// The settings the program asks of every piece for the whole print, as Bambu's config names them, but those the person set: `varied` where the piece's layers vary, `process` where the print has a process to take its layer height from.
Pairs asked_of(const Settings& print, bool varied, bool process, const std::vector<Slot>& slots);
/// The Bambu Studio project of a print: its files, not zipped, and its project settings.
struct Bambu3MF {
    std::vector<cadeng::ZipFile> entries;
    Json project;
};
/// Whether a layer height, mm, is one a printer lays: what print-agpl takes (agpl/main.cpp).
bool lays(double height);
/// An object's layer height where it stands, mm: the person's of it, its settings file's, or the print's, `height`.
double layer_of(const PlatePlan::Placed& p, const Settings& print, const Presets* process, const std::vector<PieceOverride>& overrides, double height);
Bambu3MF write_bambu_3mf(const std::vector<Object>& objects, const std::string& maker, const Printer* printer, const Settings& print, const Presets* process, const PlatePlan& plan, const Nozzle& nozzle, const std::vector<Slot>& slots, const Purges& purges, const std::vector<PieceOverride>& overrides = {}, const cadeng::CoverThumbnails& thumbs = {});

/// The slicer's presets (presets.cpp): the box's slicer's release, none where it has none; a preset's family; a filament or a process for a printer.
std::optional<std::string> box_release();
/// OrcaSlicer's files of measured colors, as text, each in the place its printers name it by (nozzle_flush_dataset); none where the box has no slicer.
std::vector<std::string> measured_colors();
std::string family_of(std::string_view name);
struct Pick {
    std::string name, id, type;
};
std::optional<Pick> filament_for(const std::string& release, const std::string& printer, const std::string& family);
struct Process {
    std::string name;
    double height, first;
};
/// The process, or why there is none.
std::variant<Process, std::string> process_for(const std::string& release, const std::string& printer, double height, const std::optional<std::string>& family);
/// The process and the filament of this name a person picked, where the printer has it; else, as of a printer picked since, its own of the same family, the process of the nearest layer height; none where it has none.
std::optional<Process> process_picked(const std::string& release, const std::string& printer, const std::string& name);
std::optional<Pick> filament_picked(const std::string& release, const std::string& printer, const std::string& name);
/// Settings changed of a process by its name, each value a list where the preset's is one, a nozzle's value each.
Json as_preset(const std::string& release, const std::string& printer, const std::string& process, const Pairs& changed);
/// Printhead clearance around and above a finished object for sequential by-object printing, mm, by the printer's preset; 0 where its profiles do not say.
struct HeadClearance {
    double radius = 0, rod = 0, lid = 0;
};
HeadClearance head_clearance(const Printer& printer);
/// Whether a printer prints on the build plate of that name: one of Bambu's, whose plates they are, whose model does not refuse it. Taken to where no profiles are here to say.
bool takes_bed(const Printer& printer, const std::string& bed);
/// What a person picks from for a printer, `{processes: [{name, height}], filaments: [{name, type, maker}], beds}`: the presets as OrcaSlicer's app lists them, and those of `beds` it prints on.
Json presets_for(const std::string& release, const std::string& printer, const cadeng::Value& beds);
/// A preset's settings, merged with its parents', a filament's by its family where its own name is none of theirs; null where the printer's maker and the library have none of that name.
Json preset_values(const std::string& release, const std::string& printer, const std::string& kind, const std::string& name);
/// The presets a slice of a Bambu project takes, by the names its settings give them, merged, with the settings it changed from each set over them, the plate the printer ships with and the layers the process slices at; or the names the profiles lack.
Json slicer_presets(const std::string& release, const cadeng::Value& settings);
/// Filaments by the ids the profiles give them, named.
Json filament_named(const std::string& release, const cadeng::Value& ids);

/// What OrcaSlicer wrote into the folder `out`, and its `log`, read; null where it wrote no result.
Json slicer_run(const std::string& out, const std::string& log);

/// The jobs of a print (printing.cpp), each sent a print's input (jobs.ts PrintInput) but printedOf, sent the meshes and the counts.
cadeng::Out bambu_file(cadeng::Job& job);
cadeng::Out slice_plates(cadeng::Job& job);
cadeng::Out plate_file(cadeng::Job& job);
cadeng::Out print_plan_of(cadeng::Job& job);
cadeng::Out plates_mesh(cadeng::Job& job);
cadeng::Out printed_of(cadeng::Job& job);
void register_jobs(cadeng::Registry& registry);

}  // namespace print
