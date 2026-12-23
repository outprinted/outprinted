#include "core/kept.hpp"

#include <algorithm>
#include <atomic>
#include <stdexcept>
#include <vector>

namespace cadeng::core {

namespace {

/// How long a key nobody named is kept, ms: an hour.
constexpr std::int64_t KEPT_FOR = 60 * 60 * 1000;

/// The most kept, bytes: an eighth of the machine's memory, never more than 8 GB, since it is memory, and never more than half the filesystem it is on.
std::size_t cap_of(std::size_t memory, std::size_t space) { return std::min({memory / 8, std::size_t(8) << 30, space / 2}); }

std::atomic<unsigned> written{0};

/// What the temporary files of this process are named by: drawn once, since a pid in a sandbox is its namespace's and another engine's may be the same.
const std::string& writer() {
    static const std::string name = platform::unique_name();
    return name;
}

/// A file written under a temporary name (`.<writer>.<n>.tmp`).
bool temporary(const std::string& name) { return name.size() > 5 && name[0] == '.' && name.ends_with(".tmp"); }

}  // namespace

Kept::Kept(std::string folder) : folder_(std::move(folder)), cap_(0) {
    platform::make_folder(folder_);
    cap_ = cap_of(platform::memory_total(), platform::space_of(folder_));
}

bool Kept::is_key(std::string_view key) {
    return key.size() == 64 && std::all_of(key.begin(), key.end(), [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
}

void Kept::hold(std::string_view key, std::span<const std::uint8_t> bytes) const {
    write(key, bytes.size(), [&](const std::string& path, const std::string& temp) { platform::write_whole(path, temp, bytes); });
}

bool Kept::hold_file(std::string_view key, const std::string& from) const {
    platform::Fd file;
    std::size_t size = 0;
    switch (platform::open_file(from, file, size)) {
        case platform::Named::other: return false;
        case platform::Named::nothing: hold(key, {}); return true;
        case platform::Named::file: break;
    }
    write(key, size, [&](const std::string& path, const std::string& temp) { platform::copy_whole(path, temp, file.get(), size); });
    return true;
}

void Kept::write(std::string_view key, std::size_t size, const std::function<void(const std::string& path, const std::string& temp)>& whole) const {
    if (!is_key(key)) throw std::invalid_argument("not a key the engine keeps a file by: " + std::string(key));
    if (size > cap_) throw std::runtime_error("the engine keeps at most " + std::to_string(cap_ >> 20) + " MB, and was handed " + std::to_string(size >> 20) + " MB to keep");
    const std::string temp = folder_ + "/." + writer() + "." + std::to_string(written++) + ".tmp";
    try {
        whole(folder_ + "/" + std::string(key), temp);
    } catch (const platform::Failed&) {
        // No room, most likely: made, the oldest named first, and once more.
        sweep(size);
        whole(folder_ + "/" + std::string(key), temp);
    }
}

bool Kept::has(std::string_view key) const { return is_key(key) && platform::touch(folder_ + "/" + std::string(key)); }

bool Kept::map(std::string_view key, platform::Mapped& into) const {
    if (!is_key(key)) return false;
    const std::string path = folder_ + "/" + std::string(key);
    if (!platform::map(path, into)) return false;
    platform::touch(path);
    return true;
}

void Kept::sweep(std::size_t room) const {
    const std::int64_t now = platform::now_ms();
    std::vector<platform::Entry> kept;
    std::size_t total = 0;
    for (auto& e : platform::entries(folder_)) {
        // A write takes moments: one left an hour was its writer's last.
        if (temporary(e.name)) {
            if (e.named < now - KEPT_FOR) platform::remove(folder_ + "/" + e.name);
        } else if (!is_key(e.name)) {
            continue;
        } else if (e.named < now - KEPT_FOR) {
            platform::remove(folder_ + "/" + e.name);
        } else {
            total += e.size;
            kept.push_back(std::move(e));
        }
    }
    const std::size_t most = cap_ > room ? cap_ - room : 0;
    if (total <= most) return;
    std::sort(kept.begin(), kept.end(), [](const auto& a, const auto& b) { return a.named < b.named; });
    for (const auto& e : kept) {
        if (total <= most) break;
        platform::remove(folder_ + "/" + e.name);
        total -= e.size;
    }
}

}  // namespace cadeng::core
