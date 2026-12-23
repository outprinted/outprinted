import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import { fixed, picture, PROGRAMS, sha, unbranded } from "./pin.testing";

/**
 * Byte-for-byte snapshot (`mcp.snap.txt`) of everything a model sees over MCP:
 * server info, instructions, guide sections, prompts, resource templates, tool
 * descriptions/schemas/annotations, and real build/look/pointing outputs.
 */
const DOCS = mkdtempSync(join(tmpdir(), "cad-mcp-words-"));
process.env.APP_DOCS = DOCS;
// Imported after `APP_DOCS` is set so stores use the scratch directory.
const { cannotRender } = await import("../../engine/build/runner");
await (await import("../../testing/restart")).installed();

// Linux's bytes, which only Linux writes again: on macOS the pictures' pixels, a last bit of a sum and which of two equal places is named first differ (exact within a system, within a tolerance across systems).
describe.skipIf(!!cannotRender() || process.platform !== "linux")("what a model reads over MCP", () => {
  afterAll(() => rmSync(DOCS, { recursive: true, force: true }));

  it("is what mcp.snap.txt holds", { timeout: 300_000 }, async () => {
    const { createMcpServer } = await import("../server");
    const { guide } = await import("../../commands/guide");
    // The pointing route is handled by `src/routes/api/router.ts`.
    const { handleApi } = await import("../../routes/api/router");
    const connect = async (name: string, opts: Omit<Parameters<typeof createMcpServer>[0], "appUrl">) => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createMcpServer({ appUrl: "http://app.test/", ...opts }).connect(a);
      const c = new Client({ name, version: "0" });
      await c.connect(b);
      return c;
    };
    const http = await connect("words-http", {});

    const out: string[] = [];
    const ids = new Set<string>();
    const plain = (text: string) => [...ids].reduce((t, id) => t.replaceAll(id, "<doc>"), text.replaceAll(DOCS, "<docs>"));
    const content = (r: { content: CallToolResult["content"] }) => r.content.map((c) => (c.type === "text" ? plain(c.text) : c.type === "image" ? picture(`data:${c.mimeType};base64,${c.data}`) : JSON.stringify(c)));
    const textOf = (r: CallToolResult) => (r.content[0] as { text: string }).text;

    // ---- the fixed texts
    const server = http.getServerVersion();
    out.push("# fixed texts", `server ${server?.name} ${server?.version}`, fixed("instructions", http.getInstructions() ?? ""));
    for (const [section, text] of Object.entries(guide())) out.push(fixed(`guide ${section}`, text));
    out.push(fixed("read_guide", textOf((await http.callTool({ name: "read_guide", arguments: {} })) as CallToolResult)));
    for (const p of (await http.listPrompts()).prompts) out.push(fixed(`prompt ${p.name}`, JSON.stringify(p)));
    out.push(fixed("prompt modeling-guide's text", ((await http.getPrompt({ name: "modeling-guide" })).messages[0].content as { text: string }).text));
    out.push(fixed("resource templates", JSON.stringify((await http.listResourceTemplates()).resourceTemplates)));
    out.push("", "# tools over HTTP");
    for (const { name, description, annotations, ...schema } of (await http.listTools()).tools) out.push(`tool ${name} description:${sha(unbranded(description ?? ""))} schema:${sha(unbranded(JSON.stringify(schema)))} ${JSON.stringify(annotations ?? {})}`);

    // ---- the answers, each call as a client makes it on the document it opened last
    let doc: string | undefined;
    let workspace = "";
    const say = async (name: string, args: Record<string, unknown> = {}, on: Client = http) => {
      const r = (await on.callTool({ name, arguments: name === "open_document" || !doc ? args : { ...args, document: doc } })) as CallToolResult;
      if (name === "open_document" && !r.isError) {
        const parsed = JSON.parse(textOf(r)) as { document: string; workspace: string };
        ids.add((doc = parsed.document));
        workspace = parsed.workspace;
      }
      out.push(`> ${name} ${plain(JSON.stringify(args))}${r.isError ? " (error)" : ""}`, ...content(r));
    };
    const prompt = async (name: string) => {
      out.push(`> prompt ${name}`, plain(((await http.getPrompt({ name, arguments: { document: doc! } })).messages[0].content as { text: string }).text));
    };
    /** A new document with these files written directly into its workspace, as a client starts one. */
    const start = async (title: keyof typeof PROGRAMS) => {
      out.push("", `# ${title}`);
      await say("open_document");
      for (const [path, text] of Object.entries(PROGRAMS[title])) {
        const full = join(workspace, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, text, "utf8");
      }
    };

    await start("part");
    await say("show_document");
    await say("build_project");
    await say("show_document");
    writeFileSync(join(workspace, "main.py"), readFileSync(join(workspace, "main.py"), "utf8").replace("size = 20", "size = 10"), "utf8");
    await say("build_project", { views: [] });
    await say("set_param", { name: "size", value: 30 });
    await say("revert", { version: 1 });
    await say("look");
    await say("look", { views: ["top", "front"], width: 240 });
    await say("look", { section: { axis: "x", offset: 5 } });
    await say("look", { box: { min: [0, 0, 15], max: [20, 20, 20] } });
    await say("look", { box: { min: [100, 100, 100], max: [110, 110, 110] } });
    await say("look", { params: { size: 10 } });
    await say("open_document", { id: doc });
    await prompt("adversarial-review");

    // What the person points at, as the page reports it to the pointing route; then nothing.
    const point = async (body: Record<string, unknown>) => {
      const r = await handleApi(new Request(`http://app.test/api/session/${doc}/pointing`, { method: "PUT", body: JSON.stringify(body) }));
      out.push(`(the page reports what is pointed at: ${JSON.stringify(body, (k, v) => (k === "dataUrl" ? picture(v) : v))}, answered ${r.status})`);
    };
    const face = { kind: "planar", area: 400, center: [10, 10, 20] };
    await point({ faces: [face], section: { axis: "y", offset: 7 } });
    await say("inspect_file", { path: "main.py" });
    await say("pointed");
    await say("open_document", { id: doc });
    await say("build_project");
    await point({});
    await say("pointed");

    await start("insertPlate");
    await say("build_project");
    // The stored report as it is kept, colors and all, which open_document hands over whole.
    await say("open_document", { id: doc });
    await prompt("ams");
    await start("libraryColors");
    await say("build_project");
    await start("assembly");
    await say("build_project");
    await say("look", { apart: true });
    await start("mechanism");
    await say("build_project");
    await say("look", { motions: { spin: 90 } });
    await start("warnings");
    await say("build_project");
    await prompt("fix");
    await start("thin");
    await say("build_project");
    await start("broken");
    await say("build_project");
    await start("steps");
    await say("build_project");
    await say("look", { steps: true });

    await http.close();
    await expect(unbranded(`${out.join("\n")}\n`)).toMatchFileSnapshot("./mcp.snap.txt");
  });
});
