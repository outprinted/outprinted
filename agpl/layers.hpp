// print-agpl: a plate's layers, as OrcaSlicer's variable layer height tool
// makes them and as the slicer then cuts them (layers.cpp).
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/SlicingAdaptive.cpp and src/libslic3r/Slicing.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-10 by Contributors to print-agpl: ported as standalone
// C++23 interfaces for print-agpl.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#pragma once

#include <array>
#include <optional>
#include <span>
#include <vector>

namespace print_agpl {

/// A piece of a plate: its triangles' corners, nine a triangle, and how far it is raised to stand on the bed, mm.
struct Piece {
    std::span<const float> corners;
    double z;
};

/// A process's layer height and first layer, mm.
struct Layers {
    double height, first;
};

/// The thinnest and thickest layer the nozzle lays, mm.
struct Nozzle {
    double min, max;
};

/// The profile OrcaSlicer's tool makes for the pieces of a plate as tall as `top` when Adaptive and then Smooth are pressed at their defaults: pairs of a height above the bed and the layer thickness there. None for a plate no taller than its first layer.
std::optional<std::vector<double>> variable_profile(const std::vector<Piece>& pieces, double top, const Layers& layers, const Nozzle& nozzle);
/// A process's profile where nothing varies its layers: its first layer, then its height to the top.
std::vector<double> fixed_profile(double top, const Layers& layers);
/// A profile with a point at `z`, its thickness there as the slicer reads it between the points around it.
std::vector<double> with_point(const std::vector<double>& profile, double z);
/// The layers the slicer cuts of a profile up to `top`, each its bottom and its top.
std::vector<std::array<double, 2>> layers_of(const std::vector<double>& profile, double top, const Nozzle& nozzle);

}  // namespace print_agpl
