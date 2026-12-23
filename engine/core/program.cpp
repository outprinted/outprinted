#include "core/program.hpp"

#include <string>
#include <vector>

#include "platform/platform.hpp"

namespace cadeng::core {

namespace {

std::vector<std::string> texts(const Value& list) {
    std::vector<std::string> out;
    for (std::size_t i = 0; i < list.size(); ++i) out.emplace_back(list[i].string());
    return out;
}

Out run(Job& job) {
    const Value& r = job.args()[0];
    std::vector<std::string> argv{std::string(r["bin"].string())};
    for (std::string& a : texts(r["args"])) argv.push_back(std::move(a));
    const std::string in = r["stdin"].is_string() ? std::string(r["stdin"].string()) : std::string();
    const auto ended = platform::run_program(argv, texts(r["env"]), std::string(r["dir"].string()), in, std::string(r["stdout"].string()), static_cast<std::size_t>(r["most"].number()));
    return Out::Object{{"code", ended.code}, {"signal", ended.signal}, {"overflow", ended.overflow}};
}

}  // namespace

// Not ours to trust: a program a person's run names, on what a person made.
void program_job(Registry& registry) { registry.child("run", run); }

}  // namespace cadeng::core
