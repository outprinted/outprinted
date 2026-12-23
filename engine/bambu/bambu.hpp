#pragma once

#include <array>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <utility>
#include <vector>

#include "core/work.hpp"
#include "core/json.hpp"
#include "core/mesh.hpp"

namespace bambu {

struct Volume {
    std::string kind;
    std::string name;
    cadeng::Json settings;
    cadeng::MeshP mesh;
};

struct Range {
    double min = 0, max = 0;
    std::vector<std::pair<std::string, std::string>> options;
};

struct Placed {
    std::string name;
    cadeng::Json settings;
    double plate = 0;
    std::array<double, 3> min{};
    std::array<double, 3> max{};
    std::vector<Volume> volumes;
    std::optional<std::vector<double>> profile;
    std::optional<std::vector<Range>> ranges;
    bool painted = false;
};

struct Plate {
    cadeng::Json settings;
    std::optional<std::array<double, 2>> tower;
    std::optional<cadeng::Json> gcodes;
};

struct Layout {
    std::array<double, 2> bed{};
    std::vector<Plate> plates;
    std::vector<Placed> objects;
};

struct SlicerFile {
    std::optional<std::string> error;
    cadeng::Json settings;
    std::optional<Layout> layout;
};

/// Parse a Bambu Studio or OrcaSlicer .3mf project file directly in-process, keeping meshes as MeshP.
SlicerFile parse_slicer_file(std::span<const std::uint8_t> bytes, bool include_layout);

void register_jobs(cadeng::Registry& registry);

}  // namespace bambu
