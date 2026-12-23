// Windows descriptors, overlapped/threaded pipe I/O, event-based wait, and
// named-pipe listeners (platform.hpp). Descriptors are integer indices into an
// internal table (0-2 map to standard handles).
#include "platform/windows/win.hpp"

#include <winternl.h>
#include <bcrypt.h>
#include <fcntl.h>
#include <io.h>
#include <sddl.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <thread>

namespace cadeng::platform {

namespace win {

std::wstring wide(std::string_view s) {
    if (s.empty()) return {};
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(static_cast<std::size_t>(n), L'\0');
    ::MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

std::string narrow(std::wstring_view w) {
    if (w.empty()) return {};
    const int n = ::WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    std::string s(static_cast<std::size_t>(n), '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), n, nullptr, nullptr);
    return s;
}

std::wstring native(const std::string& path) {
    std::wstring w = wide(path);
    std::replace(w.begin(), w.end(), L'/', L'\\');
    return w;
}

std::string slashed(std::wstring_view w) {
    std::string s = narrow(w);
    std::replace(s.begin(), s.end(), '\\', '/');
    return s;
}

std::string words_of(DWORD error) {
    char* text = nullptr;
    const DWORD n = ::FormatMessageA(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, error, 0, reinterpret_cast<char*>(&text), 0, nullptr);
    std::string said = n ? std::string(text, n) : "error";
    if (text) ::LocalFree(text);
    while (!said.empty() && (said.back() == '\n' || said.back() == '\r' || said.back() == ' ' || said.back() == '.')) said.pop_back();
    return said + " (" + std::to_string(error) + ")";
}

[[noreturn]] void refused(const std::string& what, DWORD error) { throw Failed(what + ": " + words_of(error)); }

std::int64_t ms_of(const FILETIME& t) {
    const std::uint64_t ticks = (static_cast<std::uint64_t>(t.dwHighDateTime) << 32) | t.dwLowDateTime;
    // 100 ns since 1601, to ms since 1970.
    return static_cast<std::int64_t>(ticks / 10000) - 11644473600000LL;
}

std::string program_path() {
    std::wstring w(MAX_PATH, L'\0');
    for (;;) {
        const DWORD n = ::GetModuleFileNameW(nullptr, w.data(), static_cast<DWORD>(w.size()));
        if (n < w.size()) {
            w.resize(n);
            break;
        }
        w.resize(w.size() * 2);
    }
    return slashed(w);
}

}  // namespace win

namespace {

using win::Kind;
using win::Owned;

/// Whether a handle was opened for overlapped I/O (neither synchronous file mode set).
bool overlapped(HANDLE h) {
    struct ModeInformation {
        ULONG mode;
    } info{};
    IO_STATUS_BLOCK io{};
    using Query = NTSTATUS(NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
    static const auto query = win::ntdll<Query>("NtQueryInformationFile");
    constexpr ULONG FILE_MODE_INFORMATION = 16, SYNCHRONOUS = 0x10 | 0x20;
    if (!query || query(h, &io, &info, sizeof info, FILE_MODE_INFORMATION) < 0) return false;
    return !(info.mode & SYNCHRONOUS);
}

/// Shared state between a `Kind::threaded` descriptor and its detached reader thread,
/// so destroying `Desc` after `CancelSynchronousIo` cannot cause a use-after-free.
struct ThreadedReader {
    std::mutex lock;
    std::string queued;
    bool eof = false;
    bool closed = false;
    HANDLE handle = nullptr;
    bool owns_handle = false;
    HANDLE event = nullptr;

    ~ThreadedReader() {
        if (owns_handle && handle && handle != INVALID_HANDLE_VALUE) ::CloseHandle(handle);
        if (event) ::CloseHandle(event);
    }
};

struct Desc {
    Kind kind = Kind::stream;
    HANDLE h = nullptr;
    bool owns_handle = true;
    bool nonblocking = false;
    std::mutex reading_lock, writing_lock;
    // Overlapped reads.
    OVERLAPPED rov{};
    bool rpending = false;
    std::vector<char> rbuf = std::vector<char>(1 << 16);
    std::size_t at = 0, have = 0;
    bool eof = false;
    // Overlapped writes.
    OVERLAPPED wov{};
    bool wpending = false;
    std::vector<char> wbuf;
    bool broken = false;
    // Synchronous handle reader thread.
    std::thread reader;
    std::shared_ptr<ThreadedReader> threaded;
    // Named-pipe listener state.
    std::wstring name;
    bool connected = false;

    ~Desc();
};

Desc::~Desc() {
    if (h && (rpending || wpending || (kind == Kind::listener && !connected))) {
        ::CancelIoEx(h, nullptr);
        DWORD n = 0;
        if (rpending) ::GetOverlappedResult(h, &rov, &n, TRUE);
        if (wpending) ::GetOverlappedResult(h, &wov, &n, TRUE);
    }
    if (kind == Kind::threaded) {
        if (threaded) {
            const std::lock_guard<std::mutex> hold(threaded->lock);
            threaded->closed = true;
        } else if (h && owns_handle) {
            ::CloseHandle(h);
        }
        if (reader.joinable()) {
            ::CancelSynchronousIo(reader.native_handle());
            reader.detach();
        }
        if (wov.hEvent) ::CloseHandle(wov.hEvent);
        return;  // `threaded` closes its event and owned handle once both Desc and reader exit.
    }
    if (h && owns_handle) ::CloseHandle(h);
    if (rov.hEvent) ::CloseHandle(rov.hEvent);
    if (wov.hEvent) ::CloseHandle(wov.hEvent);
}

std::mutex table_lock;
std::vector<std::shared_ptr<Desc>> table;

std::shared_ptr<Desc> standard(int fd);

std::shared_ptr<Desc> get(int fd) {
    {
        const std::lock_guard<std::mutex> hold(table_lock);
        if (fd >= 0 && static_cast<std::size_t>(fd) < table.size() && table[static_cast<std::size_t>(fd)]) return table[static_cast<std::size_t>(fd)];
    }
    if (fd >= 0 && fd <= 2) return standard(fd);
    throw Failed("no descriptor " + std::to_string(fd));
}

int added(std::shared_ptr<Desc> d) {
    if (d->kind == Kind::threaded) {
        if (!d->threaded) {
            d->threaded = std::make_shared<ThreadedReader>();
            d->threaded->handle = d->h;
            d->threaded->owns_handle = d->owns_handle;
            d->threaded->event = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        }
    } else if (!d->rov.hEvent) {
        d->rov.hEvent = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    if (!d->wov.hEvent) d->wov.hEvent = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const std::lock_guard<std::mutex> hold(table_lock);
    if (table.size() < 3) table.resize(3);
    for (std::size_t k = 3; k < table.size(); ++k)
        if (!table[k]) {
            table[k] = std::move(d);
            return static_cast<int>(k);
        }
    table.push_back(std::move(d));
    return static_cast<int>(table.size() - 1);
}

void start_reader(Desc& d) {
    if (!d.threaded || d.reader.joinable()) return;
    auto state = d.threaded;
    {
        const std::lock_guard<std::mutex> hold(state->lock);
        if (state->eof || state->closed) return;
    }
    d.reader = std::thread([state = std::move(state)] {
        std::vector<char> buf(1 << 16);
        for (;;) {
            {
                const std::lock_guard<std::mutex> hold(state->lock);
                if (state->closed) return;
            }
            DWORD n = 0;
            const BOOL ok = ::ReadFile(state->handle, buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr);
            const std::lock_guard<std::mutex> hold(state->lock);
            if (state->closed || !ok || n == 0) {
                state->eof = true;
                ::SetEvent(state->event);
                return;
            }
            state->queued.append(buf.data(), n);
            ::SetEvent(state->event);
        }
    });
}

std::shared_ptr<Desc> standard(int fd) {
    const std::lock_guard<std::mutex> hold(table_lock);
    if (table.size() < 3) table.resize(3);
    if (!table[static_cast<std::size_t>(fd)]) {
        auto d = std::make_shared<Desc>();
        d->h = ::GetStdHandle(fd == 0 ? STD_INPUT_HANDLE : fd == 1 ? STD_OUTPUT_HANDLE : STD_ERROR_HANDLE);
        d->owns_handle = false;
        d->kind = d->h && overlapped(d->h) ? Kind::stream : Kind::threaded;
        if (d->kind == Kind::threaded) {
            d->threaded = std::make_shared<ThreadedReader>();
            d->threaded->handle = d->h;
            d->threaded->owns_handle = false;
            d->threaded->event = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        } else {
            d->rov.hEvent = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        }
        d->wov.hEvent = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        table[static_cast<std::size_t>(fd)] = std::move(d);
    }
    return table[static_cast<std::size_t>(fd)];
}

bool gone(DWORD e) { return e == ERROR_BROKEN_PIPE || e == ERROR_NO_DATA || e == ERROR_PIPE_NOT_CONNECTED || e == ERROR_HANDLE_EOF || e == ERROR_OPERATION_ABORTED; }

bool read_finished(Desc& d, bool wait) {
    DWORD n = 0;
    if (::GetOverlappedResult(d.h, &d.rov, &n, wait ? TRUE : FALSE)) {
        d.rpending = false;
        d.at = 0;
        d.have = n;
        return true;
    }
    const DWORD e = ::GetLastError();
    if (e == ERROR_IO_INCOMPLETE) return false;
    d.rpending = false;
    if (gone(e) || e == ERROR_MORE_DATA) {
        d.eof = e != ERROR_MORE_DATA;
        return true;
    }
    win::refused("read");
}

void read_started(Desc& d) {
    if (d.rpending || d.eof || d.at < d.have) return;
    ::ResetEvent(d.rov.hEvent);
    DWORD n = 0;
    if (::ReadFile(d.h, d.rbuf.data(), static_cast<DWORD>(d.rbuf.size()), &n, &d.rov)) {
        d.rpending = true;
        read_finished(d, true);
        return;
    }
    const DWORD e = ::GetLastError();
    if (e == ERROR_IO_PENDING) {
        d.rpending = true;
        return;
    }
    if (gone(e)) {
        d.eof = true;
        return;
    }
    win::refused("read");
}

bool readable_now(Desc& d) {
    if (d.kind == Kind::threaded) {
        const std::lock_guard<std::mutex> hold(d.threaded->lock);
        return !d.threaded->queued.empty() || d.threaded->eof;
    }
    if (d.at < d.have || d.eof) return true;
    if (d.rpending) read_finished(d, false);
    return d.at < d.have || d.eof;
}

bool write_finished(Desc& d, bool wait) {
    if (!d.wpending) return true;
    DWORD n = 0;
    if (::GetOverlappedResult(d.h, &d.wov, &n, wait ? TRUE : FALSE)) {
        d.wpending = false;
        return true;
    }
    const DWORD e = ::GetLastError();
    if (e == ERROR_IO_INCOMPLETE) return false;
    d.wpending = false;
    if (gone(e)) {
        d.broken = true;
        throw Failed("write: the other end is gone");
    }
    win::refused("write");
}

std::string sid_text(PSID sid) {
    LPWSTR text = nullptr;
    if (!::ConvertSidToStringSidW(sid, &text)) return "?";
    std::string s = win::narrow(text);
    ::LocalFree(text);
    return s;
}

/// DACL restricting named-pipe access to the current user alone; fails closed if the SID or DACL cannot be built.
SECURITY_ATTRIBUTES* own_user_only() {
    static SECURITY_ATTRIBUTES attributes{};
    static std::string failure;
    static std::once_flag made;
    std::call_once(made, [] {
        HANDLE token = nullptr;
        std::string user;
        if (::OpenProcessToken(::GetCurrentProcess(), TOKEN_QUERY, &token)) {
            DWORD needed = 0;
            ::GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
            std::vector<char> buf(needed > 256 ? needed : 256);
            DWORD n = 0;
            if (::GetTokenInformation(token, TokenUser, buf.data(), static_cast<DWORD>(buf.size()), &n)) user = sid_text(reinterpret_cast<TOKEN_USER*>(buf.data())->User.Sid);
            ::CloseHandle(token);
        }
        PSECURITY_DESCRIPTOR sd = nullptr;
        if (!user.empty() && user != "?" && ::ConvertStringSecurityDescriptorToSecurityDescriptorW(win::wide("D:P(A;;GA;;;" + user + ")").c_str(), SDDL_REVISION_1, &sd, nullptr)) {
            attributes = {sizeof attributes, sd, FALSE};
        } else {
            failure = "could not build current-user-only pipe DACL";
        }
    });
    if (!failure.empty()) throw Failed(failure);
    return &attributes;
}

bool connecting(Desc& d) {
    if (d.connected) return true;
    if (!d.h) {
        d.h = ::CreateNamedPipeW(d.name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, 1 << 16, 1 << 16,
                                 0, own_user_only());
        if (d.h == INVALID_HANDLE_VALUE) {
            d.h = nullptr;
            win::refused("CreateNamedPipe " + win::narrow(d.name));
        }
        d.rpending = false;
    }
    if (!d.rpending) {
        ::ResetEvent(d.rov.hEvent);
        if (::ConnectNamedPipe(d.h, &d.rov)) {
            d.connected = true;
            return true;
        }
        const DWORD e = ::GetLastError();
        if (e == ERROR_PIPE_CONNECTED) {
            d.connected = true;
            return true;
        }
        if (e != ERROR_IO_PENDING) win::refused("ConnectNamedPipe");
        d.rpending = true;
    }
    DWORD n = 0;
    if (::GetOverlappedResult(d.h, &d.rov, &n, FALSE)) {
        d.rpending = false;
        d.connected = true;
        return true;
    }
    const DWORD e = ::GetLastError();
    if (e == ERROR_IO_INCOMPLETE) return false;
    // A client came and went before accept; recreate the pipe instance.
    d.rpending = false;
    ::CloseHandle(d.h);
    d.h = nullptr;
    return false;
}

std::mutex sending;

const char* const LIBRARY_FOLDERS[] = {"toolchain/bin", "libraries/bin"};

}  // namespace

namespace win {

int of_handle(HANDLE h, Kind kind) {
    auto d = std::make_shared<Desc>();
    d->kind = kind;
    d->h = h;
    if (kind == Kind::stream && !overlapped(h)) d->kind = Kind::threaded;
    return added(std::move(d));
}

int event_fd(HANDLE event) {
    auto d = std::make_shared<Desc>();
    d->kind = Kind::event;
    d->h = event;
    return added(std::move(d));
}

PinnedHandle pin_handle(int fd) {
    auto d = get(fd);
    HANDLE h = d->h;
    return {std::move(d), h};
}

void forget(int fd) {
    std::shared_ptr<Desc> d;
    {
        const std::lock_guard<std::mutex> hold(table_lock);
        if (fd < 0 || static_cast<std::size_t>(fd) >= table.size()) return;
        d = std::move(table[static_cast<std::size_t>(fd)]);
    }
}

void reset_standard(int count) {
    const std::lock_guard<std::mutex> hold(table_lock);
    if (count == 1) {
        if (table.size() > 1) table[1].reset();
        return;
    }
    if (table.size() < static_cast<std::size_t>(count)) table.resize(static_cast<std::size_t>(count));
    for (int fd = 0; fd < count; ++fd) table[static_cast<std::size_t>(fd)].reset();
}

std::pair<Owned, Owned> pipe_ends() {
    static std::atomic<unsigned> made{0};
    std::string name;
    {
        std::uint64_t r = 0;
        ::BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(&r), sizeof r, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
        char text[64];
        std::snprintf(text, sizeof text, "\\\\.\\pipe\\cad-%lu-%u-%016llx", ::GetCurrentProcessId(), made++, static_cast<unsigned long long>(r));
        name = text;
    }
    const std::wstring w = wide(name);
    Owned server(::CreateNamedPipeW(w.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 1 << 16,
                                    1 << 16, 0, own_user_only()));
    if (!server) refused("CreateNamedPipe");
    Owned client(::CreateFileW(w.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr));
    if (!client) refused("CreateFile of a pipe");
    OVERLAPPED ov{};
    Owned event(::CreateEventW(nullptr, TRUE, FALSE, nullptr));
    ov.hEvent = event.h;
    if (!::ConnectNamedPipe(server.h, &ov)) {
        const DWORD e = ::GetLastError();
        DWORD n = 0;
        if (e == ERROR_IO_PENDING) ::GetOverlappedResult(server.h, &ov, &n, TRUE);
        else if (e != ERROR_PIPE_CONNECTED) refused("ConnectNamedPipe");
    }
    return {std::move(server), std::move(client)};
}

}  // namespace win

Fd& Fd::operator=(Fd&& other) noexcept {
    if (this != &other) {
        if (fd_ >= 0) win::forget(fd_);
        fd_ = other.release();
    }
    return *this;
}

Fd::~Fd() {
    if (fd_ >= 0) win::forget(fd_);
}

void start() {
    // Suppress Windows crash/missing-DLL modal dialogs so errors terminate cleanly.
    ::SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
    ::SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_USER_DIRS);
    const std::string install = installed_at();
    for (const char* folder : LIBRARY_FOLDERS) ::AddDllDirectory(win::native(install + "/" + folder).c_str());
    _setmode(0, _O_BINARY);
    _setmode(1, _O_BINARY);
    _setmode(2, _O_BINARY);
}

std::pair<Fd, Fd> stream_pair() {
    auto [a, b] = win::pipe_ends();
    const int x = win::of_handle(a.release(), Kind::stream), y = win::of_handle(b.release(), Kind::stream);
    return {Fd(x), Fd(y)};
}

std::pair<Fd, Fd> message_pair() { return stream_pair(); }

void nonblocking(int fd) { get(fd)->nonblocking = true; }

long read_some(int fd, void* into, std::size_t most) {
    auto d = get(fd);
    const std::lock_guard<std::mutex> hold(d->reading_lock);
    if (d->kind == Kind::threaded) {
        start_reader(*d);
        for (;;) {
            {
                const std::lock_guard<std::mutex> q(d->threaded->lock);
                if (!d->threaded->queued.empty()) {
                    const std::size_t n = std::min(most, d->threaded->queued.size());
                    std::memcpy(into, d->threaded->queued.data(), n);
                    d->threaded->queued.erase(0, n);
                    if (d->threaded->queued.empty() && !d->threaded->eof) ::ResetEvent(d->threaded->event);
                    return static_cast<long>(n);
                }
                if (d->threaded->eof) return 0;
                ::ResetEvent(d->threaded->event);
            }
            if (d->nonblocking) return -1;
            ::WaitForSingleObject(d->threaded->event, INFINITE);
        }
    }
    if (d->kind != Kind::stream) throw Failed("read of a descriptor that is no stream");
    for (;;) {
        if (d->at < d->have) {
            const std::size_t n = std::min(most, d->have - d->at);
            std::memcpy(into, d->rbuf.data() + d->at, n);
            d->at += n;
            return static_cast<long>(n);
        }
        if (d->eof) return 0;
        if (!d->rpending) {
            read_started(*d);
            continue;
        }
        if (!read_finished(*d, !d->nonblocking)) return -1;
    }
}

long write_some(int fd, const void* from, std::size_t n) {
    auto d = get(fd);
    const std::lock_guard<std::mutex> hold(d->writing_lock);
    if (d->broken) throw Failed("write: the other end is gone");
    if (d->kind == Kind::threaded || d->kind == Kind::file) {
        DWORD w = 0;
        if (!::WriteFile(d->h, from, static_cast<DWORD>(std::min<std::size_t>(n, 1u << 30)), &w, nullptr)) {
            if (gone(::GetLastError())) throw Failed("write: the other end is gone");
            win::refused("write");
        }
        return static_cast<long>(w);
    }
    if (d->wpending && !write_finished(*d, !d->nonblocking)) return -1;
    d->wbuf.assign(static_cast<const char*>(from), static_cast<const char*>(from) + std::min<std::size_t>(n, 1u << 30));
    ::ResetEvent(d->wov.hEvent);
    if (::WriteFile(d->h, d->wbuf.data(), static_cast<DWORD>(d->wbuf.size()), nullptr, &d->wov)) return static_cast<long>(d->wbuf.size());
    const DWORD e = ::GetLastError();
    if (e == ERROR_IO_PENDING) {
        d->wpending = true;
        return static_cast<long>(d->wbuf.size());
    }
    if (gone(e)) {
        d->broken = true;
        throw Failed("write: the other end is gone");
    }
    win::refused("write");
}

bool write_all(int fd, const void* from, std::size_t n) {
    const auto* at = static_cast<const std::uint8_t*>(from);
    try {
        auto d = get(fd);
        while (n) {
            const long w = write_some(fd, at, n);
            if (w < 0) {
                const std::lock_guard<std::mutex> hold(d->writing_lock);
                write_finished(*d, true);
                continue;
            }
            at += w;
            n -= static_cast<std::size_t>(w);
        }
        // Flush in-flight overlapped write so an exiting child loses nothing.
        if (d->kind == Kind::stream) {
            const std::lock_guard<std::mutex> hold(d->writing_lock);
            write_finished(*d, true);
        }
    } catch (const Failed&) {
        return false;
    }
    return true;
}

bool read_all(int fd, void* into, std::size_t n) {
    auto* at = static_cast<std::uint8_t*>(into);
    auto d = get(fd);
    while (n) {
        const long r = read_some(fd, at, n);
        if (r == 0) return false;
        if (r < 0) {
            if (d->kind == Kind::threaded) {
                ::WaitForSingleObject(d->threaded->event, INFINITE);
            } else {
                const std::lock_guard<std::mutex> hold(d->reading_lock);
                if (d->rpending) read_finished(*d, true);
            }
            continue;
        }
        at += r;
        n -= static_cast<std::size_t>(r);
    }
    return true;
}

void send_message(int fd, std::string_view message, int attached) {
    if (attached >= 0) throw Failed("a message carries no handle on Windows: a process's is duplicated into another");
    const std::lock_guard<std::mutex> lock(sending);
    std::string framed;
    const auto length = static_cast<std::uint32_t>(message.size());
    framed.append(reinterpret_cast<const char*>(&length), sizeof length).append(message);
    if (!write_all(fd, framed.data(), framed.size())) throw Failed("send: the other end is gone");
}

bool receive_message(int fd, std::string& message, Fd& attached) {
    std::uint32_t length = 0;
    if (!read_all(fd, &length, sizeof length)) return false;
    message.assign(length, '\0');
    attached = Fd();
    return read_all(fd, message.data(), length);
}

void wait(std::vector<Watched>& fds, int ms) {
    std::vector<std::shared_ptr<Desc>> descs;
    descs.reserve(fds.size());
    for (const Watched& w : fds) descs.push_back(get(w.fd));
    const auto ready = [&](std::size_t i) {
        Desc& d = *descs[i];
        bool readable = false, writable = false, closed = false;
        switch (d.kind) {
            case Kind::stream: {
                const std::lock_guard<std::mutex> r(d.reading_lock);
                read_started(d);
                readable = readable_now(d);
                closed = d.eof && d.at >= d.have;
                if (fds[i].write) {
                    const std::lock_guard<std::mutex> w(d.writing_lock);
                    try {
                        writable = write_finished(d, false);
                    } catch (const Failed&) {
                        writable = closed = true;
                    }
                }
                break;
            }
            case Kind::threaded: {
                const std::lock_guard<std::mutex> r(d.reading_lock);
                start_reader(d);
                const std::lock_guard<std::mutex> q(d.threaded->lock);
                readable = !d.threaded->queued.empty() || d.threaded->eof;
                closed = d.threaded->eof;
                writable = fds[i].write;
                break;
            }
            case Kind::listener: readable = connecting(d); break;
            case Kind::event: readable = ::WaitForSingleObject(d.h, 0) == WAIT_OBJECT_0; break;
            case Kind::file: readable = writable = true; break;
        }
        fds[i].readable = readable;
        fds[i].writable = writable;
        fds[i].closed = closed;
        return readable || (fds[i].write && writable);
    };
    const auto deadline = ms < 0 ? std::chrono::steady_clock::time_point::max() : std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
    for (;;) {
        bool any = false;
        for (std::size_t i = 0; i < fds.size(); ++i) any = ready(i) || any;
        if (any) return;
        std::vector<HANDLE> events;
        for (std::size_t i = 0; i < descs.size(); ++i) {
            Desc& d = *descs[i];
            if (d.kind == Kind::event) events.push_back(d.h);
            else if (d.kind == Kind::threaded) events.push_back(d.threaded->event);
            else if (d.kind != Kind::file) events.push_back(d.rov.hEvent);
            if (fds[i].write && d.kind == Kind::stream && d.wpending) events.push_back(d.wov.hEvent);
        }
        long left = INFINITE;
        if (ms >= 0) {
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline) return;
            left = static_cast<long>(std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count()) + 1;
        }
        if (events.size() <= MAXIMUM_WAIT_OBJECTS) {
            ::WaitForMultipleObjects(static_cast<DWORD>(events.size()), events.data(), FALSE, static_cast<DWORD>(left));
        } else {
            for (std::size_t from = 0; from < events.size(); from += MAXIMUM_WAIT_OBJECTS)
                if (::WaitForMultipleObjects(static_cast<DWORD>(std::min<std::size_t>(MAXIMUM_WAIT_OBJECTS, events.size() - from)), events.data() + from, FALSE, from ? 0 : std::min<long>(left, 10)) !=
                    WAIT_TIMEOUT)
                    break;
        }
        if (ms == 0) {
            for (std::size_t i = 0; i < fds.size(); ++i) ready(i);
            return;
        }
    }
}

std::string address_of(const std::string& path) {
    const std::string file = path.substr(path.rfind('/') + 1);
    return "\\\\.\\pipe\\cad-engine-" + file.substr(0, file.rfind('.'));
}

Fd listen_at(const std::string& path) {
    auto d = std::make_shared<Desc>();
    d->kind = Kind::listener;
    d->name = win::wide(address_of(path));
    d->rov.hEvent = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
    connecting(*d);
    // Marker file at `path` lets stale-engine sweep find orphaned sockets.
    Owned marker(::CreateFileW(win::native(path).c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, CREATE_ALWAYS, 0, nullptr));
    if (!marker) win::refused("create " + path);
    return Fd(added(std::move(d)));
}

Fd accept_from(int listener) {
    auto d = get(listener);
    if (d->kind != Kind::listener || !connecting(*d)) return Fd();
    HANDLE client = d->h;
    d->h = nullptr;
    d->connected = false;
    d->rpending = false;
    const int fd = win::of_handle(client, Kind::stream);
    get(fd)->nonblocking = true;
    return Fd(fd);
}

void drain(int fd) {
    auto d = get(fd);
    if (d->kind == Kind::event) {
        ::ResetEvent(d->h);
        return;
    }
    char buf[256];
    const bool was = d->nonblocking;
    d->nonblocking = true;
    try {
        while (read_some(fd, buf, sizeof buf) > 0) {
        }
    } catch (const Failed&) {
    }
    d->nonblocking = was;
}

}  // namespace cadeng::platform
