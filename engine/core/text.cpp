#include "core/text.hpp"

#include <charconv>
#include <cmath>
#include <limits>

namespace cadeng {

void write_number(std::string& out, double x) {
    // The longest a double's shortest digits run without an exponent: a sign, "0." and 323 zeros before the 5 of the least subnormal.
    char buf[330];
    const auto r = std::to_chars(buf, buf + sizeof buf, x + 0.0, std::chars_format::fixed);
    out.append(buf, r.ptr);
}

std::string number_text(double x) {
    std::string out;
    write_number(out, x);
    return out;
}

std::string upper(std::string s) {
    for (char& c : s)
        if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
    return s;
}

std::string_view trim(std::string_view s) {
    while (!s.empty() && is_space(s.front())) s.remove_prefix(1);
    while (!s.empty() && is_space(s.back())) s.remove_suffix(1);
    return s;
}

double number_of(std::string_view text) {
    std::string_view s = trim(text);
    const bool plus = s.starts_with('+');
    if (plus) s.remove_prefix(1);
    // Digits or a point first, past one sign: from_chars would read "inf" and "nan" too, which are no decimal.
    const std::size_t lead = !plus && s.starts_with('-') ? 1 : 0;
    if (s.size() <= lead || !((s[lead] >= '0' && s[lead] <= '9') || s[lead] == '.')) return std::numeric_limits<double>::quiet_NaN();
    double v = 0;
    const auto r = std::from_chars(s.data(), s.data() + s.size(), v, std::chars_format::general);
    return r.ec == std::errc{} && r.ptr == s.data() + s.size() ? v : std::numeric_limits<double>::quiet_NaN();
}

std::string color_hex(int r, int g, int b) {
    static constexpr char DIGITS[] = "0123456789abcdef";
    std::string out = "#";
    for (const int c : {r, g, b}) out += DIGITS[(c >> 4) & 15], out += DIGITS[c & 15];
    return out;
}

std::optional<std::string> color_hex(std::string_view text, bool hashless) {
    if (text.starts_with('#')) text.remove_prefix(1);
    else if (!hashless) return std::nullopt;
    if (text.size() < 6) return std::nullopt;
    std::string out = "#";
    for (const char c : text.substr(0, 6)) {
        if (!(is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return std::nullopt;
        out += c >= 'A' && c <= 'F' ? static_cast<char>(c - 'A' + 'a') : c;
    }
    return out;
}

std::optional<std::vector<std::uint32_t>> code_points(std::string_view s, bool strict) {
    std::vector<std::uint32_t> out;
    for (std::size_t i = 0; i < s.size();) {
        const Utf8Step step = utf8_next(s, i);
        if (!step.valid && strict) return std::nullopt;
        out.push_back(step.code);
        i += step.bytes;
    }
    return out;
}

std::string utf8_text(std::span<const std::uint8_t> b, bool bom) {
    std::string out;
    out.reserve(b.size());
    std::size_t i = bom && b.size() >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF ? 3 : 0;
    const auto bad = [&] { out += "\xEF\xBF\xBD"; };
    while (i < b.size()) {
        const std::uint8_t c = b[i];
        if (c < 0x80) {
            out += static_cast<char>(c);
            ++i;
            continue;
        }
        // The WHATWG decoder: the bytes that may follow a lead, and how many.
        std::size_t need = 0;
        std::uint8_t lo = 0x80, hi = 0xBF;
        if (c >= 0xC2 && c <= 0xDF) need = 1;
        else if (c >= 0xE0 && c <= 0xEF) need = 2, lo = c == 0xE0 ? 0xA0 : 0x80, hi = c == 0xED ? 0x9F : 0xBF;
        else if (c >= 0xF0 && c <= 0xF4) need = 3, lo = c == 0xF0 ? 0x90 : 0x80, hi = c == 0xF4 ? 0x8F : 0xBF;
        else {
            bad();
            ++i;
            continue;
        }
        std::size_t k = 1;
        for (; k <= need; ++k) {
            if (i + k >= b.size()) break;
            const std::uint8_t n = b[i + k];
            if (n < (k == 1 ? lo : 0x80) || n > (k == 1 ? hi : 0xBF)) break;
        }
        if (k > need) {
            out.append(reinterpret_cast<const char*>(b.data() + i), need + 1);
            i += need + 1;
        } else {
            bad();
            i += k;
        }
    }
    return out;
}

}  // namespace cadeng
