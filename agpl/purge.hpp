// print-agpl: what is flushed out of the nozzle between two filaments, worked
// out the way OrcaSlicer works it out (purge.cpp).
//
// Copyright (C) 2026 OrcaSlicer Pte Ltd and contributors (OrcaSlicer v2.4.2,
//   src/libslic3r/FlushVolCalc.cpp, src/libslic3r/FlushVolPredictor.cpp,
//   src/slic3r/Utils/ColorSpaceConvert.cpp, src/slic3r/GUI/Plater.cpp and
//   src/OrcaSlicer.cpp)
// Copyright (C) Bambu Lab (Bambu Studio)
// Copyright (C) Prusa Research a.s. (PrusaSlicer)
// Copyright (C) Alessandro Ranellucci and contributors (Slic3r)
// Copyright (C) 2026 Contributors to print-agpl
//
// Modified 2026-12-20 by Contributors to print-agpl: extracted standalone
// flush-volume interface for print-agpl (AGPL-3.0 section 5(a)).
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#pragma once

#include <optional>
#include <string>
#include <vector>

namespace print_agpl {

/// A nozzle by its printer's settings: what it holds, mm³ (nozzle_volume); whether, and how far, mm, the printer draws the filament back out of it before cutting it (long_retractions_when_cut, retraction_distances_when_cut); and which of the measured colors are its (nozzle_flush_dataset).
struct PurgeNozzle {
    double volume = 0;
    bool retracts = false;
    double retraction = 18;
    int dataset = 0;
};

/// A filament: its color, "#RRGGBB" or "#RRGGBBAA"; whether it is a support material (filament_is_support); and its own say in how it is drawn back (filament_long_retractions_when_cut, filament_retraction_distances_when_cut), none where that is the printer's.
struct PurgeFilament {
    std::string color;
    bool support = false;
    std::optional<bool> retracts = false;
    std::optional<double> retraction = 18;
};

/// What is flushed going from each filament to each other, mm³, row by row, a table for each nozzle. `level` is whose word on the drawing back counts (enable_long_retraction_when_cut): nobody's, the printer's, or the filament's too. `measured` are OrcaSlicer's files of measured colors, as text, each in its dataset's place; one that is missing or cannot be read measures nothing.
std::vector<std::vector<int>> purge_volumes(int level, const std::vector<PurgeNozzle>& nozzles, const std::vector<PurgeFilament>& filaments, const std::vector<std::string>& measured);

}  // namespace print_agpl
