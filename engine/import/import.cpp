// Import domain (`import.*`): mesh file parsing/inspection (`import.model`),
// part-vs-model comparison (`import.compare`), and version diffs (`import.versions`).
// Untrusted file readers run as child jobs; build-to-build diffs run on the pool.
#include "import.hpp"
#include "core/mesh.hpp"
#include "compare.hpp"
#include "models.hpp"

namespace {

cadeng::Out compare(cadeng::Job& job) {
    const cadeng::Value args = job.args();
    cadeng::Reader reader(job);
    const cadeng::MeshP part = reader.mesh(args[0]);
    const ::import::Read read = ::import::read_from(args[1], std::string(args[2].string()), reader);
    if (const auto* error = std::get_if<std::string>(&read)) return cadeng::Out::Object{{"error", *error}};
    std::vector<cadeng::MeshP> model;
    for (const ::import::Body& b : std::get<::import::ModelRead>(read).bodies) model.push_back(b.mesh);
    return ::import::compare_model(part, model, args[3]);
}

cadeng::Out versions(cadeng::Job& job) {
    const cadeng::Value args = job.args();
    cadeng::Reader reader(job);
    return ::import::compare_model(reader.mesh(args[0]), {reader.mesh(args[1])}, args[2]);
}

}  // namespace

namespace cadeng::import_cad {

void register_jobs(cadeng::Registry& registry) {
    registry.child("model", ::import::imported_model);
    registry.child("compare", compare);
    registry.pool("versions", versions);
}

}  // namespace cadeng::import_cad
