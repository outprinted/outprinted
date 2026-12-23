// The engine's threads: one pool, oneTBB's, and an arena for each class of
// job, so a job someone waits on is given threads before a batch's; and
// work nobody asked for (`idle`) on a thread of its own, one job at a time,
// which runs only when nothing else of the machine would. A child has a
// pool of its own, as wide as the engine gives it (`cap`). Beside it, the
// kinds of work the engine computes directly on the CPU (kinds.hpp:
// RayScene and draw).
#pragma once

#include <cstdint>
#include <functional>

namespace cadeng::compute {

/// Whom a job is for, highest first: someone waiting on it, a batch (a sweep, a flipbook), or nobody yet (work made ahead of an ask).
enum class Class { now, batch, idle };

/// The pool started, an arena of `cores` threads for each class: in the engine, once, after the zygote is forked.
void start(int cores);
/// The idle class's thread stopped and joined before the engine ends.
void stop();
/// `work` run on the pool, in its class's arena.
void run(Class cls, std::function<void()> work);
/// The processor's time the idle class's thread has had, ms, read from any thread; 0 before it started: what a job of it is held to (engine.cpp), as the machine gives that thread none while anything else would run.
std::int64_t idle_ms();
/// In a child, before its job: at most `threads` of oneTBB's for its life.
void cap(int threads);
/// The threads a job running here may use.
int threads();

}  // namespace cadeng::compute
