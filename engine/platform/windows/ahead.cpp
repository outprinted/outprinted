// Windows pre-spawned Job-Object worker pool (`Ahead` and `job_ahead`):
// replaces POSIX fork/zygote by keeping warm `cad-engine --ahead <handle>`
// workers ready in isolated Job Objects.
#include "platform/windows/win.hpp"

#include <shellapi.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <deque>
#include <list>
#include <mutex>
#include <thread>

namespace cadeng::platform {

namespace {

using win::Kind;
using win::Owned;

void say(int fd, const std::string& message) {
    try {
        send_message(fd, message);
    } catch (const Failed&) {
    }
}

/// Idle jobs run at IDLE_PRIORITY_CLASS; waited jobs (including batches) run at NORMAL_PRIORITY_CLASS
/// because Windows strictly starves below-normal classes under normal-priority CPU load.
DWORD class_of(const Limits& limits) { return limits.idle ? IDLE_PRIORITY_CLASS : NORMAL_PRIORITY_CLASS; }

/// Minimal Windows environment for pre-spawned workers (system paths + temp dir, nothing from server env).
std::wstring child_environment() {
    std::wstring block;
    for (const char* name : {"SystemRoot", "windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "ComSpec"}) {
        wchar_t value[32768];
        const DWORD n = ::GetEnvironmentVariableW(win::wide(name).c_str(), value, 32768);
        if (!n || n >= 32768) continue;
        block += win::wide(name) + L"=" + std::wstring(value, n);
        block.push_back(L'\0');
    }
    wchar_t system[MAX_PATH];
    if (const UINT n = ::GetSystemDirectoryW(system, MAX_PATH); n && n < MAX_PATH) {
        block += L"PATH=" + std::wstring(system, n);
        block.push_back(L'\0');
    }
    block.push_back(L'\0');
    return block;
}

/// Raises a Job Object back to NORMAL_PRIORITY_CLASS before termination so idle processes exit promptly under load.
void at_normal_class(HANDLE job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    if (!::QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits, nullptr)) return;
    limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
    limits.BasicLimitInformation.PriorityClass = NORMAL_PRIORITY_CLASS;
    ::SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}

/// Terminates a Job Object and waits up to 2 s for all processes inside it to exit.
void emptied(HANDLE job) {
    ::TerminateJobObject(job, win::ENDED);
    for (int k = 0; k < 200; ++k) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
        if (!::QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof info, nullptr) || info.ActiveProcesses == 0) return;
        ::Sleep(10);
    }
}

}  // namespace

struct Ahead::State {
    struct Child {
        std::uint64_t job = 0;
        Owned process, box;
        DWORD pid = 0;
        int channel = -1;
    };
    struct Command {
        enum { start, end, pause, resume } what;
        std::uint64_t job = 0;
        std::string message;
        HANDLE channel = nullptr;
        Limits limits;
    };
    int size = 1;
    std::wstring program;
    std::vector<std::wstring> arguments;
    std::wstring environment;
    int report_read = -1, report_write = -1;
    std::mutex lock;
    Owned woken;
    std::deque<Command> commands;
    bool stopping = false;
    std::list<Child> children;
    // Pre-spawned children handed from `starter` to `keeper` so `keeper` stays responsive while spawning.
    std::list<Child> ready;
    int to_start = 0;
    Owned start_more;
    std::thread starter;
    // Consecutive premature worker exits; caps automatic pre-spawning until a job requests one.
    int failures = 0;
    std::thread keeper;

    void run();
    void starts();
    bool make_child(Child& c);
    void give(Child& c, Command& job);
    void finished(Child& c);
};

Ahead::Ahead(int size) : state_(new State) {
    State& s = *state_;
    s.size = std::clamp(size, 1, 15);
    s.program = win::native(win::program_path());
    int argc = 0;
    if (LPWSTR* argv = ::CommandLineToArgvW(::GetCommandLineW(), &argc)) {
        for (int k = 1; k < argc; ++k) s.arguments.push_back(argv[k]);
        ::LocalFree(argv);
    }
    s.environment = child_environment();
    s.woken = Owned(::CreateEventW(nullptr, FALSE, FALSE, nullptr));
    s.start_more = Owned(::CreateEventW(nullptr, FALSE, FALSE, nullptr));
    auto [r, w] = stream_pair();
    s.report_read = r.release();
    s.report_write = w.release();
    s.keeper = std::thread([&s] { s.run(); });
    s.starter = std::thread([&s] { s.starts(); });
}

Ahead::~Ahead() {
    {
        const std::lock_guard<std::mutex> hold(state_->lock);
        state_->stopping = true;
    }
    ::SetEvent(state_->woken.h);
    ::SetEvent(state_->start_more.h);
    if (state_->keeper.joinable()) state_->keeper.join();
    if (state_->starter.joinable()) state_->starter.join();
    for (auto& command : state_->commands)
        if (command.channel) ::CloseHandle(command.channel);
    state_->children.splice(state_->children.end(), state_->ready);
    for (auto& c : state_->children) {
        emptied(c.box.h);
        if (c.channel >= 0) win::forget(c.channel);
    }
    win::forget(state_->report_read);
    win::forget(state_->report_write);
    delete state_;
}

int Ahead::fd() const { return state_->report_read; }

void Ahead::start(std::uint64_t job, const std::string& message, Fd channel, const Limits& limits) {
    State::Command c{State::Command::start, job, message, nullptr, limits};
    const win::PinnedHandle d = win::pin_handle(channel.get());
    if (!::DuplicateHandle(::GetCurrentProcess(), d.h, ::GetCurrentProcess(), &c.channel, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        c.channel = nullptr;
    }
    {
        const std::lock_guard<std::mutex> hold(state_->lock);
        state_->commands.push_back(std::move(c));
    }
    ::SetEvent(state_->woken.h);
}

void Ahead::end(std::uint64_t job) {
    {
        const std::lock_guard<std::mutex> hold(state_->lock);
        state_->commands.push_back({State::Command::end, job, {}, nullptr, {}});
    }
    ::SetEvent(state_->woken.h);
}

void Ahead::pause(std::uint64_t job, bool paused) {
    {
        const std::lock_guard<std::mutex> hold(state_->lock);
        state_->commands.push_back({paused ? State::Command::pause : State::Command::resume, job, {}, nullptr, {}});
    }
    ::SetEvent(state_->woken.h);
}

bool Ahead::State::make_child(Child& c) {
    auto [mine, theirs] = win::pipe_ends();
    c.box = Owned(::CreateJobObjectW(nullptr, nullptr));
    if (!c.box) win::refused("CreateJobObject");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if (const std::size_t mem = win::memory_held_limit()) {
        limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        limits.ProcessMemoryLimit = mem;
    }
    ::SetInformationJobObject(c.box.h, JobObjectExtendedLimitInformation, &limits, sizeof limits);
    std::vector<std::wstring> argv{program};
    argv.insert(argv.end(), arguments.begin(), arguments.end());
    argv.push_back(L"--ahead");
    argv.push_back(std::to_wstring(reinterpret_cast<std::uintptr_t>(theirs.h)));
    HANDLE err = nullptr;
    ::DuplicateHandle(::GetCurrentProcess(), ::GetStdHandle(STD_ERROR_HANDLE), ::GetCurrentProcess(), &err, 0, FALSE, DUPLICATE_SAME_ACCESS);
    Owned said(err);
    std::vector<HANDLE> handed{theirs.h};
    if (said) handed.push_back(said.h);
    for (HANDLE h : handed) ::SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SIZE_T size = 0;
    ::InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
    std::vector<char> attrs(size);
    auto* list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrs.data());
    ::InitializeProcThreadAttributeList(list, 2, 0, &size);
    ::UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handed.data(), handed.size() * sizeof(HANDLE), nullptr, nullptr);
    HANDLE box = c.box.h;
    ::UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &box, sizeof box, nullptr, nullptr);
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof si;
    si.lpAttributeList = list;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdOutput = said.h;
    si.StartupInfo.hStdError = said.h;
    PROCESS_INFORMATION pi{};
    std::wstring line = win::command_line(argv);
    const std::wstring folder = program.substr(0, program.rfind(L'\\'));
    // Start at normal class with DETACHED_PROCESS so idle workers do not allocate conhost.exe instances while waiting.
    const BOOL ok = ::CreateProcessW(program.c_str(), line.data(), nullptr, nullptr, TRUE, DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                                     environment.data(), folder.c_str(), &si.StartupInfo, &pi);
    const DWORD error = ::GetLastError();
    ::DeleteProcThreadAttributeList(list);
    if (!ok) {
        std::fprintf(stderr, "cad-engine: a child could not be started ahead: %s\n", win::words_of(error).c_str());
        return false;
    }
    ::CloseHandle(pi.hThread);
    c.process = Owned(pi.hProcess);
    c.pid = pi.dwProcessId;
    c.channel = win::of_handle(mine.release(), Kind::stream);
    return true;
}

void Ahead::State::starts() {
    for (;;) {
        ::WaitForSingleObject(start_more.h, INFINITE);
        for (;;) {
            {
                const std::lock_guard<std::mutex> hold(lock);
                if (stopping) return;
                if (to_start == 0) break;
            }
            std::list<Child> made(1);
            const bool ok = make_child(made.front());
            {
                const std::lock_guard<std::mutex> hold(lock);
                to_start = ok ? to_start - 1 : 0;
                if (ok) ready.splice(ready.end(), made);
            }
            if (!ok) break;
            ::SetEvent(woken.h);
        }
    }
}

void Ahead::State::give(Child& c, Command& job) {
    HANDLE theirs = nullptr;
    if (job.channel) {
        // DUPLICATE_CLOSE_SOURCE always closes job.channel even if DuplicateHandle fails, so never close it again.
        if (!::DuplicateHandle(::GetCurrentProcess(), job.channel, c.process.h, &theirs, 0, FALSE, DUPLICATE_SAME_ACCESS | DUPLICATE_CLOSE_SOURCE)) {
            std::fprintf(stderr, "cad-engine: a job's stream was not handed to its child: %s\n", win::words_of(::GetLastError()).c_str());
            theirs = nullptr;
        }
        job.channel = nullptr;
    }
    c.job = job.job;
    if (job.limits.processor) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        if (::QueryInformationJobObject(c.box.h, JobObjectExtendedLimitInformation, &limits, sizeof limits, nullptr)) {
            limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_TIME;
            limits.BasicLimitInformation.PerJobUserTimeLimit.QuadPart = static_cast<LONGLONG>(job.limits.processor) * 10'000'000;
            ::SetInformationJobObject(c.box.h, JobObjectExtendedLimitInformation, &limits, sizeof limits);
        }
        win::track_timed(c.pid, c.box.h);
    }
    // Set target priority class before handing the job so the child is never starved while waking up.
    ::SetPriorityClass(c.process.h, class_of(job.limits));
    std::string given(sizeof(std::uint64_t), '\0');
    const auto handle = static_cast<std::uint64_t>(reinterpret_cast<std::uintptr_t>(theirs));
    std::memcpy(given.data(), &handle, sizeof handle);
    say(c.channel, given + job.message);
    say(report_write, "{\"forked\":" + std::to_string(job.job) + ",\"pid\":" + std::to_string(c.pid) + "}");
}

void Ahead::State::finished(Child& c) {
    DWORD code = 0;
    ::GetExitCodeProcess(c.process.h, &code);
    emptied(c.box.h);
    win::untrack_timed(c.pid);
    if (c.job) {
        const ProgramEnded how = win::ended_as(code);
        say(report_write, "{\"ended\":" + std::to_string(c.job) + ",\"code\":" + std::to_string(how.code) + ",\"signal\":" + std::to_string(how.signal) + "}");
        failures = 0;
    } else if (!stopping) {
        ++failures;
        std::fprintf(stderr, "cad-engine: a child started ahead ended before its job (%s)\n", code == win::ENDED ? "ended" : ("exit " + std::to_string(code)).c_str());
    }
    if (c.channel >= 0) win::forget(c.channel);
    c.channel = -1;
}

void Ahead::State::run() {
    for (;;) {
        std::deque<Command> asked;
        {
            const std::lock_guard<std::mutex> hold(lock);
            if (stopping) return;
            asked.swap(commands);
            children.splice(children.end(), ready);
        }
        for (Command& command : asked) {
            Child* c = nullptr;
            for (Child& each : children)
                if ((command.what == Command::start && each.job == 0) || (command.what != Command::start && each.job == command.job)) {
                    c = &each;
                    break;
                }
            switch (command.what) {
                case Command::start:
                    if (!c) {
                        children.emplace_back();
                        if (make_child(children.back())) c = &children.back();
                        else children.pop_back();
                    }
                    if (c) {
                        give(*c, command);
                    } else {
                        if (command.channel) ::CloseHandle(command.channel);
                        command.channel = nullptr;
                        say(report_write, "{\"forked\":" + std::to_string(command.job) + ",\"pid\":0}");
                        say(report_write, "{\"ended\":" + std::to_string(command.job) + ",\"code\":127,\"signal\":0}");
                    }
                    break;
                case Command::end:
                    if (c) {
                        at_normal_class(c->box.h);
                        ::TerminateJobObject(c->box.h, win::ENDED);
                    }
                    break;
                case Command::pause:
                case Command::resume: {
                    if (!c) break;
                    std::vector<char> buf(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + 64 * sizeof(ULONG_PTR));
                    auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(buf.data());
                    if (::QueryInformationJobObject(c->box.h, JobObjectBasicProcessIdList, list, static_cast<DWORD>(buf.size()), nullptr))
                        for (DWORD k = 0; k < list->NumberOfProcessIdsInList; ++k) win::suspended(static_cast<DWORD>(list->ProcessIdList[k]), command.what == Command::pause);
                    break;
                }
            }
        }
        std::size_t waiting = 0;
        for (const Child& c : children) waiting += c.job == 0;
        bool more = false;
        {
            const std::lock_guard<std::mutex> hold(lock);
            const std::size_t coming = ready.size() + static_cast<std::size_t>(to_start);
            if (failures < 3 && waiting + coming < static_cast<std::size_t>(size) && children.size() + coming < 30) {
                to_start += static_cast<int>(static_cast<std::size_t>(size) - waiting - coming);
                more = true;
            }
        }
        if (more) ::SetEvent(start_more.h);
        std::vector<HANDLE> events{woken.h};
        const std::size_t cap = MAXIMUM_WAIT_OBJECTS - 1;
        for (Child& c : children) {
            if (events.size() - 1 >= cap) break;
            events.push_back(c.process.h);
        }
        const DWORD wait = children.size() > cap ? 50 : INFINITE;
        ::WaitForMultipleObjects(static_cast<DWORD>(events.size()), events.data(), FALSE, wait);
        for (auto it = children.begin(); it != children.end();) {
            if (::WaitForSingleObject(it->process.h, 0) == WAIT_OBJECT_0) {
                finished(*it);
                it = children.erase(it);
            } else {
                ++it;
            }
        }
    }
}

bool job_ahead(const std::string& channel, std::string& message, Fd& stream) {
    HANDLE control = reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(std::stoull(channel)));
    Fd control_fd(win::of_handle(control, Kind::stream));
    std::string given;
    Fd none;
    if (!receive_message(control_fd.get(), given, none) || given.size() < sizeof(std::uint64_t)) return false;
    std::uint64_t handle = 0;
    std::memcpy(&handle, given.data(), sizeof handle);
    message = given.substr(sizeof handle);
    stream = Fd(win::of_handle(reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(handle)), Kind::stream));
    return true;
}

}  // namespace cadeng::platform
