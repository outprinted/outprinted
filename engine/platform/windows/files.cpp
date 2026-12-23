// Windows filesystem, file locking, memory mapping, machine telemetry, power
// supply state, and time helpers (platform.hpp).
#include "platform/windows/win.hpp"

#include <bcrypt.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>

namespace cadeng::platform {

namespace {

using win::Kind;
using win::Owned;

Owned opened(const std::string& path, DWORD access, DWORD creation, DWORD flags = FILE_ATTRIBUTE_NORMAL) {
    return Owned(::CreateFileW(win::native(path).c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, creation, flags, nullptr));
}

/// Replaces `path` atomically with `h`, using POSIX rename semantics when supported so open destinations can be replaced.
bool renamed(HANDLE h, const std::string& path) {
    const std::wstring to = win::native(path);
    std::vector<char> buf(sizeof(FILE_RENAME_INFO) + to.size() * sizeof(wchar_t) + sizeof(wchar_t));
    auto* info = reinterpret_cast<FILE_RENAME_INFO*>(buf.data());
    const DWORD flags = 0x1 /* FILE_RENAME_FLAG_REPLACE_IF_EXISTS */ | 0x2 /* FILE_RENAME_FLAG_POSIX_SEMANTICS */;
    std::memcpy(buf.data(), &flags, sizeof flags);
    info->RootDirectory = nullptr;
    info->FileNameLength = static_cast<DWORD>(to.size() * sizeof(wchar_t));
    std::memcpy(info->FileName, to.c_str(), to.size() * sizeof(wchar_t));
    constexpr auto RENAME_EX = static_cast<FILE_INFO_BY_HANDLE_CLASS>(22);
    if (::SetFileInformationByHandle(h, RENAME_EX, info, static_cast<DWORD>(buf.size()))) return true;
    // Fallback for filesystems without POSIX rename (e.g. FAT).
    auto* plain = reinterpret_cast<FILE_RENAME_INFO*>(buf.data());
    std::memset(buf.data(), 0, sizeof(DWORD));
    plain->ReplaceIfExists = TRUE;
    return ::SetFileInformationByHandle(h, FileRenameInfo, plain, static_cast<DWORD>(buf.size()));
}

std::string up(std::string path, int levels) {
    for (int k = 0; k < levels; ++k) path = path.substr(0, path.rfind('/'));
    return path;
}

bool add_taken(const std::wstring& at, std::size_t most, std::size_t& sum, std::size_t& seen) {
    WIN32_FIND_DATAW e{};
    HANDLE find = ::FindFirstFileExW((at + L"\\*").c_str(), FindExInfoBasic, &e, FindExSearchNameMatch, nullptr, 0);
    if (find == INVALID_HANDLE_VALUE) return true;
    bool within = true;
    do {
        if (!std::wcscmp(e.cFileName, L".") || !std::wcscmp(e.cFileName, L"..")) continue;
        if (++seen > most) {
            within = false;
            break;
        }
        sum += (static_cast<std::size_t>(e.nFileSizeHigh) << 32) | e.nFileSizeLow;
        if ((e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) within = add_taken(at + L"\\" + e.cFileName, most, sum, seen);
    } while (within && ::FindNextFileW(find, &e));
    ::FindClose(find);
    return within;
}

}  // namespace

Fd hold_lock(const std::string& path) {
    const std::string temp = path + ".locking";
    Owned f = opened(temp, GENERIC_READ | GENERIC_WRITE | DELETE, CREATE_ALWAYS);
    if (!f) win::refused("open " + temp);
    OVERLAPPED all{};
    if (!::LockFileEx(f.h, LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &all)) win::refused("lock " + temp);
    if (!renamed(f.h, path)) win::refused("rename " + path);
    return Fd(win::of_handle(f.release(), Kind::file));
}

bool locked(const std::string& path) {
    Owned f = opened(path, GENERIC_READ, OPEN_EXISTING);
    if (!f) return false;
    OVERLAPPED all{};
    if (::LockFileEx(f.h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &all)) {
        ::UnlockFileEx(f.h, 0, 1, 0, &all);
        return false;
    }
    return ::GetLastError() == ERROR_LOCK_VIOLATION;
}

std::int64_t changed_at(const std::string& path) {
    WIN32_FILE_ATTRIBUTE_DATA a{};
    if (!::GetFileAttributesExW(win::native(path).c_str(), GetFileExInfoStandard, &a)) return 0;
    return win::ms_of(a.ftLastWriteTime);
}

void remove(const std::string& path) { ::DeleteFileW(win::native(path).c_str()); }

std::size_t size_of(const std::string& path) {
    WIN32_FILE_ATTRIBUTE_DATA a{};
    if (!::GetFileAttributesExW(win::native(path).c_str(), GetFileExInfoStandard, &a)) return 0;
    return (static_cast<std::size_t>(a.nFileSizeHigh) << 32) | a.nFileSizeLow;
}

std::size_t taken(const std::string& folder, std::size_t most) {
    std::size_t sum = 0, seen = 0;
    return add_taken(win::native(folder), most, sum, seen) ? sum : SIZE_MAX;
}

void remove_tree(const std::string& path) {
    const std::wstring at = win::native(path);
    const DWORD attrs = ::GetFileAttributesW(at.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES) return;
    if (attrs & FILE_ATTRIBUTE_READONLY) ::SetFileAttributesW(at.c_str(), attrs & ~FILE_ATTRIBUTE_READONLY);
    // Never descend into a top-level reparse point (junction or directory symlink).
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) {
        if (attrs & FILE_ATTRIBUTE_DIRECTORY) ::RemoveDirectoryW(at.c_str());
        else ::DeleteFileW(at.c_str());
        return;
    }
    if (!(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
        ::DeleteFileW(at.c_str());
        return;
    }
    WIN32_FIND_DATAW e{};
    HANDLE find = ::FindFirstFileExW((at + L"\\*").c_str(), FindExInfoBasic, &e, FindExSearchNameMatch, nullptr, 0);
    if (find != INVALID_HANDLE_VALUE) {
        do {
            if (!std::wcscmp(e.cFileName, L".") || !std::wcscmp(e.cFileName, L"..")) continue;
            const std::wstring inner = at + L"\\" + e.cFileName;
            if (e.dwFileAttributes & FILE_ATTRIBUTE_READONLY) ::SetFileAttributesW(inner.c_str(), e.dwFileAttributes & ~FILE_ATTRIBUTE_READONLY);
            // Remove links/junctions without following them.
            if ((e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) remove_tree(win::slashed(inner));
            else if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ::RemoveDirectoryW(inner.c_str());
            else ::DeleteFileW(inner.c_str());
        } while (::FindNextFileW(find, &e));
        ::FindClose(find);
    }
    ::RemoveDirectoryW(at.c_str());
}

// Empty means query Windows directly; a non-empty path is a test power-supply fixture.
std::string power_supplies() { return ""; }

bool on_battery(const std::string& power) {
    if (power.empty()) {
        SYSTEM_POWER_STATUS s{};
        // Off mains with a battery present (128 = no system battery).
        return ::GetSystemPowerStatus(&s) && s.ACLineStatus == 0 && s.BatteryFlag != 128;
    }
    const auto said = [&](const std::string& supply, const char* what) {
        std::ifstream f(std::filesystem::path(win::native(power + "/" + supply + "/" + what)));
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

int cores() {
    const DWORD n = ::GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
    return n ? static_cast<int>(n) : 1;
}

std::size_t memory_total() {
    MEMORYSTATUSEX m{};
    m.dwLength = sizeof m;
    return ::GlobalMemoryStatusEx(&m) ? static_cast<std::size_t>(m.ullTotalPhys) : 0;
}

std::size_t memory_free() {
    MEMORYSTATUSEX m{};
    m.dwLength = sizeof m;
    return ::GlobalMemoryStatusEx(&m) ? static_cast<std::size_t>(m.ullAvailPhys) : memory_total();
}

std::size_t space_of(const std::string& folder) {
    ULARGE_INTEGER total{};
    return ::GetDiskFreeSpaceExW(win::native(folder).c_str(), nullptr, &total, nullptr) ? static_cast<std::size_t>(total.QuadPart) : 0;
}

std::string unique_name() {
    std::uint64_t r = 0;
    while (::BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(&r), sizeof r, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
    }
    char name[17];
    std::snprintf(name, sizeof name, "%016llx", static_cast<unsigned long long>(r));
    return name;
}

std::string installed_at() { return up(win::program_path(), 3); }

std::string engine_folder() {
    wchar_t temp[MAX_PATH + 1];
    const DWORD n = ::GetTempPathW(MAX_PATH + 1, temp);
    if (!n || n > MAX_PATH) win::refused("GetTempPath");
    std::string folder = win::slashed(std::wstring_view(temp, n));
    while (!folder.empty() && folder.back() == '/') folder.pop_back();
    folder += "/cad-engine";
    make_folder(folder);
    return folder;
}

void make_folder(const std::string& path) {
    if (::CreateDirectoryW(win::native(path).c_str(), nullptr)) return;
    const DWORD e = ::GetLastError();
    if (e == ERROR_ALREADY_EXISTS) return;
    const DWORD a = ::GetFileAttributesW(win::native(path).c_str());
    if (a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY)) return;
    win::refused("make " + path, e);
}

void work_in(const std::string& folder) {
    if (!::SetCurrentDirectoryW(win::native(folder).c_str())) win::refused("cd " + folder);
}

void write_whole(const std::string& path, const std::string& temp, std::span<const std::uint8_t> bytes) {
    Owned f = opened(temp, GENERIC_WRITE | DELETE, CREATE_ALWAYS);
    if (!f) win::refused("open " + temp);
    for (std::size_t at = 0; at < bytes.size();) {
        DWORD w = 0;
        if (!::WriteFile(f.h, bytes.data() + at, static_cast<DWORD>(std::min<std::size_t>(bytes.size() - at, 1u << 30)), &w, nullptr)) {
            const DWORD e = ::GetLastError();
            f = Owned();
            ::DeleteFileW(win::native(temp).c_str());
            win::refused("write " + temp, e);
        }
        at += w;
    }
    if (!renamed(f.h, path)) {
        const DWORD e = ::GetLastError();
        f = Owned();
        ::DeleteFileW(win::native(temp).c_str());
        win::refused("rename " + path, e);
    }
}

Named open_file(const std::string& path, Fd& into, std::size_t& size) {
    Owned f = opened(path, GENERIC_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if (!f) {
        const DWORD e = ::GetLastError();
        if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return Named::nothing;
        win::refused("open " + path, e);
    }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!::GetFileInformationByHandle(f.h, &info)) win::refused("stat " + path);
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) || ::GetFileType(f.h) != FILE_TYPE_DISK) return Named::other;
    size = (static_cast<std::size_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
    into = Fd(win::of_handle(f.release(), Kind::file));
    return Named::file;
}

long read_at(int fd, void* into, std::size_t n, std::size_t at) {
    const win::PinnedHandle source = win::pin_handle(fd);
    OVERLAPPED where{};
    where.Offset = static_cast<DWORD>(at);
    where.OffsetHigh = static_cast<DWORD>(static_cast<std::uint64_t>(at) >> 32);
    DWORD got = 0;
    if (::ReadFile(source.h, into, static_cast<DWORD>(std::min<std::size_t>(n, 1u << 30)), &got, &where)) return static_cast<long>(got);
    return ::GetLastError() == ERROR_HANDLE_EOF ? 0 : -1;
}

void copy_whole(const std::string& path, const std::string& temp, int from, std::size_t size) {
    const win::PinnedHandle source = win::pin_handle(from);
    Owned f = opened(temp, GENERIC_WRITE | DELETE, CREATE_ALWAYS);
    if (!f) win::refused("open " + temp);
    std::vector<std::uint8_t> piece(std::min<std::size_t>(size, std::size_t(1) << 20));
    for (std::size_t at = 0; at < size;) {
        OVERLAPPED where{};
        where.Offset = static_cast<DWORD>(at);
        where.OffsetHigh = static_cast<DWORD>(static_cast<std::uint64_t>(at) >> 32);
        DWORD n = 0;
        const BOOL read = ::ReadFile(source.h, piece.data(), static_cast<DWORD>(std::min(piece.size(), size - at)), &n, &where);
        DWORD w = 0;
        if (!read || n == 0 || !::WriteFile(f.h, piece.data(), n, &w, nullptr)) {
            const DWORD e = ::GetLastError();
            f = Owned();
            ::DeleteFileW(win::native(temp).c_str());
            if (read && n == 0) throw Failed("copy to " + path + ": the file changed as it was read");
            win::refused(read ? "write " + temp : "read for " + path, e);
        }
        at += n;
    }
    if (!renamed(f.h, path)) {
        const DWORD e = ::GetLastError();
        f = Owned();
        ::DeleteFileW(win::native(temp).c_str());
        win::refused("rename " + path, e);
    }
}

Mapped& Mapped::operator=(Mapped&& other) noexcept {
    if (this != &other) {
        if (data_ && size_) ::UnmapViewOfFile(data_);
        data_ = other.data_;
        size_ = other.size_;
        other.data_ = nullptr;
        other.size_ = 0;
    }
    return *this;
}

Mapped::~Mapped() {
    if (data_ && size_) ::UnmapViewOfFile(data_);
}

bool map(const std::string& path, Mapped& into) {
    Owned f = opened(path, GENERIC_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT);
    if (!f) {
        const DWORD e = ::GetLastError();
        if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return false;
        win::refused("open " + path, e);
    }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!::GetFileInformationByHandle(f.h, &info)) win::refused("stat " + path);
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) return false;
    const std::size_t size = (static_cast<std::size_t>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
    if (size == 0) {
        into = Mapped();
        return true;
    }
    Owned section(::CreateFileMappingW(f.h, nullptr, PAGE_READONLY, 0, 0, nullptr));
    if (!section) win::refused("map " + path);
    void* at = ::MapViewOfFile(section.h, FILE_MAP_READ, 0, 0, 0);
    if (!at) win::refused("map " + path);
    into = Mapped(static_cast<const std::uint8_t*>(at), size);
    return true;
}

bool touch(const std::string& path) {
    Owned f = opened(path, FILE_WRITE_ATTRIBUTES, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if (!f) return false;
    FILETIME now{};
    ::GetSystemTimeAsFileTime(&now);
    return ::SetFileTime(f.h, nullptr, nullptr, &now);
}

std::vector<Entry> entries(const std::string& folder) {
    std::vector<Entry> out;
    WIN32_FIND_DATAW e{};
    HANDLE find = ::FindFirstFileExW((win::native(folder) + L"\\*").c_str(), FindExInfoBasic, &e, FindExSearchNameMatch, nullptr, 0);
    if (find == INVALID_HANDLE_VALUE) return out;
    do {
        if (e.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) continue;
        out.push_back({win::narrow(e.cFileName), (static_cast<std::size_t>(e.nFileSizeHigh) << 32) | e.nFileSizeLow, win::ms_of(e.ftLastWriteTime)});
    } while (::FindNextFileW(find, &e));
    ::FindClose(find);
    return out;
}

std::vector<std::string> names(const std::string& folder) {
    std::vector<std::string> out;
    WIN32_FIND_DATAW e{};
    HANDLE find = ::FindFirstFileExW((win::native(folder) + L"\\*").c_str(), FindExInfoBasic, &e, FindExSearchNameMatch, nullptr, 0);
    if (find == INVALID_HANDLE_VALUE) return out;
    do {
        if (std::wcscmp(e.cFileName, L".") && std::wcscmp(e.cFileName, L"..")) out.push_back(win::narrow(e.cFileName));
    } while (::FindNextFileW(find, &e));
    ::FindClose(find);
    return out;
}

std::int64_t now_ms() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }

std::tm local_time(std::int64_t seconds) {
    const std::time_t at = static_cast<std::time_t>(seconds);
    std::tm t{};
    ::localtime_s(&t, &at);
    return t;
}

}  // namespace cadeng::platform
