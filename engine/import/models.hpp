// A model file read into the bodies the import places (src/cad/import/convert.ts): a mesh by its format's reader
// (STL, OBJ, OFF, 3MF: a slicer's parts it cuts away cut with CAD's half, `cad::solid_cut_mesh`), a file
// of solids (STEP, IGES, BREP) as the objects of the document's language's own build of it;
// and what the import makes of them (`import.model`): their names and colors, which are painted,
// whether the language reads the file itself, each body's STL, their box, and on request the
// model measured (inspect.hpp) and pictured (CAD's `cad.pictures`).
#pragma once

#include "core/work.hpp"
#include "core/mesh.hpp"

#include <optional>
#include <string>
#include <variant>
#include <vector>

namespace import {

/// One body of a model: its place in the build or the file's solids, its name and color, its mesh, and whether a slicer painted it.
struct Body {
    std::optional<int> at;
    std::string name;
    cadeng::Color color = 0;
    cadeng::MeshP mesh;
    bool painted = false;
};

/// A model read: its format, its bodies, and whether it is a plain mesh (nothing cut from it, nothing in another file).
struct ModelRead {
    std::string format;
    std::vector<Body> bodies;
    bool plain = false;
};

/// A read, or why the file could not be read, in the import's words.
using Read = std::variant<ModelRead, std::string>;

/// What a job is sent as its model: a mesh file's bytes, or the objects of a build of the file; a file of solids sent as bytes is refused.
Read read_from(const cadeng::Value& source, const std::string& format, cadeng::Reader& reader);

/// `import.model`: the bodies of a model, their STLs, its box, and as asked its inspection and its picture.
cadeng::Out imported_model(cadeng::Job& job);

}  // namespace import
