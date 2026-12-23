// Test-only `standin.*` jobs (src/engine/build/engine.test.ts), compiled into
// cad-engine and registered only when `--testing` is passed. Exercises job
// isolation (crash, throw, timeout, orphan cleanup, priority, memory/write
// limits, IPC framing, Job::ask, Job::run) and core media/archive APIs
// (zip, 3MF, VXOB, STL, PNG, JPEG).
#include "testing/testing.hpp"

#include "core/images.hpp"
#include "core/json.hpp"
#include "core/mesh.hpp"
#include "core/sha256.hpp"
#include "core/threemf.hpp"
#include "core/work.hpp"
#include "core/zip.hpp"

#include <oneapi/tbb/blocked_range.h>
#include <oneapi/tbb/global_control.h>
#include <oneapi/tbb/parallel_reduce.h>
#include <dirent.h>
#include <fcntl.h>
#if defined(_WIN32)
#define NOMINMAX
#include <windows.h>
#include <intrin.h>
#else
#include <sched.h>
#if defined(__APPLE__)
#include <limits.h>
#include <pthread/qos.h>
#endif
#include <signal.h>
#include <sys/resource.h>
#include <unistd.h>
#endif
#include <sys/stat.h>
#include <time.h>

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <span>
#include <vector>
#include <stdexcept>
#include <filesystem>
#include <string>
#include <thread>

namespace {

using cadeng::Job;

/// Whether this thread runs only when nothing else would: Linux's idle class, macOS's background, Windows's idle priority, a process's or its thread's.
bool idle_here() {
#if defined(_WIN32)
    return ::GetPriorityClass(::GetCurrentProcess()) == IDLE_PRIORITY_CLASS || ::GetThreadPriority(::GetCurrentThread()) == THREAD_PRIORITY_IDLE;
#elif defined(__APPLE__)
    return ::getpriority(PRIO_DARWIN_PROCESS, 0) != 0 || ::qos_class_self() == QOS_CLASS_BACKGROUND;
#else
    return ::sched_getscheduler(0) == SCHED_IDLE;
#endif
}

/// This process's niceness; on Windows as the engine sets it there for each (platform/windows `become_child`): below normal its 10, the lowest thread's or the idle class 19.
int nice_here() {
#if defined(_WIN32)
    const int thread = ::GetThreadPriority(::GetCurrentThread());
    const DWORD process = ::GetPriorityClass(::GetCurrentProcess());
    if (thread <= THREAD_PRIORITY_LOWEST || process == IDLE_PRIORITY_CLASS) return 19;
    return process == BELOW_NORMAL_PRIORITY_CLASS ? 10 : 0;
#else
    return ::getpriority(PRIO_PROCESS, 0);
#endif
}

int pid_here() {
#if defined(_WIN32)
    return static_cast<int>(::GetCurrentProcessId());
#else
    return static_cast<int>(::getpid());
#endif
}
using cadeng::Out;

/// The bytes held under the key its first argument names (`{held, key}`): their sum and length.
Out sum(Job& job) {
    const auto bytes = job.held(job.args()[0]["key"].string());
    const auto total = tbb::parallel_reduce(
        tbb::blocked_range<std::size_t>(0, bytes.size()), std::uint64_t(0),
        [&](const tbb::blocked_range<std::size_t>& r, std::uint64_t s) {
            for (std::size_t i = r.begin(); i < r.end(); ++i) s += bytes[i];
            return s;
        },
        [](std::uint64_t a, std::uint64_t b) { return a + b; });
    return Out::Object{{"sum", static_cast<double>(total)}, {"size", static_cast<double>(bytes.size())}};
}

/// A time a test gives, or none for now.
std::optional<double> mtime_of(const cadeng::Value& v) { return v.is_number() ? std::optional<double>(v.number()) : std::nullopt; }

/// The processor's time the calling thread has had, ms.
double thread_ms() {
#if defined(_WIN32)
    // Its cycles, which Windows counts at the time stamp counter's rate as it runs, in ms: GetThreadTimes's times
    // are sampled at the clock's tick, each tick charged whole to the thread running then, which on a busy machine
    // charges one preempted between ticks for more than it ran, so it would end its spin early.
    static const double per_ms = [] {
        // The counter read between two readings of the clock, the closest of many such kept, at each end of 50 ms: a
        // thread at the idle priority preempted between a reading of each would count the time it waited.
        const auto read = [] {
            double best = 1e300, at = 0;
            std::uint64_t counted = 0;
            for (int i = 0; i < 50; ++i) {
                const auto a = std::chrono::steady_clock::now();
                const std::uint64_t c = __rdtsc();
                const auto b = std::chrono::steady_clock::now();
                const double spread = std::chrono::duration<double, std::milli>(b - a).count();
                if (spread < best) best = spread, counted = c, at = std::chrono::duration<double, std::milli>(a.time_since_epoch()).count() + spread / 2;
            }
            return std::pair{at, counted};
        };
        const auto [t0, c0] = read();
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        const auto [t1, c1] = read();
        return (c1 - c0) / (t1 - t0);
    }();
    ULONG64 cycles = 0;
    ::QueryThreadCycleTime(::GetCurrentThread(), &cycles);
    return cycles / per_ms;
#else
    timespec t{};
    ::clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
#endif
}

/// A call the system answers in its kernel, doing nothing: an event made and closed, a parent's pid asked.
void in_system() {
#if defined(_WIN32)
    ::CloseHandle(::CreateEventW(nullptr, FALSE, FALSE, nullptr));
#else
    ::getppid();
#endif
}

}  // namespace

namespace cadeng::testing {

void register_jobs(cadeng::Registry& registry) {
    // An ask's arguments and its answer, each as it was sent.
    registry.pool("asks", [](Job& job) -> Out { return cadeng::Json::of(*job.ask(job.args()[0].string(), cadeng::Json::of(job.args()[1]))); });
    // A program of the install run, handed the text of its second argument: its stdout as text.
    const auto runs = [](Job& job) -> Out {
        const std::string_view in = job.args()[1].string();
        const auto out = job.run(job.args()[0].string(), std::span(reinterpret_cast<const std::uint8_t*>(in.data()), in.size()));
        return std::string(out.begin(), out.end());
    };
    registry.pool("runs", runs);
    registry.child("runsApart", runs);
    registry.pool("zip", [](Job& job) -> Out {
        const cadeng::Value files = job.args()[0];
        std::vector<cadeng::ZipFile> each;
        for (std::size_t i = 0; i < files.size(); ++i) each.push_back({std::string(files[i]["name"].string()), {files[i]["data"].bytes().begin(), files[i]["data"].bytes().end()}});
        return cadeng::Bytes{cadeng::zip(each, mtime_of(job.args()[1]))};
    });
    registry.pool("unzip", [](Job& job) -> Out {
        Out::Array out;
        for (auto& f : cadeng::unzip(job.args()[0].bytes())) out.push_back(Out::Object{{"name", f.name}, {"data", cadeng::Bytes{std::move(f.data)}}});
        return out;
    });
    // The SHA-256 of its first argument's pieces of bytes, given one after another.
    registry.pool("sha256", [](Job& job) -> Out {
        cadeng::Sha256 sha;
        for (std::size_t i = 0; i < job.args()[0].size(); ++i) sha.update(job.args()[0][i].bytes());
        return sha.hex();
    });
    registry.pool("threemf", [](Job& job) -> Out {
        cadeng::Reader read(job);
        const cadeng::Value objects = job.args()[0];
        std::vector<std::pair<std::string, cadeng::MeshP>> each;
        for (std::size_t i = 0; i < objects.size(); ++i) each.emplace_back(std::string(objects[i]["name"].string()), read.mesh(objects[i]["mesh"]));
        return cadeng::Bytes{cadeng::write_3mf(each, job.args()[1].string(), job.args()[2].is_bool() && job.args()[2].boolean() ? cadeng::Placing::as_placed : cadeng::Placing::on_plate, mtime_of(job.args()[3]))};
    });
    // The objects held under a key: each one's name, triangle count, and per-face looks count; null if malformed.
    registry.pool("objects", [](Job& job) -> Out {
        const auto read = cadeng::read_objects(job.held(job.args()[0].string()));
        if (!read) return nullptr;
        Out::Array out;
        for (const auto& [name, mesh] : *read) out.push_back(Out::Object{{"name", name}, {"count", static_cast<double>(mesh->count)}, {"looks", mesh->looks ? static_cast<double>(mesh->looks->size()) : 0.0}});
        return out;
    });
    // A picture's pixels, RGBA, as the engine reads a PNG or a JPEG: what the tests read what the engine drew with.
    registry.pool("image", [](Job& job) -> Out {
        cadeng::Pixels p;
        std::string why;
        const auto bytes = job.args()[0].bytes();
        if (!(job.args()[1].string() == "image/png" ? cadeng::read_png(bytes, p, why) : cadeng::read_jpeg(bytes, p, why))) throw std::runtime_error(why);
        return Out::Object{{"width", static_cast<double>(p.width)}, {"height", static_cast<double>(p.height)}, {"data", cadeng::Bytes{std::move(p.rgba)}}};
    });
    // A PNG of rows of `channels` a pixel, and a JPEG of RGBA rows: what the tests make the pictures they hand the engine with.
    registry.pool("png", [](Job& job) -> Out {
        const cadeng::Value& a = job.args();
        return cadeng::Bytes{cadeng::write_png(a[0].bytes().data(), static_cast<std::size_t>(a[1].number()), static_cast<std::size_t>(a[2].number()), static_cast<int>(a[3].number()))};
    });
    registry.pool("jpeg", [](Job& job) -> Out {
        const cadeng::Value& a = job.args();
        return cadeng::Bytes{cadeng::write_jpeg(a[0].bytes().data(), static_cast<std::size_t>(a[1].number()), static_cast<std::size_t>(a[2].number()), static_cast<int>(a[3].number()))};
    });
    registry.pool("stl", [](Job& job) -> Out {
        cadeng::Reader read(job);
        return cadeng::Bytes{cadeng::binary_stl(*read.mesh(job.args()[0]), job.args()[1].string())};
    });
    // A 3MF's objects as they print (threemf.hpp read_3mf): what the tests read the files the engine writes with.
    registry.pool("read3mf", [](Job& job) -> Out {
        Out::Array out;
        for (const cadeng::Read3MFObject& o : cadeng::read_3mf(job.args()[0].bytes())) {
            Out::Array volumes;
            for (const auto& v : o.volumes) volumes.push_back(Out::Object{{"id", v.id}, {"kind", v.kind}, {"mesh", cadeng::mesh_out(*v.mesh)}});
            out.push_back(Out::Object{{"id", o.id}, {"index", o.index}, {"name", o.name}, {"mesh", cadeng::mesh_out(*o.mesh)}, {"cut", o.cut ? cadeng::mesh_out(*o.cut) : Out(nullptr)}, {"elsewhere", o.elsewhere}, {"painted", o.painted}, {"volumes", std::move(volumes)}});
        }
        return out;
    });
    registry.child("sleep", [](Job& job) -> Out {
        std::this_thread::sleep_for(std::chrono::milliseconds(static_cast<long>(job.args()[0].number())));
        return "slept";
    });
    // A process of its own, named by its argument, which outlives it unless whatever ends the child ends it too.
    registry.child("starts", [](Job& job) -> Out {
        const std::string mark(job.args()[0].string());
#if defined(_WIN32)
        // Spawn bin/standin.exe (beside cad-engine.exe) sleeping with `mark` in its command line so tests can verify orphan cleanup.
        char module[MAX_PATH] = "";
        ::GetModuleFileNameA(nullptr, module, MAX_PATH);
        const std::string program = (std::filesystem::path(module).parent_path() / "standin.exe").string();
        std::string line = "\"" + program + "\" sleep " + mark;
        STARTUPINFOA si{};
        si.cb = sizeof si;
        PROCESS_INFORMATION pi{};
        if (!::CreateProcessA(program.c_str(), line.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) throw std::runtime_error("could not start " + program + ": error " + std::to_string(::GetLastError()));
        ::CloseHandle(pi.hProcess);
        ::CloseHandle(pi.hThread);
#else
        if (::fork() == 0) {
            ::execl("/bin/sh", "sh", "-c", "sleep 60; true", mark.c_str(), nullptr);
            ::_exit(1);
        }
#endif
        std::this_thread::sleep_for(std::chrono::seconds(60));
        return "slept";
    });
    registry.child("crash", [](Job&) -> Out {
#if defined(_WIN32)
        *static_cast<volatile int*>(nullptr) = 1;
#else
        ::raise(SIGSEGV);
#endif
        return nullptr;
    });
    registry.child("throw", [](Job& job) -> Out { throw std::runtime_error(std::string(job.args()[0].string())); });
    registry.child("started", [](Job& job) -> Out {
        int oom = 0;
        std::ifstream("/proc/self/oom_score_adj") >> oom;
        return Out::Object{{"idle", idle_here()}, {"nice", nice_here()}, {"threads", job.threads()}, {"tbb", static_cast<double>(tbb::global_control::active_value(tbb::global_control::max_allowed_parallelism))}, {"pid", pid_here()}, {"oom", oom}};
    });
    registry.pool("startedPool", [](Job& job) -> Out { return Out::Object{{"idle", idle_here()}, {"threads", job.threads()}}; });
    // `ms` of the processor's time on each of its threads, its pid kept under `key` first; how long it took, and the processor's time it had. With
    // a third argument true, a call of the system's each turn, so that its time is the kernel's more than its own.
    registry.child("spin", [](Job& job) -> Out {
        const double ms = job.args()[0].number();
        const std::string key(job.args()[1].string());
        const bool system = job.args().size() > 2 && job.args()[2].is_bool() && job.args()[2].boolean();
        const auto pid = static_cast<std::uint32_t>(pid_here());
        std::uint8_t kept[4];
        std::memcpy(kept, &pid, sizeof pid);
        job.keep(key, std::span<const std::uint8_t>(kept, sizeof kept));
        const auto t0 = std::chrono::steady_clock::now();
        std::vector<std::thread> spinning;
        for (int i = 0; i < job.threads(); ++i)
            spinning.emplace_back([&] {
                const double from = thread_ms();
                volatile std::uint64_t n = 0;
                while (thread_ms() - from < ms) {
                    n = n + 1;
                    if (system) in_system();
                }
            });
        for (auto& t : spinning) t.join();
        return Out::Object{{"wall", std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count()}, {"threads", job.threads()}};
    });
    // `ms` of the processor's time on its own thread, a pool's, which the idle one counts a job of work nobody waits on by, as it asks
    // whether it was stopped: how long that took.
    registry.pool("spinPool", [](Job& job) -> Out {
        const double ms = job.args()[0].number();
        const auto t0 = std::chrono::steady_clock::now();
        const double from = thread_ms();
        volatile std::uint64_t n = 0;
        while (thread_ms() - from < ms && !job.stopped()) n = n + 1;
        return Out::Object{{"wall", std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count()}};
    });
    registry.pool("sum", sum);
    registry.child("sumApart", sum);
    // What each open descriptor beyond stdin/stdout/stderr names, verifying close_all_but leaves only the child's IPC channel.
    registry.child("held", [](Job&) -> Out {
        Out::Array names;
#if defined(_WIN32)
        // Windows's handles are not listed by path: a child inherits none but those it was started with (platform/windows `close_all_but`).
#elif defined(__APPLE__)
        for (int fd = 3; fd < 1024; ++fd) {
            if (::fcntl(fd, F_GETFD) < 0) continue;
            char to[PATH_MAX];
            struct stat st{};
            if (::fcntl(fd, F_GETPATH, to) == 0) names.emplace_back(std::string(to));
            else names.emplace_back(::fstat(fd, &st) == 0 ? (S_ISSOCK(st.st_mode) ? "socket" : S_ISFIFO(st.st_mode) ? "pipe" : "?") : "?");
        }
#else
        DIR* d = ::opendir("/proc/self/fd");
        if (!d) return names;
        while (dirent* e = ::readdir(d)) {
            const int fd = std::atoi(e->d_name);
            if (e->d_name[0] == '.' || fd <= 2 || fd == ::dirfd(d)) continue;
            char to[4096];
            const ssize_t n = ::readlink((std::string("/proc/self/fd/") + e->d_name).c_str(), to, sizeof to);
            names.emplace_back(n < 0 ? std::string("?") : std::string(to, static_cast<std::size_t>(n)));
        }
        ::closedir(d);
#endif
        return names;
    });
    // `count` files of `bytes` each written in the folder it names, its run's: whether each was written whole.
    registry.child("writes", [](Job& job) -> Out {
        const std::string folder(job.args()[0].string());
        const auto bytes = static_cast<std::size_t>(job.args()[1].number()), count = static_cast<std::size_t>(job.args()[2].number());
        const std::vector<char> zeros(bytes);
        bool whole = true;
        for (std::size_t i = 0; i < count; ++i) whole = bool(std::ofstream(folder + "/written-" + std::to_string(i), std::ios::binary).write(zeros.data(), static_cast<std::streamsize>(zeros.size()))) && whole;
        return whole;
    });
#if !defined(_WIN32)
    // What it is sent written on its stream to the engine, the one socket it holds, before its answer: a frame the engine reads.
    registry.child("answers", [](Job& job) -> Out {
        const auto bytes = job.args()[0].bytes();
        for (int fd = 3; fd < 1024; ++fd) {
            struct stat st{};
            if (::fstat(fd, &st) != 0 || !S_ISSOCK(st.st_mode)) continue;
            for (std::size_t at = 0; at < bytes.size();) {
                const ssize_t n = ::write(fd, bytes.data() + at, bytes.size() - at);
                if (n <= 0) break;
                at += static_cast<std::size_t>(n);
            }
            break;
        }
        return "answered";
    });
#endif
    registry.child("keep", [](Job& job) -> Out {
        job.keep(job.args()[0].string(), job.args()[1].bytes());
        return nullptr;
    });
}

}  // namespace cadeng::testing
