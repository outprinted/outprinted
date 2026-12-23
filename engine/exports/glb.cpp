// A part as a GLB (glb.hpp): its JSON (core/json.hpp), its buffers float32
// and uint32.
#include "glb.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <map>
#include <numbers>
#include <string_view>
#include <unordered_map>

#include "core/json.hpp"
#include "core/text.hpp"

namespace exports {

namespace {

/// A normal's component as its vertex is told apart by: to four places, every NaN one.
std::int64_t fixed4(double x) {
    if (std::isnan(x)) return std::numeric_limits<std::int64_t>::min();
    return std::llround(x * 1e4);
}

/// A corner's vertex: its point and its normal to four places.
struct Shading {
    std::int32_t point;
    std::int64_t x, y, z;
    bool operator==(const Shading&) const = default;
};
struct ShadingHash {
    std::size_t operator()(const Shading& k) const {
        std::uint64_t h = static_cast<std::uint64_t>(k.point) * 0x9E3779B97F4A7C15ULL;
        for (const std::int64_t v : {k.x, k.y, k.z}) h = (h ^ (h >> 29) ^ static_cast<std::uint64_t>(v)) * 0xBF58476D1CE4E5B9ULL;
        return static_cast<std::size_t>(h ^ (h >> 32));
    }
};

using namespace cadeng;

/// cos 30°: two faces of no solid's bending less are shaded as one.
const double SMOOTH_COS = std::cos(30 * std::numbers::pi / 180);
constexpr double FLOAT = 5126, UNSIGNED_INT = 5125, ARRAY_BUFFER = 34962, ELEMENT_ARRAY_BUFFER = 34963;
/// 1/√2.
const double SQRT1_2 = std::numbers::sqrt2 / 2;

const Finish& finish_of(const std::map<std::string, Finish>& finishes, const std::string& name) {
    const auto it = finishes.find(name);
    if (it == finishes.end()) throw std::runtime_error("no finish " + name);
    return it->second;
}

/// The binary chunk as it grows, each part starting on four bytes.
struct Binary {
    std::vector<std::uint8_t> bytes;
    std::size_t append(const void* data, std::size_t n) {
        const std::size_t at = bytes.size();
        const auto* p = static_cast<const std::uint8_t*>(data);
        bytes.insert(bytes.end(), p, p + n);
        bytes.resize(bytes.size() + (4 - bytes.size() % 4) % 4, 0);
        return at;
    }
};

/// Each corner's normal: the area-weighted normals of the triangles at its point it is shaded with.
std::vector<double> corner_normals(const Mesh& mesh) {
    const std::size_t count = mesh.count;
    std::vector<double> normals(count * 3), areas(count);
    for (std::size_t t = 0; t < count; ++t) areas[t] = tri_normal(mesh.tris.data(), t, normals.data() + t * 3);
    const Weld& w = mesh.weld();
    const auto vertices = static_cast<std::size_t>(w.vertices);
    std::vector<std::int32_t> starts(vertices + 1, 0);
    for (std::size_t c = 0; c < count * 3; ++c) ++starts[static_cast<std::size_t>(w.vertex[c]) + 1];
    for (std::size_t p = 0; p < vertices; ++p) starts[p + 1] += starts[p];
    std::vector<std::int32_t> at(starts.begin(), starts.begin() + static_cast<std::ptrdiff_t>(vertices)), star(count * 3);
    for (std::size_t c = 0; c < count * 3; ++c) star[static_cast<std::size_t>(at[static_cast<std::size_t>(w.vertex[c])]++)] = static_cast<std::int32_t>(c / 3);
    std::vector<double> out(count * 9);
    for (std::size_t c = 0; c < count * 3; ++c) {
        const std::size_t t = c / 3, p = static_cast<std::size_t>(w.vertex[c]);
        double x = 0, y = 0, z = 0;
        for (auto s = static_cast<std::size_t>(starts[p]); s < static_cast<std::size_t>(starts[p + 1]); ++s) {
            const auto u = static_cast<std::size_t>(star[s]);
            const bool alike = mesh.faces && (*mesh.faces)[t] >= 0 ? (*mesh.faces)[u] == (*mesh.faces)[t] : normals[t * 3] * normals[u * 3] + normals[t * 3 + 1] * normals[u * 3 + 1] + normals[t * 3 + 2] * normals[u * 3 + 2] >= SMOOTH_COS;
            if (!alike) continue;
            x += normals[u * 3] * areas[u];
            y += normals[u * 3 + 1] * areas[u];
            z += normals[u * 3 + 2] * areas[u];
        }
        double l = std::hypot(x, y, z);
        if (l == 0 || std::isnan(l)) l = 1;
        out[c * 3] = x / l, out[c * 3 + 1] = y / l, out[c * 3 + 2] = z / l;
    }
    return out;
}

/// A rigid move's turn as a unit quaternion, x, y, z, w.
std::array<double, 4> quaternion_of(const std::array<double, 12>& m) {
    const double a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
    const double trace = a + e + i;
    if (trace > 0) {
        const double s = 0.5 / std::sqrt(trace + 1);
        return {(h - f) * s, (c - g) * s, (d - b) * s, 0.25 / s};
    }
    if (a > e && a > i) {
        const double s = 2 * std::sqrt(1 + a - e - i);
        return {0.25 * s, (b + d) / s, (c + g) / s, (h - f) / s};
    }
    if (e > i) {
        const double s = 2 * std::sqrt(1 + e - a - i);
        return {(b + d) / s, 0.25 * s, (f + h) / s, (c - g) / s};
    }
    const double s = 2 * std::sqrt(1 + i - a - e);
    return {(c + g) / s, (f + h) / s, 0.25 * s, (d - b) / s};
}

template <class T>
std::vector<T> as(const std::vector<double>& v) {
    return std::vector<T>(v.begin(), v.end());
}

}  // namespace

std::vector<std::uint8_t> write_glb(const std::vector<GlbPiece>& pieces, const std::string& name, const std::string& application, const std::vector<Animation>& animations, const std::map<std::string, Finish>& finishes) {
    Binary bin;
    Json::Array accessors, views;
    const auto accessor = [&](const void* data, std::size_t bytes, std::optional<double> target, Json::Object a) {
        Json::Object view{{"buffer", 0}, {"byteOffset", static_cast<double>(bin.append(data, bytes))}, {"byteLength", static_cast<double>(bytes)}};
        if (target) view.emplace_back("target", *target);
        views.emplace_back(std::move(view));
        a.insert(a.begin(), {"bufferView", static_cast<double>(views.size() - 1)});
        accessors.emplace_back(std::move(a));
        return static_cast<double>(accessors.size() - 1);
    };
    Json::Array materials;
    std::map<std::string, double> material_of;
    bool clearcoat = false;
    const auto material = [&](Color color, const Look* look) {
        const std::string hex = color ? hex_of(color) : "null";
        const double alpha = look && look->alpha ? *look->alpha : 1;
        const std::string finish = look && look->finish ? *look->finish : "";
        const std::string key = hex + "|" + number_text(alpha) + "|" + finish;
        if (const auto it = material_of.find(key); it != material_of.end()) return it->second;
        const Finish& f = finish_of(finishes, finish.empty() ? "satin" : finish);
        if (f.clearcoat && *f.clearcoat) clearcoat = true;
        std::string label = finish;
        if (color) label += (label.empty() ? "" : " ") + hex_of(color);
        const Vec3 linear = linear_of(color ? std::string_view(hex_of(color)) : BARE_HEX);
        Json::Object m{{"name", label.empty() ? "bare" : label}, {"pbrMetallicRoughness", Json::Object{{"baseColorFactor", Json::Array{linear[0], linear[1], linear[2], alpha}}, {"metallicFactor", f.metalness}, {"roughnessFactor", f.roughness}}}};
        if (alpha < 1) m.emplace_back("alphaMode", "BLEND");
        if (f.clearcoat && *f.clearcoat) m.emplace_back("extensions", Json::Object{{"KHR_materials_clearcoat", Json::Object{{"clearcoatFactor", *f.clearcoat}, {"clearcoatRoughnessFactor", f.clearcoat_roughness.value_or(0)}}}});
        materials.emplace_back(std::move(m));
        return material_of[key] = static_cast<double>(materials.size() - 1);
    };

    Json::Array meshes;
    for (const GlbPiece& item : pieces) {
        const std::string& piece = item.name;
        const MeshP& mesh = item.mesh;
        const std::vector<double> normals = corner_normals(*mesh);
        const auto& point = mesh->weld().vertex;
        struct Run {
            Color color;
            const Look* look;
            std::vector<std::size_t> triangles;
        };
        struct RunKey {
            Color color;
            bool has_look;
            std::string_view look;
            bool operator==(const RunKey&) const = default;
        };
        struct RunKeyHash {
            std::size_t operator()(const RunKey& k) const {
                std::size_t h = std::hash<Color>{}(k.color) * 0x9E3779B97F4A7C15ULL;
                h ^= std::hash<bool>{}(k.has_look) + 0x9E3779B9 + (h << 6) + (h >> 2);
                h ^= std::hash<std::string_view>{}(k.look) + 0x9E3779B9 + (h << 6) + (h >> 2);
                return h;
            }
        };
        struct PtrKey {
            Color color;
            const Look* look;
            bool operator==(const PtrKey&) const = default;
        };
        struct PtrKeyHash {
            std::size_t operator()(const PtrKey& k) const {
                return std::hash<Color>{}(k.color) ^ (std::hash<const Look*>{}(k.look) * 0x9E3779B97F4A7C15ULL);
            }
        };
        std::vector<Run> runs;
        std::unordered_map<RunKey, std::size_t, RunKeyHash> run_of;
        // Memoize (color, Look*) -> run index so shared Look objects skip hashing look->json per triangle.
        std::unordered_map<PtrKey, std::size_t, PtrKeyHash> ptr_run_of;
        for (std::size_t t = 0; t < mesh->count; ++t) {
            const Color color = t < mesh->colors.size() ? mesh->colors[t] : 0;
            const Look* look = nullptr;
            if (mesh->faces && mesh->looks) {
                const std::int32_t f = (*mesh->faces)[t];
                if (f >= 0 && static_cast<std::size_t>(f) < mesh->looks->size()) look = (*mesh->looks)[static_cast<std::size_t>(f)].get();
            }
            const auto [pit, pfresh] = ptr_run_of.try_emplace(PtrKey{color, look}, 0);
            if (pfresh) {
                const RunKey key{color, look != nullptr, look ? std::string_view(look->json) : std::string_view{}};
                const auto [it, fresh] = run_of.try_emplace(key, runs.size());
                if (fresh) runs.push_back({color, look, {}});
                pit->second = it->second;
            }
            runs[pit->second].triangles.push_back(t);
        }
        Json::Array primitives;
        for (const Run& run : runs) {
            std::vector<double> positions, shading;
            std::vector<std::uint32_t> index(run.triangles.size() * 3);
            std::unordered_map<Shading, std::uint32_t, ShadingHash> vertex_of;
            vertex_of.reserve(run.triangles.size() * 2);
            double min[3] = {INF, INF, INF}, max[3] = {-INF, -INF, -INF};
            for (std::size_t i = 0; i < run.triangles.size(); ++i)
                for (std::size_t k = 0; k < 3; ++k) {
                    const std::size_t c = run.triangles[i] * 3 + k;
                    const double* n = normals.data() + c * 3;
                    const auto [it, fresh] = vertex_of.emplace(Shading{point[c], fixed4(n[0]), fixed4(n[1]), fixed4(n[2])}, static_cast<std::uint32_t>(positions.size() / 3));
                    if (fresh)
                        for (std::size_t a = 0; a < 3; ++a) {
                            const double p = mesh->tris[c * 3 + a];
                            positions.push_back(p);
                            shading.push_back(n[a]);
                            min[a] = std::fmin(min[a], p);
                            max[a] = std::fmax(max[a], p);
                        }
                    index[i * 3 + k] = it->second;
                }
            const double count = static_cast<double>(positions.size() / 3);
            const auto p32 = as<float>(positions), n32 = as<float>(shading);
            const double position = accessor(p32.data(), p32.size() * 4, ARRAY_BUFFER, {{"componentType", FLOAT}, {"count", count}, {"type", "VEC3"}, {"min", Json::Array{min[0], min[1], min[2]}}, {"max", Json::Array{max[0], max[1], max[2]}}});
            const double normal = accessor(n32.data(), n32.size() * 4, ARRAY_BUFFER, {{"componentType", FLOAT}, {"count", count}, {"type", "VEC3"}});
            const double indices = accessor(index.data(), index.size() * 4, ELEMENT_ARRAY_BUFFER, {{"componentType", UNSIGNED_INT}, {"count", static_cast<double>(index.size())}, {"type", "SCALAR"}});
            primitives.emplace_back(Json::Object{{"attributes", Json::Object{{"POSITION", position}, {"NORMAL", normal}}}, {"indices", indices}, {"material", material(run.color, run.look)}});
        }
        meshes.emplace_back(Json::Object{{"name", piece}, {"primitives", std::move(primitives)}});
    }

    // The part's node, then its groups and pieces under it, a piece of a group by its path ("lid/plate") under a node of the group's own.
    struct Node {
        std::string name;
        std::optional<double> mesh;
        std::optional<std::vector<double>> children;
        bool hardware = false;
        std::optional<std::array<double, 3>> explode;
    };
    std::vector<Node> nodes{{name, std::nullopt, std::vector<double>{}}};
    std::map<std::string, std::size_t> groups{{"", 0}};
    const auto split = [](const std::string& s) {
        std::vector<std::string> out{""};
        for (const char ch : s)
            if (ch == '/') out.emplace_back();
            else out.back() += ch;
        return out;
    };
    const auto join = [](const std::vector<std::string>& path, std::size_t n) {
        std::string out;
        for (std::size_t k = 0; k < n; ++k) out += (k ? "/" : "") + path[k];
        return out;
    };
    const auto group_of = [&](auto&& self, const std::vector<std::string>& path, std::size_t n) -> std::size_t {
        const std::string key = join(path, n);
        if (const auto it = groups.find(key); it != groups.end()) return it->second;
        nodes.push_back({path[n - 1], std::nullopt, std::vector<double>{}});
        const std::size_t g = nodes.size() - 1;
        const std::size_t parent = self(self, path, n - 1);
        nodes[parent].children->push_back(static_cast<double>(g));
        groups[key] = g;
        return g;
    };
    std::vector<std::size_t> node_of;
    for (std::size_t i = 0; i < pieces.size(); ++i) {
        const auto path = split(pieces[i].name);
        nodes.push_back({path.back(), static_cast<double>(i), std::nullopt, pieces[i].hardware, pieces[i].explode});
        const std::size_t n = nodes.size() - 1;
        const std::size_t parent = group_of(group_of, path, path.size() - 1);
        nodes[parent].children->push_back(static_cast<double>(n));
        node_of.push_back(n);
    }

    Json::Array gltf_animations;
    for (const Animation& a : animations) {
        const auto times32 = as<float>(a.times);
        const double input = accessor(times32.data(), times32.size() * 4, std::nullopt, {{"componentType", FLOAT}, {"count", static_cast<double>(a.times.size())}, {"type", "SCALAR"}, {"min", Json::Array{a.times.empty() ? Json(nullptr) : Json(a.times.front())}}, {"max", Json::Array{a.times.empty() ? Json(nullptr) : Json(a.times.back())}}});
        Json::Array samplers, channels;
        for (std::size_t i = 0; i < pieces.size(); ++i) {
            std::vector<std::optional<std::array<double, 12>>> at;
            bool any = false;
            for (const auto& m : a.moves) {
                at.push_back(i < m.size() ? m[i] : std::nullopt);
                any = any || at.back().has_value();
            }
            if (!any) continue;
            std::vector<float> slides(a.times.size() * 3, 0), turns(a.times.size() * 4, 0);
            std::optional<std::array<double, 4>> before;
            for (std::size_t k = 0; k < at.size(); ++k) {
                const std::array<double, 12> M = at[k] ? *at[k] : std::array<double, 12>{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0};
                if (k * 3 + 2 < slides.size()) slides[k * 3] = static_cast<float>(M[3]), slides[k * 3 + 1] = static_cast<float>(M[7]), slides[k * 3 + 2] = static_cast<float>(M[11]);
                std::array<double, 4> q = quaternion_of(M);
                if (before) {
                    double d = 0;
                    for (int j = 0; j < 4; ++j) d = d + q[static_cast<std::size_t>(j)] * (*before)[static_cast<std::size_t>(j)];
                    if (d < 0)
                        for (double& v : q) v = -v;
                }
                for (int j = 0; j < 4; ++j)
                    if (k * 4 + static_cast<std::size_t>(j) < turns.size()) turns[k * 4 + static_cast<std::size_t>(j)] = static_cast<float>(q[static_cast<std::size_t>(j)]);
                before = q;
            }
            samplers.emplace_back(Json::Object{{"input", input}, {"output", accessor(slides.data(), slides.size() * 4, std::nullopt, {{"componentType", FLOAT}, {"count", static_cast<double>(a.times.size())}, {"type", "VEC3"}})}, {"interpolation", "LINEAR"}});
            channels.emplace_back(Json::Object{{"sampler", static_cast<double>(samplers.size() - 1)}, {"target", Json::Object{{"node", static_cast<double>(node_of[i])}, {"path", "translation"}}}});
            samplers.emplace_back(Json::Object{{"input", input}, {"output", accessor(turns.data(), turns.size() * 4, std::nullopt, {{"componentType", FLOAT}, {"count", static_cast<double>(a.times.size())}, {"type", "VEC4"}})}, {"interpolation", "LINEAR"}});
            channels.emplace_back(Json::Object{{"sampler", static_cast<double>(samplers.size() - 1)}, {"target", Json::Object{{"node", static_cast<double>(node_of[i])}, {"path", "rotation"}}}});
        }
        if (!channels.empty()) gltf_animations.emplace_back(Json::Object{{"name", a.name}, {"samplers", std::move(samplers)}, {"channels", std::move(channels)}});
    }

    Json::Array node_json;
    for (std::size_t k = 0; k < nodes.size(); ++k) {
        Json::Object n{{"name", nodes[k].name}};
        if (k == 0) n.emplace_back("rotation", Json::Array{-SQRT1_2, 0, 0, SQRT1_2}), n.emplace_back("scale", Json::Array{0.001, 0.001, 0.001});
        if (nodes[k].mesh) n.emplace_back("mesh", *nodes[k].mesh);
        if (nodes[k].children) n.emplace_back("children", numbers(*nodes[k].children));
        if (nodes[k].hardware || nodes[k].explode) {
            Json::Object extras;
            if (nodes[k].hardware) extras.emplace_back("hardware", true);
            if (nodes[k].explode) {
                const auto& e = *nodes[k].explode;
                extras.emplace_back("explode", Json::Array{e[0], e[1], e[2]});
            }
            n.emplace_back("extras", std::move(extras));
        }
        node_json.emplace_back(std::move(n));
    }
    Json::Object gltf{{"asset", Json::Object{{"version", "2.0"}, {"generator", application}}}};
    if (clearcoat) gltf.emplace_back("extensionsUsed", Json::Array{"KHR_materials_clearcoat"});
    gltf.emplace_back("scene", 0);
    gltf.emplace_back("scenes", Json::Array{Json::Object{{"nodes", Json::Array{0}}}});
    gltf.emplace_back("nodes", std::move(node_json));
    gltf.emplace_back("meshes", std::move(meshes));
    gltf.emplace_back("materials", std::move(materials));
    gltf.emplace_back("accessors", std::move(accessors));
    gltf.emplace_back("bufferViews", std::move(views));
    gltf.emplace_back("buffers", Json::Array{Json::Object{{"byteLength", static_cast<double>(bin.bytes.size())}}});
    if (!gltf_animations.empty()) gltf.emplace_back("animations", std::move(gltf_animations));
    const std::string json = Json(std::move(gltf)).text();

    // The container: its header, the JSON chunk padded with spaces, the binary chunk with zeros, each to four bytes.
    const std::size_t json_length = (json.size() + 3) / 4 * 4, bin_length = (bin.bytes.size() + 3) / 4 * 4;
    std::vector<std::uint8_t> out(12 + 8 + json_length + 8 + bin_length, 0);
    const auto u32 = [&](std::size_t at, std::uint32_t v) { std::memcpy(out.data() + at, &v, 4); };
    u32(0, 0x46546c67);
    u32(4, 2);
    u32(8, static_cast<std::uint32_t>(out.size()));
    u32(12, static_cast<std::uint32_t>(json_length));
    u32(16, 0x4e4f534a);
    std::fill(out.begin() + 20, out.begin() + 20 + static_cast<std::ptrdiff_t>(json_length), 0x20);
    std::memcpy(out.data() + 20, json.data(), json.size());
    u32(20 + json_length, static_cast<std::uint32_t>(bin_length));
    u32(24 + json_length, 0x004e4942);
    std::memcpy(out.data() + 28 + json_length, bin.bytes.data(), bin.bytes.size());
    return out;
}

}  // namespace exports
