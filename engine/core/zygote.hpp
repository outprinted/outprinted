// The zygote: a single-threaded helper process forked before the engine starts
// any threads, which forks isolated children for untrusted jobs (avoiding
// mutex deadlocks from multi-threaded forks). It adopts/kills orphan descendants (via PR_SET_CHILD_SUBREAPER
// on Linux) so nothing a job spawns outlives the job or the engine.
// On systems without fork (Windows, `platform::forks() == false`), `platform::Ahead`
// keeps pre-spawned `cad-engine --ahead` Job-Object workers over the same protocol.
#pragma once

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "core/job.hpp"
#include "core/kept.hpp"
#include "core/table.hpp"
#include "platform/platform.hpp"

namespace cadeng::core {

class Zygote {
public:
    /// The zygote forked: its loop runs in the fork, and never returns there. Where the system cannot fork, `places` children started ahead instead.
    Zygote(const Table& table, const Kept& kept, int places);
    int fd() const { return ahead_ ? ahead_->fd() : fd_.get(); }
    /// A child forked for `job`, saying what it says to `said` where it is a run's.
    void fork(std::uint64_t job, const std::string& name, platform::Fd channel, const platform::Limits& limits, int threads, const std::string& said);
    void kill(std::uint64_t job);
    /// Its child stopped where it is, or let go on (`paused` false).
    void pause(std::uint64_t job, bool paused);
    /// What it said: a child forked (`pid`), or ended (`ended`).
    struct Report {
        std::uint64_t job = 0;
        bool forked = false;
        int pid = 0;
        platform::Ended ended;
    };
    /// Its next report; false once it is gone.
    bool report(Report& out);

private:
    platform::Fd fd_;
    /// Its children started ahead, where the system cannot fork.
    std::unique_ptr<platform::Ahead> ahead_;
    /// The child's end of each stream sent, kept until the zygote says it forked: a kernel may
    /// disconnect a socket in flight whose sender closed its last descriptor of it before it was
    /// received (macOS's did, a child then reading nothing), as one is while the zygote is busy.
    std::map<std::uint64_t, platform::Fd> sent_;
};

/// A child started ahead (`--ahead <channel>`, platform.hpp `Ahead`): its job waited for on its channel, then done as a forked child does it.
[[noreturn]] void ahead(const Table& table, const Kept& kept, const std::string& channel);

}  // namespace cadeng::core
