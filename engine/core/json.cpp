// Unified RapidJSON wrapper: ordered Json values, parser/serializer, and
// values.ts binary-frame Value reader / Out encoder (core/json.hpp).
#include "core/json.hpp"

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <unordered_map>

#include "core/text.hpp"

namespace cadeng {

namespace {

using RJson = rapidjson::Value;
using Parts = std::span<const std::uint8_t>;

const std::string_view TAG("\0", 1);
const RJson NULL_JSON;

const RJson& rjson(const void* p) { return *static_cast<const RJson*>(p); }

/// Lookup by explicit length because keys may contain NUL bytes.
RJson::ConstMemberIterator member(const RJson& object, std::string_view name) {
    const RJson key(rapidjson::StringRef(name.data(), static_cast<rapidjson::SizeType>(name.size())));
    return object.FindMember(key);
}

std::string_view tag(const RJson& v) {
    if (!v.IsObject()) return {};
    const auto it = member(v, TAG);
    if (it == v.MemberEnd() || !it->value.IsString()) return {};
    return {it->value.GetString(), it->value.GetStringLength()};
}

[[noreturn]] void wrong(const char* what) { throw std::invalid_argument(std::string("a value that is not ") + what); }

/// Nesting limit protecting recursive conversion of untrusted JSON.
constexpr int DEEPEST = 512;

Json from_rapid(const RJson& v, int depth = 0) {
    if (depth > DEEPEST) throw std::invalid_argument("JSON nested deeper than " + std::to_string(DEEPEST));
    if (v.IsNull()) return nullptr;
    if (v.IsBool()) return v.GetBool();
    if (v.IsNumber()) return v.GetDouble();
    if (v.IsString()) return std::string(v.GetString(), v.GetStringLength());
    if (v.IsArray()) {
        Json::Array a;
        a.reserve(v.Size());
        for (const auto& x : v.GetArray()) a.push_back(from_rapid(x, depth + 1));
        return a;
    }
    // Track key slots in O(1) so large slicer configs (1000+ keys) avoid quadratic scans.
    Json::Object o;
    o.reserve(v.MemberCount());
    std::unordered_map<std::string_view, std::size_t> at;
    at.reserve(v.MemberCount());
    for (const auto& m : v.GetObject()) {
        const std::string_view key(m.name.GetString(), m.name.GetStringLength());
        Json value = from_rapid(m.value, depth + 1);
        if (const auto [it, fresh] = at.try_emplace(key, o.size()); fresh) o.emplace_back(std::string(key), std::move(value));
        else o[it->second].second = std::move(value);
    }
    return o;
}

void write_wire(rapidjson::Writer<rapidjson::StringBuffer>& w, const Json& out, std::vector<std::uint8_t>& parts, int depth = 0) {
    if (depth > DEEPEST) throw std::runtime_error("JSON nested deeper than " + std::to_string(DEEPEST));
    std::visit(
        [&](const auto& v) {
            using T = std::decay_t<decltype(v)>;
            if constexpr (std::is_same_v<T, std::monostate> || std::is_same_v<T, std::nullptr_t>) {
                w.Null();
            } else if constexpr (std::is_same_v<T, bool>) {
                w.Bool(v);
            } else if constexpr (std::is_same_v<T, double>) {
                if (!std::isfinite(v) || (v == 0 && std::signbit(v))) {
                    w.StartObject();
                    w.Key(TAG.data(), static_cast<rapidjson::SizeType>(TAG.size()));
                    w.String("number");
                    w.Key("v");
                    w.String(std::isnan(v) ? "NaN" : v == 0 ? "-0" : v > 0 ? "Infinity" : "-Infinity");
                    w.EndObject();
                } else if (v == std::floor(v) && std::fabs(v) < 9007199254740992.0) {
                    w.Int64(static_cast<std::int64_t>(v));
                } else {
                    w.Double(v);
                }
            } else if constexpr (std::is_same_v<T, std::string>) {
                w.String(v.data(), static_cast<rapidjson::SizeType>(v.size()));
            } else if constexpr (std::is_same_v<T, Bytes>) {
                w.StartObject();
                w.Key(TAG.data(), static_cast<rapidjson::SizeType>(TAG.size()));
                w.String("Uint8Array");
                w.Key("o");
                w.Uint64(parts.size());
                w.Key("n");
                w.Uint64(v.data.size());
                w.EndObject();
                parts.insert(parts.end(), v.data.begin(), v.data.end());
            } else if constexpr (std::is_same_v<T, Json::Array>) {
                w.StartArray();
                for (const Json& x : v) write_wire(w, x, parts, depth + 1);
                w.EndArray();
            } else {
                w.StartObject();
                for (const auto& [k, x] : v) {
                    if (x.absent()) continue;
                    w.Key(k.data(), static_cast<rapidjson::SizeType>(k.size()));
                    write_wire(w, x, parts, depth + 1);
                }
                w.EndObject();
            }
        },
        out.variant());
}

}  // namespace

/* ------------------------------------------------------------ Value */

bool Value::is_null() const { return rjson(json_).IsNull() || tag(rjson(json_)) == "undefined"; }
bool Value::is_bool() const { return rjson(json_).IsBool(); }
bool Value::is_number() const { return rjson(json_).IsNumber() || tag(rjson(json_)) == "number"; }
bool Value::is_string() const { return rjson(json_).IsString(); }
bool Value::is_array() const { return rjson(json_).IsArray(); }
bool Value::is_object() const { return rjson(json_).IsObject() && tag(rjson(json_)).empty(); }

bool Value::is_bytes() const {
    const std::string_view t = tag(rjson(json_));
    return !t.empty() && (t.ends_with("Array") || t == "ArrayBuffer" || t == "DataView");
}

bool Value::boolean() const {
    if (!is_bool()) wrong("true or false");
    return rjson(json_).GetBool();
}

double Value::number() const {
    const RJson& v = rjson(json_);
    if (v.IsNumber()) return v.GetDouble();
    if (tag(v) == "number") {
        const auto it = member(v, "v");
        if (it == v.MemberEnd() || !it->value.IsString()) wrong("a number");
        const std::string_view s(it->value.GetString(), it->value.GetStringLength());
        if (s == "NaN") return std::numeric_limits<double>::quiet_NaN();
        if (s == "Infinity") return std::numeric_limits<double>::infinity();
        if (s == "-Infinity") return -std::numeric_limits<double>::infinity();
        if (s == "-0") return -0.0;
    }
    wrong("a number");
}

std::string_view Value::string() const {
    if (!is_string()) wrong("a string");
    return {rjson(json_).GetString(), rjson(json_).GetStringLength()};
}

std::size_t Value::size() const {
    if (!is_array()) wrong("an array");
    return rjson(json_).Size();
}

Value Value::operator[](std::size_t at) const {
    if (!is_array()) wrong("an array");
    if (at >= rjson(json_).Size()) return Value(&NULL_JSON, parts_);
    return Value(&rjson(json_)[static_cast<rapidjson::SizeType>(at)], parts_);
}

Value Value::operator[](std::string_view key) const {
    if (!rjson(json_).IsObject()) return Value(&NULL_JSON, parts_);
    const auto it = member(rjson(json_), key);
    return Value(it == rjson(json_).MemberEnd() ? &NULL_JSON : &it->value, parts_);
}

std::vector<std::string_view> Value::keys() const {
    if (!is_object()) wrong("an object");
    std::vector<std::string_view> out;
    for (const auto& m : rjson(json_).GetObject()) out.emplace_back(m.name.GetString(), m.name.GetStringLength());
    return out;
}

std::span<const std::uint8_t> Value::bytes() const {
    if (!is_bytes()) wrong("bytes");
    const RJson& v = rjson(json_);
    const auto oi = member(v, "o"), ni = member(v, "n");
    if (oi == v.MemberEnd() || !oi->value.IsUint64() || ni == v.MemberEnd() || !ni->value.IsUint64()) wrong("bytes");
    const auto& parts = *static_cast<const Parts*>(parts_);
    const auto o = static_cast<std::size_t>(oi->value.GetUint64());
    const auto n = static_cast<std::size_t>(ni->value.GetUint64());
    if (o > parts.size() || n > parts.size() - o) throw std::invalid_argument("a value's bytes are not where it says");
    return parts.subspan(o, n);
}

/* ------------------------------------------------------------ Json */

std::string json_quote(std::string_view s) {
    std::string out = "\"";
    for (const char ch : s) {
        const auto c = static_cast<unsigned char>(ch);
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char u[8];
                    std::snprintf(u, sizeof u, "\\u%04x", c);
                    out += u;
                } else {
                    out += ch;
                }
        }
    }
    return out + "\"";
}

Json& Json::set(std::string_view key, Json value) {
    auto& o = members();
    for (auto& [k, v] : o)
        if (k == key) {
            v = std::move(value);
            return *this;
        }
    o.emplace_back(std::string(key), std::move(value));
    return *this;
}

const Json& Json::operator[](std::string_view key) const {
    static const Json none;
    if (!is_object()) return none;
    for (const auto& [k, v] : members())
        if (k == key) return v;
    return none;
}

Json& Json::erase(std::string_view key) {
    auto& o = members();
    o.erase(std::remove_if(o.begin(), o.end(), [&](const auto& kv) { return kv.first == key; }), o.end());
    return *this;
}

Json& Json::merge(const Json& other) {
    for (const auto& [k, v] : other.members()) set(k, v);
    return *this;
}

Json& Json::push(Json value) {
    items().push_back(std::move(value));
    return *this;
}

void Json::write(std::string& s, int depth) const {
    if (depth > DEEPEST) throw std::invalid_argument("JSON nested deeper than " + std::to_string(DEEPEST));
    std::visit(
        [&](const auto& v) {
            using T = std::decay_t<decltype(v)>;
            if constexpr (std::is_same_v<T, std::monostate> || std::is_same_v<T, std::nullptr_t>) {
                s += "null";
            } else if constexpr (std::is_same_v<T, bool>) {
                s += v ? "true" : "false";
            } else if constexpr (std::is_same_v<T, double>) {
                if (std::isfinite(v)) write_number(s, v);
                else s += "null";
            } else if constexpr (std::is_same_v<T, std::string>) {
                s += json_quote(v);
            } else if constexpr (std::is_same_v<T, Array>) {
                s += '[';
                for (std::size_t i = 0; i < v.size(); ++i) {
                    if (i) s += ',';
                    v[i].write(s, depth + 1);
                }
                s += ']';
            } else if constexpr (std::is_same_v<T, Object>) {
                s += '{';
                bool first = true;
                for (const auto& [k, x] : v) {
                    if (x.absent()) continue;
                    if (!first) s += ',';
                    first = false;
                    s += json_quote(k);
                    s += ':';
                    x.write(s, depth + 1);
                }
                s += '}';
            } else {
                throw std::logic_error("bytes have no JSON");
            }
        },
        v_);
}

void Json::write(std::string& s, int indent, int depth) const {
    if (depth > DEEPEST) throw std::invalid_argument("JSON nested deeper than " + std::to_string(DEEPEST));
    const auto line = [&](int d) {
        s += '\n';
        s.append(static_cast<std::size_t>(indent * d), ' ');
    };
    if (const auto* a = std::get_if<Array>(&v_)) {
        if (a->empty()) return void(s += "[]");
        s += '[';
        for (std::size_t i = 0; i < a->size(); ++i) {
            if (i) s += ',';
            line(depth + 1);
            (*a)[i].write(s, indent, depth + 1);
        }
        line(depth);
        s += ']';
    } else if (const auto* o = std::get_if<Object>(&v_)) {
        bool any = false;
        s += '{';
        for (const auto& [k, x] : *o) {
            if (x.absent()) continue;
            if (any) s += ',';
            any = true;
            line(depth + 1);
            s += json_quote(k);
            s += ": ";
            x.write(s, indent, depth + 1);
        }
        if (any) line(depth);
        s += '}';
    } else {
        write(s, depth);
    }
}

std::string Json::text() const {
    std::string s;
    write(s);
    return s;
}

std::string Json::text(int indent) const {
    std::string s;
    write(s, indent, 0);
    return s;
}

Json Json::parse(std::string_view text) {
    rapidjson::Document d;
    d.Parse<rapidjson::kParseFullPrecisionFlag | rapidjson::kParseIterativeFlag>(text.data(), text.size());
    if (d.HasParseError()) throw std::invalid_argument("no JSON");
    return from_rapid(d);
}

namespace {

Json value_to_json(const Value& v, int depth) {
    if (depth > DEEPEST) throw std::invalid_argument("JSON nested deeper than " + std::to_string(DEEPEST));
    if (v.is_null()) return nullptr;
    if (v.is_bool()) return v.boolean();
    if (v.is_number()) return v.number();
    if (v.is_string()) return std::string(v.string());
    if (v.is_bytes()) return Bytes{{v.bytes().begin(), v.bytes().end()}};
    if (v.is_array()) {
        Json::Array a;
        for (std::size_t i = 0; i < v.size(); ++i) a.push_back(value_to_json(v[i], depth + 1));
        return a;
    }
    Json o = Json::object();
    for (const std::string_view k : v.keys()) o.set(k, value_to_json(v[k], depth + 1));
    return o;
}

}  // namespace

Json Json::of(const Value& v) { return value_to_json(v, 0); }

Json json_of(const rapidjson::Value& v) { return from_rapid(v); }

/* ------------------------------------------------------------ values.ts wire codec */

namespace core {

struct Decoded::Held {
    rapidjson::Document doc;
    Parts parts;
};

Decoded::Decoded(std::vector<std::uint8_t> bytes) : bytes_(std::move(bytes)), held_(std::make_unique<Held>()), root_(nullptr, nullptr) {
    if (bytes_.size() < 4) throw std::invalid_argument("values shorter than their length");
    const std::size_t n = (std::size_t(bytes_[0]) << 24) | (std::size_t(bytes_[1]) << 16) | (std::size_t(bytes_[2]) << 8) | bytes_[3];
    if (n > bytes_.size() - 4) throw std::invalid_argument("values shorter than their text");
    held_->doc.Parse<rapidjson::kParseFullPrecisionFlag | rapidjson::kParseIterativeFlag>(reinterpret_cast<const char*>(bytes_.data() + 4), n);
    if (held_->doc.HasParseError()) throw std::invalid_argument("values whose text is not JSON");
    held_->parts = Parts(bytes_.data() + 4 + n, bytes_.size() - 4 - n);
    root_ = Value(&held_->doc, &held_->parts);
}

Decoded::~Decoded() = default;

std::vector<std::uint8_t> encode(const Out& out) {
    rapidjson::StringBuffer text;
    rapidjson::Writer<rapidjson::StringBuffer> w(text);
    std::vector<std::uint8_t> parts;
    write_wire(w, out, parts);
    const std::size_t n = text.GetSize();
    std::vector<std::uint8_t> bytes(4 + n + parts.size());
    bytes[0] = static_cast<std::uint8_t>(n >> 24);
    bytes[1] = static_cast<std::uint8_t>(n >> 16);
    bytes[2] = static_cast<std::uint8_t>(n >> 8);
    bytes[3] = static_cast<std::uint8_t>(n);
    std::memcpy(bytes.data() + 4, text.GetString(), n);
    if (!parts.empty()) std::memcpy(bytes.data() + 4 + n, parts.data(), parts.size());
    return bytes;
}

}  // namespace core

}  // namespace cadeng
