// PNG and JPEG decoding and encoding (core/images.cpp).
// PNGs decode to 8-bit RGBA (palettes with transparency keep alpha; 16-bit
// samples take the high byte; sub-8-bit depths expand to 0-255) and encode as
// one unfiltered IDAT. JPEGs use libjpeg-turbo with 4:4:4 chroma when encoding.
#pragma once

#include <cstdint>
#include <span>
#include <string>
#include <vector>

namespace cadeng {

/// A picture read: RGBA, 8 bits a channel, and whether it has transparency.
struct Pixels {
    std::size_t width = 0;
    std::size_t height = 0;
    std::vector<std::uint8_t> rgba;
    bool alpha = false;
};

/// A PNG read, or false with why it could not be.
bool read_png(std::span<const std::uint8_t> bytes, Pixels& out, std::string& why);
/// A JPEG read, or false with why it could not be; where `longest` is given, decoded at the largest eighth of its size (as libjpeg-turbo scales while it decodes) whose longer side is no more than `longest` px, an eighth where none is.
bool read_jpeg(std::span<const std::uint8_t> bytes, Pixels& out, std::string& why, std::size_t longest = 0);
/// A PNG of 8-bit rows of `channels` (3, RGB, or 4, RGBA) a pixel.
std::vector<std::uint8_t> write_png(const std::uint8_t* pixels, std::size_t width, std::size_t height, int channels);
/// A JPEG of RGBA rows at `quality`, its alpha left out.
std::vector<std::uint8_t> write_jpeg(const std::uint8_t* rgba, std::size_t width, std::size_t height, int quality);

}  // namespace cadeng
