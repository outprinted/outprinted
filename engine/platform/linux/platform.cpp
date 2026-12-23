// Linux's answers to platform.hpp: POSIX's calls, and Linux's own where it
// has them: a child ended with its parent (PR_SET_PDEATHSIG), orphan
// adoption (PR_SET_CHILD_SUBREAPER), idle scheduling (SCHED_IDLE) and OOM
// priority, per-thread CPU clocks, free memory from /proc/meminfo, and
// /dev/shm where it keeps the engine's folder, /tmp where it will not.
#include "platform/platform.hpp"
#include "platform/posix/posix.hpp"

#include <dirent.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>

namespace cadeng::platform {

std::pair<Fd, Fd> stream_pair() {
    int sv[2];
    if (::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) != 0) posix::refused("socketpair");
    return {Fd(sv[0]), Fd(sv[1])};
}

std::pair<Fd, Fd> message_pair() {
    int sv[2];
    if (::socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv) != 0) posix::refused("socketpair");
    return {Fd(sv[0]), Fd(sv[1])};
}

void send_message(int fd, std::string_view message, int attached) {
    iovec io{const_cast<char*>(message.data()), message.size()};
    msghdr m{};
    m.msg_iov = &io;
    m.msg_iovlen = 1;
    alignas(cmsghdr) char control[CMSG_SPACE(sizeof(int))];
    if (attached >= 0) {
        m.msg_control = control;
        m.msg_controllen = sizeof control;
        cmsghdr* c = CMSG_FIRSTHDR(&m);
        c->cmsg_level = SOL_SOCKET;
        c->cmsg_type = SCM_RIGHTS;
        c->cmsg_len = CMSG_LEN(sizeof(int));
        std::memcpy(CMSG_DATA(c), &attached, sizeof(int));
    }
    while (::sendmsg(fd, &m, MSG_NOSIGNAL) < 0) {
        if (errno == EINTR) continue;
        posix::refused("sendmsg");
    }
}

bool receive_message(int fd, std::string& message, Fd& attached) {
    char buf[65536];
    iovec io{buf, sizeof buf};
    msghdr m{};
    m.msg_iov = &io;
    m.msg_iovlen = 1;
    alignas(cmsghdr) char control[CMSG_SPACE(sizeof(int))];
    m.msg_control = control;
    m.msg_controllen = sizeof control;
    ssize_t n;
    while ((n = ::recvmsg(fd, &m, MSG_CMSG_CLOEXEC)) < 0) {
        if (errno == EINTR) continue;
        if (errno == ECONNRESET) return false;
        posix::refused("recvmsg");
    }
    if (n == 0) return false;
    message.assign(buf, static_cast<std::size_t>(n));
    attached = Fd();
    for (cmsghdr* c = CMSG_FIRSTHDR(&m); c; c = CMSG_NXTHDR(&m, c)) {
        if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
            int got;
            std::memcpy(&got, CMSG_DATA(c), sizeof(int));
            attached = Fd(got);
        }
    }
    return true;
}

Fd listen_at(const std::string& path) {
    sockaddr_un at{};
    at.sun_family = AF_UNIX;
    if (path.size() >= sizeof at.sun_path) throw Failed("a socket's path is too long: " + path);
    std::memcpy(at.sun_path, path.c_str(), path.size() + 1);
    Fd s(::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
    if (!s) posix::refused("socket");
    ::unlink(path.c_str());
    if (::bind(s.get(), reinterpret_cast<sockaddr*>(&at), sizeof at) != 0) posix::refused("bind " + path);
    ::chmod(path.c_str(), 0600);
    if (::listen(s.get(), 16) != 0) posix::refused("listen");
    nonblocking(s.get());
    return s;
}

Fd accept_from(int listener) {
    const int c = ::accept4(listener, nullptr, nullptr, SOCK_CLOEXEC | SOCK_NONBLOCK);
    return Fd(c);
}

int threads() {
    DIR* d = ::opendir("/proc/self/task");
    if (!d) posix::refused("this process's threads were not counted: /proc/self/task");
    int n = 0;
    while (dirent* e = ::readdir(d)) n += e->d_name[0] != '.';
    ::closedir(d);
    return n;
}

void hold_memory(std::size_t bytes) {
    const rlimit r{bytes, bytes};
    ::setrlimit(RLIMIT_AS, &r);
}

void become_child(const Limits& limits) {
    const pid_t parent = ::getppid();
    ::setsid();
    ::prctl(PR_SET_PDEATHSIG, SIGKILL);
    // Its parent gone between the fork and here: it would never be told.
    if (::getppid() != parent) ::_exit(1);
    posix::apply_child_limits(limits);
    if (limits.idle) {
        // Before any thread of it: those it starts are idle too. And the first the kernel ends where memory runs out.
        const sched_param none{};
        ::sched_setscheduler(0, SCHED_IDLE, &none);
        if (FILE* f = std::fopen("/proc/self/oom_score_adj", "w")) {
            std::fputs("1000", f);
            std::fclose(f);
        }
    }
}

// The kernel's SIGKILL a second past it, which nothing of it can take.
std::int64_t group_processor_ms(int) { return -1; }

void close_all_but(int kept) {
    bool ok = true;
    if (kept > 3) {
        if (::syscall(SYS_close_range, 3U, static_cast<unsigned int>(kept - 1), 0U) != 0) ok = false;
    }
    const unsigned int above = kept >= 3 ? static_cast<unsigned int>(kept + 1) : 3U;
    if (::syscall(SYS_close_range, above, ~0U, 0U) != 0) ok = false;
    if (ok) return;
    // Fallback for kernels < 5.9 or seccomp filters that reject close_range.
    if (DIR* d = ::opendir("/proc/self/fd")) {
        const int dfd = ::dirfd(d);
        while (dirent* e = ::readdir(d)) {
            if (e->d_name[0] == '.') continue;
            char* end = nullptr;
            const long fd = std::strtol(e->d_name, &end, 10);
            if (end && *end == '\0' && fd >= 3 && fd != kept && fd != dfd) ::close(static_cast<int>(fd));
        }
        ::closedir(d);
    } else {
        const long max_fd = ::sysconf(_SC_OPEN_MAX);
        const int limit = max_fd > 0 ? static_cast<int>(std::min<long>(max_fd, 65536)) : 4096;
        for (int fd = 3; fd < limit; ++fd)
            if (fd != kept) ::close(fd);
    }
}

void idle_priority() {
    const sched_param none{};
    ::sched_setscheduler(static_cast<pid_t>(::gettid()), SCHED_IDLE, &none);
}

ThreadTime::ThreadTime() {
    clockid_t clock{};
    if (const int e = ::pthread_getcpuclockid(::pthread_self(), &clock); e != 0) throw Failed(std::string("no clock of the thread's processor time: ") + std::strerror(e));
    of_ = static_cast<std::uintptr_t>(clock);
}

ThreadTime::~ThreadTime() = default;

std::int64_t ThreadTime::ms() const {
    timespec t{};
    ::clock_gettime(static_cast<clockid_t>(of_), &t);
    return static_cast<std::int64_t>(t.tv_sec) * 1000 + t.tv_nsec / 1000000;
}

void adopt_orphans() { ::prctl(PR_SET_CHILD_SUBREAPER, 1); }

std::vector<int> children() {
    // Each thread's: an orphan is given to whichever thread of its reaper lives.
    std::vector<int> out;
    for (const std::string& task : names("/proc/self/task")) {
        std::ifstream f("/proc/self/task/" + task + "/children");
        for (int pid; f >> pid;) out.push_back(pid);
    }
    return out;
}

void pause_group(int pid) {
    if (pid <= 0) return;
    ::killpg(pid, SIGSTOP);
    // A stop sent a process wakes one of its threads to take it, which at the idle priority may wait a long while for the processor while its other threads run on: each thread of the child's and of the processes it started in its group is sent it too, so whichever runs next stops them all.
    std::vector<int> group{pid};
    for (std::size_t i = 0; i < group.size(); ++i) {
        const std::string tasks = "/proc/" + std::to_string(group[i]) + "/task";
        for (const std::string& task : names(tasks)) {
            ::syscall(SYS_tgkill, group[i], std::atoi(task.c_str()), SIGSTOP);
            std::ifstream f(tasks + "/" + task + "/children");
            for (int child; f >> child;)
                if (::getpgid(child) == pid) group.push_back(child);
        }
    }
}

void resume_group(int pid) {
    if (pid <= 0) return;
    ::killpg(pid, SIGCONT);
    // One stopped as it started, by its threads, before it had a group of its own (become_child), which it then never made: it alone.
    ::kill(pid, SIGCONT);
}

std::string power_supplies() { return "/sys/class/power_supply"; }

bool on_battery(const std::string& power) { return posix::battery_in_folder(power); }

bool reap(Ended& ended) {
    siginfo_t info{};
    if (::waitid(P_ALL, 0, &info, WEXITED | WNOHANG | WNOWAIT) != 0 || info.si_pid == 0) return false;
    const pid_t pid = info.si_pid;
    // What the child started ends with it: its group, while the child is not reaped and the number is still its.
    ::killpg(pid, SIGKILL);
    int status = 0;
    ::waitpid(pid, &status, 0);
    ended = {static_cast<int>(pid), WIFEXITED(status) ? WEXITSTATUS(status) : 0, WIFSIGNALED(status) ? WTERMSIG(status) : 0};
    return true;
}

std::string signal_name(int signal) {
    const char* abbrev = ::sigabbrev_np(signal);
    return abbrev ? std::string("SIG") + abbrev : "signal " + std::to_string(signal);
}

int cores() {
    // Those it may run on, as taskset or a container's cpuset holds it to them, not every one the machine has online.
    cpu_set_t on;
    CPU_ZERO(&on);
    if (::sched_getaffinity(0, sizeof on, &on) == 0 && CPU_COUNT(&on) > 0) return CPU_COUNT(&on);
    const long n = ::sysconf(_SC_NPROCESSORS_ONLN);
    return n > 0 ? static_cast<int>(n) : 1;
}

std::size_t memory_total() { return static_cast<std::size_t>(::sysconf(_SC_PHYS_PAGES)) * static_cast<std::size_t>(::sysconf(_SC_PAGESIZE)); }

std::size_t memory_free() {
    std::ifstream f("/proc/meminfo");
    std::string name;
    std::size_t kb = 0;
    std::string unit;
    while (f >> name >> kb >> unit) {
        if (name == "MemAvailable:") return kb * 1024;
    }
    return memory_total();
}

std::string unique_name() {
    std::uint64_t r = 0;
    while (::getrandom(&r, sizeof r, 0) != static_cast<ssize_t>(sizeof r)) {
    }
    char name[17];
    std::snprintf(name, sizeof name, "%016llx", static_cast<unsigned long long>(r));
    return name;
}

std::string installed_at() {
    char exe[4096];
    const ssize_t n = ::readlink("/proc/self/exe", exe, sizeof exe - 1);
    std::string at = n > 0 ? std::string(exe, static_cast<std::size_t>(n)) : std::string();
    for (int up = 0; up < 3; ++up) at = at.substr(0, at.rfind('/'));
    return at;
}

namespace {

/// What the machine's shared memory must hold to keep the engine's folder: Docker's 64 MB does not.
constexpr std::size_t SHARED_ENOUGH = std::size_t(1) << 30;

}  // namespace

std::string engine_folder() {
    const std::string folder = std::string(space_of("/dev/shm") >= SHARED_ENOUGH ? "/dev/shm" : "/tmp") + "/cad-engine-" + std::to_string(::getuid());
    posix::finish_engine_folder(folder);
    return folder;
}

}  // namespace cadeng::platform
