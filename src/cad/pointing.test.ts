import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { createMcpServer } from "../mcp/server";
import { handleApi } from "../routes/api/router";

/**
 * End-to-end viewport pointing test: calls the `/api/*` document route and
 * reads back through the MCP server.
 */
const report = (id: string, body: unknown) => handleApi(new Request(`http://app.test/api/session/${id}/pointing`, { method: "PUT", body: JSON.stringify(body) }));

async function client() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  return { c, call, words: (r: CallToolResult) => r.content.flatMap((x) => (x.type === "text" ? [x.text] : [])).join("\n") };
}

describe("what the person points at", () => {
  it("reaches an MCP client in the words the app's agent is given, and an empty report clears it", async () => {
    const { c, call, words } = await client();
    const opened = JSON.parse(words(await call("open_document", { id: `pointing-${Date.now()}`, create: true }))) as { document: string; workspace: string };
    const id = opened.document;
    writeFileSync(join(opened.workspace, "main.py"), "from build123d import *\nfrom ocp_vscode import show\n\nshow(Box(20, 20, 20))\n");
    await call("build_project", { views: [], document: id });
    const face = { kind: "planar", area: 400, center: [10, 10, 20] };
    expect((await report(id, { faces: [face] })).status).toBe(200);

    // The next call hears of it once.
    expect(words(await call("history", { document: id }))).toContain("The person is pointing at the part in the app: 1 face selected. pointed shows what and where.");
    expect(words(await call("history", { document: id }))).not.toContain("pointing at");

    const r = await call("pointed", { document: id });
    expect(words(r)).toMatch(/^The user has selected a face of the current model in the viewport: planar face, 400mm² at \[10, 10, 20\]\. /);
    // pointed's own answer shows the change; it does not say it again.
    await report(id, { faces: [face] });
    expect(words(await call("pointed", { document: id }))).not.toContain("is pointing at the part");

    await report(id, {});
    expect(words(await call("pointed", { document: id }))).toBe("Nothing is selected or drawn in the app now.");
    expect((await report(id, { faces: [{ kind: "planar" }] })).status).toBe(400);

    await c.close();
  });
});
