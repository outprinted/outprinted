import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Page } from "@playwright/test";

/**
 * An MCP client on /api/mcp, as a 2025-era client connects over HTTP:
 * initialize, then tool calls, none of them naming a session, since none is
 * given. Once open_document has given a document's id and workspace directory,
 * each later call names that document unless it names its own, and `write`/`read`
 * touch files directly in the workspace folder as native coding-agent tools do.
 */
export async function mcp(page: Page) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
  let next = 0;
  let document: string | undefined;
  let workspace = "";
  const rpc = async (method: string, params?: object) => {
    const res = await page.request.post("/api/mcp", { headers, data: { jsonrpc: "2.0", ...(method.startsWith("notifications/") ? {} : { id: ++next }), method, ...(params ? { params } : {}) } });
    // An answer comes as JSON or as server-sent events; a notification gets none.
    const text = await res.text();
    const body = /^(event|data):/m.test(text) ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : text;
    return body ? JSON.parse(body) : null;
  };
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
  await rpc("notifications/initialized");
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = await rpc("tools/call", { name, arguments: document && name !== "open_document" && !("document" in args) ? { ...args, document } : args });
    if (name === "open_document" && !answer?.result?.isError) {
      const parsed = JSON.parse(answer.result.content[0].text) as { document: string; workspace?: string };
      document = parsed.document;
      if (parsed.workspace) workspace = parsed.workspace;
    }
    return answer;
  };
  return Object.assign(call, {
    write: (path: string, content: string) => {
      const full = join(workspace, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    },
    read: (path: string) => readFileSync(join(workspace, path), "utf8"),
    list: async () => (await rpc("tools/list")).result.tools as Array<{ name: string; _meta?: Record<string, unknown> }>,
    readResource: async (uri: string) => (await rpc("resources/read", { uri })).result as { contents: Array<{ uri: string; mimeType: string; text: string }> },
  });
}

/** A size the person marked not sure on a measuring sheet, done: the sheet given over MCP, answered through its own routes, as its page answers. */
export async function measuredNotSure(page: Page, id: string) {
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "The jar", steps: [{ id: "rim-depth", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside" }] });
  for (const [path, data] of [["sheet", { sheet: 1, step: "rim-depth", values: [136.6], unsure: true }], ["sheet/done", { sheet: 1 }]] as const) {
    const res = await page.request.post(`/api/session/${id}/${path}`, { data });
    if (!res.ok()) throw new Error(`${path}: ${await res.text()}`);
  }
}
