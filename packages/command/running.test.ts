import { spawnSync } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runtimePaths, writeJson } from "@platform/desktop/home.ts";
import { UPDATING_HEADER } from "@platform/desktop/protocol.ts";
import { brand } from "@platform/shared/built.ts";
import { aHome, standIn } from "./app.testing.ts";
import { appAt, NotAnswering } from "./running.ts";

/** The app found by what its home keeps, started where it does not run, and waited for, against a stand-in at its address. */

/** A server's port that answers as `answer` does, kept in `file` as the app keeps one. */
async function keptAt(file: string, answer: RequestListener) {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  const { port } = server.address() as AddressInfo;
  writeJson(file, { port });
  return `http://127.0.0.1:${port}`;
}

const never = () => {
  throw new Error("it was started");
};
const running = (home: string) => appAt(home, never).now();

describe("the app is found", () => {
  it("at its front, which says how it is", async () => {
    const home = aHome();
    expect(await running(home)).toBeUndefined();
    const app = await standIn(home);
    expect(await running(home)).toEqual({ origin: app.origin, state: { app: brand().id, state: "ready" } });
    app.state = { state: "starting", step: "Downloading the runtime", percent: 43 };
    expect((await running(home))?.state).toMatchObject(app.state);
    await app.close();
    expect(await running(home)).toBeUndefined();
  });

  it("nowhere where another program holds the port it had", async () => {
    const home = aHome();
    await keptAt(runtimePaths(home).front, (_, response) => response.end(JSON.stringify({ app: "another", state: "ready", name: "Another" })));
    expect(await running(home)).toBeUndefined();
  });

  it("at its server itself where no front is before it, or one that did not start it, as long as the process of its record runs", async () => {
    const home = aHome();
    const paths = runtimePaths(home);
    const origin = await keptAt(paths.state, (request, response) => response.writeHead(request.url === "/api/about" ? 200 : 404).end(JSON.stringify({ name: brand().name, version: "1.0.0" })));
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.pid, `${spawnSync(process.execPath, ["-e", ""]).pid}\n`);
    expect(await running(home)).toBeUndefined();
    writeFileSync(paths.pid, `${process.pid}\n`);
    expect(await running(home)).toEqual({ origin, state: { app: brand().id, state: "ready" } });
    const front = await standIn(home);
    expect((await running(home))?.origin).toBe(front.origin);
    front.state = { state: "failed", step: "another copy of the app is running on this home folder" };
    expect((await running(home))?.origin).toBe(origin);
  });

  it("where it is from before its front said how it is, by what it says of itself", async () => {
    const home = aHome();
    let updating = false;
    const origin = await keptAt(runtimePaths(home).front, (request, response) => {
      if (updating) response.writeHead(503, { [UPDATING_HEADER]: encodeURIComponent("Updating to 0.9.1…") }).end("{}");
      else response.writeHead(request.url === "/api/about" ? 200 : 404).end(JSON.stringify({ name: brand().name, version: "0.9.0" }));
    });
    expect((await running(home))?.state.state).toBe("ready");
    updating = true;
    expect(await running(home)).toEqual({ origin, state: { app: brand().id, state: "starting", step: "Updating to 0.9.1…" } });
  });
});

describe("the app is waited for", () => {
  const soon = () => Date.now() + 20_000;

  it("started once where it does not run, however many ask", async () => {
    const home = aHome();
    const start = vi.fn(() => void setTimeout(() => void standIn(home).then((app) => {
      app.state = { state: "starting", step: "Starting" };
      setTimeout(() => (app.state = { state: "ready" }), 500);
    }), 300));
    const app = appAt(home, start);
    const told = vi.fn();
    const [one, other] = await Promise.all([app.answering({ until: soon(), told }), app.answering({ until: soon() })]);
    expect(one).toBe(other);
    expect(start).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledWith("Starting");
  });

  it("woken where it rests", async () => {
    const home = aHome();
    const app = await standIn(home);
    app.state = { state: "resting" };
    app.onRetry = () => (app.state = { state: "ready" });
    expect(await appAt(home, never).answering({ until: soon() })).toBe(app.origin);
    expect(app.retried).toBe(1);
  });

  it("no longer than asked, and then told how far it is", async () => {
    const home = aHome();
    const app = await standIn(home);
    app.state = { state: "starting", step: "Downloading the runtime", percent: 43 };
    await expect(appAt(home, never).answering({ until: Date.now() + 300 })).rejects.toEqual(expect.objectContaining({ message: "Downloading the runtime (43%)", failed: false }));
  });

  it("no more once it failed again after it was asked to start again, or never showed", async () => {
    const home = aHome();
    const app = await standIn(home);
    app.state = { state: "failed", step: "It did not start: no network" };
    app.onRetry = () => (app.state = { state: "failed", step: "It did not start: still no network" });
    await expect(appAt(home, never).answering({ until: soon() })).rejects.toEqual(expect.objectContaining({ message: "It did not start: still no network", failed: true }));
    expect(app.retried).toBe(1);
    const start = vi.fn();
    const nowhere = appAt(aHome(), start, 500);
    await expect(nowhere.answering({ until: soon() })).rejects.toBeInstanceOf(NotAnswering);
    expect(start).toHaveBeenCalledTimes(1);
    // Asked again later, it is started again.
    await expect(nowhere.answering({ until: soon() })).rejects.toBeInstanceOf(NotAnswering);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("no more once the agent wants it no more", async () => {
    const cancel = new AbortController();
    const waiting = appAt(aHome(), () => cancel.abort()).answering({ until: soon(), signal: cancel.signal });
    await expect(waiting).rejects.toThrow(/aborted/);
  });
});
