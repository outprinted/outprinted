// The engine's job table: core jobs by bare name, domain jobs under `<domain>.<job>`,
// registered at startup before the zygote forks so every child inherits the whole table.
#pragma once

#include <functional>
#include <map>
#include <string>
#include <string_view>
#include <vector>

#include "core/work.hpp"

namespace cadeng::core {

struct Entry {
    Work work;
    bool child = false;
};

class Table {
public:
    /// Registers jobs under `prefix` (e.g. `cad.`; empty for core jobs).
    class Under : public Registry {
    public:
        Under(Table& table, std::string prefix) : table_(table), prefix_(std::move(prefix)) {}
        void pool(std::string_view name, Work work) override { table_.add(prefix_ + std::string(name), std::move(work), false); }
        void child(std::string_view name, Work work) override { table_.add(prefix_ + std::string(name), std::move(work), true); }

    private:
        Table& table_;
        std::string prefix_;
    };

    const Entry* find(std::string_view name) const;

private:
    void add(std::string name, Work work, bool child);
    std::map<std::string, Entry, std::less<>> entries_;
};

}  // namespace cadeng::core
