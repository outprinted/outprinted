// The runtime's process: started from its pack's folder on a loopback port, its stdin a pipe, ready
// when its health path answers 200, started again with backoff when it falls, stopped as the
// contract says: on Windows by its stdin's end, which drains it as SIGTERM does
// elsewhere, then its tree killed after `STOP_GRACE_MS`. A pack's first start here may be long (macOS scans each
// of its libraries once): it has its own state and deadline, and a health request waits for its
// answer instead of being cut short.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { rotateLog } from "./home.ts";
import type { Pack } from "./runtime.ts";

/** How long a pack's first start here is given to answer its health: it may be long (above), and an app's try of its pack waits as long. */
export const FIRST_START_MS = 600_000;

/** How long a stopped runtime is given to drain before its tree is killed, as its contract says (contract.ts `serverRuntime`). */
export const STOP_GRACE_MS = 5_000;

export interface SidecarOptions {
  readonly pack: Pack;
  readonly port: number;
  /** Added to the server's own environment, after the pack's `start.env`. */
  readonly env: Readonly<Record<string, string>>;
  readonly logFile: string;
  /** Where the running process's id is kept, so a later start can stop one this one left. */
  readonly pidFile: string;
  readonly log: (message: string) => void;
  /** The system it runs on (`process.platform`'s values). */
  readonly platform: string;
  /** Whether this pack has never answered here: its first start (`first-start`) may be long. */
  readonly firstStart?: boolean;
  readonly healthTimeoutMs?: number;
  readonly firstStartTimeoutMs?: number;
  readonly backoff?: {
    readonly firstMs: number;
    readonly maxMs: number;
    readonly resetAfterMs: number;
  };
}

type SidecarState = "first-start" | "starting" | "ready" | "waiting" | "stopped";

export interface Sidecar {
  readonly origin: string;
  readonly state: () => SidecarState;
  /** When the running process was started (ms since the epoch). */
  readonly startedAt: () => number | undefined;
  /** Resolves once the runtime answers its health path; again after each restart. */
  readonly ready: () => Promise<void>;
  /** Starts in a row that ended without their health's 200, since it last answered, and what it last said in its place. */
  readonly missed: () => Missed | undefined;
  readonly stop: () => Promise<void>;
}

export interface Missed {
  readonly times: number;
  /** The server's own words, its health's `errors`: why it is not ready, which no one else sees. */
  readonly why?: string;
}

/** A free loopback port, the preferred one when it is free. */
export async function freePort(preferred?: number): Promise<number> {
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const server = NodeNet.createServer();
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => resolve(typeof address === "object" && address ? address.port : port));
      });
    });
  if (preferred) {
    try {
      return await listen(preferred);
    } catch {
      // Taken: any free port.
    }
  }
  return listen(0);
}

/** Whether a process is there: signal 0 asks without sending one. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops the runtime and everything it started: drained, by its stdin's end on Windows, where a
 * signal is TerminateProcess and drains nothing (what it started then ends on its own pipe's end, cleaning
 * up its files and workers), by SIGTERM elsewhere; then its tree killed after the grace
 * period.
 */
async function stopTree(child: NodeChildProcess.ChildProcess, windows: boolean): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (windows) child.stdin?.end();
  else child.kill("SIGTERM");
  const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), STOP_GRACE_MS));
  const result = await Promise.race([exited.then(() => "exited" as const), timer]);
  if (windows) {
    if (result === "timeout") {
      NodeChildProcess.spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
    }
  } else {
    // The runtime's own children share its process group; none outlives it.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  if (result === "timeout") await exited;
}

/** Another app runs the runtime recorded in the home's pid file, and it is not stopped (`stopLeftover`). */
class HeldElsewhere extends Error {}

/**
 * Whether the app that started the runtime still runs, its parent still:
 * by the app's id, which this app records beside the runtime's (its parent
 * confirmed where `ps` answers, so an id reused since a restart is no app's);
 * for a pid file an earlier desktop build wrote, with none, by the parent not being the
 * system's (launchd, init, systemd, WSL's relay), which takes in a runtime
 * whose app was killed outright. On Windows the runtime of an app that
 * ended ends by itself, its stdin's pipe gone, so it is not asked there.
 */
function startedByLiveApp(pid: number, app: number | undefined): boolean {
  // `ps` is setuid on macOS, which a sandbox may refuse it: then it says nothing, and the app's own record decides.
  const ps = (field: string, of: number) => NodeChildProcess.spawnSync("ps", ["-o", `${field}=`, "-p", String(of)], { encoding: "utf8" }).stdout?.trim() || undefined;
  const said = ps("ppid", pid);
  const parent = said === undefined ? undefined : Number(said);
  if (app !== undefined) return app !== process.pid && alive(app) && (parent === undefined || parent === app);
  if (parent === undefined || !Number.isInteger(parent) || parent <= 1) return false;
  return !/(^|\/)(launchd|init|systemd)$|^Relay\(/.test(ps("comm", parent) ?? "");
}

/**
 * Stops the runtime an app killed outright left running, by the id it
 * recorded at spawn. One whose app still runs (an earlier build's, on
 * the same home, beside this one on a Mac) is that app's: left as it is,
 * and this start refused (`HeldElsewhere`), rather than two servers on the
 * one home's files.
 */
export async function stopLeftover(pidFile: string, platform: string): Promise<boolean> {
  const windows = platform === "win32";
  if (!NodeFS.existsSync(pidFile)) return false;
  const [pidText, dir = "", appText] = NodeFS.readFileSync(pidFile, "utf8").split("\n");
  const pid = Number(pidText);
  const app = appText ? Number(appText) : undefined;
  if (Number.isInteger(pid) && pid > 0 && alive(pid) && !windows && startedByLiveApp(pid, app)) throw new HeldElsewhere("another copy of the app is running on this home folder: quit it, then start this one again");
  NodeFS.rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return false;
  // On Windows its stdin ended with the app that held it, which drains it: given the time.
  if (windows)
    for (let i = 0; i < 50 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
  if (!alive(pid)) return true;
  if (platform === "linux") {
    // The id may have been reused since: only a process still running in that pack's folder.
    try {
      if (NodeFS.readlinkSync(`/proc/${pid}/cwd`) !== NodeFS.realpathSync(dir)) return false;
    } catch {
      return false;
    }
  } else if (platform === "darwin") {
    // Guard against macOS PID reuse: only kill a process whose command line matches our runtime/Node binary.
    const ps = NodeChildProcess.spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    const cmd = ps.status === 0 ? ps.stdout?.trim() : "";
    if (!cmd) return false;
    const isRuntime =
      (dir !== "" && cmd.includes(dir)) ||
      /(?:app\/server\/index\.mjs|server\/index\.mjs|fake-runtime\.mjs|store\/node\/|store\/app\/)/i.test(cmd);
    if (!isRuntime) return false;
  }
  try {
    if (windows) NodeChildProcess.spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]);
    else process.kill(-pid, "SIGKILL");
  } catch {
    return false;
  }
  // Gone before its port is chosen again.
  for (let i = 0; i < 50 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
  return true;
}

/**
 * Whether the runtime answers its health path, and where it answers otherwise, what it says. A
 * request it has taken is waited on up to the deadline: one cut short is logged as aborted by the
 * runtime, every 2 s through a slow start.
 */
async function healthy(url: string, timeoutMs: number): Promise<{ readonly ok: boolean; readonly said?: string }> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
    if (response.status === 200) {
      await response.body?.cancel();
      return { ok: true };
    }
    const text = await response.text();
    let errors: unknown;
    try {
      errors = (JSON.parse(text) as { errors?: unknown }).errors;
    } catch {
      // Not the server's JSON: its status says it.
    }
    const said = Array.isArray(errors) && errors.length ? errors.map(String).join("; ") : `${response.status} ${text}`.trim();
    return { ok: false, said: said.slice(0, 500) };
  } catch {
    return { ok: false };
  }
}

/** The program to run: a path with a separator is taken from the pack's folder. */
function resolveCommand(pack: Pack): { file: string; args: string[] } {
  const [program, ...args] = pack.runtime.start.command;
  if (program === undefined) throw new Error("runtime.json: start.command is empty");
  const file = /[\\/]/.test(program) ? NodePath.resolve(pack.dir, program) : program;
  return { file, args };
}

export function startSidecar(options: SidecarOptions): Sidecar {
  const origin = `http://127.0.0.1:${options.port}`;
  const healthUrl = `${origin}${options.pack.runtime.health}`;
  const backoff = options.backoff ?? { firstMs: 1_000, maxMs: 30_000, resetAfterMs: 60_000 };
  const healthTimeoutMs = options.healthTimeoutMs ?? 120_000;
  const firstStartTimeoutMs = options.firstStartTimeoutMs ?? FIRST_START_MS;
  const windows = options.platform === "win32";

  let answered = options.firstStart !== true;
  let state: SidecarState = answered ? "starting" : "first-start";
  let child: NodeChildProcess.ChildProcess | undefined;
  let startedAt: number | undefined;
  let failures = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  let stopping = false;
  let missed = 0;
  let why: string | undefined;

  const { file, args } = resolveCommand(options.pack);
  const env = {
    ...process.env,
    ...options.pack.runtime.start.env,
    ...options.env,
    PORT: String(options.port),
    HOST: "127.0.0.1",
    // Its output goes into its log, no terminal: no color codes in it.
    NO_COLOR: "1",
  };

  const scheduleRestart = (why: string) => {
    if (stopping) return;
    const delay = Math.min(backoff.maxMs, backoff.firstMs * 2 ** failures);
    failures += 1;
    state = "waiting";
    options.log(`runtime ${why}; starting it again in ${delay} ms`);
    restartTimer = setTimeout(spawn, delay);
  };

  function spawn() {
    if (stopping) return;
    state = answered ? "starting" : "first-start";
    NodeFS.mkdirSync(NodePath.dirname(options.logFile), { recursive: true });
    try {
      rotateLog(options.logFile);
    } catch {
      // Unrotatable log (e.g. transiently locked on Windows): keep appending.
    }
    const out = NodeFS.openSync(options.logFile, "a");
    const started = Date.now();
    startedAt = started;
    const proc = NodeChildProcess.spawn(file, args, {
      cwd: options.pack.dir,
      env,
      // A pipe it is stopped by on Windows, which also ends wherever this app ends.
      stdio: ["pipe", out, out],
      detached: !windows,
      windowsHide: true,
    });
    NodeFS.closeSync(out);
    proc.stdin?.on("error", () => {});
    child = proc;
    if (proc.pid !== undefined) {
      NodeFS.writeFileSync(options.pidFile, `${proc.pid}\n${options.pack.dir}\n${process.pid}\n`);
    }
    options.log(`runtime ${options.pack.runtime.version} started (pid ${proc.pid}) on ${origin}`);
    proc.once("error", (error) => options.log(`runtime did not start: ${error.message}`));
    proc.once("exit", (code, signal) => {
      if (child === proc) child = undefined;
      if (stopping) return;
      if (Date.now() - started > backoff.resetAfterMs) failures = 0;
      scheduleRestart(`exited (${signal ?? `code ${code}`})`);
    });
    const current = () => !stopping && child === proc;
    void (async () => {
      const timeoutMs = answered ? healthTimeoutMs : firstStartTimeoutMs;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (!current() || Date.now() >= deadline) break;
        const answer = await healthy(healthUrl, deadline - Date.now());
        if (answer.said !== undefined) why = answer.said;
        if (answer.ok) {
          if (!current()) return;
          answered = true;
          missed = 0;
          why = undefined;
          state = "ready";
          options.log(`runtime ready at ${origin}`);
          for (const waiter of readyWaiters) waiter.resolve();
          readyWaiters = [];
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (current()) {
        missed += 1;
        options.log(`runtime did not answer ${options.pack.runtime.health} in ${timeoutMs} ms${why ? `; it said: ${why}` : ""}`);
        await stopTree(proc, windows);
      }
    })();
  }

  spawn();

  return {
    origin,
    state: () => state,
    startedAt: () => startedAt,
    ready: () => {
      if (state === "ready") return Promise.resolve();
      if (stopping || state === "stopped") return Promise.reject(new Error("runtime stopped"));
      return new Promise<void>((resolve, reject) => readyWaiters.push({ resolve, reject }));
    },
    missed: () => (missed ? { times: missed, ...(why ? { why } : {}) } : undefined),
    stop: async () => {
      stopping = true;
      if (restartTimer) clearTimeout(restartTimer);
      for (const waiter of readyWaiters.splice(0)) waiter.reject(new Error("runtime stopped"));
      if (child) await stopTree(child, windows);
      NodeFS.rmSync(options.pidFile, { force: true });
      state = "stopped";
      options.log("runtime stopped");
    },
  };
}
