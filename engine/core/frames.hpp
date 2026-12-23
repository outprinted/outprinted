// The engine's frames: four bytes of a JSON head's length, big-endian; the
// head; and, for a head with a `size`, that many bytes. What the server and
// the engine say to each other, and what a child is handed and answers, is a
// frame each.
#pragma once

#include <rapidjson/document.h>

#include <cstdint>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "platform/platform.hpp"

namespace cadeng::core {

struct Frame {
    rapidjson::Document head;
    std::vector<std::uint8_t> body;
};

/// A frame's bytes.
std::vector<std::uint8_t> framed(std::string_view head, std::span<const std::uint8_t> body = {});

/// A frame read whole from a descriptor, waiting as it must; false at its end.
bool read_frame(int fd, Frame& frame);

/// One end of a stream of frames, read and written as far as it will go each time.
class Conn {
public:
    explicit Conn(platform::Fd fd);
    int fd() const { return fd_.get(); }
    /// What there is to read, read; false once the other end is gone.
    bool pull();
    /// The next whole frame read, where there is one; std::invalid_argument for one that is no frame.
    bool next(Frame& frame);
    void send(std::string_view head, std::span<const std::uint8_t> body = {});
    /// What there is to write, written as far as it goes; false once the other end is gone.
    bool push();
    bool sending() const { return out_at_ < out_.size(); }

private:
    platform::Fd fd_;
    std::vector<std::uint8_t> in_;
    std::size_t in_at_ = 0;
    std::vector<std::uint8_t> out_;
    std::size_t out_at_ = 0;
};

/// A JSON text of `head`'s values: what a head is written as.
std::string text(const rapidjson::Value& head);

}  // namespace cadeng::core
