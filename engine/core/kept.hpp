// Kept data: what the engine and its children keep by key, as files of one
// folder (`<the engine's folder>/kept`, in shared memory where the machine's
// holds it, platform.hpp `engine_folder`), one
// for every engine of this user, since a key is a SHA-256 of everything its
// bytes were made from and names the same bytes whoever wrote them. Written
// by the engine and its children alone, each file whole under a temporary
// name of its writer's and then renamed, a file a run wrote copied from its
// run's folder by the engine (`hold_file`), so its bytes never cross to the
// server; read by mapping, the server reading a file by its path. A key named (read, held, asked for) is touched, and
// stays another hour; once a minute the engine removes what nobody named for
// an hour, past the cap the oldest named first, and a temporary file left an
// hour, a writer's that ended mid-write. The cap is an eighth of the
// machine's memory, at most 8 GB, and at most half the filesystem the folder
// is on; a write that finds no room makes it, the oldest named first, and is
// tried once more. A file removed while mapped
// stays readable to whoever maps it.
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <span>
#include <string>
#include <string_view>

#include "platform/platform.hpp"

namespace cadeng::core {

class Kept {
public:
    /// The kept data in `folder`, made where it is not.
    explicit Kept(std::string folder);
    const std::string& folder() const { return folder_; }
    /// Whether `key` is one a file is kept by: a SHA-256 in hex.
    static bool is_key(std::string_view key);
    /// `bytes` under `key`, in place of what was.
    void hold(std::string_view key, std::span<const std::uint8_t> bytes) const;
    /// The file at `from` under `key`, copied from where it is, in place of what was: a file a run wrote, which a program's child may have left anything in place of. No file there is held as no bytes; false, and nothing held, where what is there is no file (platform.hpp `open_file`: a link is not followed, a pipe not opened).
    bool hold_file(std::string_view key, const std::string& from) const;
    /// Whether it holds `key`, touched where it does.
    bool has(std::string_view key) const;
    /// The bytes under `key`, mapped and touched; false where it holds none.
    bool map(std::string_view key, platform::Mapped& into) const;
    /// What nobody named for an hour, what dead writers left, and the oldest named past the cap, with `room` bytes more left free under it.
    void sweep(std::size_t room = 0) const;

private:
    /// `size` bytes under `key`, written by `whole` to the temporary name it is handed and moved to the key's, as platform.hpp `write_whole` writes.
    void write(std::string_view key, std::size_t size, const std::function<void(const std::string& path, const std::string& temp)>& whole) const;
    std::string folder_;
    std::size_t cap_;
};

}  // namespace cadeng::core
