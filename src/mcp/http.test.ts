import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quietRoutes } from "@platform/desktop/quiet.ts";
import { telemetryAsked } from "@platform/desktop/telemetry.ts";
import { isQuiet } from "@platform/desktop/update.ts";

/**
 * The MCP server over HTTP, as the app's route hands it requests: what a
 * client's own request is answered with, and that no request leans on one
 * before it. Documents go to a scratch directory, set before the store loads.
 */
process.env.APP_DOCS = mkdtempSync(join(tmpdir(), "cad-mcp-http-test-"));
const { handleMcpRequest } = await import("./http");
const { createMcpServer } = await import("./server");
const { changeSetup } = await import("../store/setup");

afterEach(() => void vi.unstubAllEnvs());

/** A 2025-era client's POST: no session to name, since none is ever given. */
const post = (body: unknown) =>
  handleMcpRequest(
    new Request("http://app.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify(body),
    }),
  );

/** An answer's stream read to its end: what it carried, or "open" when it had not ended in `within` ms. */
async function read(answer: Response, within: number): Promise<string> {
  const reader = answer.body!.getReader();
  let text = "";
  const ended = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      text += new TextDecoder().decode(value);
    }
  })();
  return Promise.race([ended, new Promise<string>((resolve) => setTimeout(() => resolve("open"), within))]);
}

/** The SDK's own client over the route, every answer it was given kept; `pin` the revision it speaks, `answering` what answers its requests in the route's place, `name` what it calls itself. */
async function connected(pin?: string, answering: (request: Request) => Promise<Response> = handleMcpRequest, name = "test") {
  const answers: Response[] = [];
  const transport = new StreamableHTTPClientTransport(new URL("http://app.test/api/mcp"), {
    fetch: async (url, init) => {
      const answer = await answering(new Request(url, init));
      answers.push(answer.clone());
      return answer;
    },
  });
  const client = new Client({ name, version: "0" }, pin ? { versionNegotiation: { mode: { pin } } } : {});
  await client.connect(transport);
  return { client, answers };
}

/** The app's server with a tool more, `slow`, that runs until `finish` ends it; `running` once it was called. */
function slowServer() {
  let started = () => {};
  let finish = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const handler = createMcpHandler(() => {
    const server = createMcpServer({ appUrl: "http://app.test" });
    server.registerTool("slow", { description: "Runs until the test ends it." }, async () => {
      started();
      await new Promise<void>((resolve) => (finish = resolve));
      return { content: [{ type: "text" as const, text: "built" }] };
    });
    return server;
  });
  return { answering: (request: Request) => handler.fetch(request), running, finish: () => finish() };
}

describe("a client over HTTP", () => {
  it("of MCP's 2026-07-28 revision, as claude.ai's connector is one, is answered request by request: it lists the tools, opens a document and builds on it, given no session", async () => {
    const { client, answers } = await connected("2026-07-28");
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("read_guide");
      const opened = await client.callTool({ name: "open_document", arguments: {} });
      const { document, workspace } = JSON.parse((opened.content as Array<{ text: string }>)[0].text) as { document: string; workspace: string };
      expect(workspace).toBeTruthy();
      writeFileSync(join(workspace, "main.py"), "# hello\n");
      expect(readFileSync(join(workspace, "main.py"), "utf8")).toBe("# hello\n");
      expect((await client.callTool({ name: "inspect_file", arguments: { path: "main.py", document } })).isError).toBeFalsy();
      expect(answers.map((a) => a.headers.get("mcp-session-id"))).toEqual(answers.map(() => null));
    } finally {
      await client.close();
    }
  });

  it("of an earlier revision is answered the same: no session is given, so its requests after initialize lean on nothing the handshake kept, and its GET is answered 405", async () => {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    expect([init.status, init.headers.get("mcp-session-id")]).toEqual([200, null]);
    expect(await read(init, 5000)).toContain('"id":1');
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect(await read(await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }), 5000)).toContain('"name":"read_guide"');
    expect((await handleMcpRequest(new Request("http://app.test/api/mcp", { method: "GET", headers: { accept: "text/event-stream" } }))).status).toBe(405);
    // The SDK's own client of that era connects and works as well.
    const { client } = await connected();
    try {
      expect((await client.callTool({ name: "read_guide", arguments: {} })).isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  it("whose call runs long is told every 15 s that it still runs, which starts the answer streaming long before the call ends", async () => {
    const slow = slowServer();
    const { client, answers } = await connected("2026-07-28", slow.answering);
    try {
      // A call over before a beat is answered in one JSON body.
      await client.callTool({ name: "read_guide", arguments: {} });
      expect(answers.at(-1)!.headers.get("content-type")).toBe("application/json");
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const progress: Array<{ progress: number; message?: string }> = [];
      const call = client.callTool({ name: "slow", arguments: {} }, { onprogress: (p) => progress.push(p) });
      await slow.running;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(progress).toHaveLength(2));
      expect(answers.at(-1)!.headers.get("content-type")).toBe("text/event-stream");
      slow.finish();
      expect((await call).content).toEqual([{ type: "text", text: "built" }]);
      expect(progress).toEqual([expect.objectContaining({ progress: 15, message: "still running after 15 s" }), expect.objectContaining({ progress: 30, message: "still running after 30 s" })]);
    } finally {
      vi.useRealTimers();
      await client.close();
    }
  });

  it("keeps the desktop app in use while a tool call of its runs and for 10 minutes after, as a person's input does, so no update installs by itself under it", async () => {
    const quiet = async () => isQuiet({ turns: 0, ...((await (await quietRoutes(() => true).GET()).json()) as { inputAgoMs: number | null }) });
    const minutes = (n: number) => vi.advanceTimersByTime(n * 60_000);
    const slow = slowServer();
    const { client } = await connected("2026-07-28", slow.answering);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      // Past the calls of the tests before.
      minutes(10);
      // A client asks for the tools of every server it knows as it starts, whatever it is to work on.
      await client.listTools();
      expect(await quiet()).toBe(true);
      const call = client.callTool({ name: "slow", arguments: {} });
      await slow.running;
      minutes(20);
      expect(await quiet()).toBe(false);
      slow.finish();
      await call;
      minutes(9);
      expect(await quiet()).toBe(false);
      minutes(1);
      expect(await quiet()).toBe(true);
    } finally {
      vi.useRealTimers();
      await client.close();
    }
  });

  it("on the desktop app has its calls counted: the tool, whether it failed, and the agent where the app knows it, nothing of what it was called with", async () => {
    const told: unknown[] = [];
    const launcher = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => (told.push(JSON.parse(body)), response.writeHead(200).end("{}")));
    });
    await new Promise<void>((resolve) => launcher.listen(0, "127.0.0.1", resolve));
    const { counted, tellCounts } = await import("../account/counts");
    try {
      counted("tool.read_guide");
      vi.stubEnv("APP_DESKTOP", `http://127.0.0.1:${(launcher.address() as AddressInfo).port}/desktop?key=k`);
      for (const name of ["claude-code", "somebody's own"]) {
        const { client } = await connected("2026-07-28", handleMcpRequest, name);
        await client.callTool({ name: "read_guide", arguments: {} });
        expect((await client.callTool({ name: "inspect_file", arguments: { path: "a secret.py", document: "none-such" } })).isError).toBe(true);
        await client.close();
      }
      await tellCounts();
      await tellCounts();
      expect(told).toEqual([{ telemetry: { counts: { "tool.read_guide": 2, "tool.inspect_file": 2, "tool.inspect_file.failed": 2, "agent.claude-code": 2, "agent.other": 2 } } }]);
      expect(telemetryAsked((told[0] as { telemetry: unknown }).telemetry)).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => launcher.close(() => resolve()));
    }
  });

  it("whose call it cancels has it run on to its answer, which ends its stream", async () => {
    // A document is made on disk, which takes longer than the cancellation behind it takes to arrive.
    const call = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open_document", arguments: {} } });
    expect((await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "the person pressed Esc" } })).status).toBe(202);
    // The cancellation is a request of its own, to a server that has none of the call: the call is answered, and its stream ends.
    const carried = await read(call, 5000);
    expect(carried).not.toBe("open");
    expect(carried).toContain('"id":2');
  });

  it("that is the app's coding agent, reaching the server at its own address, is given links at the page its turn was asked from, and an export at both", async () => {
    const call = async (name: string, args: object, page?: string) =>
      read(
        await handleMcpRequest(
          new Request("http://127.0.0.1:3301/api/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          }),
          page ? { appUrl: page } : {},
        ),
        5000,
      );
    const opened = await call("open_document", {}, "https://app.localhost");
    expect(opened).toMatch(/\\"url\\":\\"https:\/\/app\.localhost\/\?session=/);
    // The page's address may be one its own shell cannot reach, so a file it may want to read, and one it is told to upload, go by its own.
    const document = /\?session=([\w-]+)/.exec(opened)![1];
    const program = `${document}/export?format=zip`;
    expect(await call("export_model", { document, format: "zip" }, "https://app.localhost")).toContain(
      `zip: https://app.localhost/api/session/${program}\\nnext: give the user that file, and say what it is; to read it yourself, fetch http://127.0.0.1:3301/api/session/${program}.`,
    );
    expect(await call("add_file", { document, from: "/home/me/plate.step", path: "assets/plate.step" }, "https://app.localhost")).toContain(`http://127.0.0.1:3301/api/session/${document}/files`);
    // One address for both is given once.
    expect(await call("export_model", { document, format: "zip" })).toContain(`zip: http://127.0.0.1:3301/api/session/${program}\\nnext: give the user that file, and say what it is.`);
  });

  it("that reached the server at this machine's own address is given links at the one APP_LINKS names, and its own for what it fetches", async () => {
    const call = async (at: string, name: string, args: object) =>
      read(
        await handleMcpRequest(
          new Request(`${at}/api/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          }),
        ),
        5000,
      );
    const opens = async (at: string) => /\\"url\\":\\"([^"?]+)\/\?session=/.exec(await call(at, "open_document", {}))?.[1];
    vi.stubEnv("APP_LINKS", "https://machine.tailnet.ts.net:47123/");
    expect(await opens("http://127.0.0.1:3301")).toBe("https://machine.tailnet.ts.net:47123");
    const opened = await call("http://127.0.0.1:3301", "open_document", {});
    const document = /\?session=([\w-]+)/.exec(opened)![1];
    const program = `api/session/${document}/export?format=zip`;
    expect(await call("http://127.0.0.1:3301", "export_model", { document, format: "zip" })).toContain(`zip: https://machine.tailnet.ts.net:47123/${program}\\nnext: give the user that file, and say what it is; to read it yourself, fetch http://127.0.0.1:3301/${program}.`);
    // A client on another device reached the app at an address that opens there.
    expect(await opens("http://192.168.0.7:3301")).toBe("http://192.168.0.7:3301");
    vi.stubEnv("APP_LINKS", "machine.tailnet.ts.net:47123");
    expect(await opens("http://localhost:3301")).toBe("https://machine.tailnet.ts.net:47123");
    vi.stubEnv("APP_LINKS", "not an address");
    expect(await opens("http://127.0.0.1:3301")).toBe("http://127.0.0.1:3301");
  });

  it("that reached the server through a proxy's HTTPS, which asks it in plain HTTP, is given links and told of the app in the scheme it used", async () => {
    const through = (body: unknown) =>
      handleMcpRequest(
        new Request("http://app.localhost/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", "x-forwarded-proto": "https" },
          body: JSON.stringify(body),
        }),
      );
    const init = await read(await through({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } }), 5000);
    expect([init.includes("https://app.localhost"), init.includes("http://app.localhost")]).toEqual([true, false]);
    const opened = await read(await through({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open_document", arguments: {} } }), 5000);
    expect(opened).toMatch(/\\"url\\":\\"https:\/\/app\.localhost\/\?session=/);
  });

  it("hides beta simulation and FEA tools and guide topics until Labs is turned on in setup", async () => {
    const inspect = async () => {
      const { client } = await connected();
      try {
        const tools = (await client.listTools()).tools.map((t) => t.name);
        const text = (r: { content: unknown }) => (r.content as Array<{ text: string }>)[0].text;
        const core = text(await client.callTool({ name: "read_guide", arguments: { topic: "core" } }));
        const motion = text(await client.callTool({ name: "read_guide", arguments: { topic: "motion" } }));
        const physics = await client.callTool({ name: "read_guide", arguments: { topic: "physics" } });
        const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
        return { tools, prompts, core, motion, physicsError: !!physics.isError, physicsText: text(physics) };
      } finally {
        await client.close();
      }
    };
    changeSetup((s) => ({ ...s, labs: false }));
    try {
      const off = await inspect();
      expect(off.tools).not.toContain("check_physics");
      expect(off.tools).not.toContain("check_load");
      expect(off.prompts).toEqual(expect.arrayContaining(["steps", "study"]));
      expect(off.prompts).not.toContain("try");
      expect(off.core).not.toContain("- physics:");
      expect(off.motion).not.toContain("check_physics");
      expect(off.physicsError).toBe(true);

      changeSetup((s) => ({ ...s, labs: true }));
      const on = await inspect();
      expect(on.tools).toContain("check_physics");
      expect(on.tools).toContain("check_load");
      expect(on.prompts).toContain("try");
      expect(on.core).toContain("- physics:");
      expect(on.motion).toContain("check_physics");
      expect(on.physicsError).toBe(false);
      expect(on.physicsText).toContain("## Physics simulation");
    } finally {
      changeSetup((s) => ({ ...s, labs: false }));
    }
  });
});
