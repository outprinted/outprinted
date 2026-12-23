#include "core/line.hpp"

#include <algorithm>

namespace cadeng::core {

namespace {

/// What the machine keeps free before another batch's child starts, bytes.
constexpr std::size_t RESERVE = std::size_t(1) << 30;

/// `job` taken from `jobs`, where it is there.
template <typename Jobs>
bool taken(Jobs& jobs, std::uint64_t job) {
    const auto it = std::find(jobs.begin(), jobs.end(), job);
    if (it == jobs.end()) return false;
    jobs.erase(it);
    return true;
}

}  // namespace

void Line::add(std::uint64_t job, compute::Class cls, bool alone) {
    // Nobody waits on it: in its own line, whatever else it asks.
    if (cls == compute::Class::idle) idle_.push_back(job);
    else if (alone) alone_.push_back(job);
    else if (cls == compute::Class::now) now_.push_back(job);
    else batch_.push_back(job);
}

bool Line::remove(std::uint64_t job) { return taken(now_, job) || taken(alone_, job) || taken(batch_, job) || taken(idle_, job); }

bool Line::asked() const {
    if (!now_.empty() || !alone_.empty() || alone_running_ || !batch_.empty()) return true;
    return std::any_of(running_.begin(), running_.end(), [](const auto& r) { return r.second != Kind::idle; });
}

std::vector<Line::Start> Line::starts(std::size_t free, bool idle_ok) {
    std::vector<Start> out;
    for (const std::uint64_t job : now_) {
        running_[job] = Kind::now;
        out.push_back({job, cores_, 0});
    }
    now_.clear();
    if (!alone_running_ && !alone_.empty()) {
        alone_running_ = alone_.front();
        alone_.pop_front();
        running_[alone_running_] = Kind::now;
        out.push_back({alone_running_, cores_, 0});
    }
    waiting_memory_ = false;
    while (batch_running_ < places_ && !batch_.empty()) {
        if (free < RESERVE) {
            waiting_memory_ = true;
            break;
        }
        const std::uint64_t job = batch_.front();
        batch_.pop_front();
        running_[job] = Kind::batch;
        ++batch_running_;
        out.push_back({job, 0, BATCH_NICE});
    }
    // A batch's children share the cores among those running, these with them.
    for (Start& s : out)
        if (s.nice == BATCH_NICE) s.threads = std::max(1, cores_ / batch_running_);
    // Nobody waits on these: only while nobody waits on anything.
    while (idle_ok && !asked() && idle_running_ < places_ && !idle_.empty() && free >= RESERVE) {
        const std::uint64_t job = idle_.front();
        idle_.pop_front();
        running_[job] = Kind::idle;
        ++idle_running_;
        out.push_back({job, std::max(1, cores_ / places_), IDLE_NICE, true});
    }
    return out;
}

void Line::ended(std::uint64_t job) {
    const auto it = running_.find(job);
    if (it == running_.end()) return;
    if (it->second == Kind::batch) --batch_running_;
    if (it->second == Kind::idle) --idle_running_;
    if (job == alone_running_) alone_running_ = 0;
    running_.erase(it);
}

void Line::lift(std::uint64_t job, bool asked) {
    const auto it = running_.find(job);
    if (it == running_.end() || (it->second == Kind::idle) != asked) return;
    it->second = asked ? Kind::now : Kind::idle;
    idle_running_ += asked ? -1 : 1;
}

}  // namespace cadeng::core
