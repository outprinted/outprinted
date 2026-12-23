import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { build } from "rolldown";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { programs } from "./release.ts";
import { fakes } from "./fakes.testing.ts";
import { feedOf } from "./feed.ts";
import { alive } from "./sidecar.ts";
import { distros, startWsl } from "./wsl.ts";
import { linuxFeed, standInWsl } from "./wsl.testing.ts";

const keys = vi.hoisted(() => {
  const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
  return generateKeyPairSync("ed25519");
});

vi.mock("./feed.ts", async (real) => {
  const feed = await real<typeof import("./feed.ts")>();
  const pubPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  return { ...feed, readManifest: (at: string) => feed.readManifest(at, pubPem) };
});

const ID = brand().id.toUpperCase();
let launcher: string;
let root: string;

beforeAll(async () => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-wsl-"));
  launcher = NodePath.join(root, "launcher.cjs");
  const entry = programs({ root: import.meta.dirname, shell: "fixtures/app.ts" }).launcher;
  await build({
    cwd: import.meta.dirname,
    input: entry.input,
    plugins: [entry.plugin],
    platform: "node",
    transform: { define: { __APP_BRAND__: JSON.stringify(brand()), __APP_VERSION__: JSON.stringify("0.5.4") } },
    logLevel: "warn",
    output: { file: launcher, format: "cjs", codeSplitting: false },
  });
  return () => NodeFS.rmSync(root, { recursive: true, force: true });
});

async function machine(distroNames = ["Ubuntu"], node?: string, wslEnv: Record<string, string> = {}, failing?: { word: string; times: number }) {
  const dir = NodeFS.mkdtempSync(NodePath.join(root, "machine-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const pack = NodePath.join(dir, "pack");
  NodeFS.mkdirSync(pack);
  NodeFS.copyFileSync(NodePath.join(import.meta.dirname, "fixtures", "fake-runtime.mjs"), NodePath.join(pack, "fake-runtime.mjs"));
  NodeFS.writeFileSync(NodePath.join(pack, "runtime.json"), JSON.stringify({ contract: 1, version: "1", start: { command: [process.execPath, "fake-runtime.mjs"], env: {} }, health: "/health", mcp: "/mcp", page: "/" }));
  const feed = await linuxFeed(NodePath.join(dir, "feed"), keys.privateKey, { launcher, version: "0.5.4", node });
  const home = NodePath.join(dir, "wsl-home");
  const wsl = standInWsl(dir, { distros: distroNames, home, env: { ...fakes(), [`${ID}_RUNTIME_PACK`]: pack, SHELL: "/bin/sh", ...wslEnv }, ...(failing ? { failing } : {}) });
  const log: string[] = [];
  const notified: string[] = [];
  const start = () =>
    startWsl({
      program: wsl.program,
      distro: distroNames[0]!,
      feed: feedOf(feed.dir),
      runtimeDir: NodePath.join(dir, "windows", "runtime"),
      log: (line) => log.push(line),
      notify: (title) => notified.push(title),
      start: { port: 0 },
      runOn: () => {},
      reports: () => {},
      telemetry: () => {},
    });
  return { dir, feed: feed.dir, manifest: feed.manifest, home, wsl, start, log, notified, store: NodePath.join(home, `.${brand().id}`, "store") };
}

it.skipIf(process.platform === "win32")("lists WSL 2 distributions, default first, excluding WSL 1 and Docker Desktop", async () => {
  expect(await distros((await machine(["Ubuntu-24.04", "docker-desktop", "Debian"])).wsl.program)).toEqual(["Ubuntu-24.04", "Debian"]);
  const dir = NodeFS.mkdtempSync(NodePath.join(root, "wsl1-"));
  expect(await distros(standInWsl(dir, { distros: [], wsl1: ["Ubuntu"], home: NodePath.join(dir, "home"), env: {} }).program)).toEqual([]);
  expect(await distros((await machine([])).wsl.program)).toEqual([]);
  expect(await distros(NodePath.join(root, "no-such-wsl"))).toEqual([]);
});

it.skipIf(process.platform === "win32")("syncs signed manifest layers into WSL store once, skips downloads on restart, and reports WSL shutdown", async () => {
  const on = await machine();
  const first = on.start();
  const origin = await first.ready();
  expect(first.status()).toEqual({ phase: "ready", version: "1" });
  expect(on.wsl.asked().every((d) => d === "Ubuntu")).toBe(true);
  expect(NodeFS.existsSync(NodePath.join(on.store, "shell", "222222222222", "resources", "launcher.cjs"))).toBe(true);
  expect(NodeFS.existsSync(NodePath.join(on.store, "native", "444444444444-555555555555", ".ready"))).toBe(true);

  const said = (await (await fetch(`${origin}/env`)).json()) as { env: Record<string, string>; pid: number };
  expect(said.env.APP_DOCS).toBe(NodePath.join(on.home, `.${brand().id}`, "documents"));
  expect(said.env.PATH).toContain("/usr/bin");
  expect((await fetch(`${origin}/stats`)).status).toBe(200);
  await first.stop();
  expect(alive(said.pid)).toBe(false);
  expect(first.ended()).toBe(false);

  // Restart with same manifest: zero downloads, only env + store probe + backend exec.
  const asked = on.wsl.asked().length;
  const again = on.start();
  const pid = ((await (await fetch(`${await again.ready()}/env`)).json()) as { pid: number }).pid;
  expect(on.log.filter((l) => l.startsWith("downloading "))).toHaveLength(1);
  expect(on.wsl.asked().length - asked).toBe(3);

  for (const p of [on.wsl.backend(), pid]) process.kill(p, "SIGKILL");
  await expect.poll(() => again.ended(), { timeout: 10_000 }).toBe(true);
  expect(again.status()).toEqual({ phase: "failed", error: "WSL (Ubuntu) stopped" });
  await expect(again.ready()).rejects.toThrow("WSL (Ubuntu) stopped");
}, 60_000);

it.skipIf(process.platform === "win32")("runs only once Windows reaches the server, which says it is ready before that", async () => {
  const on = await machine();
  // Windows's forwarding into WSL opens a second after the server there answers.
  const real = globalThis.fetch;
  let refused = 0;
  const forwarding = vi.spyOn(globalThis, "fetch").mockImplementation((...asked) => (++refused <= 2 ? Promise.reject(new TypeError("fetch failed")) : real(...asked)));
  onTestFinished(() => forwarding.mockRestore());
  const runtime = on.start();
  const phases = new Set<string>();
  const watch = setInterval(() => phases.add(runtime.status().phase), 20);
  onTestFinished(() => clearInterval(watch));
  await runtime.ready();
  expect(refused).toBe(3);
  expect([...phases]).not.toContain("ready");
  expect([...phases]).toContain("starting");
  expect(runtime.status()).toEqual({ phase: "ready", version: "1" });
  await runtime.stop();
}, 60_000);

it.skipIf(process.platform === "win32")("updates WSL incrementally by downloading only the changed app layer and pruning the old hash", async () => {
  const on = await machine();
  const first = on.start();
  await first.ready();
  await first.stop();

  // Publish 0.5.5 where ONLY `app` changed; remove heavy blobs from feed to prove they are never re-downloaded.
  await linuxFeed(on.feed, keys.privateKey, { launcher, version: "0.5.5", appHash: "999999999999" });
  const linux = on.manifest.systems["linux-x64"]!;
  for (const unchanged of [linux.shell, linux.node, linux.engine, linux.deps]) {
    NodeFS.rmSync(NodePath.join(on.feed, unchanged.file), { force: true });
  }

  const updated = on.start();
  await updated.ready();
  expect(on.log.filter((l) => l.startsWith("downloading "))).toEqual([
    expect.stringContaining("5 WSL layer(s) for 0.5.4"),
    expect.stringContaining("1 WSL layer(s) for 0.5.5"),
  ]);
  expect(NodeFS.readdirSync(NodePath.join(on.store, "app"))).toEqual(["999999999999"]);
  await updated.stop();

  // Pretty-printed current.json is still recognized as up-to-date (no redundant switch), and engine-only changes trigger a sync even if version & app stay the same.
  const currentFile = NodePath.join(on.store, "current.json");
  NodeFS.writeFileSync(currentFile, `${JSON.stringify(JSON.parse(NodeFS.readFileSync(currentFile, "utf8")), null, 2)}\n`);
  const logsBefore = on.log.length;
  const steady = on.start();
  await steady.ready();
  await steady.stop();
  expect(on.log.slice(logsBefore).some((l) => l.startsWith("WSL store switched"))).toBe(false);

  await linuxFeed(on.feed, keys.privateKey, { launcher, version: "0.5.5", appHash: "999999999999", engineHash: "888888888888" });
  const engineOnly = on.start();
  await engineOnly.ready();
  expect(NodeFS.readdirSync(NodePath.join(on.store, "engine"))).toEqual(["888888888888"]);
  await engineOnly.stop();
}, 60_000);

it.skipIf(process.platform === "win32")("retries transient WSL -1 failures and reports persistent failures", async () => {
  const once = await machine(["Ubuntu"], undefined, {}, { word: "tar", times: 1 });
  const started = once.start();
  await started.ready();
  expect(started.status()).toEqual({ phase: "ready", version: "1" });
  await started.stop();

  const always = await machine(["Ubuntu"], undefined, {}, { word: "tar", times: 10 });
  const failed = always.start();
  await expect(failed.ready()).rejects.toThrow("failed to extract WSL shell layer into Ubuntu");
  expect(failed.setUpBefore).toBe(false);
}, 60_000);

it.skipIf(process.platform === "win32")("marks setUpBefore from WSL's store probe before downloading an update, before the backend starts", async () => {
  const on = await machine();
  const first = on.start();
  await first.ready();
  await first.stop();

  // Publish an app-only update and fail tar during extraction so the backend never starts:
  // setUpBefore must already be true from the store probe so startup progress is not treated as first-time setup.
  await linuxFeed(on.feed, keys.privateKey, { launcher, version: "0.5.5", appHash: "999999999999" });
  const failingWsl = standInWsl(on.dir, {
    distros: ["Ubuntu"],
    home: on.home,
    env: { ...fakes(), [`${ID}_RUNTIME_PACK`]: NodePath.join(on.dir, "pack"), SHELL: "/bin/sh" },
    failing: { word: "tar", times: 10 },
  });
  const updating = startWsl({
    program: failingWsl.program,
    distro: "Ubuntu",
    feed: feedOf(on.feed),
    runtimeDir: NodePath.join(on.dir, "windows", "runtime"),
    log: () => {},
    notify: () => {},
    start: { port: 0 },
    runOn: () => {},
    reports: () => {},
    telemetry: () => {},
  });
  await expect(updating.ready()).rejects.toThrow("failed to extract WSL app layer into Ubuntu");
  expect(updating.setUpBefore).toBe(true);
}, 60_000);

it.skipIf(process.platform === "win32")("respects <ID>_HOME inside WSL and leaves ~/.<id> untouched", async () => {
  const named = NodePath.join(root, `named-home-${Date.now()}`);
  const on = await machine(["Ubuntu"], undefined, { [`${ID}_HOME`]: named });
  const run = on.start();
  const origin = await run.ready();
  expect(NodeFS.existsSync(NodePath.join(named, "store", "current.json"))).toBe(true);
  expect(((await (await fetch(`${origin}/env`)).json()) as { env: Record<string, string> }).env.APP_DOCS).toBe(NodePath.join(named, "documents"));
  await run.stop();
  expect(NodeFS.existsSync(NodePath.join(on.home, `.${brand().id}`))).toBe(false);
  NodeFS.rmSync(named, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("passes stateFile safely as a positional argument so shell metacharacters in <ID>_HOME cannot execute commands", async () => {
  const marker = NodePath.join(root, `injected-${Date.now()}`);
  const tricky = NodePath.join(root, `home-$(touch ${marker})-ok`);
  const on = await machine(["Ubuntu"], undefined, { [`${ID}_HOME`]: tricky });
  const run = on.start();
  await run.ready();
  await run.stop();
  expect(NodeFS.existsSync(marker)).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(tricky, "store", "current.json"))).toBe(true);
  NodeFS.rmSync(tricky, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("explains missing shared libraries like libatomic.so.1 when WSL Node cannot start", async () => {
  const node = NodePath.join(root, "node-without-libatomic");
  NodeFS.writeFileSync(node, "#!/bin/sh\necho \"$0: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory\" >&2\nexit 127\n", { mode: 0o755 });
  const lacking = (await machine(["Ubuntu"], node)).start();
  await expect(lacking.ready()).rejects.toThrow("WSL (Ubuntu) lacks libatomic.so.1, which the app needs there: install it in WSL (sudo apt install libatomic1)");
  expect(lacking.status()).toEqual({ phase: "failed", error: "WSL (Ubuntu) lacks libatomic.so.1, which the app needs there: install it in WSL (sudo apt install libatomic1)" });
  expect(lacking.ended()).toBe(false);
});
