// A model measured for the agent that rebuilds it as a program: each
// body's volume, area, box, triangles, whether it is closed and how many shells it is; the flat
// faces with their planes and the round ones with their axes, radii, spans and arcs, a file of
// solids' own faces or a mesh's found from its triangles; the share of the area that is either;
// and on request a section's outline.
#pragma once

#include "core/work.hpp"
#include "core/mesh.hpp"

#include <optional>
#include <string>
#include <vector>

#include "models.hpp"

namespace import {

using cadeng::Vec3;

struct Face {
    enum class Kind { FLAT, ROUND, CURVED } kind = Kind::CURVED;
    int body = 0;
    double area = 0;
    Vec3 min{}, max{};
    Vec3 normal{};
    double offset = 0;
    Vec3 axis{}, at{};
    double radius = 0;
    std::array<double, 2> span{};
    double arc = 0;
    bool hole = false;
};

struct BodyFacts {
    std::string name;
    cadeng::Color color = 0;
    double volume = 0, area = 0;
    Vec3 min{}, max{};
    std::size_t triangles = 0;
    bool closed = false;
    std::int32_t shells = 0;
};

struct Loop {
    std::vector<std::array<double, 2>> points;
    double area = 0;
    bool hole = false;
    std::optional<std::pair<std::array<double, 2>, double>> circle;
};

struct Section {
    std::string axis;
    double offset = 0;
    std::vector<Loop> loops;
};

struct Inspection {
    std::vector<BodyFacts> bodies;
    Vec3 min{}, max{};
    double volume = 0, area = 0;
    std::vector<Face> faces;
    double regular = 0;
    std::optional<Section> section;
};

/// The bodies measured, `opts` as import_model asks (`only`, `section`).
Inspection inspect_model(const std::vector<Body>& bodies, const cadeng::Value& opts);

/// An inspection as a job answers it, its keys in their order.
cadeng::Out inspection_out(const Inspection& ins);

/// The length of a mesh's box's diagonal; 1 for an empty one.
double diagonal(const cadeng::Mesh& mesh);

}  // namespace import
