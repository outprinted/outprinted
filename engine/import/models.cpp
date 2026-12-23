// A model file read as models.hpp says: a mesh's text as UTF-8, split at ASCII whitespace, each
// number a decimal (core/text.hpp), each corner a float32.
#include "models.hpp"

#include "core/text.hpp"
#include "core/threemf.hpp"
#include "cad/pictures.hpp"
#include "cad/solids.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>

#include "inspect.hpp"

namespace import {
namespace {

using cadeng::is_space;
using cadeng::is_word;
using cadeng::MeshData;
using cadeng::MeshP;
using cadeng::NaN;
using cadeng::number_of;
using cadeng::number_text;
using cadeng::Out;
using cadeng::trim;

std::string format_name(const std::string& f) {
    if (f == "step") return "STEP";
    if (f == "iges") return "IGES";
    if (f == "brep") return "OpenCascade BREP";
    if (f == "stl") return "STL";
    if (f == "obj") return "OBJ";
    if (f == "off") return "OFF";
    return "3MF";
}

bool solid(const std::string& f) { return f == "step" || f == "iges" || f == "brep"; }

/// A mesh of corners, each made a float32, and its triangles' colors (none: all none).
MeshP mesh_of(const std::vector<double>& xyz, const std::vector<cadeng::Color>& colors = {}) {
    MeshData m;
    m.count = xyz.size() / 9;
    m.tris.resize(m.count * 9);
    for (std::size_t i = 0; i < m.count * 9; ++i) m.tris[i] = cadeng::f32(xyz[i]);
    m.colors = colors;
    m.colors.resize(m.count, 0);
    return cadeng::make(std::move(m));
}

/// The bytes as UTF-8 text, a byte-order mark first left out.
std::string_view text_of(std::span<const std::uint8_t> bytes) {
    std::string_view s(reinterpret_cast<const char*>(bytes.data()), bytes.size());
    if (s.starts_with("\xEF\xBB\xBF")) s.remove_prefix(3);
    return s;
}


/// A text file's triangles held to the most a model file is read into, before more are made: a text names one in a few
/// bytes, an OBJ's face of many corners in two each.
void within(std::size_t triangles) {
    if (triangles > cadeng::MOST_READ_TRIANGLES) throw std::runtime_error("its faces make more than the " + std::to_string(cadeng::MOST_READ_TRIANGLES) + " triangles this reads");
}

/// Text split at each run of whitespace: an empty text one empty piece.
std::vector<std::string_view> split_space(std::string_view s) {
    std::vector<std::string_view> out;
    std::size_t start = 0, i = 0;
    while (i < s.size()) {
        if (!is_space(s[i])) {
            ++i;
            continue;
        }
        std::size_t e = i;
        while (e < s.size() && is_space(s[e])) ++e;
        out.push_back(s.substr(start, i - start));
        start = i = e;
    }
    out.push_back(s.substr(start));
    return out;
}

/// The whole number an OBJ face's corner starts with ("7/2/5" is 7), NaN where it starts with none.
double corner_index(std::string_view c) {
    if (c.starts_with('+')) c.remove_prefix(1);
    long long i = 0;
    const auto r = std::from_chars(c.data(), c.data() + c.size(), i);
    return r.ec == std::errc{} ? static_cast<double>(i) : NaN;
}

struct Parsed {
    std::string name;
    MeshP mesh;
    MeshP cut;
    bool elsewhere = false;
    bool painted = false;
};

std::vector<Parsed> parse_stl(std::span<const std::uint8_t> bytes) {
    if (bytes.size() >= 84) {
        std::uint32_t n;
        std::memcpy(&n, bytes.data() + 80, 4);
        if (84 + static_cast<std::uint64_t>(n) * 50 == bytes.size()) {
            if (n > cadeng::MOST_READ_TRIANGLES) throw std::runtime_error("it holds " + std::to_string(n) + " triangles, more than the " + std::to_string(cadeng::MOST_READ_TRIANGLES) + " this reads");
            std::vector<double> xyz(static_cast<std::size_t>(n) * 9);
            for (std::size_t t = 0; t < n; ++t)
                for (int k = 0; k < 9; ++k) {
                    float f;
                    std::memcpy(&f, bytes.data() + 84 + t * 50 + 12 + k * 4, 4);
                    xyz[t * 9 + k] = f;
                }
            return {{"", mesh_of(xyz)}};
        }
    }
    const std::string_view text = text_of(bytes);
    // /^\s*solid\b/
    std::size_t i = 0;
    while (i < text.size() && is_space(text[i])) ++i;
    if (!(text.substr(i, 5) == "solid" && (i + 5 >= text.size() || !is_word(text[i + 5])))) throw std::runtime_error("neither a binary STL nor one in text");
    std::vector<Parsed> out;
    // /solid\b([^\n]*)\n([\s\S]*?)endsolid/g
    std::size_t at = 0, vertices = 0;
    for (;;) {
        std::size_t s = std::string_view::npos;
        for (std::size_t k = text.find("solid", at); k != std::string_view::npos; k = text.find("solid", k + 1)) {
            const std::size_t after = k + 5;
            if (after < text.size() && is_word(text[after])) continue;
            // A "solid" with no line break after it, or no "endsolid" after that, is followed by none that has one: each
            // one tried on searched the rest of the file again, and 1.5 MB of "solid" lines took a minute.
            const std::size_t nl = text.find('\n', after);
            if (nl == std::string_view::npos || text.find("endsolid", nl + 1) == std::string_view::npos) break;
            s = k;
            break;
        }
        if (s == std::string_view::npos) break;
        const std::size_t nl = text.find('\n', s + 5);
        const std::size_t end = text.find("endsolid", nl + 1);
        const std::string_view name = text.substr(s + 5, nl - s - 5);
        const std::string_view block = text.substr(nl + 1, end - nl - 1);
        std::vector<double> xyz;
        // /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g
        for (std::size_t v = block.find("vertex"); v != std::string_view::npos;) {
            std::size_t p = v + 6;
            std::string_view tokens[3];
            bool ok = true;
            for (auto& tok : tokens) {
                std::size_t ws = 0;
                for (; p < block.size() && is_space(block[p]); ++p) ++ws;
                if (!ws) {
                    ok = false;
                    break;
                }
                const std::size_t q = p;
                while (p < block.size() && !is_space(block[p])) ++p;
                if (p == q) {
                    ok = false;
                    break;
                }
                tok = block.substr(q, p - q);
            }
            if (!ok) {
                v = block.find("vertex", v + 1);
                continue;
            }
            within(++vertices / 3);
            for (const auto& tok : tokens) xyz.push_back(number_of(tok));
            v = block.find("vertex", p);
        }
        for (const double x : xyz)
            if (!std::isfinite(x)) throw std::runtime_error("a vertex that is not three numbers");
        xyz.resize(xyz.size() - xyz.size() % 9);
        out.push_back({std::string(trim(name)), mesh_of(xyz)});
        at = end + 8;
    }
    return out;
}

/// Text split at each "\n".
std::vector<std::string_view> lines_of(std::string_view s) {
    std::vector<std::string_view> out;
    std::size_t start = 0;
    for (std::size_t nl; (nl = s.find('\n', start)) != std::string_view::npos; start = nl + 1) out.push_back(s.substr(start, nl - start));
    out.push_back(s.substr(start));
    return out;
}

std::vector<Parsed> parse_obj(std::string_view text) {
    std::vector<double> v;
    std::vector<std::pair<std::string, std::vector<double>>> out;
    std::pair<std::string, std::vector<double>> current;
    std::size_t made = 0;
    const auto start = [&](std::string name) {
        if (!current.second.empty()) out.push_back(std::move(current));
        current = {std::move(name), {}};
    };
    for (const std::string_view raw : lines_of(text)) {
        const std::string_view line = trim(raw);
        if (line.starts_with("v ")) {
            const auto w = split_space(trim(line.substr(2)));
            for (std::size_t k = 0; k < 3; ++k) v.push_back(k < w.size() ? number_of(w[k]) : NaN);
        } else if (line.starts_with("f ")) {
            const double vertices = static_cast<double>(v.size()) / 3;
            std::vector<double> corners;
            for (const std::string_view c : split_space(trim(line.substr(2)))) {
                const double i = corner_index(c);
                corners.push_back(i < 0 ? vertices + i : i - 1);
            }
            for (const double i : corners)
                if (!(i >= 0 && i < vertices)) throw std::runtime_error("a face names a vertex that is not there (" + std::string(line) + ")");
            if (corners.size() > 2) within(made += corners.size() - 2);
            for (std::size_t k = 1; k + 1 < corners.size(); ++k)
                for (const double i : {corners[0], corners[k], corners[k + 1]})
                    for (int d = 0; d < 3; ++d) current.second.push_back(v[static_cast<std::size_t>(i) * 3 + d]);
        } else if (line.size() >= 2 && (line[0] == 'o' || line[0] == 'g') && is_space(line[1])) {
            start(std::string(trim(line.substr(2))));
        }
    }
    start("");
    std::vector<Parsed> parsed;
    for (auto& [name, xyz] : out) parsed.push_back({name, mesh_of(xyz)});
    return parsed;
}

/// A face's color in an OFF file: its three numbers, as bytes where any is past 1, else as fractions.
std::string off_color(const std::vector<double>& rgb) {
    const double scale = rgb[0] > 1 || rgb[1] > 1 || rgb[2] > 1 ? 1 : 255;
    // A NaN, a word where a number should be, is none of the color.
    const auto byte = [&](int k) { return static_cast<int>(std::round(std::fmin(255, std::fmax(0, rgb[static_cast<std::size_t>(k)] * scale)))); };
    return cadeng::color_hex(byte(0), byte(1), byte(2));
}

/// `xs` from `a` up to `b`, each whole, counted from the end where negative, NaN as 0.
std::vector<double> slice(const std::vector<double>& xs, double a, double b = std::numeric_limits<double>::infinity()) {
    const auto at = [&](double i) {
        const double n = static_cast<double>(xs.size());
        if (std::isnan(i)) return 0.0;
        i = std::trunc(i);
        return i < 0 ? std::max(0.0, n + i) : std::min(n, i);
    };
    const double s = at(a), e = at(b);
    return e > s ? std::vector<double>(xs.begin() + static_cast<std::ptrdiff_t>(s), xs.begin() + static_cast<std::ptrdiff_t>(e)) : std::vector<double>();
}

std::vector<Parsed> parse_off(std::string_view text) {
    std::vector<std::string> lines;
    for (const std::string_view raw : lines_of(text)) {
        // .replace(/#.*/, ""): from a # to the line's end, which a line terminator ends first.
        std::string_view l = raw;
        const std::size_t hash = l.find('#');
        if (hash != std::string_view::npos) {
            std::size_t e = hash;
            while (e < l.size() && l[e] != '\r' && !l.substr(e).starts_with("\xE2\x80\xA8") && !l.substr(e).starts_with("\xE2\x80\xA9")) ++e;
            const std::string kept = std::string(l.substr(0, hash)) + std::string(l.substr(e));
            const std::string_view t = trim(kept);
            if (!t.empty()) lines.emplace_back(t);
            continue;
        }
        const std::string_view t = trim(l);
        if (!t.empty()) lines.emplace_back(t);
    }
    std::size_t at = 0;
    const auto line = [&](std::size_t i) -> std::string_view { return i < lines.size() ? std::string_view(lines[i]) : std::string_view(); };
    // /^[A-Z]*OFF\b/: the uppercase letters it starts with, ending in OFF before a word's end.
    if (!lines.empty()) {
        const std::string& first = lines[0];
        std::size_t run = 0;
        while (run < first.size() && first[run] >= 'A' && first[run] <= 'Z') ++run;
        bool header = false;
        for (std::size_t e = run; e >= 3; --e)
            if (first.compare(e - 3, 3, "OFF") == 0 && (e >= first.size() || !is_word(first[e]))) {
                header = true;
                break;
            }
        if (header) {
            // .replace(/^[A-Z]*OFF/, ""): through the last OFF of the run.
            std::size_t cut = 0;
            for (std::size_t e = run; e >= 3; --e)
                if (first.compare(e - 3, 3, "OFF") == 0) {
                    cut = e;
                    break;
                }
            const std::string rest(trim(std::string_view(first).substr(cut)));
            if (!rest.empty()) lines[0] = rest;
            else ++at;
        }
    }
    std::vector<double> counts;
    for (const auto w : split_space(line(at++))) counts.push_back(number_of(w));
    const double nv = counts.size() > 0 ? counts[0] : NaN, nf = counts.size() > 1 ? counts[1] : NaN;
    if (!(nv >= 0 && nf >= 0)) throw std::runtime_error("no vertex and face counts after the OFF line");
    std::vector<double> v;
    // The counts are the file's word: a file that ends before them is refused, not read on through as many empty lines as
    // they say. A count of 10^12, in a file of 30 bytes, took the engine past its memory.
    const auto more = [&](const char* of, double count) {
        if (at >= lines.size()) throw std::runtime_error("the file ends before its " + number_text(count) + " " + of + " do");
    };
    for (double i = 0; i < nv; ++i) {
        more("vertices", nv);
        const auto w = split_space(line(at++));
        for (std::size_t k = 0; k < 3 && k < w.size(); ++k) v.push_back(number_of(w[k]));
    }
    std::vector<double> xyz;
    std::vector<cadeng::Color> colors;
    const auto vertex = [&](double i, int d) {
        const double k = i * 3 + d;
        return std::isfinite(k) && k >= 0 && std::trunc(k) == k && k < static_cast<double>(v.size()) ? v[static_cast<std::size_t>(k)] : NaN;
    };
    for (double f = 0; f < nf; ++f) {
        more("faces", nf);
        std::vector<double> w;
        for (const auto s : split_space(line(at++))) w.push_back(number_of(s));
        const double n = w.empty() ? NaN : w[0];
        const std::vector<double> corners = slice(w, 1, 1 + n);
        bool bad = corners.size() < 3;
        for (const double i : corners) bad = bad || !(i >= 0 && i < nv);
        if (bad) throw std::runtime_error("face " + number_text(f + 1) + " names a vertex that is not there");
        // A face that says more corners than its line lists was made a triangle of no vertices for each one missing: one
        // that said 10^12 took the engine past its memory.
        if (!(static_cast<double>(corners.size()) >= n)) throw std::runtime_error("face " + number_text(f + 1) + " lists " + std::to_string(corners.size()) + " of the " + number_text(n) + " corners it says it has");
        within(colors.size() + corners.size() - 2);
        const std::vector<double> rest = slice(w, 1 + n);
        const cadeng::Color color = rest.size() >= 3 ? cadeng::color_of(off_color(rest)) : 0;
        for (double k = 1; k + 1 < n; ++k) {
            const auto corner = [&](double c) { return c >= 0 && c < static_cast<double>(corners.size()) && std::trunc(c) == c ? corners[static_cast<std::size_t>(c)] : NaN; };
            for (const double i : {corner(0), corner(k), corner(k + 1)})
                for (int d = 0; d < 3; ++d) xyz.push_back(vertex(i, d));
            colors.push_back(color);
        }
    }
    return {{"", mesh_of(xyz, colors)}};
}

std::vector<Parsed> parse_3mf(std::span<const std::uint8_t> bytes) {
    std::vector<Parsed> out;
    for (const cadeng::Read3MFObject& o : cadeng::read_3mf(bytes)) out.push_back({o.name, o.mesh, o.cut, o.elsewhere, o.painted});
    return out;
}


double signed_volume(const cadeng::Mesh& m) {
    double v = 0;
    for (std::size_t t = 0; t < m.count; ++t) v += cadeng::tet_volume(m.tris.data(), t);
    return v;
}

/// A mesh turned inside out: each triangle's second and third corners swapped.
MeshP flipped(const cadeng::Mesh& m) {
    MeshData d = m;
    for (std::size_t t = 0; t < m.count; ++t)
        for (int k = 0; k < 3; ++k) std::swap(d.tris[t * 9 + 3 + k], d.tris[t * 9 + 6 + k]);
    return cadeng::make(std::move(d));
}

/// The objects of a build of the file, as its bodies.
Read built_read(const std::vector<MeshP>& objects, const std::string& format) {
    if (objects.empty()) return "the " + format_name(format) + " file holds no solids, only curves or empty products";
    ModelRead r{format, {}, false};
    for (std::size_t at = 0; at < objects.size(); ++at) r.bodies.push_back({static_cast<int>(at), objects[at]->name.value_or(""), cadeng::dominant_color(*objects[at]), objects[at], false});
    return r;
}

/// A mesh file's bytes read in its format.
Read read_model(std::span<const std::uint8_t> bytes, const std::string& format) {
    std::vector<Parsed> bodies;
    try {
        bodies = format == "stl" ? parse_stl(bytes) : format == "obj" ? parse_obj(text_of(bytes)) : format == "off" ? parse_off(text_of(bytes)) : parse_3mf(bytes);
    } catch (const std::exception& e) {
        return "it is not a " + format_name(format) + " file this can read (" + e.what() + ")";
    }
    std::erase_if(bodies, [](const Parsed& b) { return b.mesh->count == 0; });
    bool plain = true;
    for (Parsed& b : bodies) {
        plain = plain && !b.elsewhere && !b.cut;
        if (!b.cut || !b.cut->count) continue;
        const MeshP cut = cad::solid_cut_mesh(*b.mesh, *b.cut, cadeng::dominant_color(*b.mesh));
        if (!cut) return (b.name.empty() ? std::string("an object") : b.name) + " has a negative volume, and one of the two is not a closed solid, so it cannot be cut from it: export STL from the slicer instead";
        b.mesh = cut;
    }
    if (bodies.empty()) return "the " + format_name(format) + " file holds no triangles";
    ModelRead read{format, {}, plain};
    for (const Parsed& b : bodies) read.bodies.push_back({std::nullopt, b.name, cadeng::dominant_color(*b.mesh), b.mesh, b.painted});
    return read;
}

}  // namespace

Read read_from(const cadeng::Value& source, const std::string& format, cadeng::Reader& reader) {
    if (!source.is_bytes()) return built_read(reader.meshes(source), format);
    if (solid(format)) return "a file of solids (" + format_name(format) + ") is read from the document's language's build of it, not from its bytes";
    return read_model(source.bytes(), format);
}



Out imported_model(cadeng::Job& job) {
    const cadeng::Value args = job.args();
    cadeng::Reader reader(job);
    const std::string format(args[1].string());
    const Read got = read_from(args[0], format, reader);
    if (const auto* error = std::get_if<std::string>(&got)) return Out::Object{{"error", *error}};
    const ModelRead& read = std::get<ModelRead>(got);
    const std::string header(args[2].string());
    const cadeng::Value opts = args[3];
    std::vector<bool> inverted;
    for (const Body& b : read.bodies) inverted.push_back(signed_volume(*b.mesh) < 0);
    const bool direct = opts["reads"].is_bool() && opts["reads"].boolean() && (solid(format) || (read.plain && read.bodies.size() == 1 && !inverted[0]));
    cadeng::Vec3 min = cadeng::lowest(), max = cadeng::highest();
    for (const Body& b : read.bodies)
        for (std::size_t t = 0; t < b.mesh->count; ++t) cadeng::grow_box(min, max, b.mesh->tris.data(), t);
    cadeng::Json pictures;
    if (opts["picture"].is_object()) {
        std::vector<MeshP> all;
        for (const Body& b : read.bodies) all.push_back(b.mesh);
        cad::PictureOptions pic_opts;
        pic_opts.sheet = true;
        const auto clamp_dim = [](const cadeng::Value& v, int fallback) {
            if (!v.is_number()) return fallback;
            const double n = v.number();
            return std::isfinite(n) ? std::clamp(static_cast<int>(std::round(n)), 1, 16384) : fallback;
        };
        pic_opts.width = clamp_dim(opts["picture"]["width"], pic_opts.width);
        pic_opts.height = clamp_dim(opts["picture"]["height"], pic_opts.height);
        pictures = cad::render_pictures(cadeng::concat(all), pic_opts);
    }
    Out::Array bodies, painted, stls;
    for (const Body& b : read.bodies) {
        Out::Object o;
        if (b.at) o.emplace_back("at", static_cast<double>(*b.at));
        o.emplace_back("name", b.name);
        o.emplace_back("color", b.color ? Out(cadeng::hex_of(b.color)) : Out(nullptr));
        bodies.push_back(std::move(o));
        if (b.painted) painted.emplace_back(b.name);
    }
    if (!direct)
        for (std::size_t i = 0; i < read.bodies.size(); ++i) stls.push_back(cadeng::Bytes{binary_stl(inverted[i] ? *flipped(*read.bodies[i].mesh) : *read.bodies[i].mesh, header)});
    Out::Object out{{"bodies", std::move(bodies)}, {"painted", std::move(painted)}, {"direct", direct}, {"stls", std::move(stls)}, {"min", cadeng::xyz<Out>(min)}, {"max", cadeng::xyz<Out>(max)}};
    if (opts["inspect"].is_object()) out.emplace_back("inspection", inspection_out(inspect_model(read.bodies, opts["inspect"])));
    if (pictures.is_array() && !pictures.items().empty()) out.emplace_back("picture", pictures.items()[0]);
    return out;
}

}  // namespace import
