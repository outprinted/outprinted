// A program run as a child's own (`run`): one the server names, the slicer
// and PDF reader (src/engine/build/box.ts), and one of the engine's
// install a pool job runs (core/work.hpp Job::run, engine.cpp). It starts
// in the run's folder with the arguments and the whole environment it is
// sent, its stdin a file of the run's folder where it is given one, what it
// says on stderr goes to the run's file as the child's own does (the engine
// ends it past the most it may say there), and its stdout to a file of the
// run's folder, at most `most` bytes, past which it is ended. It answers
// how the program ended: `{code, signal, overflow}`. What it left running
// ends with the child (zygote.cpp).
//
//   [{bin, args, env, dir, stdin?, stdout, most}]
//       its path, its arguments, its environment as `NAME=value` each, the
//       folder it starts in, the file its stdin reads, the file its stdout
//       goes to, and the most of it kept, bytes
#pragma once

#include "core/work.hpp"

namespace cadeng::core {

/// `run`, registered among the core's jobs.
void program_job(Registry& registry);

}  // namespace cadeng::core
