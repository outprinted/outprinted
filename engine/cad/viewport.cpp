#include "viewport.hpp"

#include <algorithm>
#include <cstring>
#include <numbers>
#include <stdexcept>
#include <unordered_map>

#include "core/json.hpp"

namespace cad {

using namespace cadeng;

namespace {

/// cos 30°: triangles meeting flatter than this are shaded as one smooth surface.
const double SMOOTH_COS = std::cos(30 * std::numbers::pi / 180);
/// cos 25°: two faces meeting at more than this draw a line between them.
const double CREASE_COS = std::cos(25 * std::numbers::pi / 180);
/// cos 1°: two directions this close are one line.
const double COLLINEAR_COS = std::cos(1 * std::numbers::pi / 180);
/// The form the page reads (shapes.ts MESH_FORMAT).
constexpr int MESH_FORMAT = 3;
/// A position's step: a micrometre.
constexpr double STEPS_PER_MM = 1000;

struct Group {
    std::int32_t body;
    std::size_t start, count;
    bool planar;
    Color color;
    std::shared_ptr<const std::string> surface;
};

struct Lines {
    std::vector<std::int32_t> lines;
    std::vector<std::uint32_t> starts;
    std::vector<std::uint8_t> closed;
};

/// The feature lines chained end to end into the edges a person means, as corners.
Lines feature_edges(const Mesh& m, const Weld& w, const std::vector<double>& normals) {
    const double* tris = m.tris.data();
    const auto& vertex = w.vertex;
    std::vector<std::array<std::int32_t, 2>> segs;
    std::unordered_map<std::int32_t, std::vector<std::int32_t>> adj;
    for (const std::int32_t c : creases(w, normals)) {
        const std::int32_t d = next_corner(c);
        if (vertex[static_cast<std::size_t>(c)] == vertex[static_cast<std::size_t>(d)]) continue;
        const auto i = static_cast<std::int32_t>(segs.size());
        segs.push_back({c, d});
        for (const std::int32_t v : {vertex[static_cast<std::size_t>(c)], vertex[static_cast<std::size_t>(d)]}) adj[v].push_back(i);
    }
    const auto at = [&](std::int32_t v) -> const std::vector<std::int32_t>* {
        const auto it = adj.find(v);
        return it == adj.end() ? nullptr : &it->second;
    };
    const auto degree = [&](std::int32_t v) { return at(v) ? at(v)->size() : 0; };
    const auto vx = [&](std::int32_t c) { return vertex[static_cast<std::size_t>(c)]; };
    const auto far = [&](std::int32_t s, std::int32_t v) { return vx(segs[static_cast<std::size_t>(s)][0]) == v ? segs[static_cast<std::size_t>(s)][1] : segs[static_cast<std::size_t>(s)][0]; };
    const auto near = [&](std::int32_t s, std::int32_t v) { return vx(segs[static_cast<std::size_t>(s)][0]) == v ? segs[static_cast<std::size_t>(s)][0] : segs[static_cast<std::size_t>(s)][1]; };
    const auto dir = [&](std::int32_t from, std::int32_t to) -> Vec3 {
        const std::size_t a = static_cast<std::size_t>(from) * 3, b = static_cast<std::size_t>(to) * 3;
        const double x = tris[b] - tris[a], y = tris[b + 1] - tris[a + 1], z = tris[b + 2] - tris[a + 2];
        const double h = std::hypot(x, y, z);
        const double l = h == 0 || std::isnan(h) ? 1 : h;
        return {x / l, y / l, z / l};
    };
    const auto same_line = [](const Vec3& p, const Vec3& q) { return std::fabs(p[0] * q[0] + p[1] * q[1] + p[2] * q[2]) >= COLLINEAR_COS; };
    const auto other = [&](std::int32_t v, std::int32_t s) {
        for (const std::int32_t x : *at(v))
            if (x != s) return x;
        return -1;
    };
    std::vector<std::uint8_t> used(segs.size(), 0);
    const auto walk = [&](std::int32_t s0, std::int32_t v0, bool straight) {
        std::vector<std::array<std::int32_t, 2>> out;
        std::int32_t s = s0, v = v0;
        const Vec3 d0 = dir(near(s0, v0), far(s0, v0));
        while (true) {
            used[static_cast<std::size_t>(s)] = 1;
            const std::int32_t from = near(s, v), to = far(s, v);
            out.push_back({from, to});
            const std::int32_t wv = vx(to);
            if (degree(wv) != 2) return out;
            const std::int32_t next = other(wv, s);
            if (used[static_cast<std::size_t>(next)]) return out;
            const Vec3 dn = dir(near(next, wv), far(next, wv));
            const bool collinear = same_line(dir(from, to), dn);
            if (straight ? !collinear || !same_line(d0, dn) : collinear && same_line(d0, dn)) return out;
            s = next;
            v = wv;
        }
    };
    Lines out;
    for (std::int32_t s = 0; s < static_cast<std::int32_t>(segs.size()); ++s) {
        if (used[static_cast<std::size_t>(s)]) continue;
        const std::int32_t a = vx(segs[static_cast<std::size_t>(s)][0]), b = vx(segs[static_cast<std::size_t>(s)][1]);
        const auto straight_at = [&](std::int32_t v) {
            if (degree(v) != 2) return false;
            const std::int32_t nx = other(v, s);
            return same_line(dir(near(nx, v), far(nx, v)), dir(segs[static_cast<std::size_t>(s)][0], segs[static_cast<std::size_t>(s)][1]));
        };
        const bool straight = straight_at(a) || straight_at(b) || (degree(a) != 2 && degree(b) != 2);
        const auto fwd = walk(s, a, straight);
        std::vector<std::array<std::int32_t, 2>> back;
        if (degree(a) == 2) {
            const std::int32_t prev = other(a, s);
            if (!used[static_cast<std::size_t>(prev)] && vx(fwd.back()[1]) != a) back = walk(prev, a, straight);
        }
        std::vector<std::array<std::int32_t, 2>> chain;
        for (auto it = back.rbegin(); it != back.rend(); ++it) chain.push_back({(*it)[1], (*it)[0]});
        chain.insert(chain.end(), fwd.begin(), fwd.end());
        out.starts.push_back(static_cast<std::uint32_t>(out.lines.size() / 2));
        for (const auto& [from, to] : chain) {
            out.lines.push_back(from);
            out.lines.push_back(to);
        }
        out.closed.push_back(chain.size() > 1 && vx(chain.front()[0]) == vx(chain.back()[1]) ? 1 : 0);
    }
    out.starts.push_back(static_cast<std::uint32_t>(out.lines.size() / 2));
    return out;
}

/// The viewport's mesh as the box makes it.
struct FacesMesh {
    std::vector<double> positions;
    std::vector<std::int32_t> points;
    std::vector<std::uint32_t> index;
    std::vector<Group> groups;
    std::vector<std::uint32_t> lines;
    std::vector<std::uint32_t> starts;
    std::vector<std::uint8_t> closed;
};

/// The triangle soup in face groups, with its feature lines.
FacesMesh faces_mesh(const Mesh& m, const std::vector<std::int32_t>* bodies) {
    const std::size_t count = m.count;
    const auto& body = bodies ? *bodies : m.bodies().body;
    std::vector<double> normals(count * 3);
    for (std::size_t t = 0; t < count; ++t) tri_normal(m.tris.data(), t, normals.data() + t * 3);
    const auto dot = [&](std::size_t p, std::size_t q) { return normals[p * 3] * normals[q * 3] + normals[p * 3 + 1] * normals[q * 3 + 1] + normals[p * 3 + 2] * normals[q * 3 + 2]; };
    const Weld& w = m.weld();
    UnionFind uf(count);
    const auto* faces = m.faces ? &*m.faces : nullptr;
    for (std::size_t e = 0; e < w.edges(); ++e) {
        const std::int32_t s = w.start[e], n = w.start[e + 1] - s;
        for (std::int32_t i = 1; i < n; ++i) {
            const auto other = static_cast<std::size_t>(w.corners[static_cast<std::size_t>(s + i)] / 3);
            for (std::int32_t j = 0; j < i; ++j) {
                const auto first = static_cast<std::size_t>(w.corners[static_cast<std::size_t>(s + j)] / 3);
                if (body[first] != body[other]) continue;
                if (faces && (*faces)[first] >= 0 && (*faces)[other] >= 0) {
                    if ((*faces)[first] == (*faces)[other]) uf.unite(static_cast<std::int32_t>(first), static_cast<std::int32_t>(other));
                    continue;
                }
                if (m.colors[first] != m.colors[other]) continue;
                if (dot(first, other) >= SMOOTH_COS) uf.unite(static_cast<std::int32_t>(first), static_cast<std::int32_t>(other));
            }
        }
    }
    std::vector<std::vector<std::uint32_t>> groups;
    std::unordered_map<std::int32_t, std::size_t> group_of;
    for (std::size_t t = 0; t < count; ++t) {
        const auto [it, added] = group_of.try_emplace(uf.find(static_cast<std::int32_t>(t)), groups.size());
        if (added) groups.emplace_back();
        groups[it->second].push_back(static_cast<std::uint32_t>(t));
    }
    FacesMesh out;
    std::vector<std::uint32_t> corner_vertex(count * 3);
    std::unordered_map<std::int32_t, std::uint32_t> vertex_of;
    for (const auto& members : groups) {
        const std::size_t start = out.index.size();
        vertex_of.clear();
        double nmin = 1;
        for (const std::uint32_t t : members) {
            nmin = std::fmin(nmin, dot(t, members[0]));
            for (std::size_t k = 0; k < 3; ++k) {
                const std::int32_t kk = w.vertex[t * 3 + k];
                const auto [it, added] = vertex_of.try_emplace(kk, static_cast<std::uint32_t>(out.positions.size() / 3));
                if (added) {
                    for (std::size_t a = 0; a < 3; ++a) out.positions.push_back(m.tris[t * 9 + k * 3 + a]);
                    out.points.push_back(kk);
                }
                corner_vertex[t * 3 + k] = it->second;
                out.index.push_back(it->second);
            }
        }
        std::shared_ptr<const std::string> surface;
        if (faces && m.surfaces) {
            const std::int32_t f = (*faces)[members[0]];
            if (f >= 0 && static_cast<std::size_t>(f) < m.surfaces->size()) surface = (*m.surfaces)[static_cast<std::size_t>(f)];
        }
        out.groups.push_back({body[members[0]], start, out.index.size() - start, nmin > 0.9999, m.colors[members[0]], surface});
    }
    const Lines lines = feature_edges(m, w, normals);
    for (const std::int32_t c : lines.lines) out.lines.push_back(corner_vertex[static_cast<std::size_t>(c)]);
    out.starts = lines.starts;
    out.closed = lines.closed;
    return out;
}

/// Numbers as LEB128 varints, a signed one zigzagged first, as meshbin.ts Reader reads them.
struct Varints {
    std::vector<std::uint8_t> bytes;
    void unsigned_(double x) {
        if (std::isnan(x)) {
            bytes.push_back(0);
            return;
        }
        if (std::isinf(x)) throw std::runtime_error("a mesh has a corner at no finite place");
        while (x >= 128) {
            bytes.push_back(static_cast<std::uint8_t>(std::fmod(x, 128) + 128));
            x = std::floor(x / 128);
        }
        bytes.push_back(static_cast<std::uint8_t>(x));
    }
    void signed_(double x) { unsigned_(x < 0 ? -2 * x - 1 : 2 * x); }
};

/// The mesh as the page is sent it, `looks` how each body looks where any has a look.
std::vector<std::uint8_t> encode(const FacesMesh& mesh, const std::vector<std::shared_ptr<const Look>>* looks) {
    const std::size_t vertices = mesh.positions.size() / 3;
    Varints refs, deltas, rest;
    std::unordered_map<std::int32_t, double> met;
    double x = 0, y = 0, z = 0;
    for (std::size_t v = 0; v < vertices; ++v) {
        const auto seen = met.find(mesh.points[v]);
        if (seen != met.end()) {
            refs.unsigned_(static_cast<double>(met.size()) - seen->second);
            continue;
        }
        met.emplace(mesh.points[v], static_cast<double>(met.size()));
        refs.unsigned_(0);
        const double qx = std::round(mesh.positions[v * 3] * STEPS_PER_MM), qy = std::round(mesh.positions[v * 3 + 1] * STEPS_PER_MM), qz = std::round(mesh.positions[v * 3 + 2] * STEPS_PER_MM);
        deltas.signed_(qx - x);
        deltas.signed_(qy - y);
        deltas.signed_(qz - z);
        x = qx;
        y = qy;
        z = qz;
    }
    double next = 0;
    for (const std::uint32_t i : mesh.index) {
        if (i > next) throw std::runtime_error("a mesh's vertices are numbered in the order its index names them");
        rest.unsigned_(next - i);
        if (i == next) ++next;
    }
    std::vector<Color> colors;
    double body = 0;
    for (const Group& g : mesh.groups) {
        rest.unsigned_(static_cast<double>(g.count / 3));
        rest.signed_(g.body - body);
        body = g.body;
        double color = 0;
        if (g.color) {
            const auto it = std::find(colors.begin(), colors.end(), g.color);
            if (it != colors.end()) {
                color = static_cast<double>(it - colors.begin()) + 1;
            } else {
                colors.push_back(g.color);
                color = static_cast<double>(colors.size());
            }
        }
        rest.unsigned_(color * 2 + (g.planar ? 1 : 0));
    }
    double first = 0;
    for (std::size_t i = 0; i < mesh.lines.size(); i += 2) {
        rest.signed_(static_cast<double>(mesh.lines[i]) - first);
        rest.signed_(static_cast<double>(mesh.lines[i + 1]) - static_cast<double>(mesh.lines[i]));
        first = mesh.lines[i];
    }
    for (std::size_t c = 0; c < mesh.closed.size(); ++c) rest.unsigned_(static_cast<double>(mesh.starts[c + 1] - mesh.starts[c]) * 2 + mesh.closed[c]);
    std::string header = "{\"format\":" + std::to_string(MESH_FORMAT) + ",\"counts\":{\"vertices\":" + std::to_string(vertices) + ",\"triangles\":" + std::to_string(mesh.index.size() / 3) + ",\"groups\":" + std::to_string(mesh.groups.size()) + ",\"lines\":" + std::to_string(mesh.lines.size() / 2) + ",\"chains\":" + std::to_string(mesh.closed.size()) + "},\"colors\":[";
    for (std::size_t i = 0; i < colors.size(); ++i) header += (i ? "," : "") + json_quote(hex_of(colors[i]));
    header += "]";
    std::string surfaces;
    for (std::size_t i = 0; i < mesh.groups.size(); ++i)
        if (mesh.groups[i].surface) surfaces += (surfaces.empty() ? "[" : ",") + ("[" + std::to_string(i) + "," + *mesh.groups[i].surface + "]");
    if (!surfaces.empty()) header += ",\"surfaces\":" + surfaces + "]";
    if (looks) {
        header += ",\"looks\":[";
        for (std::size_t i = 0; i < looks->size(); ++i) header += (i ? "," : "") + ((*looks)[i] ? (*looks)[i]->json : std::string("null"));
        header += "]";
    }
    header += "}";
    std::vector<std::uint8_t> out(4 + header.size() + refs.bytes.size() + deltas.bytes.size() + rest.bytes.size());
    const auto length = static_cast<std::uint32_t>(header.size());
    std::memcpy(out.data(), &length, 4);
    std::memcpy(out.data() + 4, header.data(), header.size());
    std::size_t at = 4 + header.size();
    for (const auto* part : {&refs.bytes, &deltas.bytes, &rest.bytes}) {
        std::memcpy(out.data() + at, part->data(), part->size());
        at += part->size();
    }
    return out;
}

/// The viewport's mesh of a set of triangles as the page is sent it.
cadeng::Bytes mesh_of(const Mesh& m, const std::vector<std::int32_t>* body, const std::vector<std::shared_ptr<const Look>>* looks) {
    bool any = false;
    if (looks)
        for (const auto& l : *looks) any = any || l;
    return {encode(faces_mesh(m, body), any ? looks : nullptr)};
}

/// Each object's triangles numbered by the object.
std::vector<std::int32_t> by_object(const std::vector<MeshP>& objects) {
    std::vector<std::int32_t> body;
    for (std::size_t i = 0; i < objects.size(); ++i) body.insert(body.end(), objects[i]->count, static_cast<std::int32_t>(i));
    return body;
}

}  // namespace

cadeng::Bytes objects_mesh(const std::vector<MeshP>& objects) {
    const auto body = by_object(objects);
    std::vector<std::shared_ptr<const Look>> looks;
    for (const MeshP& o : objects) looks.push_back(look_of(*o));
    return mesh_of(*concat(objects), &body, &looks);
}

std::vector<std::int32_t> creases(const Weld& w, const std::vector<double>& normals) {
    std::vector<std::int32_t> out;
    const auto smooth = [&](std::int32_t a, std::int32_t b) {
        const auto p = static_cast<std::size_t>(a / 3) * 3, q = static_cast<std::size_t>(b / 3) * 3;
        return normals[p] * normals[q] + normals[p + 1] * normals[q + 1] + normals[p + 2] * normals[q + 2] >= CREASE_COS;
    };
    for (std::size_t e = 0; e < w.edges(); ++e) {
        const std::int32_t* o = w.corners.data() + w.start[e];
        const std::int32_t n = w.start[e + 1] - w.start[e];
        const bool draw = n == 2 ? !smooth(o[0], o[1]) : n == 4 ? !((smooth(o[0], o[1]) && smooth(o[2], o[3])) || (smooth(o[0], o[2]) && smooth(o[1], o[3])) || (smooth(o[0], o[3]) && smooth(o[1], o[2]))) : true;
        if (draw) out.push_back(o[0]);
    }
    return out;
}

cadeng::Out mesh_bytes(cadeng::Job& job) {
    Reader read(job);
    return mesh_of(*read.mesh(job.args()[0]), nullptr, nullptr);
}

cadeng::Out exact_mesh(cadeng::Job& job) {
    Reader read(job);
    return objects_mesh(read.meshes(job.args()[0]));
}

}  // namespace cad
