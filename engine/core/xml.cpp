// XML as saxes reads it (core/xml.hpp).
#include "core/xml.hpp"

#include <cerrno>
#include <cstdint>
#include <cstdlib>
#include <stdexcept>
#include <unordered_set>

namespace cadeng {

namespace {

void put_utf8(std::string& out, std::uint32_t c) {
    if (c < 0x80) {
        out += static_cast<char>(c);
    } else if (c < 0x800) {
        out += static_cast<char>(0xC0 | (c >> 6));
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else if (c < 0x10000) {
        out += static_cast<char>(0xE0 | (c >> 12));
        out += static_cast<char>(0x80 | ((c >> 6) & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else {
        out += static_cast<char>(0xF0 | (c >> 18));
        out += static_cast<char>(0x80 | ((c >> 12) & 0x3F));
        out += static_cast<char>(0x80 | ((c >> 6) & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    }
}

}  // namespace

const std::string* attribute(const XmlAttributes& a, std::string_view key) {
    for (const auto& [k, v] : a)
        if (k == key) return &v;
    return nullptr;
}

void parse_xml(std::string_view x, const std::function<void(std::string_view, const XmlAttributes&)>& open, const std::function<void(std::string_view)>& close, const std::function<void(std::string_view)>& text) {
    std::size_t i = 0;
    const auto fail = [](const char* why) { throw std::runtime_error(why); };
    const auto name_char = [](char c) { return !(c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/' || c == '>' || c == '=' || c == '<' || c == '"' || c == '\''); };
    const auto skip_space = [&] {
        while (i < x.size() && (x[i] == ' ' || x[i] == '\t' || x[i] == '\n' || x[i] == '\r')) ++i;
    };
    // A reference (`amp`, `#x41`) read into `out`.
    const auto reference = [&](std::string_view ref, std::string& out) {
        if (ref == "amp") out += '&';
        else if (ref == "lt") out += '<';
        else if (ref == "gt") out += '>';
        else if (ref == "quot") out += '"';
        else if (ref == "apos") out += '\'';
        else if (ref.size() > 1 && ref[0] == '#') {
            const bool hex = ref[1] == 'x';
            const std::string_view digits = ref.substr(hex ? 2 : 1);
            if (digits.empty()) fail("malformed character entity");
            for (const char ch : digits) {
                const bool ok = hex ? ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'))
                                    : (ch >= '0' && ch <= '9');
                if (!ok) fail("malformed character entity");
            }
            const std::string digits_s(digits);
            errno = 0;
            char* end = nullptr;
            const unsigned long c32 = std::strtoul(digits_s.c_str(), &end, hex ? 16 : 10);
            if (errno != 0 || *end || c32 == 0 || c32 > 0x10FFFF || (c32 >= 0xD800 && c32 <= 0xDFFF)) fail("malformed character entity");
            put_utf8(out, static_cast<std::uint32_t>(c32));
        } else {
            fail("undefined entity");
        }
    };
    std::vector<std::string> open_elements;
    while (i < x.size()) {
        if (x[i] != '<') {
            const std::size_t e = std::min(x.find('<', i), x.size());
            if (text && !open_elements.empty()) {
                std::string t;
                for (std::size_t k = i; k < e; ++k) {
                    if (x[k] == '\r') {
                        t += '\n';
                        if (k + 1 < e && x[k + 1] == '\n') ++k;
                    } else if (x[k] == '&') {
                        const std::size_t s = x.find(';', k + 1);
                        if (s == std::string_view::npos || s >= e) fail("unterminated entity");
                        reference(x.substr(k + 1, s - k - 1), t);
                        k = s;
                    } else {
                        t += x[k];
                    }
                }
                text(t);
            }
            i = e;
            continue;
        }
        if (x.substr(i, 4) == "<!--") {
            const std::size_t e = x.find("-->", i + 4);
            if (e == std::string_view::npos) fail("unclosed comment");
            i = e + 3;
        } else if (x.substr(i, 9) == "<![CDATA[") {
            const std::size_t e = x.find("]]>", i + 9);
            if (e == std::string_view::npos) fail("unclosed CDATA");
            if (text && !open_elements.empty()) {
                std::string t;
                t.reserve(e - (i + 9));
                for (std::size_t k = i + 9; k < e; ++k) {
                    if (x[k] == '\r') {
                        t += '\n';
                        if (k + 1 < e && x[k + 1] == '\n') ++k;
                    } else {
                        t += x[k];
                    }
                }
                text(t);
            }
            i = e + 3;
        } else if (x.substr(i, 2) == "<?") {
            const std::size_t e = x.find("?>", i + 2);
            if (e == std::string_view::npos) fail("unclosed processing instruction");
            i = e + 2;
        } else if (x.substr(i, 2) == "<!") {
            // A doctype, its internal subset in brackets.
            int depth = 0;
            for (++i; i < x.size(); ++i) {
                if (x[i] == '[') ++depth;
                else if (x[i] == ']') --depth;
                else if (x[i] == '>' && depth <= 0) break;
            }
            if (i >= x.size()) fail("unclosed doctype");
            ++i;
        } else if (x.substr(i, 2) == "</") {
            i += 2;
            const std::size_t s = i;
            while (i < x.size() && name_char(x[i])) ++i;
            const std::string_view name = x.substr(s, i - s);
            skip_space();
            if (i >= x.size() || x[i] != '>') fail("unclosed tag");
            ++i;
            if (open_elements.empty() || open_elements.back() != name) fail("unmatched closing tag");
            open_elements.pop_back();
            close(name);
        } else {
            ++i;
            const std::size_t s = i;
            while (i < x.size() && name_char(x[i])) ++i;
            if (i == s) fail("disallowed character in tag name");
            const std::string name(x.substr(s, i - s));
            XmlAttributes attributes;
            // Past a few attributes, one met again is looked for among a set of those before it: a tag of 200,000 took 17 s.
            std::unordered_set<std::string> seen;
            bool closed = false;
            for (;;) {
                skip_space();
                if (i >= x.size()) fail("unclosed tag");
                if (x[i] == '>') {
                    ++i;
                    break;
                }
                if (x[i] == '/' && i + 1 < x.size() && x[i + 1] == '>') {
                    i += 2;
                    closed = true;
                    break;
                }
                const std::size_t a = i;
                while (i < x.size() && name_char(x[i])) ++i;
                if (i == a) fail("disallowed character in attribute name");
                const std::string key(x.substr(a, i - a));
                skip_space();
                if (i >= x.size() || x[i] != '=') fail("attribute without value");
                ++i;
                skip_space();
                if (i >= x.size() || (x[i] != '"' && x[i] != '\'')) fail("unquoted attribute value");
                const char q = x[i++];
                const std::size_t end_q = x.find(q, i);
                if (end_q == std::string_view::npos) fail("unclosed attribute value");
                std::string value;
                for (; i < end_q; ++i) {
                    const char c = x[i];
                    if (c == '<') fail("disallowed character in attribute value");
                    if (c == '\r') {
                        value += ' ';
                        if (i + 1 < end_q && x[i + 1] == '\n') ++i;
                    } else if (c == '\t' || c == '\n') {
                        value += ' ';
                    } else if (c == '&') {
                        const std::size_t e = x.find(';', i + 1);
                        if (e == std::string_view::npos || e >= end_q) fail("unterminated entity");
                        const std::string_view ref = x.substr(i + 1, e - i - 1);
                        if (ref.find('<') != std::string_view::npos) fail("disallowed character in attribute value");
                        reference(ref, value);
                        i = e;
                    } else {
                        value += c;
                    }
                }
                ++i;
                if (attributes.size() < 8) {
                    for (const auto& [k, _] : attributes)
                        if (k == key) fail("duplicate attribute");
                } else {
                    if (seen.empty())
                        for (const auto& [k, _] : attributes) seen.insert(k);
                    if (!seen.insert(key).second) fail("duplicate attribute");
                }
                attributes.emplace_back(key, std::move(value));
            }
            open(name, attributes);
            if (closed) close(name);
            else open_elements.push_back(name);
        }
    }
    if (!open_elements.empty()) fail("unclosed tag");
}


}  // namespace cadeng
