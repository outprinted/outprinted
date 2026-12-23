// Internal Windows platform helpers shared across platform/windows/*.cpp.
#pragma once

#include "platform/platform.hpp"

#define NOMINMAX
// Windows 10 APIs (Job-Object process creation attributes).
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace cadeng::platform::win {

/// Exit code used when the engine terminates a process/job, mapped to SIGKILL.
inline constexpr DWORD ENDED = 0xE0DE0009;

/// RAII wrapper for a Win32 HANDLE.
struct Owned {
    HANDLE h = nullptr;
    Owned() = default;
    explicit Owned(HANDLE handle) : h(handle == INVALID_HANDLE_VALUE ? nullptr : handle) {}
    Owned(const Owned&) = delete;
    Owned& operator=(const Owned&) = delete;
    Owned(Owned&& o) noexcept : h(o.h) { o.h = nullptr; }
    Owned& operator=(Owned&& o) noexcept {
        if (this != &o) {
            if (h) ::CloseHandle(h);
            h = o.h;
            o.h = nullptr;
        }
        return *this;
    }
    ~Owned() {
        if (h) ::CloseHandle(h);
    }
    HANDLE release() {
        HANDLE r = h;
        h = nullptr;
        return r;
    }
    explicit operator bool() const { return h != nullptr; }
};

/// Holds a descriptor table entry alive while callers operate on its Win32 HANDLE.
struct PinnedHandle {
    std::shared_ptr<void> pin;
    HANDLE h = nullptr;
};

enum class Kind { stream, threaded, listener, event, file };

/// Resolves an undocumented ntdll entry point by name.
template <typename F>
F ntdll(const char* name) {
    return reinterpret_cast<F>(reinterpret_cast<void*>(::GetProcAddress(::GetModuleHandleW(L"ntdll.dll"), name)));
}

// String, path, time, and error helpers (platform.cpp).
std::wstring wide(std::string_view s);
std::string narrow(std::wstring_view w);
std::wstring native(const std::string& path);
std::string slashed(std::wstring_view w);
std::string words_of(DWORD error);
[[noreturn]] void refused(const std::string& what, DWORD error = ::GetLastError());
std::int64_t ms_of(const FILETIME& t);
std::string program_path();

// Descriptor table and named-pipe bridge (platform.cpp).
int of_handle(HANDLE h, Kind kind);
int event_fd(HANDLE event);
PinnedHandle pin_handle(int fd);
void forget(int fd);
void reset_standard(int count);
std::pair<Owned, Owned> pipe_ends();

// Process and job-accounting helpers shared with Ahead (process.cpp).
std::size_t memory_held_limit();
ProgramEnded ended_as(DWORD code);
std::wstring command_line(const std::vector<std::wstring>& argv);
void suspended(DWORD pid, bool pause);
void track_timed(DWORD pid, HANDLE job_box);
void untrack_timed(DWORD pid);

}  // namespace cadeng::platform::win
