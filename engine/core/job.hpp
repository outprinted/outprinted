// A job run, wherever it runs: its arguments read from their bytes, its work
// done with what it holds mapped while it runs, and what it answered, or
// why it did not, as the frame it is answered with.
#pragma once

#include <rapidjson/document.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include "core/kept.hpp"
#include "core/table.hpp"
#include "platform/platform.hpp"

namespace cadeng::core {

/// What a job came to.
struct Answer {
    bool ok = false;
    double ms = 0;
    /// Its answer as values, where it answered.
    std::vector<std::uint8_t> body;
    /// Why not, where it did not, and how it ended: threw, not-held, crashed, timeout, stopped, unknown.
    std::string failed;
    std::string end;
    /// Where its child crashed: the signal that ended it, or its exit code where it ended before it answered.
    int signal = 0;
    int code = 0;
};

/**
 * What a pool job has the engine do in a child of its own, on the job's
 * thread, each handed the job's stop flag: a program of the engine's
 * install run, its stdout answered (Job::run); a child's job done, its
 * answer as values (Job::ask). None in a child.
 */
struct Pool {
    std::function<std::vector<std::uint8_t>(std::string_view program, std::span<const std::uint8_t> input, const std::atomic<bool>* stop)> program;
    std::function<std::vector<std::uint8_t>(std::string_view job, std::vector<std::uint8_t> args, const std::atomic<bool>* stop)> child;
};

/// The job's work done on `args`, the table of jobs it may ask (`table`, Job::ask), its stop flag `stop` (none in a child, which is killed), with `threads` threads; on the pool, what it has done in children (`pool`); in a child, its stream to the engine (`channel`), which what it keeps goes up as frames `{keep, size}` for the engine to write. Its answer handed to `answered`.
void perform(const Table& table, const Entry& entry, std::vector<std::uint8_t> args, const Kept& kept, const std::atomic<bool>* stop, int threads, const Pool* pool, int channel, const std::function<void(Answer)>& answered);

/// The answer's head, with the id it answers where it has one.
std::string head_of(const Answer& answer, const std::uint64_t* id = nullptr);

/// An answer read back from its head and body (a child's frame).
Answer answer_of(const rapidjson::Value& head, std::vector<std::uint8_t> body);

/// An answer of a job that did not run to its end.
Answer failure(std::string failed, std::string end);

}  // namespace cadeng::core
