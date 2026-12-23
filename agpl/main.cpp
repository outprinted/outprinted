// print-agpl: what a print needs of the code ported from OrcaSlicer, asked as
// data: one request on its stdin, its answer on its stdout, and nothing else
// read or written. What OrcaSlicer says of each piece with supports off
// (support.hpp); each plate's layers (layers.hpp): its variable profile where
// it is asked for one, each point given added to it, and the layers the slicer
// cuts of it, or of the profile given, or of the process's own; and what is
// flushed out of each nozzle between the print's filaments (purge.hpp).
//
//   stdin: a line of JSON, then the corners of each mesh it counts, one mesh
//   after another, nine float32s a triangle in this machine's byte order
//     {"threads": n,
//      "meshes": [triangles, ...],
//      "supports": [{"meshes": [mesh, ...], "angle": degrees,
//                    "props"?: [mesh, ...], "blanks"?: [mesh, ...],
//                    "layer"?: mm, "line"?: mm, "cantilever"?: mm, "warn"?: mm}, ...],
//      "plates": [{"top": mm, "layers": [height, first], "nozzle": [min, max],
//                  "variable"?: {"pieces": [[mesh, z], ...], "points": [z, ...]},
//                  "profile"?: [z, thickness, ...]}, ...],
//      "purges"?: {"level": 0 | 1 | 2,
//                  "nozzles": [{"volume": mm³, "retracts": true | false, "retraction": mm, "dataset": n}, ...],
//                  "filaments": [{"color": "#RRGGBB", "support": true | false,
//                                 "retracts": true | false | null, "retraction": mm | null}, ...],
//                  "measured": ["the text of a file of measured colors", ...]}}
//   stdout: JSON
//     {"supports": [{"warning": "floating regions" | "floating cantilever" | null,
//                    "spots": [{"kind", "z", "at": [x, y], "area", "reach"?}, ...],
//                    "unread"?: true}, ...],
//      "plates": [{"profile": [z, thickness, ...] | null, "layers": [[bottom, top], ...]}, ...],
//      "purges": [[mm³, ...], ...]}
//
// A support's piece is its meshes joined, in their order, as it is laid out
// to print; "props" the supports made with it, each a solid that prints
// beside it, and "blanks" those laid into it while it prints, both holding
// up what lies over them; and the rest the process's layer height and line
// width and how far a cantilever reaches before it is one, and before it is
// warned of, its defaults in support.hpp. A plate's variable profile is of its pieces, each mesh raised by
// its z, null where the plate is no taller than its first layer, when the
// layers are cut of "profile" or the process's own as for a plate that asks
// for none. A purge's table is a nozzle's, from each filament to each, row by
// row. Numbers are written in the shortest digits that read back as
// the same double, one JSON has no word for as null. What is wrong with a
// request is said on stderr, and the program exits 1.
//
// Copyright (C) 2026 Contributors to print-agpl
// Incorporates code derived from OrcaSlicer (Copyright (C) 2026 OrcaSlicer
// Pte Ltd and contributors), Bambu Studio (Copyright (C) Bambu Lab),
// PrusaSlicer (Copyright (C) Prusa Research a.s.), and Slic3r (Copyright (C)
// Alessandro Ranellucci and contributors); see each module header.
//
// Modified 2026-12-10 by Contributors to print-agpl: validated numeric mesh
// counts, indices, and thread limits before narrowing conversions.
// Modified 2026-12-17 by Contributors to print-agpl: reads a piece's supports
// and blanks.
// Modified 2026-12-20 by Contributors to print-agpl: answers what is flushed
// between the filaments.
//
// Licensed under the GNU Affero General Public License, version 3 (see
// LICENSE beside this file), WITHOUT ANY WARRANTY.
#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#endif
#include <oneapi/tbb/global_control.h>
#include <oneapi/tbb/parallel_for.h>
#include <rapidjson/document.h>

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <vector>

#include "layers.hpp"
#include "purge.hpp"
#include "support.hpp"

namespace {

using namespace print_agpl;
using rapidjson::Value;

[[noreturn]] void wrong(const std::string& why) { throw std::runtime_error(why); }

const Value& member(const Value& v, const char* key) {
    if (!v.IsObject() || !v.HasMember(key)) wrong(std::string("the request has no ") + key);
    return v[key];
}
const Value& array(const Value& v) {
    if (!v.IsArray()) wrong("the request gives no list where it should");
    return v;
}
double number(const Value& v) {
    if (!v.IsNumber()) wrong("the request gives no number where it should");
    return v.GetDouble();
}
/// A length or a volume: far more than a printer has of either is no such thing, and more than an integer holds.
double amount(const Value& v) {
    const double n = number(v);
    if (!(std::abs(n) <= 1e6)) wrong("the request gives an amount no printer has");
    return n;
}
int whole(const Value& v) {
    if (!v.IsInt()) wrong("the request gives no whole number where it should");
    return v.GetInt();
}
bool yes(const Value& v) {
    if (!v.IsBool()) wrong("the request gives no yes or no where it should");
    return v.GetBool();
}
std::string text(const Value& v) {
    if (!v.IsString()) wrong("the request gives no text where it should");
    return {v.GetString(), v.GetStringLength()};
}
std::vector<double> numbers(const Value& v) {
    std::vector<double> out;
    for (const Value& x : array(v).GetArray()) out.push_back(number(x));
    return out;
}

void put_number(std::string& s, double v) {
    if (!std::isfinite(v)) {
        s += "null";
        return;
    }
    char b[32];
    const auto r = std::to_chars(b, b + sizeof b, v);
    s.append(b, r.ptr);
}
void put_numbers(std::string& s, const std::vector<double>& v) {
    s += '[';
    for (std::size_t i = 0; i < v.size(); ++i) {
        if (i) s += ',';
        put_number(s, v[i]);
    }
    s += ']';
}

/// The request's meshes: each one's corners, in what followed its line.
std::vector<std::span<const float>> meshes_of(const Value& counts, const std::vector<float>& corners) {
    std::vector<std::span<const float>> out;
    std::size_t at = 0;
    for (const Value& c : array(counts).GetArray()) {
        const double n = number(c);
        const std::size_t left = (corners.size() - at) / 9;
        if (!std::isfinite(n) || !(n >= 0 && n == std::floor(n)) || n > static_cast<double>(left)) wrong("the request's meshes have fewer corners than it counts");
        const auto count = static_cast<std::size_t>(n);
        if (count > left) wrong("the request's meshes have fewer corners than it counts");
        out.emplace_back(corners.data() + at, count * 9);
        at += count * 9;
    }
    if (at != corners.size()) wrong("the request's meshes have more corners than it counts");
    return out;
}

std::span<const float> mesh_at(const std::vector<std::span<const float>>& meshes, const Value& index) {
    const double i = number(index);
    if (!std::isfinite(i) || !(i >= 0 && i < static_cast<double>(meshes.size()) && i == std::floor(i))) wrong("the request names a mesh it does not have");
    return meshes[static_cast<std::size_t>(i)];
}

std::string answer(const Value& asked, const std::vector<std::span<const float>>& meshes) {
    std::string out = "{\"supports\":[";
    if (asked.HasMember("supports")) {
        const Value& supports = array(asked["supports"]);
        std::vector<std::vector<float>> pieces;
        std::vector<std::vector<std::span<const float>>> props, blanks;
        std::vector<double> angles;
        std::vector<SupportRules> rules;
        const auto each = [&](const Value& s, const char* key) {
            std::vector<std::span<const float>> solids;
            if (s.HasMember(key))
                for (const Value& m : array(s[key]).GetArray()) solids.push_back(mesh_at(meshes, m));
            return solids;
        };
        for (const Value& s : supports.GetArray()) {
            std::vector<float> joined;
            for (const Value& m : array(member(s, "meshes")).GetArray()) {
                const auto corners = mesh_at(meshes, m);
                joined.insert(joined.end(), corners.begin(), corners.end());
            }
            pieces.push_back(std::move(joined));
            props.push_back(each(s, "props"));
            blanks.push_back(each(s, "blanks"));
            const double angle = number(member(s, "angle"));
            if (!std::isfinite(angle) || !(angle > 0 && angle < 90)) wrong("support angle must be strictly between 0 and 90 degrees");
            angles.push_back(angle);
            SupportRules r;
            const auto positive_rule = [&](const char* key, double lo, double hi) {
                const double v = number(s[key]);
                if (!std::isfinite(v) || v < lo || v > hi) wrong(std::string("support rule ") + key + " is out of range");
                return v;
            };
            if (s.HasMember("layer")) r.layer = positive_rule("layer", 0.01, 10.0);
            if (s.HasMember("line")) r.line = positive_rule("line", 0.05, 10.0);
            if (s.HasMember("cantilever")) r.cantilever = positive_rule("cantilever", 0.0, 10000.0);
            if (s.HasMember("warn")) r.warn = positive_rule("warn", 0.0, 10000.0);
            rules.push_back(r);
        }
        std::vector<Support> said(pieces.size());
        tbb::parallel_for(std::size_t(0), pieces.size(), [&](std::size_t k) { said[k] = object_support(pieces[k], props[k], blanks[k], angles[k], rules[k]); });
        for (std::size_t k = 0; k < said.size(); ++k) {
            const Support& s = said[k];
            if (k) out += ',';
            out += "{\"warning\":";
            out += s.warning ? "\"" + *s.warning + "\"" : std::string("null");
            out += ",\"spots\":[";
            for (std::size_t i = 0; i < s.spots.size(); ++i) {
                const Spot& p = s.spots[i];
                if (i) out += ',';
                out += "{\"kind\":\"" + p.kind + "\",\"z\":";
                put_number(out, p.z);
                out += ",\"at\":";
                put_numbers(out, {p.at[0], p.at[1]});
                out += ",\"area\":";
                put_number(out, p.area);
                if (p.reach) {
                    out += ",\"reach\":";
                    put_number(out, *p.reach);
                }
                out += '}';
            }
            out += ']';
            if (s.unread) out += ",\"unread\":true";
            out += '}';
        }
    }
    out += "],\"plates\":[";
    if (asked.HasMember("plates"))
        for (rapidjson::SizeType k = 0; k < array(asked["plates"]).Size(); ++k) {
            const Value& p = asked["plates"][k];
            const double top = number(member(p, "top"));
            const std::vector<double> l = numbers(member(p, "layers")), n = numbers(member(p, "nozzle"));
            if (l.size() != 2 || n.size() != 2) wrong("a plate's layers and nozzle are two numbers each");
            const Layers layers{l[0], l[1]};
            const Nozzle nozzle{n[0], n[1]};
            std::optional<std::vector<double>> profile;
            if (p.HasMember("variable")) {
                const Value& v = p["variable"];
                std::vector<Piece> pieces;
                for (const Value& piece : array(member(v, "pieces")).GetArray()) {
                    if (!piece.IsArray() || piece.Size() != 2) wrong("a plate's piece is a mesh and a height");
                    pieces.push_back({mesh_at(meshes, piece[0]), number(piece[1])});
                }
                profile = variable_profile(pieces, top, layers, nozzle);
                if (profile)
                    for (const double z : numbers(member(v, "points"))) profile = with_point(*profile, z);
            }
            const std::vector<double> cut_of = profile ? *profile : p.HasMember("profile") ? numbers(p["profile"]) : fixed_profile(top, layers);
            if (cut_of.size() < 2 || cut_of.size() % 2) wrong("a plate's profile is pairs of numbers");
            if (k) out += ',';
            out += "{\"profile\":";
            if (profile) put_numbers(out, *profile);
            else out += "null";
            out += ",\"layers\":[";
            const auto cut = layers_of(cut_of, top, nozzle);
            for (std::size_t i = 0; i < cut.size(); ++i) {
                if (i) out += ',';
                put_numbers(out, {cut[i][0], cut[i][1]});
            }
            out += "]}";
        }
    out += "],\"purges\":[";
    if (asked.HasMember("purges")) {
        const Value& p = asked["purges"];
        std::vector<PurgeNozzle> nozzles;
        for (const Value& n : array(member(p, "nozzles")).GetArray()) nozzles.push_back({amount(member(n, "volume")), yes(member(n, "retracts")), amount(member(n, "retraction")), whole(member(n, "dataset"))});
        std::vector<PurgeFilament> filaments;
        for (const Value& f : array(member(p, "filaments")).GetArray()) {
            const Value &retracts = member(f, "retracts"), &retraction = member(f, "retraction");
            filaments.push_back({text(member(f, "color")), yes(member(f, "support")), retracts.IsNull() ? std::nullopt : std::optional<bool>(yes(retracts)), retraction.IsNull() ? std::nullopt : std::optional<double>(amount(retraction))});
        }
        std::vector<std::string> measured;
        for (const Value& m : array(member(p, "measured")).GetArray()) measured.push_back(text(m));
        const std::vector<std::vector<int>> tables = purge_volumes(whole(member(p, "level")), nozzles, filaments, measured);
        for (std::size_t k = 0; k < tables.size(); ++k) {
            if (k) out += ',';
            put_numbers(out, {tables[k].begin(), tables[k].end()});
        }
    }
    out += "]}";
    return out;
}

}  // namespace

int main() {
#if defined(_WIN32)
    // Bytes as they are: Windows's C library reads and writes text by default, CRLF for LF and ^Z an end.
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    try {
        std::vector<char> in;
        char buf[1 << 16];
        for (std::size_t n; (n = std::fread(buf, 1, sizeof buf, stdin)) > 0;) in.insert(in.end(), buf, buf + n);
        if (std::ferror(stdin)) wrong("its stdin could not be read");
        const auto line = std::find(in.begin(), in.end(), '\n');
        if (line == in.end()) wrong("the request has no line of JSON");
        rapidjson::Document asked;
        asked.Parse<rapidjson::kParseFullPrecisionFlag | rapidjson::kParseIterativeFlag>(in.data(), static_cast<std::size_t>(line - in.begin()));
        if (asked.HasParseError() || !asked.IsObject()) wrong("the request's line is no JSON object");
        const std::size_t bytes = static_cast<std::size_t>(in.end() - line - 1);
        if (bytes % sizeof(float)) wrong("the request's corners are no float32s");
        std::vector<float> corners(bytes / sizeof(float));
        if (bytes) std::memcpy(corners.data(), &*(line + 1), bytes);
        const double threads = number(member(asked, "threads"));
        if (!std::isfinite(threads) || threads < 1 || threads > 4096 || threads != std::floor(threads)) wrong("the request gives an invalid thread count");
        const tbb::global_control width(tbb::global_control::max_allowed_parallelism, static_cast<std::size_t>(threads));
        const std::string out = answer(asked, meshes_of(member(asked, "meshes"), corners));
        if (std::fwrite(out.data(), 1, out.size(), stdout) != out.size() || std::fflush(stdout) != 0) wrong("its answer could not be written");
        return 0;
    } catch (const std::exception& e) {
        std::fprintf(stderr, "print-agpl: %s\n", e.what());
        return 1;
    }
}
