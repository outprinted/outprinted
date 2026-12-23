// Windows process spawning, thread/priority/CPU accounting, signals, and
// stdio redirection (platform.hpp).
#include "platform/windows/win.hpp"

#include <fcntl.h>
#include <io.h>
#include <psapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>

namespace cadeng::platform {

namespace {

using win::Owned;

/// Excludes ntdll's loader thread pool so thread counts reflect engine-owned threads only.
bool system_pool(HANDLE thread) {
    static MODULEINFO ntdll_module = [] {
        MODULEINFO m{};
        ::GetModuleInformation(::GetCurrentProcess(), ::GetModuleHandleW(L"ntdll.dll"), &m, sizeof m);
        return m;
    }();
    using Query = NTSTATUS(NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    static const auto query = win::ntdll<Query>("NtQueryInformationThread");
    void* start = nullptr;
    constexpr ULONG WIN32_START_ADDRESS = 9;
    if (!query || query(thread, WIN32_START_ADDRESS, &start, sizeof start, nullptr) < 0) return false;
    const auto* at = static_cast<const char*>(start);
    const auto* base = static_cast<const char*>(ntdll_module.lpBaseOfDll);
    return at >= base && at < base + ntdll_module.SizeOfImage;
}

std::size_t memory_held = 0;

struct Timed {
    Owned box;
    std::int64_t from = 0;
};
std::mutex timed_lock;
std::map<int, Timed> timed;

/// Total user+kernel CPU time of a Job Object's processes in 100 ns ticks; -1 on failure.
std::int64_t job_time(HANDLE box) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    if (!::QueryInformationJobObject(box, JobObjectBasicAccountingInformation, &info, sizeof info, nullptr)) return -1;
    return info.TotalUserTime.QuadPart + info.TotalKernelTime.QuadPart;
}

std::wstring program_of(const std::string& path) {
    std::wstring w = win::native(path);
    if (::GetFileAttributesW(w.c_str()) == INVALID_FILE_ATTRIBUTES && ::GetFileAttributesW((w + L".exe").c_str()) != INVALID_FILE_ATTRIBUTES) w += L".exe";
    return w;
}

/// Builds a Unicode environment block, ensuring SystemRoot is set so Windows child processes can initialize.
std::wstring environment_of(const std::vector<std::string>& env) {
    std::wstring block;
    bool root = false;
    for (const std::string& v : env) {
        if (v.size() > 11 && _strnicmp(v.c_str(), "SystemRoot=", 11) == 0) root = true;
        block += win::wide(v);
        block.push_back(L'\0');
    }
    if (!root) {
        wchar_t windows[MAX_PATH];
        if (const UINT n = ::GetWindowsDirectoryW(windows, MAX_PATH); n && n < MAX_PATH) {
            block += L"SystemRoot=" + std::wstring(windows, n);
            block.push_back(L'\0');
        }
    }
    block.push_back(L'\0');
    return block;
}

/// Spawns a process inheriting only the explicit stdio handles via PROC_THREAD_ATTRIBUTE_HANDLE_LIST.
PROCESS_INFORMATION started_with(const std::wstring& program, const std::wstring& line, const std::wstring* env, const std::wstring& dir, HANDLE in, HANDLE out, HANDLE err) {
    static std::mutex inherit_lock;
    const std::lock_guard<std::mutex> hold(inherit_lock);
    std::vector<HANDLE> handed;
    for (HANDLE h : {in, out, err})
        if (h && h != INVALID_HANDLE_VALUE && std::find(handed.begin(), handed.end(), h) == handed.end()) {
            ::SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            handed.push_back(h);
        }
    SIZE_T size = 0;
    ::InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<char> attrs(size);
    auto* list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrs.data());
    ::InitializeProcThreadAttributeList(list, 1, 0, &size);
    if (!handed.empty()) ::UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handed.data(), handed.size() * sizeof(HANDLE), nullptr, nullptr);
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof si;
    si.lpAttributeList = list;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = in;
    si.StartupInfo.hStdOutput = out;
    si.StartupInfo.hStdError = err;
    PROCESS_INFORMATION pi{};
    std::wstring writable = line;
    const BOOL ok = ::CreateProcessW(program.c_str(), writable.data(), nullptr, nullptr, !handed.empty(), CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                                     env ? const_cast<wchar_t*>(env->data()) : nullptr, dir.empty() ? nullptr : dir.c_str(), &si.StartupInfo, &pi);
    const DWORD error = ::GetLastError();
    ::DeleteProcThreadAttributeList(list);
    for (HANDLE h : handed) ::SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
    if (!ok) win::refused("start " + win::narrow(program), error);
    ::CloseHandle(pi.hThread);
    return pi;
}

HANDLE never = nullptr;
HANDLE asked_end = nullptr;

BOOL WINAPI on_asked(DWORD) {
    ::SetEvent(asked_end);
    return TRUE;
}

}  // namespace

namespace win {

std::size_t memory_held_limit() { return memory_held; }

ProgramEnded ended_as(DWORD code) {
    ProgramEnded e;
    switch (code) {
        case ENDED: e.signal = 9; break;
        case 0xC0000005:  // access violation
        case 0xC0000006:  // in-page error
        case 0xC00000FD:  // stack overflow
        case 0xC0000374:  // heap corruption
            e.signal = 11;
            break;
        case 0xC0000409: e.signal = 6; break;  // fail-fast (abort / std::terminate)
        case 0xC000001D:
        case 0xC0000096: e.signal = 4; break;  // illegal or privileged instruction
        case 0xC000008E:
        case 0xC000008F:
        case 0xC0000090:
        case 0xC0000091:
        case 0xC0000092:
        case 0xC0000093:
        case 0xC0000094:
        case 0xC0000095: e.signal = 8; break;   // arithmetic exception
        case 0xC0000044: e.signal = 24; break;  // STATUS_QUOTA_EXCEEDED -> SIGXCPU
        default: e.code = static_cast<int>(code);
    }
    return e;
}

std::wstring command_line(const std::vector<std::wstring>& argv) {
    std::wstring line;
    for (const std::wstring& a : argv) {
        if (!line.empty()) line += L' ';
        if (!a.empty() && a.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
            line += a;
            continue;
        }
        line += L'"';
        for (std::size_t i = 0;; ++i) {
            std::size_t slashes = 0;
            while (i < a.size() && a[i] == L'\\') ++i, ++slashes;
            if (i == a.size()) {
                line.append(slashes * 2, L'\\');
                break;
            }
            if (a[i] == L'"') line.append(slashes * 2 + 1, L'\\').push_back(L'"');
            else line.append(slashes, L'\\').push_back(a[i]);
        }
        line += L'"';
    }
    return line;
}

void suspended(DWORD pid, bool pause) {
    using Suspend = NTSTATUS(NTAPI*)(HANDLE);
    static const auto suspend = ntdll<Suspend>("NtSuspendProcess");
    static const auto resume = ntdll<Suspend>("NtResumeProcess");
    Owned p(::OpenProcess(PROCESS_SUSPEND_RESUME, FALSE, pid));
    if (p && suspend && resume) (pause ? suspend : resume)(p.h);
}

void track_timed(DWORD pid, HANDLE job_box) {
    HANDLE box = nullptr;
    if (::DuplicateHandle(::GetCurrentProcess(), job_box, ::GetCurrentProcess(), &box, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        const std::lock_guard<std::mutex> hold(timed_lock);
        timed[static_cast<int>(pid)] = {Owned(box), std::max<std::int64_t>(0, job_time(box))};
    }
}

void untrack_timed(DWORD pid) {
    const std::lock_guard<std::mutex> hold(timed_lock);
    timed.erase(static_cast<int>(pid));
}

}  // namespace win

int threads() {
    Owned snapshot(::CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0));
    if (!snapshot) win::refused("this process's threads were not counted: CreateToolhelp32Snapshot");
    THREADENTRY32 t{};
    t.dwSize = sizeof t;
    int n = 0;
    const DWORD self = ::GetCurrentProcessId();
    for (BOOL more = ::Thread32First(snapshot.h, &t); more; more = ::Thread32Next(snapshot.h, &t)) {
        if (t.th32OwnerProcessID != self) continue;
        Owned thread(::OpenThread(THREAD_QUERY_LIMITED_INFORMATION, FALSE, t.th32ThreadID));
        if (thread && system_pool(thread.h)) continue;
        ++n;
    }
    return n;
}

bool forks() { return false; }

int fork_process() { throw Failed("Windows has no fork: a child of the engine is a process started ahead (platform.hpp Ahead)"); }

// Applied to each child's Job Object in Ahead::State::make_child.
void hold_memory(std::size_t bytes) { memory_held = bytes; }

void own_group() {}

void become_child(const Limits& limits) {
    // Non-admin Windows processes have no per-file RLIMIT_FSIZE; the engine polls run-folder size instead (core/engine.cpp).
    // Background I/O/page priority must be entered by the process itself; it resets class to normal, so restore IDLE after.
    if (!limits.idle) return;
    ::SetPriorityClass(::GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN);
    ::SetPriorityClass(::GetCurrentProcess(), IDLE_PRIORITY_CLASS);
}

// Job Object CPU limits count user mode only, so expose combined user+kernel time since job assignment.
std::int64_t group_processor_ms(int pid) {
    const std::lock_guard<std::mutex> hold(timed_lock);
    const auto it = timed.find(pid);
    if (it == timed.end()) return -1;
    const std::int64_t now = job_time(it->second.box.h);
    return now < 0 ? -1 : (now - it->second.from) / 10'000;
}

// Children inherit only handles explicitly listed in PROC_THREAD_ATTRIBUTE_HANDLE_LIST.
void close_all_but(int) {}

void idle_priority() { ::SetThreadPriority(::GetCurrentThread(), THREAD_PRIORITY_IDLE); }

ThreadTime::ThreadTime() {
    HANDLE thread = nullptr;
    if (!::DuplicateHandle(::GetCurrentProcess(), ::GetCurrentThread(), ::GetCurrentProcess(), &thread, THREAD_QUERY_LIMITED_INFORMATION, FALSE, 0)) win::refused("DuplicateHandle");
    of_ = reinterpret_cast<std::uintptr_t>(thread);
}

ThreadTime::~ThreadTime() { ::CloseHandle(reinterpret_cast<HANDLE>(of_)); }

std::int64_t ThreadTime::ms() const {
    FILETIME created{}, exited{}, kernel{}, user{};
    if (!::GetThreadTimes(reinterpret_cast<HANDLE>(of_), &created, &exited, &kernel, &user)) return 0;
    const auto ticks = [](const FILETIME& f) { return (static_cast<std::int64_t>(f.dwHighDateTime) << 32) | f.dwLowDateTime; };
    return (ticks(kernel) + ticks(user)) / 10000;
}

void say_to(const std::string& path) {
    SECURITY_ATTRIBUTES inherited{sizeof inherited, nullptr, TRUE};
    HANDLE said = ::CreateFileW(win::native(path).c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, &inherited, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (said == INVALID_HANDLE_VALUE) return;
    const int crt = _open_osfhandle(reinterpret_cast<intptr_t>(said), _O_WRONLY | _O_BINARY);
    if (crt < 0) {
        ::CloseHandle(said);
        return;
    }
    _dup2(crt, 2);
    _close(crt);
    HANDLE now = reinterpret_cast<HANDLE>(_get_osfhandle(2));
    ::SetStdHandle(STD_ERROR_HANDLE, now);
    ::SetStdHandle(STD_INPUT_HANDLE, nullptr);
    ::SetStdHandle(STD_OUTPUT_HANDLE, nullptr);
    _close(0);
    _close(1);
    win::reset_standard(3);
}

void end_group(int pid) { end_process(pid); }

void adopt_orphans() {}

std::vector<int> children() {
    std::vector<int> out;
    Owned snapshot(::CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    if (!snapshot) return out;
    PROCESSENTRY32W p{};
    p.dwSize = sizeof p;
    const DWORD self = ::GetCurrentProcessId();
    for (BOOL more = ::Process32FirstW(snapshot.h, &p); more; more = ::Process32NextW(snapshot.h, &p))
        if (p.th32ParentProcessID == self) out.push_back(static_cast<int>(p.th32ProcessID));
    return out;
}

void end_process(int pid) {
    if (pid <= 0) return;
    Owned p(::OpenProcess(PROCESS_TERMINATE, FALSE, static_cast<DWORD>(pid)));
    if (p) ::TerminateProcess(p.h, win::ENDED);
}

void end_children() {
    for (const int pid : children()) end_process(pid);
}

ProgramEnded run_program(const std::vector<std::string>& argv, const std::vector<std::string>& env, const std::string& dir, const std::string& in, const std::string& out, std::size_t most) {
    Owned file(::CreateFileW(win::native(out).c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!file) win::refused("open " + out);
    Owned input;
    if (in.empty()) {
        HANDLE r = nullptr, w = nullptr;
        if (!::CreatePipe(&r, &w, nullptr, 0)) win::refused("CreatePipe");
        input = Owned(r);
        ::CloseHandle(w);
    } else {
        input = Owned(::CreateFileW(win::native(in).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!input) win::refused("open " + in);
    }
    HANDLE r = nullptr, w = nullptr;
    if (!::CreatePipe(&r, &w, nullptr, 1 << 16)) win::refused("CreatePipe");
    Owned reading(r), writing(w);
    std::vector<std::wstring> words;
    for (const std::string& a : argv) words.push_back(win::wide(a));
    const std::wstring block = environment_of(env);
    PROCESS_INFORMATION pi{};
    try {
        pi = started_with(program_of(argv[0]), win::command_line(words), &block, win::native(dir), input.h, writing.h, ::GetStdHandle(STD_ERROR_HANDLE));
    } catch (const Failed& e) {
        std::fprintf(stderr, "could not start %s: %s\n", argv[0].c_str(), e.what());
        ProgramEnded failed;
        failed.code = 127;
        return failed;
    }
    Owned process(pi.hProcess);
    writing = Owned();
    input = Owned();
    ProgramEnded ended;
    std::size_t said = 0;
    std::vector<char> buf(1 << 16);
    for (;;) {
        DWORD n = 0;
        if (!::ReadFile(reading.h, buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr) || n == 0) break;
        const std::size_t room = most > said ? most - said : 0;
        DWORD put = 0;
        if (!ended.overflow && room) ::WriteFile(file.h, buf.data(), static_cast<DWORD>(std::min<std::size_t>(room, n)), &put, nullptr);
        said += n;
        if (said > most && !ended.overflow) {
            ended.overflow = true;
            ::TerminateProcess(process.h, win::ENDED);
        }
    }
    ::WaitForSingleObject(process.h, INFINITE);
    DWORD code = 0;
    ::GetExitCodeProcess(process.h, &code);
    const ProgramEnded how = win::ended_as(code);
    ended.code = how.code;
    ended.signal = ended.overflow ? 0 : how.signal;
    return ended;
}

ProgramEnded ended_of(std::uint32_t status) { return win::ended_as(status); }

void pause_group(int pid) { win::suspended(static_cast<DWORD>(pid), true); }

void resume_group(int pid) { win::suspended(static_cast<DWORD>(pid), false); }

// Zygote stubs (unused on Windows, where Ahead manages child lifecycles).
bool reap(Ended&) { return false; }

int children_ending() {
    static const int fd = win::event_fd(never = ::CreateEventW(nullptr, TRUE, FALSE, nullptr));
    return fd;
}

int ending_asked() {
    static const int fd = [] {
        asked_end = ::CreateEventW(nullptr, TRUE, FALSE, nullptr);
        HANDLE mine = nullptr;
        ::DuplicateHandle(::GetCurrentProcess(), asked_end, ::GetCurrentProcess(), &mine, 0, FALSE, DUPLICATE_SAME_ACCESS);
        ::SetConsoleCtrlHandler(on_asked, TRUE);
        return win::event_fd(mine);
    }();
    return fd;
}

std::string signal_name(int signal) {
    switch (signal) {
        case 2: return "SIGINT";
        case 4: return "SIGILL";
        case 6: return "SIGABRT";
        case 8: return "SIGFPE";
        case 9: return "SIGKILL";
        case 11: return "SIGSEGV";
        case 15: return "SIGTERM";
        case 24: return "SIGXCPU";
        default: return "signal " + std::to_string(signal);
    }
}

void exit_now(int code) {
    std::fflush(nullptr);
    ::TerminateProcess(::GetCurrentProcess(), static_cast<UINT>(code));
    ::ExitProcess(static_cast<UINT>(code));
}

void stdout_to_stderr() {
    std::fflush(stdout);
    _dup2(2, 1);
    ::SetStdHandle(STD_OUTPUT_HANDLE, ::GetStdHandle(STD_ERROR_HANDLE));
    win::reset_standard(1);
}

}  // namespace cadeng::platform
