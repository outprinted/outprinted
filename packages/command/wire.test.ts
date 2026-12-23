import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { held } from "./app.testing.ts";
import { clientOf, events, headersOf, lines, post, type Request, versionOf } from "./wire.ts";

/** What goes over the wire between the command and the app's server, held to what the protocol writes and to how a request can end. */

const call = (params: object = {}): Request => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "measure", ...params } });
const alone = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "Some Agent", version: "2.1 (beta)" } } };

describe("a request's headers", () => {
  it("name the session's protocol version, and the client as a User-Agent has one", () => {
    const greeting: Request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "an-agent", version: "0.179.0" } } };
    expect(clientOf(greeting)).toEqual({ name: "an-agent", version: "0.179.0" });
    expect(headersOf(call(), "2025-06-18", clientOf(greeting))).toEqual({ "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", "user-agent": "an-agent/0.179.0" });
  });

  it("say the version, the method and what it acts on of a request that opens no session, in base64 where a header could not carry it", () => {
    const request = call(alone);
    expect(versionOf(request)).toBe("2026-07-28");
    expect(headersOf(request, "2025-06-18", clientOf(request))).toMatchObject({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "measure", "user-agent": "Some-Agent/2.1-(beta)" });
    const named = (name: string) => headersOf(call({ ...alone, name }), "2025-06-18", undefined)["mcp-name"];
    expect(named("a name")).toBe("a name");
    expect(named("größe")).toBe("=?base64?Z3LDtsOfZQ==?=");
    expect(named(" led")).toBe("=?base64?IGxlZA==?=");
    expect(named("=?base64?eA==?=")).toBe("=?base64?PT9iYXNlNjQ/ZUE9PT89?=");
    expect(headersOf({ ...request, method: "resources/read", params: { ...alone, uri: "ui://part" } }, "2025-06-18", undefined)["mcp-name"]).toBe("ui://part");
  });
});

describe("text that comes in pieces", () => {
  it("is given line by line, however it is cut, and a line separator of Unicode's is no line's end", () => {
    const got: string[] = [];
    const take = lines((line) => got.push(line));
    for (const piece of ["on", "e\ntw", "o\r\n\nth\u2028r", "ee\nfour"]) take(piece);
    expect(got).toEqual(["one", "two", "", "th\u2028ree"]);
  });

  it("is given event by event, an event's data being all its data lines", () => {
    const got: string[] = [];
    const take = events((data) => got.push(data));
    for (const piece of [": hello\n\nevent: message\nda", "ta: {\"a\":1}\n\ndata:x\ndata: y\n", "\ndata: cut"]) take(piece);
    expect(got).toEqual(['{"a":1}', "x\ny"]);
  });
});

describe("a request ends", () => {
  /** A server's address that answers as `answer` does. */
  async function at(answer: RequestListener): Promise<string> {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void (server.closeAllConnections(), server.close()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const sent = async (origin: string, signal = new AbortController().signal) => {
    const got: unknown[] = [];
    const ended = await post(origin, call(), headersOf(call(), "2025-11-25", undefined), signal, (message) => got.push(JSON.parse(message)));
    return { ended, got };
  };
  const result = { jsonrpc: "2.0", id: 7, result: { content: [] } };
  const note = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };

  it("answered, by one message or a stream of them, or an error of the protocol's whatever its status", async () => {
    const json = await at((_, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result)));
    expect(await sent(json)).toEqual({ ended: { how: "answered" }, got: [result] });
    const stream = await at((_, response) => response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(note)}\n\ndata: ${JSON.stringify(result)}\n\n`));
    expect(await sent(stream)).toEqual({ ended: { how: "answered" }, got: [note, result] });
    const error = { jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found" } };
    const refused = await at((_, response) => response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify(error)));
    expect(await sent(refused)).toEqual({ ended: { how: "answered" }, got: [error] });
    const unread = await at((_, response) => response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ...error, id: null })));
    expect(await sent(unread)).toEqual({ ended: { how: "answered" }, got: [error] });
  });

  it("refused, in the app's words", async () => {
    const door = await at((_, response) => response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "the door is off" })));
    expect((await sent(door)).ended).toEqual({ how: "refused", status: 403, words: "the door is off" });
    const page = await at((_, response) => response.writeHead(500).end("<h1>no</h1>"));
    expect((await sent(page)).ended).toEqual({ how: "refused", status: 500, words: "It answered 500." });
  });

  it("unreached where no server began on it, and so may be sent again", async () => {
    const between = await at((_, response) => response.writeHead(503, { "retry-after": "2" }).end("{}"));
    expect((await sent(between)).ended).toEqual({ how: "unreached" });
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const { port } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));
    expect((await sent(`http://127.0.0.1:${port}`)).ended).toEqual({ how: "unreached" });
  });

  it("cut where a server may have done it: ended before its answer, or with none in its stream", async () => {
    const said = await at((_, response) => response.writeHead(503).end("{}"));
    expect((await sent(said)).ended).toEqual({ how: "cut" });
    const dropped = await at((request) => void request.on("data", () => request.socket.destroy()));
    expect((await sent(dropped)).ended).toEqual({ how: "cut" });
    const stopped = await at((_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" }).write(`data: ${JSON.stringify(note)}\n\n`, () => response.destroy());
    });
    expect(await sent(stopped)).toEqual({ ended: { how: "cut" }, got: [note] });
  });

  it("with the agent's word that it wants it no more, which the server hears", async () => {
    const gone = held();
    const cancel = new AbortController();
    const slow = await at((_, response) => {
      response.on("close", gone.settle);
      cancel.abort();
    });
    expect((await sent(slow, cancel.signal)).ended).toEqual({ how: "cut" });
    await gone.promise;
  });
});
