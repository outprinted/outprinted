// Deterministic parallel ZIP writer and validated ZIP reader (zlib)
// (core/zip.cpp) used for 3MF packages and slicer project archives.
#pragma once

#include <cstdint>
#include <functional>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace cadeng {

/// A file of an archive: its name, UTF-8, and its bytes.
struct ZipFile {
    std::string name;
    std::vector<std::uint8_t> data;
};

/// The files as an archive, in their order, each name once, dated `mtime` (ms since 1970) where it is given, else now;
/// std::length_error past what a zip without zip64 holds (4 GiB, 65,535 files).
std::vector<std::uint8_t> zip(const std::vector<ZipFile>& files, std::optional<double> mtime = std::nullopt);

/// An archive's files, those `wanted` alone where it is given (the rest neither inflated nor checked), in the order its directory has them, a name met again keeping its first place and its last bytes; std::invalid_argument where it is no archive this reads (stored and deflated files alone), and where a file's place or sizes are past its bytes, it says it holds more than deflate makes of them, or the files wanted hold more than 2 GiB between them, each said before anything is inflated; and where a file is not the bytes its CRC-32 says.
std::vector<ZipFile> unzip(std::span<const std::uint8_t> bytes, const std::function<bool(std::string_view)>& wanted = {});

}  // namespace cadeng
