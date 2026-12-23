// Test-only standin jobs (`standin.*`), registered only when `--testing` is passed.
#pragma once

#include "core/work.hpp"

namespace cadeng::testing {

void register_jobs(cadeng::Registry& registry);

}  // namespace cadeng::testing
