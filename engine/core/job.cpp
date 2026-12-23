#include "core/job.hpp"

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include <chrono>
#include <cmath>
#include <memory>

#include "core/frames.hpp"
#include "core/json.hpp"

namespace cadeng::core {

namespace {

class Running : public Job {
public:
    Running(const Table& table, const Value& args, const Kept& kept, const std::atomic<bool>* stop, int threads, const Pool* pool, int channel) : table_(table), args_(args), kept_(kept), stop_(stop), threads_(threads), pool_(pool), channel_(channel) {}
    const Value& args() const override { return args_; }
    bool stopped() const override { return stop_ && stop_->load(std::memory_order_relaxed); }
    std::span<const std::uint8_t> held(std::string_view key) override {
        platform::Mapped m;
        if (!kept_.map(key, m)) throw NotHeld(std::string(key));
        mapped_.push_back(std::move(m));
        return mapped_.back().bytes();
    }
    void keep(std::string_view key, std::span<const std::uint8_t> bytes) override {
        if (channel_ < 0) return kept_.hold(key, bytes);
        if (!Kept::is_key(key)) throw std::invalid_argument("not a key the engine keeps a file by: " + std::string(key));
        const auto frame = framed("{\"keep\":\"" + std::string(key) + "\",\"size\":" + std::to_string(bytes.size()) + "}", bytes);
        if (!platform::write_all(channel_, frame.data(), frame.size())) throw std::runtime_error("the engine is gone");
    }
    int threads() const override { return threads_; }
    std::shared_ptr<const Value> ask(std::string_view name, const Out& args) override {
        const Entry* entry = table_.find(name);
        if (!entry) throw std::runtime_error("no job " + std::string(name) + " in the engine");
        // A child's job asked from the pool is done in a child of its own; asked from a child, here, as this process is one.
        if (entry->child && pool_) {
            auto answer = std::make_shared<Decoded>(pool_->child(name, encode(args), stop_));
            return std::shared_ptr<const Value>(answer, &answer->root());
        }
        const Decoded sent(encode(args));
        Running asked(table_, sent.root(), kept_, stop_, threads_, pool_, channel_);
        auto answer = std::make_shared<Decoded>(encode(entry->work(asked)));
        return std::shared_ptr<const Value>(answer, &answer->root());
    }
    std::vector<std::uint8_t> run(std::string_view program, std::span<const std::uint8_t> input) override {
        if (!pool_) throw std::runtime_error("a child's job runs no program of the engine's: " + std::string(program));
        return pool_->program(program, input, stop_);
    }

private:
    const Table& table_;
    const Value& args_;
    const Kept& kept_;
    const std::atomic<bool>* stop_;
    int threads_;
    const Pool* pool_;
    int channel_;
    std::vector<platform::Mapped> mapped_;
};

}  // namespace

Answer failure(std::string failed, std::string end) {
    Answer a;
    a.failed = std::move(failed);
    a.end = std::move(end);
    return a;
}

void perform(const Table& table, const Entry& entry, std::vector<std::uint8_t> args, const Kept& kept, const std::atomic<bool>* stop, int threads, const Pool* pool, int channel, const std::function<void(Answer)>& answered) {
    const auto t0 = std::chrono::steady_clock::now();
    Answer a;
    try {
        const Decoded sent(std::move(args));
        Running job(table, sent.root(), kept, stop, threads, pool, channel);
        a.body = encode(entry.work(job));
        a.ok = true;
    } catch (const NotHeld& e) {
        a = failure(e.what(), "not-held");
    } catch (const std::exception& e) {
        a = failure(e.what(), "threw");
    } catch (...) {
        a = failure("it threw what is no error", "threw");
    }
    a.ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    answered(std::move(a));
}

std::string head_of(const Answer& answer, const std::uint64_t* id) {
    rapidjson::StringBuffer s;
    rapidjson::Writer<rapidjson::StringBuffer> w(s);
    w.StartObject();
    if (id) {
        w.Key("id");
        w.Uint64(*id);
    }
    if (answer.ok) {
        w.Key("ms");
        w.Int64(std::llround(answer.ms));
        w.Key("size");
        w.Uint64(answer.body.size());
    } else {
        w.Key("failed");
        w.String(answer.failed.data(), static_cast<rapidjson::SizeType>(answer.failed.size()));
        w.Key("end");
        w.String(answer.end.data(), static_cast<rapidjson::SizeType>(answer.end.size()));
        if (answer.signal) {
            w.Key("signal");
            w.Int(answer.signal);
        } else if (answer.end == "crashed") {
            w.Key("code");
            w.Int(answer.code);
        }
    }
    w.EndObject();
    return {s.GetString(), s.GetSize()};
}

Answer answer_of(const rapidjson::Value& head, std::vector<std::uint8_t> body) {
    Answer a;
    if (head.HasMember("failed") && head["failed"].IsString()) {
        a.failed = head["failed"].GetString();
        a.end = head.HasMember("end") && head["end"].IsString() ? head["end"].GetString() : "threw";
        return a;
    }
    a.ok = true;
    a.ms = head.HasMember("ms") && head["ms"].IsNumber() ? head["ms"].GetDouble() : 0;
    a.body = std::move(body);
    return a;
}

}  // namespace cadeng::core
