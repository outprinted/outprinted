#include "core/font.hpp"

#include <optional>
#include <string_view>
#include <utility>

namespace cadeng {

namespace {

/// The characters a caption, a drawing's label and a grid's numbers use, each its seven rows as two hex digits.
constexpr std::pair<char, std::string_view> GLYPHS[] = {
    {'A', "0E11111F111111"}, {'B', "1E11111E11111E"}, {'C', "0E11101010110E"}, {'D', "1E11111111111E"}, {'E', "1F10101E10101F"}, {'F', "1F10101E101010"}, {'G', "0E11101711110F"},
    {'H', "1111111F111111"}, {'I', "0E04040404040E"}, {'J', "0702020202120C"}, {'K', "11121418141211"}, {'L', "1010101010101F"}, {'M', "111B1515111111"}, {'N', "11111915131111"},
    {'O', "0E11111111110E"}, {'P', "1E11111E101010"}, {'Q', "0E11111115120D"}, {'R', "1E11111E141211"}, {'S', "0F10100E01011E"}, {'T', "1F040404040404"}, {'U', "1111111111110E"},
    {'V', "11111111110A04"}, {'W', "1111111515150A"}, {'X', "11110A040A1111"}, {'Y', "11110A04040404"}, {'Z', "1F01020408101F"},
    {'0', "0E11131519110E"}, {'1', "040C040404040E"}, {'2', "0E11010204081F"}, {'3', "1F02040201110E"}, {'4', "02060A121F0202"},
    {'5', "1F101E0101110E"}, {'6', "0608101E11110E"}, {'7', "1F010204080808"}, {'8', "0E11110E11110E"}, {'9', "0E11110F01020C"},
    {'=', "00001F001F0000"}, {'.', "00000000000C0C"}, {'-', "0000001F000000"}, {'#', "0A0A1F0A1F0A0A"}, {',', "000000000C0408"}, {':', "000C0C000C0C00"},
    {'/', "00010204081000"}, {'(', "02040808080402"}, {')', "08040202020408"}, {'?', "0E110102040004"}, {'!', "04040404040004"}, {'%', "18190204081303"},
    {'+', "0004041F040400"}, {'\'', "0C040800000000"}, {'"', "0A0A0A00000000"}, {'<', "02040810080402"}, {'>', "08040201020408"},
    {'~', "00000815020000"}, {'_', "0000000000001F"}, {'*', "0004150E150400"}, {'&', "0C12140815120D"}, {';', "000C0C000C0408"},
};

}  // namespace

const std::array<std::uint8_t, 7>* glyph(std::uint32_t c) {
    static const auto table = [] {
        std::array<std::optional<std::array<std::uint8_t, 7>>, 128> t{};
        const auto hex = [](char d) { return d <= '9' ? d - '0' : d - 'A' + 10; };
        for (const auto& [ch, rows] : GLYPHS) {
            auto& g = t[static_cast<std::size_t>(ch)].emplace();
            for (std::size_t row = 0; row < 7; ++row) g[row] = static_cast<std::uint8_t>(hex(rows[row * 2]) * 16 + hex(rows[row * 2 + 1]));
        }
        return t;
    }();
    return c < table.size() && table[c] ? &*table[c] : nullptr;
}

}  // namespace cadeng
