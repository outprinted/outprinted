#include "core/mesh.hpp"

#include <rapidjson/document.h>

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstring>
#include <deque>
#include <stdexcept>

#include "core/json.hpp"
#include "core/text.hpp"

namespace cadeng {

namespace {

struct Palette {
    std::mutex m;
    std::deque<std::string> hex;
    std::deque<Vec3> light;
    std::unordered_map<std::string, Color> ids;
};

Palette& palette() {
    static Palette p;
    return p;
}

/// The bare-material gray, in linear light, for triangles the program left uncolored (mesh.ts BARE).
constexpr Vec3 BARE = {0.82, 0.84, 0.88};

}  // namespace

Color color_of(std::string_view hex) {
    Palette& p = palette();
    std::lock_guard lock(p.m);
    const auto found = p.ids.find(std::string(hex));
    if (found != p.ids.end()) return found->second;
    p.hex.emplace_back(hex);
    p.light.push_back(linear_of(hex));
    const auto id = static_cast<Color>(p.hex.size());
    p.ids.emplace(std::string(hex), id);
    return id;
}

const std::string& hex_of(Color c) {
    Palette& p = palette();
    std::lock_guard lock(p.m);
    return p.hex.at(c - 1);
}

const Vec3& light_of(Color c) {
    if (!c) return BARE;
    Palette& p = palette();
    std::lock_guard lock(p.m);
    return p.light.at(c - 1);
}

Vec3 linear_of(std::string_view hex) {
    // The hex digits after its '#', up to six, as far as they go: black where there are none.
    std::uint32_t n = 0;
    for (std::size_t i = 1; i < 7 && i < hex.size(); ++i) {
        const char c = hex[i];
        const int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (d < 0) break;
        n = n * 16 + static_cast<std::uint32_t>(d);
    }
    const auto linear = [](double c) { return c <= 0.04045 ? c / 12.92 : std::pow((c + 0.055) / 1.055, 2.4); };
    return {linear(static_cast<double>((n >> 16) & 255) / 255), linear(static_cast<double>((n >> 8) & 255) / 255), linear(static_cast<double>(n & 255) / 255)};
}

double tri_normal(const double* tris, std::size_t t, double* out) {
    const double* p = tris + t * 9;
    const double ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2];
    const double vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    const double nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const double len = std::hypot(nx, ny, nz);
    const double d = len == 0 || std::isnan(len) ? 1 : len;
    out[0] = nx / d;
    out[1] = ny / d;
    out[2] = nz / d;
    return len;
}

double tet_volume(const double* tris, std::size_t t) {
    const double* p = tris + t * 9;
    const double ax = p[0], ay = p[1], az = p[2], bx = p[3], by = p[4], bz = p[5], cx = p[6], cy = p[7], cz = p[8];
    return (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
}

double add_tetrahedron(const double* tris, std::size_t t, double& volume, Vec3& centroid) {
    const double* p = tris + t * 9;
    const double v = tet_volume(tris, t);
    volume += v;
    centroid[0] += v * (p[0] + p[3] + p[6]) / 4;
    centroid[1] += v * (p[1] + p[4] + p[7]) / 4;
    centroid[2] += v * (p[2] + p[5] + p[8]) / 4;
    return v;
}

void grow_point(Vec3& min, Vec3& max, const double* p, std::size_t o) {
    for (int a = 0; a < 3; ++a) {
        const double v = p[o + a];
        if (v < min[a]) min[a] = v;
        if (v > max[a]) max[a] = v;
    }
}

void grow_box(Vec3& min, Vec3& max, const double* tris, std::size_t t) {
    grow_point(min, max, tris, t * 9);
    grow_point(min, max, tris, t * 9 + 3);
    grow_point(min, max, tris, t * 9 + 6);
}

bool box_inside(const Vec3& amin, const Vec3& amax, const Vec3& hmin, const Vec3& hmax) {
    for (int i = 0; i < 3; ++i) {
        const double eps = 0.1 + 0.01 * (hmax[i] - hmin[i]);
        if (!(amin[i] >= hmin[i] - eps && amax[i] <= hmax[i] + eps)) return false;
    }
    return true;
}

double point_triangle2(const double* tris, std::size_t o, const Vec3& p) {
    const Vec3 q = closest_point_on_triangle(tris + o, tris + o + 3, tris + o + 6, p);
    const double dx = p[0] - q[0], dy = p[1] - q[1], dz = p[2] - q[2];
    return dx * dx + dy * dy + dz * dz;
}

MeshP make(MeshData d, std::optional<Exact> exact) { return std::make_shared<const Mesh>(std::move(d), exact); }

MeshP empty() {
    static const MeshP none = make({});
    return none;
}

namespace {

/// Several solids' exact measures as one's: their volumes summed, their centers weighed by them, their boxes joined.
std::optional<Exact> joined_exact(const std::vector<MeshP>& meshes) {
    Exact out{0, {0, 0, 0}, lowest(), highest()};
    for (const MeshP& m : meshes) {
        if (!m->exact) return std::nullopt;
        const Exact& e = *m->exact;
        out.volume += e.volume;
        for (int k = 0; k < 3; ++k) {
            out.center[k] += e.volume * e.center[k];
            out.min[k] = std::fmin(out.min[k], e.min[k]);
            out.max[k] = std::fmax(out.max[k], e.max[k]);
        }
    }
    if (!(out.volume > 0)) return std::nullopt;
    for (double& c : out.center) c /= out.volume;
    return out;
}

}  // namespace

MeshP concat(const std::vector<MeshP>& meshes) {
    if (meshes.size() == 1) return meshes[0];
    const std::optional<Exact> exact = joined_exact(meshes);
    MeshData out;
    for (const MeshP& m : meshes) out.count += m->count;
    out.tris.reserve(out.count * 9);
    out.colors.reserve(out.count);
    for (const MeshP& m : meshes) {
        out.tris.insert(out.tris.end(), m->tris.begin(), m->tris.begin() + static_cast<std::ptrdiff_t>(m->count * 9));
        out.colors.insert(out.colors.end(), m->colors.begin(), m->colors.begin() + static_cast<std::ptrdiff_t>(m->count));
    }
    bool faced = !meshes.empty(), surfaced = true, looked = false, made_of = false, lettered = false;
    for (const MeshP& m : meshes) {
        faced = faced && m->faces.has_value();
        surfaced = surfaced && m->surfaces.has_value();
        looked = looked || m->looks.has_value();
        made_of = made_of || m->materials.has_value();
        lettered = lettered || m->letters.has_value();
    }
    if (!faced) return make(std::move(out), exact);
    std::vector<std::int32_t> faces(out.count);
    std::vector<std::shared_ptr<const std::string>> surfaces, materials;
    std::vector<std::shared_ptr<const Look>> looks;
    std::vector<std::shared_ptr<const Letters>> letters;
    std::int64_t next = 0;
    std::size_t at = 0;
    for (const MeshP& m : meshes) {
        std::int64_t most = -1;
        for (std::size_t t = 0; t < m->count; ++t) {
            const std::int32_t f = (*m->faces)[t];
            if (f < 0) {
                faces[at + t] = -1;
                continue;
            }
            const std::int64_t mapped = next + f;
            if (mapped > std::numeric_limits<std::int32_t>::max()) throw std::runtime_error("combined mesh exceeds maximum face count");
            faces[at + t] = static_cast<std::int32_t>(mapped);
            most = std::max<std::int64_t>(most, f);
        }
        for (std::int64_t f = 0; f <= most; ++f) {
            if (surfaced) surfaces.push_back(static_cast<std::size_t>(f) < m->surfaces->size() ? (*m->surfaces)[static_cast<std::size_t>(f)] : nullptr);
            if (looked) looks.push_back(m->looks && static_cast<std::size_t>(f) < m->looks->size() ? (*m->looks)[static_cast<std::size_t>(f)] : nullptr);
            if (made_of) materials.push_back(m->materials && static_cast<std::size_t>(f) < m->materials->size() ? (*m->materials)[static_cast<std::size_t>(f)] : nullptr);
            if (lettered) letters.push_back(m->letters && static_cast<std::size_t>(f) < m->letters->size() ? (*m->letters)[static_cast<std::size_t>(f)] : nullptr);
        }
        next += most + 1;
        at += m->count;
    }
    out.faces = std::move(faces);
    if (surfaced) out.surfaces = std::move(surfaces);
    if (looked) out.looks = std::move(looks);
    if (made_of) out.materials = std::move(materials);
    if (lettered) out.letters = std::move(letters);
    return make(std::move(out), exact);
}

UnionFind::UnionFind(std::size_t n) : parent_(n) {
    for (std::size_t i = 0; i < n; ++i) parent_[i] = static_cast<std::int32_t>(i);
}

std::int32_t UnionFind::find(std::int32_t i) {
    while (parent_[i] != i) {
        parent_[i] = parent_[parent_[i]];
        i = parent_[i];
    }
    return i;
}

void UnionFind::unite(std::int32_t a, std::int32_t b) {
    a = find(a);
    b = find(b);
    if (a != b) parent_[a] = b;
}

namespace {

/// A welded vertex's key: its coordinates rounded to 0.1 µm, -0 as 0 and every NaN one.
struct Key {
    std::uint64_t x, y, z;
    bool operator==(const Key&) const = default;
};

std::uint64_t key_bits(double v) {
    double r = std::round(v * 1e4) + 0.0;
    if (std::isnan(r)) r = NaN;
    return std::bit_cast<std::uint64_t>(r);
}

struct KeyHash {
    std::size_t operator()(const Key& k) const {
        std::uint64_t h = k.x * 0x9E3779B97F4A7C15ULL;
        h ^= (k.y + 0x7F4A7C159E3779B9ULL + (h << 6) + (h >> 2)) * 0xC2B2AE3D27D4EB4FULL;
        h ^= (k.z + 0x165667B19E3779F9ULL + (h << 6) + (h >> 2)) * 0x94D049BB133111EBULL;
        return static_cast<std::size_t>(h ^ (h >> 31));
    }
};

}  // namespace

const Weld& Mesh::weld() const {
    std::call_once(welded_, [&] {
        Weld& w = weld_;
        const std::size_t corners = count * 3;
        w.vertex.resize(corners);
        std::unordered_map<Key, std::int32_t, KeyHash> ids;
        ids.reserve(corners);
        for (std::size_t c = 0; c < corners; ++c) {
            const Key k{key_bits(tris[c * 3]), key_bits(tris[c * 3 + 1]), key_bits(tris[c * 3 + 2])};
            const auto [it, added] = ids.try_emplace(k, static_cast<std::int32_t>(ids.size()));
            w.vertex[c] = it->second;
        }
        w.vertices = static_cast<std::int32_t>(ids.size());
        const auto vertices = static_cast<std::uint64_t>(w.vertices);
        std::unordered_map<std::uint64_t, std::int32_t> edges;
        edges.reserve(corners);
        w.edge.resize(corners);
        std::vector<std::int32_t> sizes;
        for (std::size_t t = 0; t < count; ++t) {
            for (int k = 0; k < 3; ++k) {
                const auto a = static_cast<std::uint64_t>(w.vertex[t * 3 + k]), b = static_cast<std::uint64_t>(w.vertex[t * 3 + (k + 1) % 3]);
                const std::uint64_t e = a < b ? a * vertices + b : b * vertices + a;
                const auto [it, added] = edges.try_emplace(e, static_cast<std::int32_t>(sizes.size()));
                if (added) sizes.push_back(0);
                ++sizes[static_cast<std::size_t>(it->second)];
                w.edge[t * 3 + k] = it->second;
            }
        }
        w.start.assign(sizes.size() + 1, 0);
        for (std::size_t e = 0; e < sizes.size(); ++e) w.start[e + 1] = w.start[e] + sizes[e];
        w.corners.resize(corners);
        std::vector<std::int32_t> fill(w.start.begin(), w.start.end() - 1);
        for (std::size_t c = 0; c < corners; ++c) w.corners[static_cast<std::size_t>(fill[static_cast<std::size_t>(w.edge[c])]++)] = static_cast<std::int32_t>(c);
    });
    return weld_;
}

namespace {

/// Which way a volume is wound: 1, -1, or 0 for none (and NaN).
int sign(double v) { return (v > 0) - (v < 0); }

/// A closed hollow's inner shell, wound the other way, joined to the smallest body whose box holds it.
void merge_cavities(const Mesh& m, UnionFind& uf) {
    struct Group {
        std::int32_t root;
        double volume = 0;
        Vec3 min = lowest(), max = highest();
    };
    std::vector<Group> groups;
    std::unordered_map<std::int32_t, std::size_t> at;
    double total = 0;
    for (std::size_t t = 0; t < m.count; ++t) {
        const std::int32_t r = uf.find(static_cast<std::int32_t>(t));
        auto [it, added] = at.try_emplace(r, groups.size());
        if (added) groups.push_back({r});
        Group& g = groups[it->second];
        const double v = tet_volume(m.tris.data(), t);
        g.volume += v;
        total += v;
        grow_box(g.min, g.max, m.tris.data(), t);
    }
    if (groups.size() < 2 || total == 0) return;
    std::vector<const Group*> solid;
    for (const Group& g : groups)
        if (sign(g.volume) == sign(total)) solid.push_back(&g);
    const auto size = [](const Group& g) { return (g.max[0] - g.min[0]) * (g.max[1] - g.min[1]) * (g.max[2] - g.min[2]); };
    for (const Group& g : groups) {
        if (sign(g.volume) != -sign(total)) continue;
        std::vector<const Group*> hosts;
        for (const Group* h : solid) {
            bool holds = true;
            for (int i = 0; i < 3; ++i) holds = holds && h->min[i] <= g.min[i] && h->max[i] >= g.max[i];
            if (holds) hosts.push_back(h);
        }
        std::stable_sort(hosts.begin(), hosts.end(), [&](const Group* a, const Group* b) { return less_double(size(*a), size(*b)); });
        if (!hosts.empty()) uf.unite(g.root, hosts[0]->root);
    }
}

}  // namespace

const Bodies& Mesh::bodies() const {
    std::call_once(bodied_, [&] {
        const Weld& w = weld();
        UnionFind uf(count);
        std::vector<std::int32_t> seen(static_cast<std::size_t>(w.vertices), -1);
        for (std::size_t t = 0; t < count; ++t) {
            for (int k = 0; k < 3; ++k) {
                const std::int32_t v = w.vertex[t * 3 + k];
                if (seen[static_cast<std::size_t>(v)] < 0) seen[static_cast<std::size_t>(v)] = static_cast<std::int32_t>(t);
                else uf.unite(seen[static_cast<std::size_t>(v)], static_cast<std::int32_t>(t));
            }
        }
        merge_cavities(*this, uf);
        bodies_.body.resize(count);
        std::unordered_map<std::int32_t, std::int32_t> ids;
        for (std::size_t t = 0; t < count; ++t) {
            const auto [it, added] = ids.try_emplace(uf.find(static_cast<std::int32_t>(t)), static_cast<std::int32_t>(ids.size()));
            bodies_.body[t] = it->second;
        }
        bodies_.count = static_cast<std::int32_t>(ids.size());
    });
    return bodies_;
}

Bodies bodies_by(const Mesh& m, const std::function<std::int64_t(std::size_t t, std::int32_t vertex)>& key) {
    const Weld& w = m.weld();
    UnionFind uf(m.count);
    std::unordered_map<std::int64_t, std::int32_t> seen;
    for (std::size_t t = 0; t < m.count; ++t)
        for (int k = 0; k < 3; ++k) {
            const auto [it, fresh] = seen.try_emplace(key(t, w.vertex[t * 3 + static_cast<std::size_t>(k)]), static_cast<std::int32_t>(t));
            if (!fresh) uf.unite(it->second, static_cast<std::int32_t>(t));
        }
    merge_cavities(m, uf);
    Bodies out;
    out.body.resize(m.count);
    std::unordered_map<std::int32_t, std::int32_t> ids;
    for (std::size_t t = 0; t < m.count; ++t) out.body[t] = ids.try_emplace(uf.find(static_cast<std::int32_t>(t)), static_cast<std::int32_t>(ids.size())).first->second;
    out.count = static_cast<std::int32_t>(ids.size());
    return out;
}

Color dominant_color(const Mesh& m) {
    std::vector<std::pair<Color, double>> area;
    for (std::size_t t = 0; t < m.count; ++t) {
        const Color c = m.colors[t];
        const double a = tri_area(m.tris.data(), t);
        auto it = std::find_if(area.begin(), area.end(), [&](const auto& x) { return x.first == c; });
        if (it == area.end()) area.emplace_back(c, 0 + a);
        else it->second = it->second + a;
    }
    Color best = 0;
    double most = -1;
    for (const auto& [c, a] : area)
        if (a > most) {
            best = c;
            most = a;
        }
    return best;
}

namespace {

/// A look as the objects' head gives it, its text as a job's look (`sent`) is written.
std::shared_ptr<const Look> look_of(const rapidjson::Value& v) {
    auto look = std::make_shared<Look>();
    if (v.HasMember("alpha") && v["alpha"].IsNumber()) look->alpha = v["alpha"].GetDouble();
    if (v.HasMember("finish") && v["finish"].IsString()) look->finish = std::string(v["finish"].GetString(), v["finish"].GetStringLength());
    look->json = json_of(v).text();
    return look;
}

/// A solid's exact measures as the objects' head gives them; none where one is missing or not a finite number, or its box is turned inside out.
std::optional<Exact> exact_read(const rapidjson::Value& h) {
    if (!h.HasMember("exact") || !h["exact"].IsObject()) return std::nullopt;
    const rapidjson::Value& e = h["exact"];
    const auto number = [](const rapidjson::Value& v, double& out) { return v.IsNumber() && std::isfinite(out = v.GetDouble()); };
    const auto point = [&](const char* key, Vec3& out) {
        if (!e.HasMember(key) || !e[key].IsArray() || e[key].Size() != 3) return false;
        for (rapidjson::SizeType k = 0; k < 3; ++k)
            if (!number(e[key][k], out[k])) return false;
        return true;
    };
    Exact out{};
    if (!e.HasMember("volume") || !number(e["volume"], out.volume) || out.volume < 0 || !point("center", out.center) || !point("min", out.min) || !point("max", out.max)) return std::nullopt;
    for (int k = 0; k < 3; ++k)
        if (out.min[k] > out.max[k]) return std::nullopt;
    return out;
}

/// A triangle's color as a 3MF's material table gives it back, written with its alpha after it: none for none and for the bare gray, else lower case.
Color color_read(const rapidjson::Value* c) {
    if (!c || !c->IsString()) return 0;
    const std::string hex(c->GetString(), c->GetStringLength());
    if (hex == BARE_HEX) return 0;
    const auto read = color_hex(hex + "ff", true);
    return read ? color_of(*read) : 0;
}

/// Each of `faces` faces' letters as a head lists them (each Text's faces under its size and line), null for a face none lists; a face past `faces` is left out.
std::vector<std::shared_ptr<const Letters>> letters_read(const rapidjson::Value& listed, std::size_t faces) {
    std::vector<std::shared_ptr<const Letters>> out(faces);
    for (const auto& l : listed.GetArray()) {
        if (!l.IsObject() || !l.HasMember("size") || !l["size"].IsNumber() || !l.HasMember("faces") || !l["faces"].IsArray()) continue;
        auto letters = std::make_shared<Letters>();
        letters->size = l["size"].GetDouble();
        if (l.HasMember("line") && l["line"].IsInt()) letters->line = l["line"].GetInt();
        if (l.HasMember("file") && l["file"].IsString()) letters->file = std::string(l["file"].GetString(), l["file"].GetStringLength());
        for (const auto& f : l["faces"].GetArray())
            if (f.IsUint() && f.GetUint() < faces) out[f.GetUint()] = letters;
    }
    return out;
}

/// A name an XML attribute keeps as it is: printable, with no whitespace but the space, nor half of a surrogate pair.
bool kept_as_is(std::string_view name) {
    const auto cps = code_points(name);
    if (!cps) return false;
    for (const std::uint32_t c : *cps)
        if (!((c >= 0x20 && c <= 0x7E) || (c >= 0xA0 && c <= 0xD7FF) || (c >= 0xE000 && c <= 0xFFFD))) return false;
    return true;
}

/// A name as the 3MF it was written in gave it back: its line ends and whitespace each a space, as XML reads an attribute; none where XML refuses a character of it.
std::optional<std::string> as_attribute(std::string_view name) {
    const auto cps = code_points(name);
    if (!cps) return std::nullopt;
    for (const std::uint32_t c : *cps)
        if (!(c == 0x9 || c == 0xA || c == 0xD || (c >= 0x20 && c <= 0xD7FF) || (c >= 0xE000 && c <= 0xFFFD) || (c >= 0x10000 && c <= 0x10FFFF))) return std::nullopt;
    std::string out;
    for (std::size_t i = 0; i < name.size(); ++i) {
        const char c = name[i];
        if (c == '\r' && i + 1 < name.size() && name[i + 1] == '\n') {
            out += ' ';
            ++i;
        } else if (c == '\t' || c == '\n' || c == '\r') {
            out += ' ';
        } else {
            out += c;
        }
    }
    return out;
}

std::uint32_t u32(std::span<const std::uint8_t> b, std::size_t at) {
    std::uint32_t v;
    std::memcpy(&v, b.data() + at, 4);
    return v;
}

}  // namespace

namespace {

/**
 * A build's objects' bytes read, as they were written or, `as_read`, as the
 * 3MF they were written as reads them back; none where they are not a
 * build's objects. They are what a run wrote, or kept, so whatever its
 * program left there: every head is checked to be what the host writes
 * before a member of it is read (rapidjson's accessors, their asserts off,
 * read a number's bits as an object's members, which ended the engine), and
 * every size against the bytes before it is multiplied.
 */
std::optional<std::vector<std::pair<std::string, MeshP>>> parsed(std::span<const std::uint8_t> bytes, bool as_read) {
    if (bytes.size() < 12 || std::memcmp(bytes.data(), "VXOB", 4) != 0) return std::nullopt;
    if (u32(bytes, 4) != 1) return std::nullopt;
    const std::uint32_t length = u32(bytes, 8);
    if (12 + static_cast<std::size_t>(length) > bytes.size()) return std::nullopt;
    rapidjson::Document head;
    // Not by recursion: a head nested a million deep ended the engine.
    head.Parse<rapidjson::kParseFullPrecisionFlag | rapidjson::kParseIterativeFlag>(reinterpret_cast<const char*>(bytes.data()) + 12, length);
    if (head.HasParseError() || !head.IsObject() || !head.HasMember("objects") || !head["objects"].IsArray()) return std::nullopt;
    const auto& heads = head["objects"].GetArray();
    for (const auto& h : heads)
        if (!h.IsObject() || !h.HasMember("name") || !h["name"].IsString() || !h.HasMember("count") || !h["count"].IsUint64() || !h.HasMember("vertices") || !h["vertices"].IsUint64()) return std::nullopt;
    // Where a name would not come back from the 3MF as it is, every name comes back as XML read it, or the file reads as nothing.
    bool as_is = true;
    for (const auto& h : heads) as_is = as_is && kept_as_is(std::string_view(h["name"].GetString(), h["name"].GetStringLength()));
    std::vector<std::pair<std::string, MeshP>> out;
    std::size_t at = 12 + length;
    for (const auto& h : heads) {
        const std::uint64_t count = h["count"].GetUint64(), vertices = h["vertices"].GetUint64();
        // A vertex is 12 bytes and a triangle 16 (its corners and its face): no more of either than the bytes left hold.
        const std::size_t left = bytes.size() - at;
        if (vertices > left / 12 || count > left / 16 || (vertices * 3 + count * 4) * 4 > left) return std::nullopt;
        std::vector<float> points(vertices * 3);
        std::memcpy(points.data(), bytes.data() + at, points.size() * 4);
        std::vector<std::uint32_t> corners(count * 3);
        std::memcpy(corners.data(), bytes.data() + at + vertices * 12, corners.size() * 4);
        std::vector<std::int32_t> faces(count);
        std::memcpy(faces.data(), bytes.data() + at + vertices * 12 + count * 12, faces.size() * 4);
        at += (vertices * 3 + count * 4) * 4;
        MeshData m;
        m.count = count;
        m.tris.resize(count * 9);
        for (std::size_t c = 0; c < count * 3; ++c) {
            if (static_cast<std::uint64_t>(corners[c]) >= vertices) return std::nullopt;
            for (int k = 0; k < 3; ++k) {
                const double v = points[static_cast<std::size_t>(corners[c]) * 3 + static_cast<std::size_t>(k)];
                // -0 read back as 0.
                m.tris[c * 3 + static_cast<std::size_t>(k)] = as_read ? v + 0.0 : v;
            }
        }
        const rapidjson::Value* color = h.HasMember("color") ? &h["color"] : nullptr;
        m.colors.assign(count, as_read ? color_read(color) : color && color->IsString() ? color_of(std::string_view(color->GetString(), color->GetStringLength())) : 0);
        // Clamp raw face IDs against the triangle/surface count so crafted VXOB face numbers (e.g. INT32_MAX) cannot overflow concat or OOM metadata tables.
        const std::size_t surface_count = h.HasMember("surfaces") && h["surfaces"].IsArray() ? h["surfaces"].Size() : 0;
        const std::int64_t face_cap = std::min<std::int64_t>(static_cast<std::int64_t>(std::max<std::uint64_t>(count, surface_count)), static_cast<std::int64_t>(MOST_READ_TRIANGLES));
        std::int64_t most = 0;
        for (std::int32_t& f : faces) {
            if (f >= 0) most = std::max<std::int64_t>(most, std::int64_t(f) + 1);
            if (f < 0 || f >= face_cap) f = -1;
        }
        most = std::min<std::int64_t>(most, static_cast<std::int64_t>(count));
        if (count || !as_read) {
            if (h.HasMember("surfaces") && h["surfaces"].IsArray()) {
                std::vector<std::shared_ptr<const std::string>> surfaces;
                for (const auto& s : h["surfaces"].GetArray()) surfaces.push_back(s.IsNull() ? nullptr : std::make_shared<const std::string>(json_of(s).text()));
                m.surfaces = std::move(surfaces);
            }
            if (h.HasMember("look") && h["look"].IsObject() && (most > 0 || !as_read)) m.looks = std::vector<std::shared_ptr<const Look>>(static_cast<std::size_t>(most), look_of(h["look"]));
            if (h.HasMember("material") && h["material"].IsString() && (most > 0 || !as_read)) m.materials = std::vector<std::shared_ptr<const std::string>>(static_cast<std::size_t>(most), std::make_shared<const std::string>(h["material"].GetString(), h["material"].GetStringLength()));
            if (h.HasMember("letters") && h["letters"].IsArray() && most > 0) m.letters = letters_read(h["letters"], static_cast<std::size_t>(most));
            m.faces = std::move(faces);
        }
        std::string name(h["name"].GetString(), h["name"].GetStringLength());
        if (as_read && !as_is) {
            auto read = as_attribute(name);
            if (!read) return std::nullopt;
            name = std::move(*read);
        }
        if (as_read && !name.empty()) m.name = name;
        m.aside = h.HasMember("aside") && h["aside"].IsTrue();
        out.emplace_back(std::move(name), make(std::move(m), exact_read(h)));
    }
    return out;
}

}  // namespace

std::vector<MeshP> objects_of(std::span<const std::uint8_t> bytes) {
    std::vector<MeshP> out;
    if (auto read = parsed(bytes, true))
        for (auto& [_, mesh] : *read) out.push_back(std::move(mesh));
    return out;
}

std::optional<std::vector<std::pair<std::string, MeshP>>> read_objects(std::span<const std::uint8_t> bytes) { return parsed(bytes, false); }

namespace {

/// A typed array's numbers, each read as its type has it.
template <typename T>
std::vector<T> numbers(const cadeng::Value& v) {
    const auto b = v.bytes();
    std::vector<T> out(b.size() / sizeof(T));
    std::memcpy(out.data(), b.data(), out.size() * sizeof(T));
    return out;
}

/// A mesh as a job of the box sent it (ParsedMesh).
MeshP sent(const cadeng::Value& v) {
    MeshData m;
    const double raw_count = v["count"].number();
    const auto corners = numbers<float>(v["tris"]);
    const std::size_t max_tris = corners.size() / 9;
    if (!std::isfinite(raw_count) || raw_count < 0.0 || raw_count != std::floor(raw_count) || raw_count > static_cast<double>(max_tris)) {
        throw std::runtime_error("a mesh has fewer corners than its triangles");
    }
    m.count = static_cast<std::size_t>(raw_count);
    m.tris.assign(corners.begin(), corners.begin() + static_cast<std::ptrdiff_t>(m.count * 9));
    m.colors.resize(m.count, 0);
    const cadeng::Value palette = v["palette"];
    const cadeng::Value color_idx = v["colorIdx"];
    if (palette.is_array() && color_idx.is_bytes()) {
        std::vector<Color> lut(palette.size(), 0);
        for (std::size_t i = 0; i < palette.size(); ++i)
            if (palette[i].is_string()) lut[i] = color_of(palette[i].string());
        const auto idx = numbers<std::uint16_t>(color_idx);
        for (std::size_t t = 0; t < m.count && t < idx.size(); ++t) {
            const std::uint16_t k = idx[t];
            if (k > 0 && k <= lut.size()) m.colors[t] = lut[k - 1];
        }
    } else if (const cadeng::Value colors = v["colors"]; colors.is_array()) {
        for (std::size_t t = 0; t < m.count && t < colors.size(); ++t)
            if (colors[t].is_string()) m.colors[t] = color_of(colors[t].string());
    }
    if (v["faces"].is_bytes()) {
        auto faces = numbers<std::int32_t>(v["faces"]);
        if (faces.size() < m.count) throw std::runtime_error("a mesh has fewer face ids than its triangles");
        faces.resize(m.count);
        const std::size_t surface_count = v["surfaces"].is_array() ? v["surfaces"].size() : 0;
        const std::int64_t face_cap = std::min<std::int64_t>(static_cast<std::int64_t>(std::max<std::size_t>(m.count, surface_count)), static_cast<std::int64_t>(MOST_READ_TRIANGLES));
        for (std::int32_t& f : faces)
            if (f < 0 || f >= face_cap) f = -1;
        m.faces = std::move(faces);
    }
    if (v["surfaces"].is_array()) {
        std::vector<std::shared_ptr<const std::string>> surfaces;
        for (std::size_t i = 0; i < v["surfaces"].size(); ++i) {
            const cadeng::Value s = v["surfaces"][i];
            if (s.is_null()) {
                surfaces.push_back(nullptr);
            } else {
                surfaces.push_back(std::make_shared<const std::string>(Json::of(s).text()));
            }
        }
        m.surfaces = std::move(surfaces);
    }
    if (v["looks"].is_array()) {
        std::vector<std::shared_ptr<const Look>> looks;
        for (std::size_t i = 0; i < v["looks"].size(); ++i) {
            const cadeng::Value l = v["looks"][i];
            if (!l.is_object()) {
                looks.push_back(nullptr);
                continue;
            }
            auto look = std::make_shared<Look>();
            if (l["alpha"].is_number()) look->alpha = l["alpha"].number();
            if (l["finish"].is_string()) look->finish = std::string(l["finish"].string());
            look->json = Json::of(l).text();
            looks.push_back(std::move(look));
        }
        m.looks = std::move(looks);
    }
    if (v["materials"].is_array()) {
        std::vector<std::shared_ptr<const std::string>> materials;
        for (std::size_t i = 0; i < v["materials"].size(); ++i) materials.push_back(v["materials"][i].is_string() ? std::make_shared<const std::string>(v["materials"][i].string()) : nullptr);
        m.materials = std::move(materials);
    }
    if (v["name"].is_string()) m.name = std::string(v["name"].string());
    m.aside = v["aside"].is_bool() && v["aside"].boolean();
    return make(std::move(m));
}

/// A mesh moved by a 3×4 matrix, row by row: its triangles moved, all else as it is but its faces' surfaces, which stay where they were and so are left out, as its exact measures are (Mesh::exact).
MeshP placed(const MeshP& m, const std::array<double, 12>& M) {
    MeshData d = *m;
    d.surfaces.reset();
    for (std::size_t v = 0; v < m->count * 3; ++v) {
        const double x = m->tris[v * 3], y = m->tris[v * 3 + 1], z = m->tris[v * 3 + 2];
        for (int r = 0; r < 3; ++r) d.tris[v * 3 + static_cast<std::size_t>(r)] = f32(M[r * 4] * x + M[r * 4 + 1] * y + M[r * 4 + 2] * z + M[r * 4 + 3]);
    }
    return make(std::move(d));
}

}  // namespace

const std::vector<MeshP>& Reader::objects(std::string_view key) {
    const auto found = read_.find(std::string(key));
    if (found != read_.end()) return found->second;
    return read_.emplace(std::string(key), objects_of(job_.held(key))).first->second;
}

MeshP Reader::mesh(const cadeng::Value& v) { return mesh_at(v, 0); }

MeshP Reader::mesh_at(const cadeng::Value& v, int depth) {
    if (depth > 64) throw std::runtime_error("a mesh reference is nested too deeply");
    if (!v.is_object()) throw std::runtime_error("a mesh is neither a mesh nor a name of one");
    if (!v["held"].is_string()) return sent(v);
    const std::string_view held = v["held"].string();
    if (held == "joined") {
        const cadeng::Value of = v["of"];
        if (!of.size()) return empty();
        std::vector<MeshP> each;
        for (std::size_t i = 0; i < of.size(); ++i) each.push_back(mesh_at(of[i], depth + 1));
        return concat(each);
    }
    if (held == "placed") {
        std::array<double, 12> M{};
        for (std::size_t i = 0; i < 12; ++i) M[i] = v["matrix"][i].number();
        return placed(mesh_at(v["of"], depth + 1), M);
    }
    if (held != "output") throw std::runtime_error("a mesh's name is of nothing CAD reads: " + std::string(held));
    const auto& all = objects(v["key"].string());
    if (v["object"].is_number()) {
        const double i = v["object"].number();
        return std::isfinite(i) && i >= 0.0 && i == std::floor(i) && i < static_cast<double>(all.size()) ? all[static_cast<std::size_t>(i)] : empty();
    }
    std::vector<MeshP> built;
    for (const MeshP& o : all)
        if (!o->aside) built.push_back(o);
    return built.empty() ? empty() : concat(built);
}

MeshP Reader::mesh_or_null(const cadeng::Value& v) { return v.is_null() ? nullptr : mesh(v); }

std::vector<MeshP> Reader::meshes(const cadeng::Value& v) {
    if (v.is_array()) {
        std::vector<MeshP> out;
        for (std::size_t i = 0; i < v.size(); ++i) out.push_back(mesh(v[i]));
        return out;
    }
    if (!v.is_object() || !v["held"].is_string() || v["held"].string() != "objects") throw std::runtime_error("meshes are neither meshes nor a name of a build's objects");
    const auto& all = objects(v["key"].string());
    if (v["all"].is_bool() && v["all"].boolean()) return all;
    std::vector<MeshP> built;
    for (const MeshP& o : all)
        if (!o->aside) built.push_back(o);
    return built;
}

std::shared_ptr<const Look> look_of(const Mesh& m) {
    if (m.looks)
        for (const auto& l : *m.looks)
            if (l) return l;
    return nullptr;
}

std::vector<std::uint8_t> binary_stl(const Mesh& mesh, std::string_view header) {
    std::vector<std::uint8_t> out(84 + mesh.count * 50, 0);
    // TextEncoder.encodeInto: as much of the header as fits in 80 bytes, whole characters only.
    std::size_t n = 0;
    for (std::size_t i = 0; i < header.size();) {
        const std::size_t len = utf8_next(header, i).bytes;
        if (n + len > 80) break;
        std::memcpy(out.data() + n, header.data() + i, len);
        n += len;
        i += len;
    }
    const auto count = static_cast<std::uint32_t>(mesh.count);
    std::memcpy(out.data() + 80, &count, 4);
    double normal[3];
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const std::size_t at = 84 + t * 50;
        tri_normal(mesh.tris.data(), t, normal);
        for (int k = 0; k < 3; ++k) {
            const float f = static_cast<float>(normal[k]);
            std::memcpy(out.data() + at + k * 4, &f, 4);
        }
        for (int k = 0; k < 9; ++k) {
            const float f = static_cast<float>(mesh.tris[t * 9 + k]);
            std::memcpy(out.data() + at + 12 + k * 4, &f, 4);
        }
    }
    return out;
}

namespace {

/// The corners of a mesh's triangles as a job sends them: float32s, nine a triangle.
Out corners_out(const Mesh& m) {
    Bytes b;
    b.data.resize(m.count * 9 * 4);
    for (std::size_t i = 0; i < m.count * 9; ++i) {
        const float f = static_cast<float>(m.tris[i]);
        std::memcpy(b.data.data() + i * 4, &f, 4);
    }
    return b;
}

}  // namespace

Out mesh_out(const Mesh& mesh) {
    Out::Object o{{"tris", corners_out(mesh)}, {"count", static_cast<double>(mesh.count)}};
    std::vector<Color> colors;
    std::unordered_map<Color, std::uint16_t> index;
    std::vector<std::uint16_t> color_idx;
    for (std::size_t t = 0; t < mesh.count; ++t) {
        const Color c = mesh.colors[t];
        if (!c) continue;
        if (color_idx.empty()) color_idx.assign(mesh.count, 0);
        auto [it, added] = index.try_emplace(c, static_cast<std::uint16_t>(colors.size() + 1));
        if (added) {
            if (colors.size() >= 65535) throw std::runtime_error("a mesh has more than 65535 distinct colors");
            colors.push_back(c);
        }
        color_idx[t] = it->second;
    }
    if (!colors.empty()) {
        Out::Array palette;
        palette.reserve(colors.size());
        for (const Color c : colors) palette.emplace_back(hex_of(c));
        Bytes idx;
        idx.data.resize(color_idx.size() * sizeof(std::uint16_t));
        std::memcpy(idx.data.data(), color_idx.data(), idx.data.size());
        o.emplace_back("palette", std::move(palette));
        o.emplace_back("colorIdx", std::move(idx));
    }
    if (mesh.faces) {
        Bytes b;
        b.data.resize(mesh.faces->size() * 4);
        std::memcpy(b.data.data(), mesh.faces->data(), b.data.size());
        o.emplace_back("faces", std::move(b));
    }
    return o;
}

}  // namespace cadeng
