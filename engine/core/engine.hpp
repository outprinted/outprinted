// The engine's loop: one thread that answers the server's socket and hands
// work out, to the pool (a pool job) or, through the line, to a child the
// zygote forks (a child job), and answers each job once it is done, stopped
// or past its time. A program of the install a pool job runs (Job::run), and
// a child's job a pool job asks (Job::ask), is handed to it from the job's
// thread and goes the same way, a child (the program's, the core's `run` in
// a run's folder of its own), started at once as its job runs,
// which takes no place (but one of work nobody waits on yet as such work),
// with no time of its own but the job's (one of work nobody waits on is held
// to the job's as its own, as the job's clock stops while it waits): the
// job's thread waits on it, and ends it where the job is stopped. What it
// says and is told is a frame each (frames.hpp):
//
//   {hello: {engine, folder, runs}}
//       the engine's first frame on a connection: what it names itself, its
//       folder (its kept data in `kept/` there) and the folder its runs'
//       folders are made in, removed with it
//   {id, job, timeout, now?, idle?, alone?, run?, size} + the arguments as values
//       told {id, started} when it starts (a pool job at once, a child job
//       when the line gives it a place: its time, `timeout` ms, and the
//       asker's wait for its answer, count from there), and answered
//       {id, ms, size} + the answer as values, or {id, failed,
//       end}, `end` threw, crashed (with its `signal`, or the `code` it
//       exited with before it answered), timeout, overflow, wrote,
//       stopped, preempted, lost (the zygote that forked it ended),
//       not-held or unknown. One `idle` is work
//       nobody waits on yet (line.hpp): its child waits for the line to
//       have nothing asked and the machine to be on mains, is stopped where
//       it is while asked work comes or the machine runs on its battery,
//       and is ended as preempted where a batch's child needs its memory;
//       its pool job runs on the pool's idle thread (compute.hpp), after
//       the ones before it. Neither is held to the clock, which a machine
//       busy with anything else runs on while giving it none of the
//       processor, but to the processor's time it has had: its child to
//       `timeout` on each of the cores it is given, past which the system
//       ends it (platform.hpp Limits `processor`; on macOS, which may not,
//       the engine a second on), its pool job to
//       `timeout` of the idle thread's from where it begins there; past
//       it, timeout, the words saying "of the processor's time". A child job's `run`, `{said,
//       most, writes?, dir?}`: the file it says what it says in, the
//       most it may say there (past it, it is stopped as overflow), and the most
//       it may add to its run's folder (`dir`) past what that held as it started,
//       and so the largest file it may write where the system holds one to
//       a size (past either, it is stopped as wrote). A child job
//       that runs `alone` waits only for the one before it of its kind
//       (print's slice, a program run by the core's `run`, program.hpp)
//   {kill: id}
//       the job ends as stopped, wherever it is, answered {id, failed, end:
//       stopped}
//   {lift: id}, {drop: id}
//       a child job `idle` that started, waited on now as asked work is (not
//       stopped while other asked work runs, and held to its time on the
//       clock from here), or nobody's again. It keeps the priority it started
//       at and the processor's time it was given, which the system holds it
//       to and a process may not raise back
//   {zygote: job}, answered {zygote: true}
//       the connection forks the children of `job` from now on: a program of
//       its own that readies once what each child needs and forks each from
//       that (build123d/warm.py), the engine still the one that says when
//       each starts, with what limits, and when it is stopped or ended. It
//       is told {fork: <task>, nice, idle, files?, processor?, threads,
//       said?, size} + the job's arguments as values as a child's turn
//       comes, the limits being those the engine's own zygote sets
//       (platform.hpp Limits), and {kill|pause|resume|lift|drop: <task>};
//       it says {forked: <task>, pid} and {ended: <task>, code, signal}
//       (on Windows `code` the exit code as the system gave it: platform.hpp
//       `ended_of`),
//       and the job is answered {code, signal} by that end, as the core's
//       `run` answers a program's. As the connection closes every child it
//       forked ends, and their jobs are answered {id, failed, end: lost}
//   {id, hold: key, size} + the bytes, answered {id}
//   {id, hold: key, from: path}: the file a run wrote at `path`, held as it
//       is, read there (kept.hpp `hold_file`), answered {id}, or {id, file:
//       false} where what is there is no file and nothing is held
//   {id, lacking: [key…]}, answered {id, lacks: [key…]}: those it holds are
//       touched, and stay another hour
//   {id, power: true}, answered {id, battery}: whether the machine runs on
//       its battery now, when no work nobody waits on runs
//
// It works in its folder, and listens at a socket of a name of its own
// there, which it says as it is ready (`ready <path>`), having removed the sockets nothing listens
// at, which engines no longer running left there. A connection that closes stops every job it asked for. Its stdin
// closing is its server gone: it ends, and the zygote with its children
// after it, as it does asked to end by SIGTERM (a service manager stopping
// it, its server's exit: direct.ts startDirect) or SIGINT.
#pragma once

#include <string>
#include <vector>

#include "core/table.hpp"

namespace cadeng::core {

struct Options {
    /// What it names itself.
    std::string version;
    /// How many of a batch's children run at once.
    int places = 1;
    /// Its folder, where it is given one (the box's server: one of its own, in its temporary folder); else this user's (platform.hpp `engine_folder`).
    std::string folder;
    /// The folder the system says its power supplies in (platform.hpp `power_supplies`): a test's of its own.
    std::string power;
    /// The channel of a child started ahead (zygote.hpp `ahead`), which this process is where one is given.
    std::string ahead;
};

/// The engine, its table made, run until its server is gone.
int run(const Options& options, const Table& table);

}  // namespace cadeng::core
