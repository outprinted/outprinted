#include "core/zygote.hpp"

#include <rapidjson/document.h>

#include <map>

#include "compute/compute.hpp"
#include "core/frames.hpp"
#include "core/job.hpp"

namespace cadeng::core {

namespace {

/// A child's life: its limits set, what it says sent where its run says, its arguments read, its job done, its answer written.
[[noreturn]] void child(const Table& table, const Kept& kept, const std::string& name, platform::Fd channel, const platform::Limits& limits, int threads, const std::string& said) {
    // Close every inherited fd except the IPC channel so children cannot hold the engine lock or drain the zygote's SIGCHLD pipe.
    platform::close_all_but(channel.get());
    platform::become_child(limits);
    if (!said.empty()) platform::say_to(said);
    compute::cap(threads);
    Frame sent;
    if (!read_frame(channel.get(), sent)) platform::exit_now(1);
    const Entry* entry = table.find(name);
    const auto answered = [&channel](const Answer& answer) {
        const auto bytes = framed(head_of(answer), answer.body);
        platform::write_all(channel.get(), bytes.data(), bytes.size());
    };
    if (!entry) answered(failure("no job " + name + " in the engine", "unknown"));
    else perform(table, *entry, std::move(sent.body), kept, nullptr, threads, nullptr, channel.get(), answered);
    platform::exit_now(0);
}

/// A child's job as the engine says it: what to run and its limits.
struct Asked {
    std::string name;
    platform::Limits limits;
    int threads = 1;
    std::string said;
};

Asked asked_of(const rapidjson::Document& m) {
    return {m["job"].GetString(), {m["nice"].GetInt(), m.HasMember("idle") && m["idle"].GetBool(), m.HasMember("files") && m["files"].IsUint64() ? static_cast<std::size_t>(m["files"].GetUint64()) : 0, m.HasMember("processor") && m["processor"].IsInt() ? m["processor"].GetInt() : 0}, m["threads"].GetInt(), m.HasMember("said") && m["said"].IsString() ? m["said"].GetString() : ""};
}

[[noreturn]] void zygote(platform::Fd engine, const Table& table, const Kept& kept) {
    // Out of the engine's group, which its server kills where the engine ends or is lost: it ends its children's groups itself, as the engine's end of it closes.
    platform::own_group();
    // What a child's processes leave when they end, the child among them, is the zygote's: in a group or a session of their own too, which ending the child's group does not reach.
    platform::adopt_orphans();
    // What a child's libraries print is no answer of the engine's.
    platform::stdout_to_stderr();
    const int ending = platform::children_ending();
    std::map<std::uint64_t, int> pids;
    std::map<int, std::uint64_t> jobs;
    const auto end = [&pids]() {
        for (const auto& [_, pid] : pids) platform::end_group(pid);
        platform::end_children();
        platform::exit_now(0);
    };
    // A killed engine's child may end before the zygote reads the engine's end closing: a message the engine can no longer take ends the zygote as that close does. Thrown, its error on the stderr it shares with the engine would read as why the engine ended.
    const auto tell = [&engine, &end](const std::string& message) {
        try {
            platform::send_message(engine.get(), message);
        } catch (const platform::Failed&) {
            end();
        }
    };
    for (;;) {
        std::vector<platform::Watched> watched{{engine.get()}, {ending}};
        platform::wait(watched, -1);
        if (watched[1].readable) {
            platform::drain(ending);
            platform::Ended ended;
            while (platform::reap(ended)) {
                const auto it = jobs.find(ended.pid);
                if (it == jobs.end()) continue;
                const std::uint64_t job = it->second;
                pids.erase(job);
                jobs.erase(it);
                tell("{\"ended\":" + std::to_string(job) + ",\"code\":" + std::to_string(ended.code) + ",\"signal\":" + std::to_string(ended.signal) + "}");
            }
            // Every child of the zygote that is no job's was left to it: ended, and what it leaves in turn at its reaping.
            for (const int pid : platform::children())
                if (!jobs.contains(pid)) platform::end_process(pid);
        }
        if (!watched[0].readable) continue;
        std::string message;
        platform::Fd channel;
        if (!platform::receive_message(engine.get(), message, channel)) end();
        rapidjson::Document m;
        m.Parse(message.data(), message.size());
        if (m.HasParseError() || !m.IsObject()) continue;
        if (m.HasMember("kill")) {
            const auto it = pids.find(m["kill"].GetUint64());
            if (it != pids.end()) platform::end_group(it->second);
            continue;
        }
        if (m.HasMember("pause") || m.HasMember("resume")) {
            const bool paused = m.HasMember("pause");
            const auto it = pids.find(m[paused ? "pause" : "resume"].GetUint64());
            if (it != pids.end()) (paused ? platform::pause_group : platform::resume_group)(it->second);
            continue;
        }
        if (!m.HasMember("fork") || !channel) continue;
        const std::uint64_t job = m["fork"].GetUint64();
        const Asked a = asked_of(m);
        const int pid = platform::fork_process();
        if (pid == 0) {
            engine = platform::Fd();
            child(table, kept, a.name, std::move(channel), a.limits, a.threads, a.said);
        }
        pids[job] = pid;
        jobs[pid] = job;
        tell("{\"forked\":" + std::to_string(job) + ",\"pid\":" + std::to_string(pid) + "}");
    }
}

}  // namespace

[[noreturn]] void ahead(const Table& table, const Kept& kept, const std::string& channel) {
    // What a child's libraries print is no answer of the engine's.
    platform::stdout_to_stderr();
    std::string message;
    platform::Fd stream;
    if (!platform::job_ahead(channel, message, stream)) platform::exit_now(0);
    rapidjson::Document m;
    m.Parse(message.data(), message.size());
    if (m.HasParseError() || !m.IsObject() || !m.HasMember("fork")) platform::exit_now(1);
    const Asked a = asked_of(m);
    child(table, kept, a.name, std::move(stream), a.limits, a.threads, a.said);
}

Zygote::Zygote(const Table& table, const Kept& kept, int places) {
    if (!platform::forks()) {
        ahead_ = std::make_unique<platform::Ahead>(places);
        return;
    }
    auto [mine, theirs] = platform::message_pair();
    if (platform::fork_process() == 0) {
        mine = platform::Fd();
        zygote(std::move(theirs), table, kept);
    }
    fd_ = std::move(mine);
}

void Zygote::fork(std::uint64_t job, const std::string& name, platform::Fd channel, const platform::Limits& limits, int threads, const std::string& said) {
    rapidjson::Document m(rapidjson::kObjectType);
    auto& a = m.GetAllocator();
    m.AddMember("fork", job, a);
    m.AddMember("job", rapidjson::Value(name.c_str(), a), a);
    m.AddMember("nice", limits.nice, a);
    m.AddMember("idle", limits.idle, a);
    if (limits.files) m.AddMember("files", static_cast<std::uint64_t>(limits.files), a);
    if (limits.processor) m.AddMember("processor", limits.processor, a);
    m.AddMember("threads", threads, a);
    if (!said.empty()) m.AddMember("said", rapidjson::Value(said.c_str(), a), a);
    if (ahead_) return ahead_->start(job, text(m), std::move(channel), limits);
    platform::send_message(fd_.get(), text(m), channel.get());
    sent_[job] = std::move(channel);
}

void Zygote::kill(std::uint64_t job) {
    if (ahead_) return ahead_->end(job);
    platform::send_message(fd_.get(), "{\"kill\":" + std::to_string(job) + "}");
}

void Zygote::pause(std::uint64_t job, bool paused) {
    if (ahead_) return ahead_->pause(job, paused);
    platform::send_message(fd_.get(), std::string("{\"") + (paused ? "pause" : "resume") + "\":" + std::to_string(job) + "}");
}

bool Zygote::report(Report& out) {
    std::string message;
    platform::Fd none;
    if (!platform::receive_message(fd(), message, none)) return false;
    rapidjson::Document m;
    m.Parse(message.data(), message.size());
    out = Report();
    if (m.HasMember("forked")) {
        out.job = m["forked"].GetUint64();
        out.forked = true;
        out.pid = m["pid"].GetInt();
    } else {
        out.job = m["ended"].GetUint64();
        out.ended.code = m["code"].GetInt();
        out.ended.signal = m["signal"].GetInt();
    }
    sent_.erase(out.job);
    return true;
}

}  // namespace cadeng::core
