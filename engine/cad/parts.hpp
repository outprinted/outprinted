// What a print is made of (`print_objects`): each mesh's shells of
// one color and material grouped into the pieces that stand apart on the
// plate, each piece an object with a part per color and material it prints
// in, each on one filament across them all, the one with the most of it
// first; a part painted where its triangles are of other filaments than
// its own, and an object whose colors are painted on one fused solid said
// so. A solid's material is the one its program gives it (the mesh's
// `materials`), or else the one the print's other pieces print in, which
// it is handed, so a piece given that one shares their filament. A support
// made with a piece is a part of the object it stands nearest, which it
// prints with and comes off, and a blank laid into a piece an object of its
// own, which prints before it (`add_blanks`): each in that object's filament,
// unless its program gives it a material the object is not of. What the
// export writes and the bill lists, which print's half asks.
#pragma once

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "core/mesh.hpp"

namespace cad {

struct PrintPart {
    std::string name;
    std::optional<std::string> color;
    std::optional<std::string> material;
    double extruder = 1;
    cadeng::MeshP mesh;
    std::optional<std::vector<double>> paint;
    /// Of a support, which comes off the object: how far from the rest of it it stands, mm.
    std::optional<double> support = std::nullopt;
};

/// A blank laid into an object at a pause, which what prints over it rests on: by its name as it prints, apart; where it sits in the object; and the height to pause at where its program names one, else its top there.
struct PrintBlank {
    PrintPart part;
    cadeng::MeshP inside;
    std::optional<double> z;
};

struct PrintObject {
    std::string name;
    std::vector<PrintPart> parts;
    bool painted = false;
    std::vector<PrintBlank> blanks = {};
    /// Of a blank itself: it is done before what it is laid into prints.
    bool before = false;
    /// The mesh it is of, by its place among those of the print, which may come apart into several.
    std::size_t mesh = 0;
};

struct PrintMesh {
    struct Blank {
        std::string name;
        cadeng::MeshP mesh, inside;
        std::optional<double> z;
    };
    std::string name;
    cadeng::MeshP mesh;
    bool together = false;
    std::vector<cadeng::MeshP> supports = {};
    std::vector<Blank> blanks = {};
};

/// Split meshes into printable objects and single-filament parts directly in-process.
std::vector<PrintObject> print_objects(const std::vector<PrintMesh>& meshes, const std::optional<std::string>& rest = std::nullopt);

/// The blanks laid into `objects`, each an object of its own after them.
void add_blanks(std::vector<PrintObject>& objects);

}  // namespace cad
