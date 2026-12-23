// A 3MF package's objects as they print (threemf.hpp read_3mf): its
// XML read as saxes reads it, its numbers as decimals (a word where one should be is NaN), each triangle's
// corners placed by its item's and its components' transforms in the model's unit as millimeters,
// as float32s, and what the slicer's own files say of it (Metadata/model_settings.config: names,
// what each part is, which filament; Metadata/project_settings.config: the filaments' colors).
#include <rapidjson/document.h>

#include <cmath>
#include <functional>
#include <limits>
#include <map>
#include <stdexcept>
#include <string>
#include <unordered_map>

#include "core/text.hpp"
#include "core/threemf.hpp"
#include "core/xml.hpp"
#include "core/zip.hpp"

namespace cadeng {
namespace {

using Attributes = XmlAttributes;

/// The most objects a package's build places: a slicer's plate holds some hundreds; 100,000 items of one triangle took
/// the import 0.9 GB and 6.5 s to read and measure, and 2 million took it past 6 GB.
constexpr std::size_t MOST_OBJECTS = 10'000;

bool is_integer(double x) { return std::isfinite(x) && std::trunc(x) == x; }


std::string_view local(std::string_view name) { return name.substr(name.find(':') == std::string_view::npos ? 0 : name.find(':') + 1); }
/// An attribute of a namespace of its own (`p:path`, `slic3rpe:face`), the first so named.
const std::string* own_attribute(const Attributes& a, std::string_view key) {
    for (const auto& [k, v] : a)
        if (k.find(':') != std::string::npos && local(k) == key) return &v;
    return nullptr;
}

using Matrix = std::array<double, 12>;
constexpr Matrix IDENTITY{1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0};

Matrix matrix(const std::string* text) {
    if (!text) return IDENTITY;
    std::vector<double> m;
    for (std::string_view t = trim(*text); !t.empty();) {
        std::size_t e = 0;
        while (e < t.size() && !is_space(t[e])) ++e;
        m.push_back(number_of(t.substr(0, e)));
        t = trim(t.substr(e));
    }
    if (m.size() != 12) return IDENTITY;
    for (const double v : m)
        if (!std::isfinite(v)) return IDENTITY;
    Matrix out;
    std::copy(m.begin(), m.end(), out.begin());
    return out;
}

Matrix compose(const Matrix& a, const Matrix& b) {
    const auto at = [](const Matrix& m, int r, int c) { return r < 3 ? m[r * 3 + c] : m[9 + c]; };
    Matrix out{};
    for (int r = 0; r < 4; ++r)
        for (int c = 0; c < 3; ++c) out[r * 3 + c] = at(a, r, 0) * at(b, 0, c) + at(a, r, 1) * at(b, 1, c) + at(a, r, 2) * at(b, 2, c) + (r == 3 ? at(b, 3, c) : 0);
    return out;
}

/// An object of a model file: its mesh, its triangles' corners as float32s and their colors, or its components.
struct ModelObject {
    std::string id, name;
    bool meshed = false;
    std::vector<double> tris;
    std::vector<std::optional<std::string>> colors;
    struct Component {
        std::string id;
        Matrix transform;
        std::optional<std::string> path;
    };
    std::vector<Component> components;
    bool painted = false;
};

struct Model {
    std::optional<std::string> unit;
    std::vector<ModelObject> objects;
    std::vector<std::pair<std::string, Matrix>> items;
};

Model parse_model(std::string_view xml) {
    if (xml.substr(0, 3) == "\xEF\xBB\xBF") xml.remove_prefix(3);
    std::unordered_map<std::string, std::vector<std::optional<std::string>>> materials;
    Model model;
    std::vector<std::optional<std::string>>* table = nullptr;
    struct Open {
        ModelObject o;
        std::optional<std::string> pid, pindex;
        std::vector<double> verts;
    };
    std::optional<Open> object;
    std::size_t total_verts = 0, total_tris = 0;
    static const std::vector<std::string_view> PAINT{"paint_supports", "paint_seam", "paint_fuzzy_skin", "paint_color"};
    const auto opt = [](const std::string* s) { return s ? std::optional<std::string>(*s) : std::nullopt; };
    parse_xml(
        xml,
        [&](std::string_view tag, const Attributes& a) {
            const std::string_view name = local(tag);
            if (name == "model") {
                model.unit = opt(attribute(a, "unit"));
            } else if (name == "basematerials") {
                const std::string* id = attribute(a, "id");
                table = &(materials[id ? *id : ""] = {});
            } else if (name == "base") {
                if (table) {
                    const std::string* n = attribute(a, "name");
                    const std::string* display = attribute(a, "displaycolor");
                    table->push_back((n && *n == "Default") || !display ? std::nullopt : color_hex(*display, true));
                }
            } else if (name == "object") {
                object.emplace();
                const std::string* id = attribute(a, "id");
                const std::string* n = attribute(a, "name");
                object->o.id = id ? *id : "";
                object->o.name = n ? *n : "";
                object->pid = opt(attribute(a, "pid"));
                object->pindex = opt(attribute(a, "pindex"));
            } else if (name == "mesh") {
                if (object) object->o.meshed = true;
            } else if (name == "vertex") {
                if (object) {
                    if (++total_verts > MOST_READ_TRIANGLES * 3)
                        throw std::runtime_error("it holds more than the " + std::to_string(MOST_READ_TRIANGLES * 3) + " vertices this reads");
                    for (const char* k : {"x", "y", "z"}) {
                        const std::string* v = attribute(a, k);
                        object->verts.push_back(v ? number_of(*v) : NaN);
                    }
                }
            } else if (name == "triangle") {
                if (!object) return;
                if (++total_tris > MOST_READ_TRIANGLES)
                    throw std::runtime_error("it holds more than the " + std::to_string(MOST_READ_TRIANGLES) + " triangles this reads");
                for (const char* k : {"v1", "v2", "v3"}) {
                    const std::string* v = attribute(a, k);
                    const double i = (v ? number_of(*v) : NaN) * 3;
                    for (int c = 0; c < 3; ++c) {
                        const double at = i + c;
                        const bool there = is_integer(at) && at >= 0 && at < static_cast<double>(object->verts.size());
                        object->o.tris.push_back(there ? static_cast<double>(static_cast<float>(object->verts[static_cast<std::size_t>(at)])) : std::numeric_limits<double>::quiet_NaN());
                    }
                }
                const std::string* tp = attribute(a, "pid");
                const std::optional<std::string> pid = tp ? std::optional<std::string>(*tp) : object->pid;
                const std::string* p1 = attribute(a, "p1");
                const std::optional<std::string> index = p1 ? std::optional<std::string>(*p1) : (tp && !tp->empty() ? std::nullopt : object->pindex);
                std::optional<std::string> color;
                if (pid && index) {
                    const auto m = materials.find(*pid);
                    const double k = number_of(*index);
                    if (m != materials.end() && is_integer(k) && k >= 0 && k < static_cast<double>(m->second.size())) color = m->second[static_cast<std::size_t>(k)];
                }
                object->o.colors.push_back(color);
                if (!object->o.painted)
                    for (const std::string_view p : PAINT)
                        if (const std::string* v = attribute(a, p); v && !v->empty()) object->o.painted = true;
            } else if (name == "component") {
                if (!object) return;
                const std::string* id = attribute(a, "objectid");
                const std::string* path = own_attribute(a, "path");
                object->o.components.push_back({id ? *id : "", matrix(attribute(a, "transform")), path && !path->empty() ? std::optional<std::string>(*path) : std::nullopt});
            } else if (name == "item") {
                const std::string* id = attribute(a, "objectid");
                model.items.emplace_back(id ? *id : "", matrix(attribute(a, "transform")));
            }
        },
        [&](std::string_view tag) {
            const std::string_view name = local(tag);
            if (name == "basematerials") table = nullptr;
            if (name != "object" || !object) return;
            if (!object->o.meshed) {
                object->o.tris.clear();
                object->o.colors.clear();
            }
            model.objects.push_back(std::move(object->o));
            object.reset();
        });
    return model;
}

std::vector<std::optional<std::string>> filament_colors(const std::string& text) {
    const std::string json = text.starts_with("\xEF\xBB\xBF") ? text.substr(3) : text;
    rapidjson::Document d;
    if (d.Parse<rapidjson::kParseIterativeFlag>(json.c_str()).HasParseError() || !d.IsObject()) return {};
    const auto c = d.FindMember("filament_colour");
    if (c == d.MemberEnd() || !c->value.IsArray()) return {};
    std::vector<std::optional<std::string>> out;
    for (const auto& v : c->value.GetArray()) {
        if (!v.IsString()) {
            out.emplace_back();
            continue;
        }
        out.push_back(color_hex(std::string_view(v.GetString(), v.GetStringLength()), true));
    }
    return out;
}

MeshP mesh_of(std::vector<double> xyz, const std::vector<std::optional<std::string>>& colors) {
    MeshData m;
    m.count = xyz.size() / 9;
    m.tris.resize(xyz.size());
    for (std::size_t i = 0; i < xyz.size(); ++i) m.tris[i] = static_cast<double>(static_cast<float>(xyz[i]));
    m.colors.resize(m.count, 0);
    for (std::size_t t = 0; t < m.count && t < colors.size(); ++t)
        if (colors[t]) m.colors[t] = color_of(*colors[t]);
    return make(std::move(m));
}

}  // namespace

bool read_by_3mf(std::string_view name) {
    if (name == MODEL_SETTINGS_FILE || name == PROJECT_SETTINGS_FILE) return true;
    if (name.size() <= 6) return false;
    std::string tail(name.substr(name.size() - 6));
    for (char& c : tail) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return tail == ".model";
}

std::vector<Read3MFObject> read_3mf(std::span<const std::uint8_t> bytes) { return read_3mf(unzip(bytes, read_by_3mf)); }

std::vector<Read3MFObject> read_3mf(const std::vector<ZipFile>& package, const SlicerObjects* given) {
    // The entries the reader needs, by name, each where it first comes, holding what it last held, as unzip gives them.
    std::vector<std::string> order;
    std::unordered_map<std::string, std::string> entries;
    for (const ZipFile& f : package) {
        if (!read_by_3mf(f.name)) continue;
        order.push_back(f.name);
        entries[f.name] = std::string(f.data.begin(), f.data.end());
    }
    const auto root_like = [](const std::string& n, bool in3d) {
        std::string low = n;
        for (char& c : low) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (low.size() < 6 || low.substr(low.size() - 6) != ".model") return false;
        if (!in3d) return true;
        return low.starts_with("3d/") && low.find('/', 3) == std::string::npos && low.size() > 9;
    };
    std::string root;
    for (const std::string& n : order)
        if (root_like(n, true)) {
            root = n;
            break;
        }
    if (root.empty())
        for (const std::string& n : order)
            if (root_like(n, false)) {
                root = n;
                break;
            }
    if (root.empty()) throw std::runtime_error("no 3D model inside the package");
    Model model = parse_model(entries[root]);
    static const std::map<std::string, double> UNITS{{"micron", 0.001}, {"millimeter", 1}, {"centimeter", 10}, {"inch", 25.4}, {"foot", 304.8}, {"meter", 1000}};
    const auto unit = UNITS.find(model.unit.value_or("millimeter"));
    const double scale = unit != UNITS.end() ? unit->second : 1;
    // Each file's objects by id, the root's the model's, another's read the first time a component names it.
    std::map<std::string, std::vector<ModelObject>> parsed;
    std::map<std::string, std::unordered_map<std::string, const ModelObject*>> files;
    auto& rootIds = files[root];
    // A later object of one id replaces an earlier one in a Map, as `new Map(objects.map(...))` keeps the last.
    for (const ModelObject& o : model.objects) rootIds[o.id] = &o;
    const std::function<const ModelObject*(const std::string&, const std::string&)> object_in = [&](const std::string& file, const std::string& id) -> const ModelObject* {
        if (!files.count(file)) {
            auto& ids = files[file];
            if (entries.count(file)) {
                parsed[file] = parse_model(entries[file]).objects;
                for (const ModelObject& o : parsed[file]) ids[o.id] = &o;
            }
        }
        const auto& ids = files[file];
        const auto f = ids.find(id);
        return f == ids.end() ? nullptr : f->second;
    };
    struct Part {
        std::string id;
        const ModelObject* part;
        std::string at;
        Matrix transform;
    };
    const auto parts = [&](const ModelObject& o, const std::string& file) {
        std::vector<Part> out;
        for (const auto& c : o.components) {
            std::string at = file;
            if (c.path) {
                at = *c.path;
                while (!at.empty() && at[0] == '/') at.erase(0, 1);
            }
            if (const ModelObject* p = object_in(at, c.id)) out.push_back({c.id, p, at, c.transform});
        }
        return out;
    };
    // The triangles an object places where it is `depth` deep, each object counted once a depth, as `placed` places them.
    std::map<std::pair<const ModelObject*, int>, double> counted;
    const std::function<double(const ModelObject&, const std::string&, int)> places = [&](const ModelObject& o, const std::string& file, int depth) -> double {
        if (depth > 16) return 0;
        if (o.meshed) return static_cast<double>(o.colors.size());
        const auto key = std::pair(&o, depth);
        if (const auto c = counted.find(key); c != counted.end()) return c->second;
        double n = 0;
        for (const Part& p : parts(o, file)) n += places(*p.part, p.at, depth + 1);
        return counted[key] = n;
    };
    const std::function<void(const ModelObject&, const std::string&, const Matrix&, int, std::vector<double>&)> placed = [&](const ModelObject& o, const std::string& file, const Matrix& m, int depth, std::vector<double>& out) {
        if (depth > 16) return;
        if (o.meshed) {
            const std::size_t count = o.colors.size();
            const std::size_t start = out.size();
            out.resize(start + count * 9, std::numeric_limits<double>::quiet_NaN());
            for (std::size_t i = 0; i < count * 3; ++i) {
                const auto at = [&](std::size_t k) { return k < o.tris.size() ? o.tris[k] : std::numeric_limits<double>::quiet_NaN(); };
                const double x = at(i * 3), y = at(i * 3 + 1), z = at(i * 3 + 2);
                for (int c = 0; c < 3; ++c) out[start + i * 3 + c] = (x * m[c] + y * m[3 + c] + z * m[6 + c] + m[9 + c]) * scale;
            }
            return;
        }
        for (const Part& p : parts(o, file))
            if (places(*p.part, p.at, depth + 1)) placed(*p.part, p.at, compose(p.transform, m), depth + 1, out);
    };
    const std::function<void(const ModelObject&, const std::string&, int, std::vector<std::optional<std::string>>&)> colors_of = [&](const ModelObject& o, const std::string& file, int depth, std::vector<std::optional<std::string>>& out) {
        if (depth > 16) return;
        if (o.meshed) {
            out.insert(out.end(), o.colors.begin(), o.colors.end());
            return;
        }
        for (const Part& p : parts(o, file))
            if (places(*p.part, p.at, depth + 1)) colors_of(*p.part, p.at, depth + 1, out);
    };
    const auto mesh_from = [&](const std::vector<Part>& of, const Matrix& m) {
        std::vector<double> xyz;
        std::vector<std::optional<std::string>> colors;
        for (const Part& p : of) placed(*p.part, p.at, compose(p.transform, m), 1, xyz);
        for (const Part& p : of) colors_of(*p.part, p.at, 1, colors);
        return mesh_of(std::move(xyz), colors);
    };
    const auto entry = [&](std::string_view name) {
        const auto it = entries.find(std::string(name));
        return it != entries.end() ? it->second : std::string();
    };
    const SlicerObjects read = given ? SlicerObjects{} : slicer_objects(entry(MODEL_SETTINGS_FILE));
    const SlicerObjects& slicer = given ? *given : read;
    const auto filaments = filament_colors(entry(PROJECT_SETTINGS_FILE));
    const auto in_filament = [&](std::vector<std::optional<std::string>> colors, std::optional<double> extruder) {
        if (extruder && *extruder >= 1 && is_integer(*extruder) && *extruder - 1 < static_cast<double>(filaments.size()) && filaments[static_cast<std::size_t>(*extruder - 1)])
            for (auto& c : colors)
                if (!c) c = filaments[static_cast<std::size_t>(*extruder - 1)];
        return colors;
    };
    const auto extruder_of = [&](const std::string& key) -> std::optional<double> {
        const auto e = slicer.extruders.find(key);
        return e == slicer.extruders.end() ? std::nullopt : std::optional<double>(e->second);
    };
    std::vector<std::pair<std::string, Matrix>> built = model.items;
    if (built.empty())
        for (const ModelObject& o : model.objects)
            if (o.meshed) built.emplace_back(o.id, IDENTITY);
    // What the build places, counted before any of it is: a component may name an object of components, each of those
    // more, ten deep in a file of a few hundred bytes placing 10^16 triangles, or walking as many to place none; and an
    // item may name one object any number of times, a file of 5 KB placing 2 million objects.
    double triangles = 0;
    std::size_t objects = 0;
    for (const auto& [item, _] : built)
        if (const ModelObject* o = object_in(root, item)) {
            triangles += places(*o, root, 0);
            ++objects;
        }
    if (objects > MOST_OBJECTS) throw std::runtime_error("its build places " + std::to_string(objects) + " objects, more than the " + std::to_string(MOST_OBJECTS) + " this reads");
    if (triangles > static_cast<double>(MOST_READ_TRIANGLES)) throw std::runtime_error("its build places " + number_text(triangles) + " triangles, more than the " + std::to_string(MOST_READ_TRIANGLES) + " this reads");
    std::vector<Read3MFObject> out;
    for (const auto& [item, transform] : built) {
        const ModelObject* o = object_in(root, item);
        if (!o) continue;
        Read3MFObject r;
        r.id = o->id;
        // An item names an object of the root's model, whose objects these are.
        r.index = static_cast<int>(o - model.objects.data());
        const auto sn = slicer.names.find(o->id);
        r.name = !o->name.empty() ? o->name : sn != slicer.names.end() ? sn->second : "";
        const std::optional<double> own = extruder_of(o->id);
        if (o->meshed) {
            std::vector<double> xyz;
            placed(*o, root, transform, 0, xyz);
            r.mesh = mesh_of(std::move(xyz), in_filament(o->colors, own));
            r.painted = o->painted;
            out.push_back(std::move(r));
            continue;
        }
        const auto kind = [&](const std::string& id) {
            const auto k = slicer.kinds.find(o->id + "/" + id);
            return k == slicer.kinds.end() ? std::string("normal_part") : k->second;
        };
        const std::vector<Part> all = parts(*o, root);
        std::vector<Part> cut, solid;
        for (const Part& p : all) {
            const std::string k = kind(p.id);
            if (k == "negative_part") cut.push_back(p);
            else if (k == "normal_part") solid.push_back(p);
            else r.volumes.push_back({p.id, k, mesh_from({p}, transform)});
        }
        std::vector<MeshP> each;
        for (const Part& p : solid) {
            std::vector<double> xyz;
            std::vector<std::optional<std::string>> colors;
            placed(*p.part, p.at, compose(p.transform, transform), 1, xyz);
            colors_of(*p.part, p.at, 1, colors);
            const std::optional<double> e = extruder_of(o->id + "/" + p.id);
            each.push_back(mesh_of(std::move(xyz), in_filament(colors, e ? e : own)));
        }
        r.mesh = concat(each);
        if (!cut.empty()) r.cut = mesh_from(cut, transform);
        for (const Part& p : all) r.elsewhere = r.elsewhere || p.at != root;
        for (const Part& p : solid) r.painted = r.painted || p.part->painted;
        out.push_back(std::move(r));
    }
    return out;
}

}  // namespace cadeng
