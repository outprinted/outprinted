#include "core/frames.hpp"

#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include <cstring>
#include <stdexcept>

namespace cadeng::core {

namespace {

/// The most a frame's head or body may be: what a job's arguments, a picture among them, come to and more.
constexpr std::size_t MOST = std::size_t(1) << 31;

std::size_t length_at(const std::uint8_t* p) { return (std::size_t(p[0]) << 24) | (std::size_t(p[1]) << 16) | (std::size_t(p[2]) << 8) | p[3]; }

/// The body's size a head says, 0 where it says none.
std::size_t size_of(const rapidjson::Document& head) {
    if (!head.IsObject()) throw std::invalid_argument("a frame's head that is no object");
    const auto it = head.FindMember("size");
    if (it == head.MemberEnd()) return 0;
    if (!it->value.IsUint64() || it->value.GetUint64() > MOST) throw std::invalid_argument("a frame's size that is no size");
    return static_cast<std::size_t>(it->value.GetUint64());
}

}  // namespace

std::vector<std::uint8_t> framed(std::string_view head, std::span<const std::uint8_t> body) {
    std::vector<std::uint8_t> out(4 + head.size() + body.size());
    const std::size_t n = head.size();
    out[0] = static_cast<std::uint8_t>(n >> 24);
    out[1] = static_cast<std::uint8_t>(n >> 16);
    out[2] = static_cast<std::uint8_t>(n >> 8);
    out[3] = static_cast<std::uint8_t>(n);
    std::memcpy(out.data() + 4, head.data(), n);
    if (!body.empty()) std::memcpy(out.data() + 4 + n, body.data(), body.size());
    return out;
}

bool read_frame(int fd, Frame& frame) {
    std::uint8_t length[4];
    if (!platform::read_all(fd, length, 4)) return false;
    const std::size_t n = length_at(length);
    if (n > MOST) throw std::invalid_argument("a frame's head too long");
    std::string head(n, '\0');
    if (!platform::read_all(fd, head.data(), n)) return false;
    // Not by recursion: a child writes what it likes on its stream, and a head nested a million deep ended the engine.
    frame.head.Parse<rapidjson::kParseIterativeFlag>(head.data(), head.size());
    if (frame.head.HasParseError()) throw std::invalid_argument("a frame's head that is not JSON");
    frame.body.resize(size_of(frame.head));
    return platform::read_all(fd, frame.body.data(), frame.body.size());
}

Conn::Conn(platform::Fd fd) : fd_(std::move(fd)) { platform::nonblocking(fd_.get()); }

bool Conn::pull() {
    std::uint8_t buf[1 << 16];
    for (;;) {
        const long n = platform::read_some(fd_.get(), buf, sizeof buf);
        if (n == 0) return false;
        if (n < 0) return true;
        in_.insert(in_.end(), buf, buf + n);
    }
}

bool Conn::next(Frame& frame) {
    const std::size_t have = in_.size() - in_at_;
    if (have < 4) return false;
    const std::uint8_t* at = in_.data() + in_at_;
    const std::size_t n = length_at(at);
    if (n > MOST) throw std::invalid_argument("a frame's head too long");
    if (have < 4 + n) return false;
    frame.head.Parse<rapidjson::kParseIterativeFlag>(reinterpret_cast<const char*>(at + 4), n);
    if (frame.head.HasParseError()) throw std::invalid_argument("a frame's head that is not JSON");
    const std::size_t size = size_of(frame.head);
    if (have < 4 + n + size) return false;
    frame.body.assign(at + 4 + n, at + 4 + n + size);
    in_at_ += 4 + n + size;
    if (in_at_ == in_.size()) {
        in_.clear();
        in_at_ = 0;
    } else if (in_at_ > (1 << 20)) {
        in_.erase(in_.begin(), in_.begin() + static_cast<std::ptrdiff_t>(in_at_));
        in_at_ = 0;
    }
    return true;
}

void Conn::send(std::string_view head, std::span<const std::uint8_t> body) {
    const auto bytes = framed(head, body);
    out_.insert(out_.end(), bytes.begin(), bytes.end());
}

bool Conn::push() {
    while (out_at_ < out_.size()) {
        long w;
        try {
            w = platform::write_some(fd_.get(), out_.data() + out_at_, out_.size() - out_at_);
        } catch (const platform::Failed&) {
            return false;
        }
        if (w < 0) return true;
        out_at_ += static_cast<std::size_t>(w);
    }
    out_.clear();
    out_at_ = 0;
    return true;
}

std::string text(const rapidjson::Value& head) {
    rapidjson::StringBuffer s;
    rapidjson::Writer<rapidjson::StringBuffer> w(s);
    head.Accept(w);
    return {s.GetString(), s.GetSize()};
}

}  // namespace cadeng::core
