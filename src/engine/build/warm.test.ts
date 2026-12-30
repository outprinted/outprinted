import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FIRST_START_MS } from "@platform/desktop/sidecar.ts";
import { engineCode } from "../../shared/built";
import { ROOT } from "../../shared/env";
import { Lift } from "./ahead";
import { type Engine, startEngine } from "./engine";
import { warmRun } from "./warm";

/**
 * A daemon standing in for build123d/warm.py: the engine's zygote for its
 * job, which says each frame the engine sends it in its log (its first
 * argument), with the name of a build it is told to fork, and ends a build
 * as the build asks: after `ms` with `code`, never without `ms`, or ending
 * itself (`exit`); one told to end, by SIGTERM. Each says a line of the
 * runner's (with its nonce) and one of its own.
 */
const DAEMON = String.raw`const fs = require("node:fs");
const net = require("node:net");
const log = process.argv[1];
const readyMs = Number(process.argv[2] || 0);
const note = (what) => log && fs.appendFileSync(log, JSON.stringify(what) + "\n");
const frame = (head) => {
  const text = Buffer.from(JSON.stringify(head));
  const n = Buffer.alloc(4);
  n.writeUInt32BE(text.length);
  return Buffer.concat([n, text]);
};
note({ daemon: process.pid });
let first = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", function started(piece) {
  first += piece;
  if (!first.includes("\n")) return;
  process.stdin.off("data", started);
  process.stdin.resume();
  const init = JSON.parse(first.slice(0, first.indexOf("\n")));
  const engine = net.connect(init.engine);
  engine.on("close", () => process.exit(0));
  engine.write(frame({ zygote: init.job }));
  const ends = new Map();
  const end = (task, code, signal) => {
    clearTimeout(ends.get(task));
    ends.delete(task);
    engine.write(frame({ ended: task, code, signal }));
  };
  let held = Buffer.alloc(0);
  engine.on("data", (piece) => {
    held = Buffer.concat([held, piece]);
    while (held.length >= 4) {
      const n = held.readUInt32BE(0);
      if (held.length < 4 + n) break;
      const head = JSON.parse(held.subarray(4, 4 + n).toString());
      const size = head.size || 0;
      if (held.length < 4 + n + size) break;
      const body = held.subarray(4 + n, 4 + n + size);
      held = held.subarray(4 + n + size);
      if (head.zygote === true) setTimeout(() => process.stdout.write(JSON.stringify({ ready: 1 }) + "\n"), readyMs);
      else if (head.fork !== undefined) {
        const [request] = JSON.parse(body.subarray(4, 4 + body.readUInt32BE(0)).toString());
        const { size: _, ...told } = head;
        note({ ...told, name: request.name });
        if (request.exit) process.exit(1);
        fs.writeFileSync(head.said, "[" + request.nonce + "] said " + request.name + "\nnot the runner's\n");
        engine.write(frame({ forked: head.fork }));
        ends.set(head.fork, request.ms === undefined ? undefined : setTimeout(() => end(head.fork, request.code || 0, 0), request.ms));
      } else if (!head.hello) {
        note(head);
        if (head.kill !== undefined && ends.has(head.kill)) end(head.kill, 0, 15);
      }
    }
  });
});`;

const until = async (seen: () => boolean) => {
  for (let i = 0; i < 200 && !seen(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(seen()).toBe(true);
};

/** A folder of power supplies that says the machine runs on mains (engine/platform `on_battery`), so work made ahead runs on a laptop too. */
function onMains(dir: string): string {
  const power = join(dir, "power");
  mkdirSync(join(power, "AC"), { recursive: true });
  writeFileSync(join(power, "AC", "type"), "Mains\n");
  writeFileSync(join(power, "AC", "online"), "1\n");
  return power;
}

/**
 * A process standing in for the server, given the sources' hash its engine
 * must say (engine.test.ts `STARTING`), which runs one build on a warm daemon
 * that never ends it, and then has nothing else to do: work made
 * ahead (idle) leaves it to end as it would without it, as a server that
 * stops while such work runs must, within the 5 s the desktop gives it; a
 * build someone waits on keeps it up.
 */
const server = (idle: boolean, power: string) => `globalThis.__APP_ENGINE__ = ${JSON.stringify(engineCode())};
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { startEngine } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "engine.ts")).href)});
const { warmRun } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "warm.ts")).href)});
const engine = startEngine(${JSON.stringify(ROOT)}, {}, { power: ${JSON.stringify(power)} });
await engine;
void warmRun(engine, { bin: process.execPath, args: ["-e", ${JSON.stringify(DAEMON)}], init: {}, run: mkdtempSync(join(tmpdir(), "warm-test-")), request: {}, timeout: 60_000, maxOutput: 1e6, maxWritten: 1e6, idle: ${idle} });
setTimeout(() => console.log("asked"), 1000);`;

describe.skipIf(process.platform === "win32")("a build on the warm daemon", () => {
  const dir = mkdtempSync(join(tmpdir(), "warm-"));
  let engine: Promise<Engine>;
  beforeAll(() => {
    engine = startEngine(ROOT, {}, { power: onMains(dir) });
  });
  afterAll(async () => {
    (await engine).end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("of work made ahead keeps nothing of the server's process up, and one someone waits on keeps it", { timeout: 30_000 }, async () => {
    const endedBySelf = await Promise.all(
      [true, false].map(async (idle) => {
        const child = spawn(process.execPath, ["--import", new URL("../../../scripts/import-hooks.ts", import.meta.url).href, "--input-type=module", "-e", server(idle, join(dir, "power"))], { stdio: ["ignore", "pipe", "inherit"], detached: true });
        const ended = new Promise<void>((done) => child.once("exit", () => done()));
        await new Promise<void>((done) => child.stdout!.once("data", () => done()));
        const asked = Date.now();
        const late = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 4000);
        await ended;
        clearTimeout(late);
        return Date.now() - asked < 3000;
      }),
    );
    expect(endedBySelf).toEqual([true, false]);
  });

  it("is a job of the engine's: one made ahead held while an asked one runs and lifted while an ask waits on it, each ended as the engine says, said as its run", { timeout: 60_000 }, async () => {
    const log = join(dir, "log");
    const told = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    const forkOf = (name: string) => told().find((m) => m.name === name);
    const build = (name: string, request: Record<string, unknown>, how: { idle?: true; lift?: Lift; now?: true; signal?: AbortSignal }) =>
      warmRun(engine, { bin: process.execPath, args: ["-e", DAEMON, log], init: {}, run: mkdtempSync(join(dir, "run-")), request: { name, ...request } as Record<string, string>, timeout: 20_000, maxOutput: 1e6, maxWritten: 1e6, ...how });

    // Made ahead: at the system's idle priority.
    const lift = new Lift();
    const stop = new AbortController();
    const ahead = build("ahead", {}, { idle: true, lift, signal: stop.signal });
    await until(() => forkOf("ahead") !== undefined);
    expect(forkOf("ahead")).toMatchObject({ idle: true, nice: 19 });
    const task = forkOf("ahead")!.fork;

    // An asked one runs, and the one made ahead is held while it does; what the run says is the runner's alone.
    const asking = new AbortController();
    const asked = await build("asked", { ms: 100 }, { now: true, signal: asking.signal });
    expect(asked).toMatchObject({ end: "exited", code: 0, stderr: "said asked\n" });
    expect(forkOf("asked")).toMatchObject({ idle: false, nice: 0 });
    expect(getEventListeners(asking.signal, "abort")).toHaveLength(0);
    await until(() => told().some((m) => m.resume === task));
    expect(told().findIndex((m) => m.pause === task)).toBeGreaterThan(told().findIndex((m) => m.name === "ahead"));

    // An ask comes to wait on the one made ahead, and goes.
    await until(() => lift.started);
    const done = lift.wait();
    await until(() => told().some((m) => m.lift === task));
    done();
    await until(() => told().some((m) => m.drop === task));

    expect(await build("refused", { ms: 0, code: 3 }, { now: true })).toMatchObject({ end: "exited", code: 3, error: `Command failed: ${process.execPath} (exit 3)` });
    stop.abort();
    expect(await ahead).toMatchObject({ end: "stopped" });
    expect(told().some((m) => m.kill === task)).toBe(true);

    // The daemon gone, its build is lost, and the next build starts another.
    expect(await build("lost", { exit: true }, { now: true })).toMatchObject({ end: "failed", error: expect.stringContaining("did not run to its end") });
    await vi.waitFor(async () => expect((await build("again", { ms: 0 }, { now: true })).end).toBe("exited"), { timeout: 10_000, interval: 200 });
    expect(told().filter((m) => m.daemon !== undefined)).toHaveLength(2);
  });

  it("moves a build waiting for a daemon that another took the place of to the one in its place", { timeout: 30_000 }, async () => {
    const build = (init: Record<string, unknown>) => warmRun(engine, { bin: process.execPath, args: ["-e", DAEMON], init, run: mkdtempSync(join(dir, "run-")), request: { ms: 0 } as unknown as Record<string, string>, timeout: 20_000, maxOutput: 1e6, maxWritten: 1e6, now: true });
    // As a server whose sources changed between two builds starts them: the first's daemon is not ready as the second's starts.
    const both = await Promise.all([build({ sources: 1 }), build({ sources: 2 })]);
    expect(both.map((r) => r.end)).toEqual(["exited", "exited"]);
  });

  it("starts no daemon for a build already stopped, in place of the one that runs", { timeout: 30_000 }, async () => {
    const log = join(dir, "kept");
    const build = (init: Record<string, unknown>, signal?: AbortSignal) => warmRun(engine, { bin: process.execPath, args: ["-e", DAEMON, log], init, run: mkdtempSync(join(dir, "run-")), request: { ms: 0 } as unknown as Record<string, string>, timeout: 20_000, maxOutput: 1e6, maxWritten: 1e6, now: true, signal });
    expect((await build({ sources: 1 })).end).toBe("exited");
    expect((await build({ sources: 2 }, AbortSignal.abort())).end).toBe("stopped");
    expect((await build({ sources: 1 })).end).toBe("exited");
    expect(readFileSync(log, "utf8").match(/"daemon"/g)).toHaveLength(1);
  });

  it("gives the first daemon of its process a first-start budget shorter than the sidecar's, preserves it across failed starts, and uses the shorter budget after ready", { timeout: 30_000 }, async () => {
    // In a process of its own: the daemons of the tests before this one have said they are ready here already.
    const script = `globalThis.__APP_ENGINE__ = ${JSON.stringify(engineCode())};
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { startEngine } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "engine.ts")).href)});
const { warmRun } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "warm.ts")).href)});
// Capture the real default ready budgets passed to setTimeout without exporting test-only constants.
const defaultBudgets = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn, ms, ...rest) => {
  if (typeof ms === "number" && ms >= 60_000) defaultBudgets.push(ms);
  return realSetTimeout(fn, ms, ...rest);
});
const engine = startEngine(${JSON.stringify(ROOT)}, {}, { power: ${JSON.stringify(join(dir, "power"))} });
// Keep the event loop alive while awaiting an unreffed daemon's close event (just as a running server does).
const keep = setInterval(() => {}, 1000);
try {
  await engine;
  const run = (args, init, startTimeouts) => warmRun(engine, { bin: process.execPath, args, init, run: mkdtempSync(join(tmpdir(), "warm-test-")), request: { ms: 0 }, timeout: 20_000, maxOutput: 1e6, maxWritten: 1e6, now: true, startTimeouts });
  // 1. A failed first start uses the default first-start budget and does not consume it.
  const failedFirst = await run(["-e", "process.exit(1)"], { n: 0 });
  // 2. The retry still gets the default first-start budget and succeeds.
  const retried = await run(["-e", ${JSON.stringify(DAEMON)}, "", "50"], { n: 1 });
  // 3. After one daemon answers ready, a later replacement uses the shorter default budget and enforces startMs.
  const afterReady = await run(["-e", ${JSON.stringify(DAEMON)}, "", "50"], { n: 2 });
  const timedOut = await run(["-e", ${JSON.stringify(DAEMON)}, "", "300"], { n: 3 }, { firstStartMs: 10_000, startMs: 100 });
  console.log(JSON.stringify({
    defaultBudgets,
    failedFirst: { end: failedFirst.end, error: failedFirst.error },
    retried: { end: retried.end, error: retried.error },
    afterReady: { end: afterReady.end, error: afterReady.error },
    timedOut: { end: timedOut.end, error: timedOut.error },
  }));
  (await engine).end();
} finally {
  clearInterval(keep);
}`;
    const child = spawn(process.execPath, ["--import", new URL("../../../scripts/import-hooks.ts", import.meta.url).href, "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"], detached: true });
    let out = "";
    child.stdout!.setEncoding("utf8").on("data", (piece: string) => {
      out += piece;
    });
    const kill = setTimeout(() => {
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }, 20_000);
    let code: number | null;
    try {
      code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    } finally {
      clearTimeout(kill);
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "") as {
      defaultBudgets: number[];
      failedFirst: { end: string; error?: string };
      retried: { end: string; error?: string };
      afterReady: { end: string; error?: string };
      timedOut: { end: string; error?: string };
    };
    expect(parsed.defaultBudgets).toHaveLength(3);
    expect(parsed.defaultBudgets[0]).toBe(parsed.defaultBudgets[1]);
    expect(parsed.defaultBudgets[0]).toBeLessThan(FIRST_START_MS);
    expect(parsed.defaultBudgets[0]).toBeGreaterThan(parsed.defaultBudgets[2]!);
    expect(parsed.failedFirst).toEqual({ end: "failed", error: expect.stringContaining("kept running for builds ended") });
    expect(parsed.retried).toEqual({ end: "exited" });
    expect(parsed.afterReady).toEqual({ end: "exited" });
    expect(parsed.timedOut).toEqual({ end: "failed", error: expect.stringContaining("did not become ready within 0.1 s") });
  });
});
