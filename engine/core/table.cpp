#include "core/table.hpp"

#include <stdexcept>

#include "platform/platform.hpp"

namespace cadeng {

void Registry::forked(std::string_view name, Work work) {
    if (platform::forks()) child(name, std::move(work));
    else pool(name, std::move(work));
}

}  // namespace cadeng

namespace cadeng::core {

const Entry* Table::find(std::string_view name) const {
    const auto it = entries_.find(name);
    return it == entries_.end() ? nullptr : &it->second;
}

void Table::add(std::string name, Work work, bool child) {
    if (entries_.count(name)) throw std::runtime_error("two jobs named " + name);
    entries_.emplace(std::move(name), Entry{std::move(work), child});
}

}  // namespace cadeng::core
