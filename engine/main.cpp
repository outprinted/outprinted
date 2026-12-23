// cad-engine: the native engine kept running beside the server
// (src/engine/build/engine.ts; protocol in core/engine.hpp).
//
//   cad-engine --version
//       Prints `cad-engine <sources hash>` (engine/setup.sh).
//   cad-engine --places <n> [--in <folder>] [--power <folder>] [--testing]
//       Caps address space to machine memory, registers all compiled-in job
//       domains (plus `standin.*` test jobs when `--testing` is passed),
//       listens on a socket in `--in` (or the default engine folder), prints
//       `ready <socket path>` on stdout, and serves until stdin closes.
//   cad-engine … --ahead <channel>
//       Pre-spawned worker on systems without fork (Windows), started with
//       the parent's flags to wait on <channel> for one job (platform.hpp Ahead).
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>

#include "bambu/bambu.hpp"
#include "cad/cad.hpp"
#include "core/engine.hpp"
#include "core/picture.hpp"
#include "core/program.hpp"
#include "core/table.hpp"
#include "exports/exports.hpp"
#include "import/import.hpp"
#include "platform/platform.hpp"
#include "print/print.hpp"
#include "testing/testing.hpp"

int main(int argc, char** argv) {
    const std::string version = std::string("cad-engine ") + CAD_ENGINE_SOURCES;
    if (argc == 2 && std::string(argv[1]) == "--version") {
        std::printf("%s\n", version.c_str());
        return 0;
    }
    cadeng::platform::start();
    // Cap address space to machine RAM so runaway geometry or mesh allocations fail cleanly instead of exhausting the host.
    cadeng::platform::hold_memory(cadeng::platform::memory_total());
    cadeng::core::Options options;
    options.version = version;
    options.power = cadeng::platform::power_supplies();
    cadeng::core::Table table;
    try {
        bool testing = false;
        for (int i = 1; i < argc;) {
            const std::string flag = argv[i];
            if (flag == "--testing") {
                testing = true;
                ++i;
                continue;
            }
            if (i + 1 >= argc) throw std::runtime_error("missing value for " + flag);
            const std::string value = argv[i + 1];
            i += 2;
            if (flag == "--places") options.places = std::stoi(value);
            else if (flag == "--in") options.folder = value;
            else if (flag == "--power") options.power = value;
            else if (flag == "--ahead") options.ahead = value;
            else throw std::runtime_error("no such flag: " + flag);
        }
        cadeng::core::Table::Under core(table, "");
        cadeng::core::picture_job(core);
        cadeng::core::program_job(core);
        {
            cadeng::core::Table::Under cad(table, "cad.");
            cadeng::cad::register_jobs(cad);
        }
        {
            cadeng::core::Table::Under exports(table, "exports.");
            cadeng::exports::register_jobs(exports);
        }
        {
            cadeng::core::Table::Under import_cad(table, "import.");
            cadeng::import_cad::register_jobs(import_cad);
        }
        {
            cadeng::core::Table::Under print_reg(table, "print.");
            print::register_jobs(print_reg);
        }
        {
            cadeng::core::Table::Under bambu_reg(table, "bambu.");
            bambu::register_jobs(bambu_reg);
        }
        if (testing) {
            cadeng::core::Table::Under standin(table, "standin.");
            cadeng::testing::register_jobs(standin);
        }
    } catch (const std::exception& e) {
        std::fprintf(stderr, "cad-engine: %s\nusage: cad-engine --version\n       cad-engine --places <n> [--in <folder>] [--power <folder>] [--testing]\n", e.what());
        return 2;
    }
    return cadeng::core::run(options, table);
}
