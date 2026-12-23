// Export domain (`exports.*`): STL, 3MF (assembly or raw build objects), and
// GLB export from kept build objects or inline meshes.
#include "exports.hpp"
#include "core/mesh.hpp"
#include "core/threemf.hpp"
#include "glb.hpp"

namespace exports {

namespace {

using namespace cadeng;

/// Pieces as they are sent: each a name and a mesh by name.
std::vector<std::pair<std::string, MeshP>> pieces_of(Reader& read, const Value& pieces) {
    std::vector<std::pair<std::string, MeshP>> out;
    for (std::size_t i = 0; i < pieces.size(); ++i) out.emplace_back(std::string(pieces[i]["name"].string()), read.mesh(pieces[i]["mesh"]));
    return out;
}

/// GLB pieces: each with optional bought-hardware tag and full explode offset in mm.
std::vector<GlbPiece> glb_pieces_of(Reader& read, const Value& pieces) {
    std::vector<GlbPiece> out;
    out.reserve(pieces.size());
    for (std::size_t i = 0; i < pieces.size(); ++i) {
        const Value p = pieces[i];
        GlbPiece item{std::string(p["name"].string()), read.mesh(p["mesh"]), p["hardware"].is_bool() && p["hardware"].boolean(), std::nullopt};
        if (const Value e = p["explode"]; e.is_array() && e.size() == 3) {
            item.explode = std::array<double, 3>{e[0].number(), e[1].number(), e[2].number()};
        }
        out.push_back(std::move(item));
    }
    return out;
}

CoverThumbnails thumbs_of(const Value& args, std::size_t main_idx, std::size_t small_idx) {
    CoverThumbnails out;
    if (main_idx < args.size() && args[main_idx].is_bytes()) out.main = args[main_idx].bytes();
    if (small_idx < args.size() && args[small_idx].is_bytes()) out.small = args[small_idx].bytes();
    return out;
}

}  // namespace

}  // namespace exports

namespace cadeng::exports {

void register_jobs(cadeng::Registry& registry) {
    using namespace cadeng;
    registry.pool("stl", [](Job& job) -> Out {
        Reader read(job);
        return Bytes{binary_stl(*read.mesh(job.args()[0]), job.args()[1].string())};
    });
    registry.pool("threemf", [](Job& job) -> Out {
        Reader read(job);
        return Bytes{write_3mf(::exports::pieces_of(read, job.args()[0]), job.args()[1].string(), Placing::on_plate, std::nullopt, ::exports::thumbs_of(job.args(), 2, 3))};
    });
    registry.pool("glb", [](Job& job) -> Out {
        Reader read(job);
        const Value& args = job.args();
        std::vector<::exports::Animation> animations;
        for (std::size_t i = 0; args[3].is_array() && i < args[3].size(); ++i) {
            const Value a = args[3][i];
            ::exports::Animation one{std::string(a["name"].string()), {}, {}};
            for (std::size_t k = 0; k < a["times"].size(); ++k) one.times.push_back(a["times"][k].number());
            for (std::size_t k = 0; k < a["moves"].size(); ++k) {
                std::vector<std::optional<std::array<double, 12>>> at;
                const Value m = a["moves"][k];
                for (std::size_t p = 0; p < m.size(); ++p) {
                    if (m[p].is_null()) {
                        at.emplace_back();
                        continue;
                    }
                    std::array<double, 12> M{};
                    for (std::size_t j = 0; j < 12; ++j) M[j] = m[p][j].number();
                    at.push_back(M);
                }
                one.moves.push_back(std::move(at));
            }
            animations.push_back(std::move(one));
        }
        std::map<std::string, ::exports::Finish> finishes;
        if (args[4].is_object())
            for (const std::string_view k : args[4].keys()) {
                const Value v = args[4][k];
                finishes.emplace(std::string(k), ::exports::Finish{
                                                     v["roughness"].number(),
                                                     v["metalness"].number(),
                                                     v["clearcoat"].is_number() ? std::optional<double>(v["clearcoat"].number()) : std::nullopt,
                                                     v["clearcoatRoughness"].is_number() ? std::optional<double>(v["clearcoatRoughness"].number()) : std::nullopt,
                                                 });
            }
        return Bytes{::exports::write_glb(::exports::glb_pieces_of(read, args[0]), std::string(args[1].string()), std::string(args[2].string()), animations, finishes)};
    });
    registry.pool("file", [](Job& job) -> Out {
        auto built = read_objects(job.held(job.args()[0]["key"].string()));
        if (!built) throw std::runtime_error("what the box holds of the build is not its objects");
        if (const Value laid = job.args()[3]; laid.is_array()) {
            const auto meshes = Reader(job).meshes(laid);
            for (std::size_t i = 0; i < std::min(meshes.size(), built->size()); ++i) (*built)[i].second = meshes[i];
        }
        return Bytes{write_3mf(*built, job.args()[1].string(), job.args()[2].is_bool() && job.args()[2].boolean() ? Placing::one_part : Placing::as_placed, std::nullopt, ::exports::thumbs_of(job.args(), 4, 5))};
    });
}

}  // namespace cadeng::exports
