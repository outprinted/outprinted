// What Linux and macOS answer alike of platform.hpp: POSIX descriptors,
// nonblocking I/O, poll, file locks, filesystem helpers, signals, process
// execution, and the Ahead stubs for systems that fork their children.
#include "platform/posix/posix.hpp"

#include <dirent.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

namespace cadeng::platform {

namespace posix {

[[noreturn]] void refused(const std::string& what) { throw Failed(what + ": " + std::strerror(errno)); }

void make_pipe(int ends[2], bool nonblocking_ends) {
#if defined(__APPLE__)
    if (::pipe(ends) != 0) refused("pipe");
    for (int k = 0; k < 2; ++k) {
        ::fcntl(ends[k], F_SETFD, FD_CLOEXEC);
        if (nonblocking_ends) ::fcntl(ends[k], F_SETFL, ::fcntl(ends[k], F_GETFL) | O_NONBLOCK);
    }
#else
    if (::pipe2(ends, O_CLOEXEC | (nonblocking_ends ? O_NONBLOCK : 0)) != 0) refused("pipe2");
#endif
}

std::int64_t mtime_ms(const struct stat& s) {
#if defined(__APPLE__)
    return static_cast<std::int64_t>(s.st_mtimespec.tv_sec) * 1000 + s.st_mtimespec.tv_nsec / 1000000;
#else
    return static_cast<std::int64_t>(s.st_mtim.tv_sec) * 1000 + s.st_mtim.tv_nsec / 1000000;
#endif
}

void apply_child_limits(const Limits& limits) {
    // As a program it starts would have them: a write to a peer that is gone ends it.
    ::signal(SIGCHLD, SIG_DFL);
    ::signal(SIGPIPE, SIG_DFL);
    if (limits.files) {
        const rlimit files{limits.files, limits.files};
        ::setrlimit(RLIMIT_FSIZE, &files);
    }
    if (limits.nice) ::setpriority(PRIO_PROCESS, 0, limits.nice);
    if (limits.processor) {
        // SIGXCPU at it, which ends it; SIGKILL a second on where the system sends one.
        const rlimit processor{static_cast<rlim_t>(limits.processor), static_cast<rlim_t>(limits.processor) + 1};
        ::setrlimit(RLIMIT_CPU, &processor);
        const rlimit core{0, 0};
        ::setrlimit(RLIMIT_CORE, &core);
    }
}

bool battery_in_folder(const std::string& power) {
    const auto said = [&](const std::string& supply, const char* what) {
        std::ifstream f(power + "/" + supply + "/" + what);
        std::string word;
        f >> word;
        return word;
    };
    bool discharging = false;
    for (const std::string& supply : names(power)) {
        const std::string type = said(supply, "type");
        if ((type == "Mains" || type == "USB") && said(supply, "online") == "1") return false;
        if (type == "Battery" && said(supply, "status") == "Discharging") discharging = true;
    }
    return discharging;
}

void finish_engine_folder(const std::string& folder) {
    if (::mkdir(folder.c_str(), 0700) != 0 && errno != EEXIST) refused("mkdir " + folder);
    struct stat s{};
    if (::lstat(folder.c_str(), &s) != 0) refused("lstat " + folder);
    if (!S_ISDIR(s.st_mode) || s.st_uid != ::getuid()) throw Failed(folder + " is not this user's: the engine keeps nothing there");
    if ((s.st_mode & 077) && ::chmod(folder.c_str(), 0700) != 0) refused("chmod " + folder);
}

}  // namespace posix

namespace {

int pipe_ends[2] = {-1, -1};

void on_child(int) {
    const int saved = errno;
    const char c = 1;
    [[maybe_unused]] const ssize_t n = ::write(pipe_ends[1], &c, 1);
    errno = saved;
}

int asked_ends[2] = {-1, -1};

void on_asked(int) {
    const int saved = errno;
    const char c = 1;
    [[maybe_unused]] const ssize_t n = ::write(asked_ends[1], &c, 1);
    errno = saved;
}

/// What the folder open at `dir` holds, added to `sum` and its entries to `seen`; false once they are past `most`.
bool add_taken(int dir, std::size_t most, std::size_t& sum, std::size_t& seen) {
    DIR* d = ::fdopendir(dir);
    if (!d) {
        ::close(dir);
        return true;
    }
    bool within = true;
    while (within) {
        const dirent* e = ::readdir(d);
        if (!e) break;
        if (std::strcmp(e->d_name, ".") == 0 || std::strcmp(e->d_name, "..") == 0) continue;
        if (++seen > most) {
            within = false;
            break;
        }
        struct stat s{};
        if (::fstatat(::dirfd(d), e->d_name, &s, AT_SYMLINK_NOFOLLOW) != 0) continue;
        const auto size = static_cast<std::size_t>(s.st_size), blocks = static_cast<std::size_t>(s.st_blocks) * 512;
        sum += size > blocks ? size : blocks;
        if (S_ISDIR(s.st_mode)) {
            const int inner = ::openat(::dirfd(d), e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (inner >= 0) within = add_taken(inner, most, sum, seen);
        }
    }
    ::closedir(d);
    return within;
}

}  // namespace

Fd& Fd::operator=(Fd&& other) noexcept {
    if (this != &other) {
        if (fd_ >= 0) ::close(fd_);
        fd_ = other.release();
    }
    return *this;
}

Fd::~Fd() {
    if (fd_ >= 0) ::close(fd_);
}

void start() { ::signal(SIGPIPE, SIG_IGN); }

void nonblocking(int fd) {
    const int flags = ::fcntl(fd, F_GETFL);
    if (flags < 0 || ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) != 0) posix::refused("fcntl");
}

long read_some(int fd, void* into, std::size_t most) {
    for (;;) {
        const ssize_t n = ::read(fd, into, most);
        if (n >= 0) return n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return -1;
        if (errno == ECONNRESET) return 0;
        posix::refused("read");
    }
}

long write_some(int fd, const void* from, std::size_t n) {
#ifdef MSG_NOSIGNAL
    constexpr int flags = MSG_NOSIGNAL;
#else
    constexpr int flags = 0;
#endif
    for (;;) {
        const ssize_t w = ::send(fd, from, n, flags);
        if (w >= 0) return w;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return -1;
        if (errno == ENOTSOCK) {
            const ssize_t p = ::write(fd, from, n);
            if (p >= 0) return p;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return -1;
        }
        posix::refused("write");
    }
}

bool write_all(int fd, const void* from, std::size_t n) {
    const auto* at = static_cast<const std::uint8_t*>(from);
    while (n) {
        long w;
        try {
            w = write_some(fd, at, n);
        } catch (const Failed&) {
            return false;
        }
        if (w < 0) {
            pollfd p{fd, POLLOUT, 0};
            ::poll(&p, 1, -1);
            continue;
        }
        at += w;
        n -= static_cast<std::size_t>(w);
    }
    return true;
}

bool read_all(int fd, void* into, std::size_t n) {
    auto* at = static_cast<std::uint8_t*>(into);
    while (n) {
        const long r = read_some(fd, at, n);
        if (r == 0) return false;
        if (r < 0) {
            pollfd p{fd, POLLIN, 0};
            ::poll(&p, 1, -1);
            continue;
        }
        at += r;
        n -= static_cast<std::size_t>(r);
    }
    return true;
}

void wait(std::vector<Watched>& fds, int ms) {
    std::vector<pollfd> p(fds.size());
    for (std::size_t i = 0; i < fds.size(); ++i) p[i] = {fds[i].fd, static_cast<short>(POLLIN | (fds[i].write ? POLLOUT : 0)), 0};
    int n;
    while ((n = ::poll(p.data(), static_cast<nfds_t>(p.size()), ms)) < 0) {
        if (errno != EINTR) posix::refused("poll");
    }
    for (std::size_t i = 0; i < fds.size(); ++i) {
        fds[i].readable = p[i].revents & (POLLIN | POLLHUP | POLLERR);
        fds[i].writable = p[i].revents & POLLOUT;
        fds[i].closed = p[i].revents & (POLLHUP | POLLERR | POLLNVAL);
    }
}

std::string address_of(const std::string& path) { return path; }

Fd hold_lock(const std::string& path) {
    const std::string temp = path + ".locking";
    Fd f(::open(temp.c_str(), O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600));
    if (!f) posix::refused("open " + temp);
    if (::flock(f.get(), LOCK_EX) != 0) posix::refused("flock " + temp);
    if (::rename(temp.c_str(), path.c_str()) != 0) posix::refused("rename " + path);
    return f;
}

bool locked(const std::string& path) {
    Fd f(::open(path.c_str(), O_RDONLY | O_CLOEXEC));
    if (!f) return false;
    if (::flock(f.get(), LOCK_EX | LOCK_NB) == 0) return false;
    return errno == EWOULDBLOCK;
}

std::int64_t changed_at(const std::string& path) {
    struct stat s{};
    if (::lstat(path.c_str(), &s) != 0) return 0;
    return posix::mtime_ms(s);
}

void remove(const std::string& path) { ::unlink(path.c_str()); }

bool forks() { return true; }

int fork_process() {
    const pid_t pid = ::fork();
    if (pid < 0) posix::refused("fork");
    return static_cast<int>(pid);
}

void own_group() { ::setpgid(0, 0); }

struct Ahead::State {};

Ahead::Ahead(int) : state_(nullptr) { throw Failed("this system forks its children: it starts none ahead"); }

Ahead::~Ahead() = default;

int Ahead::fd() const { return -1; }

void Ahead::start(std::uint64_t, const std::string&, Fd, const Limits&) {}

void Ahead::end(std::uint64_t) {}

void Ahead::pause(std::uint64_t, bool) {}

bool job_ahead(const std::string&, std::string&, Fd&) { throw Failed("this system forks its children: none is started ahead"); }

void say_to(const std::string& path) {
    const int nothing = ::open("/dev/null", O_RDWR | O_CLOEXEC);
    ::dup2(nothing, 0);
    ::dup2(nothing, 1);
    if (nothing > 2) ::close(nothing);
    const int said = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (said >= 0) ::dup2(said, 2);
    if (said > 2) ::close(said);
}

std::size_t size_of(const std::string& path) {
    struct stat s{};
    return ::stat(path.c_str(), &s) == 0 ? static_cast<std::size_t>(s.st_size) : 0;
}

std::size_t taken(const std::string& folder, std::size_t most) {
    const int dir = ::open(folder.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dir < 0) return 0;
    std::size_t sum = 0, seen = 0;
    return add_taken(dir, most, sum, seen) ? sum : SIZE_MAX;
}

namespace {

void remove_dir_fd(int dir_fd) {
    DIR* d = ::fdopendir(dir_fd);
    if (!d) {
        ::close(dir_fd);
        return;
    }
    while (dirent* e = ::readdir(d)) {
        if (std::strcmp(e->d_name, ".") == 0 || std::strcmp(e->d_name, "..") == 0) continue;
        struct stat s{};
        if (::fstatat(dir_fd, e->d_name, &s, AT_SYMLINK_NOFOLLOW) != 0) continue;
        if (S_ISDIR(s.st_mode)) {
            const int sub = ::openat(dir_fd, e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub >= 0) remove_dir_fd(sub);
            ::unlinkat(dir_fd, e->d_name, AT_REMOVEDIR);
        } else {
            ::unlinkat(dir_fd, e->d_name, 0);
        }
    }
    ::closedir(d);
}

}  // namespace

void remove_tree(const std::string& path) {
    const int fd = ::open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd >= 0) {
        remove_dir_fd(fd);
        ::rmdir(path.c_str());
    } else if (errno == ENOTDIR || errno == ELOOP) {
        ::unlink(path.c_str());
    }
}

void end_group(int pid) {
    if (pid <= 0) return;
    ::killpg(pid, SIGKILL);
    // A child ended as it starts has no group of its own yet (become_child): it alone, and what it starts after is its parent's to end as it is left.
    ::kill(pid, SIGKILL);
}

void end_process(int pid) {
    if (pid > 0) ::kill(pid, SIGKILL);
}

void end_children() {
    for (std::vector<int> left = children(); !left.empty(); left = children()) {
        for (const int pid : left) ::kill(pid, SIGKILL);
        // Each reaped: what it left behind it is this process's from then on, and the next round's.
        for (const int pid : left)
            while (::waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {
            }
    }
}

ProgramEnded ended_of(std::uint32_t status) {
    ProgramEnded e;
    e.code = static_cast<int>(status);
    return e;
}

ProgramEnded run_program(const std::vector<std::string>& argv, const std::vector<std::string>& env, const std::string& dir, const std::string& in, const std::string& out, std::size_t most) {
    Fd file(::open(out.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600));
    if (!file) posix::refused("open " + out);
    Fd input(::open(in.empty() ? "/dev/null" : in.c_str(), O_RDONLY | O_CLOEXEC));
    if (!input) posix::refused("open " + (in.empty() ? std::string("/dev/null") : in));
    int ends[2];
    posix::make_pipe(ends, false);
    Fd reading(ends[0]), writing(ends[1]);
    std::vector<char*> args, vars;
    for (const std::string& a : argv) args.push_back(const_cast<char*>(a.c_str()));
    for (const std::string& v : env) vars.push_back(const_cast<char*>(v.c_str()));
    args.push_back(nullptr);
    vars.push_back(nullptr);
    const pid_t pid = ::fork();
    if (pid < 0) posix::refused("fork");
    if (pid == 0) {
        ::dup2(input.get(), 0);
        ::dup2(writing.get(), 1);
        if (::chdir(dir.c_str()) != 0) {
            std::fprintf(stderr, "could not start %s in %s: %s\n", args[0], dir.c_str(), std::strerror(errno));
            ::_exit(127);
        }
        ::execve(args[0], args.data(), vars.data());
        std::fprintf(stderr, "could not start %s: %s\n", args[0], std::strerror(errno));
        ::_exit(127);
    }
    writing = Fd();
    input = Fd();
    nonblocking(reading.get());
    ProgramEnded ended;
    std::size_t said = 0;
    char buf[65536];
    // What it has written so far, kept to `most`; false once its stdout has ended.
    const auto take = [&]() {
        for (;;) {
            const ssize_t n = ::read(reading.get(), buf, sizeof buf);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK);
            const std::size_t room = most > said ? most - said : 0;
            if (!ended.overflow) write_all(file.get(), buf, std::min(room, static_cast<std::size_t>(n)));
            said += static_cast<std::size_t>(n);
            if (said > most && !ended.overflow) {
                ended.overflow = true;
                ::kill(pid, SIGKILL);
            }
        }
    };
    int status = 0;
    bool open = true, exited = false;
    while (open && !exited) {
        pollfd p{reading.get(), POLLIN, 0};
        ::poll(&p, 1, 100);
        open = take();
        const pid_t w = ::waitpid(pid, &status, WNOHANG);
        exited = w == pid || (w < 0 && errno != EINTR);
    }
    // It exited: what it wrote before it did, and no more, since a process it left may hold its stdout open. Or its stdout ended first, and it is waited for.
    if (open) take();
    if (!exited)
        while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        }
    ended.code = WIFEXITED(status) ? WEXITSTATUS(status) : 0;
    ended.signal = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
    return ended;
}

int ending_asked() {
    if (asked_ends[0] < 0) {
        posix::make_pipe(asked_ends, true);
        struct sigaction sa{};
        sa.sa_handler = on_asked;
        sa.sa_flags = SA_RESTART;
        sigemptyset(&sa.sa_mask);
        for (const int sig : {SIGTERM, SIGINT}) ::sigaction(sig, &sa, nullptr);
    }
    return asked_ends[0];
}

int children_ending() {
    if (pipe_ends[0] < 0) {
        posix::make_pipe(pipe_ends, true);
        struct sigaction sa{};
        sa.sa_handler = on_child;
        sa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
        sigemptyset(&sa.sa_mask);
        ::sigaction(SIGCHLD, &sa, nullptr);
    }
    return pipe_ends[0];
}

void drain(int fd) {
    char buf[256];
    while (::read(fd, buf, sizeof buf) > 0) {
    }
}

void exit_now(int code) { ::_exit(code); }

void stdout_to_stderr() { ::dup2(2, 1); }

std::size_t space_of(const std::string& folder) {
    struct statvfs s{};
    if (::statvfs(folder.c_str(), &s) != 0) return 0;
    return static_cast<std::size_t>(s.f_blocks) * s.f_frsize;
}

void make_folder(const std::string& path) {
    if (::mkdir(path.c_str(), 0700) != 0 && errno != EEXIST) posix::refused("mkdir " + path);
}

void work_in(const std::string& folder) {
    if (::chdir(folder.c_str()) != 0) posix::refused("chdir " + folder);
}

void write_whole(const std::string& path, const std::string& temp, std::span<const std::uint8_t> bytes) {
    Fd f(::open(temp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600));
    if (!f) posix::refused("open " + temp);
    if (!write_all(f.get(), bytes.data(), bytes.size())) {
        ::unlink(temp.c_str());
        posix::refused("write " + temp);
    }
    f = Fd();
    if (::rename(temp.c_str(), path.c_str()) != 0) {
        ::unlink(temp.c_str());
        posix::refused("rename " + path);
    }
}

Named open_file(const std::string& path, Fd& into, std::size_t& size) {
    Fd f(::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK));
    if (!f) {
        if (errno == ENOENT) return Named::nothing;
        if (errno == ELOOP) return Named::other;
        posix::refused("open " + path);
    }
    struct stat s{};
    if (::fstat(f.get(), &s) != 0) posix::refused("fstat " + path);
    if (!S_ISREG(s.st_mode)) return Named::other;
    size = static_cast<std::size_t>(s.st_size);
    into = std::move(f);
    return Named::file;
}

long read_at(int fd, void* into, std::size_t n, std::size_t at) {
    for (;;) {
        const ssize_t got = ::pread(fd, into, std::min<std::size_t>(n, 1u << 30), static_cast<off_t>(at));
        if (got < 0 && errno == EINTR) continue;
        return static_cast<long>(got);
    }
}

void copy_whole(const std::string& path, const std::string& temp, int from, std::size_t size) {
    Fd f(::open(temp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600));
    if (!f) posix::refused("open " + temp);
    std::vector<std::uint8_t> piece(std::min<std::size_t>(size, std::size_t(1) << 20));
    for (std::size_t at = 0; at < size;) {
        const ssize_t n = ::pread(from, piece.data(), std::min(piece.size(), size - at), static_cast<off_t>(at));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0 || !write_all(f.get(), piece.data(), static_cast<std::size_t>(n))) {
            const int why = errno;
            ::unlink(temp.c_str());
            if (n == 0) throw Failed("copy to " + path + ": the file changed as it was read");
            errno = why;
            posix::refused(n < 0 ? "read for " + path : "write " + temp);
        }
        at += static_cast<std::size_t>(n);
    }
    f = Fd();
    if (::rename(temp.c_str(), path.c_str()) != 0) {
        ::unlink(temp.c_str());
        posix::refused("rename " + path);
    }
}

Mapped& Mapped::operator=(Mapped&& other) noexcept {
    if (this != &other) {
        if (data_ && size_) ::munmap(const_cast<std::uint8_t*>(data_), size_);
        data_ = other.data_;
        size_ = other.size_;
        other.data_ = nullptr;
        other.size_ = 0;
    }
    return *this;
}

Mapped::~Mapped() {
    if (data_ && size_) ::munmap(const_cast<std::uint8_t*>(data_), size_);
}

bool map(const std::string& path, Mapped& into) {
    Fd f(::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW));
    if (!f) {
        if (errno == ENOENT) return false;
        posix::refused("open " + path);
    }
    struct stat s{};
    if (::fstat(f.get(), &s) != 0) posix::refused("fstat " + path);
    if (!S_ISREG(s.st_mode)) return false;
    if (s.st_size == 0) {
        into = Mapped();
        return true;
    }
    void* at = ::mmap(nullptr, static_cast<std::size_t>(s.st_size), PROT_READ, MAP_PRIVATE, f.get(), 0);
    if (at == MAP_FAILED) posix::refused("mmap " + path);
    into = Mapped(static_cast<const std::uint8_t*>(at), static_cast<std::size_t>(s.st_size));
    return true;
}

bool touch(const std::string& path) { return ::utimensat(AT_FDCWD, path.c_str(), nullptr, AT_SYMLINK_NOFOLLOW) == 0; }

std::vector<Entry> entries(const std::string& folder) {
    std::vector<Entry> out;
    DIR* d = ::opendir(folder.c_str());
    if (!d) return out;
    while (dirent* e = ::readdir(d)) {
        if (e->d_name[0] == '.' && (e->d_name[1] == 0 || (e->d_name[1] == '.' && e->d_name[2] == 0))) continue;
        struct stat s{};
        if (::fstatat(::dirfd(d), e->d_name, &s, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(s.st_mode)) continue;
        out.push_back({e->d_name, static_cast<std::size_t>(s.st_size), posix::mtime_ms(s)});
    }
    ::closedir(d);
    return out;
}

std::vector<std::string> names(const std::string& folder) {
    std::vector<std::string> out;
    DIR* d = ::opendir(folder.c_str());
    if (!d) return out;
    while (dirent* e = ::readdir(d))
        if (std::strcmp(e->d_name, ".") != 0 && std::strcmp(e->d_name, "..") != 0) out.push_back(e->d_name);
    ::closedir(d);
    return out;
}

std::int64_t now_ms() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }

std::tm local_time(std::int64_t seconds) {
    const std::time_t at = static_cast<std::time_t>(seconds);
    std::tm t{};
    ::localtime_r(&at, &t);
    return t;
}

}  // namespace cadeng::platform
