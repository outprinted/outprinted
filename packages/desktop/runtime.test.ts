import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { parseRuntimeJson } from "./contract.ts";
import { fakes } from "./fakes.testing.ts";
import { type Runtime, type RuntimeStatus, startRuntime } from "./runtime.ts";
import { alive, freePort, startSidecar, stopLeftover } from "./sidecar.ts";

/**
 * The runtime the launcher starts: a pack started from its folder with the contract's
 * environment and the server's key, waited for through a slow first start,
 * started again when it falls, drained as it stops, a leftover stopped at
 * the next start. Real processes, on this machine's system
 * (fixtures/fake-runtime.mjs).
 */

const fixture = NodePath.join(import.meta.dirname, "fixtures", "fake-runtime.mjs");

function makePack(dir: string, version: string, env: Record<string, string> = {}): string {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.copyFileSync(fixture, NodePath.join(dir, "fake-runtime.mjs"));
  const runtime = { contract: 1, version, start: { command: [process.execPath, "fake-runtime.mjs"], env: { FROM_PACK: "yes", ...fakes(), ...env } }, health: "/health", mcp: "/mcp", page: "/" };
  NodeFS.writeFileSync(NodePath.join(dir, "runtime.json"), JSON.stringify(runtime));
  return dir;
}

/** A temporary folder, removed when the test ends. */
function tempRoot(prefix: string): string {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The sidecar's tests start real processes on this machine, so they run as on its system.
const { platform } = process;

/** The app's log, with a way to await the next line that matches. */
function logLines() {
  const waiters: Array<{ readonly pattern: RegExp; readonly resolve: () => void }> = [];
  return {
    log: (line: string) => {
      for (const waiter of waiters.splice(0)) {
        if (waiter.pattern.test(line)) waiter.resolve();
        else waiters.push(waiter);
      }
    },
    next: (pattern: RegExp) => new Promise<void>((resolve) => waiters.push({ pattern, resolve })),
  };
}

const starting = (input: { home: string; pack: string; log?: (line: string) => void; desktop?: () => unknown }) =>
  startRuntime({ home: input.home, pack: input.pack, path: "/the/login/path", log: input.log ?? (() => {}), platform, port: 0, desktop: input.desktop });

async function started(input: { home: string; pack: string; log?: (line: string) => void; desktop?: () => unknown }): Promise<{ runtime: Runtime; origin: string }> {
  const runtime = starting(input);
  return { runtime, origin: await runtime.ready() };
}

async function seenByRuntime(origin: string) {
  const response = await fetch(`${origin}/env`);
  return (await response.json()) as { env: Record<string, string>; cwd: string; pid: number };
}

/** The runtime's status once its process is started (past finding its pack). */
async function startedPhase(runtime: Runtime): Promise<RuntimeStatus> {
  for (;;) {
    const status = runtime.status();
    if (status.phase !== "preparing") return status;
    await new Promise((r) => setTimeout(r, 20));
  }
}

it("a pack's first start here is told as such, and its slow health is waited on, never cut short", async () => {
  const root = tempRoot("desktop-runtime-");
  // Longer than the 2 s each health check was once cut at, as a Mac's first start is.
  const pack = makePack(NodePath.join(root, "pack"), "1", { HEALTH_DELAY_MS: "2600" });
  const home = NodePath.join(root, "home");
  const first = starting({ home, pack });
  expect((await startedPhase(first)).phase).toBe("first-start");
  const origin = await first.ready();
  const stats = await fetch(`${origin}/stats`);
  expect(await stats.json()).toEqual({ health: 1, aborted: 0 });
  await first.stop();
  const next = starting({ home, pack });
  try {
    expect((await startedPhase(next)).phase).toBe("starting");
    await next.ready();
  } finally {
    await next.stop();
  }
});

it("the runtime starts from its pack's folder with the contract's environment", async () => {
  const root = tempRoot("desktop-runtime-");
  const pack = makePack(NodePath.join(root, "pack"), "1");
  let update = "up to date";
  const { runtime, origin } = await started({ home: NodePath.join(root, "home"), pack, desktop: () => ({ app: "0.3.1", update }) });
  try {
    const seen = await seenByRuntime(origin);
    expect(seen.cwd).toBe(NodeFS.realpathSync(pack));
    expect(seen.env.HOST).toBe("127.0.0.1");
    expect(`http://127.0.0.1:${seen.env.PORT}`).toBe(origin);
    expect(seen.env.APP_DOCS).toBe(NodePath.join(root, "home", "documents"));
    expect(seen.env.APP_ENGINE_FOLDER).toBe(NodePath.join(root, "home", "runtime", "engine"));
    expect(seen.env.PATH).toBe("/the/login/path");
    expect(seen.env.FROM_PACK).toBe("yes");
    // Its output goes into a log, read with no terminal: no color codes in it.
    expect(seen.env.NO_COLOR).toBe("1");
    // Where it asks what the About page says of the desktop app: the launcher's answer as it is now, with the secret alone.
    const desktop = new URL(seen.env.APP_DESKTOP ?? "");
    expect(await (await fetch(desktop)).json()).toEqual({ app: "0.3.1", update: "up to date" });
    update = "0.3.2 ready";
    expect(await (await fetch(desktop)).json()).toEqual({ app: "0.3.1", update: "0.3.2 ready" });
    desktop.searchParams.set("key", "0".repeat(48));
    expect((await fetch(desktop)).status).toBe(401);
    // Multi-byte UTF-8 key of identical JS string length must not crash timingSafeEqual.
    desktop.searchParams.set("key", "é".repeat(48));
    expect((await fetch(desktop)).status).toBe(401);
    // Malformed request URL on the desktop control server returns 400 cleanly.
    const badUrlStatus = await new Promise<number>((resolve, reject) => {
      const req = NodeHttp.request({ host: desktop.hostname, port: Number(desktop.port), method: "GET", path: "http://[::1/bad", agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(badUrlStatus).toBe(400);
  } finally {
    await runtime.stop();
  }
});

it("a runtime that falls is started again on its port, and stops with the app", async () => {
  const root = tempRoot("desktop-runtime-");
  const pack = makePack(NodePath.join(root, "pack"), "1");
  const lines = logLines();
  const { runtime, origin } = await started({ home: NodePath.join(root, "home"), pack, log: lines.log });
  const first = (await seenByRuntime(origin)).pid;
  const restarted = lines.next(/started \(pid/);
  process.kill(first, "SIGKILL");
  await restarted;
  expect(await runtime.ready()).toBe(origin);
  const second = (await seenByRuntime(origin)).pid;
  expect(second).not.toBe(first);
  await runtime.stop();
  expect(alive(second)).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(root, "home", "runtime", "runtime.pid"))).toBe(false);
});

it("a runtime that misses its start's deadline is started again, says in its log and its status what its health answered in place of 200, and says nothing of it once it answers", async () => {
  const root = tempRoot("desktop-runtime-");
  const refused = NodePath.join(root, "refused");
  NodeFS.writeFileSync(refused, "the program shows nothing");
  const dir = makePack(NodePath.join(root, "pack"), "1", { HEALTH_REFUSED_WHILE: refused });
  const lines: string[] = [];
  const sidecar = startSidecar({
    pack: { dir, runtime: parseRuntimeJson(JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "runtime.json"), "utf8"))) },
    port: await freePort(),
    env: {},
    logFile: NodePath.join(root, "runtime.log"),
    pidFile: NodePath.join(root, "runtime.pid"),
    log: (line) => void lines.push(line),
    platform,
    firstStart: true,
    firstStartTimeoutMs: 1500,
    backoff: { firstMs: 50, maxMs: 50, resetAfterMs: 60_000 },
  });
  try {
    while (!sidecar.missed()) await new Promise((r) => setTimeout(r, 50));
    expect(sidecar.missed()).toEqual({ times: 1, why: "the program shows nothing" });
    expect(lines).toContain("runtime did not answer /health in 1500 ms; it said: the program shows nothing");
    NodeFS.rmSync(refused);
    await sidecar.ready();
    expect(sidecar.missed()).toBeUndefined();
  } finally {
    await sidecar.stop();
  }
});

it("the runtime is drained as it stops, on Windows by its stdin's end, elsewhere by SIGTERM, not killed", async () => {
  const root = tempRoot("desktop-runtime-");
  const drained = NodePath.join(root, "drained");
  const pack = makePack(NodePath.join(root, "pack"), "1", { DRAINED_FILE: drained });
  const { runtime, origin } = await started({ home: NodePath.join(root, "home"), pack });
  const { pid } = await seenByRuntime(origin);
  const asked = Date.now();
  await runtime.stop();
  expect(NodeFS.readFileSync(drained, "utf8")).toBe(platform === "win32" ? "stdin" : "SIGTERM");
  // Within the 5 s after which its tree is killed.
  expect(Date.now() - asked, `stopped in ${Date.now() - asked} ms`).toBeLessThan(4000);
  expect(alive(pid)).toBe(false);
});

it("a changed pack is picked up at the next start, on the same port", async () => {
  const root = tempRoot("desktop-runtime-");
  const pack = makePack(NodePath.join(root, "pack"), "1");
  const home = NodePath.join(root, "home");
  const before = await started({ home, pack });
  expect(before.runtime.status()).toEqual({ phase: "ready", version: "1" });
  await before.runtime.stop();
  makePack(pack, "2");
  const after = await started({ home, pack });
  try {
    expect(after.runtime.status()).toEqual({ phase: "ready", version: "2" });
    expect(after.origin).toBe(before.origin);
  } finally {
    await after.runtime.stop();
  }
});

it("a runtime left by an app killed outright is stopped at the next start", async () => {
  const root = tempRoot("desktop-runtime-");
  // One that does not end with its app, as the runtime does (an earlier build's, one stuck).
  const pack = makePack(NodePath.join(root, "pack"), "1", { OUTLIVES_PARENT: "yes" });
  const home = NodePath.join(root, "home");
  // The app's process, killed with its runtime still running: the brand written in as a build writes it.
  const driver = `globalThis.__APP_BRAND__ = ${JSON.stringify(brand())};
const { startRuntime } = await import(${JSON.stringify(NodePath.join(import.meta.dirname, "runtime.ts"))});
const r = startRuntime({ home: ${JSON.stringify(home)}, pack: ${JSON.stringify(pack)}, path: process.env.PATH, log: () => {}, platform: process.platform, port: 0 });
await r.ready();
process.stdout.write("ready\\n");
setInterval(() => {}, 1000);`;
  const app = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", driver], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => app.stdout.on("data", () => resolve()));
  const [leftPid] = NodeFS.readFileSync(NodePath.join(home, "runtime", "runtime.pid"), "utf8").split("\n");
  app.kill("SIGKILL");
  await new Promise((r) => app.once("exit", r));
  expect(alive(Number(leftPid))).toBe(true);
  const next = await started({ home, pack });
  try {
    expect(alive(Number(leftPid))).toBe(false);
  } finally {
    await next.runtime.stop();
  }
});

it.skipIf(platform === "win32")("a runtime whose app still runs (an earlier build's, on the same home) is left to it, and this start says why it does not start", async () => {
  const root = tempRoot("desktop-runtime-");
  const pack = makePack(NodePath.join(root, "pack"), "1");
  const home = NodePath.join(root, "home");
  // Another app, still running, with its runtime on the same home.
  const driver = `globalThis.__APP_BRAND__ = ${JSON.stringify(brand())};
const { startRuntime } = await import(${JSON.stringify(NodePath.join(import.meta.dirname, "runtime.ts"))});
const r = startRuntime({ home: ${JSON.stringify(home)}, pack: ${JSON.stringify(pack)}, path: process.env.PATH, log: () => {}, platform: process.platform, port: 0 });
await r.ready();
process.stdout.write("ready\\n");
process.stdin.on("end", async () => { await r.stop(); process.exit(0); });
process.stdin.resume();`;
  const other = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", driver], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve) => other.stdout.on("data", () => resolve()));
  const [itsPid] = NodeFS.readFileSync(NodePath.join(home, "runtime", "runtime.pid"), "utf8").split("\n");
  const runtime = starting({ home, pack });
  for (;;) {
    const status = runtime.status();
    if (status.phase === "failed") {
      expect(status.error).toMatch(/another copy of the app is running/);
      break;
    }
    expect(status.phase).not.toBe("ready");
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(alive(Number(itsPid))).toBe(true);
  await runtime.stop();
  // A pid file written by an earlier desktop build, with no app's id: the runtime's parent, its app, is asked of `ps`, where it answers (not in a sandbox that refuses a setuid program).
  if (NodeChildProcess.spawnSync("ps", ["-o", "ppid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout?.trim()) {
    const file = NodePath.join(home, "runtime", "runtime.pid");
    NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").split("\n").slice(0, 2).join("\n") + "\n");
    const again = starting({ home, pack });
    for (let status = again.status(); status.phase !== "failed"; status = again.status()) {
      expect(status.phase).not.toBe("ready");
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(alive(Number(itsPid))).toBe(true);
    await again.stop();
  }
  other.stdin.end();
  await new Promise((r) => other.once("exit", r));
  expect(alive(Number(itsPid))).toBe(false);
});

it.skipIf(platform === "win32")("stopLeftover on macOS verifies ps command before sending SIGKILL so a reused PID is never killed", async () => {
  const root = tempRoot("desktop-pid-reuse-");
  const pidFile = NodePath.join(root, "runtime.pid");
  // Unrelated process with no runtime command line: must be left untouched.
  const bystander = NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore", detached: true });
  onTestFinished(() => {
    try {
      process.kill(-bystander.pid!, "SIGKILL");
    } catch {
      // Already exited.
    }
  });
  NodeFS.writeFileSync(pidFile, `${bystander.pid}\n${NodePath.join(root, "pack")}\n999999999\n`);
  expect(await stopLeftover(pidFile, "darwin")).toBe(false);
  expect(alive(bystander.pid!)).toBe(true);

  // Detached process matching our runtime script name is verified and stopped.
  const leftover = NodeChildProcess.spawn(process.execPath, [fixture], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env, PORT: String(await freePort()), HOST: "127.0.0.1", OUTLIVES_PARENT: "yes" },
  });
  onTestFinished(() => {
    try {
      process.kill(-leftover.pid!, "SIGKILL");
    } catch {
      // Already stopped.
    }
  });
  NodeFS.writeFileSync(pidFile, `${leftover.pid}\n${NodePath.join(root, "pack")}\n999999999\n`);
  expect(await stopLeftover(pidFile, "darwin")).toBe(true);
  expect(alive(leftover.pid!)).toBe(false);
});

it("rotates runtime.log at 5 MB on sidecar spawn", async () => {
  const root = tempRoot("desktop-log-rotate-");
  const dir = makePack(NodePath.join(root, "pack"), "1");
  const logFile = NodePath.join(root, "runtime.log");
  NodeFS.writeFileSync(logFile, Buffer.alloc(5_000_001, 0x78));
  const sidecar = startSidecar({
    pack: { dir, runtime: parseRuntimeJson(JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "runtime.json"), "utf8"))) },
    port: await freePort(),
    env: {},
    logFile,
    pidFile: NodePath.join(root, "runtime.pid"),
    log: () => {},
    platform,
  });
  try {
    await sidecar.ready();
    expect(NodeFS.existsSync(`${logFile}.1`)).toBe(true);
    expect(NodeFS.statSync(`${logFile}.1`).size).toBe(5_000_001);
    expect(NodeFS.statSync(logFile).size).toBeLessThan(100_000);
  } finally {
    await sidecar.stop();
  }
});
