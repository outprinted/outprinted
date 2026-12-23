// Core `pictureArea` job: crops and rescales a PNG or JPEG region in a child
// process (core/picture.cpp).
#pragma once

#include "core/work.hpp"

namespace cadeng::core {

/// `pictureArea`, registered among the core's jobs.
void picture_job(Registry& registry);

}  // namespace cadeng::core
