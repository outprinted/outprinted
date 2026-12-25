import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { counted } from "../../account/counts";
import { brand } from "../../shared/built";
import { changeSetup } from "../../store/setup";
import { readKv } from "../../store/store";
import { answerMcp } from "./-mcp";
import { HANDLERS } from "./mcp-door";

/**
 * How the person makes their documents, as the page asks `/api/mcp-door`:
 * first-run setup state and switches kept in `setup.json`, one-click tool
 * connection/disconnection, and Windows/WSL backend switching on the desktop
 * app (`APP_DESKTOP`). The leading "-" keeps this file from being taken for a route.
 */
const call = async (method: "GET" | "POST", body?: unknown) => {
  const r = await HANDLERS[method]({ params: {}, request: new Request(`http://127.0.0.1:47123/api/mcp-door`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }) });
  return [r.status, await r.json()] as [number, Record<string, any>];
};

beforeEach(() => void changeSetup(() => ({ asked: false, agent: true, tools: false, connected: [] })));
afterEach(() => void vi.unstubAllEnvs());

describe("outside the desktop app", () => {
  it("has no first-run setup or tool door, while allowing the runtime agent toggle", async () => {
    expect(await call("GET")).toEqual([200, { outside: true }]);
    expect((await call("POST", { do: "connect", tool: "cursor" }))[0]).toBe(404);
    expect((await call("POST", { do: "setup", tools: true }))[0]).toBe(404);
    expect(await call("POST", { do: "setup", agent: false })).toEqual([200, { outside: true, setup: { asked: true, agent: false, tools: false } }]);
    expect(await call("GET")).toEqual([200, { outside: true, setup: { asked: true, agent: false, tools: false } }]);
    expect(await call("POST", { do: "setup", agent: true })).toEqual([200, { outside: true }]);
    expect(await call("GET")).toEqual([200, { outside: true }]);
    expect((await call("POST", { do: "labs", on: "yes" }))[0]).toBe(400);
    expect(await call("POST", { do: "labs", on: true })).toEqual([200, { outside: true, labs: true }]);
    expect(await call("GET")).toEqual([200, { outside: true, labs: true }]);
    expect(await call("POST", { do: "labs", on: false })).toEqual([200, { outside: true }]);
    expect(await call("GET")).toEqual([200, { outside: true }]);
  });
});

describe("on the desktop app", () => {
  beforeEach(() => void vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:47125/desktop"));

  it("keeps whether the Set up screen is done and the switches in its home, for every browser of theirs", async () => {
    const setupOf = async (body?: unknown) => {
      const [status, got] = await call(body ? "POST" : "GET", body);
      return [status, got.setup];
    };
    expect(await setupOf()).toEqual([200, { asked: false, agent: true, tools: false }]);
    expect(await setupOf({ do: "setup", asked: true, agent: false, tools: true })).toEqual([200, { asked: true, agent: false, tools: true }]);
    expect(JSON.parse(readKv("setup")!)).toMatchObject({ asked: true, agent: false, tools: true });
    expect(await setupOf({ do: "setup", agent: true })).toEqual([200, { asked: true, agent: true, tools: true }]);
    expect((await call("POST", { do: "setup", agent: "yes" }))[0]).toBe(400);
    expect((await call("POST", { do: "labs", on: "yes" }))[0]).toBe(400);
    expect((await call("POST", { do: "labs", on: true }))[1].labs).toBe(true);
    expect((await call("GET"))[1].labs).toBe(true);
    expect((await call("POST", { do: "labs", on: false }))[1].labs).toBeUndefined();
    expect((await call("GET"))[1].labs).toBeUndefined();
  });

  it("keeps that a star was asked for, which is never unsaid", async () => {
    const asked = { asked: false, agent: true, tools: false, starAsked: true };
    expect((await call("POST", { do: "setup", starAsked: true }))[1].setup).toEqual(asked);
    expect((await call("GET"))[1].setup).toEqual(asked);
    expect((await call("POST", { do: "setup", starAsked: false }))[0]).toBe(400);
    expect((await call("POST", { do: "setup", tools: true }))[1].setup).toEqual({ ...asked, tools: true });
  });

  it("refuses external MCP requests while tools are off, and allows them without keys once switched on", async () => {
    const mcp = () =>
      answerMcp(
        new Request("http://127.0.0.1:47123/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } }),
        }),
      );
    const refused = await mcp();
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/My own coding agents over MCP/);
    await call("POST", { do: "setup", tools: true });
    const allowed = await mcp();
    expect(allowed.status).toBe(200);
    await allowed.body?.cancel();
  });

  it("connects an installed tool with no key, and Disconnect takes out what it wrote", async () => {
    const home = mkdtempSync(join(tmpdir(), "cad-door-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    mkdirSync(join(home, ".cursor"));
    expect((await call("POST", { do: "connect", tool: "cursor" }))[0]).toBe(409);
    await call("POST", { do: "setup", tools: true });
    const [, { door, outside }] = await call("POST", { do: "connect", tool: "cursor" });
    expect(outside).toBe(true);
    expect(door.address).toBe("http://127.0.0.1:47123/api/mcp");
    expect(door.tools.find((t: { id: string }) => t.id === "cursor")).toMatchObject({ installed: true, connected: true, file: "~/.cursor/mcp.json" });
    const file = join(home, ".cursor", "mcp.json");
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers[brand().id]).toEqual({ url: "http://127.0.0.1:47123/api/mcp" });
    // By the app's command, of which the version alone is asked for: what runs is never the asker's to say.
    for (const command of ["1.2", "1.2.3 && curl x", "latest", ["npx"], { command: "sh" }]) expect((await call("POST", { do: "connect", tool: "cursor", command }))[0]).toBe(400);
    expect((await call("POST", { do: "connect", tool: "cursor", command: "1.2.3" }))[0]).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers[brand().id].args).toContain(`${brand().id}@1.2.3`);
    const [, { door: after }] = await call("POST", { do: "disconnect", tool: "cursor" });
    expect(after.tools.find((t: { id: string }) => t.id === "cursor").connected).toBe(false);
    expect(() => readFileSync(file)).toThrow();
  });

  it("says whether the desktop app counts its use, and turns that on and off through its launcher; an agent's tool that passes the Set up screen by has told the person nothing", async () => {
    let telemetry: object | undefined = { on: true, told: false };
    const asked: unknown[] = [];
    const { createServer } = await import("node:http");
    const launcher = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        if (request.method === "POST") asked.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(request.method === "POST" ? {} : { app: "0.3.5", telemetry }));
      });
    });
    await new Promise<void>((resolve) => launcher.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("APP_DESKTOP", `http://127.0.0.1:${(launcher.address() as { port: number }).port}/desktop?key=secret`);
      expect((await call("GET"))[1].telemetry).toEqual({ on: true, told: false });
      counted("build");
      expect((await call("POST", { do: "telemetry", told: true }))[0]).toBe(200);
      expect((await call("POST", { do: "telemetry", on: false }))[0]).toBe(200);
      for (const said of [{}, { on: "no" }, { told: false }, { counts: { build: 1 } }]) expect((await call("POST", { do: "telemetry", ...said }))[0]).toBe(400);
      expect((await call("POST", { do: "setup", asked: true, tools: true }))[0]).toBe(200);
      // What was counted before the person said anything goes first, for the launcher to drop.
      expect(asked).toEqual([{ telemetry: { counts: { build: 1 } } }, { telemetry: { told: true } }, { telemetry: { on: false } }]);
      // A build that counts nothing.
      telemetry = undefined;
      expect((await call("GET"))[1].telemetry).toBeUndefined();
      expect((await call("POST", { do: "telemetry", on: true }))[0]).toBe(400);
      expect(asked).toHaveLength(3);
    } finally {
      launcher.close();
    }
  });

  it("says where the desktop app's server runs, where it may run in more than one place, and asks the app to move it there; the MCP address the one the app names", async () => {
    const asked: unknown[] = [];
    let runs = { on: "here", title: "Windows", places: [{ id: "here", title: "Windows" }] };
    const { createServer } = await import("node:http");
    const launcher = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        if (request.method === "POST") asked.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(request.method === "POST" ? { moving: true } : { app: "0.3.5", runs }));
      });
    });
    await new Promise<void>((resolve) => launcher.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("APP_DESKTOP", `http://127.0.0.1:${(launcher.address() as { port: number }).port}/desktop?key=secret`);
      // One place alone: nothing to choose.
      expect((await call("GET"))[1].runs).toBeUndefined();
      runs = { ...runs, places: [...runs.places, { id: "wsl:Ubuntu", title: "WSL (Ubuntu)" }] };
      expect((await call("GET"))[1].runs).toEqual(runs);
      expect((await call("POST", { do: "runs", on: "wsl:Debian" }))[0]).toBe(400);
      const [status, moved] = await call("POST", { do: "runs", on: "wsl:Ubuntu" });
      expect(status).toBe(200);
      expect(moved.runs).toEqual({ ...runs, on: "wsl:Ubuntu", title: "WSL (Ubuntu)" });
      expect(asked).toEqual([{ runOn: "wsl:Ubuntu" }]);
      // In WSL the address its tools reach it at is its own, as the launcher names it, not the page's.
      vi.stubEnv("APP_ADDRESS", "http://127.0.0.1:47124");
      expect((await call("GET"))[1].door.address).toBe("http://127.0.0.1:47124/api/mcp");
    } finally {
      launcher.close();
    }
  });
});
