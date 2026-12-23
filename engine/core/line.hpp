// The line children wait in for a place, and what each is given when its
// turn comes. A job someone waits on (`now`) never waits: it starts at
// once, at the processor's normal priority, with every core. One that runs
// alone (print's slice, which uses every core it is given) waits only for
// the one before it of its kind, then starts as one waited on. A batch's child waits
// for one of the places the server gives the engine (`--places`: what this
// machine's cores and memory take at once, direct.ts runsAtOnce), and for the
// machine to have a gigabyte free; it runs at nice 10, below the person's
// build but never starved by the rest of the machine (an agent waits on a
// sweep: check_params, the completion gate; on Windows, where anything below
// it starves, at the normal priority: platform.hpp Limits), with the cores shared among the
// batch's children running when it starts. Work nobody waits on yet, made
// ahead of an ask (`idle`: a build an outside agent's write starts, the
// sweep after every build), starts only while nothing anyone waits on is
// waiting or running and the machine is not on its battery, in places of
// its own, as many as a batch's, with a gigabyte free; it runs only when
// nothing else of the machine would (SCHED_IDLE, platform.hpp Limits `idle`),
// so it is held to the processor's time it has had, not the clock's
// (Limits `processor`), and the engine stops it where it is whenever work
// someone waits on comes (engine.cpp).
// Of those waiting, each class's jobs go as they came. A job on the engine's
// own pool takes no place: oneTBB's arenas share the threads by class
// (compute.hpp).
#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <map>
#include <vector>

#include "compute/compute.hpp"

namespace cadeng::core {

/// How nice a batch's child is to the machine.
constexpr int BATCH_NICE = 10;
/// How nice an idle child is: below everything, where its policy has it already.
constexpr int IDLE_NICE = 19;

class Line {
public:
    Line(int places, int cores) : places_(places), cores_(cores) {}
    /// A child job waiting its turn: one that runs `alone` one at a time.
    void add(std::uint64_t job, compute::Class cls, bool alone = false);
    /// Taken from the line, where it was still waiting.
    bool remove(std::uint64_t job);
    /// What a child is given as it starts.
    struct Start {
        std::uint64_t job;
        int threads;
        /// How nice it is: 0 for a job someone waits on, BATCH_NICE for a batch's, IDLE_NICE for one nobody waits on.
        int nice;
        /// Nobody waits on it.
        bool idle = false;
    };
    /// The jobs whose turn it is now, with what each is given, the machine having `free` bytes of memory; work nobody waits on only where `idle_ok`.
    std::vector<Start> starts(std::size_t free, bool idle_ok);
    /// A child that started has ended: its place is free.
    void ended(std::uint64_t job);
    /// A child of work nobody waits on that started, waited on now (`asked`) as one asked is, taking no idle place, or nobody's again.
    void lift(std::uint64_t job, bool asked);
    /// Whether a batch's child waits only for memory.
    bool waits_for_memory() const { return waiting_memory_; }
    /// Whether anything someone waits on is waiting or running: work nobody waits on is held meanwhile.
    bool asked() const;
    /// Whether any work nobody waits on is waiting.
    bool idle_waiting() const { return !idle_.empty(); }

private:
    enum class Kind { now, batch, idle };
    int places_;
    int cores_;
    std::vector<std::uint64_t> now_;
    std::deque<std::uint64_t> alone_;
    /// The one running alone, 0 where none is.
    std::uint64_t alone_running_ = 0;
    std::deque<std::uint64_t> batch_;
    std::deque<std::uint64_t> idle_;
    std::map<std::uint64_t, Kind> running_;
    int batch_running_ = 0;
    int idle_running_ = 0;
    bool waiting_memory_ = false;
};

}  // namespace cadeng::core
