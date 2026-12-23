// SHA-256 as FIPS 180-4 has it (core/sha256.cpp): what a print's file is
// told apart by whatever its dates, made here so the engine links no
// cryptography library for the one hash it takes.
#pragma once

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <string_view>

namespace cadeng {

/// A SHA-256 of bytes given a piece at a time.
class Sha256 {
public:
    Sha256& update(std::span<const std::uint8_t> bytes);
    Sha256& update(std::string_view text);
    /// The digest of all that was given, as 64 lowercase hex digits; nothing may be given after.
    std::string hex();

private:
    std::array<std::uint32_t, 8> state_{0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    std::array<std::uint8_t, 64> block_{};
    std::size_t held_ = 0;
    std::uint64_t length_ = 0;
    void compress(const std::uint8_t* block);
};

}  // namespace cadeng
