import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RELAY_HEADERS, RELAY_URL, relayFile } from "./relay";

/**
 * The relay an agent that takes MCP over stdio alone starts (relay.ts),
 * run as that agent runs it, by Node from the file it is written to, against
 * a server that answers as MCP's HTTP transport does: a request in
 * server-sent events, another in JSON, a notification with nothing, a
 * session id kept and sent back, a long call's progress while it runs, and
 * a request without the server's key refused.
 */

const dir = mkdtempSync(join(tmpdir(), "relay-"));
const seen: Array<{ method: string; key?: string; session?: string }> = [];
/** Ends the long call, which runs until the test has seen its progress. */
let finish = () => {};
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const m = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
  seen.push({ method: m.method, ...(req.headers["x-key"] ? { key: String(req.headers["x-key"]) } : {}), ...(req.headers["mcp-session-id"] ? { session: String(req.headers["mcp-session-id"]) } : {}) });
  if (req.headers["x-key"] !== "right") return void res.writeHead(401, { "content-type": "text/plain" }).end("no key");
  if (m.id === undefined) return void res.writeHead(202).end();
  if (m.method === "initialize") {
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
    return void res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "app", version: "1" } } })}\n\n`);
  }
  if (m.params?.name === "slow") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 15 } })}\n\n: keepalive\n\n`);
    await new Promise<void>((resolve) => (finish = resolve));
    return void res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "built" }] } })}\n\n`);
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `called ${m.method}` }] } }));
});
let url = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
});
afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The relay started with `key` as the server's key, each line it writes back parsed, and a way to write it a message. */
function started(key: string) {
  const child = spawn(process.execPath, [relayFile(dir)], { env: { ...process.env, [RELAY_URL]: url, [RELAY_HEADERS]: JSON.stringify([{ name: "x-key", value: key }]) }, stdio: ["pipe", "pipe", "inherit"] });
  const got: Array<{ id?: number; result?: unknown; error?: { message: string } }> = [];
  let rest = "";
  child.stdout.on("data", (d: Buffer) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const l of lines) if (l.trim()) got.push(JSON.parse(l));
  });
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { got, ended, send: (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`), end: () => child.stdin.end() };
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
}

describe("the MCP relay over stdio", () => {
  it("posts each message with the session's headers, writes back each answer, in events or JSON, keeps the session id it is given, and ends as its input does", async () => {
    const r = started("right");
    r.send({ id: 1, method: "initialize", params: {} });
    await until(() => r.got.length === 1);
    r.send({ method: "notifications/initialized" });
    r.send({ id: 2, method: "tools/call", params: { name: "look" } });
    await until(() => r.got.length === 2);
    r.end();
    expect(await r.ended).toBe(0);
    expect(r.got).toEqual([
      { jsonrpc: "2.0", id: 1, result: expect.objectContaining({ serverInfo: { name: "app", version: "1" } }) },
      { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "called tools/call" }] } },
    ]);
    expect(seen.splice(0)).toEqual([
      { method: "initialize", key: "right" },
      { method: "notifications/initialized", key: "right", session: "s1" },
      { method: "tools/call", key: "right", session: "s1" },
    ]);
  });

  it("writes back a long call's progress as it comes, before the call's answer", async () => {
    const r = started("right");
    r.send({ id: 3, method: "tools/call", params: { name: "slow", _meta: { progressToken: 1 } } });
    await until(() => r.got.length === 1);
    expect(r.got).toEqual([{ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 15 } }]);
    finish();
    await until(() => r.got.length === 2);
    r.end();
    expect(await r.ended).toBe(0);
    expect(r.got[1]).toEqual({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "built" }] } });
    seen.splice(0);
  });

  it("answers a request the server refuses with why, so the agent is not left waiting", async () => {
    const r = started("wrong");
    r.send({ id: 7, method: "tools/list" });
    await until(() => r.got.length === 1);
    r.end();
    await r.ended;
    expect(r.got).toEqual([{ jsonrpc: "2.0", id: 7, error: { code: -32603, message: "The app's server answered 401: no key" } }]);
  });
});
