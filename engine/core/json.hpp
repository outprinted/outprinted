// Ordered JSON helpers, RapidJSON conversion, and binary values.ts frame
// codec (`Decoded`, `encode`) implemented in core/json.cpp.
#pragma once

#include <rapidjson/fwd.h>

#include <array>
#include <cmath>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "core/work.hpp"

namespace cadeng {

/// A string quoted as JSON writes one: its quote, its backslash and each control character escaped.
std::string json_quote(std::string_view s);

/// Convert a RapidJSON value into an ordered Json tree; throws std::invalid_argument if nested deeper than 512 levels.
Json json_of(const rapidjson::Value& v);

/// A length to a tenth of a millimeter, and to a hundredth, as the reports and their words give one.
inline double round1(double x) { return std::round(x * 10) / 10; }
inline double round2(double x) { return std::round(x * 100) / 100; }

/// A point or a direction as an answer gives it, [x, y, z].
template <typename As = Json>
As xyz(const std::array<double, 3>& v) {
    return typename As::Array{v[0], v[1], v[2]};
}

/// A point read back from [x, y, z].
inline std::array<double, 3> xyz_of(const Json& v) { return {v.items()[0].number(), v.items()[1].number(), v.items()[2].number()}; }

/// Numbers as an array.
inline Json numbers(const std::vector<double>& xs) { return Json::Array(xs.begin(), xs.end()); }

namespace core {

/// Values read from values.ts bytes (4-byte JSON length, JSON text, binary parts): `root()` is what was sent.
class Decoded {
public:
    /// std::invalid_argument where the bytes are no values.
    explicit Decoded(std::vector<std::uint8_t> bytes);
    ~Decoded();
    Decoded(const Decoded&) = delete;
    Decoded& operator=(const Decoded&) = delete;
    const Value& root() const { return root_; }

private:
    struct Held;
    std::vector<std::uint8_t> bytes_;
    std::unique_ptr<Held> held_;
    Value root_;
};

/// Encode an answer as values.ts bytes (JSON head + binary sideband).
std::vector<std::uint8_t> encode(const Out& out);

}  // namespace core

}  // namespace cadeng
