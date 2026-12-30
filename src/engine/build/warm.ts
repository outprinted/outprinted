import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { FIRST_START_MS } from "@platform/desktop/sidecar.ts";
import { perProcess } from "@platform/shared/process.ts";
import type { Lift } from "./ahead";
import { type Ran, type Started, startDirect } from "./direct";
import { childEnd, type Engine, KEPT_SAID, readSaid, SAID } from "./engine";

/**
 * A warm daemon for a language whose runtime takes long to start (Python's
 * build123d, OCP and fonts: build123d/warm.py): started once per engine,
 * it imports the runtime once and forks each build from it as the engine's
 * own zygote forks a child (engine/core/engine.hpp `zygote`). Its builds are
 * the engine's jobs, so the engine's line, limits and holding apply to them
 * as to any other child; the daemon only forks them and says how they ended.
 */

/** The job the daemon forks the children of. */
const JOB = "build123d";
export const START_TIME = 120_000;
/** Leaves headroom under the sidecar's FIRST_START_MS (which begins earlier, at server spawn) so a hung first daemon still reports its timeout reason before the sidecar gives up. */
export const FIRST_START_BUDGET_MS = FIRST_START_MS - 60_000;
/** Which runtime executables have already answered ready in this process: a fresh runtime's libraries are scanned by macOS once. */
const readyIn = perProcess("warmReadyIn", () => new Set<string>());

export interface WarmJob {
  bin: string;
  args: string[];
  /** What the daemon is handed as it starts (src/cad/build123d/run.ts `warm.init`). */
  init: Record<string, unknown>;
  run: string;
  request: Record<string, string>;
  timeout: number;
  maxOutput: number;
  maxWritten: number;
  now?: boolean;
  idle?: boolean;
  signal?: AbortSignal;
  /** An idle build an ask may come to wait on once it began: while one waits it is asked (ahead.ts Lift). */
  lift?: Lift;
  /** How long its daemon has to say it is ready, ms: firstStartMs while `bin` has not answered ready in this process, startMs after it has (defaults FIRST_START_BUDGET_MS, START_TIME). */
  startTimeouts?: { firstStartMs?: number; startMs?: number };
}

interface Daemon {
  key: string;
  started: Started;
  /** Null once it is the engine's zygote for its job; why not where it ended first. */
  ready: Promise<string | null>;
  /** Asked builds waiting for it to be ready: the process waits for it while any does. */
  waited: number;
  /** Its builds the engine has not answered. */
  running: number;
  /** Another took its place: it ends with its last build. */
  retired: boolean;
}

/** Each engine's daemon: one per engine, as the engine takes the last to say so for the job's zygote. */
const daemons = perProcess("warmDaemons", () => new WeakMap<Engine, Daemon>());

function retire(daemon: Daemon): void {
  daemon.retired = true;
  if (!daemon.running) daemon.started.end();
}

function start(engine: Engine, bin: string, args: string[], init: Record<string, unknown>, key: string, timeouts?: WarmJob["startTimeouts"]): Daemon {
  const started = startDirect(bin, args);
  const budget = readyIn.has(bin) ? (timeouts?.startMs ?? START_TIME) : (timeouts?.firstStartMs ?? FIRST_START_BUDGET_MS);
  let readyNow!: (why: string | null) => void;
  const ready = new Promise<string | null>((resolve) => {
    readyNow = resolve;
  });
  const daemon: Daemon = { key, started, ready, waited: 0, running: 0, retired: false };
  let said = "";
  started.stdin.on("error", () => undefined);
  started.stderr.setEncoding("utf8").on("data", (piece: string) => {
    said = (said + piece).slice(-KEPT_SAID);
  });
  const late = setTimeout(() => {
    readyNow(`${bin} did not become ready within ${budget / 1000} s`);
    started.end();
  }, budget);
  late.unref();
  const lines = createInterface({ input: started.stdout });
  lines.on("line", (line) => {
    try {
      if ((JSON.parse(line) as { ready?: unknown }).ready === undefined) return;
    } catch {
      return;
    }
    clearTimeout(late);
    readyIn.add(bin);
    readyNow(null);
  });
  void started.exited.then(() => {
    clearTimeout(late);
    if (daemons.get(engine) === daemon) daemons.delete(engine);
    readyNow(`${bin} kept running for builds ended${said.trim() ? `: ${said.trim().split("\n").at(-1)}` : ""}`);
  });
  // It ends as its connection to the engine closes, or its stdin: with the engine, or this process.
  started.stdin.write(`${JSON.stringify({ ...init, engine: engine.address, job: JOB })}\n`);
  daemons.set(engine, daemon);
  return daemon;
}

/** The engine's daemon for this program and its init; one for others is ended once its builds end, as this one takes its place. */
function daemonFor(engine: Engine, bin: string, args: string[], init: Record<string, unknown>, timeouts?: WarmJob["startTimeouts"]): Daemon {
  const key = JSON.stringify([bin, args, init]);
  const known = daemons.get(engine);
  if (known?.key === key) return known;
  if (known) retire(known);
  return start(engine, bin, args, init, key, timeouts);
}

/** Start the engine's warm daemon without waiting on it or keeping this process alive. */
export function warmReady(engine: Engine, bin: string, args: string[], init: Record<string, unknown>): void {
  daemonFor(engine, bin, args, init);
}

/** Null once `daemon` is ready, why not where it ended first, or "stopped" where `signal` ended the wait. An asked build keeps the process alive while it waits (`waited`). */
async function readyFor(daemon: Daemon, asked: boolean, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return "stopped";
  const out = daemon.started.stdout as unknown as { ref?: () => void; unref?: () => void };
  if (asked && daemon.waited++ === 0) out.ref?.();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      daemon.ready,
      new Promise<string>((done) => {
        onAbort = () => done("stopped");
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (asked && --daemon.waited === 0) out.unref?.();
  }
}

/** A build run in the engine's warm daemon (`daemonFor`), held to its time and to what it may say and write by the engine. */
export async function warmRun(engine: Promise<Engine>, job: WarmJob): Promise<Ran> {
  const t0 = performance.now();
  const said = join(job.run, SAID);
  // The runner's own lines carry the run's nonce (build123d/runner.py `say`): whatever else reached stderr is the program's own, and dropped.
  const nonce = randomBytes(12).toString("hex");
  const prefix = `[${nonce}] `;
  const ran = (end: Pick<Ran, "end" | "code" | "signal" | "error">, ms = performance.now() - t0): Ran => {
    const kept = readSaid(said, job.maxOutput)
      .split("\n")
      .flatMap((line) => (line.startsWith(prefix) ? [line.slice(prefix.length)] : []));
    return { ...end, stdout: "", stderr: kept.length ? `${kept.join("\n")}\n` : "", ms: Math.round(ms) };
  };
  const failed = (code: number | null) => `Command failed: ${job.bin}${code === null ? "" : ` (exit ${code})`}`;
  let here: Engine;
  try {
    here = await engine;
  } catch (e) {
    return ran({ end: "failed", code: null, error: e instanceof Error ? e.message : String(e) });
  }
  const stopped = () => ran({ end: "stopped", code: null, error: "The operation was aborted" });
  // Before a daemon is started for it, or another's ended.
  if (job.signal?.aborted) return stopped();
  let daemon = daemonFor(here, job.bin, job.args, job.init, job.startTimeouts);
  let why = await readyFor(daemon, !job.idle, job.signal);
  // One another took the place of as it readied, which ends it unless builds run in it, is waited for no longer: the
  // one in its place is, as it is, not one started again for this build, which would take that one's place in turn.
  while (daemon.retired && why !== "stopped") {
    daemon = daemons.get(here) ?? daemonFor(here, job.bin, job.args, job.init, job.startTimeouts);
    why = await readyFor(daemon, !job.idle, job.signal);
  }
  if (why === "stopped") return stopped();
  if (why !== null) return ran({ end: "failed", code: null, error: why });
  daemon.running++;
  try {
    const asked = job.idle ? { idle: true, ...(job.lift ? { lift: job.lift } : {}) } : { now: job.now };
    const { end, ms } = await childEnd(engine, JOB, [{ ...job.request, nonce }], { ...asked, timeout: job.timeout, signal: job.signal, run: { said, most: job.maxOutput, writes: job.maxWritten, dir: job.run } }, failed);
    return ran(end, ms);
  } finally {
    if (--daemon.running === 0 && daemon.retired) daemon.started.end();
  }
}
