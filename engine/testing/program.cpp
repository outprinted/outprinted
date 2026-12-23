// Test helper executable (`bin/standin`, src/engine/build/engine.test.ts)
// launched via Job::run to test stdin/stdout/stderr, env, working directory,
// exit code, timeout, and Windows process inspection.
// "echo <words>", its words back on its stdout, with how many variables its
// environment has, the folder it runs in, and whether it could write a file
// there; "fail <words>", its words on its stderr,
// and it exits 3; "sleep", a minute's sleep, as its argument "sleep" says too; on Windows, which has no /proc,
// "processes <pid>...", a line for each of them, its pid, whether every
// thread of it is suspended (1) and the processor's time it has had, ms, and
// with the argument "watch" the same for each line of pids it is sent;
// "suspend <pid>..." and "resume <pid>...", each of them stopped where it is
// and let go on. A test's helper, it asks the system itself.
#if defined(_WIN32)
#include <direct.h>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <winternl.h>
#define getcwd _getcwd
#else
#include <unistd.h>
extern char** environ;
#endif

#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iostream>
#include <iterator>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#if defined(_WIN32)
namespace {

/// How many times a thread is suspended (ThreadSuspendCount), or where it cannot be asked, one where it waits suspended.
ULONG suspend_count(const SYSTEM_THREAD_INFORMATION& thread) {
    ULONG count = thread.ThreadState == 5 && thread.WaitReason == 5;
    if (HANDLE h = ::OpenThread(THREAD_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(reinterpret_cast<ULONG_PTR>(thread.ClientId.UniqueThread)))) {
        ULONG asked = 0;
        if (::NtQueryInformationThread(h, static_cast<THREADINFOCLASS>(35), &asked, sizeof asked, nullptr) == 0) count = asked;
        ::CloseHandle(h);
    }
    return count;
}

/// Each process the system lists of `pids`: whether every thread of it waits suspended, and its time of the processor, ms.
void processes(std::istringstream& pids) {
    std::vector<char> buf(1 << 22);
    ULONG n = 0;
    while (::NtQuerySystemInformation(SystemProcessInformation, buf.data(), static_cast<ULONG>(buf.size()), &n) == static_cast<NTSTATUS>(0xC0000004L)) buf.resize(n + (1 << 20));
    for (DWORD pid = 0; pids >> pid;) {
        for (char* at = buf.data();;) {
            const auto* p = reinterpret_cast<const SYSTEM_PROCESS_INFORMATION*>(at);
            if (static_cast<DWORD>(reinterpret_cast<ULONG_PTR>(p->UniqueProcessId)) == pid) {
                // Its threads follow it, past the fields the header leaves out: 0x100 bytes on x64.
                const auto* threads = reinterpret_cast<const SYSTEM_THREAD_INFORMATION*>(at + 0x100);
                // Each thread suspended, or with its suspension pending: one at the idle priority on a busy machine may not run for a while to take it.
                bool suspended = p->NumberOfThreads > 0;
                for (ULONG i = 0; i < p->NumberOfThreads; ++i) suspended = suspended && suspend_count(threads[i]) > 0;
                std::cout << pid << " " << suspended << " " << (p->UserTime.QuadPart + p->KernelTime.QuadPart) / 10000 << "\n";
                break;
            }
            if (!p->NextEntryOffset) break;
            at += p->NextEntryOffset;
        }
    }
}

/// Each process of `pids` stopped where it is, every thread of it (`pause`), or let go on, as the engine stops its idle children (platform pause_group): what a test does in place of a machine busy with other work.
void suspended(std::istringstream& pids, bool pause) {
    using Suspend = NTSTATUS(NTAPI*)(HANDLE);
    const HMODULE ntdll = ::GetModuleHandleW(L"ntdll.dll");
    const auto act = reinterpret_cast<Suspend>(reinterpret_cast<void*>(::GetProcAddress(ntdll, pause ? "NtSuspendProcess" : "NtResumeProcess")));
    for (DWORD pid = 0; pids >> pid;)
        if (HANDLE h = ::OpenProcess(PROCESS_SUSPEND_RESUME, FALSE, pid)) {
            if (act) act(h);
            ::CloseHandle(h);
        }
}

}  // namespace
#endif

int main(int argc, char** argv) {
    // Asked by its arguments, as a process a child starts with no stdin is (standin.cpp `starts`): "sleep", a minute's sleep.
    if (argc > 1 && std::string(argv[1]) == "sleep") {
        std::this_thread::sleep_for(std::chrono::seconds(60));
        return 0;
    }
#if defined(_WIN32)
    // "watch": each line of its stdin a list of pids, answered as "processes" answers it, then a line of a dot, until its
    // stdin ends: a test reading the system's list many times a second, which a process started for each reading cannot
    // on a busy machine.
    if (argc > 1 && std::string(argv[1]) == "watch") {
        ::_setmode(::_fileno(stdout), _O_BINARY);
        for (std::string line; std::getline(std::cin, line);) {
            std::istringstream pids(line);
            processes(pids);
            std::cout << ".\n" << std::flush;
        }
        return 0;
    }
#endif
#if defined(_WIN32)
    // Its lines as they are, not each "\n" made "\r\n" as a text stream writes it there.
    ::_setmode(::_fileno(stdout), _O_BINARY);
    ::_setmode(::_fileno(stderr), _O_BINARY);
#endif
    const std::string in((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
    const std::string word = in.substr(0, in.find(' ')), rest = in.find(' ') == std::string::npos ? "" : in.substr(in.find(' ') + 1);
    if (word == "echo") {
        int vars = 0;
#if defined(_WIN32)
        // Its block's strings, each ended by a nought and the block by one more; those of a drive's current folder (`=C:`) are the system's own, not the environment it was given.
        if (char* block = ::GetEnvironmentStringsA()) {
            for (const char* e = block; *e; e += std::strlen(e) + 1)
                if (*e != '=') ++vars;
            ::FreeEnvironmentStringsA(block);
        }
#else
        for (char** e = environ; *e; ++e) ++vars;
#endif
        char here[4096] = "";
        if (!::getcwd(here, sizeof here)) return 2;
        const std::string folder(here);
        std::cout << rest << "\nenv " << vars << "\nin " << folder << "\nwrote " << bool(std::ofstream(folder + "/wrote")) << "\n";
        return 0;
    }
    if (word == "fail") {
        std::cerr << rest << "\n";
        return 3;
    }
#if defined(_WIN32)
    if (word == "processes") {
        std::istringstream pids(rest);
        processes(pids);
        return 0;
    }
    if (word == "suspend" || word == "resume") {
        std::istringstream pids(rest);
        suspended(pids, word == "suspend");
        return 0;
    }
#endif
    if (word == "sleep") {
        std::this_thread::sleep_for(std::chrono::seconds(60));
        return 0;
    }
    return 1;
}
