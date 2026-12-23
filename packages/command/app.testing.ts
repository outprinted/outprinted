import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished } from "vitest";

import { runtimePaths, writeJson } from "@platform/desktop/home.ts";
import { type AppState, RETRY, STATE } from "@platform/desktop/protocol.ts";
import { brand } from "@platform/shared/built.ts";
import type { Listing } from "./listing.ts";
import type { Request } from "./wire.ts";

/**
 * A stand-in for the app on a home of the test's own: its front's word on
 * how it is, and an MCP server in its two shapes, one JSON answer to a
 * request that names its protocol version and an event stream in a session.
 */

/** A home folder of the test's own. */
export function aHome(): string {
  const home = mkdtempSync(join(tmpdir(), "command-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** A promise, and what settles it. */
export function held(): { readonly promise: Promise<void>; readonly settle: () => void } {
  let settle = () => {};
  const promise = new Promise<void>((resolve) => (settle = resolve));
  return { promise, settle: () => settle() };
}

const tool = (name: string) => ({ name, description: `does ${name}`, inputSchema: { type: "object" } });

/** What a server of `version` with `tools` says of itself, at `origin`. */
export function aListing(version: string, tools: readonly string[], origin = "http://127.0.0.1"): Listing {
  const lists = { "tools/list": { tools: tools.map(tool) }, "prompts/list": { prompts: [] }, "resources/list": { resources: [] }, "resources/templates/list": { resourceTemplates: [] } };
  const capabilities = { tools: { listChanged: true } };
  const instructions = `parts are shown at ${origin}`;
  const alone = Object.fromEntries(Object.entries(lists).map(([method, list]) => [method, { ...list, resultType: "complete" }]));
  return {
    version,
    origin,
    sessions: ["2025-11-25", "2025-06-18"],
    session: { initialize: { protocolVersion: "2025-11-25", capabilities, serverInfo: { name: "stand-in", version }, instructions }, ...lists },
    alone: { "server/discover": { supportedVersions: ["2026-07-28"], capabilities, instructions, resultType: "complete" }, ...alone },
  };
}

type Call = { readonly request: Request; readonly headers: IncomingMessage["headers"]; readonly response: ServerResponse };

export interface StandIn {
  readonly origin: string;
  /** How the app says it is. */
  state: Omit<AppState, "app">;
  version: string;
  tools: readonly string[];
  /** What the server answers a tool's call with, in its own way where it takes the response itself. */
  call: (call: Call) => object | undefined | Promise<object | undefined>;
  /** Every request the MCP server had, as it came. */
  readonly had: Array<Pick<Call, "request" | "headers">>;
  /** How often it was asked to start again. */
  retried: number;
  onRetry: () => void;
  readonly close: () => Promise<void>;
}

const read = async (request: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
};

/** The app of `home`, its address kept there as its front keeps it. */
export async function standIn(home: string): Promise<StandIn> {
  const server = createServer((asked, response) => void answer(asked, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const app: StandIn = {
    origin: `http://127.0.0.1:${port}`,
    state: { state: "ready" },
    version: "1.0.0",
    tools: ["measure"],
    call: ({ request }) => ({ content: [{ type: "text", text: `${request.params?.name as string} done` }] }),
    had: [],
    retried: 0,
    onRetry: () => {},
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const json = (response: ServerResponse, status: number, body: object, headers = {}) => void response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  async function answer(asked: IncomingMessage, response: ServerResponse) {
    if (asked.url === STATE) return json(response, 200, { app: brand().id, ...app.state });
    if (asked.url === RETRY) {
      if (asked.method !== "POST" || asked.headers.origin !== app.origin) return json(response, 403, { error: "not the app's own" });
      app.retried += 1;
      app.onRetry();
      return json(response, 200, { ok: true });
    }
    if (app.state.state !== "ready") return json(response, 503, { updating: "Starting" }, { "retry-after": "2" });
    if (asked.url === "/api/about") return json(response, 200, { name: brand().name, version: `${app.version}-1a2b3c4d5e6f`, desktop: { app: app.version, system: "linux-x64" } });
    if (asked.url !== "/api/mcp") return json(response, 404, { error: "nothing here" });
    const request = JSON.parse(await read(asked)) as Request;
    app.had.push({ request, headers: asked.headers });
    const alone = request.params?._meta?.["io.modelcontextprotocol/protocolVersion"] !== undefined;
    const said = aListing(app.version, app.tools, app.origin);
    const listed = (alone ? said.alone : said.session)[request.method];
    const greeted = request.method === "initialize" && said.sessions.includes(request.params?.protocolVersion as string) ? { ...listed, protocolVersion: request.params?.protocolVersion } : listed;
    const result = greeted ?? (await app.call({ request, headers: asked.headers, response }));
    if (result === undefined) return;
    const message = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
    if (alone) response.writeHead(200, { "content-type": "application/json" }).end(message);
    else response.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${message}\n\n`);
  }
  writeJson(runtimePaths(home).front, { port });
  onTestFinished(app.close);
  return app;
}
