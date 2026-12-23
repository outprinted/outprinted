// Pictures of the part: the views the viewport would have captured after
// each build — isometric, the six sides a face can hide on, and a section on
// the viewport's plane — drawn directly on the CPU with `draw()`
// (compute/kinds.hpp): flat shading, a depth buffer, crease lines, the ground
// grid, the section's cut and a see-through piece laid over what it covers;
// a sheet of them captioned, drawings laid over them where they are asked
// for, and a view from where one was begun; a rebuild above the model it copies; a
// measuring sheet's and a print's steps, a person's photo with marks on it;
// and a pause's cut. Each picture a PNG (core/images.hpp), as a data URL.
#pragma once

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

#include "core/work.hpp"
#include "core/json.hpp"
#include "core/mesh.hpp"

namespace cad {

using namespace cadeng;

/// Meshes above this many triangles are drawn without their crease lines.
constexpr std::size_t EDGE_LIMIT = 400000;

/// What of a mesh's triangles lies inside a box, each cut at the box's walls.
MeshP crop(const Mesh& m, const Vec3& min, const Vec3& max);

struct PictureOptions {
    /// View names to render; empty renders all standard views.
    std::vector<std::string> views;
    int width = 640;
    int height = 480;
    bool sheet = false;
};

/// Render pictures of `mesh` directly in-process; returns Json array of `{view, dataUrl, section?}`.
Json render_pictures(MeshP mesh, const PictureOptions& opts);
/// Render an opaque square isometric cover PNG (`size`) and downscaled copy (`small_size`) in one pass; both empty when `mesh` is empty.
std::pair<std::vector<std::uint8_t>, std::vector<std::uint8_t>> render_thumbnails(MeshP mesh, int size = 256, int small_size = 128);
/// Render a horizontal cut picture at height `z` of `pieces` with `parts` inside; returns `{view, dataUrl, section}` or null.
Json render_cut_picture(MeshP pieces, MeshP parts, double z, int width = 640, int height = 480);
/// Render a comparison sheet of labeled rows across `views`; returns `{view, dataUrl}` or null.
Json render_rows_sheet(const std::vector<std::pair<std::string, MeshP>>& rows, const std::vector<std::string>& views, int width, int height);

cadeng::Out pictures(cadeng::Job& job);
cadeng::Out thumbnails(cadeng::Job& job);
cadeng::Out fit_map(cadeng::Job& job);
cadeng::Out fit_map_mesh(cadeng::Job& job);
cadeng::Out step_pictures(cadeng::Job& job);
/// A person's photo, a JPEG, read as its pixels, at most 4,096 a side: a child's job, which step_pictures asks.
cadeng::Out photo(cadeng::Job& job);

}  // namespace cad
