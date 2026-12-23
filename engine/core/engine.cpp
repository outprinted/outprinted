#include "core/engine.hpp"

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <future>
#include <limits>
#include <list>
#include <map>
#include <memory>
#include <mutex>

#include "compute/compute.hpp"
#include "core/frames.hpp"
#include "core/job.hpp"
#include "core/kept.hpp"
#include "core/line.hpp"
#include "core/json.hpp"
#include "core/zygote.hpp"

namespace cadeng::core {

namespace {

/// How often kept data is swept, ms.
constexpr std::int64_t SWEEP_EVERY = 60'000;
/// How soon a batch waiting for memory looks again, ms.
constexpr int MEMORY_AGAIN = 1'000;
/// How often what a run's child has said, and what it wrote in its run's folder, is measured against what it may, and so is
/// the processor's time of an idle child's group where the system may not hold it to that (platform.hpp `group_processor_ms`), ms.
constexpr std::int64_t LOOK_EVERY = 250;
/// Max entries allowed in a run folder before failing the job as excessive writes.
constexpr std::size_t RUN_ENTRIES = 20'000;
/// How often whether the machine runs on its battery is read again while work nobody waits on is there, ms.
constexpr std::int64_t POWER_EVERY = 5'000;
/// The most a program a pool job runs (Job::run) may write on its stdout, and say on its stderr, bytes.
constexpr std::size_t PROGRAM_SAYS = std::size_t(64) << 20;
/// How much of what such a program said on its stderr a failure of it says, bytes.
constexpr std::size_t PROGRAM_TAIL = 2048;
/// How often a pool job waiting on its program looks at whether it was stopped, ms.
constexpr int STOP_EVERY = 50;

/// Bytes as a person reads them: whole MB.
std::string mb(std::size_t bytes) { return std::to_string((bytes + (1 << 20) - 1) >> 20) + " MB"; }

std::int64_t steady_ms() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

struct Client;

/// A child a pool job asks for (Job::run, Job::ask), handed from its thread to the loop: its job (the core's `run` for a program of the install) and its arguments, its class, its run's file, the most it may say there and add to its folder, the loop's task for it once it has one, and what it came to.
struct Asked {
    std::string job = "run";
    std::vector<std::uint8_t> args;
    compute::Class cls = compute::Class::batch;
    std::string said;
    std::size_t most = 0;
    std::size_t writes = 0;
    std::string dir;
    /// Its asker's time, ms: one of work nobody waits on is held to it as its own (`children_asked`).
    int timeout = 0;
    std::uint64_t task = 0;
    std::promise<Answer> answered;
};

struct Task {
    std::uint64_t id = 0;
    Client* client = nullptr;
    std::uint64_t asked = 0;
    std::string name;
    const Entry* entry = nullptr;
    compute::Class cls = compute::Class::batch;
    int timeout = 0;
    /// When it is past its time: counted from its start, a child's from its turn. None for work nobody waits on, which is
    /// held to the processor's time it has had instead: a child by the system (`processor`), a pool job on its thread's
    /// clock from where it began (`began`).
    std::int64_t deadline = std::numeric_limits<std::int64_t>::max();
    /// An idle child's: the most of the processor's time it may have, s, past which the system ends it (platform.hpp Limits), or
    /// the engine a second on where the system may not (`group_processor_ms`).
    int processor = 0;
    /// A child's process, once forked.
    int pid = 0;
    /// The connection that forks its child where another program does (`Client::zygote`); none for the engine's own zygote's.
    Client* zygote = nullptr;
    /// When its child's turn came, ms: one a zygote of another program forks answers how long it ran (`exited_answer`).
    std::int64_t at = 0;
    /// Work nobody waited on that an ask came to wait on, as asked work from then on, until none waits (`lift`).
    bool lifted = false;
    /// An idle pool job's: the idle thread's processor time as it began there, ms (compute.hpp `idle_ms`), -1 until it has.
    std::shared_ptr<std::atomic<std::int64_t>> began;
    std::vector<std::uint8_t> args;
    /// A run's: the file its child says what it says in, and the most it may say there, bytes; the most it may add to
    /// its run's folder (`dir`), bytes, and what that held as it started.
    std::string said;
    std::size_t most = 0;
    std::size_t writes = 0;
    std::size_t had = 0;
    std::string dir;
    /// Why the engine ended it, once it has: stopped, timeout, overflow, preempted, or its asker gone; and a child's answer
    /// in words of that, told once its process has ended.
    std::string ending;
    Answer ended_answer;
    /// An idle child's: stopped where it is (engine.hpp), which spends none of its processor's time.
    bool paused = false;
    // A child's: its turn has come.
    bool sent = false;
    bool exited = false;
    bool answered = false;
    platform::Ended ended;
    std::unique_ptr<Conn> channel;
    Answer answer;
    // A pool job's.
    std::shared_ptr<std::atomic<bool>> stop;
    /// A program a pool job runs: the job's thread, which waits on it.
    std::shared_ptr<Asked> waiter;
};

/// What an idle pool job has left of its time on its thread's processor clock since it began (`Task::began`), ms; -1 for any other job, and one that has not begun.
std::int64_t left(const Task& t) {
    const std::int64_t from = t.began ? t.began->load(std::memory_order_acquire) : -1;
    return from < 0 ? -1 : std::max<std::int64_t>(0, t.timeout - (compute::idle_ms() - from));
}

/// Its end past its time, in words: of the processor's time where work nobody waits on is held to that.
std::string past(const Task& t) {
    char seconds[32];
    std::snprintf(seconds, sizeof seconds, "%g", t.processor ? static_cast<double>(t.processor) : t.timeout / 1000.0);
    return t.name + " ran past " + seconds + (t.processor || t.began ? " s of the processor's time" : " s") + " and was stopped";
}

struct Client {
    explicit Client(platform::Fd fd) : conn(std::move(fd)) {}
    Conn conn;
    /// Its ids, and the engine's tasks they name.
    std::map<std::uint64_t, std::uint64_t> asked;
    /// The job it forks children for, where it said it is a zygote of its own (engine.hpp); empty for a server.
    std::string zygote;
};

/// A pool job done, as the pool's thread hands it back.
struct Done {
    std::uint64_t task;
    Answer answer;
};

class Engine {
public:
    Engine(const Options& options, const Table& table)
        : options_(options), table_(table), folder_(options.folder.empty() ? platform::engine_folder() : (platform::make_folder(options.folder), options.folder)), name_(platform::unique_name()), socket_(folder_ + "/" + name_ + ".sock"), runs_(folder_ + "/runs/" + name_), kept_(folder_ + "/kept"), line_(options.places, platform::cores()) {}

    int run() {
        // Where the system forks: on Windows its children are started ahead, and its loader starts threads of its own.
        if (platform::forks())
            if (const int n = platform::threads(); n != 1) {
                std::fprintf(stderr, "cad-engine: %d threads were started as its halves loaded, and a child forked from it would wait on them\n", n - 1);
                return 1;
            }
        // Its own folder to work in, and its children to start in, not wherever its server was started.
        platform::work_in(folder_);
        // Its lock first, held for its life, then what it leaves; then what engines no longer running left, theirs unlocked.
        lock_ = platform::hold_lock(folder_ + "/" + name_ + ".lock");
        platform::make_folder(folder_ + "/runs");
        platform::make_folder(runs_);
        sweep_engines();
        kept_.sweep();
        zygote_ = std::make_unique<Zygote>(table_, kept_, options_.places);
        // Asked to end as its server's end is: in its own time, what it leaves removed and its children's groups ended. The zygote, forked before, keeps the signals' own ends.
        const int asked = platform::ending_asked();
        compute::start(platform::cores());
        listener_ = platform::listen_at(socket_);
        auto [r, w] = platform::stream_pair();
        wake_read_ = std::move(r);
        wake_write_ = std::move(w);
        platform::nonblocking(wake_read_.get());
        platform::nonblocking(wake_write_.get());
        platform::nonblocking(0);
        const std::string ready = "ready " + platform::address_of(socket_) + "\n";
        platform::write_all(1, ready.data(), ready.size());
        platform::stdout_to_stderr();
        swept_ = steady_ms();
        for (;;) {
            const std::int64_t at = steady_ms();
            if (idle_there() && at - powered_ >= POWER_EVERY) look_at_power(at);
            const std::vector<Line::Start> starting = line_.starts(platform::memory_free(), !battery_);
            // Work nobody waits on stopped before work someone waits on starts, and let go on once none is left.
            hold_idle();
            for (const Line::Start& s : starting) start_child(s);
            if (line_.waits_for_memory()) preempt_idle();
            std::vector<platform::Watched> watched{{0}, {listener_.get()}, {zygote_->fd()}, {wake_read_.get()}, {asked}};
            constexpr std::size_t OWN = 5;
            std::vector<Client*> clients;
            for (auto& c : clients_) {
                watched.push_back({c->conn.fd(), c->conn.sending()});
                clients.push_back(c.get());
            }
            std::vector<std::uint64_t> channels;
            for (auto& [id, t] : tasks_)
                if (t->channel) {
                    watched.push_back({t->channel->fd(), t->channel->sending()});
                    channels.push_back(id);
                }
            platform::wait(watched, wait_ms());

            if (watched[0].readable) {
                char buf[256];
                if (platform::read_some(0, buf, sizeof buf) == 0) return stop_all();
            }
            if (watched[1].readable) accept_all();
            if (watched[2].readable && !zygote_said()) {
                std::fprintf(stderr, "cad-engine: its zygote ended\n");
                return 1;
            }
            if (watched[3].readable) {
                pool_done();
                children_asked();
            }
            if (watched[4].readable) return stop_all();
            for (std::size_t i = 0; i < clients.size(); ++i) {
                const auto& w = watched[OWN + i];
                Client* c = clients[i];
                if (w.readable && !read_client(*c)) {
                    gone(c);
                    continue;
                }
                if (c->conn.sending() && !c->conn.push()) gone(c);
            }
            for (std::size_t i = 0; i < channels.size(); ++i) {
                const auto& w = watched[OWN + clients.size() + i];
                const auto it = tasks_.find(channels[i]);
                if (it == tasks_.end() || !it->second->channel) continue;
                Task& t = *it->second;
                if (w.readable) read_channel(t);
                if (t.channel && t.channel->sending() && !t.channel->push()) t.channel.reset();
            }
            const std::int64_t now = steady_ms();
            std::vector<Task*> late;
            for (auto& [_, t] : tasks_)
                if (t->ending.empty() && (now >= t->deadline || left(*t) == 0)) late.push_back(t.get());
            for (Task* t : late) end(*t, "timeout");
            if (now - looked_ >= LOOK_EVERY) {
                looked_ = now;
                std::vector<Task*> over;
                std::vector<Task*> wrote;
                std::vector<Task*> spent;
                for (auto& [_, t] : tasks_) {
                    if (!t->ending.empty() || !t->sent || t->exited) continue;
                    if (t->most && platform::size_of(t->said) > t->most) over.push_back(t.get());
                    else if (t->writes && grown(*t) > t->writes) wrote.push_back(t.get());
                    else if (t->processor && t->pid > 0 && platform::group_processor_ms(t->pid) > (t->processor + 1) * std::int64_t{1000}) spent.push_back(t.get());
                }
                for (Task* t : over) end(*t, "overflow");
                for (Task* t : wrote) end(*t, "wrote");
                for (Task* t : spent) end(*t, "timeout");
            }
            if (now - swept_ >= SWEEP_EVERY) {
                kept_.sweep();
                swept_ = now;
            }
        }
    }

private:
    /// What engines no longer running left: each one's socket, runs' folder and lock, where its lock is held by none; and what has no lock at all an hour on. Not by a pid, which may be reused or belong to another PID namespace.
    void sweep_engines() const {
        const std::int64_t old = platform::now_ms() - 60 * 60 * 1000;
        const auto dead = [&](const std::string& name) {
            const std::string lock = folder_ + "/" + name + ".lock";
            return name != name_ && (platform::changed_at(lock) ? !platform::locked(lock) : platform::changed_at(folder_ + "/runs/" + name) < old && platform::changed_at(folder_ + "/" + name + ".sock") < old);
        };
        // Each judged before anything is removed: a lock removed first would leave its socket to the hour's rule.
        std::vector<std::string> runs, files;
        for (const std::string& entry : platform::names(folder_ + "/runs"))
            if (dead(entry)) runs.push_back(folder_ + "/runs/" + entry);
        for (const std::string& entry : platform::names(folder_)) {
            const auto dot = entry.rfind('.');
            if (dot == std::string::npos || (entry.substr(dot) != ".sock" && entry.substr(dot) != ".lock")) continue;
            if (dead(entry.substr(0, dot))) files.push_back(folder_ + "/" + entry);
        }
        for (const std::string& run : runs) platform::remove_tree(run);
        for (const std::string& file : files) platform::remove(file);
    }

    int wait_ms() const {
        const std::int64_t now = steady_ms();
        std::int64_t next = swept_ + SWEEP_EVERY;
        for (const auto& [_, t] : tasks_) {
            if (!t->ending.empty()) continue;
            next = std::min(next, t->deadline);
            // Its thread's clock runs no faster than the wall's: not past its time before what it has left of it. And at once
            // where nothing is left, as its thread may have spent since the loop looked last.
            if (const std::int64_t l = left(*t); l >= 0) next = std::min(next, now + l);
        }
        if (idle_there()) next = std::min(next, powered_ + POWER_EVERY);
        bool measured = false;
        for (const auto& [_, t] : tasks_) measured = measured || (t->sent && (t->most || t->writes || t->processor));
        if (measured) next = std::min(next, looked_ + LOOK_EVERY);
        int ms = static_cast<int>(std::max<std::int64_t>(0, next - now));
        if (line_.waits_for_memory()) ms = std::min(ms, MEMORY_AGAIN);
        return ms;
    }

    void accept_all() {
        for (;;) {
            platform::Fd fd = platform::accept_from(listener_.get());
            if (!fd) return;
            auto c = std::make_unique<Client>(std::move(fd));
            c->conn.send(hello());
            c->conn.push();
            clients_.push_back(std::move(c));
        }
    }

    std::string hello() const {
        rapidjson::StringBuffer s;
        rapidjson::Writer<rapidjson::StringBuffer> w(s);
        w.StartObject();
        w.Key("hello");
        w.StartObject();
        w.Key("engine");
        w.String(options_.version.c_str());
        w.Key("folder");
        w.String(folder_.c_str());
        w.Key("runs");
        w.String(runs_.c_str());
        w.EndObject();
        w.EndObject();
        return {s.GetString(), s.GetSize()};
    }

    bool read_client(Client& c) {
        const bool open = c.conn.pull();
        Frame f;
        try {
            while (c.conn.next(f)) asked(c, f);
        } catch (const std::invalid_argument& e) {
            std::fprintf(stderr, "cad-engine: a connection that sent no frame: %s\n", e.what());
            return false;
        }
        return open;
    }

    void reply(Client& c, std::uint64_t id, const Answer& a) { c.conn.send(head_of(a, &id), a.body); }

    void asked(Client& c, Frame& f) {
        const auto& h = f.head;
        if (!c.zygote.empty()) return zygote_told(c, h);
        if (h.HasMember("zygote") && h["zygote"].IsString() && h["zygote"].GetStringLength() > 0) {
            // The one that said so last forks the job's children from now on: one started again, its last gone or going.
            c.zygote = h["zygote"].GetString();
            zygotes_[c.zygote] = &c;
            c.conn.send("{\"zygote\":true}");
            return;
        }
        if (h.HasMember("kill") && h["kill"].IsUint64()) {
            const auto it = c.asked.find(h["kill"].GetUint64());
            if (it == c.asked.end()) return;
            end(*tasks_.at(it->second), "stopped");
            return;
        }
        if ((h.HasMember("lift") && h["lift"].IsUint64()) || (h.HasMember("drop") && h["drop"].IsUint64())) {
            const bool up = h.HasMember("lift");
            const auto it = c.asked.find(h[up ? "lift" : "drop"].GetUint64());
            if (it != c.asked.end()) lift(*tasks_.at(it->second), up);
            return;
        }
        if (!h.HasMember("id") || !h["id"].IsUint64()) return;
        const std::uint64_t id = h["id"].GetUint64();
        if (h.HasMember("hold") && h["hold"].IsString()) {
            try {
                const bool file = h.HasMember("from") && h["from"].IsString() ? kept_.hold_file(h["hold"].GetString(), h["from"].GetString()) : (kept_.hold(h["hold"].GetString(), f.body), true);
                c.conn.send("{\"id\":" + std::to_string(id) + (file ? "}" : ",\"file\":false}"));
            } catch (const std::exception& e) {
                reply(c, id, failure(e.what(), "threw"));
            }
            return;
        }
        if (h.HasMember("power")) {
            look_at_power(steady_ms());
            c.conn.send("{\"id\":" + std::to_string(id) + ",\"battery\":" + (battery_ ? "true" : "false") + "}");
            return;
        }
        if (h.HasMember("lacking") && h["lacking"].IsArray()) {
            rapidjson::StringBuffer s;
            rapidjson::Writer<rapidjson::StringBuffer> w(s);
            w.StartObject();
            w.Key("id");
            w.Uint64(id);
            w.Key("lacks");
            w.StartArray();
            for (const auto& k : h["lacking"].GetArray())
                if (k.IsString() && !kept_.has(k.GetString())) w.String(k.GetString());
            w.EndArray();
            w.EndObject();
            c.conn.send({s.GetString(), s.GetSize()});
            return;
        }
        const auto flag = [&](const char* key) { return h.HasMember(key) && h[key].IsBool() && h[key].GetBool(); };
        if (!h.HasMember("job") || !h["job"].IsString() || !h.HasMember("timeout") || !h["timeout"].IsInt()) {
            reply(c, id, failure("a request the engine has no answer for", "unknown"));
            return;
        }
        const std::string name = h["job"].GetString();
        const Entry* entry = table_.find(name);
        Client* zygote = nullptr;
        if (const auto z = zygotes_.find(name); !entry && z != zygotes_.end()) {
            entry = &forked_;
            zygote = z->second;
        }
        if (!entry) {
            reply(c, id, failure("no job " + name + " in the engine", "unknown"));
            return;
        }
        auto t = std::make_unique<Task>();
        t->id = ++next_;
        t->client = &c;
        t->asked = id;
        t->name = name;
        t->entry = entry;
        t->zygote = zygote;
        t->cls = flag("now") ? compute::Class::now : flag("idle") ? compute::Class::idle : compute::Class::batch;
        t->timeout = std::max(0, h["timeout"].GetInt());
        t->args = std::move(f.body);
        if (h.HasMember("run") && h["run"].IsObject()) {
            const auto& r = h["run"];
            if (r.HasMember("said") && r["said"].IsString()) t->said = r["said"].GetString();
            if (r.HasMember("most") && r["most"].IsUint64()) t->most = static_cast<std::size_t>(r["most"].GetUint64());
            if (r.HasMember("writes") && r["writes"].IsUint64()) t->writes = static_cast<std::size_t>(r["writes"].GetUint64());
            if (r.HasMember("dir") && r["dir"].IsString()) t->dir = r["dir"].GetString();
        }
        Task& task = *t;
        c.asked[id] = task.id;
        tasks_[task.id] = std::move(t);
        if (entry->child) {
            line_.add(task.id, task.cls, flag("alone"));
        } else {
            // Work nobody waits on waits for the jobs before it on its one thread, which a busy machine runs last: its
            // time is the processor's that thread gives it from where it begins (`start_pool`), not the clock's from here.
            if (task.cls != compute::Class::idle) task.deadline = steady_ms() + task.timeout;
            started(task);
            start_pool(task);
        }
    }

    /// Its asker told its turn has come: a child's time counts from here.
    void started(Task& t) {
        if (!t.client) return;
        t.client->conn.send("{\"id\":" + std::to_string(t.asked) + ",\"started\":true}");
    }

    void start_pool(Task& t) {
        t.stop = std::make_shared<std::atomic<bool>>(false);
        if (t.cls == compute::Class::idle) t.began = std::make_shared<std::atomic<std::int64_t>>(-1);
        const std::uint64_t id = t.id;
        const Entry* entry = t.entry;
        auto stop = t.stop;
        compute::run(t.cls, [this, id, entry, stop, began = t.began, cls = t.cls, timeout = t.timeout, args = std::move(t.args)]() mutable {
            // On the idle thread, its time counted from here, the loop woken to count it.
            if (began) {
                began->store(compute::idle_ms(), std::memory_order_release);
                wake();
            }
            const Pool pool{[this, cls, timeout](std::string_view program, std::span<const std::uint8_t> input, const std::atomic<bool>* stopped) { return run_program(cls, timeout, program, input, stopped); },
                [this, cls, timeout](std::string_view job, std::vector<std::uint8_t> sent, const std::atomic<bool>* stopped) { return run_child(cls, timeout, job, std::move(sent), stopped); }};
            perform(table_, *entry, std::move(args), kept_, stop.get(), compute::threads(), &pool, -1, [this, id](Answer a) {
                {
                    const std::lock_guard<std::mutex> hold(done_lock_);
                    done_.push_back({id, std::move(a)});
                }
                wake();
            });
        });
    }

    /// Woken: what a pool job's thread handed the loop since.
    void wake() {
        const char c = 1;
        try {
            platform::write_some(wake_write_.get(), &c, 1);
        } catch (const platform::Failed&) {
        }
    }

    /// A program of the install run for a pool job, on its thread (Job::run): in a run's folder of its own, removed after it, as the core's `run` job; its stdout, or why not.
    std::vector<std::uint8_t> run_program(compute::Class cls, int timeout, std::string_view program, std::span<const std::uint8_t> input, const std::atomic<bool>* stop) {
        const std::string name(program);
        if (name.empty() || name == "." || name == ".." || name.find_first_of("/\\:") != std::string::npos) throw std::invalid_argument("no program of the engine's install is named " + name);
        const std::string folder = runs_ + "/" + platform::unique_name(), in = folder + "/in", out = folder + "/out";
        platform::make_folder(folder);
        struct Removed {
            const std::string& folder;
            ~Removed() { platform::remove_tree(folder); }
        } removed{folder};
        platform::write_whole(in, in + ".part", input);
        auto asked = std::make_shared<Asked>();
        asked->args = encode(Out::Array{Out::Object{{"bin", installed_ + "/prefix/bin/" + name}, {"args", Out::Array{}}, {"env", Out::Array{}}, {"dir", folder}, {"stdin", in}, {"stdout", out}, {"most", static_cast<double>(PROGRAM_SAYS)}}});
        // As its job runs, which takes no place: at once, as a child someone waits on, the pool's threads being of the
        // engine's own priority; but work nobody waits on yet, which runs only as such work does.
        asked->cls = at_once(cls);
        asked->timeout = timeout;
        asked->said = folder + "/said";
        asked->most = PROGRAM_SAYS;
        // Its stdout and its stderr, each held to as much.
        asked->writes = 2 * PROGRAM_SAYS;
        asked->dir = folder;
        const Answer a = child_answer(asked, stop);
        // The end of what it said on stderr, as words.
        const auto said = [&] {
            platform::Mapped m;
            if (!platform::map(asked->said, m)) return std::string();
            const auto bytes = m.bytes();
            const std::size_t from = bytes.size() > PROGRAM_TAIL ? bytes.size() - PROGRAM_TAIL : 0;
            const std::string text(reinterpret_cast<const char*>(bytes.data()) + from, bytes.size() - from);
            return text.empty() ? text : ": " + text;
        };
        if (!a.ok) throw std::runtime_error(name + " did not run to its end: " + a.failed + said());
        const Decoded ended(a.body);
        const Value& e = ended.root();
        if (e["overflow"].boolean()) throw std::runtime_error(name + " wrote more than " + std::to_string(PROGRAM_SAYS) + " bytes");
        if (e["signal"].number() != 0) throw std::runtime_error(name + " ended on " + platform::signal_name(static_cast<int>(e["signal"].number())) + said());
        if (e["code"].number() != 0) throw std::runtime_error(name + " exited (" + std::to_string(static_cast<int>(e["code"].number())) + ")" + said());
        platform::Mapped m;
        if (!platform::map(out, m)) throw std::runtime_error(name + " left no stdout");
        return {m.bytes().begin(), m.bytes().end()};
    }

    /// A child's job a pool job asks, on its thread (Job::ask): in a child of its own, at once as its asker runs; its answer as values, or why not, thrown, a key not held among it.
    std::vector<std::uint8_t> run_child(compute::Class cls, int timeout, std::string_view job, std::vector<std::uint8_t> args, const std::atomic<bool>* stop) {
        auto asked = std::make_shared<Asked>();
        asked->job = std::string(job);
        asked->args = std::move(args);
        asked->cls = at_once(cls);
        asked->timeout = timeout;
        Answer a = child_answer(asked, stop);
        if (a.ok) return std::move(a.body);
        if (a.end == "not-held") throw NotHeld(a.failed.substr(a.failed.rfind(' ') + 1));
        throw std::runtime_error(a.failed);
    }

    /// A child's class as a pool job's thread asks one: as its job runs, which takes no place, at once, as a child someone waits on, the pool's threads being of the engine's own priority; but work nobody waits on yet, which runs only as such work does.
    static compute::Class at_once(compute::Class cls) { return cls == compute::Class::idle ? compute::Class::idle : compute::Class::now; }

    /// The child `asked` handed to the loop from a pool job's thread, and waited for there: ended once the job's `stop` is or the engine stops, and its answer.
    Answer child_answer(const std::shared_ptr<Asked>& asked, const std::atomic<bool>* stop) {
        std::future<Answer> came = asked->answered.get_future();
        {
            const std::lock_guard<std::mutex> hold(asked_lock_);
            if (stopping_) return failure("the engine stopped", "stopped");
            asks_.push_back(asked);
        }
        wake();
        for (bool told = false; came.wait_for(std::chrono::milliseconds(STOP_EVERY)) != std::future_status::ready;) {
            {
                const std::lock_guard<std::mutex> hold(asked_lock_);
                if (stopping_) return failure("the engine stopped", "stopped");
            }
            if (!told && stop && stop->load(std::memory_order_relaxed)) {
                told = true;
                {
                    const std::lock_guard<std::mutex> hold(asked_lock_);
                    if (stopping_) return failure("the engine stopped", "stopped");
                    stops_.push_back(asked);
                }
                wake();
            }
        }
        return came.get();
    }

    /// The children pool jobs asked for since the loop last looked, each in the line, and those whose jobs were stopped, ended.
    void children_asked() {
        std::vector<std::shared_ptr<Asked>> asks, stops;
        {
            const std::lock_guard<std::mutex> hold(asked_lock_);
            asks.swap(asks_);
            stops.swap(stops_);
        }
        for (auto& a : asks) {
            auto t = std::make_unique<Task>();
            t->id = ++next_;
            t->name = a->job;
            t->entry = table_.find(t->name);
            t->cls = a->cls;
            // Its asker's time is its time: the pool job's end stops it (`stops`). But work nobody waits on is held to the
            // processor's time its thread has had, which does not run while it waits here: its asker's time is its own.
            t->timeout = t->cls == compute::Class::idle ? a->timeout : std::numeric_limits<int>::max();
            t->args = std::move(a->args);
            t->said = a->said;
            t->most = a->most;
            t->writes = a->writes;
            t->dir = a->dir;
            t->waiter = a;
            a->task = t->id;
            Task& task = *t;
            tasks_[task.id] = std::move(t);
            line_.add(task.id, task.cls);
        }
        for (auto& a : stops)
            if (const auto it = tasks_.find(a->task); it != tasks_.end()) end(*it->second, "stopped");
    }

    void pool_done() {
        platform::drain(wake_read_.get());
        std::vector<Done> done;
        {
            const std::lock_guard<std::mutex> hold(done_lock_);
            done.swap(done_);
        }
        for (Done& d : done) {
            const auto it = tasks_.find(d.task);
            // Ended already, and answered then.
            if (it == tasks_.end()) continue;
            answer(*it->second, d.answer);
        }
    }

    /// Its end for writing more in its run's folder than it may, in words.
    static std::string wrote(const Task& t) { return t.name + " wrote more than " + mb(t.writes) + " in its run's folder and was stopped"; }

    /// What a run's child has added to its run's folder, bytes: past RUN_ENTRIES of them, more than any it may.
    std::size_t grown(const Task& t) const {
        if (t.dir.empty()) return 0;
        const std::size_t now = platform::taken(t.dir, RUN_ENTRIES);
        return now == SIZE_MAX ? SIZE_MAX : now > t.had ? now - t.had : 0;
    }

    void start_child(const Line::Start& s) {
        Task& t = *tasks_.at(s.job);
        started(t);
        t.sent = true;
        t.at = steady_ms();
        if (t.writes && !t.dir.empty()) t.had = std::min(platform::taken(t.dir, RUN_ENTRIES), SIZE_MAX / 2);
        // Work nobody waits on runs only where nothing else would, which a busy machine may give it none of: held by the
        // system to the processor's time it would have had running its time on the cores it is given, not to the clock's.
        if (!s.idle) t.deadline = t.at + t.timeout;
        else if (t.timeout != std::numeric_limits<int>::max()) t.processor = static_cast<int>(std::min<std::int64_t>(std::numeric_limits<int>::max(), (static_cast<std::int64_t>(t.timeout) * s.threads + 999) / 1000));
        const platform::Limits limits{s.nice, s.idle, t.writes, t.processor};
        if (t.zygote) return fork_there(t, limits, s.threads);
        auto [mine, theirs] = platform::stream_pair();
        t.channel = std::make_unique<Conn>(std::move(mine));
        t.channel->send("{\"size\":" + std::to_string(t.args.size()) + "}", t.args);
        t.args.clear();
        t.args.shrink_to_fit();
        zygote_->fork(t.id, t.name, std::move(theirs), limits, s.threads, t.said);
    }

    /// Its child forked by the zygote of another program (`Client::zygote`), told the limits the engine's own zygote is, with the job's arguments: it answers by its end (`exited_answer`).
    void fork_there(Task& t, const platform::Limits& limits, int threads) {
        rapidjson::Document m(rapidjson::kObjectType);
        auto& a = m.GetAllocator();
        m.AddMember("fork", t.id, a);
        m.AddMember("nice", limits.nice, a);
        m.AddMember("idle", limits.idle, a);
        if (limits.files) m.AddMember("files", static_cast<std::uint64_t>(limits.files), a);
        if (limits.processor) m.AddMember("processor", limits.processor, a);
        m.AddMember("threads", threads, a);
        if (!t.said.empty()) m.AddMember("said", rapidjson::Value(t.said.c_str(), a), a);
        m.AddMember("size", static_cast<std::uint64_t>(t.args.size()), a);
        t.zygote->conn.send(text(m), t.args);
        t.args.clear();
        t.args.shrink_to_fit();
    }

    void kill_child(Task& t) {
        if (t.zygote) return t.zygote->conn.send("{\"kill\":" + std::to_string(t.id) + "}");
        zygote_->kill(t.id);
    }

    void pause_child(Task& t, bool paused) {
        if (t.zygote) return t.zygote->conn.send(std::string("{\"") + (paused ? "pause" : "resume") + "\":" + std::to_string(t.id) + "}");
        zygote_->pause(t.id, paused);
    }

    /// Work nobody waited on that an ask came to wait on run as asked work from now (`up`): no longer held while other asked work
    /// runs, and held to its time on the clock from here; and as work nobody waits on again once none waits. Its priority stays
    /// as it started: a process may not raise its own back (engine.hpp `lift`).
    void lift(Task& t, bool up) {
        if (!t.entry->child || !t.sent || t.exited || !t.ending.empty() || (up ? t.cls != compute::Class::idle : !t.lifted)) return;
        t.cls = up ? compute::Class::now : compute::Class::idle;
        t.lifted = up;
        line_.lift(t.id, up);
        t.deadline = up ? steady_ms() + t.timeout : std::numeric_limits<std::int64_t>::max();
        if (up && t.paused) {
            pause_child(t, false);
            t.paused = false;
        }
        if (t.zygote) t.zygote->conn.send(std::string("{\"") + (up ? "lift" : "drop") + "\":" + std::to_string(t.id) + "}");
    }

    /// What a zygote of another program says of the children it forked: one forked, and its process; one ended, and how.
    void zygote_told(Client& c, const rapidjson::Value& h) {
        const bool forked = h.HasMember("forked") && h["forked"].IsUint64();
        if (!forked && !(h.HasMember("ended") && h["ended"].IsUint64())) return;
        const auto it = tasks_.find(h[forked ? "forked" : "ended"].GetUint64());
        if (it == tasks_.end() || it->second->zygote != &c) return;
        Task& t = *it->second;
        if (forked) {
            t.pid = h.HasMember("pid") && h["pid"].IsInt() ? h["pid"].GetInt() : 0;
            return;
        }
        // A Windows exit code is a DWORD, an exception's past what a signed int holds.
        std::uint32_t status = 0;
        if (h.HasMember("code") && h["code"].IsUint()) status = h["code"].GetUint();
        else if (h.HasMember("code") && h["code"].IsInt()) status = static_cast<std::uint32_t>(h["code"].GetInt());
        const platform::ProgramEnded how = platform::ended_of(status);
        platform::Ended ended;
        ended.code = how.code;
        ended.signal = h.HasMember("signal") && h["signal"].IsInt() && h["signal"].GetInt() ? h["signal"].GetInt() : how.signal;
        child_ended(t, ended);
    }

    /// A zygote of another program gone, and with it the children it forked, which it ends as its connection closes: each
    /// of its jobs answered as lost, or as the engine ended it, and those still waiting for their turn failed so.
    void zygote_gone(Client* c) {
        if (const auto z = zygotes_.find(c->zygote); z != zygotes_.end() && z->second == c) zygotes_.erase(z);
        std::vector<Task*> its;
        for (auto& [_, t] : tasks_)
            if (t->zygote == c) its.push_back(t.get());
        for (Task* t : its) {
            if (t->sent) line_.ended(t->id);
            else line_.remove(t->id);
            answer(*t, t->ending.empty() ? failure(t->name + " did not run to its end: the program that forked it ended", "lost") : t->ended_answer);
        }
    }

    /// How a child a zygote of another program forked ended, as its answer: its exit code or the signal that ended it, as the
    /// core's `run` answers a program's end (program.cpp).
    static Answer exited_answer(const Task& t) {
        Answer a;
        a.ok = true;
        a.ms = static_cast<double>(steady_ms() - t.at);
        a.body = encode(Out::Object{{"code", t.ended.code}, {"signal", t.ended.signal}});
        return a;
    }

    /// Whether work nobody waits on is waiting or has a child that has not ended.
    bool idle_there() const {
        if (line_.idle_waiting()) return true;
        return std::any_of(tasks_.begin(), tasks_.end(), [](const auto& t) { return t.second->cls == compute::Class::idle && t.second->entry && t.second->entry->child && !t.second->exited; });
    }

    void look_at_power(std::int64_t at) {
        battery_ = platform::on_battery(options_.power);
        powered_ = at;
    }

    /// Each idle child stopped where it is while the line has work someone waits on, or the machine runs on its battery; let go on, its processor's time spent on from where it stopped, once neither is so.
    void hold_idle() {
        const bool hold = line_.asked() || battery_;
        for (auto& [id, t] : tasks_) {
            if (t->cls != compute::Class::idle || !t->entry->child || !t->sent || t->exited || !t->ending.empty() || hold == t->paused) continue;
            pause_child(*t, hold);
            t->paused = hold;
        }
    }

    /// The idle child started last ended, its memory a batch's child waits for.
    void preempt_idle() {
        for (auto it = tasks_.rbegin(); it != tasks_.rend(); ++it) {
            Task& t = *it->second;
            if (t.cls == compute::Class::idle && t.entry->child && t.sent && !t.exited && t.ending.empty()) return end(t, "preempted");
        }
    }

    bool zygote_said() {
        Zygote::Report r;
        if (!zygote_->report(r)) return false;
        const auto it = tasks_.find(r.job);
        if (it == tasks_.end()) return true;
        Task& t = *it->second;
        if (r.forked) {
            t.pid = r.pid;
            return true;
        }
        child_ended(t, r.ended);
        return true;
    }

    void child_ended(Task& t, const platform::Ended& ended) {
        t.exited = true;
        t.ended = ended;
        line_.ended(t.id);
        // What it wrote before it ended is all there now.
        if (t.channel) read_channel(t);
        finish_child(t);
    }

    /// What the child wrote, read: what it keeps, written into kept data, and its answer, its asker answered as soon as it is read and its place in the line let go, before the child has ended; its stream let go once it closes, the child's end then awaited from the zygote.
    void read_channel(Task& t) {
        const bool open = t.channel->pull();
        Frame f;
        try {
            while (t.channel->next(f)) {
                if (f.head.HasMember("keep") && f.head["keep"].IsString()) {
                    try {
                        kept_.hold(f.head["keep"].GetString(), f.body);
                    } catch (const std::exception& e) {
                        std::fprintf(stderr, "cad-engine: %s could not keep what it made: %s\n", t.name.c_str(), e.what());
                    }
                    continue;
                }
                if (t.answered) continue;
                t.answer = answer_of(f.head, std::move(f.body));
                t.answered = true;
                // What it wrote is all there as it answers, and what is past the most it may is no answer to read.
                if (t.ending.empty() && t.writes && grown(t) > t.writes) {
                    end(t, "wrote");
                } else if (t.ending.empty()) {
                    line_.ended(t.id);
                    tell(t, t.answer);
                }
            }
        } catch (const std::invalid_argument&) {
            if (!t.answered) {
                t.answer = failure(t.name + " failed: its process answered no frame", "crashed");
                t.answered = true;
            }
            t.channel.reset();
            return;
        }
        if (!open) t.channel.reset();
    }

    void finish_child(Task& t) {
        if (!t.exited) return;
        if (!t.ending.empty()) {
            // Ended by the engine: answered now that nothing of it runs, and its place free.
            answer(t, t.ended_answer);
            return;
        }
        if (t.answered) {
            answer(t, t.answer);
            return;
        }
        // The system ended it for the processor's time it may have (`start_child`): past its time.
        if (t.processor && platform::signal_name(t.ended.signal) == "SIGXCPU") return answer(t, failure(past(t), "timeout"));
        // A file past the most it may write ended it, where the system holds a file to that (platform.hpp Limits), or
        // it wrote past the most and ended before the engine looked again.
        if (t.writes && (platform::signal_name(t.ended.signal) == "SIGXFSZ" || grown(t) > t.writes)) return answer(t, failure(wrote(t), "wrote"));
        if (t.zygote) return answer(t, exited_answer(t));
        Answer crashed = failure(t.ended.signal ? t.name + " failed: its process ended on " + platform::signal_name(t.ended.signal) : t.name + " failed: its process exited (" + std::to_string(t.ended.code) + ") before it answered", "crashed");
        crashed.signal = t.ended.signal;
        crashed.code = t.ended.code;
        answer(t, crashed);
    }

    /// Its asker answered `a`, once: a server's over its connection, a pool job's on its thread.
    void tell(Task& t, const Answer& a) {
        if (t.client) {
            reply(*t.client, t.asked, a);
            t.client->asked.erase(t.asked);
            t.client = nullptr;
        }
        if (t.waiter) {
            t.waiter->answered.set_value(a);
            t.waiter = nullptr;
        }
    }

    /// The job's asker answered, and the job let go.
    void answer(Task& t, const Answer& a) {
        tell(t, a);
        drop(t);
    }

    void drop(Task& t) {
        if (t.client) t.client->asked.erase(t.asked);
        tasks_.erase(t.id);
    }

    /// The job ended by the engine, as `why`: a child that runs killed, and answered once it has ended, so that nothing of it
    /// still writes in its run's folder as its asker takes the folder back (Windows removes no file a process holds open, and
    /// ends a process some time after it is told to); one not started yet taken from the line, and a pool job told to stop,
    /// answered at once.
    void end(Task& t, const std::string& why) {
        if (!t.ending.empty()) return;
        t.ending = why;
        const std::string words = why == "timeout" ? past(t) : why == "overflow" ? t.name + " said more than " + std::to_string(t.most) + " bytes and was stopped" : why == "wrote" ? wrote(t) : why == "preempted" ? t.name + " was ended: work someone waits on needed its memory" : t.name + " was stopped";
        t.ended_answer = failure(words, why == "timeout" || why == "overflow" || why == "wrote" || why == "preempted" ? why : "stopped");
        if (t.entry->child && t.sent) {
            kill_child(t);
            return;
        }
        tell(t, t.ended_answer);
        if (t.entry->child) {
            line_.remove(t.id);
        } else {
            t.stop->store(true);
        }
        tasks_.erase(t.id);
    }

    void gone(Client* c) {
        if (!c->zygote.empty()) zygote_gone(c);
        std::vector<std::uint64_t> asked;
        for (const auto& [_, task] : c->asked) asked.push_back(task);
        for (const std::uint64_t task : asked) {
            const auto it = tasks_.find(task);
            if (it == tasks_.end()) continue;
            it->second->client = nullptr;
            end(*it->second, "gone");
        }
        clients_.remove_if([c](const auto& x) { return x.get() == c; });
    }

    int stop_all() {
        for (auto& [_, t] : tasks_) {
            if (t->stop) t->stop->store(true);
            if (t->waiter) {
                t->waiter->answered.set_value(failure("the engine stopped", "stopped"));
                t->waiter = nullptr;
            }
        }
        {
            const std::lock_guard<std::mutex> hold(asked_lock_);
            stopping_ = true;
            for (auto& a : asks_) a->answered.set_value(failure("the engine stopped", "stopped"));
            asks_.clear();
            stops_.clear();
        }
        compute::stop();
        // Its children ended first, so none holds a file of the runs removed below.
        zygote_.reset();
        platform::remove(socket_);
        platform::remove_tree(runs_);
        platform::remove(folder_ + "/" + name_ + ".lock");
        return 0;
    }

    const Options& options_;
    const Table& table_;
    std::string folder_;
    std::string installed_ = platform::installed_at();
    std::string name_;
    std::string socket_;
    std::string runs_;
    platform::Fd lock_;
    Kept kept_;
    Line line_;
    std::unique_ptr<Zygote> zygote_;
    platform::Fd listener_;
    platform::Fd wake_read_;
    platform::Fd wake_write_;
    std::list<std::unique_ptr<Client>> clients_;
    /// The zygotes of other programs, by the job each forks children for (`Client::zygote`).
    std::map<std::string, Client*> zygotes_;
    /// What a job of one of them is: a child's, done in a process its zygote forks, not by the table.
    const Entry forked_{{}, true};
    std::map<std::uint64_t, std::unique_ptr<Task>> tasks_;
    std::uint64_t next_ = 0;
    std::int64_t swept_ = 0;
    std::int64_t looked_ = 0;
    /// Whether the machine ran on its battery when last read, and when that was.
    bool battery_ = false;
    std::int64_t powered_ = std::numeric_limits<std::int64_t>::min() / 2;
    std::mutex done_lock_;
    std::vector<Done> done_;
    std::mutex asked_lock_;
    bool stopping_ = false;
    std::vector<std::shared_ptr<Asked>> asks_;
    std::vector<std::shared_ptr<Asked>> stops_;
};

}  // namespace

int run(const Options& options, const Table& table) {
    if (!options.ahead.empty()) {
        const Kept kept((options.folder.empty() ? platform::engine_folder() : options.folder) + "/kept");
        ahead(table, kept, options.ahead);
    }
    Engine engine(options, table);
    const int code = engine.run();
    // Its children go with the zygote, which goes when this process's end of it closes.
    platform::exit_now(code);
}

}  // namespace cadeng::core
