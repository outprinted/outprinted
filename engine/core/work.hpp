// Core job types shared by every engine domain (core/json.cpp, core/job.cpp):
// arguments read from values.ts frames (`Value`), ordered JSON/RPC values
// returned as plain data (`Json`, aliased as `Out`, plus `Bytes`), the job
// execution handle (`Job`), and the registration interface (`Registry`).
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

namespace cadeng {

/// A value a job is sent, as values.ts wrote it: what it is not fails the job, in words.
class Value {
public:
    Value(const void* json, const void* parts) : json_(json), parts_(parts) {}
    bool is_null() const;
    bool is_bool() const;
    bool is_number() const;
    bool is_string() const;
    bool is_array() const;
    bool is_object() const;
    /// A typed array, or an ArrayBuffer.
    bool is_bytes() const;
    bool boolean() const;
    double number() const;
    std::string_view string() const;
    /// An array's length.
    std::size_t size() const;
    Value operator[](std::size_t at) const;
    /// An object's member, null where it has none.
    Value operator[](std::string_view key) const;
    /// An object's members' names, in its order.
    std::vector<std::string_view> keys() const;
    /// A typed array's bytes, or an ArrayBuffer's.
    std::span<const std::uint8_t> bytes() const;

private:
    const void* json_;
    const void* parts_;
};

/// Bytes a job answers, which cross as values.ts's `Uint8Array`.
struct Bytes {
    std::vector<std::uint8_t> data;
};

/// Ordered JSON and job-answer value: objects preserve key insertion order so
/// job responses and slicer configs stay deterministic, while `Bytes` ride
/// zero-copy in values.ts binary frames without converting between tree types.
class Json {
public:
    using Object = std::vector<std::pair<std::string, Json>>;
    using Array = std::vector<Json>;
    using Variant = std::variant<std::monostate, std::nullptr_t, bool, double, std::string, Array, Object, Bytes>;

    Json() : v_(std::monostate{}) {}                             // absent: omitted from object output
    Json(std::nullptr_t) : v_(nullptr) {}                        // NOLINT(google-explicit-constructor)
    Json(bool b) : v_(b) {}                                      // NOLINT(google-explicit-constructor)
    Json(double x) : v_(x) {}                                    // NOLINT(google-explicit-constructor)
    Json(int x) : v_(static_cast<double>(x)) {}                  // NOLINT(google-explicit-constructor)
    Json(long x) : v_(static_cast<double>(x)) {}                 // NOLINT(google-explicit-constructor)
    Json(long long x) : v_(static_cast<double>(x)) {}            // NOLINT(google-explicit-constructor)
    Json(unsigned x) : v_(static_cast<double>(x)) {}             // NOLINT(google-explicit-constructor)
    Json(unsigned long x) : v_(static_cast<double>(x)) {}        // NOLINT(google-explicit-constructor)
    Json(unsigned long long x) : v_(static_cast<double>(x)) {}   // NOLINT(google-explicit-constructor)
    Json(const char* s) : v_(std::string(s)) {}                  // NOLINT(google-explicit-constructor)
    Json(std::string s) : v_(std::move(s)) {}                    // NOLINT(google-explicit-constructor)
    Json(Array a) : v_(std::move(a)) {}                          // NOLINT(google-explicit-constructor)
    Json(Object o) : v_(std::move(o)) {}                         // NOLINT(google-explicit-constructor)
    Json(Bytes b) : v_(std::move(b)) {}                          // NOLINT(google-explicit-constructor)
    static Json object() { return Json(Object{}); }
    static Json array() { return Json(Array{}); }

    /// JSON text read, each object's keys in the text's order, a key given twice its last value in its first place; std::invalid_argument where it is no JSON, or nests deeper than 512 levels.
    static Json parse(std::string_view text);
    /// A value a job is sent, as it was written.
    static Json of(const Value& v);

    bool absent() const { return std::holds_alternative<std::monostate>(v_); }
    bool is_null() const { return std::holds_alternative<std::nullptr_t>(v_); }
    bool is_bool() const { return std::holds_alternative<bool>(v_); }
    bool is_number() const { return std::holds_alternative<double>(v_); }
    bool is_string() const { return std::holds_alternative<std::string>(v_); }
    bool is_array() const { return std::holds_alternative<Array>(v_); }
    bool is_object() const { return std::holds_alternative<Object>(v_); }
    bool boolean() const { return std::get<bool>(v_); }
    /// An object's member set, where it was or last.
    Json& set(std::string_view key, Json value);
    /// An object's member taken out.
    Json& erase(std::string_view key);
    /// An object's member, or absent.
    const Json& operator[](std::string_view key) const;
    /// Each member of another object set here, in its order.
    Json& merge(const Json& other);
    Json& push(Json value);
    Object& members() { return std::get<Object>(v_); }
    const Object& members() const { return std::get<Object>(v_); }
    Array& items() { return std::get<Array>(v_); }
    const Array& items() const { return std::get<Array>(v_); }
    double number() const { return std::get<double>(v_); }
    const std::string& string() const { return std::get<std::string>(v_); }
    const Variant& variant() const { return v_; }

    /// It as JSON text: compact, or with `indent` spaces a level, a member a line.
    std::string text() const;
    std::string text(int indent) const;

private:
    Variant v_;
    void write(std::string& s, int depth = 0) const;
    void write(std::string& s, int indent, int depth) const;
};

using Out = Json;

/// A key the engine holds nothing under, which a job named: the box's NOT_HELD, which its asker answers by handing the bytes and asking again.
struct NotHeld : std::runtime_error {
    explicit NotHeld(const std::string& key) : std::runtime_error("the box does not hold " + key) {}
};

/// A job's handle on the engine while it runs.
class Job {
public:
    virtual ~Job() = default;
    /// What it was sent: its arguments, an array.
    virtual const Value& args() const = 0;
    /// Whether whoever asked stopped it or its time is up: a long pool job asks as it goes, and returns.
    virtual bool stopped() const = 0;
    /// The bytes the engine holds under `key`, mapped while the job runs; NotHeld where it holds none.
    virtual std::span<const std::uint8_t> held(std::string_view key) = 0;
    /// `bytes` held under `key` from now on, for any job of any engine of the machine.
    virtual void keep(std::string_view key, std::span<const std::uint8_t> bytes) = 0;
    /// The threads it may use.
    virtual int threads() const = 0;
    /// What another job of the engine answers `args`, asked from this one, on its thread (e.g. `cad.pictures`).
    virtual std::shared_ptr<const Value> ask(std::string_view job, const Out& args) = 0;
    /// What a program of the engine's install (`bin/` beside the engine) writes on its stdout, handed `input` on its stdin.
    virtual std::vector<std::uint8_t> run(std::string_view program, std::span<const std::uint8_t> input) = 0;
};

using Work = std::function<Out(Job&)>;

/// Where a domain registers its jobs.
class Registry {
public:
    virtual ~Registry() = default;
    /// A job on data the engine made, run on its thread pool.
    virtual void pool(std::string_view name, Work work) = 0;
    /// A job on what is not ours to trust, run in a child forked for it.
    virtual void child(std::string_view name, Work work) = 0;
    /// A child job where the system forks (platform.hpp `forks`), and a pool job where it does not.
    void forked(std::string_view name, Work work);
};

}  // namespace cadeng
