// Single-pass streaming parser for OrcaSlicer output (print.hpp slicer_run):
// reads result.json (or falls back to plate_*.gcode on platforms that omit it),
// scans 00000.log for per-plate warnings (and log tail on refusal), and parses
// each plate's G-code once for print time, filament grams, swap/flush/tower
// waste, layers printed faster than they cool, and quantized binary preview
// toolpaths (with top height).
#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <map>
#include <numbers>
#include <stdexcept>
#include <unordered_map>

#include "platform/platform.hpp"
#include "print.hpp"

namespace print {

namespace {

using namespace cadeng;

/// Bytes kept from the end of a refused slice's log, bytes scanned for warnings, and streaming G-code read chunk size.
constexpr std::size_t LOG_TAIL = 4096, LOG_READ = 1 << 20, CHUNK = 1 << 20;
/// Cap on preview toolpath points (~64 MB); past it the plate is not drawn.
constexpr std::size_t MOST_POINTS = std::size_t(1) << 23;
/// Width/height style quantization step and max arc-chord deviation, mm.
constexpr double STEP = 0.01, CHORD = 0.02, GRID = 65535;
/// Layers are hurried where they print in under QUICK of the time their filament asks for, over LEAST mm or more of height: a clip whose tab failed took a fourteenth of it for 2 mm, and upright pins and wires take up to a fifth; a part's tip is as quick, for less height, and comes out.
constexpr double QUICK = 0.2, LEAST = 1.5;

/// Open a slicer output file without following symlinks.
std::pair<platform::Fd, std::size_t> opened(const std::string& path) {
    platform::Fd fd;
    std::size_t size = 0;
    if (platform::open_file(path, fd, size) != platform::Named::file) throw std::runtime_error(path + " is not a file");
    return {std::move(fd), size};
}

/// Read up to `length` bytes of `fd` (of total `file_size`) from `at` (negative offsets count from EOF).
std::vector<std::uint8_t> read_range(int fd, std::size_t file_size, double at, double length) {
    const auto size = static_cast<double>(file_size);
    const double from = at < 0 ? std::fmax(0, size + at) : std::fmin(at, size);
    const auto base = static_cast<std::size_t>(from);
    std::vector<std::uint8_t> buf(static_cast<std::size_t>(std::fmin(length, size - from)));
    for (std::size_t got = 0; got < buf.size();) {
        const long read = platform::read_at(fd, buf.data() + got, buf.size() - got, base + got);
        if (read <= 0) break;
        got += static_cast<std::size_t>(read);
    }
    return buf;
}

std::string read_text_range(const std::string& path, double at, double length) {
    auto [fd, size] = opened(path);
    return utf8_text(read_range(fd.get(), size, at, length));
}

/// What follows `tag` at a line's start, trimmed; none where the line does not start so.
std::optional<std::string_view> tagged(std::string_view line, std::string_view tag) {
    if (line.size() < tag.size() || line.compare(0, tag.size(), tag) != 0) return std::nullopt;
    return trim(line.substr(tag.size()));
}

/// A setting of the G-code's config block (`; key = value`): its value, or none.
std::optional<std::string_view> setting(std::string_view line, std::string_view key) {
    if (line.empty() || line[0] != ';') return std::nullopt;
    const std::string_view rest = trim(line.substr(1));
    if (rest.size() <= key.size() || rest.compare(0, key.size(), key) != 0) return std::nullopt;
    const std::string_view after = trim(rest.substr(key.size()));
    if (after.empty() || after[0] != '=') return std::nullopt;
    return trim(after.substr(1));
}

/// Estimated print time ("1h 2m 3s") from either a Bambu header or a non-Bambu closing line.
std::string_view estimated(std::string_view line) {
    constexpr std::string_view SAID = "total estimated time:", NORMAL = "; estimated printing time (normal mode) = ";
    if (line.rfind(NORMAL, 0) == 0) return line.substr(NORMAL.size());
    for (std::size_t at = line.find(SAID); at != std::string_view::npos; at = line.find(SAID, at + 1)) {
        std::vector<std::size_t> stops{at + SAID.size()};
        while (stops.back() < line.size() && is_space(line[stops.back()])) stops.push_back(stops.back() + 1);
        for (auto k = stops.rbegin(); k != stops.rend(); ++k) {
            if (*k >= line.size() || line[*k] == ';') continue;
            const std::size_t end = line.find(';', *k);
            return line.substr(*k, (end == std::string_view::npos ? line.size() : end) - *k);
        }
    }
    return {};
}

double unit_of(std::string_view time, char unit) {
    for (std::size_t i = 0; i < time.size();) {
        if (!is_digit(time[i])) {
            ++i;
            continue;
        }
        std::size_t j = i;
        while (j < time.size() && is_digit(time[j])) ++j;
        if (j < time.size() && time[j] == unit) return number_of(time.substr(i, j - i));
        i = j;
    }
    return 0;
}

double seconds_of(std::string_view time) { return unit_of(time, 'd') * 86400 + unit_of(time, 'h') * 3600 + unit_of(time, 'm') * 60 + unit_of(time, 's'); }

/// Parse a comma-separated list into per-slot numbers (0 where absent or invalid).
std::vector<double> slots_of(std::string_view said) {
    std::vector<double> out;
    for (std::size_t from = 0;;) {
        const std::size_t comma = said.find(',', from);
        const double n = number_of(said.substr(from, comma == std::string_view::npos ? std::string_view::npos : comma - from));
        out.push_back(std::isnan(n) || n == 0 ? 0 : n);
        if (comma == std::string_view::npos) return out;
        from = comma + 1;
    }
}

/// Parse `; filament used [<what>] = ...` into per-slot numbers.
std::optional<std::vector<double>> used_of(std::string_view line, std::string_view what) {
    const std::string said_as = "; filament used [" + std::string(what) + "] = ";
    if (line.rfind(said_as, 0) != 0) return std::nullopt;
    return slots_of(line.substr(said_as.size()));
}

/// Convert per-tool extruded mm into grams using each tool's total grams/mm ratio.
double weighed(const std::vector<std::optional<double>>& mm, const std::vector<double>& grams, const std::vector<double>& length) {
    double sum = 0;
    for (std::size_t i = 0; i < mm.size(); ++i) {
        const double l = mm[i].value_or(0);
        const bool weighs = l != 0 && !std::isnan(l) && i < length.size() && length[i] != 0;
        sum += weighs ? (l * (i < grams.size() ? grams[i] : NaN)) / length[i] : 0;
    }
    return sum;
}

struct Words {
    double x = NaN, y = NaN, z = NaN, e = NaN, i = NaN, j = NaN, f = NaN;
    bool has_xy = false;
};

Words words_of(std::string_view code) {
    Words w;
    for (std::size_t p = 0; p < code.size();) {
        while (p < code.size() && is_space(code[p])) ++p;
        if (p >= code.size()) break;
        const char letter = code[p];
        std::size_t q = p + 1;
        while (q < code.size() && !is_space(code[q])) ++q;
        const double v = number_of(code.substr(p + 1, q - p - 1));
        if (std::isfinite(v)) {
            switch (letter) {
                case 'X': w.x = v; w.has_xy = true; break;
                case 'Y': w.y = v; w.has_xy = true; break;
                case 'Z': w.z = v; break;
                case 'E': w.e = v; break;
                case 'I': w.i = v; break;
                case 'J': w.j = v; break;
                case 'F': w.f = v; break;
                default: break;
            }
        }
        p = q;
    }
    return w;
}

std::vector<std::string_view> split(std::string_view s, char between) {
    std::vector<std::string_view> out;
    for (std::size_t from = 0;;) {
        const std::size_t at = s.find(between, from);
        out.push_back(trim(s.substr(from, at == std::string_view::npos ? std::string_view::npos : at - from)));
        if (at == std::string_view::npos) return out;
        from = at + 1;
    }
}

template <typename T>
void put(std::vector<std::uint8_t>& out, const T& v) {
    const auto at = out.size();
    out.resize(at + sizeof(T));
    std::memcpy(out.data() + at, &v, sizeof(T));
}

/// Single-pass streaming state for one plate's G-code: summary stats, swap waste, hurried layers, and quantized toolpaths.
class PlateParser {
public:
    void take(std::string_view raw) {
        const std::string_view line = trim(raw);
        if (line.empty()) return;
        if (line[0] == ';') return comment(line);
        command(trim(line.substr(0, line.find(';'))));
    }

    Json answer() const {
        const std::vector<double> grams = grams_.value_or(std::vector<double>{0}), length = length_.value_or(std::vector<double>{0});
        Json::Array each;
        for (const double g : grams) each.emplace_back(g);
        return Json::Object{
            {"seconds", seconds_of(time_)},
            {"grams", std::move(each)},
            {"swaps", swaps_},
            {"flushed", weighed(flushed_, grams, length)},
            {"tower", weighed(tower_mm_, grams, length)},
            {"hurried", hurried_answer()},
            {"toolpaths", toolpaths_answer()},
        };
    }

private:
    struct Layer {
        double z, height;
        std::uint32_t first;
        /// The filament it starts in; how long it takes, s, at the speeds asked for; its objects, as `objects_` numbers them.
        std::uint8_t tool;
        double seconds = 0;
        std::vector<std::uint16_t> objects = {};
    };
    struct Point {
        std::array<float, 3> at;
        std::uint16_t style;
    };
    struct Style {
        std::uint8_t role, tool;
        double width, height;
    };

    void add_waste(std::vector<std::optional<double>>& to, double mm) {
        if (tool_ < 0) return;
        const auto i = static_cast<std::size_t>(tool_);
        if (to.size() <= i) to.resize(i + 1);
        to[i] = to[i].value_or(0) + mm;
    }

    void comment(std::string_view line) {
        if (time_.empty()) time_ = std::string(estimated(line));
        if (!grams_) grams_ = used_of(line, "g");
        if (!length_) length_ = used_of(line, "mm");
        if (line == "; CHANGE_LAYER" || line == ";LAYER_CHANGE") {
            started_ = true;
            layers_.push_back({NaN, NaN, static_cast<std::uint32_t>(points_.size()), tool()});
            style_.reset();
            return;
        }
        if (auto v = tagged(line, "; printing object ")) {
            object_ = object_of(*v);
            return;
        }
        if (tagged(line, "; stop printing object ")) {
            object_.reset();
            return;
        }
        if (auto v = tagged(line, "; FEATURE:"); v || (v = tagged(line, ";TYPE:"))) {
            tower_ = line == "; FEATURE: Prime tower" || line == ";TYPE:Prime tower";
            feature_ = *v;
            role_.reset();
            style_.reset();
            return;
        }
        if (auto v = tagged(line, "; LINE_WIDTH:"); v || (v = tagged(line, ";WIDTH:"))) {
            width_ = number_of(*v);
            style_.reset();
            return;
        }
        if (auto v = tagged(line, "; Z_HEIGHT:"); v || (v = tagged(line, ";Z:"))) {
            if (!layers_.empty()) layers_.back().z = number_of(*v);
            return;
        }
        if (auto v = tagged(line, "; LAYER_HEIGHT:"); v || (v = tagged(line, ";HEIGHT:"))) {
            if (!layers_.empty()) layers_.back().height = number_of(*v);
            style_.reset();
            return;
        }
        if (line == "; FLUSH_START" || line == "; FLUSH_END") {
            flushing_ = line == "; FLUSH_START";
            return;
        }
        // What a printer flushes by its own firmware (the H2 series, the P2S, the X2D) no move of the file does: its length stands in a comment, for counting.
        if (line == "; VFLUSH_START" || line == "; VFLUSH_END") {
            own_flush_ = line == "; VFLUSH_START";
            return;
        }
        if (own_flush_) {
            if (const auto v = tagged(line, ";VG1 ")) add_waste(flushed_, std::fmax(0, words_of(*v).e));
            return;
        }
        // Config settings appear at the top for Bambu printers and at EOF after all layers for other makes.
        if (auto v = setting(line, "printable_area")) area_ = std::string(*v);
        else if (auto c = setting(line, "filament_colour")) colors_ = std::string(*c);
        else if (auto t = setting(line, "slow_down_layer_time")) asks_ = slots_of(*t);
        else if (auto on = setting(line, "slow_down_for_layer_cooling")) slows_ = slots_of(*on);
    }

    /// An object's number, from what its mark says: "<name> id:<n> copy <n>".
    std::uint16_t object_of(std::string_view said) {
        const std::string_view name = trim(said.substr(0, said.rfind(" id:")));
        const auto found = std::find(objects_.begin(), objects_.end(), name);
        if (found == objects_.end()) return objects_.emplace_back(name), static_cast<std::uint16_t>(objects_.size() - 1);
        return static_cast<std::uint16_t>(found - objects_.begin());
    }

    /// The filament in the nozzle: the first, until the G-code picks one, in the printer's own start or after it.
    std::uint8_t tool() const { return static_cast<std::uint8_t>(std::max(tool_, 0)); }

    void command(std::string_view code) {
        if (code.size() < 2) return;
        if (code[0] == 'T') {
            std::size_t d = 1;
            while (d < code.size() && is_digit(code[d])) ++d;
            if (d > 1 && d == code.size()) {
                const double n = number_of(code.substr(1));
                if (n < 255 && n != tool_) {
                    if (tool_ >= 0) ++swaps_;
                    // Changing filament takes long enough for anything to set.
                    if (tool_ >= 0 && !layers_.empty()) layers_.back().seconds = INF;
                    tool_ = static_cast<int>(n);
                    style_.reset();
                }
            }
            return;
        }
        if (code[0] == 'M') {
            if (code == "M82") relative_e_ = false;
            else if (code == "M83") relative_e_ = true;
            // What stands between M622 and M623 the printer runs only on a condition (a timelapse's picture, a check of the nozzle), and goes on from where it was.
            else if (code.rfind("M622 ", 0) == 0 && !unsure_++) before_ = at_;
            else if (code == "M623" && unsure_ && !--unsure_) at_ = before_;
            return;
        }
        if (code[0] != 'G') return;
        std::size_t d = 1;
        while (d < code.size() && is_digit(code[d])) ++d;
        if (d == 1 || (d < code.size() && !is_space(code[d]))) return;
        const std::string_view n = code.substr(1, d - 1);
        const std::string_view rest = code.substr(d);
        if (n == "90") return void(relative_ = false);
        if (n == "91") return void(relative_ = true);
        if (n == "92") {
            const Words w = words_of(rest);
            for (const auto& [said, into] : {std::pair{w.e, &e_}, {w.x, &at_[0]}, {w.y, &at_[1]}, {w.z, &at_[2]}})
                if (!std::isnan(said)) *into = said;
            return;
        }
        const bool arc = n == "2" || n == "02" || n == "3" || n == "03";
        if (!arc && n != "0" && n != "1" && n != "00" && n != "01") return;
        const Words w = words_of(rest);
        const std::array<double, 3> from = at_;
        const auto to = [&](double v, double was) { return std::isnan(v) ? was : relative_ ? was + v : v; };
        const std::array<double, 3> end{to(w.x, from[0]), to(w.y, from[1]), to(w.z, from[2])};
        double laid = 0;
        if (!std::isnan(w.e)) {
            laid = relative_e_ || relative_ ? w.e : w.e - e_;
            e_ = relative_e_ || relative_ ? e_ + w.e : w.e;
        }
        at_ = end;
        if (laid > 0 && (flushing_ || tower_)) {
            if (flushing_) add_waste(flushed_, laid);
            else if (w.has_xy) add_waste(tower_mm_, laid);
        }
        const bool round = arc && !std::isnan(w.i) && !std::isnan(w.j) && (w.i != 0 || w.j != 0);
        const bool moved = end[0] != from[0] || end[1] != from[1] || round;
        const double cx = from[0] + w.i, cy = from[1] + w.j, r = std::hypot(w.i, w.j);
        double a0 = 0, sweep = 0;
        if (round) {
            a0 = std::atan2(from[1] - cy, from[0] - cx);
            sweep = std::atan2(end[1] - cy, end[0] - cx) - a0;
            const bool clockwise = n == "2" || n == "02";
            if (clockwise && sweep >= 0) sweep -= 2 * std::numbers::pi;
            if (!clockwise && sweep <= 0) sweep += 2 * std::numbers::pi;
        }
        const bool lays = started_ && !flushing_ && laid > 0 && moved;
        if (started_ && !unsure_) {
            if (w.f > 0) rate_ = w.f;
            const double flat = round ? r * sweep : std::hypot(end[0] - from[0], end[1] - from[1]);
            spend(moved || end[2] != from[2] ? std::hypot(flat, end[2] - from[2]) : std::fabs(laid), lays);
        }
        if (!lays) {
            if (moved || end[2] != from[2]) joined_ = false;
            return;
        }
        const std::uint16_t style = style_now();
        if (!round) return lay(from, end, style);
        const double step = r > CHORD ? 2 * std::acos(1 - CHORD / r) : std::numbers::pi;
        const int pieces = std::clamp(static_cast<int>(std::ceil(std::fabs(sweep) / step)), 1, 256);
        std::array<double, 3> last = from;
        for (int k = 1; k <= pieces; ++k) {
            const double t = static_cast<double>(k) / pieces;
            const std::array<double, 3> p = k == pieces ? end : std::array<double, 3>{cx + r * std::cos(a0 + sweep * t), cy + r * std::sin(a0 + sweep * t), from[2] + (end[2] - from[2]) * t};
            lay(last, p, style);
            last = p;
        }
    }

    /// Count a move of `far` mm into the layer plastic is next laid in, so that what the printer does once it has laid the last counts into none. At the speed asked for, with nothing for speeding up to it, as the slicer counts a layer's time when it slows it down to cool.
    void spend(double far, bool lays) {
        if (rate_ > 0) since_ += far * 60 / rate_;
        if (!lays) return;
        Layer& on = layers_.back();
        on.seconds += since_;
        since_ = 0;
        if (object_ && std::find(on.objects.begin(), on.objects.end(), *object_) == on.objects.end()) on.objects.push_back(*object_);
    }

    std::uint8_t role() {
        if (role_) return *role_;
        const auto found = std::find(roles_.begin(), roles_.end(), feature_);
        if (feature_.empty()) role_ = 0;
        else if (found != roles_.end()) role_ = static_cast<std::uint8_t>(found - roles_.begin() + 1);
        else if (roles_.size() < 255) {
            roles_.push_back(feature_);
            role_ = static_cast<std::uint8_t>(roles_.size());
        } else role_ = 0;
        return *role_;
    }

    std::uint16_t style_now() {
        if (!style_) style_ = style_of();
        return *style_;
    }

    std::uint16_t style_of() {
        const double height = !layers_.empty() && std::isfinite(layers_.back().height) ? layers_.back().height : 0.2;
        const double width = std::isfinite(width_) && width_ > 0 ? width_ : 0.4;
        const auto w = static_cast<std::uint32_t>(std::lround(std::clamp(width / STEP, 1.0, 65535.0)));
        const auto h = static_cast<std::uint32_t>(std::lround(std::clamp(height / STEP, 1.0, 65535.0)));
        const std::uint8_t r = role();
        const std::uint64_t key = (std::uint64_t(r) << 48) | (std::uint64_t(tool()) << 40) | (std::uint64_t(w) << 20) | h;
        if (const auto found = style_of_.find(key); found != style_of_.end()) return found->second;
        if (styles_.size() >= 65535) {
            for (std::size_t i = 0; i < styles_.size(); ++i)
                if (styles_[i].role == r) return static_cast<std::uint16_t>(i + 1);
            return 1;
        }
        styles_.push_back({r, tool(), w / (1 / STEP), h / (1 / STEP)});
        const auto id = static_cast<std::uint16_t>(styles_.size());
        style_of_.emplace(key, id);
        return id;
    }

    void lay(const std::array<double, 3>& from, const std::array<double, 3>& to, std::uint16_t style) {
        if (points_.size() + 2 > MOST_POINTS) return void(full_ = true);
        if (!joined_) points_.push_back({{static_cast<float>(from[0]), static_cast<float>(from[1]), static_cast<float>(from[2])}, 0});
        points_.push_back({{static_cast<float>(to[0]), static_cast<float>(to[1]), static_cast<float>(to[2])}, style});
        joined_ = true;
    }

    /// The time a filament asks a layer to take, s: none where it does not ask the slicer to slow down for it.
    double asked_of(std::uint8_t tool) const {
        const auto of = [&](const std::vector<double>& slots) { return slots.empty() ? 0 : slots[tool < slots.size() ? tool : 0]; };
        return of(slows_) ? of(asks_) : 0;
    }

    /// The stretches of layers hurried (QUICK, LEAST) though the slicer has slowed them as far as it may, from the bed up: where each starts and ends, mm, how long a layer of it takes and is asked to take, s, its filament, and the objects in it.
    Json hurried_answer() const {
        Json out = Json::array();
        const auto hurried = [&](const Layer& l) { return std::isfinite(l.z) && std::isfinite(l.height) && l.seconds > 0 && l.seconds < QUICK * asked_of(l.tool); };
        for (std::size_t i = 0; i < layers_.size();) {
            const Layer& first = layers_[i];
            std::size_t end = i;
            double seconds = 0;
            std::vector<std::uint16_t> objects;
            // Printed one object after another, the next starts at the bed again.
            for (; end < layers_.size() && layers_[end].tool == first.tool && hurried(layers_[end]) && (end == i || layers_[end].z > layers_[end - 1].z); ++end) {
                seconds += layers_[end].seconds;
                for (const std::uint16_t o : layers_[end].objects)
                    if (std::find(objects.begin(), objects.end(), o) == objects.end()) objects.push_back(o);
            }
            const double from = first.z - first.height, to = end > i ? layers_[end - 1].z : from;
            if (to - from >= LEAST) {
                Json names = Json::array();
                for (const std::uint16_t o : objects) names.push(objects_[o]);
                out.push(Json::Object{{"from", from}, {"to", to}, {"seconds", seconds / static_cast<double>(end - i)}, {"asked", asked_of(first.tool)}, {"tool", static_cast<double>(first.tool)}, {"pieces", std::move(names)}});
            }
            i = std::max(end, i + 1);
        }
        return out;
    }

    Json toolpaths_answer() const {
        if (full_) return Json::Object{{"refused", "it lays down more than " + number_text(static_cast<double>(MOST_POINTS)) + " moves, more than the preview draws"}};
        if (layers_.empty()) return Json::Object{{"refused", "its G-code marks no layer"}};
        std::array<float, 3> lo{}, hi{};
        if (!points_.empty()) lo = hi = points_[0].at;
        for (const Point& p : points_)
            for (int k = 0; k < 3; ++k) {
                lo[k] = std::min(lo[k], p.at[k]);
                hi[k] = std::max(hi[k], p.at[k]);
            }
        const double span = std::max({hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]});
        const double scale = std::fmax(span / GRID, 1e-4);

        Json roles = Json::array();
        for (const std::string& r : roles_) roles.push(r);
        Json styles = Json::array();
        for (const Style& s : styles_) styles.push(Json::Array{static_cast<double>(s.role), static_cast<double>(s.tool), s.width, s.height});
        Json bed = Json::array();
        if (area_)
            for (const std::string_view corner : split(*area_, ',')) {
                const auto xy = split(corner, 'x');
                const double x = xy.size() == 2 ? number_of(xy[0]) : NaN, y = xy.size() == 2 ? number_of(xy[1]) : NaN;
                if (std::isfinite(x) && std::isfinite(y)) bed.push(Json::Array{x, y});
            }
        Json colors = Json::array();
        if (colors_)
            for (const std::string_view c : split(*colors_, ';')) colors.push(std::string(c));
        const Json header = Json::Object{
            {"form", 1},
            {"layers", static_cast<double>(layers_.size())},
            {"points", static_cast<double>(points_.size())},
            {"origin", Json::Array{lo[0], lo[1], lo[2]}},
            {"scale", scale},
            {"roles", std::move(roles)},
            {"styles", std::move(styles)},
            {"bed", std::move(bed)},
            {"colors", std::move(colors)},
        };
        std::string head = header.text();
        head.resize((head.size() + 3) / 4 * 4, ' ');

        std::vector<std::uint8_t> out;
        out.reserve(4 + head.size() + layers_.size() * 12);
        put(out, static_cast<std::uint32_t>(head.size()));
        out.insert(out.end(), head.begin(), head.end());
        float below = 0;
        double max_top = 0;
        std::vector<float> tops(layers_.size()), heights(layers_.size());
        for (std::size_t i = 0; i < layers_.size(); ++i) {
            const Layer& l = layers_[i];
            const std::uint32_t end = i + 1 < layers_.size() ? layers_[i + 1].first : static_cast<std::uint32_t>(points_.size());
            const float height = std::isfinite(l.height) && l.height > 0 ? static_cast<float>(l.height) : 0.2F;
            const float top = std::isfinite(l.z) ? static_cast<float>(l.z) : l.first < end ? points_[l.first].at[2] : below + height;
            tops[i] = top, heights[i] = height, below = top;
            max_top = std::fmax(max_top, static_cast<double>(top));
        }
        for (const float t : tops) put(out, t);
        for (const float h : heights) put(out, h);
        for (const Layer& l : layers_) put(out, l.first);
        const std::size_t from = out.size();
        out.resize(from + points_.size() * 4 * sizeof(std::uint16_t));
        std::uint8_t* dst = out.data() + from;
        for (const Point& p : points_) {
            std::uint16_t q[4];
            for (int k = 0; k < 3; ++k) q[k] = static_cast<std::uint16_t>(std::lround(std::clamp((p.at[k] - lo[k]) / scale, 0.0, GRID)));
            q[3] = p.style;
            std::memcpy(dst, q, sizeof q);
            dst += sizeof q;
        }
        return Json::Object{{"layers", static_cast<double>(layers_.size())}, {"points", static_cast<double>(points_.size())}, {"top", max_top}, {"bytes", cadeng::Bytes{std::move(out)}}};
    }

    std::string time_;
    std::optional<std::vector<double>> grams_, length_;
    double swaps_ = 0;
    int tool_ = -1;
    std::vector<std::optional<double>> flushed_, tower_mm_;
    std::vector<double> asks_, slows_;
    std::vector<std::string> objects_;
    std::optional<std::uint16_t> object_;
    bool started_ = false, relative_ = false, relative_e_ = false, flushing_ = false, own_flush_ = false, tower_ = false, joined_ = false, full_ = false;
    std::array<double, 3> at_{}, before_{};
    int unsure_ = 0;
    double e_ = 0, width_ = cadeng::NaN, rate_ = 0, since_ = 0;
    std::string feature_;
    std::optional<std::uint8_t> role_;
    std::optional<std::uint16_t> style_;
    std::vector<std::string> roles_;
    std::vector<Style> styles_;
    std::unordered_map<std::uint64_t, std::uint16_t> style_of_;
    std::vector<Layer> layers_;
    std::vector<Point> points_;
    std::optional<std::string> area_, colors_;
};

Json plate_of(const std::string& path) {
    PlateParser parser;
    auto [fd, size] = opened(path);
    (void)size;
    std::vector<char> buf(CHUNK);
    std::string rest;
    for (std::size_t at = 0;;) {
        const long read = platform::read_at(fd.get(), buf.data(), CHUNK, at);
        if (read <= 0) break;
        at += static_cast<std::size_t>(read);
        rest.append(buf.data(), static_cast<std::size_t>(read));
        std::size_t from = 0;
        for (std::size_t nl; (nl = rest.find('\n', from)) != std::string::npos; from = nl + 1) parser.take(std::string_view(rest).substr(from, nl - from));
        rest.erase(0, from);
    }
    if (!rest.empty()) parser.take(rest);
    return parser.answer();
}

/// Extract per-plate warnings from OrcaSlicer's log (both single-line NON_CRITICAL and multi-line up to `, no_check=<d>`).
std::map<double, std::string> warned_of(std::string_view log) {
    std::map<double, std::string> out;
    constexpr std::string_view PLATE = "plate ", FOUND = ": found ", NON_CRIT = "NON_CRITICAL slicing warnings: ", CRIT = "slicing warnings: ", END = ", no_check=";
    for (std::size_t pos = 0; pos < log.size();) {
        const std::size_t line_end = log.find('\n', pos);
        const std::size_t next_line = line_end == std::string_view::npos ? log.size() : line_end + 1;
        if (log.compare(pos, PLATE.size(), PLATE) != 0) {
            pos = next_line;
            continue;
        }
        std::size_t d = pos + PLATE.size();
        while (d < log.size() && is_digit(log[d])) ++d;
        if (d == pos + PLATE.size() || log.compare(d, FOUND.size(), FOUND) != 0) {
            pos = next_line;
            continue;
        }
        const double id = number_of(log.substr(pos + PLATE.size(), d - (pos + PLATE.size())));
        const std::size_t after = d + FOUND.size();
        if (log.compare(after, NON_CRIT.size(), NON_CRIT) == 0) {
            std::size_t end = line_end == std::string_view::npos ? log.size() : line_end;
            if (end > after + NON_CRIT.size() && log[end - 1] == '\r') --end;
            out[id] = std::string(trim(log.substr(after + NON_CRIT.size(), end - (after + NON_CRIT.size()))));
            pos = next_line;
        } else if (log.compare(after, CRIT.size(), CRIT) == 0) {
            const std::size_t body = after + CRIT.size();
            bool matched = false;
            for (std::size_t stop = log.find(END, body); stop != std::string_view::npos; stop = log.find(END, stop + 1)) {
                const std::size_t digit = stop + END.size();
                if (digit >= log.size() || !is_digit(log[digit])) continue;
                const std::size_t after_digit = digit + 1;
                const bool at_eol = after_digit == log.size() || log[after_digit] == '\n' || (log[after_digit] == '\r' && (after_digit + 1 == log.size() || log[after_digit + 1] == '\n'));
                if (!at_eol) continue;
                out[id] = std::string(trim(log.substr(body, stop - body)));
                pos = after_digit == log.size() ? log.size() : log[after_digit] == '\r' ? std::min(log.size(), after_digit + 2) : after_digit + 1;
                matched = true;
                break;
            }
            if (!matched) pos = next_line;
        } else {
            pos = next_line;
        }
    }
    return out;
}

Json numbered(const std::vector<std::pair<double, Json>>& entries) {
    Json out = Json::object();
    for (const auto& [n, v] : entries) out.set(number_text(n), v);
    return out;
}

/// The plates a slicer that wrote no result.json sliced, named by plate_<id>.gcode.
Json plates_written(const std::string& out) {
    std::vector<double> ids;
    for (const std::string& name : platform::names(out)) {
        if (name.rfind("plate_", 0) != 0 || name.size() <= 12 || name.compare(name.size() - 6, 6, ".gcode") != 0) continue;
        const std::string id = name.substr(6, name.size() - 12);
        if (id.find_first_not_of("0123456789") == std::string::npos && id.size() < 6) ids.push_back(std::stod(id));
    }
    std::sort(ids.begin(), ids.end());
    Json plates = Json::array();
    for (const double id : ids) plates.push(Json::Object{{"id", id}});
    return plates;
}

}  // namespace

Json slicer_run(const std::string& out, const std::string& log) {
    Json result;
    try {
        std::error_code ec;
        const auto out_path = std::filesystem::path(std::u8string_view(reinterpret_cast<const char8_t*>(out.data()), out.size()));
        const auto st = std::filesystem::symlink_status(out_path, ec);
        if (ec || !std::filesystem::is_directory(st)) return nullptr;
        const std::string file = out + "/result.json";
        platform::Fd fd;
        std::size_t size = 0;
        const platform::Named kind = platform::open_file(file, fd, size);
        if (kind == platform::Named::nothing) result = Json::Object{{"sliced_plates", plates_written(out)}};
        else if (kind == platform::Named::file) result = Json::parse(utf8_text(read_range(fd.get(), size, 0, INF)));
        else return nullptr;
    } catch (const std::exception&) {
        return nullptr;
    }
    const auto gcode = [&](double id) { return out + "/plate_" + number_text(id) + ".gcode"; };
    const bool done = !result["return_code"].is_number() || result["return_code"].number() == 0;
    std::vector<double> sliced;
    if (done && result["sliced_plates"].is_array()) {
        std::map<double, std::string> warned;
        if (!log.empty()) try {
                warned = warned_of(read_text_range(log, 0, LOG_READ));
            } catch (const std::exception&) {
            }
        // Populate warning_message on each sliced_plates entry from the log (empty string when none).
        for (auto& [k, v] : result.members()) {
            if (k != "sliced_plates" || !v.is_array()) continue;
            for (Json& p : v.items()) {
                if (!p["id"].is_number() || !std::isfinite(p["id"].number()) || std::trunc(p["id"].number()) != p["id"].number()) continue;
                const double id = p["id"].number();
                sliced.push_back(id);
                const auto it = warned.find(id);
                p.set("warning_message", it != warned.end() ? it->second : "");
            }
        }
    }
    std::vector<std::pair<double, Json>> plates;
    for (const double id : sliced) plates.emplace_back(id, plate_of(gcode(id)));
    std::string said;
    if ((!done || (!result["return_code"].is_number() && sliced.empty())) && !log.empty()) try {
            said = read_text_range(log, -static_cast<double>(LOG_TAIL), LOG_TAIL);
        } catch (const std::exception&) {
        }
    Json answer = Json::Object{{"result", result}, {"plates", numbered(plates)}};
    if (!said.empty()) answer.set("log", said);
    return answer;
}

}  // namespace print
