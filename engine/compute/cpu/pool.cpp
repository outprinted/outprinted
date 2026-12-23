// The CPU's pool (compute.hpp): oneTBB's arenas, `now`'s at its high
// priority, a batch's at its normal one, each with every core and no slot
// kept for a thread that joins it, since the engine's own thread only hands
// work over. oneTBB gives a higher arena's work the threads first. Work
// nobody asked for runs on a thread of its own, started with the first,
// at the system's idle priority (platform.hpp `idle_priority`), one job at a
// time in the order it came, with that one thread, whose processor's time
// says what each has had (`idle_ms`).
#include <oneapi/tbb/global_control.h>
#include <oneapi/tbb/task_arena.h>

#include <algorithm>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>

#include "compute/compute.hpp"
#include "platform/platform.hpp"

namespace cadeng::compute {

namespace {

std::unique_ptr<tbb::task_arena> arenas[2];
std::unique_ptr<tbb::global_control> capped;

/// The idle class's thread, the work waiting for it, and its processor's time while it runs.
struct Idle {
    std::mutex lock;
    std::condition_variable more;
    std::deque<std::function<void()>> work;
    bool stopping = false;
    std::thread worker;
    std::mutex time_lock;
    std::optional<platform::ThreadTime> time;

    ~Idle() { stop(); }
} idle;

/// Whether the calling thread is the idle class's.
thread_local bool on_idle = false;

void idle_loop() {
    platform::idle_priority();
    on_idle = true;
    // Its own, created on this thread and cleared before it exits.
    {
        const std::lock_guard<std::mutex> hold(idle.time_lock);
        idle.time.emplace();
    }
    // An arena of its one slot, this thread's: what a job's loops hand to oneTBB stays here, at this priority.
    tbb::task_arena alone(1, 1);
    for (;;) {
        std::function<void()> next;
        {
            std::unique_lock<std::mutex> hold(idle.lock);
            idle.more.wait(hold, [] { return idle.stopping || !idle.work.empty(); });
            if (idle.stopping) break;
            next = std::move(idle.work.front());
            idle.work.pop_front();
        }
        alone.execute(next);
    }
    const std::lock_guard<std::mutex> hold(idle.time_lock);
    idle.time.reset();
}

}  // namespace

void start(int cores) {
    {
        const std::lock_guard<std::mutex> hold(idle.lock);
        idle.stopping = false;
    }
    arenas[0] = std::make_unique<tbb::task_arena>(cores, 0, tbb::task_arena::priority::high);
    arenas[1] = std::make_unique<tbb::task_arena>(cores, 0, tbb::task_arena::priority::normal);
}

void stop() {
    std::thread join;
    {
        const std::lock_guard<std::mutex> hold(idle.lock);
        idle.stopping = true;
        idle.work.clear();
        join = std::move(idle.worker);
    }
    idle.more.notify_one();
    if (join.joinable()) join.join();
}

void run(Class cls, std::function<void()> work) {
    if (cls != Class::idle) return arenas[cls == Class::now ? 0 : 1]->enqueue(std::move(work));
    const std::lock_guard<std::mutex> hold(idle.lock);
    if (idle.stopping) return;
    idle.work.push_back(std::move(work));
    if (!idle.worker.joinable()) idle.worker = std::thread(idle_loop);
    idle.more.notify_one();
}

std::int64_t idle_ms() {
    const std::lock_guard<std::mutex> hold(idle.time_lock);
    return idle.time ? idle.time->ms() : 0;
}

void cap(int threads) { capped = std::make_unique<tbb::global_control>(tbb::global_control::max_allowed_parallelism, static_cast<std::size_t>(std::max(1, threads))); }

int threads() {
    if (on_idle) return 1;
    const int arena = tbb::this_task_arena::max_concurrency();
    const auto allowed = static_cast<int>(tbb::global_control::active_value(tbb::global_control::max_allowed_parallelism));
    return std::min(arena, allowed);
}

}  // namespace cadeng::compute
