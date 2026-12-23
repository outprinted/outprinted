import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { availableParallelism, constants as os, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
// With their extension, as the engine's tests start this file under Node alone (engine.test.ts `STARTING`).
import { desktopApp, isDesktop } from "../../account/desktop.ts";
import type { Lift } from "./ahead.ts";
import { engineCode } from "../../shared/built.ts";
import { perProcess } from "@platform/shared/process.ts";
import { newIds, scrubbed, scrubbedBody, sendReport } from "@platform/shared/reporting.ts";
import { type Command, type Ran, runsAtOnce, type Started, startDirect } from "./direct.ts";
import { JOB_TIMEOUT, JobFailed, type Timed } from "./jobs.ts";
import { decode, encode } from "./values.ts";

/**
 * The server's end of the native engine (engine/): a C++ program kept
 * running beside the server, started with the server's first request
 * (box.ts `boxReady`) or the first job that asks for it, directly, as the
 * server itself runs, running untrusted jobs in isolated child processes
 * with crash, timeout, CPU, memory, file-size and orphan-process limits
 * (engine/platform). Its jobs are the core's native ones (an area of a
 * picture; `run`, which runs a program the box names, the slicer and
 * PDF reader: `engineRun`) and the geometry/CAD/print jobs; the box sends
 * them there (box.ts).
 *
 * It speaks frames over a Unix socket in its folder (engine/core/engine.hpp
 * says each): it says what it is first (`Hello`), a job is its name and its
 * arguments as values (values.ts) and its answer the same, a job stopped
 * is `{kill}`, and what the engine keeps by key
 * (held.ts) never crosses: a job names it, a file a run wrote the engine
 * reads where it was written (`holdFile`), and a file the store has is
 * handed to it once (`hold`). Each
 * job is held to its time by the engine, from its start (`started`: a
 * child's when the line gives it a place); one the engine does not answer
 * GRACE past it is taken for the engine lost, which is ended, every job of
 * it failing as one whose box did not carry it through (jobs.ts JobFailed,
 * `EngineFailed` with how the engine ended it where it did), as does every
 * job of an engine that ends by itself, and the next job starts another.
 *
 * It keeps this process alive only while a request someone waits on is
 * pending (its socket ref'd then, unref'd when none is, its process and
 * pipes never; work nobody asked for, `idle`, never): a server stopping, a
 * build prerendering the page, a script done, ends as it would without it,
 * and its end asks the engine to end (direct.ts).
 *
 * A job asked `idle` is work nobody waits on yet, made ahead of an ask
 * (ahead.ts): the engine's line starts its child only while nothing anyone
 * waits on waits or runs and the machine is not on its battery, at the
 * system's idle priority, and stops it where it is whenever such work comes
 * (engine/core/line.hpp); a pool job of it runs on the pool's idle thread
 * after the ones before it. Each is held to its time in the processor's
 * time it has had, not the clock's, which a machine busy with anything else
 * runs on while giving it none (engine/core/engine.hpp), so it is held to
 * no time here until an ask comes to wait on it (`lift`).
 *
 * Its children are forked by its own zygote, or, for a job a program of
 * another language runs, by that program's (a warm Python daemon, warm.ts),
 * which says it forks the job's children on a connection of its own
 * (`address`): the engine's line, limits and holding apply to them alike.
 *
 * An engine built from other sources than this server's is refused, with
 * what to do: it names itself by its sources' hash, which engine/setup.sh
 * builds it with, and the server knows the hash it was built with
 * (src/shared/built.ts `engineCode`, which every build writes in and every
 * process run from source is given as it starts), so an install with no
 * sources beside it, as a runtime pack is, is held to the same.
 */

/** What the engine says of itself, first, on each connection. */
interface Hello {
  /** What it names itself: `cad-engine <its sources' hash>`. */
  engine: string;
  /** Its folder: this user's, in shared memory or on disk (engine/platform `engine_folder`), or the one it was given (`startEngine`); its kept data is in `kept/` there, a key's file by its name. */
  folder: string;
  /** Where its runs' folders are made, its own, removed as it ends and, where it crashed, as the next engine starts. */
  runs: string;
}

/** A job the engine ended, or whose child ended before it answered: how (`end`: threw, crashed, timeout, overflow, stopped, not-held, unknown), and of a crash the signal or the exit code. */
class EngineFailed extends JobFailed {
  readonly end: string;
  readonly signal?: number;
  readonly code?: number;
  // Fields written out, not as the constructor's: the box's server runs this file as Node strips its types.
  constructor(message: string, end: string, signal?: number, code?: number) {
    super(message);
    this.end = end;
    this.signal = signal;
    this.code = code;
  }
}

/** What a child job runs as a run: the file it says what it says in, the most it may say there, bytes, the most it may add to its run's folder `dir`, bytes (and so the largest file it may write). */
interface RunOf {
  said: string;
  most: number;
  writes: number;
  dir: string;
}

/** How a job is asked. */
interface Asked {
  /** Someone waits on it: it does not wait behind a batch, and its child runs at the processor's normal priority with every core, a batch's at nice 10 with its share. */
  now?: boolean;
  /** Its child runs one at a time, after the one before it of its kind, with every core (print's slice: the slicer uses every core it is given). */
  alone?: boolean;
  /** Nobody waits on it yet: work made ahead of an ask, which waits for everything else (engine/core/line.hpp). */
  idle?: boolean;
  /** Its time, ms; a geometry job's where none is given (jobs.ts JOB_TIMEOUT). */
  timeout?: number;
  /** Stops it with whoever asked for it. */
  signal?: AbortSignal;
  /** A child job's run (`RunOf`). */
  run?: RunOf;
  /** Of work nobody waits on yet, a child whose start it is told (`Lift.start`), and that runs as asked work while an ask waits on it, held to its time from then as well as to the processor's time it started with (engine/core/engine.hpp `lift`). */
  lift?: Lift;
}

/** The engine, started: what it said of itself, its jobs asked, what it keeps handed and asked for, and its end. */
export interface Engine {
  hello: Hello;
  /** Where it listens: a program that forks a job's children connects there to say so (warm.ts). */
  address: string;
  /** A job's answer and how long it ran there; throws JobFailed with why it did not answer, an EngineFailed where the engine ended it. */
  compute(job: string, args: unknown[], asked?: Asked): Promise<Timed<unknown>>;
  /** `bytes` kept under `key`, for every job of every engine of the machine. */
  hold(key: string, bytes: Uint8Array): Promise<void>;
  /** The file a run wrote at `path` kept under `key` as `hold` keeps bytes, read there by the engine, so its bytes never cross: none there is kept as no bytes; false, and nothing kept, where what is there is no file, which the engine neither follows nor opens (a link, a pipe). */
  holdFile(key: string, path: string): Promise<boolean>;
  /** The keys among these it does not keep; those it keeps stay another hour. */
  lacking(keys: readonly string[]): Promise<string[]>;
  /** Whether the machine runs on its battery now, as the engine reads it, when it runs no work nobody waits on. */
  onBattery(): Promise<boolean>;
  /** When it has ended. */
  exited: Promise<void>;
  /** It ended now, and every job it ran with it. */
  end(): void;
}

/** How many of a batch's children run at once: what this machine's cores and memory take (direct.ts runsAtOnce). */
export const PLACES = runsAtOnce(availableParallelism(), totalmem());

/** What to do where the engine is not built, or is built from other sources than this server's. */
const setupHint = () => (isDesktop() ? "restart the app, or reinstall it if the problem persists" : "run `pnpm setup:engine`, which builds the engine from engine/ into .cache/engine");
/** What to do where the engine names other sources than this server's: one of the two is behind. */
const otherSourcesHint = () => (isDesktop() ? "restart the app, or reinstall it if the problem persists" : `${setupHint()}, or start the server again where its sources moved since it started`);

/** How long past a job's time the engine has to answer it before it is taken for lost, ms. */
const GRACE = 5_000;
/** How long the engine may take to say it is ready, ms. */
const START_TIME = 30_000;
/** The most of what a program kept running says that is kept, to say why it ended: the engine itself, and a warm daemon (warm.ts). */
export const KEPT_SAID = 4096;

/** The engine's install under a checkout. */
const installedUnder = (root: string) => join(root, ".cache", "engine");

/** The engine's program under `root`, where it is built; null where it is not. */
function engineProgram(root: string): string | null {
  const bin = join(installedUnder(root), "prefix", "bin", process.platform === "win32" ? "cad-engine.exe" : "cad-engine");
  try {
    accessSync(bin, constants.X_OK);
    return bin;
  } catch {
    return null;
  }
}

/**
 * The frames on a stream, each whole: a JSON head of the length its four
 * bytes say, and as many bytes after it as its `size` says. What has come
 * is kept as its pieces, joined once there is as much as the frame still
 * needs: a large answer comes in many pieces, which joined at each one were
 * copied over and over (a 6.6 MB STL, 140 ms).
 */
function frames(socket: Socket, each: (head: Record<string, unknown>, body: Buffer) => void): void {
  let pieces: Buffer[] = [];
  let have = 0;
  let need = 4;
  socket.on("data", (piece: Buffer) => {
    pieces.push(piece);
    have += piece.length;
    if (have < need) return;
    let held = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, have);
    need = 4;
    for (;;) {
      if (held.length < 4) break;
      const n = held.readUInt32BE(0);
      if (held.length < 4 + n) {
        need = 4 + n;
        break;
      }
      let head: Record<string, unknown>;
      try {
        head = JSON.parse(held.subarray(4, 4 + n).toString("utf8")) as Record<string, unknown>;
      } catch {
        // An engine that says what is no frame is no engine to go on with.
        return void socket.destroy();
      }
      const rawSize = head.size;
      if (rawSize !== undefined && (typeof rawSize !== "number" || !Number.isInteger(rawSize) || rawSize < 0)) {
        return void socket.destroy();
      }
      const size = typeof rawSize === "number" ? rawSize : 0;
      if (held.length < 4 + n + size) {
        need = 4 + n + size;
        break;
      }
      const body = held.subarray(4 + n, 4 + n + size);
      held = held.subarray(4 + n + size);
      each(head, body);
    }
    pieces = held.length ? [held] : [];
    have = held.length;
  });
}

const frame = (head: Record<string, unknown>, body?: Uint8Array): Buffer => {
  const text = Buffer.from(JSON.stringify(body ? { ...head, size: body.byteLength } : head));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length);
  return Buffer.concat(body ? [length, text, body] : [length, text]);
};

/**
 * Start a native `cad-engine` process from the install under `root`.
 * Pass `{ testing: true }` to enable compiled-in `standin.*` test jobs
 * (`--testing`); `folder` overrides the default engine directory, and `power`
 * supplies a test power-supply directory.
 */
export async function startEngine(root: string, { testing = false }: { testing?: boolean } = {}, { folder, power }: { folder?: string; power?: string } = {}): Promise<Engine> {
  const bin = engineProgram(root);
  if (!bin) throw new JobFailed(isDesktop() ? `The CAD engine is missing: ${setupHint()}.` : `The engine is not built: ${setupHint()}.`, 503);
  if (folder) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const args = ["--places", String(PLACES), ...(folder ? ["--in", folder] : []), ...(testing ? ["--testing"] : []), ...(power ? ["--power", power] : [])];
  const started = startDirect(realpathSync(bin), args);
  let said = "";
  started.stderr.setEncoding("utf8").on("data", (piece: string) => {
    said = (said + piece).slice(-KEPT_SAID);
  });
  started.stdin.on("error", () => undefined);
  const why = () => (said.trim() ? `: ${said.trim().split("\n").at(-1)}` : "");
  // It says where it listens once it does: `ready <path>`.
  const ready = await new Promise<{ at: string } | { not: string }>((done) => {
    const late = setTimeout(() => done({ not: `it did not start within ${START_TIME / 1000} s` }), START_TIME);
    const lines = createInterface({ input: started.stdout });
    lines.on("line", (line) => {
      if (!line.startsWith("ready ")) return;
      clearTimeout(late);
      lines.close();
      done({ at: line.slice("ready ".length) });
    });
    void started.exited.then(() => {
      clearTimeout(late);
      done({ not: `it ended as it started${why()}` });
    });
  });
  if ("not" in ready) {
    started.end();
    throw new JobFailed(`The engine did not start: ${ready.not}`, 503);
  }
  const engine = await connected(started, ready.at, why);
  const expected = `cad-engine ${engineCode()}`;
  if (engine.hello.engine !== expected) {
    engine.end();
    throw new JobFailed(`The engine is built from other sources than this server's (${engine.hello.engine}, not ${expected}): ${otherSourcesHint()}.`, 503);
  }
  return engine;
}

/** Engine crash reports already sent by this process, keyed by version and title so a crash loop reports once. */
const reportedCrashes = perProcess("engine-crash-reports", () => new Set<string>());

/** Report an unexpected death of the engine's own process during a build, respecting Settings' reports switch. */
async function reportEngineCrash(started: Started, why: () => string, lostJob: string | undefined, jobs: readonly string[], engineVersion: string | undefined): Promise<void> {
  // Wait briefly for stderr to flush and exit status to settle without delaying callers' rejection.
  await Promise.race([started.exited, new Promise((done) => setTimeout(done, 200))]);
  const desktop = await desktopApp();
  if (!desktop?.reports?.on) return;
  const version = desktop.app ?? "unknown";
  const system = desktop.system ?? `${process.platform}-${process.arch}`;
  const exit = started.exit();
  const rawWhy = why().replace(/^:\s*/, "");
  const detail = lostJob
    ? `stopped answering ${lostJob} in time`
    : rawWhy || (exit?.signal ? `exited with signal ${exit.signal}` : exit?.code != null ? `exited with code ${exit.code}` : "ended unexpectedly");
  const homes = [homedir()];
  const reason = scrubbed(detail, homes).slice(0, 2000);
  const title = scrubbed(`The engine ended during a build: ${detail}`, homes).slice(0, 200);
  const key = `${version}\0${title}`;
  if (reportedCrashes.has(key)) return;
  reportedCrashes.add(key);
  const body = scrubbedBody(
    {
      step: "during a build",
      reason,
      ...(jobs.length ? { jobs: jobs.join(", ") } : {}),
      ...(engineVersion ? { engine: engineVersion } : {}),
    },
    homes,
  );
  if (!(await sendReport(desktop.reports.to, { ...newIds(), kind: "bug", version, system, title, body }))) reportedCrashes.delete(key);
}

/** The engine at `socketPath`, connected and its hello read. */
function connected(started: Started, socketPath: string, why: () => string): Promise<Engine> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const pending = new Map<number, { job?: string; resolve: (head: Record<string, unknown>, body: Buffer) => void; reject: (e: Error) => void; started: () => void }>();
    /** The requests pending that someone waits on: all but those of work nobody asked for. */
    let waited = 0;
    let last = 0;
    let gone: string | undefined;
    let stopped = false;
    let lostJob: string | undefined;
    let hello: Hello | undefined;
    const exited = new Promise<void>((done) => {
      const over = () => {
        if (gone !== undefined) return;
        gone = `The engine ended${why()}`;
        const active = !stopped && pending.size > 0 ? [...new Set([...pending.values()].map((p) => p.job).filter((j): j is string => Boolean(j)))] : undefined;
        socket.destroy();
        started.end();
        for (const p of pending.values()) p.reject(new JobFailed(gone, 503));
        pending.clear();
        reject(new JobFailed(gone, 503));
        done();
        if (active !== undefined) void reportEngineCrash(started, why, lostJob, active, hello?.engine);
      };
      void started.exited.then(over);
      socket.on("close", over);
      socket.on("error", () => over());
    });
    /**
     * A request sent, answered by the frame that names its id. A job's
     * engine is taken for lost where it has not answered `late` ms (and a
     * grace) after it said the job started: a child waits in the line
     * first, for as long as the jobs before it take. One of work nobody
     * asked for (`idle`) keeps nothing waiting on the engine, and is held to
     * no time here, until an ask waits on it (`lift`): from then it is, as
     * the engine holds it.
     */
    const ask = (head: Record<string, unknown>, body?: Uint8Array, { signal, late, lift }: { signal?: AbortSignal; late?: number; lift?: Lift } = {}) =>
      new Promise<{ head: Record<string, unknown>; body: Buffer }>((done, fail) => {
        if (gone !== undefined) return fail(new JobFailed(gone, 503));
        const id = ++last;
        const job = typeof head.job === "string" ? head.job : undefined;
        const stop = () => socket.write(frame({ kill: id }));
        let lost: ReturnType<typeof setTimeout> | undefined;
        let begun = false;
        let waits = head.idle !== true;
        const watch = () => {
          clearTimeout(lost);
          if (late !== undefined && begun && waits)
            lost = setTimeout(() => {
              lostJob = job ?? "request";
              started.end();
            }, late + GRACE);
        };
        if (waits) waited++;
        const unlift = lift?.onChange((asked) => {
          if (asked === waits || !begun) return;
          waits = asked;
          waited += asked ? 1 : -1;
          if (asked) socket.ref();
          else queueMicrotask(idle);
          watch();
          socket.write(frame(asked ? { lift: id } : { drop: id }));
        });
        const settle = () => {
          clearTimeout(lost);
          unlift?.();
          if (waits) waited--;
          signal?.removeEventListener("abort", stop);
          // Settled as it leaves `pending`, or just after: the process waits on the engine while anything does.
          queueMicrotask(idle);
        };
        pending.set(id, {
          job,
          resolve: (h, b) => {
            settle();
            done({ head: h, body: b });
          },
          reject: (e) => {
            settle();
            fail(e);
          },
          started: () => {
            begun = true;
            lift?.start();
            watch();
          },
        });
        signal?.addEventListener("abort", stop, { once: true });
        if (waits) socket.ref();
        socket.write(frame({ ...head, id }, body));
        if (signal?.aborted) stop();
      });
    /** The socket let go of where nothing waits on the engine. */
    const idle = () => {
      if (waited === 0) socket.unref();
    };
    frames(socket, (head, body) => {
      if (!hello) {
        hello = head.hello as Hello;
        idle();
        resolve({
          hello,
          address: socketPath,
          compute: async (job, args, asked = {}) => {
            const timeout = asked.timeout ?? JOB_TIMEOUT;
            const { head: h, body: b } = await ask({ job, timeout, ...(asked.now ? { now: true } : {}), ...(asked.idle ? { idle: true } : {}), ...(asked.alone ? { alone: true } : {}), ...(asked.run ? { run: asked.run } : {}) }, encode(args), { signal: asked.signal, late: timeout, ...(asked.idle && asked.lift ? { lift: asked.lift } : {}) });
            if (typeof h.failed === "string") throw new EngineFailed(h.failed, String(h.end), h.signal as number | undefined, h.code as number | undefined);
            return { result: decode(b), ms: h.ms as number };
          },
          hold: async (key, bytes) => {
            const { head: h } = await ask({ hold: key }, bytes);
            if (typeof h.failed === "string") throw new JobFailed(h.failed, 503);
          },
          holdFile: async (key, path) => {
            const { head: h } = await ask({ hold: key, from: path });
            if (typeof h.failed === "string") throw new JobFailed(h.failed, 503);
            return h.file !== false;
          },
          lacking: async (keys) => ((await ask({ lacking: keys })).head.lacks as string[]) ?? [],
          onBattery: async () => (await ask({ power: true })).head.battery === true,
          exited,
          end: () => {
            stopped = true;
            started.end();
          },
        });
        return;
      }
      const id = head.id as number;
      const p = pending.get(id);
      if (!p) return;
      if (head.started === true) return p.started();
      pending.delete(id);
      p.resolve(head, body);
    });
  });
}

/** This process's engines, keyed by root, testing mode, and folder, each started at the first ask. */
const engines = perProcess("engines", () => new Map<string, Promise<Engine>>());

/** This process's engine for `root` (and optional testing mode / folder): returns the live engine or starts one. */
export function engineOn(root: string, { testing = false }: { testing?: boolean } = {}, folder?: string): Promise<Engine> {
  const key = JSON.stringify([root, testing, folder ?? null]);
  const known = engines.get(key);
  if (known) return known;
  const starting = startEngine(root, { testing }, { folder });
  engines.set(key, starting);
  // One that ended, or never started, is started again by the next job.
  void starting.then(
    (engine) => engine.exited.then(() => engines.get(key) === starting && engines.delete(key)),
    () => engines.get(key) === starting && engines.delete(key),
  );
  return starting;
}

/** The file a run says what it says in, in its run's folder: one the engine runs (`engineRun`), or a warm daemon (warm.ts). */
export const SAID = ".cad-said";

/**
 * At most `max` bytes of the file a run said what it said in, as UTF-8;
 * empty where there is no file there. The run's folder is the program's to
 * write, so a link it left in the file's place is not followed — this
 * process would say whatever file of its own the link names, as a build's
 * error once did — nor a pipe opened, which would hold this process waiting
 * for a writer for good, as runner.ts wroteAt reads the file a run wrote.
 */
export function readSaid(path: string, max: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "";
    const buf = Buffer.alloc(Math.min(max, stat.size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** How a run ended (direct.ts Ran), without what it said. */
type End = Pick<Ran, "end" | "code" | "signal" | "error">;

/**
 * A job made ahead (`idle`) that the system killed (SIGKILL) as an end of
 * the machine's, not the program's: such work is the first the kernel ends
 * where memory runs out (engine/platform's `idle` limits: oom_score_adj
 * 1000), whatever it takes itself, so it ended for what else ran. Said as a
 * run that did not finish (runner.ts `unfinished`), which nothing keeps as
 * the program's answer: the ask runs it again, where a SIGKILL is the
 * program's, as it is of a run someone waits on. A parameter sweep made
 * ahead beside a full check read two such kills as the part's faults, and
 * check_params answered them.
 */
function killedAhead(r: End, idle: boolean | undefined): End {
  return idle && r.signal === os.signals.SIGKILL ? { end: "failed", code: null, error: "ended by the system, which ends work made ahead first where memory runs out" } : r;
}

const STOPPED: End = { end: "stopped", code: null, error: "The operation was aborted" };

/** A run's end for writing more in its run's folder than it may (`writes`, bytes), in the words its caller says it in after its subject. */
const wroteMore = (writes: number) => `wrote more than ${Math.ceil(writes / 2 ** 20)} MB in its run's folder`;

/** How a job that did not answer ended, as a run that did not end by itself: `failed` words its end with the code it ended with, and `writes` is the most it could write. */
function unfinished(e: unknown, failed: (code: number | null) => string, writes: number): End {
  const f = e instanceof EngineFailed ? e : undefined;
  if (f?.end === "timeout") return { end: "timeout", code: null, error: failed(null) };
  if (f?.end === "stopped") return STOPPED;
  if (f?.end === "overflow") return { end: "overflow", code: null, error: "stderr maxBuffer length exceeded" };
  if (f?.end === "wrote") return { end: "wrote", code: null, error: wroteMore(writes) };
  if (f?.end === "crashed") return f.signal ? { end: "exited", code: null, signal: f.signal, error: failed(null) } : { end: "exited", code: f.code ?? null, error: failed(f.code ?? null) };
  return { end: "failed", code: null, error: e instanceof Error ? e.message : String(e) };
}

/**
 * A child job answered with how its process ended (`{code, signal}`, and
 * `overflow` where the engine held its stdout to the most it may say): the
 * core's `run` (`engineRun`), and a job a program of another language forks
 * (warm.ts). How it ended, as a run's end, and how long it ran where it
 * answered; `failed` words an end with the code it ended with.
 */
export async function childEnd(engine: Promise<Engine>, job: string, args: unknown[], asked: Asked & { run: RunOf }, failed: (code: number | null) => string): Promise<{ end: End; ms?: number }> {
  if (asked.signal?.aborted) return { end: STOPPED };
  try {
    const { result, ms } = await (await engine).compute(job, args, asked);
    const { code, signal, overflow } = result as { code: number; signal: number; overflow?: boolean };
    if (overflow) return { end: { end: "overflow", code: null, error: "stdout maxBuffer length exceeded" }, ms };
    // A file of more than it may write ended it, where the system holds a file to that (engine/platform Limits `files`).
    if (signal && signal === os.signals.SIGXFSZ) return { end: { end: "wrote", code: null, error: wroteMore(asked.run.writes) }, ms };
    if (signal) return { end: killedAhead({ end: "exited", code: null, signal, error: failed(null) }, asked.idle), ms };
    return { end: { end: "exited", code, ...(code === 0 ? {} : { error: failed(code) }) }, ms };
  } catch (e) {
    return { end: killedAhead(unfinished(e, failed, asked.run.writes), asked.idle) };
  }
}

/** The file a program run by the core's `run` writes its stdout to, in its run's folder, named for the run (`engineRun`). */
const STDOUT = ".cad-stdout";

/** A program a box runs (direct.ts Command): in a child held to its time and to what it may say on each stream and add to its run's folder, waiting in the line as a job `now` or `alone` does (Asked). */
interface EngineRun extends Command {
  timeout: number;
  maxOutput: number;
  maxWritten: number;
  now?: boolean;
  /** Work nobody waits on yet (Asked `idle`), and how an ask that comes to wait on it lifts it (Asked `lift`). */
  idle?: boolean;
  lift?: Lift;
  alone?: boolean;
  signal?: AbortSignal;
}

/**
 * Run an external program (OrcaSlicer, PDF reader) via the core `run` job
 * (engine/core/program.hpp) within its timeout, output, and write limits.
 */
export async function engineRun(engine: Promise<Engine>, r: EngineRun): Promise<Ran> {
  const t0 = performance.now();
  // Files of its own so two runs sharing a folder never collide, and Windows lets no other open a file one writes.
  const own = randomUUID().slice(0, 8);
  const said = join(r.run, `${SAID}-${own}`);
  const out = join(r.run, `${STDOUT}-${own}`);
  // Node's words for a command that did not exit with 0: the command line, to its first line break.
  const failed = () => `Command failed: ${r.bin} ${r.args.join(" ")}`.split("\n")[0];
  const env = Object.entries(r.env).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));
  const program = { bin: r.bin, args: r.args, env, dir: r.run, stdout: out, most: r.maxOutput };
  const { end, ms } = await childEnd(engine, "run", [program], { ...(r.idle ? { idle: true, ...(r.lift ? { lift: r.lift } : {}) } : { now: r.now }), alone: r.alone, timeout: r.timeout, signal: r.signal, run: { said, most: r.maxOutput, writes: r.maxWritten, dir: r.run } }, failed);
  return { ...end, stdout: readSaid(out, r.maxOutput), stderr: readSaid(said, r.maxOutput), ms: Math.round(ms ?? performance.now() - t0) };
}
