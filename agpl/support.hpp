// print-agpl: what OrcaSlicer says of a part sliced with supports off,
// worked out the way OrcaSlicer works it out (support.cpp).
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/PrintObject.cpp and src/libslic3r/Support/TreeSupport.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-10 by Contributors to print-agpl: ported as standalone
// C++23 interfaces for print-agpl.
// Modified 2026-12-17 by Contributors to print-agpl: takes the supports made
// with a piece and the blanks laid into it.
// Modified 2026-12-20 by Contributors to print-agpl: the rules are
// OrcaSlicer's, which were Bambu Studio v02.07.01.62's.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#pragma once

#include <array>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace print_agpl {

/// A place OrcaSlicer would warn of: a floating region, or a cantilever and how far it reaches, mm; its layer's height, its middle on the plate and its area, mm².
struct Spot {
    std::string kind;
    double z;
    std::array<double, 2> at;
    double area;
    std::optional<double> reach;
};

/// What OrcaSlicer says of one piece: "floating regions", "floating cantilever" or nothing, and where; or that the piece is no closed solid, and was not read.
struct Support {
    std::optional<std::string> warning;
    std::vector<Spot> spots;
    bool unread = false;
};

/// Optional per-material print thresholds (mm); the defaults are OrcaSlicer's, of its 0.20mm Standard process for a Bambu Lab printer.
struct SupportRules {
    double layer = 0.2;
    double line = 0.42;
    double cantilever = 3.0;
    double warn = 6.0;
};

/// One piece, its triangles' corners as it is laid out to print, with faces sloping less than `angle` degrees from the horizontal, facing down, needing holding up, but for what lies over one of `props`, the supports made with it, which print beside it, or of `blanks`, laid into it while it prints: each a solid of its own, where it stands by the piece.
Support object_support(std::span<const float> corners, const std::vector<std::span<const float>>& props, const std::vector<std::span<const float>>& blanks, double angle, const SupportRules& rules = {});

}  // namespace print_agpl
