// macOS's answers to platform.hpp: POSIX's calls, as Linux's are, where
// macOS has them, and its own where it has none of Linux's: messages framed
// on a stream, as a Unix socket here carries no packets; libproc for a
// process's descriptors, threads and children, and a group's processor time;
// the per-user temporary folder ($TMPDIR, the system's confstr) where Linux
// keeps the engine's folder in /dev/shm; and the battery as IOKit says it.
// What macOS has none of at all, each said where it is asked: a child's end
// with its parent's (PR_SET_PDEATHSIG: a child of the zygote ends as the
// zygote ends it), a process taking in orphans (PR_SET_CHILD_SUBREAPER: what
// a program left in a session of its own is the machine's first process's),
// and an address space held to a size (RLIMIT_AS is not enforced).
#include "platform/platform.hpp"
#include "platform/posix/posix.hpp"

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/ps/IOPSKeys.h>
#include <IOKit/ps/IOPowerSources.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cctype>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>

namespace cadeng::platform {

namespace {

/// A descriptor closed in a program this process starts.
void closed_on_exec(int fd) { ::fcntl(fd, F_SETFD, FD_CLOEXEC); }

/// A socket whose writes to a peer that is gone fail, as Linux's MSG_NOSIGNAL makes them, rather than end the process.
void no_sigpipe(int fd) {
    const int on = 1;
    ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
}

std::mutex sending;

}  // namespace

std::pair<Fd, Fd> stream_pair() {
    int sv[2];
    if (::socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) posix::refused("socketpair");
    for (const int fd : sv) closed_on_exec(fd), no_sigpipe(fd);
    return {Fd(sv[0]), Fd(sv[1])};
}

// A Unix socket here carries streams and datagrams, a datagram 2 KB at most
// (net.local.dgram.maxdgram), and no packets: a message is framed on a
// stream, its length first, the descriptor beside it sent with its first
// byte, so it is read with the length's. Each sent whole while no other
// thread sends one, where a packet's send was one call.

std::pair<Fd, Fd> message_pair() { return stream_pair(); }

void send_message(int fd, std::string_view message, int attached) {
    const std::lock_guard<std::mutex> lock(sending);
    const auto length = static_cast<std::uint32_t>(message.size());
    iovec io[2] = {{const_cast<std::uint32_t*>(&length), sizeof length}, {const_cast<char*>(message.data()), message.size()}};
    msghdr m{};
    m.msg_iov = io;
    m.msg_iovlen = 2;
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
    ssize_t sent;
    while ((sent = ::sendmsg(fd, &m, 0)) < 0) {
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            pollfd p{fd, POLLOUT, 0};
            ::poll(&p, 1, -1);
            continue;
        }
        posix::refused("sendmsg");
    }
    // What a full stream took of it: the rest after, the descriptor gone with its first byte.
    const std::size_t whole = sizeof length + message.size();
    if (static_cast<std::size_t>(sent) < whole) {
        std::string rest;
        rest.append(reinterpret_cast<const char*>(&length), sizeof length).append(message);
        if (!write_all(fd, rest.data() + sent, whole - static_cast<std::size_t>(sent))) throw Failed("sendmsg: the other end is gone");
    }
}

bool receive_message(int fd, std::string& message, Fd& attached) {
    std::uint32_t length = 0;
    iovec io{&length, sizeof length};
    msghdr m{};
    m.msg_iov = &io;
    m.msg_iovlen = 1;
    alignas(cmsghdr) char control[CMSG_SPACE(sizeof(int))];
    m.msg_control = control;
    m.msg_controllen = sizeof control;
    ssize_t n;
    for (;;) {
        n = ::recvmsg(fd, &m, MSG_WAITALL);
        if (n >= 0) break;
        if (errno == EINTR) continue;
        if (errno == ECONNRESET) return false;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            pollfd p{fd, POLLIN, 0};
            ::poll(&p, 1, -1);
            continue;
        }
        posix::refused("recvmsg");
    }
    if (n == 0) return false;
    attached = Fd();
    for (cmsghdr* c = CMSG_FIRSTHDR(&m); c; c = CMSG_NXTHDR(&m, c)) {
        if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
            int got;
            std::memcpy(&got, CMSG_DATA(c), sizeof(int));
            closed_on_exec(got);
            attached = Fd(got);
        }
    }
    if (static_cast<std::size_t>(n) < sizeof length && !read_all(fd, reinterpret_cast<char*>(&length) + n, sizeof length - static_cast<std::size_t>(n))) return false;
    message.assign(length, '\0');
    return read_all(fd, message.data(), length);
}

Fd listen_at(const std::string& path) {
    sockaddr_un at{};
    at.sun_family = AF_UNIX;
    if (path.size() >= sizeof at.sun_path) throw Failed("a socket's path is too long: " + path);
    std::memcpy(at.sun_path, path.c_str(), path.size() + 1);
    Fd s(::socket(AF_UNIX, SOCK_STREAM, 0));
    if (!s) posix::refused("socket");
    closed_on_exec(s.get());
    ::unlink(path.c_str());
    if (::bind(s.get(), reinterpret_cast<sockaddr*>(&at), sizeof at) != 0) posix::refused("bind " + path);
    ::chmod(path.c_str(), 0600);
    if (::listen(s.get(), 16) != 0) posix::refused("listen");
    nonblocking(s.get());
    return s;
}

Fd accept_from(int listener) {
    const int c = ::accept(listener, nullptr, nullptr);
    if (c >= 0) {
        closed_on_exec(c);
        no_sigpipe(c);
        nonblocking(c);
    }
    return Fd(c);
}

int threads() {
    proc_taskinfo info{};
    if (::proc_pidinfo(::getpid(), PROC_PIDTASKINFO, 0, &info, sizeof info) != static_cast<int>(sizeof info)) posix::refused("this process's threads were not counted: proc_pidinfo");
    return info.pti_threadnum;
}

// RLIMIT_AS is RLIMIT_RSS here, which the kernel does not enforce: a process's address space is the system's to hold.
void hold_memory(std::size_t) {}

void become_child(const Limits& limits) {
    const pid_t parent = ::getppid();
    ::setsid();
    // Its parent gone between the fork and here. Past it, its end with its parent's is the zygote's doing, which ends its children as it ends: macOS has no PR_SET_PDEATHSIG.
    if (::getppid() != parent) ::_exit(1);
    posix::apply_child_limits(limits);
    // Before any thread of it: those it starts are background too, on the efficiency cores, the last the processor and the disks serve.
    if (limits.idle) ::setpriority(PRIO_DARWIN_PROCESS, 0, PRIO_DARWIN_BG);
}

std::int64_t group_processor_ms(int pid) {
    // Each process's time is in the ticks of Mach's clock, which are not nanoseconds on Apple's own processors.
    static const mach_timebase_info_data_t tick = [] {
        mach_timebase_info_data_t t{};
        ::mach_timebase_info(&t);
        return t;
    }();
    std::vector<pid_t> pids(64);
    int n = 0;
    // How many it found, as many as fit: a full list is asked again, larger.
    while ((n = ::proc_listpgrppids(pid, pids.data(), static_cast<int>(pids.size() * sizeof(pid_t)))) >= static_cast<int>(pids.size())) pids.resize(pids.size() * 2);
    std::uint64_t ticks = 0;
    for (int k = 0; k < n; ++k) {
        rusage_info_v0 used{};
        if (::proc_pid_rusage(pids[k], RUSAGE_INFO_V0, reinterpret_cast<rusage_info_t*>(&used)) == 0) ticks += used.ri_user_time + used.ri_system_time;
    }
    return static_cast<std::int64_t>(ticks * tick.numer / tick.denom / 1'000'000);
}

void close_all_but(int kept) {
    const pid_t self = ::getpid();
    const int bytes = ::proc_pidinfo(self, PROC_PIDLISTFDS, 0, nullptr, 0);
    if (bytes <= 0) return;
    std::vector<proc_fdinfo> fds(static_cast<std::size_t>(bytes) / sizeof(proc_fdinfo) + 16);
    const int got = ::proc_pidinfo(self, PROC_PIDLISTFDS, 0, fds.data(), static_cast<int>(fds.size() * sizeof(proc_fdinfo)));
    for (int k = 0; k < got / static_cast<int>(sizeof(proc_fdinfo)); ++k)
        if (fds[k].proc_fd > 2 && fds[k].proc_fd != kept) ::close(fds[k].proc_fd);
}

void idle_priority() { ::pthread_set_qos_class_self_np(QOS_CLASS_BACKGROUND, 0); }

// The thread's Mach port, the pthread's own while it runs: no reference of this one's to let go.
ThreadTime::ThreadTime() : of_(static_cast<std::uintptr_t>(::pthread_mach_thread_np(::pthread_self()))) {}

ThreadTime::~ThreadTime() = default;

std::int64_t ThreadTime::ms() const {
    thread_basic_info_data_t info{};
    mach_msg_type_number_t count = THREAD_BASIC_INFO_COUNT;
    if (::thread_info(static_cast<thread_act_t>(of_), THREAD_BASIC_INFO, reinterpret_cast<thread_info_t>(&info), &count) != KERN_SUCCESS) return 0;
    return (static_cast<std::int64_t>(info.user_time.seconds) + info.system_time.seconds) * 1000 + (info.user_time.microseconds + info.system_time.microseconds) / 1000;
}

namespace {

/// A path with its links followed; empty where nothing is there.
std::string real(const std::string& path) {
    char out[PATH_MAX];
    return ::realpath(path.c_str(), out) ? std::string(out) : std::string();
}

}  // namespace

// No process takes in another's orphans here: what leaves the child's group is the machine's first process's.
void adopt_orphans() {}

std::vector<int> children() {
    std::vector<pid_t> pids(256);
    for (;;) {
        // How many it found, as many as fit: a full list is asked again, larger.
        const int n = ::proc_listchildpids(::getpid(), pids.data(), static_cast<int>(pids.size() * sizeof(pid_t)));
        if (n < 0) return {};
        if (static_cast<std::size_t>(n) < pids.size()) return std::vector<int>(pids.begin(), pids.begin() + n);
        pids.resize(pids.size() * 2);
    }
}

// A stop stops a process whole here, every thread of it at once.
void pause_group(int pid) {
    if (pid > 0) ::killpg(pid, SIGSTOP);
}

void resume_group(int pid) {
    if (pid > 0) ::killpg(pid, SIGCONT);
}

// IOKit says what the machine runs on; a folder is the tests' own, of a folder each as Linux's (`--power`).
std::string power_supplies() { return ""; }

bool on_battery(const std::string& power) {
    if (power.empty()) {
        CFTypeRef info = ::IOPSCopyPowerSourcesInfo();
        if (!info) return false;
        const CFStringRef from = ::IOPSGetProvidingPowerSourceType(info);
        const bool battery = from && ::CFStringCompare(from, CFSTR(kIOPMBatteryPowerKey), 0) == kCFCompareEqualTo;
        ::CFRelease(info);
        return battery;
    }
    return posix::battery_in_folder(power);
}

namespace {

/// The child among `which` that has ended, left to be reaped, or 0. Asked for one that ended alone (WEXITED), macOS answers
/// one that is stopped too, as its state changes: its code says which.
pid_t ended_of(idtype_t which, pid_t id) {
    siginfo_t info{};
    if (::waitid(which, static_cast<id_t>(id), &info, WEXITED | WNOHANG | WNOWAIT) != 0) return 0;
    return info.si_code == CLD_EXITED || info.si_code == CLD_KILLED || info.si_code == CLD_DUMPED ? info.si_pid : 0;
}

}  // namespace

bool reap(Ended& ended) {
    pid_t pid = ended_of(P_ALL, 0);
    // One stopped is answered for every child at once, before any that ended: each asked by its own pid then.
    if (pid == 0)
        for (const int child : children())
            if ((pid = ended_of(P_PID, child)) != 0) break;
    if (pid == 0) return false;
    ::killpg(pid, SIGKILL);
    int status = 0;
    ::waitpid(pid, &status, 0);
    ended = {static_cast<int>(pid), WIFEXITED(status) ? WEXITSTATUS(status) : 0, WIFSIGNALED(status) ? WTERMSIG(status) : 0};
    return true;
}

std::string signal_name(int signal) {
    if (signal <= 0 || signal >= NSIG) return "signal " + std::to_string(signal);
    std::string name = sys_signame[signal];
    for (char& c : name) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    return "SIG" + name;
}

int cores() {
    const long n = ::sysconf(_SC_NPROCESSORS_ONLN);
    return n > 0 ? static_cast<int>(n) : 1;
}

std::size_t memory_total() {
    std::uint64_t bytes = 0;
    std::size_t size = sizeof bytes;
    return ::sysctlbyname("hw.memsize", &bytes, &size, nullptr, 0) == 0 ? static_cast<std::size_t>(bytes) : 0;
}

// Free, and what the system gives back at once when asked: the pages it keeps of files no process holds and those a process said it may lose.
std::size_t memory_free() {
    vm_statistics64_data_t vm{};
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    if (::host_statistics64(::mach_host_self(), HOST_VM_INFO64, reinterpret_cast<host_info64_t>(&vm), &count) != KERN_SUCCESS) return memory_total();
    vm_size_t page = 0;
    ::host_page_size(::mach_host_self(), &page);
    return static_cast<std::size_t>(vm.free_count + vm.inactive_count + vm.purgeable_count + vm.speculative_count) * page;
}

std::string unique_name() {
    std::uint64_t r = 0;
    while (::getentropy(&r, sizeof r) != 0) {
    }
    char name[17];
    std::snprintf(name, sizeof name, "%016llx", static_cast<unsigned long long>(r));
    return name;
}

std::string installed_at() {
    char exe[PATH_MAX];
    std::uint32_t size = sizeof exe;
    std::string at = ::_NSGetExecutablePath(exe, &size) == 0 ? real(exe) : std::string();
    for (int up = 0; up < 3; ++up) at = at.substr(0, at.rfind('/'));
    return at;
}

// This user's temporary folder (what $TMPDIR names, as the system says it whatever the environment), its own and closed to others already: no other user makes a folder there.
std::string engine_folder() {
    char temp[PATH_MAX];
    if (::confstr(_CS_DARWIN_USER_TEMP_DIR, temp, sizeof temp) == 0) posix::refused("confstr _CS_DARWIN_USER_TEMP_DIR");
    std::string folder = real(temp);
    if (folder.empty()) posix::refused(std::string("realpath ") + temp);
    folder += "/cad-engine-" + std::to_string(::getuid());
    posix::finish_engine_folder(folder);
    return folder;
}

}  // namespace cadeng::platform
