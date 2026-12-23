/*
 * OrcaSlicer's command line on Windows, built by setup.sh beside its release's
 * program (orca-slicer.exe) and run in its place (orca.ts). That program makes
 * a window and an OpenGL context at every start, to choose between the
 * system's OpenGL and a Mesa its release does not ship, for its own window,
 * which the command line never opens; then it calls OrcaSlicer.dll's main.
 * The context starts the graphics card's driver, which in a build's
 * AppContainer is refused what it asks of the system (NVIDIA's its session's
 * notifications), and on a busy machine up to one start in ten ended with
 * 0xC0000008 before the slicer's main ran. This calls that main alone, as
 * that program does after its check: its arguments as they are, the first
 * this program's path, beside the release's resources, which the slicer finds
 * from it. Copyright (C) 2026 Aner Cohen; licensed under the GNU Affero General
 * Public License, version 3 (AGPL-3.0-only, see agpl/LICENSE), WITHOUT ANY
 * WARRANTY.
 */
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

typedef int(__stdcall *Main)(int argc, wchar_t **argv);

int wmain(int argc, wchar_t **argv) {
    wchar_t path[MAX_PATH + 1] = {0};
    const DWORD n = GetModuleFileNameW(NULL, path, MAX_PATH);
    wchar_t *slash = wcsrchr(path, L'\\');
    if (n == 0 || n >= MAX_PATH || !slash || (size_t)(slash + 1 - path) + wcslen(L"OrcaSlicer.dll") > MAX_PATH) {
        fprintf(stderr, "orca-slicer-cli: where it is is too long a path\n");
        return -1;
    }
    wcscpy(slash + 1, L"OrcaSlicer.dll");
    HMODULE slicer = LoadLibraryExW(path, NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!slicer) {
        fprintf(stderr, "OrcaSlicer.dll was not loaded, error=%lu\n", GetLastError());
        return -1;
    }
    const Main main = (Main)GetProcAddress(slicer, "orcaslicer_main");
    if (!main) {
        fprintf(stderr, "could not locate the function orcaslicer_main in OrcaSlicer.dll\n");
        return -1;
    }
    return main(argc, argv);
}
