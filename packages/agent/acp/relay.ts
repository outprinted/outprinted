import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The domain's MCP server over stdio, for an agent that takes MCP servers
 * only so (its `initialize` offers no `mcpCapabilities.http`): a program
 * the agent starts for each session, on the server's own Node, which posts
 * every message the agent writes to the server's address with the
 * session's headers (the secret that binds its calls to the turn,
 * binding.ts, and the server's key, where it has one), and writes back
 * every message the server answers with, in JSON or as
 * server-sent events, a line each, an event as it comes: a long call's notes
 * of progress reach the agent while the call still
 * runs, as they would over HTTP. A request the server refuses, or that
 * cannot reach it, is answered with why, so the agent is not left waiting.
 * The server keeps nothing between requests, but a
 * session id it gives is sent back with each request after, as MCP's HTTP
 * transport asks.
 *
 * The program is plain JavaScript, written out as a file into the agents'
 * folder as a session opens (`relayFile`): the app's server is one bundle,
 * with no file of its own beside it to start, and a function of it turned
 * back into source carries the bundler's helpers, which a program of its
 * own does not have.
 */

/** What the relay is started with, in its environment: the server's address, and the headers every request carries, as JSON. */
export const RELAY_URL = "APP_MCP_URL";
export const RELAY_HEADERS = "APP_MCP_HEADERS";

const RELAY = `"use strict";
const http = require("node:http");
const https = require("node:https");
const url = process.env.${RELAY_URL};
const headers = JSON.parse(process.env.${RELAY_HEADERS} || "[]");
const TIMEOUT_MS = 950000;
let session;
let pending = 0;
let ended = false;
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const done = () => { if (ended && pending === 0) process.exit(0); };
function send(line) {
  let message;
  try { message = JSON.parse(line); } catch { return Promise.resolve(); }
  const ids = (Array.isArray(message) ? message : [message]).map((m) => m && m.id).filter((id) => id !== undefined && id !== null);
  const refuse = (why) => { for (const id of ids) write({ jsonrpc: "2.0", id, error: { code: -32603, message: why } }); };
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const target = new URL(url);
      const transport = target.protocol === "https:" ? https : http;
      const own = Object.fromEntries(headers.map((h) => [h.name, h.value]));
      const payload = Buffer.from(line, "utf8");
      const req = transport.request(target, {
        method: "POST",
        timeout: TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": payload.length,
          accept: "application/json, text/event-stream",
          ...own,
          ...(session ? { "mcp-session-id": session } : {}),
        },
      }, (res) => {
        const sid = res.headers["mcp-session-id"];
        if (typeof sid === "string" && sid) session = sid;
        const type = String(res.headers["content-type"] || "");
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          let errText = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { if (errText.length < 2000) errText += c; });
          res.on("end", () => { refuse("The app's server answered " + status + ": " + errText.slice(0, 2000)); finish(); });
          res.on("error", (e) => { refuse("The app's server could not be reached: " + (e && e.message)); finish(); });
          return;
        }
        if (type.includes("text/event-stream")) {
          const emit = (event) => {
            const data = event.split(/\\r?\\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\\n");
            if (data) process.stdout.write(data.replace(/\\r?\\n/g, " ") + "\\n");
          };
          let rest = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            const events = (rest + chunk).split(/\\r?\\n\\r?\\n/);
            rest = events.pop();
            events.forEach(emit);
          });
          res.on("end", () => { emit(rest); finish(); });
          res.on("error", (e) => { refuse("The app's server could not be reached: " + (e && e.message)); finish(); });
        } else if (type.includes("application/json")) {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { raw += c; });
          res.on("end", () => {
            try {
              const body = JSON.parse(raw);
              for (const m of Array.isArray(body) ? body : [body]) write(m);
            } catch (e) {
              refuse("The app's server returned unreadable JSON: " + (e && e.message));
            }
            finish();
          });
          res.on("error", (e) => { refuse("The app's server could not be reached: " + (e && e.message)); finish(); });
        } else {
          res.resume();
          res.on("end", finish);
          res.on("error", finish);
        }
      });
      req.on("timeout", () => { req.destroy(new Error("timed out waiting for the app's server")); });
      req.on("error", (e) => { refuse("The app's server could not be reached: " + (e && e.message)); finish(); });
      req.end(payload);
    } catch (e) {
      refuse("The app's server could not be reached: " + (e && e.message));
      finish();
    }
  });
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    pending++;
    send(line).finally(() => { pending--; done(); });
  }
});
process.stdin.on("end", () => { ended = true; done(); });
`;

/** The relay's program as a file in `dir`, written where it is not or has changed: the path to start it by. */
export function relayFile(dir: string): string {
  const file = join(dir, "mcp-relay.cjs");
  let had: string | undefined;
  try {
    had = readFileSync(file, "utf8");
  } catch {
    // Not written yet.
  }
  if (had !== RELAY) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, RELAY);
  }
  return file;
}
