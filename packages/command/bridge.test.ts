import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { aHome, aListing, held, type StandIn, standIn } from "./app.testing.ts";
import { bridge, type BridgeInput } from "./bridge.ts";
import { appAt } from "./running.ts";
import { lines } from "./wire.ts";

/**
 * The bridge as a coding agent has it, a line of JSON each way, with a
 * stand-in for the app: what it answers while the app does not run, what a
 * call does then, and what becomes of one the app does not answer.
 */

type Said = { id?: number | string | null; method?: string; params?: Record<string, any>; result?: Record<string, any>; error?: { code: number; message: string; data?: unknown } };

const SHIPPED = aListing("1.0.0", ["measure"]);
const ALONE = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "agent", version: "2" } };

/** An agent with the bridge: what it says, and what it is answered. */
function agent(home: string, given: Partial<BridgeInput> & { start?: () => void } = {}) {
  const { start = () => {}, ...rest } = given;
  const input = new PassThrough();
  const output = new PassThrough();
  const said: Said[] = [];
  let heard = () => {};
  output.setEncoding("utf8");
  output.on("data", lines((line) => (said.push(JSON.parse(line) as Said), heard())));
  const over = bridge({ input, output, home, app: appAt(home, start), shipped: SHIPPED, letIn: async () => true, waitMs: 10_000, ...rest });
  onTestFinished(() => void input.end());
  let id = 0;
  const until = async (find: (s: Said) => boolean): Promise<Said> => {
    for (;;) {
      const found = said.find(find);
      if (found) return found;
      await new Promise<void>((resolve) => (heard = resolve));
    }
  };
  const write = (message: object) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  return {
    said,
    input,
    over,
    until,
    write,
    ask: async (method: string, params: object = {}) => {
      const asked = (id += 1);
      write({ id: asked, method, params });
      return until((s) => s.id === asked);
    },
    greet: (protocolVersion = "2025-06-18") => {
      write({ id: "hello", method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
      return until((s) => s.id === "hello");
    },
  };
}

const names = (said: Said) => (said.result?.tools as Array<{ name: string }>).map((tool) => tool.name);
const text = (said: Said) => said.result?.content[0].text as string;

describe("while the app does not run", () => {
  it("greets an agent and lists the tools, in a session of the version it asks for or to a request on its own, and starts nothing", async () => {
    const home = aHome();
    const start = vi.fn();
    const old = agent(home, { start });
    expect((await old.greet()).result).toMatchObject({ protocolVersion: "2025-06-18", instructions: "parts are shown at http://127.0.0.1:47123" });
    expect((await agent(home, { start }).greet("2024-01-01")).result?.protocolVersion).toBe("2025-11-25");
    old.write({ method: "notifications/initialized" });
    expect(names(await old.ask("tools/list"))).toEqual(["measure"]);
    expect((await old.ask("ping")).result).toEqual({});
    const now = agent(home, { start });
    expect((await now.ask("server/discover", { _meta: ALONE })).result).toMatchObject({ supportedVersions: ["2026-07-28"], instructions: "parts are shown at http://127.0.0.1:47123" });
    expect((await now.ask("tools/list", { _meta: ALONE })).result).toMatchObject({ resultType: "complete" });
    expect(start).not.toHaveBeenCalled();
  });

  it("says which protocol versions there are where it is asked in another, and what it does not answer", async () => {
    const { ask, input, until } = agent(aHome());
    expect((await ask("server/discover", { _meta: { ...ALONE, "io.modelcontextprotocol/protocolVersion": "2031-01-01" } })).error).toEqual({ code: -32022, message: "Unsupported protocol version: 2031-01-01", data: { supported: ["2026-07-28"], requested: "2031-01-01" } });
    expect((await ask("server/discover")).error?.code).toBe(-32601);
    input.write("[]\n");
    expect((await until((s) => s.id === null)).error?.code).toBe(-32600);
    input.write("{nothing\n");
    expect((await until((s) => s.error?.code === -32700)).id).toBeNull();
  });

  it("starts it for a call, says how far it is meanwhile, and gives its answer", async () => {
    const home = aHome();
    let app: StandIn | undefined;
    const start = () => void standIn(home).then((started) => {
      app = started;
      started.state = { state: "starting", step: "Downloading the runtime", percent: 7 };
      setTimeout(() => (started.state = { state: "ready" }), 600);
    });
    const { ask, said, greet } = agent(home, { start });
    await greet();
    expect(text(await ask("tools/call", { name: "measure", _meta: { progressToken: "t" } }))).toBe("measure done");
    const notes = said.filter((s) => s.method === "notifications/progress").map((s) => s.params!);
    expect(notes.map((n) => n.message)).toEqual(["Starting", "Downloading the runtime (7%)"]);
    expect(notes.every((n, i) => n.progressToken === "t" && n.progress > (notes[i - 1]?.progress ?? 0) && n.progress < 1)).toBe(true);
    expect(app!.had.at(-1)!.headers).toMatchObject({ "mcp-protocol-version": "2025-06-18", "user-agent": "agent/1" });
  });

  it("answers a call it cannot take in time with how far the app is, to be called again, and one the app does not start for with why", async () => {
    const home = aHome();
    const app = await standIn(home);
    app.state = { state: "starting", step: "Downloading the runtime", percent: 43 };
    const { ask } = agent(home, { waitMs: 300 });
    const waiting = await ask("tools/call", { name: "measure", _meta: ALONE });
    expect(waiting.result).toMatchObject({ isError: true, resultType: "complete" });
    expect(text(waiting)).toMatch(/getting ready on this computer, so nothing ran yet\. Downloading the runtime \(43%\)\. Call this again/);
    expect((await ask("prompts/get", { name: "p" })).error?.message).toMatch(/Downloading the runtime \(43%\)/);
    app.state = { state: "failed", step: "It did not start: no network" };
    app.onRetry = () => (app.state = { state: "failed", step: "It did not start: no network" });
    const failed = await agent(home).ask("tools/call", { name: "measure" });
    expect(failed.result).not.toHaveProperty("resultType");
    expect(text(failed)).toMatch(/did not start, so nothing ran\. It did not start: no network\. Its log is .*desktop\.log/);
  });
});

describe("a call", () => {
  it("goes on to the app as the agent made it, its own protocol version with it, and an error of the server's comes back as it is", async () => {
    const home = aHome();
    const app = await standIn(home);
    app.call = ({ request, response }) => void response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "no such tool" } }));
    const params = { name: "none", arguments: { a: [1, "\u2028"] }, _meta: ALONE };
    expect((await agent(home).ask("tools/call", params)).error).toEqual({ code: -32602, message: "no such tool" });
    const had = app.had.find((h) => h.request.method === "tools/call")!;
    expect(had.request.params).toEqual(params);
    expect(had.headers).toMatchObject({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "none", "user-agent": "agent/2" });
  });

  it("is sent again where no server began on it, and never where one may have", async () => {
    const home = aHome();
    const app = await standIn(home);
    let times = 0;
    app.call = ({ response }) => {
      times += 1;
      if (times < 3) return void response.writeHead(503, { "retry-after": "2" }).end("{}");
      return { content: [{ type: "text", text: `the ${times}rd time` }] };
    };
    const { ask } = agent(home);
    expect(text(await ask("tools/call", { name: "measure" }))).toBe("the 3rd time");
    let begun = 0;
    app.call = ({ response }) => {
      begun += 1;
      response.destroy();
      return undefined;
    };
    const cut = await ask("tools/call", { name: "print" });
    expect(cut.result?.isError).toBe(true);
    expect(text(cut)).toMatch(/may have been done or not: look at what is there before you call it again/);
    expect(begun).toBe(1);
  });

  it("asks once to be let in where the app lets no agent in, and says the app's words where it is not", async () => {
    const home = aHome();
    const app = await standIn(home);
    let open = false;
    app.call = ({ response }) => (open ? { content: [{ type: "text", text: "in" }] } : void response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "the door is off" })));
    const no = vi.fn(async () => false);
    expect(text(await agent(home, { letIn: no }).ask("tools/call", { name: "measure" }))).toBe("the door is off");
    expect(no).toHaveBeenCalledTimes(1);
    const { ask } = agent(home, { letIn: async () => (open = true) });
    expect(text(await ask("tools/call", { name: "measure" }))).toBe("in");
  });

  it("is ended in the app too where the agent cancels it, and answered no more", async () => {
    const home = aHome();
    const app = await standIn(home);
    const begun = held();
    const ended = held();
    app.call = ({ response }) => {
      response.on("close", ended.settle);
      begun.settle();
      return undefined;
    };
    const { write, ask, said } = agent(home);
    write({ id: "slow", method: "tools/call", params: { name: "measure" } });
    await begun.promise;
    write({ method: "notifications/cancelled", params: { requestId: "slow" } });
    await ended.promise;
    await ask("ping");
    expect(said.some((s) => s.id === "slow")).toBe(false);
  });

  it("is ended in the app as the agent ends", async () => {
    const home = aHome();
    const app = await standIn(home);
    const ended = held();
    const { write, input, over } = agent(home);
    app.call = ({ response }) => {
      response.on("close", ended.settle);
      input.end();
      return undefined;
    };
    write({ id: 1, method: "tools/call", params: { name: "measure" } });
    await ended.promise;
    await expect(over).resolves.toBeUndefined();
  });
});

describe("an app of another version", () => {
  it("has its own tools told of once it is started, each way an agent listens, and kept for the agents after", async () => {
    const home = aHome();
    const start = () => void standIn(home).then((app) => Object.assign(app, { version: "1.1.0", tools: ["measure", "print"] }));
    const old = agent(home, { start });
    await old.greet();
    expect(names(await old.ask("tools/list"))).toEqual(["measure"]);
    await old.ask("tools/call", { name: "measure" });
    await old.until((s) => s.method === "notifications/tools/list_changed");
    expect(names(await old.ask("tools/list"))).toEqual(["measure", "print"]);
    // Of what did not change, nothing is said.
    expect(old.said.filter((s) => /list_changed/.test(s.method ?? "")).map((s) => s.method)).toEqual(["notifications/tools/list_changed"]);

    const after = agent(home, { app: appAt(aHome(), () => {}) });
    expect(names(await after.ask("tools/list", { _meta: ALONE }))).toEqual(["measure", "print"]);
    // A newer command than the app that ran last knows better.
    expect(names(await agent(home, { app: appAt(aHome(), () => {}), shipped: aListing("1.2.0", ["draw"]) }).ask("tools/list"))).toEqual(["draw"]);
  });

  it("is told of on the subscription of an agent that has one, of the kinds it asked for", async () => {
    const home = aHome();
    const app = await standIn(home);
    const { write, ask, until, said } = agent(home);
    write({ id: "changes", method: "subscriptions/listen", params: { notifications: { toolsListChanged: true, resourceSubscriptions: ["x"] }, _meta: ALONE } });
    const of = { "io.modelcontextprotocol/subscriptionId": "changes" };
    expect((await until((s) => s.method === "notifications/subscriptions/acknowledged")).params).toEqual({ notifications: { toolsListChanged: true }, _meta: of });
    expect(names(await ask("tools/list", { _meta: ALONE }))).toEqual(["measure"]);
    Object.assign(app, { version: "1.1.0", tools: ["print"] });
    await ask("tools/call", { name: "print", _meta: ALONE });
    expect((await until((s) => s.method === "notifications/tools/list_changed")).params).toEqual({ _meta: of });
    write({ method: "notifications/cancelled", params: { requestId: "changes" } });
    Object.assign(app, { version: "1.2.0", tools: ["draw"] });
    await ask("tools/call", { name: "draw", _meta: ALONE });
    expect(names(await ask("tools/list", { _meta: ALONE }))).toEqual(["draw"]);
    expect(said.filter((s) => s.method === "notifications/tools/list_changed")).toHaveLength(1);
    write({ id: "nothing", method: "subscriptions/listen", params: { notifications: {}, _meta: ALONE } });
    expect((await until((s) => s.id === "nothing")).result).toMatchObject({ resultType: "complete" });
  });
});

it("an agent that has the app's tools from elsewhere, as its name says once, is told of none, and nothing is started for it", async () => {
  const start = vi.fn();
  const elsewhere = vi.fn(() => true);
  const { greet, ask } = agent(aHome(), { start, elsewhere });
  expect((await greet()).result).not.toHaveProperty("instructions");
  expect(names(await ask("tools/list"))).toEqual([]);
  expect((await ask("tools/list", { _meta: ALONE })).result?.tools).toEqual([]);
  expect((await ask("tools/call", { name: "measure" })).error?.code).toBe(-32601);
  expect(elsewhere).toHaveBeenCalledExactlyOnceWith({ name: "agent", version: "1" });
  expect(start).not.toHaveBeenCalled();
});
