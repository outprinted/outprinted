// The system's calls behind one header: everything of the engine that asks
// the system for something asks it here, and each system's answers are in a
// folder of their own (linux/, macos/, windows/; posix/ holds what Linux
// and macOS answer alike). Nothing outside platform/ includes a system's
// header but the tests' own jobs and helper (testing/), which ask the system
// themselves to check what the engine asked of it (src/layers.test.ts), so a
// new system is files added beside linux/, and none of the engine's changed.
#pragma once

#include <cstddef>
#include <cstdint>
#include <ctime>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace cadeng::platform {

/// What the system refused, in its words.
struct Failed : std::runtime_error {
    using std::runtime_error::runtime_error;
};

/// A descriptor, closed with its owner.
class Fd {
public:
    Fd() = default;
    explicit Fd(int fd) : fd_(fd) {}
    Fd(const Fd&) = delete;
    Fd& operator=(const Fd&) = delete;
    Fd(Fd&& other) noexcept : fd_(other.release()) {}
    Fd& operator=(Fd&& other) noexcept;
    ~Fd();
    int get() const { return fd_; }
    explicit operator bool() const { return fd_ >= 0; }
    int release() {
        const int fd = fd_;
        fd_ = -1;
        return fd;
    }

private:
    int fd_ = -1;
};

/// What every process of the engine sets first: a write to a peer that is gone fails, it does not end the process.
void start();

// Streams and messages.
/// Two connected ends of a stream, each closed in a program it starts.
std::pair<Fd, Fd> stream_pair();
/// Two ends that carry messages whole, each with a descriptor beside it where one is sent.
std::pair<Fd, Fd> message_pair();
void nonblocking(int fd);
/// What could be read now: bytes, 0 at the end, -1 where nothing is there yet.
long read_some(int fd, void* into, std::size_t most);
/// What could be written now: bytes, -1 where the other end is full; Failed where it is gone.
long write_some(int fd, const void* from, std::size_t n);
/// All of it, waiting as it must; false where the other end is gone.
bool write_all(int fd, const void* from, std::size_t n);
/// All of it, waiting as it must; false where the stream ended before it.
bool read_all(int fd, void* into, std::size_t n);
/// A message, with a descriptor beside it, or none (-1).
void send_message(int fd, std::string_view message, int attached = -1);
/// The next message whole, with the descriptor sent beside it; false at the end.
bool receive_message(int fd, std::string& message, Fd& attached);

// Waiting on descriptors.
struct Watched {
    int fd;
    bool write = false;
    bool readable = false;
    bool writable = false;
    bool closed = false;
};
/// Until one of them is ready, or `ms` have gone (-1: no limit).
void wait(std::vector<Watched>& fds, int ms);

// A socket at a path.
/// Listening there, in place of whatever socket a process before left at it.
Fd listen_at(const std::string& path);
/// What a client connects to, to reach what listens at `path`: the path itself where a socket is a file there; where the system's sockets for this are named pipes (Windows), the pipe's name, the file at the path marking it.
std::string address_of(const std::string& path);
/// A connection waiting on `listener`, or none.
Fd accept_from(int listener);
/// A lock at `path` this process holds for its life, made locked under another name first and moved there, so it is never seen unlocked while its process lives.
Fd hold_lock(const std::string& path);
/// Whether a process that lives holds the lock at `path`; false where there is none.
bool locked(const std::string& path);
/// When a file or folder was last changed, ms since the epoch; 0 where there is none.
std::int64_t changed_at(const std::string& path);
void remove(const std::string& path);

// Processes.
/// How many threads this process runs: on Windows those it started, not the system's own pool's, which loads its libraries. Throws Failed where the system did not say: a count it did not make is no count.
int threads();
/// Whether this system forks a process (`fork_process`): where it does not (Windows), the zygote's children are processes started ahead (`Ahead`).
bool forks();
/// A fork: 0 in the child, the child's pid in the parent.
int fork_process();
/// What a child is held to: how nice it is to the rest of the machine (0 to 19; on Windows, whose classes below normal a machine busy at the normal priority runs almost none of, any child but an idle one runs at normal), whether it runs only when nothing else would (`idle`: work nobody waits on, the first the system takes memory back from), the largest file it may write, bytes, where the system holds one (Linux and macOS: a write past it fails, or ends it by SIGXFSZ; none: no limit), and the most of the processor's time it may have, s (`processor`: each of its processes, its threads together; on Windows its job's processes together), past which the system ends it, said as SIGXCPU and leaving no core (on macOS and Windows, where the system may not, the engine a second on: `group_processor_ms`; none: no limit): work nobody waits on is held to the time it was given, not the clock's, which a busy machine gives it none of.
struct Limits {
    int nice = 0;
    bool idle = false;
    std::size_t files = 0;
    int processor = 0;
};
/// The processor's time a child's process group has had, ms, where the system may let it run past its Limits `processor`, so the engine ends it itself a second past that, as Linux's kernel does: macOS, which sends no SIGKILL at the hard limit, lets a process that takes SIGXCPU run on, and never sends it to one whose threads read their own processor's clock often enough; Windows, whose job time counts user mode's alone, lets one that spends its time in the kernel run on (its job's processes' time in both since it was given its job). -1 where the system ends it itself: Linux (SIGKILL a second past it).
std::int64_t group_processor_ms(int pid);
/// This process's address space held to `bytes`, and so that of whatever it starts after; left as it was where the system will not set it.
void hold_memory(std::size_t bytes);
/// In a forked child, first: a process group of its own, its limits, and its end with its parent's.
void become_child(const Limits& limits);
/// Every descriptor of this process closed but its three streams and `kept`: a forked child holds nothing of its parent's it is not handed.
void close_all_but(int kept);
/// This process in a process group of its own: one that ends its parent's group (`end_group`) does not end it.
void own_group();
/// The calling thread run only when nothing else of the machine would, from now on, as an idle child is: a pool's work nobody asked for.
void idle_priority();
/// The processor's time the thread that made it has had, ms, read from any thread of this process while that one runs: what a pool's work nobody asked for is held to (engine.cpp), not the clock's.
class ThreadTime {
public:
    /// The calling thread's.
    ThreadTime();
    ~ThreadTime();
    ThreadTime(const ThreadTime&) = delete;
    ThreadTime& operator=(const ThreadTime&) = delete;
    std::int64_t ms() const;

private:
    std::uintptr_t of_ = 0;
};
/**
 * Children started ahead of their jobs, where the system cannot fork
 * (Windows): processes of this program, started with this process's own
 * arguments and `--ahead <channel>`, each inside a Job Object (its memory
 * held as this process's is, its processes ended with it), which run warm
 * initializers and then wait on their channel for the one job each runs
 * (`job_ahead`), and end with it. `size` are kept waiting; one given a job
 * is replaced. A job is given to one with its limits set, the stream it
 * answers on handed in and the core's message, which it reads back. What
 * happens is said on `fd()` as messages (`receive_message`):
 * `{"forked":<job>,"pid":<pid>}` as a job is given,
 * `{"ended":<job>,"code":<code>,"signal":<signal>}` once its process ended,
 * what it started ended with it. With this process gone, they all end.
 * Where the system forks, nothing makes one.
 */
class Ahead {
public:
    explicit Ahead(int size);
    ~Ahead();
    Ahead(const Ahead&) = delete;
    Ahead& operator=(const Ahead&) = delete;
    int fd() const;
    void start(std::uint64_t job, const std::string& message, Fd channel, const Limits& limits);
    /// Its process, and what it started, ended.
    void end(std::uint64_t job);
    /// Its processes stopped where they are, or let go on (`paused` false).
    void pause(std::uint64_t job, bool paused);
    struct State;

private:
    State* state_;
};
/// In a process started ahead (`--ahead <channel>`): the job it is given, the core's message and the stream it answers on, once given; false where the engine went first.
bool job_ahead(const std::string& channel, std::string& message, Fd& stream);
/// In a child, before its work: what it says on stderr written to `path`, its stdin and stdout nothing.
void say_to(const std::string& path);
/// A file's size, bytes; 0 where there is none.
std::size_t size_of(const std::string& path);
/// What a folder and everything in it take, bytes: each file its size or the blocks it holds, whichever is more, a link its own and not what it names; past `most` entries, SIZE_MAX, which no folder a run writes needs.
std::size_t taken(const std::string& folder, std::size_t most);
/// A folder and everything in it removed.
void remove_tree(const std::string& path);
/// A child's process group ended: the child and whatever it started.
void end_group(int pid);
/// This process the parent of what its descendants leave behind them, their own parent ending first, rather than the machine's first process: a process that left its group or its session is still its to end (`end_children`).
void adopt_orphans();
/// This process's children now, those it adopted among them.
std::vector<int> children();
/// A process ended at once.
void end_process(int pid);
/// Every child of this process ended and reaped, and what each left to it after, until none is left: what the zygote holds as it ends.
void end_children();
/// How a program run to its end ended (`run_program`): its exit code or the signal that ended it, and whether it was ended for saying more than it may on stdout.
struct ProgramEnded {
    int code = 0;
    int signal = 0;
    bool overflow = false;
};
/// A program run to its end as this process's child, in `dir`, with `argv` (its path first) and the whole environment `env` (`NAME=value` each): its stdin the file `in`, nothing where `in` is empty, its stderr this process's, its stdout written to the file `out`, at most `most` bytes, past which it is ended. One that cannot start says why on stderr and ends with 127.
ProgramEnded run_program(const std::vector<std::string>& argv, const std::vector<std::string>& env, const std::string& dir, const std::string& in, const std::string& out, std::size_t most);
/// How a process ended, from the status a program other than the engine read as it waited for it (engine.hpp `zygote`): on Windows the process's exit code, an exception's said as the signal POSIX would name, as a child of the engine's own is; elsewhere, where that program says the signal apart, the exit code as it is.
ProgramEnded ended_of(std::uint32_t status);
/// A child's group stopped where it is, every thread of it at once, and later let go on (`resume_group`): it keeps its memory and where it was in its work.
void pause_group(int pid);
void resume_group(int pid);
/// How a child ended: its exit code, or the signal that ended it (0 for none).
struct Ended {
    int pid = 0;
    int code = 0;
    int signal = 0;
};
/// A child that has ended, its group ended with it while it was not yet reaped (so the group's number is still its), then reaped; false where none has.
bool reap(Ended& ended);
/// A descriptor that becomes readable when a child of this process ends; empty it (`drain`), then `reap`.
int children_ending();
/// A descriptor that becomes readable when this process is asked to end (SIGTERM, as a service manager stops it; SIGINT), which it then does in its own time. Its children, forked after, are asked nothing of this: a program they start has the signals' own ends.
int ending_asked();
void drain(int fd);
std::string signal_name(int signal);
[[noreturn]] void exit_now(int code);
/// This process's stdout from now on is its stderr: what a library prints is not taken for an answer.
void stdout_to_stderr();

// The machine.
/// The cores this process may run on: on Linux those its affinity names (taskset, a container's cpuset), as Node's availableParallelism counts them.
int cores();
std::size_t memory_total();
/// What the machine could give a process now, bytes.
std::size_t memory_free();
/// Where the system says what its power supplies are doing: a folder of one folder each.
std::string power_supplies();
/// Whether the machine runs on its battery, as its folder of power supplies `power` says: none of them on mains and a battery discharging. False where it says nothing.
bool on_battery(const std::string& power);
/// The size of the filesystem a folder is on, bytes: a container's shared memory may be a few tens of MB.
std::size_t space_of(const std::string& folder);
/// This user's folder for the engine, made where it is not, closed to others, and refused where another made it: on Linux in the machine's shared memory (/dev/shm) where it holds a gigabyte, and in the temporary folder (/tmp) otherwise — a container's shared memory is 64 MB; on macOS in this user's temporary folder ($TMPDIR).
std::string engine_folder();
/// A name no other process of the machine has drawn: 16 hex digits of the kernel's randomness (not the processor's: this one's RDSEED gave zeros).
std::string unique_name();
/// The install this program is of, its binary `<install>/prefix/bin/<name>`: its prefix and the toolchain it runs on.
std::string installed_at();

// Files.
void make_folder(const std::string& path);
/// This process's working folder from now on, and that of whatever it starts after.
void work_in(const std::string& folder);
/// `bytes` written to `temp`, then moved to `path`: there whole, or not at all.
void write_whole(const std::string& path, const std::string& temp, std::span<const std::uint8_t> bytes);
/// What a name is, a link at it not followed.
enum class Named { file, nothing, other };
/// The file at `path` opened to be read, into `into`, its size in `size`, where it is one: a link at its name is not followed, and nothing but a file is opened as one is read, since a pipe would wait there for a writer. What `path` names.
Named open_file(const std::string& path, Fd& into, std::size_t& size);
/// Up to `n` bytes of the file `fd` from offset `at`: bytes read, 0 at EOF, -1 on error.
long read_at(int fd, void* into, std::size_t n, std::size_t at);
/// The first `size` bytes of the file `from` written to `temp`, then moved to `path`, as `write_whole` writes: refused where it has fewer, changed as it was read. Read, not mapped: a file another process may cut short under a map is a signal to whoever reads it.
void copy_whole(const std::string& path, const std::string& temp, int from, std::size_t size);
/// A file mapped to be read, unmapped with its owner.
class Mapped {
public:
    Mapped() = default;
    Mapped(const std::uint8_t* data, std::size_t size) : data_(data), size_(size) {}
    Mapped(const Mapped&) = delete;
    Mapped& operator=(const Mapped&) = delete;
    Mapped(Mapped&& other) noexcept : data_(other.data_), size_(other.size_) { other.data_ = nullptr, other.size_ = 0; }
    Mapped& operator=(Mapped&& other) noexcept;
    ~Mapped();
    std::span<const std::uint8_t> bytes() const { return {data_, size_}; }

private:
    const std::uint8_t* data_ = nullptr;
    std::size_t size_ = 0;
};
/// The file at `path` mapped; false where there is none.
bool map(const std::string& path, Mapped& into);
/// Its time set to now; false where there is no such file.
bool touch(const std::string& path);
struct Entry {
    std::string name;
    std::size_t size = 0;
    /// When it was last named (written or touched), ms since the epoch.
    std::int64_t named = 0;
};
std::vector<Entry> entries(const std::string& folder);
/// The names of everything in a folder, of whatever kind.
std::vector<std::string> names(const std::string& folder);
/// The time now, ms since the epoch, as a file's is.
std::int64_t now_ms();
/// A time, seconds since the epoch, as this machine's time zone says it.
std::tm local_time(std::int64_t seconds);

}  // namespace cadeng::platform
