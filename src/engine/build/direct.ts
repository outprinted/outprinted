import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

/**
 * A program a job names, as the box (box.ts) hands it to the engine, which
 * runs it as a child of its own (`Command`; engine.ts `engineRun`), and what
 * comes back of how the run ended (`Ran`); and the engine itself started,
 * directly, as the server runs (`startDirect`).
 *
 * This file imports nothing but Node's own modules: the engine's tests run
 * engine.ts, which imports it, under Node alone.
 */

/** A program to run: `run` its scratch folder, where it starts; `env` the whole environment it is started with. */
export interface Command {
  bin: string;
  args: string[];
  run: string;
  env: Record<string, string | undefined>;
}

/** How a run ended, and what it said. */
export interface Ran {
  /**
   * "exited": it ran to its end, `code` its exit status, null when a signal
   * ended it or it never started. "timeout", "overflow" and "wrote": it was
   * ended, past its time, for saying more than it may, or for writing more
   * in its run's folder than it may, which `error` says ("wrote more than
   * 128 MB in its run's folder"). "stopped": its own signal ended it.
   * "failed": what was to run it did not carry it through, and `error` says
   * why.
   */
  end: "exited" | "timeout" | "overflow" | "wrote" | "stopped" | "failed";
  code: number | null;
  /** The signal that ended a run that "exited" by one, by its number. */
  signal?: number;
  stdout: string;
  stderr: string;
  /** Why, of a run that did not exit with 0: Node's words for it, or the engine's. */
  error?: string;
  /** How long it ran, ms. */
  ms: number;
}

/**
 * A program started to run until it is ended (the engine, engine.ts): what
 * it reads, what it says, how to end it, it and whatever it started at
 * once, and when it has exited.
 */
export interface Started {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  end(): void;
  exited: Promise<void>;
  /** How the process exited, once `exited` has resolved. */
  exit(): { code: number | null; signal: NodeJS.Signals | null } | undefined;
}

/**
 * How many runs a machine of `cores` threads and `memory` bytes takes at
 * once: a batch of renders — a sweep, a motion's positions — on this machine, and
 * the engine's jobs beside them (box.ts). Half its threads: a render
 * already runs on several (OpenCascade's, Manifold's), so a render on every
 * thread only waits on the others (24 frames of a gearbox took 14.6 s at 24
 * at once on 16 threads, 2.6 s at 4), where half of them kept 16 threads 64
 * to 87% busy and ran parameter sweeps 3 to 34% faster than 4 at once. And
 * no more than its memory holds at RUN_MEMORY each; never fewer than one.
 */
export const runsAtOnce = (cores: number, memory: number): number => Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(memory / RUN_MEMORY)));

/**
 * The memory one run at once is counted to take: the render at its peak
 * (0.43 GB, the heaviest measured part) and what the engine holds
 * of it beside it, with room for the server and the rest of the machine.
 * Measured across document sweeps, 8 at once peaked at 7.1 GB in total for
 * the server and every build, and 4 at once at 4.5 GB.
 */
const RUN_MEMORY = 4 * 1024 ** 3;

/** The system's own variables a Windows program is started with: its folders, the user's and the temporary one. */
const WINDOWS_OWN = ["SystemRoot", "windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramData"];

/**
 * The program at `bin` started directly with `args` and no environment (on
 * Windows only the system's own folders, its temporary one among them,
 * which its libraries and the engine's folder are found by), to
 * run until it is ended, in its own process group: it reads what is
 * written to its stdin, which closes as the server ends however it ends,
 * and is asked to end (SIGTERM) as the server exits (on Windows its stdin's
 * end asks it, a signal being TerminateProcess there), so it ends in its own
 * time and leaves nothing (the engine: engine.hpp); `end` kills its group
 * at once (a group of its own outlives the server that started it; on
 * Windows the process, whose job ends what it started). Detached on
 * Windows too, where that keeps it out of the Job Object Node puts every
 * other child in, which kills them all as this process ends: there the
 * engine was killed with the server, however it ended, and left its folder
 * in %TEMP% until the next engine swept it. It keeps nothing of this process alive,
 * its pipes included: what talks to it keeps the process up while it waits
 * on it (engine.ts), so a server with nothing else to do ends, and it with
 * the server.
 */
export function startDirect(bin: string, args: string[]): Started {
  const windows = process.platform === "win32";
  const env = windows ? Object.fromEntries(WINDOWS_OWN.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))) : {};
  const child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true });
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as unknown as { unref(): void }).unref();
  const end = () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (windows) child.kill();
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      // Gone by itself.
    }
  };
  const ask = () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  // On Windows by its stdin's end alone, as this process's handles close: Node's signals are TerminateProcess there.
  if (!windows) process.once("exit", ask);
  let outcome: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const exited = new Promise<void>((done) =>
    child
      .once("close", (code, signal) => {
        outcome = { code, signal };
        done();
      })
      .once("error", () => done()),
  );
  void exited.then(() => process.off("exit", ask));
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, end, exited, exit: () => outcome };
}
