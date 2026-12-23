// 3MF packages (core/threemf.hpp).
#include "core/threemf.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <bit>
#include <charconv>
#include <cmath>

#include "core/text.hpp"
#include "core/xml.hpp"
#include "core/zip.hpp"

namespace cadeng {

namespace {

/// A filament's paint code as Bambu Studio reads it.
std::string paint_code(int slot) {
    if (slot < 3) return std::to_string(slot * 4);
    static const char* hex = "0123456789ABCDEF";
    const int v = ((slot - 3) << 4) | 0xc;
    std::string s;
    for (int x = v; x; x >>= 4) s.insert(s.begin(), hex[x & 15]);
    if (s.empty()) s = "0";
    while (s.size() < 2) s.insert(s.begin(), '0');
    return s;
}

std::string material_table(const Palette& palette) {
    std::string out;
    for (std::size_t i = 0; i < palette.hexes().size(); ++i) {
        const std::string& hex = palette.hexes()[i];
        out += "<base name=\"" + (hex == BARE_HEX ? std::string("Default") : "color " + std::to_string(i + 1)) + "\" displaycolor=\"" + upper(hex) + "FF\"/>";
    }
    return out;
}

}  // namespace

const std::string RELS =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
    "<Relationship Target=\"/3D/3dmodel.model\" Id=\"rel0\" Type=\"http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel\"/></Relationships>";

const std::string CONTENT_TYPES =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
    "<Default Extension=\"model\" ContentType=\"application/vnd.ms-package.3dmanufacturing-3dmodel+xml\"/></Types>";

const std::string RELS_WITH_THUMBNAIL =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
    "<Relationship Target=\"/3D/3dmodel.model\" Id=\"rel-1\" Type=\"http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel\"/>"
    "<Relationship Target=\"/Auxiliaries/.thumbnails/thumbnail_3mf.png\" Id=\"rel-2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail\"/>"
    "<Relationship Target=\"/Auxiliaries/.thumbnails/thumbnail_middle.png\" Id=\"rel-4\" Type=\"http://schemas.bambulab.com/package/2021/cover-thumbnail-middle\"/>"
    "<Relationship Target=\"/Auxiliaries/.thumbnails/thumbnail_small.png\" Id=\"rel-5\" Type=\"http://schemas.bambulab.com/package/2021/cover-thumbnail-small\"/></Relationships>";

const std::string CONTENT_TYPES_WITH_PNG =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
    "<Default Extension=\"model\" ContentType=\"application/vnd.ms-package.3dmanufacturing-3dmodel+xml\"/>"
    "<Default Extension=\"png\" ContentType=\"image/png\"/></Types>";

void append_thumbnails(std::vector<ZipFile>& files, const CoverThumbnails& thumbs) {
    if (thumbs.empty()) return;
    const auto copy = [](std::span<const std::uint8_t> s) { return std::vector<std::uint8_t>(s.begin(), s.end()); };
    files.push_back({"Auxiliaries/.thumbnails/thumbnail_3mf.png", copy(thumbs.main)});
    files.push_back({"Auxiliaries/.thumbnails/thumbnail_middle.png", copy(thumbs.main)});
    files.push_back({"Auxiliaries/.thumbnails/thumbnail_small.png", copy(thumbs.small.empty() ? thumbs.main : thumbs.small)});
}

int Palette::material(Color c) {
    const std::string hex = c ? hex_of(c) : std::string(BARE_HEX);
    if (const auto it = index_.find(hex); it != index_.end()) return it->second;
    const int i = static_cast<int>(hexes_.size());
    hexes_.push_back(hex);
    index_.emplace(hex, i);
    return i;
}

std::string escape_xml(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (const char ch : s) {
        switch (ch) {
            case '<': out += "&lt;"; break;
            case '>': out += "&gt;"; break;
            case '&': out += "&amp;"; break;
            case '"': out += "&quot;"; break;
            default: out += ch;
        }
    }
    return out;
}

namespace {

/// A coordinate as its vertex is named: one name for +0 and -0, which are written alike, and one for every NaN, and a
/// name of its own for each other value, so two corners share a vertex where these are equal.
std::uint64_t named(double x) {
    if (x == 0) return 0;
    if (std::isnan(x)) return 0x7ff8000000000000ULL;
    return std::bit_cast<std::uint64_t>(x);
}

struct Corner {
    std::uint64_t x, y, z;
    bool operator==(const Corner&) const = default;
};
std::uint64_t hash_of(const Corner& c) {
    std::uint64_t h = c.x * 0x9E3779B97F4A7C15ULL;
    h = (h ^ (h >> 29) ^ c.y) * 0xBF58476D1CE4E5B9ULL;
    h = (h ^ (h >> 31) ^ c.z) * 0x94D049BB133111EBULL;
    return h ^ (h >> 32);
}

void append_count(std::string& out, std::size_t n) {
    char buf[24];
    const auto r = std::to_chars(buf, buf + sizeof buf, n);
    out.append(buf, r.ptr);
}

/// `count` pieces of text written by `each(i, out)` over the job's threads, a run of them each, in their order.
template <class Each>
std::vector<std::string> written(std::size_t count, std::size_t per, const Each& each) {
    std::vector<std::string> run((count + per - 1) / per);
    tbb::parallel_for(std::size_t(0), run.size(), [&](std::size_t r) {
        std::string& out = run[r];
        out.reserve(per * 64);
        for (std::size_t i = r * per; i < std::min(count, (r + 1) * per); ++i) each(i, out);
    });
    return run;
}

std::size_t size_of(const std::vector<std::string>& runs) {
    std::size_t n = 0;
    for (const auto& r : runs) n += r.size();
    return n;
}

}  // namespace

std::string mesh_xml(const Mesh& mesh, Palette& palette, const Paint* paint) {
    // Each corner's vertex, numbered as its coordinates first come, and each vertex's first corner.
    const std::size_t corners = mesh.count * 3;
    std::vector<std::uint32_t> vertex(corners);
    std::vector<std::size_t> first;
    {
        // An open table of vertices by their corners' coordinates, each slot a vertex or none.
        constexpr std::uint32_t NONE = ~std::uint32_t(0);
        const std::size_t mask = std::bit_ceil(std::max<std::size_t>(16, corners * 2)) - 1;
        std::vector<std::uint32_t> slot(mask + 1, NONE);
        std::vector<Corner> key;
        for (std::size_t c = 0; c < corners; ++c) {
            const double* p = mesh.tris.data() + c * 3;
            const Corner k{named(p[0]), named(p[1]), named(p[2])};
            std::size_t h = hash_of(k) & mask;
            while (slot[h] != NONE && !(key[slot[h]] == k)) h = (h + 1) & mask;
            if (slot[h] == NONE) {
                slot[h] = static_cast<std::uint32_t>(first.size());
                key.push_back(k);
                first.push_back(c);
            }
            vertex[c] = slot[h];
        }
    }
    // Each triangle's material, the palette's in the order the triangles name them; a run of one color asked once.
    std::vector<std::size_t> material(mesh.count);
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const Color color = t < mesh.colors.size() ? mesh.colors[t] : 0;
        material[t] = t && color == (t - 1 < mesh.colors.size() ? mesh.colors[t - 1] : 0) ? material[t - 1] : static_cast<std::size_t>(palette.material(color));
    }
    const std::vector<std::string> verts = written(first.size(), 4096, [&](std::size_t v, std::string& out) {
        const double* p = mesh.tris.data() + first[v] * 3;
        out += "<vertex x=\"";
        write_number(out, p[0]);
        out += "\" y=\"";
        write_number(out, p[1]);
        out += "\" z=\"";
        write_number(out, p[2]);
        out += "\"/>";
    });
    const std::vector<std::string> tri = written(mesh.count, 4096, [&](std::size_t t, std::string& out) {
        out += "<triangle v1=\"";
        append_count(out, vertex[t * 3]);
        out += "\" v2=\"";
        append_count(out, vertex[t * 3 + 1]);
        out += "\" v3=\"";
        append_count(out, vertex[t * 3 + 2]);
        out += "\" pid=\"1\" p1=\"";
        append_count(out, material[t]);
        out += '"';
        if (paint && paint->slots[t] != paint->own) out += " paint_color=\"" + paint_code(paint->slots[t]) + "\"";
        out += "/>";
    });
    std::string out;
    out.reserve(size_of(verts) + size_of(tri) + 64);
    out += "<mesh><vertices>";
    for (const auto& r : verts) out += r;
    out += "</vertices><triangles>";
    for (const auto& r : tri) out += r;
    out += "</triangles></mesh>";
    return out;
}

std::vector<std::array<double, 3>> on_plate(const std::vector<std::vector<MeshP>>& objects) {
    if (objects.size() < 2) return std::vector<std::array<double, 3>>(objects.size(), {0, 0, 0});
    double x = 0;
    std::vector<std::array<double, 3>> out;
    for (const auto& meshes : objects) {
        Vec3 min = lowest(), max = highest();
        for (const MeshP& m : meshes)
            for (std::size_t t = 0; t < m->count; ++t) grow_box(min, max, m->tris.data(), t);
        std::array<double, 3> at{x - min[0], -(min[1] + max[1]) / 2, -min[2]};
        for (double& v : at) {
            v = std::round(v * 1e4) / 1e4;
            if (v == 0 || std::isnan(v)) v = 0;
        }
        x += max[0] - min[0] + 5;
        out.push_back(at);
    }
    return out;
}

std::string moved(const std::array<double, 3>& at) { return "1 0 0 0 1 0 0 0 1 " + number_text(at[0]) + " " + number_text(at[1]) + " " + number_text(at[2]); }

std::vector<std::uint8_t> write_3mf(const std::vector<std::pair<std::string, MeshP>>& all, std::string_view application, Placing placing, std::optional<double> mtime, const CoverThumbnails& thumbs) {
    std::vector<std::pair<std::string, MeshP>> objects;
    for (const auto& o : all)
        if (!o.second->aside) objects.push_back(o);
    Palette palette;
    std::vector<std::string> parts;
    std::string items;
    std::vector<std::array<double, 3>> placed;
    if (placing != Placing::on_plate) {
        placed.assign(objects.size(), {0, 0, 0});
    } else {
        std::vector<std::vector<MeshP>> each;
        for (const auto& o : objects) each.push_back({o.second});
        placed = on_plate(each);
    }
    for (std::size_t n = 0; n < objects.size(); ++n) {
        const auto& [name, mesh] = objects[n];
        // 1 is the material table.
        const std::string id = std::to_string(n + 2);
        // Its own material, its first triangle's: an object whose triangles name materials names one (the core spec's 4).
        const std::string own = mesh->count ? " pid=\"1\" pindex=\"" + std::to_string(palette.material(mesh->colors.empty() ? 0 : mesh->colors[0])) + "\"" : "";
        parts.push_back("<object id=\"" + id + "\" name=\"" + escape_xml(name) + "\" type=\"model\"" + own + ">");
        parts.push_back(mesh_xml(*mesh, palette));
        parts.push_back("</object>");
        items += "<item objectid=\"" + id + "\" transform=\"" + moved(placed[n]) + "\"/>";
    }
    if (placing == Placing::one_part && objects.size() > 1) {
        const std::string id = std::to_string(objects.size() + 2);
        std::string components;
        for (std::size_t n = 0; n < objects.size(); ++n) components += "<component objectid=\"" + std::to_string(n + 2) + "\"/>";
        parts.push_back("<object id=\"" + id + "\" name=\"" + escape_xml(objects[0].first) + "\" type=\"model\"><components>" + components + "</components></object>");
        items = "<item objectid=\"" + id + "\" transform=\"" + moved({0, 0, 0}) + "\"/>";
    }
    const std::string head = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<model unit=\"millimeter\" xml:lang=\"en-US\" xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\">"
                             "<metadata name=\"Application\">" + escape_xml(application) + "</metadata><resources><basematerials id=\"1\">" + material_table(palette) + "</basematerials>";
    const std::string tail = "</resources><build>" + items + "</build></model>";
    // The model's bytes written once, in place.
    std::vector<std::uint8_t> model;
    model.reserve(head.size() + size_of(parts) + tail.size());
    const auto put = [&](const std::string& s) { model.insert(model.end(), s.begin(), s.end()); };
    put(head);
    for (const auto& part : parts) put(part);
    put(tail);
    const auto bytes = [](const std::string& s) { return std::vector<std::uint8_t>(s.begin(), s.end()); };
    const bool has_thumbs = !thumbs.empty();
    std::vector<ZipFile> files;
    files.push_back({std::string(CONTENT_TYPES_FILE), bytes(has_thumbs ? CONTENT_TYPES_WITH_PNG : CONTENT_TYPES)});
    files.push_back({std::string(RELS_FILE), bytes(has_thumbs ? RELS_WITH_THUMBNAIL : RELS)});
    files.push_back({std::string(MODEL_FILE), std::move(model)});
    append_thumbnails(files, thumbs);
    return zip(files, mtime);
}

void set(Record& r, std::string key, std::string value) {
    for (auto& [k, v] : r)
        if (k == key) {
            v = std::move(value);
            return;
        }
    r.emplace_back(std::move(key), std::move(value));
}

const std::string* get(const Record& r, std::string_view key) {
    for (const auto& [k, v] : r)
        if (k == key) return &v;
    return nullptr;
}

SlicerObjects slicer_objects(std::string_view xml) {
    SlicerObjects out;
    if (xml.substr(0, 3) == "\xEF\xBB\xBF") xml.remove_prefix(3);
    if (xml.empty()) return out;
    std::optional<std::string> object, part;
    std::optional<std::size_t> plate;
    std::optional<Record> instance;
    try {
        parse_xml(
            xml,
            [&](std::string_view name, const XmlAttributes& a) {
                const std::string* id = attribute(a, "id");
                const std::string* key = attribute(a, "key");
                const std::string* value = attribute(a, "value");
                const std::string v = value ? *value : "";
                if (name == "object") {
                    object = id ? std::optional<std::string>(*id) : std::nullopt;
                    part.reset();
                } else if (name == "plate") {
                    out.plates.emplace_back();
                    plate = out.plates.size() - 1;
                } else if (plate) {
                    if (name == "model_instance") instance = Record{};
                    else if (name == "metadata" && key && !key->empty()) set(instance ? *instance : out.plates[*plate].settings, *key, v);
                } else if (!object) {
                    return;
                } else if (name == "part") {
                    // A part named by no id, or an empty one, is none: what follows is said of its object.
                    part = id && !id->empty() ? std::optional<std::string>(*id) : std::nullopt;
                    const std::string* subtype = attribute(a, "subtype");
                    if (id && !id->empty() && subtype && !subtype->empty()) out.kinds[*object + "/" + *id] = *subtype;
                    if (id && !id->empty()) out.parts[*object + "/" + *id] = {};
                } else if (name != "metadata" || !key || key->empty()) {
                    return;
                } else if (*key == "extruder") {
                    const std::string of = part ? *object + "/" + *part : *object;
                    const double n = value ? number_of(*value) : NaN;
                    if (n >= 1 && !out.extruders.count(of)) out.extruders[of] = n;
                } else if (part) {
                    // A part's own: its name, and its settings but where it came from and how it is placed.
                    const auto own = out.parts.find(*object + "/" + *part);
                    if (own == out.parts.end()) return;
                    if (*key == "name") {
                        if (own->second.name.empty()) own->second.name = v;
                    } else if (*key != "matrix" && key->rfind("source_", 0) != 0) {
                        set(own->second.settings, *key, v);
                    }
                } else if (*key == "name") {
                    if (!v.empty() && !out.names.count(*object)) out.names[*object] = v;
                } else {
                    set(out.settings[*object], *key, v);
                }
            },
            [&](std::string_view name) {
                if (name == "object") object.reset();
                else if (name == "part") part.reset();
                else if (name == "plate") plate.reset();
                else if (name == "model_instance" && plate && instance) {
                    if (const std::string* o = get(*instance, "object_id"); o && !o->empty()) {
                        // An instance that gives no number is its object's first.
                        const std::string* n = get(*instance, "instance_id");
                        out.plates[*plate].instances.emplace_back(*o, n && !trim(*n).empty() ? number_of(*n) : 0);
                    }
                    instance.reset();
                }
            });
    } catch (const std::exception&) {
        // What the parser read before it stopped stands: a file broken partway still names the objects before the break.
    }
    return out;
}

double setting_number(const Json& v) {
    if (v.is_number()) return v.number();
    if (v.is_string()) return number_of(v.string());
    if (v.is_array() && v.items().size() == 1 && !v.items()[0].is_array()) return setting_number(v.items()[0]);
    return NaN;
}

std::string setting_text(const Json& v) {
    if (v.is_string()) return v.string();
    if (v.is_number()) return number_text(v.number());
    return "";
}

}  // namespace cadeng
