// The engine's 5×7 pixel font (core/font.cpp): what a picture's captions and
// labels (cad/pictures.cpp) and a photo's grid numbers (core/picture.cpp) are
// lettered in, a character five dots wide and a dot's space after it.
#pragma once

#include <array>
#include <cstdint>
#include <span>

namespace cadeng {

/// A character's seven rows, the top first, five dots each, the leftmost the highest bit; none for one the font lacks.
const std::array<std::uint8_t, 7>* glyph(std::uint32_t c);

/// Each pixel of the dots of `points` lettered in the font, `scale` pixels a dot, a character `6 × scale` wide, a character
/// the font lacks a space: `dot(x, y)`, from the first character's top left.
template <typename Dot>
void letter(std::span<const std::uint32_t> points, int scale, Dot&& dot) {
    for (std::size_t k = 0; k < points.size(); ++k) {
        const auto* rows = glyph(points[k]);
        if (!rows) continue;
        for (int row = 0; row < 7; ++row)
            for (int col = 0; col < 5; ++col) {
                if (!((*rows)[static_cast<std::size_t>(row)] & (0x10 >> col))) continue;
                for (int dy = 0; dy < scale; ++dy)
                    for (int dx = 0; dx < scale; ++dx) dot((static_cast<int>(k) * 6 + col) * scale + dx, row * scale + dy);
            }
    }
}

}  // namespace cadeng
