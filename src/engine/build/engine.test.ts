import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { availableParallelism, constants, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { join } from "node:path";
import { pngOf } from "./standin.testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { engineCode } from "../../shared/built";
import { ROOT } from "../../shared/env";
import { type Engine, engineOn, engineRun, PLACES, startEngine } from "./engine";
import { NOT_HELD } from "./held";
import { cpuOf, processesNow, processOf, statesOf } from "./processes.testing";

/**
 * The native engine (engine/, engine.ts), started with `--testing` to enable
 * the compiled-in `standin.*` test jobs (engine/testing/standin.cpp): job
 * isolation (crash, abort, timeout, queuing, idle preemption, kept data,
 * Job::run via engine/testing/program.cpp, post-answer work, parent-death
 * cleanup, inherited fd cleanup, and run-folder write limits). Core picture
 * and zip/3MF tests live in engine/core/.
 */

const execFileAsync = promisify(execFile);

/** Whether a user here may make namespaces of their own, in which a test mounts the shared memory a container has (`unshare`). */
const NAMESPACES = spawnSync("unshare", ["--user", "--map-root-user", "--mount", "true"]).status === 0;

/** Enable the compiled-in `standin.*` test jobs (`--testing`). */
const TESTING = { testing: true } as const;

/** What a server as a process of its own runs first: given the sources' hash its engine must say, as a process run from source is (scripts/import-hooks.ts), and this file's startEngine. */
const STARTING = `globalThis.__APP_ENGINE__ = ${JSON.stringify(engineCode())};
const { startEngine } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src", "engine", "build", "engine.ts")).href)});`;

/** Linux, whose kernel exposes /proc; Windows, which has neither /proc nor ps. */
const LINUX = process.platform === "linux";
const WINDOWS = process.platform === "win32";

/** The tests' stand-in program (engine/testing/program.cpp), as the setup installs it. */
const PROGRAM = join(ROOT, ".cache", "engine", "prefix", "bin", WINDOWS ? "standin.exe" : "standin");

/** The stand-in program's lines of processes (engine/testing/program.cpp `processes`), by pid: whether it is suspended, and its time of the processor, ms. */
const processLines = (lines: string[]) =>
  new Map(
    lines.filter(Boolean).map((line) => {
      const [pid, suspended, ms] = line.split(" ").map(Number);
      return [pid, { stopped: suspended === 1, ms }] as const;
    }),
  );

/** On Windows, each of `pids` the system lists, as the stand-in program reads them. */
const listed = (pids: number[]) => processLines(execFileSync(PROGRAM, { input: `processes ${pids.join(" ")}`, encoding: "utf8" }).split("\n"));

/**
 * On Windows, the system's list read many times a second, as /proc is read:
 * by one stand-in program kept running (`watch`), sent each reading's pids,
 * since a process started for each reading takes a busy machine longer to
 * start than the job it watches runs.
 */
function watcher() {
  const reader = spawn(PROGRAM, ["watch"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const waiting: Array<(lines: string[]) => void> = [];
  let lines: string[] = [];
  let rest = "";
  reader.stdout.setEncoding("utf8").on("data", (more: string) => {
    const all = (rest + more).split("\n");
    rest = all.pop() ?? "";
    for (const line of all) {
      if (line !== ".") lines.push(line);
      else {
        waiting.shift()?.(lines);
        lines = [];
      }
    }
  });
  return {
    read: (pids: number[]) =>
      new Promise<ReturnType<typeof processLines>>((done) => {
        waiting.push((got) => done(processLines(got)));
        reader.stdin.write(`${pids.join(" ")}\n`);
      }),
    end: () => reader.stdin.end(),
  };
}

/** The processes whose command line holds this argument, and those whose parent is `parent`. */
const processes = (which: { holding?: string; parent?: number }): number[] =>
  processesNow()
    .filter((p) => (!which.holding || p.args.includes(which.holding)) && (!which.parent || p.ppid === which.parent))
    .map((p) => p.pid);

/** Whether every one of `pids` is stopped: on macOS asked of ps once for them alone, as a check every few milliseconds needs, and on Windows of the system's list. */
const stoppedAll = (pids: number[]): boolean => {
  if (LINUX) return pids.every(stopped);
  if (WINDOWS) {
    const now = listed(pids);
    return pids.every((pid) => now.get(pid)?.stopped);
  }
  const now = statesOf(pids);
  return pids.every((pid) => now.get(pid)?.state[0] === "T");
};

/** A process's state, its letter (T: stopped): from /proc on Linux, from ps on macOS, from the system's list on Windows (T or S). */
const stateOf = (pid: number) => (LINUX ? readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] : WINDOWS ? (listed([pid]).get(pid)?.stopped ? "T" : "S") : processOf(pid)?.state[0]);

/**
 * Whether a process is stopped, or has the stop it was sent pending, which
 * each of its threads takes before it runs again: a child at the idle
 * priority on a machine that is busy may not run for a while, and stays
 * runnable meanwhile. On macOS, whose ps says no signal pending, the stop
 * itself.
 */
const stopped = (pid: number): boolean => {
  if (!LINUX) return stoppedAll([pid]);
  if (stateOf(pid) === "T") return true;
  const pending = /ShdPnd:\s+([0-9a-f]+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? "0";
  return (BigInt(`0x${pending}`) & (1n << BigInt(constants.signals.SIGSTOP - 1))) !== 0n;
};

/** The pid kept by the stand-in's `spin` child. */
const hostPid = (kept: Buffer): number => kept.readUInt32LE(0);

/** Until `done` holds, at most `ms`; whether it did. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (const t0 = performance.now(); performance.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) if (done()) return true;
  return done();
}

/** The machine's cores. */
const CORES = availableParallelism();

/** An engine's kept data: `kept/` in its folder, a key's file there by its name. */
const keptIn = (engine: Engine) => join(engine.hello.folder, "kept");

/** A picture of a few pixels, for a job of the core's. */
const PNG = await pngOf(new Uint8Array(36).fill(200), 4, 3, 3);

describe("the engine", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await startEngine(ROOT, TESTING);
  });
  afterAll(() => engine?.end());

  const job = (name: string, args: unknown[] = [], asked = {}) => engine.compute(`standin.${name}`, args, asked);
  const since = (t0: number) => performance.now() - t0;

  // SIGKILL as the kernel sends it where memory runs out, which kills work made ahead first (its oom_score_adj 1000).
  it.skipIf(WINDOWS)("says a program made ahead that the system killed ended by the machine, and one someone waits on killed by its own doing", async () => {
    const killed = async (idle: boolean) => {
      const run = mkdtempSync(join(tmpdir(), "cad-killed-"));
      try {
        return await engineRun(Promise.resolve(engine), { bin: "/bin/sh", args: ["-c", "kill -KILL $$"], env: { PATH: "/usr/bin:/bin" }, run, timeout: 30_000, maxOutput: 1 << 16, maxWritten: 1 << 20, ...(idle ? { idle: true } : {}) });
      } finally {
        rmSync(run, { recursive: true, force: true });
      }
    };
    expect(await killed(true)).toMatchObject({ end: "failed", code: null, error: expect.stringContaining("ends work made ahead first") });
    expect(await killed(false)).toMatchObject({ end: "exited", code: null, signal: constants.signals.SIGKILL });
  });

  it("fails a job whose child crashes in the signal's name, and answers the next", async () => {
    await expect(job("crash", [], { now: true })).rejects.toThrow("standin.crash failed: its process ended on SIGSEGV");
    await expect(job("throw", ["refused"], { now: true })).rejects.toThrow("refused");
    expect((await job("sleep", [1], { now: true })).result).toBe("slept");
  });

  it("ends a job its signal stops at once, its place freed with its child", async () => {
    const stop = new AbortController();
    const sleeping = job("sleep", [20_000], { signal: stop.signal });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = performance.now();
    stop.abort();
    await expect(sleeping).rejects.toThrow("standin.sleep was stopped");
    expect(since(t0)).toBeLessThan(1000);
    // Every place is free again: a batch as large as the places all start at once, none of them waiting for another to end, which would end a whole sleep after it; however long a busy machine takes to start a child.
    const ends: number[] = [];
    await Promise.all(Array.from({ length: PLACES }, () => job("sleep", [5000]).finally(() => ends.push(performance.now()))));
    expect(Math.max(...ends) - Math.min(...ends)).toBeLessThan(5000);
  });

  it("ends a job past its time", async () => {
    const t0 = performance.now();
    await expect(job("sleep", [20_000], { timeout: 300 })).rejects.toThrow("standin.sleep ran past 0.3 s and was stopped");
    // Long before the 20 s it would sleep: a busy Windows takes seconds to start a child and to end it.
    expect(since(t0)).toBeLessThan(10_000);
  });

  it("starts a job someone waits on at once while a batch takes every place, with every core and the processor's normal priority; a batch's children at nice 10 (on Windows the normal priority), never only when the machine is idle, with their share", async () => {
    // By the order they answer in, as how soon a child starts is the machine's.
    let freed = false;
    const batch = [job("sleep", [3000]).finally(() => (freed = true)), ...Array.from({ length: PLACES - 1 }, () => job("sleep", [5000]))];
    const now = await job("started", [], { now: true });
    expect(freed).toBe(false);
    expect(now.result).toMatchObject({ idle: false, nice: 0, threads: CORES, tbb: CORES });
    // It waits for the first place free, while the rest of the batch runs beside it.
    const queued = await job("started");
    expect(freed).toBe(true);
    expect(queued.result).toMatchObject({ idle: false, nice: WINDOWS ? 0 : 10, threads: Math.max(1, Math.floor(CORES / PLACES)), tbb: Math.max(1, Math.floor(CORES / PLACES)) });
    await Promise.all(batch);
  });

  it("counts a child's time from its turn: one that waited behind every place has the whole of it", async () => {
    const taken = Array.from({ length: PLACES }, () => job("sleep", [1500]));
    // Less time than it waits and runs together.
    await expect(job("sleep", [1000], { timeout: 2000 })).resolves.toMatchObject({ result: "slept" });
    await Promise.all(taken);
  });

  it("runs a child that runs alone one at a time, after the one before it, with every core at the processor's normal priority, a batch's beside it; one stopped before its turn is taken from the line", async () => {
    // By the order they answer in: how soon a child starts is the machine's (Windows starts a process in tens of milliseconds, and a busy one in seconds).
    const t0 = performance.now();
    let firstDone = false;
    const first = job("sleep", [3000], { alone: true }).finally(() => (firstDone = true));
    const stop = new AbortController();
    const stopped = job("sleep", [20_000], { alone: true, signal: stop.signal });
    const third = job("started", [], { alone: true }).then((r) => ({ ...r, afterFirst: firstDone }));
    await job("sleep", [0]);
    expect(firstDone).toBe(false);
    stop.abort();
    await expect(stopped).rejects.toThrow("standin.sleep was stopped");
    const ran = await third;
    expect(ran.result).toMatchObject({ nice: 0, threads: CORES });
    expect(ran.afterFirst).toBe(true);
    expect(since(t0)).toBeLessThan(15_000);
    await first;
  });

  it("keeps what it is handed, and what a child keeps, for a job on its pool and a child to read by key", async () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) % 256);
    const key = createHash("sha256").update(bytes).update(String(Math.random())).digest("hex");
    const sum = bytes.reduce((s, v) => s + v, 0);
    expect(await engine.lacking([key])).toEqual([key]);
    await engine.hold(key, bytes);
    expect(await engine.lacking([key])).toEqual([]);
    expect(readFileSync(join(keptIn(engine), key))).toEqual(Buffer.from(bytes));
    const named = { held: "bytes", key };
    expect([(await job("sum", [named])).result, (await job("sumApart", [named])).result]).toEqual([{ sum, size: bytes.length }, { sum, size: bytes.length }]);
    const other = createHash("sha256").update(key).digest("hex");
    await expect(job("sum", [{ held: "bytes", key: other }])).rejects.toThrow(`${NOT_HELD} ${other}`);
    await job("keep", [other, bytes.subarray(0, 10)]);
    expect((await job("sum", [{ held: "bytes", key: other }])).result).toEqual({ sum: bytes.subarray(0, 10).reduce((s, v) => s + v, 0), size: 10 });
  });

  it("lets a job ask another job as a half asks another half's: a pool job's on its thread, reading what it reads of the kept data, a child's in a child of its own", async () => {
    const bytes = Uint8Array.from({ length: 1_000 }, (_, i) => i % 251);
    const key = createHash("sha256").update(bytes).update(String(Math.random())).digest("hex");
    await engine.hold(key, bytes);
    expect((await job("asks", ["standin.sum", [{ held: "bytes", key }]])).result).toEqual({ sum: bytes.reduce((s, v) => s + v, 0), size: bytes.length });
    // What the job it asked threw is the asker's: a key not held among it, which the asker's asker hands.
    const other = createHash("sha256").update(key).digest("hex");
    await expect(job("asks", ["standin.sum", [{ held: "bytes", key: other }]])).rejects.toThrow(`${NOT_HELD} ${other}`);
    expect((await job("asks", ["standin.sleep", [1]])).result).toBe("slept");
    await expect(job("asks", ["standin.crash", []])).rejects.toThrow("standin.crash failed: its process ended on SIGSEGV");
    await expect(job("asks", ["standin.nothing", []])).rejects.toThrow("no job standin.nothing in the engine");
  });

  it("runs a program of its install for a pool job as it runs one a run names: its input on its stdin, its stdout answered, no environment, in a run's folder of its own that goes with it, at once while a batch takes every place; what it said on stderr in its failure, ended with the job, and none for a child's job", async () => {
    const [words, env, folder, wrote] = ((await job("runs", ["standin", "echo the words"])).result as string).split("\n");
    // On Windows SystemRoot alone, without which a program there may not start (platform/windows `environment_of`).
    expect([words, env, wrote]).toEqual(["the words", `env ${WINDOWS ? 1 : 0}`, "wrote 1"]);
    expect(folder.slice(3).replaceAll("\\", "/").startsWith(`${engine.hello.runs.replaceAll("\\", "/")}/`)).toBe(true);
    expect(existsSync(folder.slice(3))).toBe(false);
    await expect(job("runs", ["standin", "fail it went wrong"])).rejects.toThrow("standin exited (3): it went wrong");
    await expect(job("runs", ["../bin/standin", "echo"])).rejects.toThrow("no program of the engine's install is named ../bin/standin");
    await expect(job("runsApart", ["standin", "echo"])).rejects.toThrow("a child's job runs no program of the engine's: standin");
    // As its job runs, which takes no place: a batch's job's program starts while a batch's children take every place, and answers before any of them lets its place go.
    let freed = false;
    const taken = Array.from({ length: PLACES }, () => job("sleep", [4000]).finally(() => (freed = true)));
    await new Promise((r) => setTimeout(r, 100));
    await job("runs", ["standin", "echo at once"]);
    expect(freed).toBe(false);
    await Promise.all(taken);
    // Ended with its job, long before the minute it would sleep: a busy Windows takes seconds to start a child and to end it.
    const t0 = performance.now();
    await expect(job("runs", ["standin", "sleep"], { timeout: 500 })).rejects.toThrow("standin.runs ran past 0.5 s and was stopped");
    expect(since(t0)).toBeLessThan(10_000);
    expect(await until(() => processes({ holding: PROGRAM }).length === 0, 2000)).toBe(true);
  });

  it("runs work nobody waits on only when nothing else would, the first the system ends for memory, its pool jobs on a thread of their own, and only once nothing anyone waits on is in the line", async () => {
    // macOS ends what it ends for memory by its own measure, with no score a process is given.
    expect((await job("started", [], { idle: true })).result).toMatchObject({ idle: true, nice: 19, ...(LINUX ? { oom: 1000 } : {}), threads: Math.max(1, Math.floor(CORES / PLACES)) });
    expect([(await job("startedPool", [], { idle: true })).result, (await job("startedPool")).result]).toEqual([{ idle: true, threads: 1 }, { idle: false, threads: CORES }]);
    const t0 = performance.now();
    const batch = job("sleep", [600]);
    await new Promise((r) => setTimeout(r, 100));
    await job("started", [], { idle: true });
    expect(since(t0)).toBeGreaterThanOrEqual(600);
    await batch;
  });

  it("stops work nobody waits on where it is while a job someone waits on runs, and lets it go on after: from the asked job's start to its answer, it gets none of the processor, the clock's three ticks at most", { timeout: 60_000 }, async () => {
    const key = () => createHash("sha256").update(String(Math.random())).digest("hex");
    const pidOf = (k: string) => hostPid(readFileSync(join(keptIn(engine), k)));
    // On Windows the system's list read many times a second by one reader kept running, started first: a process
    // started for each reading, as a busy Windows takes a second or more to start one, let the spinners end before the
    // asked job started.
    const reader = WINDOWS ? watcher() : undefined;
    try {
      if (reader) await reader.read([process.pid]);
      // Every place of work nobody waits on spins for 2 s, on its share of the cores: the machine full.
      const SPIN = 2000;
      const keys = Array.from({ length: PLACES }, key);
      const idle = keys.map((k) => job("spin", [SPIN, k], { idle: true }));
      while ((await engine.lacking(keys)).length) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 200));
      const pids = keys.map(pidOf);
      /** Each one's state, its letter (T: stopped): on Windows of the list the reader reads. */
      const states = async () => {
        if (!reader) return pids.map(stateOf);
        const now = await reader.read(pids);
        return pids.map((pid) => (now.get(pid)?.stopped ? "T" : "S"));
      };
      expect(await states()).not.toContain("T");
      /** Whether every one of `of` is stopped, and each one's time of the processor, seen stopped before and after it is read: on Windows the system's list read once, and on macOS one ps of them, both at one moment. On macOS a reading of ps's whole list, then ps for each one's time, then the list again took longer than the asked job runs, and saw none of it. */
      const seenNow = async (of: number[] = pids): Promise<{ stopped: boolean; cpu: number[] }> => {
        if (reader) {
          const now = await reader.read(of);
          return { stopped: of.every((pid) => now.get(pid)?.stopped), cpu: of.map((pid) => now.get(pid)?.ms ?? 0) };
        }
        if (!LINUX) {
          const now = statesOf(of);
          return { stopped: of.every((pid) => now.get(pid)?.state[0] === "T"), cpu: of.map((pid) => now.get(pid)?.ms ?? 0) };
        }
        const before = stoppedAll(of);
        const times = of.map(cpuOf);
        return { stopped: before && stoppedAll(of), cpu: times };
      };
      /** Those of them whose process is there still. */
      const there = async () => {
        if (reader) {
          const now = await reader.read(pids);
          return pids.filter((pid) => now.has(pid));
        }
        const listed = new Set(processesNow().map((p) => p.pid));
        return pids.filter((pid) => listed.has(pid));
      };
      await seenNow();
      // While the asked job runs, its 300 ms on every core, every one of them is stopped: from its start, its pid kept, to the last they are seen stopped before its answer (the engine lets them go on as it ends, before this process hears of it), none of them runs, and that is a third of its run at least. The bound is the processor's, not the asked job's time against its time alone: on a machine the other tests load, that moves by half from one moment to the next.
      const askedKey = key();
      let answered = false;
      const running = job("spin", [300, askedKey], { now: true }).finally(() => (answered = true));
      while ((await engine.lacking([askedKey])).length) await new Promise((r) => setTimeout(r, 5));
      const t0 = performance.now();
      // Those still spinning as it starts, stopped before it started, so none of them ends meanwhile: a busy Windows
      // starts each child in its time, and the first spinners may have spun their 2 s before the last started.
      const spinning = await there();
      expect(spinning.length).toBeGreaterThan(0);
      const first = await seenNow(spinning);
      expect(first.stopped).toBe(true);
      const from = first.cpu;
      let seen = { ms: 0, cpu: from };
      while (!answered) {
        await new Promise((r) => setTimeout(r, 10));
        const ms = performance.now() - t0;
        const now = await seenNow(spinning);
        if (now.stopped) seen = { ms, cpu: now.cpu };
      }
      const beside = ((await running).result as { wall: number }).wall;
      expect(seen.ms).toBeGreaterThanOrEqual(100);
      expect(Math.max(...spinning.map((_, i) => seen.cpu[i] - from[i]))).toBeLessThanOrEqual(30);
      await new Promise((r) => setTimeout(r, 200));
      expect(await states()).not.toContain("T");
      // They go on where they were, and end.
      const walls = (await Promise.all(idle)).map((r) => (r.result as { wall: number }).wall);
      expect(spinning.map((pid) => walls[pids.indexOf(pid)]).every((w) => w >= SPIN + beside * 0.9)).toBe(true);
    } finally {
      reader?.end();
    }
  });

  it("holds a child of work nobody waits on to the processor's time it has had, not the clock's: one the machine gives none of it past its time goes on to its end; one that spins past its time on the cores it is given is ended, by the system or where it may not by the engine, in its own code or in the system's calls, and so is one a pool job of such work asks for, held to its asker's time", { timeout: 60_000 }, async () => {
    const key = () => createHash("sha256").update(String(Math.random())).digest("hex");
    /** A child of work nobody waits on's processor time, s, for its time: that time on each core it is given, whole seconds. */
    const processor = (ms: number) => Math.ceil((ms * Math.max(1, Math.floor(CORES / PLACES))) / 1000);
    /** A process stopped where it is from outside the engine, every thread of it, or let go on: on Windows by the stand-in program. */
    const held = (pid: number, stop: boolean) => (WINDOWS ? execFileSync(PROGRAM, { input: `${stop ? "suspend" : "resume"} ${pid}` }) : process.kill(pid, stop ? "SIGSTOP" : "SIGCONT"));
    // Stopped for longer than its time, as a machine busy with other work runs nothing at the idle priority. Seen to
    // start once it has kept its pid, and stopped then: on a loaded machine the test may see it only once it has ended
    // (a wall of 2.7 s, its whole spin, under a full check at a load of 60), a stop that stops nothing, and it goes again.
    const caught = (pid: number) => {
      try {
        return stopped(pid);
      } catch {
        return false;
      }
    };
    const stillStopped = (pid: number) => {
      try {
        return stateOf(pid) === "T";
      } catch {
        return false;
      }
    };
    for (let tries = 1; ; tries++) {
      const k = key();
      const starved = job("spin", [1500, k], { idle: true, timeout: 2000 });
      while ((await engine.lacking([k])).length) await new Promise((r) => setTimeout(r, 20));
      const pid = hostPid(readFileSync(join(keptIn(engine), k)));
      try {
        held(pid, true);
      } catch {}
      // Stopped, or the stop pending, at once where it still runs.
      const caughtThen = caught(pid);
      if (caughtThen) await new Promise((r) => setTimeout(r, 3000));
      // Stopped still, its stop taken long since: one ending as it was sent never takes a stop that was pending, and
      // ends with its whole spin, as one not seen to start does.
      const running = caughtThen && stillStopped(pid);
      // Let go of whatever has the pid now, which is another process where it had ended.
      try {
        held(pid, false);
      } catch {}
      const { wall } = (await starved).result as { wall: number };
      if (running) {
        expect(wall).toBeGreaterThanOrEqual(3000);
        break;
      }
      expect(tries, `ended each time before it was seen to start, the last after ${Math.round(wall)} ms`).toBeLessThan(5);
    }
    // The stand-in's spin reads its processor's clock every turn, which macOS never sends SIGXCPU: there the engine ends it.
    const past = `standin.spin ran past ${processor(500)} s of the processor's time and was stopped`;
    await expect(job("spin", [60_000, key()], { idle: true, timeout: 500 })).rejects.toThrow(past);
    // Its time the kernel's, which Windows's job time does not count: there the engine ends it.
    await expect(job("spin", [60_000, key(), true], { idle: true, timeout: 500 })).rejects.toThrow(past);
    await expect(job("asks", ["standin.spin", [60_000, key()]], { idle: true, timeout: 500 })).rejects.toThrow(past);
  });

  it("holds a pool job of work nobody waits on to the processor's time its thread gives it from where it begins: one behind another on that thread has its whole time, and one that spins past it is ended", { timeout: 60_000 }, async () => {
    const before = job("spinPool", [1500], { idle: true });
    expect((await job("startedPool", [], { idle: true, timeout: 500 })).result).toEqual({ idle: true, threads: 1 });
    await before;
    await expect(job("spinPool", [60_000], { idle: true, timeout: 500 })).rejects.toThrow("standin.spinPool ran past 0.5 s of the processor's time and was stopped");
  });

  it("runs no work nobody waits on while the machine runs on its battery, and stops what runs once it does", { timeout: 60_000 }, async () => {
    const power = mkdtempSync(join(tmpdir(), "cad-power-"));
    const say = (supply: string, what: string, value: string) => (mkdirSync(join(power, supply), { recursive: true }), writeFileSync(join(power, supply, what), `${value}\n`));
    say("AC", "type", "Mains");
    say("AC", "online", "0");
    say("BAT0", "type", "Battery");
    say("BAT0", "status", "Discharging");
    const own = await startEngine(ROOT, TESTING, { power });
    try {
      expect(await own.onBattery()).toBe(true);
      let answered = false;
      const waiting = own.compute("standin.started", [], { idle: true }).then((r) => ((answered = true), r));
      expect((await own.compute("standin.started", [], { now: true })).result).toMatchObject({ idle: false });
      await new Promise((r) => setTimeout(r, 800));
      expect(answered).toBe(false);
      say("AC", "online", "1");
      expect(await own.onBattery()).toBe(false);
      expect((await waiting).result).toMatchObject({ idle: true });
      // One running is stopped where it is as the machine goes on its battery, and goes on as it is back on mains.
      const k = createHash("sha256").update(String(Math.random())).digest("hex");
      const spinning = own.compute("standin.spin", [1000, k], { idle: true });
      while ((await own.lacking([k])).length) await new Promise((r) => setTimeout(r, 20));
      const pid = hostPid(readFileSync(join(keptIn(own), k)));
      say("AC", "online", "0");
      expect(await own.onBattery()).toBe(true);
      // Once the engine has stopped it, which on Windows the thread that starts its children ahead does between starting them, seconds apart on a busy machine.
      expect(await until(() => stopped(pid), 10_000)).toBe(true);
      say("AC", "online", "1");
      expect(await own.onBattery()).toBe(false);
      // Its whole spin: counted on its thread's processor clock, which runs at the machine's own rate, its wall on the
      // monotonic clock, which time sync slews by up to 500 ppm either way, so a second's spin can read half a ms short.
      expect(((await spinning).result as { wall: number }).wall).toBeGreaterThanOrEqual(990);
    } finally {
      own.end();
      rmSync(power, { recursive: true, force: true });
    }
  });

  it("fails what it ran when it ends, and the next job starts another", async () => {
    const ending = await startEngine(ROOT, TESTING);
    const running = ending.compute("standin.sleep", [20_000]);
    ending.end();
    await expect(running).rejects.toThrow(/^The engine ended/);
    // Testing mode uses its own cached engine entry so this process's production engine is untouched.
    const first = await engineOn(ROOT, TESTING);
    first.end();
    await first.exited;
    const second = await engineOn(ROOT, TESTING);
    expect(second).not.toBe(first);
    expect((await second.compute("pictureArea", [PNG, "image/png", [0, 0, 1, 1], 8, 4])).result).toMatchObject({ mimeType: "image/png", size: [8, 6] });
    second.end();
  });

  it.skipIf(WINDOWS)("files a scrubbed bug report when the engine's own process ends during a job, never for a child job error or intentional stop, and respects Settings' switch", async () => {
    const got: Array<Record<string, unknown>> = [];
    let reportsOn = true;
    const receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        got.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const launcher = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ app: "0.1.5", system: `${process.platform}-${process.arch}`, reports: { on: reportsOn, to: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/api/reports` } }),
      );
    });
    await Promise.all([new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r)), new Promise<void>((r) => launcher.listen(0, "127.0.0.1", r))]);
    const before = process.env.APP_DESKTOP;
    process.env.APP_DESKTOP = `http://127.0.0.1:${(launcher.address() as AddressInfo).port}/desktop?key=k`;
    const folders: string[] = [];
    const ownIn = () => {
      const dir = mkdtempSync(join(tmpdir(), "cad-crash-report-"));
      folders.push(dir);
      return dir;
    };
    try {
      // Child errors (a user program crashing or failing) leave the engine alive and file no report.
      const folder1 = ownIn();
      const own1 = await startEngine(ROOT, TESTING, { folder: folder1 });
      await expect(own1.compute("standin.crash", [])).rejects.toThrow();
      const runDir = mkdtempSync(join(tmpdir(), "cad-child-err-"));
      folders.push(runDir);
      expect((await engineRun(Promise.resolve(own1), { bin: "/bin/sh", args: ["-c", "exit 2"], env: { PATH: "/usr/bin:/bin" }, run: runDir, timeout: 10_000, maxOutput: 4096, maxWritten: 1 << 20 })).code).toBe(2);
      await new Promise((r) => setTimeout(r, 250));
      expect(got).toEqual([]);

      // Killing the engine's own process while a job is running files one scrubbed bug report.
      const [pid1] = processes({ holding: folder1 });
      expect(pid1).toBeGreaterThan(0);
      const running1 = own1.compute("standin.sleep", [20_000]);
      process.kill(pid1!, "SIGKILL");
      await expect(running1).rejects.toThrow(/^The engine ended/);
      await expect.poll(() => got.length, { timeout: 5_000 }).toBe(1);
      expect(got[0]).toMatchObject({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        token: expect.stringMatching(/^[0-9a-f]{64}$/),
        kind: "bug",
        version: "0.1.5",
        system: `${process.platform}-${process.arch}`,
        title: expect.stringMatching(/^The engine ended during a build: exited with signal SIGKILL$/),
        body: { step: "during a build", reason: "exited with signal SIGKILL", jobs: "standin.sleep", engine: `cad-engine ${engineCode()}` },
      });

      // An intentional stop (`engine.end()`) while a job runs files no report.
      const own2 = await startEngine(ROOT, TESTING, { folder: ownIn() });
      const running2 = own2.compute("standin.sleep", [20_000]);
      own2.end();
      await expect(running2).rejects.toThrow(/^The engine ended/);
      await new Promise((r) => setTimeout(r, 250));
      expect(got).toHaveLength(1);

      // With Settings' switch off, killing the engine mid-job files nothing.
      reportsOn = false;
      const folder3 = ownIn();
      const own3 = await startEngine(ROOT, TESTING, { folder: folder3 });
      const [pid3] = processes({ holding: folder3 });
      expect(pid3).toBeGreaterThan(0);
      const running3 = own3.compute("standin.sleep", [20_000]);
      process.kill(pid3!, "SIGKILL");
      await expect(running3).rejects.toThrow(/^The engine ended/);
      await new Promise((r) => setTimeout(r, 300));
      expect(got).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.APP_DESKTOP;
      else process.env.APP_DESKTOP = before;
      await Promise.all([new Promise<void>((r) => receiver.close(() => r())), new Promise<void>((r) => launcher.close(() => r()))]);
      for (const dir of folders) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  /**
   * A server as a process of its own (this file's engine.ts, as Node runs
   * it), which starts an engine and a child job that starts a process of its
   * own, then ends as a server ends: it exits, is stopped, is killed, or its
   * engine alone is stopped, as a service manager stops a release's color.
   */
  it.each(["exits", "SIGTERM", "SIGKILL", "the engine stopped"])("ends with the process that started it, which %s: no process left, its own nor its children's, and nothing of its in its folder", { timeout: 30_000 }, async (how) => {
    const mark = `started-by-a-child-${process.pid}-${how.replaceAll(" ", "-")}`;
    const script = `${STARTING}
const engine = await startEngine(${JSON.stringify(ROOT)}, ${JSON.stringify(TESTING)});
void engine.compute("standin.starts", [${JSON.stringify(mark)}]).catch(() => undefined);
console.log(JSON.stringify({ folder: engine.hello.folder, runs: engine.hello.runs }));
process.stdin.on("data", () => process.exit(0));`;
    const server = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] });
    const exited = new Promise((done) => server.once("exit", done));
    const said = await new Promise<{ folder: string; runs: string }>((done) => server.stdout.once("data", (line: Buffer) => done(JSON.parse(line.toString()))));
    const name = said.runs.split("/").at(-1)!;
    const left = () => [`${name}.sock`, `${name}.lock`, `runs/${name}`].filter((entry) => existsSync(join(said.folder, entry)));
    expect(await until(() => processes({ holding: mark }).length > 0, 10_000)).toBe(true);
    const [engine] = processes({ parent: server.pid! });
    expect(engine).toBeGreaterThan(0);
    expect(left()).toEqual([`${name}.sock`, `${name}.lock`, `runs/${name}`]);
    if (how === "exits") server.stdin.write("\n");
    else if (how === "the engine stopped") process.kill(engine, "SIGTERM");
    else server.kill(how as NodeJS.Signals);
    // On Windows a signal sent to a process is TerminateProcess, which leaves the engine no time to remove what it made: the next engine to start in its folder sweeps it.
    if (WINDOWS && how === "the engine stopped") {
      expect(await until(() => processes({ holding: mark }).length === 0 && processOf(engine) === undefined, 10_000)).toBe(true);
      (await startEngine(ROOT, TESTING)).end();
    }
    expect(await until(() => processes({ holding: mark }).length === 0 && processOf(engine) === undefined && left().length === 0, 10_000), JSON.stringify({ started: processes({ holding: mark }), left: left() })).toBe(true);
    server.kill("SIGKILL");
    await exited;
  });

  it("lets the process that started it end once nothing waits on it, as a server stopping or a build prerendering the page does, work nobody waits on pending or not, and ends with it", { timeout: 30_000 }, async () => {
    const script = `${STARTING}
const engine = await startEngine(${JSON.stringify(ROOT)}, ${JSON.stringify(TESTING)});
await engine.compute("standin.sleep", [300]);
void engine.compute("standin.sleep", [20000], { idle: true }).catch(() => undefined);
console.log(JSON.stringify({ folder: engine.hello.folder, runs: engine.hello.runs }));`;
    const server = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
    let ended = false;
    const exited = new Promise((done) => server.once("exit", () => done((ended = true))));
    const said = await new Promise<{ folder: string; runs: string }>((done) => server.stdout.once("data", (line: Buffer) => done(JSON.parse(line.toString()))));
    const name = said.runs.split("/").at(-1)!;
    try {
      expect(await until(() => ended, 5_000)).toBe(true);
      await exited;
      expect(await until(() => [`${name}.sock`, `${name}.lock`, `runs/${name}`].every((entry) => !existsSync(join(said.folder, entry))), 5_000)).toBe(true);
    } finally {
      server.kill("SIGKILL");
    }
  });

  /**
   * The machine's shared memory as a container's is — Docker's /dev/shm is
   * 64 MB — in a mount namespace of the engine's own: its folder is on disk
   * then. The namespace's one user is its root, so the folder is /tmp's for
   * user 0.
   */
  it.skipIf(!NAMESPACES)("keeps its folder on disk where the machine's shared memory is 64 MB", { timeout: 30_000 }, async () => {
    const script = `${STARTING}
const engine = await startEngine(${JSON.stringify(ROOT)}, ${JSON.stringify(TESTING)});
console.log(JSON.stringify({ folder: engine.hello.folder }));
engine.end();`;
    try {
      const { stdout } = await execFileAsync("unshare", ["--user", "--map-root-user", "--mount", "sh", "-c", `mount -t tmpfs -o size=64m,nosuid,nodev shm /dev/shm && exec "$0" "$@"`, process.execPath, "--input-type=module", "-e", script], { cwd: ROOT, timeout: 25_000 });
      expect(JSON.parse(stdout)).toEqual({ folder: "/tmp/cad-engine-0" });
    } finally {
      rmSync("/tmp/cad-engine-0", { recursive: true, force: true });
    }
  });

  // Nothing of the zygote's inherited, including the engine's lock fd (whose release could let another engine sweep live state).
  it.skipIf(WINDOWS)("closes inherited descriptors in a child, leaving only its IPC channel", async () => {
    expect((await job("held")).result).toEqual([expect.stringMatching(LINUX ? /^socket:\[\d+\]$/ : /^socket$/)]);
  });

  it("ends a child that writes more in its run's folder than its run may, in one file or in many, and says so; one within it answers", async () => {
    const run = mkdtempSync(join(tmpdir(), "cad-writes-"));
    const most = 1 << 20;
    const writes = (bytes: number, count: number) => {
      rmSync(run, { recursive: true, force: true });
      mkdirSync(run);
      return job("writes", [run, bytes, count], { run: { said: join(run, "said"), most, writes: most, dir: run } });
    };
    try {
      const past = "standin.writes wrote more than 1 MB in its run's folder and was stopped";
      await expect(writes(3 * most, 1)).rejects.toThrow(past);
      await expect(writes(100_000, 40)).rejects.toThrow(past);
      expect((await writes(100_000, 3)).result).toBe(true);
    } finally {
      rmSync(run, { recursive: true, force: true });
    }
  });

  // Its stream is a socket on POSIX's systems, which the stand-in finds by its kind: on Windows a pipe it has no job to write.
  it.skipIf(WINDOWS)("fails a child that writes what is no frame on its stream, a head nested a million deep among it, and answers the next", async () => {
    const frame = (head: string) => {
      const text = Buffer.from(head);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(text.length);
      return new Uint8Array(Buffer.concat([length, text]));
    };
    for (const head of [`${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`, "[1]", "7", "not JSON"]) await expect(job("answers", [frame(head)])).rejects.toThrow("standin.answers failed: its process answered no frame");
    expect((await job("sleep", [1], { now: true })).result).toBe("slept");
  });
});

describe("the engine's reading of a build's objects", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await startEngine(ROOT, TESTING);
  });
  afterAll(() => engine?.end());

  /** Objects as build123d/runner.py writes them: their head's text, then each one's vertices, corners and faces. */
  const objects = (head: string, ...each: Array<{ vertices: number[]; corners: number[]; faces: number[] }>) => {
    const text = Buffer.from(head);
    const top = Buffer.alloc(12);
    top.write("VXOB", 0);
    top.writeUInt32LE(1, 4);
    top.writeUInt32LE(text.length, 8);
    return Buffer.concat([top, text, ...each.flatMap((o) => [Buffer.from(Float32Array.from(o.vertices).buffer), Buffer.from(Uint32Array.from(o.corners).buffer), Buffer.from(Int32Array.from(o.faces).buffer)])]);
  };
  const triangle = (face: number) => ({ vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], corners: [0, 1, 2], faces: [face] });
  const read = async (bytes: Buffer) => {
    const key = createHash("sha256").update(bytes).update(String(Math.random())).digest("hex");
    await engine.hold(key, bytes);
    return (await engine.compute("standin.objects", [key])).result;
  };

  // What a run wrote, or kept, is whatever its program left there, and the engine's pool reads it, every geometry job of a build with it.
  it("reads objects a program left malformed as none, and lives on: a head that is no object, a name that is no text, a head nested a million deep, sizes past the bytes; a face's number past its triangles fills no place", async () => {
    const one = '{"objects":[{"name":"a","count":1,"vertices":3,"look":{}}]}';
    expect(await read(objects(one, triangle(0)))).toEqual([{ name: "a", count: 1, looks: 1 }]);
    expect(await read(objects('{"objects":[1]}'))).toBe(null);
    expect(await read(objects('{"objects":["a name"]}'))).toBe(null);
    expect(await read(objects('{"objects":[{"name":7,"count":0,"vertices":0}]}'))).toBe(null);
    // A head nested a million deep, which read by recursion ended the engine.
    expect(await read(objects(`{"objects":${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}}`))).toBe(null);
    // Its vertices times three wrap to one: a size checked only after it was multiplied passes.
    expect(await read(objects('{"objects":[{"name":"a","count":1,"vertices":12297829382473034411}]}', triangle(0)))).toBe(null);
    expect(await read(objects(one, triangle(1 << 24)))).toEqual([{ name: "a", count: 1, looks: 1 }]);
  });

  it("shuts down cleanly without deadlocking while pool jobs wait on child_answer(), and hides pnpm hints in desktop mode", { timeout: 20_000 }, async () => {
    const own = await startEngine(ROOT, TESTING);
    const asking = [
      own.compute("standin.asks", ["standin.sleep", [15_000]]),
      own.compute("standin.asks", ["standin.sleep", [15_000]]),
    ];
    await new Promise((r) => setTimeout(r, 150));
    const t0 = performance.now();
    own.end();
    await own.exited;
    expect(performance.now() - t0).toBeLessThan(5_000);
    for (const p of asking) await expect(p).rejects.toThrow(/^The engine ended/);

    const empty = mkdtempSync(join(tmpdir(), "cad-missing-engine-"));
    try {
      vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:43210");
      try {
        await expect(startEngine(empty)).rejects.toThrow(/restart the app/i);
        await expect(startEngine(empty)).rejects.not.toThrow(/pnpm/);
      } finally {
        vi.unstubAllEnvs();
      }
      await expect(startEngine(empty)).rejects.toThrow(/pnpm setup:engine/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("handles degenerate nozzle, profile, mesh count, and thread inputs in print-agpl without hanging or crashing", () => {
    const agplBin = join(ROOT, ".cache", "engine", "prefix", "bin", WINDOWS ? "print-agpl.exe" : "print-agpl");
    const ask = (payload: Record<string, unknown>) => spawnSync(agplBin, [], { input: `${JSON.stringify(payload)}\n`, encoding: "utf8", timeout: 5_000 });

    // Degenerate nozzle [0.2, 0.2] (zero blur span), zero-thickness profile, and duplicate-Z profile must terminate cleanly.
    const ok = ask({
      threads: 1,
      meshes: [0],
      plates: [
        { top: 5, layers: [0.2, 0.2], nozzle: [0.2, 0.2], variable: { pieces: [[0, 0]], points: [] } },
        { top: 5, layers: [0.2, 0.2], nozzle: [0.08, 0.28], profile: [0, 0.2, 0.2, 0, 5, 0] },
        { top: 1, layers: [0.2, 0.2], nozzle: [0.08, 0.28], profile: [0, 0.2, 0.2, 0.2, 0.2, 0.2, 1, 0.2] },
      ],
    });
    expect(ok.status, ok.stderr).toBe(0);
    const parsed = JSON.parse(ok.stdout) as { plates: Array<{ layers: number[][] }> };
    expect(parsed.plates).toHaveLength(3);
    expect(parsed.plates[1].layers).toEqual([[0, 0.2]]);
    expect(parsed.plates[2].layers.length).toBeGreaterThan(1);

    // Invalid huge or non-integer thread counts and overflowing mesh triangle counts exit cleanly with status 1.
    for (const bad of [
      { threads: 1e30, meshes: [] },
      { threads: 1.5, meshes: [] },
      { threads: 1, meshes: [1e30] },
      { threads: 1, meshes: [], purges: { level: 0, nozzles: [{ volume: 1e30, retracts: false, retraction: 18, dataset: 0 }], filaments: [], measured: [] } },
      { threads: 1, meshes: [], purges: { level: 0, nozzles: [], filaments: [{ color: 7, support: false, retracts: null, retraction: null }], measured: [] } },
      { threads: 1, meshes: [], purges: { level: 0, nozzles: [], filaments: [] } },
    ]) {
      const res = ask(bad);
      expect(res.status).toBe(1);
      expect(res.signal).toBeNull();
    }
  });

  it("answers what a nozzle flushes between filaments in print-agpl, whatever their colors are written as and whatever its files of measured colors say", () => {
    const agplBin = join(ROOT, ".cache", "engine", "prefix", "bin", WINDOWS ? "print-agpl.exe" : "print-agpl");
    const filament = (color: string, more: object = {}) => ({ color, support: false, retracts: false, retraction: 18, ...more });
    const nozzle = (more: object = {}) => ({ volume: 100, retracts: false, retraction: 18, dataset: 0, ...more });
    const flushed = (nozzles: object[], filaments: object[], { level = 2, measured = [] as string[] } = {}) => {
      const ran = spawnSync(agplBin, [], { input: `${JSON.stringify({ threads: 1, meshes: [], purges: { level, nozzles, filaments, measured } })}\n`, encoding: "utf8", timeout: 5_000 });
      expect(ran.status, ran.stderr).toBe(0);
      return (JSON.parse(ran.stdout) as { purges: number[][] }).purges;
    };
    const [black, white] = [filament("#000000"), filament("#FFFFFF")];
    // Nothing from one to itself, 560 mm³ from black to white and 80 back, on top of what the nozzle holds.
    expect(flushed([nozzle()], [black, white])).toEqual([[0, 660, 180, 0]]);
    expect(flushed([], [black, white])).toEqual([]);
    expect(flushed([nozzle()], [])).toEqual([[]]);
    // A clear filament is as white; a color that is none, as black.
    expect(flushed([nozzle()], [black, filament("#12345600")])).toEqual([[0, 660, 180, 0]]);
    expect(flushed([nozzle()], [filament("no color"), white])).toEqual([[0, 660, 180, 0]]);
    // Into a support material 230 mm³, out of one 700 at the least.
    expect(flushed([nozzle()], [black, filament("#FFFFFF", { support: true })])).toEqual([[0, 230, 700, 0]]);
    // What is drawn back before the cut, 2.405 mm³ a millimeter, is not left to flush: the filament's word where the printer takes it, the printer's where the filament has none.
    const drawn = filament("#000000", { retracts: true, retraction: 10 });
    expect(flushed([nozzle()], [drawn, white])[0]![1]).toBe(635);
    expect(flushed([nozzle()], [drawn, white], { level: 1 })[0]![1]).toBe(660);
    expect(flushed([nozzle({ retracts: true })], [filament("#000000", { retracts: null, retraction: null }), white], { level: 1 })[0]![1]).toBe(616);
    // A change that was measured flushes that, and what the nozzle holds by the first file's, which measured a nozzle of none; a file that cannot be read measures nothing.
    const file = "colors\n#000000 #FFFFFF\nsrc dst flush\n#000000 #FFFFFF 900\n#FFFFFF #000000 300\n";
    const measured = [file, file];
    expect(flushed([nozzle(), nozzle({ dataset: 1 }), nozzle({ dataset: 9 })], [black, white], { measured })).toEqual([[0, 1000, 400, 0], [0, 900, 300, 0], expect.any(Array)]);
    expect(flushed([nozzle()], [black, white], { measured: ["colors\nblack white\nsrc dst flush\nblack white much\n"] })).toEqual([[0, 660, 180, 0]]);
  });
});
