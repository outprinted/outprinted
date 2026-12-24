import { mkdirSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { controlAddress } from "@platform/desktop/core.ts";
import { envName, readJson, runtimePaths, writeJson } from "@platform/desktop/home.ts";
import { brand } from "@platform/shared/built.ts";
import { countsSaid } from "@platform/shared/telemetry.ts";
import { aHome, aListing, standIn } from "./app.testing.ts";
import { type CommandApp, runCommand } from "./command.ts";

/**
 * What a person asks of the command in a terminal, and what it says and does
 * then: on a home of the test's own, the app a stand-in, and what the app
 * does with the person's agents written down.
 */

const { id, name } = brand();
const COUNTS = `${countsSaid(name)} Turn it off: npx ${id} telemetry off`;

/** The command on a home of its own: `run` says what it printed, and how it ended. */
function terminal() {
  const home = aHome();
  vi.stubEnv(`${id.toUpperCase()}_HOME`, home);
  const said: string[] = [];
  for (const way of ["log", "error"] as const) vi.spyOn(console, way).mockImplementation((line: string) => void said.push(line));
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });
  const agents = {
    letIn: vi.fn(async () => true),
    connect: vi.fn(async (_: string, named: readonly string[]) => ({ said: named.map((agent) => `${agent} connected`), failed: named.includes("none") })),
    disconnect: vi.fn(async () => ({ said: ["Agent: taken out"], failed: false })),
  };
  /** The usage counts as the app that runs has them. */
  const counts: Array<{ on: boolean; told: boolean; held?: string } | undefined> = [{ on: true, told: false }];
  const telemetry: CommandApp["telemetry"] = async (_, asked) => {
    if (asked && counts[0]) counts[0] = { ...counts[0], told: true, ...("on" in asked ? asked : {}) };
    return counts[0];
  };
  const starDue = vi.fn(async () => true);
  const app: CommandApp = { shell: {}, about: "makes parts", next: "Ask for one.", program: "/nowhere", listing: () => aListing("1.0.0", []), elsewhere: () => false, agents, telemetry, starDue };
  return {
    home,
    agents,
    starDue,
    counts,
    run: async (...args: string[]) => {
      said.length = 0;
      process.exitCode = undefined;
      await runCommand(app, args);
      return { said: said.join("\n"), exit: process.exitCode ?? 0 };
    },
  };
}

/** Holds the app's control address in `home`, as a start with no window does: it leaves as it is asked to, and keeps what it was told. */
async function holds(home: string) {
  const told: string[] = [];
  mkdirSync(runtimePaths(home).dir, { recursive: true });
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      told.push(line);
      if (line === "make way") socket.write("leaving\n");
      if (line !== "open") socket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(controlAddress(home), resolve));
  onTestFinished(() => void server.close());
  return told;
}

describe("the command", () => {
  it("says what it does, and its version, and nothing of a word it does not know but where to look", async () => {
    const { run } = terminal();
    const help = await run();
    expect(help.said).toContain("makes parts");
    expect(help.said).toContain(`npx ${id} install [agent...]`);
    expect(await run("--help")).toEqual(help);
    expect((await run("-v")).said).toMatch(/^\d+\.\d+\.\d+$/);
    expect(await run("fly")).toEqual({ said: `${name} does no "fly": npx ${id} help lists what it does.`, exit: 2 });
  });

  it("connects the agents named, or all, once the app lets them in, and says where it is and what to do next; an agent it did not connect is a failure", async () => {
    const { home, run, agents, starDue } = terminal();
    const app = await standIn(home);
    const { said, exit } = await run("install", "one", "other");
    expect(agents.letIn).toHaveBeenCalledWith(app.origin, true);
    expect(agents.connect).toHaveBeenCalledWith(app.origin, ["one", "other"]);
    // That it counts its use is said the first time, before there is anything to count.
    expect(said).toBe(`one connected\nother connected\n${COUNTS}\n${name} is ready at ${app.origin}. Ask for one.`);
    expect(exit).toBe(0);
    expect((await run("install", "one")).said).toBe(`one connected\n${name} is ready at ${app.origin}. Ask for one.`);
    expect(await run("install", "none")).toEqual({ said: "none connected", exit: 1 });
    // An agent that runs it has no terminal: a star is not asked for, nor kept as asked for (star.test.ts has the asking).
    expect(starDue).not.toHaveBeenCalled();
  });

  it("leaves an app older than itself to bring itself up to date before it connects an agent, and goes on with one that does not", async () => {
    vi.stubGlobal("__APP_VERSION__", "2.0.0");
    onTestFinished(() => void vi.unstubAllGlobals());
    const { home, run, agents } = terminal();
    const app = await standIn(home);
    agents.connect.mockImplementation(async () => ({ said: [`connected by ${app.version}`], failed: false }));
    const updated = setTimeout(() => (app.version = "2.0.0"), 600);
    onTestFinished(() => clearTimeout(updated));
    const began = Date.now();
    expect((await run("install")).said).toMatch(/^connected by 2\.0\.0\n/);
    // As soon as it is, not once the half minute it may take is over.
    let now = Date.now();
    expect(now - began).toBeLessThan(15_000);
    app.version = "1.0.0";
    vi.spyOn(Date, "now").mockImplementation(() => (now += 5_000));
    expect((await run("install")).said).toMatch(/^connected by 1\.0\.0\n/);
  });

  it("says why the app did not start, and where its log is, and ends as one that failed", async () => {
    const { home, run, agents } = terminal();
    const app = await standIn(home);
    app.state = { state: "failed", step: "It did not start: no network" };
    expect(await run("install")).toEqual({ said: `${name} did not start. It did not start: no network. Its log is ${runtimePaths(home).appLog}.`, exit: 1 });
    expect(agents.connect).not.toHaveBeenCalled();
  });

  it("says how the app is", async () => {
    const { home, run } = terminal();
    expect((await run("status")).said).toBe(`${name} does not run.`);
    const app = await standIn(home);
    expect((await run("status")).said).toBe(`${name} runs at ${app.origin}.`);
    app.state = { state: "resting" };
    expect((await run("status")).said).toMatch(/rests at .*starts again as something does/);
    app.state = { state: "starting", step: "Downloading the runtime", percent: 43 };
    expect((await run("status")).said).toBe(`${name} is starting at ${app.origin}. Downloading the runtime (43%).`);
    app.state = { state: "failed", step: "It did not start: no network" };
    expect((await run("status")).said).toMatch(/did not start\. It did not start: no network\. Its log is/);
  });

  it("says whether it counts its use, and turns that on and off, in the app that runs", async () => {
    const { home, run, counts } = terminal();
    await standIn(home);
    expect((await run("telemetry")).said).toBe(`On.\n${COUNTS}`);
    expect(counts).toEqual([{ on: true, told: false }]);
    expect((await run("telemetry", "off")).said).toBe("Off. Nothing is counted, and what was sent is deleted.");
    expect(counts).toEqual([{ on: false, told: true }]);
    expect((await run("telemetry", "on")).said).toMatch(/^On\./);
    counts[0] = { on: false, told: true, held: "DO_NOT_TRACK" };
    expect((await run("telemetry")).said).toBe("Off, as DO_NOT_TRACK is set.");
    counts[0] = undefined;
    expect((await run("telemetry")).said).toBe(`${name} counts nothing here.`);
    expect(await run("telemetry", "maybe")).toMatchObject({ said: expect.stringContaining("followed by on or off"), exit: 2 });
  });

  it("with no app running keeps the person's no in its home, and has what was sent deleted itself", async () => {
    const { home, run } = terminal();
    const got: string[] = [];
    const site = createHttpServer((request, response) => (got.push(`${request.method} ${request.url}`), response.end("{}")));
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void site.close());
    vi.stubEnv(envName("REPORTS"), `http://127.0.0.1:${(site.address() as AddressInfo).port}/api/reports`);
    vi.stubEnv(envName("TELEMETRY"), "1");
    writeJson(join(runtimePaths(home).userData, "telemetry.json"), { told: true, id: "an-id" });
    expect((await run("telemetry")).said).toMatch(/^On\./);
    expect(got).toEqual([]);
    expect((await run("telemetry", "off")).said).toMatch(/^Off\./);
    expect(got).toEqual(["DELETE /api/telemetry/an-id"]);
    expect(readJson(join(runtimePaths(home).userData, "telemetry.json"))).toEqual({ told: true, off: true });
  });

  it("opens it where it has a window, and stops it", async () => {
    const { home, run } = terminal();
    expect((await run("stop")).said).toBe(`${name} does not run.`);
    const app = await standIn(home);
    // One started from another system, which holds no control address here.
    expect((await run("stop")).said).toMatch(/quit it there/);
    const told = await holds(home);
    expect((await run("open")).said).toBe(app.origin);
    expect((await run("stop")).said).toBe(`${name} stopped.`);
    expect(told).toEqual(["open", "quit"]);
  });

  it("takes itself out of the agents named, or of all, and then stops the app too, unless it never came here", async () => {
    const { home, run, agents } = terminal();
    expect((await run("uninstall")).said).toBe(`${name} is not on this computer.`);
    const app = await standIn(home);
    const told = await holds(home);
    expect((await run("uninstall", "one")).said).toBe("Agent: taken out");
    expect(agents.disconnect).toHaveBeenCalledWith(app.origin, ["one"]);
    expect(told).toEqual([]);
    const { said } = await run("uninstall");
    expect(said).toMatch(new RegExp(`^Agent: taken out\n${name} stopped\\.\nWhat you made is kept in `));
    expect(told).toEqual(["make way"]);
  });
});
