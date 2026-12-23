// Shortest-digit decimal formatting, decimal parsing, ASCII trimming,
// `#rrggbb` colors, and TextDecoder-compatible UTF-8 decoding (core/text.cpp).
#pragma once

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace cadeng {

/// x in the shortest decimal digits that read back as it, without an exponent, at the end of `out`: -0 as 0, which no reader tells from 0; a NaN and the infinities as std::to_chars writes them.
void write_number(std::string& out, double x);
/// x in the shortest decimal digits that read back as it (write_number).
std::string number_text(double x);

/// Whether a byte is ASCII whitespace: a space, a tab, a line or a page break.
inline bool is_space(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
/// Whether a byte is an ASCII digit.
inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
/// Whether a byte is of a word, as a regular expression's `\w` is: an ASCII letter, a digit or an underscore.
inline bool is_word(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || is_digit(c) || c == '_'; }
/// Text with its ASCII letters uppercase.
std::string upper(std::string s);
/// Text without the ASCII whitespace it starts and ends with.
std::string_view trim(std::string_view s);

/// The decimal number text is, past the whitespace around it: a sign, digits with or without a point, an exponent; NaN where it is none (nothing, a word, a percent) or beyond a double's range.
double number_of(std::string_view text);

/// `#rrggbb` of a color's red, green and blue, each 0 to 255.
std::string color_hex(int r, int g, int b);
/// `#rrggbb`, lowercase, of the first six hex digits of a color's text past its `#`, which `hashless` text may go without (a 3MF's `#RRGGBBAA`, a slicer's `#rrggbb`); none where there are not six.
std::optional<std::string> color_hex(std::string_view text, bool hashless = false);

/// One UTF-8 code point decoded at `at` in `s`: its value, how many bytes it took (at least 1 when `at < s.size()`), and whether it was a valid UTF-8 sequence.
struct Utf8Step {
    std::uint32_t code = 0;
    std::size_t bytes = 0;
    bool valid = false;
};

inline Utf8Step utf8_next(std::string_view s, std::size_t at) {
    if (at >= s.size()) return {};
    const auto c = static_cast<unsigned char>(s[at]);
    if (c < 0x80) return {c, 1, true};
    std::size_t n = 0;
    std::uint32_t cp = 0;
    if ((c >> 5) == 6) n = 2, cp = c & 0x1F;
    else if ((c >> 4) == 14) n = 3, cp = c & 0x0F;
    else if ((c >> 3) == 30) n = 4, cp = c & 0x07;
    else return {c, 1, false};
    if (at + n > s.size()) return {c, 1, false};
    for (std::size_t k = 1; k < n; ++k) {
        const auto b = static_cast<unsigned char>(s[at + k]);
        if ((b & 0xC0) != 0x80) return {c, 1, false};
        cp = (cp << 6) | (b & 0x3F);
    }
    const bool ok = (n == 2 ? cp >= 0x80 : n == 3 ? (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) : (cp >= 0x10000 && cp <= 0x10FFFF));
    return {cp, n, ok};
}

/// UTF-8 text's code points; none where it is not UTF-8, or, where not `strict`, each byte of a sequence that is not UTF-8 one by itself, its value (a caption's cell each).
std::optional<std::vector<std::uint32_t>> code_points(std::string_view s, bool strict = true);

/// Bytes read as UTF-8 text, each ill-formed sequence, its maximal part, one U+FFFD (as a TextDecoder reads them, which the server reads the same files with); a byte-order mark first left out where `bom`.
std::string utf8_text(std::span<const std::uint8_t> bytes, bool bom = false);

}  // namespace cadeng
