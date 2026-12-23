// Print domain (`print.*`): Bambu Studio project export, print plans, BOM
// pieces, OrcaSlicer presets, and G-code/toolpath parsing.
#include "core/work.hpp"
#include "print.hpp"

namespace print {

void register_jobs(cadeng::Registry& registry) {
    using namespace cadeng;
    registry.pool("bambuFile", bambu_file);
    registry.pool("slicePlates", slice_plates);
    registry.pool("plateFile", plate_file);
    registry.pool("printPlanOf", print_plan_of);
    registry.pool("platesMesh", plates_mesh);
    registry.pool("printedOf", printed_of);
    registry.pool("slicerPresets", [](Job& job) -> Out { return slicer_presets(std::string(job.args()[0].string()), job.args()[1]); });
    registry.pool("presetsFor", [](Job& job) -> Out { return presets_for(std::string(job.args()[0].string()), std::string(job.args()[1].string()), job.args()[2]); });
    registry.pool("presetValues", [](Job& job) -> Out { return preset_values(std::string(job.args()[0].string()), std::string(job.args()[1].string()), std::string(job.args()[2].string()), std::string(job.args()[3].string())); });
    registry.pool("filamentNamed", [](Job& job) -> Out { return filament_named(std::string(job.args()[0].string()), job.args()[1]); });
    // A run whose log is not kept (the sandbox's own check) names none, which reads as no log.
    registry.pool("slicerRun", [](Job& job) -> Out { return slicer_run(std::string(job.args()[0].string()), job.args()[1].is_string() ? std::string(job.args()[1].string()) : ""); });
}

}  // namespace print
