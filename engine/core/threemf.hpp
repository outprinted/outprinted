// 3MF package reader and writer plus slicer project/profile helpers
// (core/threemf.cpp, core/read3mf.cpp).
#pragma once

#include <array>
#include <cstdint>
#include <map>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/zip.hpp"

namespace cadeng {

/// The colors a file uses, in the order first used, each a material's index.
class Palette {
public:
    /// Color `c`'s index, BARE_HEX's for none.
    int material(Color c);
    const std::vector<std::string>& hexes() const { return hexes_; }

private:
    std::vector<std::string> hexes_;
    std::map<std::string, int, std::less<>> index_;
};

/// The filament each triangle is painted with (`slots`, one a triangle), where it is not its part's own.
struct Paint {
    std::span<const int> slots;
    int own;
};

/// One object's `<mesh>`: its vertices welded, each triangle its color's material, painted where `paint` gives it another filament than its part's.
std::string mesh_xml(const Mesh& mesh, Palette& palette, const Paint* paint = nullptr);

/// Each object's move to stand on the plate, beside the one before, 5 mm apart, centered on y; none for one object alone.
std::vector<std::array<double, 3>> on_plate(const std::vector<std::vector<MeshP>>& objects);

/// A move as a 3MF item writes it.
std::string moved(const std::array<double, 3>& at);

/// A string as an XML attribute or text holds it.
std::string escape_xml(std::string_view s);

/// The package's relationships, its one model; and its content types.
extern const std::string RELS;
extern const std::string CONTENT_TYPES;
/// The package's relationships and content types when cover thumbnails are embedded under `Auxiliaries/.thumbnails/`.
extern const std::string RELS_WITH_THUMBNAIL;
extern const std::string CONTENT_TYPES_WITH_PNG;

/// Optional cover thumbnail PNG bytes embedded in a 3MF package (3MF Core + Bambu Studio/OrcaSlicer conventions).
struct CoverThumbnails {
    /// `Auxiliaries/.thumbnails/thumbnail_3mf.png` and `thumbnail_middle.png`.
    std::span<const std::uint8_t> main;
    /// `Auxiliaries/.thumbnails/thumbnail_small.png`; reuses `main` when empty.
    std::span<const std::uint8_t> small;
    bool empty() const { return main.empty(); }
};

/// Append `Auxiliaries/.thumbnails/thumbnail_{3mf,middle,small}.png` entries to `files` when `thumbs` is non-empty.
void append_thumbnails(std::vector<ZipFile>& files, const CoverThumbnails& thumbs);

/// Where a package keeps those and its model, and where Bambu Studio's and OrcaSlicer's projects keep their settings, their
/// objects' and their plates', and what each plate does at a height, each object's variable layer heights, and each
/// object's settings for ranges of heights.
inline constexpr std::string_view RELS_FILE = "_rels/.rels", CONTENT_TYPES_FILE = "[Content_Types].xml", MODEL_FILE = "3D/3dmodel.model";
inline constexpr std::string_view PROJECT_SETTINGS_FILE = "Metadata/project_settings.config", MODEL_SETTINGS_FILE = "Metadata/model_settings.config";
inline constexpr std::string_view CUSTOM_GCODES_FILE = "Metadata/custom_gcode_per_layer.xml", LAYER_PROFILES_FILE = "Metadata/layer_heights_profile.txt", LAYER_RANGES_FILE = "Metadata/layer_config_ranges.xml";

/// An object of a 3MF as it prints: its id and place among the model's
/// objects, its name (the slicer's where the model gives none), its solid parts as one mesh in
/// their filaments' colors, the parts it cuts away, whether a part is in another of the package's
/// files, whether one is painted, and its other volumes (modifiers, supports), each by its kind.
struct Read3MFObject {
    std::string id;
    int index = -1;
    std::string name;
    MeshP mesh;
    MeshP cut;
    bool elsewhere = false;
    bool painted = false;
    struct Volume {
        std::string id, kind;
        MeshP mesh;
    };
    std::vector<Volume> volumes;
};

/// Settings as strings in the order their keys came, a key set again keeping its place.
using Record = std::vector<std::pair<std::string, std::string>>;
/// Key `key` of `r` set to `value`.
void set(Record& r, std::string key, std::string value);
/// Its value under `key`, none where it has none.
const std::string* get(const Record& r, std::string_view key);

/// What a slicer's project says of its objects in its own config (Metadata/model_settings.config): each object's name, filament (`extruders`, of a part by `object/part`) and settings, each part's kind (`kinds`), name and settings, and each plate's settings and the instances on it, each by its object's id and its instance's number. A config that does not read gives what was read before it went wrong.
struct SlicerObjects {
    std::map<std::string, std::string, std::less<>> names, kinds;
    std::map<std::string, double, std::less<>> extruders;
    std::map<std::string, Record, std::less<>> settings;
    struct Part {
        std::string name;
        Record settings;
    };
    std::map<std::string, Part, std::less<>> parts;
    struct Plate {
        Record settings;
        std::vector<std::pair<std::string, double>> instances;
    };
    std::vector<Plate> plates;
};
SlicerObjects slicer_objects(std::string_view xml);

/// A slicer's setting as a number, as OrcaSlicer's profiles and a project's settings (Metadata/project_settings.config)
/// give one: a number, its decimal text ("0.2"), or a list of one of those (["0.2"], a value a nozzle or a filament
/// written for one); NaN for anything else (a percent, a list of more or none, null, absent).
double setting_number(const Json& v);
/// A slicer's setting as text: a string as it is, a number in its shortest digits; "" for anything else.
std::string setting_text(const Json& v);

/// Whether a 3MF's reader reads a file of its package (`read_3mf`): a model, or a slicer's model or project settings. The rest
/// (a slicer's thumbnails and G-code) is not inflated.
bool read_by_3mf(std::string_view name);

/// A 3MF package's objects as they print; throws where it is no zip this reads (core/zip.hpp unzip, in its words), holds no model, or one that is not XML, or its build places more than 10,000 objects or 10 million triangles, counted before any is placed.
std::vector<Read3MFObject> read_3mf(std::span<const std::uint8_t> bytes);
/// The same of its files as unzip gives them, those `read_by_3mf` names read and the rest passed over, its slicer's objects
/// as `given` says them where they were read already (of its model settings).
std::vector<Read3MFObject> read_3mf(const std::vector<ZipFile>& package, const SlicerObjects* given = nullptr);

/// Where a 3MF's objects stand: laid out side by side on the plate; as placed, each an item of the build; or as placed and one
/// part's (an inlay in the pocket cut for it), one object of them all, each a component of it, named as the first is, which a
/// slicer never moves apart, as it may a build's items (the core spec's 3.4.3.1) and drops each to the bed.
enum class Placing { on_plate, as_placed, one_part };

/// The objects as a 3MF, each its name, its triangles and their colors, standing as `placing` says, made by `application`; dated `mtime` (ms) where it is given, else now, with optional cover thumbnails. An object held aside (a bought part) is left out: it is no part of what prints.
std::vector<std::uint8_t> write_3mf(const std::vector<std::pair<std::string, MeshP>>& objects, std::string_view application, Placing placing = Placing::on_plate, std::optional<double> mtime = std::nullopt, const CoverThumbnails& thumbs = {});

}  // namespace cadeng
