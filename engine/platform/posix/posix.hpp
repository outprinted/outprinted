// Internal POSIX helpers shared by platform/posix/, platform/linux/ and platform/macos/.
#pragma once

#include <sys/stat.h>
#include <sys/types.h>

#include <cstdint>
#include <string>
#include <vector>

#include "platform/platform.hpp"

namespace cadeng::platform::posix {

[[noreturn]] void refused(const std::string& what);
/// A pipe whose ends close in a program started, each nonblocking where asked.
void make_pipe(int ends[2], bool nonblocking_ends);
/// The file's last modification time, ms since the epoch.
std::int64_t mtime_ms(const struct stat& s);
/// Common signal resets and rlimits applied inside a forked child (`become_child`).
void apply_child_limits(const Limits& limits);
/// Whether a power-supply directory (`power`) shows a discharging battery with no mains/USB online.
bool battery_in_folder(const std::string& power);
/// Make or verify a user-private 0700 directory for the engine (`engine_folder`).
void finish_engine_folder(const std::string& folder);

}  // namespace cadeng::platform::posix
