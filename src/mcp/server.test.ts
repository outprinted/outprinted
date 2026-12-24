import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { brand } from "../shared/built";

/**
 * The MCP server through a real MCP client, in memory: the same wire format
 * a client sees over HTTP, without a process or a port. Documents go to a scratch
 * directory: the session module reads APP_DOCS as it loads, so
 * everything that imports it is imported after that is set.
 */
const DOCS = mkdtempSync(join(tmpdir(), "cad-mcp-test-"));
process.env.APP_DOCS = DOCS;
// Imported only now: a static import is hoisted above the line that sets the
// store's directory, and the store would then be the one every test file shares.
const { cannotRender } = await import("../engine/build/runner");
const { guide, guideTopic } = await import("../commands/guide");
const { pdfOf } = await import("../commands/pdf.testing");
// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await (await import("../testing/restart")).installed();
const { block, broken, cube, HEAD, py, sized } = await import("../cad/build123d/programs.testing");

const CUBE = sized(20, "size", "[5:1:50]");
/** The cube's side as the program writes its box, which an edit changes. */
const SIDES = "Box(size, size, size";

describe.skipIf(!!cannotRender())("mcp server", () => {
  let client: Client;
  let commands: ReturnType<typeof import("../commands/table").allCommands>;
  let externalSections: ReturnType<typeof import("../commands/guide").external>;
  const text = (r: CallToolResult) => JSON.parse((r.content[0] as { text: string }).text);
  const pictures = (r: CallToolResult) => r.content.filter((c) => c.type === "image");
  type Call = ((name: string, args?: Record<string, unknown>) => Promise<CallToolResult>) & { workspace: () => string };
  /** A client's calls, as a model makes them: once open_document has given a document's id and workspace, each later call names that document, unless it names its own. */
  const caller = (c: Client): Call => {
    let document: string | undefined;
    let workspace = "";
    const fn = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await c.callTool({ name, arguments: document && name !== "open_document" && !("document" in args) ? { ...args, document } : args })) as CallToolResult;
      if (name === "open_document" && !r.isError) {
        const parsed = text(r);
        document = parsed.document;
        workspace = parsed.workspace;
      }
      return r;
    };
    return Object.assign(fn, { workspace: () => workspace });
  };
  let call: Call;
  const words = (r: CallToolResult) => (r.content[0] as { text: string }).text;
  const writeWs = (ws: string, path: string, content: string) => {
    const full = join(ws, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  const editWs = (ws: string, path: string, from: string, to: string) => {
    const full = join(ws, path);
    const cur = readFileSync(full, "utf8");
    if (!cur.includes(from)) throw new Error(`editWs: text not found in ${path}`);
    writeFileSync(full, cur.replace(from, to), "utf8");
  };
  const readWs = (ws: string, path: string) => readFileSync(join(ws, path), "utf8");
  /** Write main.py whole directly in the workspace and build it: native write, then build_project. */
  const writeMain = async (code: string, views?: string[], label = "write program") => {
    writeWs(call.workspace(), "main.py", code);
    return call("build_project", { label, ...(views ? { views } : {}) });
  };
  /** Change main.py in place directly in the workspace and build it: native edit, then build_project. */
  const editMain = async (from: string, to: string, views?: string[], label = `edit: ${from}`) => {
    editWs(call.workspace(), "main.py", from, to);
    return call("build_project", { label, ...(views ? { views } : {}) });
  };
  const readMain = () => readWs(call.workspace(), "main.py");
  /** The id list_documents gives the document of this title. */
  const idOf = async (title: string) => new RegExp(`^(\\S+) — "${title}"`, "m").exec(words(await call("list_documents")))?.[1];
  /** history's lines as the versions they name: the number, the label, and who made it. */
  const versions = (r: CallToolResult) =>
    words(r)
      .split("\n")
      .flatMap((l) => {
        const m = /^version (\d+): "(.*)", [^,]+, (.+)$/.exec(l);
        return m ? [{ version: Number(m[1]), label: m[2], by: m[3] }] : [];
      });

  beforeAll(async () => {
    const { createMcpServer } = await import("./server");
    commands = (await import("../commands/table")).allCommands();
    externalSections = (await import("../commands/guide")).external();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    call = caller(client);
  });

  /** An export link as the app's route answers it, as the person's browser or the client's shell would download it. */
  const exported = async (link: URL) => {
    const { HANDLERS } = await import("../routes/api/session/$id/export");
    return HANDLERS.GET({ params: { id: /\/session\/([^/]+)\//.exec(link.pathname)![1] }, request: new Request(link) });
  };

  /** A second connection to its own server, as another chat of the client's gets, or another program's by its `name`; with `inApp`, the app's own agent's on that document, by its session `reader`. */
  const connect = async ({ name = "test", inApp, reader }: { name?: string; inApp?: string; reader?: string } = {}) => {
    const { createMcpServer } = await import("./server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/", ...(inApp ? { inApp: true as const, docId: inApp } : {}), ...(reader ? { reader } : {}) }).connect(a);
    const other = new Client({ name, version: "0" });
    await other.connect(b);
    return { other, call: caller(other) };
  };

  afterAll(() => {
    rmSync(DOCS, { recursive: true, force: true });
  });

  it("offers the command table's commands, plus the documents, files and history", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    // The commands the app runs too, from the same table (src/commands/commands.ts).
    for (const [name, c] of Object.entries(commands)) expect(byName[name]?.description).toContain(c.description);
    expect(byName.inventory).toBeDefined();
    expect(Object.keys(byName.build_project.inputSchema.properties ?? {})).toEqual(["label", "title", "views", "asked", "document"]);
    expect(Object.keys(byName.look.inputSchema.properties ?? {})).toEqual(["motions", "params", "views", "corner", "eye", "section", "box", "width", "apart", "hardware", "printed", "pieces", "fit_map", "steps", "document"]);
    // Every tool that works on a document must name it, by id; one that can work on none may, and open_document, which starts one where it names none; read_guide, which works on none, does not take one.
    // And the view's list of the person's documents, drawn where a call names none.
    const either = [...Object.entries(commands).flatMap(([name, c]) => (c.anyDocument ? [name] : [])), "view_documents", "open_document"];
    expect(either).toContain("library_docs");
    for (const { name, inputSchema } of tools) {
      const takes = name !== "read_guide";
      expect([name, "document" in (inputSchema.properties ?? {}), (inputSchema.required ?? []).includes("document")]).toEqual([name, takes, takes && !either.includes(name)]);
    }
    expect(byName.inspect_file.inputSchema).toMatchObject({ type: "object", required: expect.arrayContaining(["path"]) });
    for (const name of ["open_document", "show_document", "list_documents", "history", "set_param", "revert", "set_title", "inspect_file", "add_file", "check_print"]) expect(byName[name]).toBeDefined();
    // Generic file tools belong to the agent's own native tools in the workspace; only CAD-specific inspect_file + add_file stay on MCP.
    for (const gone of ["render_views", "fetch_url", "write_code", "edit_code", "read_code", "read_file", "write_file", "edit_file", "delete", "list_files", "grep"]) expect(byName[gone]).toBeUndefined();
    // library_docs({ kits: true }) searches the published kits.
    expect(byName.find_kits).toBeUndefined();
    // A tool says it is read only exactly where it changes nothing: a host that asks before each call of a
    // tool that may change something (T3 Code before each call a chat's view makes, claude.ai before a
    // connector's) asks before no read, and lets no change by unasked. Sweeping renders a great many
    // times and changes nothing; a tool that says nothing is not read only, as MCP's default has it.
    expect(Object.keys(byName).filter((name) => byName[name].annotations?.readOnlyHint)).toEqual(expect.arrayContaining(["look", "check_params", "check_motion", "check_physics", "check_print", "printer_status", "printer_camera", "compare_model", "inspect_file", "read_guide", "pointed", "show_document", "view_document", "view_documents"]));
    expect(JSON.stringify(tools).length).toBeLessThan(36_500);
    // Claude Code keeps the first 2,048 characters of a server's instructions
    // and drops the rest, so everything must fit; what shapes a part is read_guide's.
    const instructions = client.getInstructions() ?? "";
    expect(instructions.length).toBeLessThanOrEqual(2000);
    expect(instructions).toMatch(/Every other document tool takes document, that id, with every call/);
    expect(instructions).toMatch(/read_guide/);
    expect(instructions).toMatch(/Start with open_document/);
    expect(instructions).toMatch(/inspect_file/);
    expect(instructions).toContain("build_project");
    expect(instructions).not.toMatch(/gear_dist|MCAD/);
    // read_guide returns the core by default, the rest a topic at a time ("topics", one section id) or all at once ("all").
    const fullGuide = words(await call("read_guide", { topic: "all" }));
    expect(fullGuide).toBe(Object.values(externalSections).join("\n\n"));
    const topicsIndex = words(await call("read_guide", { topic: "topics" }));
    expect(topicsIndex).toContain("- core ");
    expect(topicsIndex).toContain("- motion ");
    const coreGuide = words(await call("read_guide", { topic: "core" }));
    expect(coreGuide.length).toBeLessThan(fullGuide.length * 0.6);
    expect(coreGuide).toContain("More topics on demand");
    expect(words(await call("read_guide"))).toBe(coreGuide);
    const motionGuide = words(await call("read_guide", { topic: "motion" }));
    expect(motionGuide).toBe(externalSections.motion);
    expect((await call("read_guide", { topic: "nonexistent" })).isError).toBe(true);
  });

  it("refuses a document tool's call that names no document, and open_document refuses an id it does not know", async () => {
    const { other, call: on } = await connect();
    const w = await on("inspect_file", { path: "main.py" });
    expect([w.isError, words(w)]).toEqual([true, expect.stringContaining("document")]);
    for (const [name, args] of [["build_project", {}], ["inspect_file", { path: "main.py" }], ["history", {}], ["set_param", { name: "size", value: 1 }]] as const) expect((await on(name, args)).isError).toBe(true);
    // A library lookup needs no document: it reads the libraries the app documents.
    const lib = await on("library_docs", { query: "Box" });
    expect(lib.isError).toBeFalsy();
    expect(words(lib)).toMatch(/Box/);
    // Nor does what the person has on hand, the same for every part; in the
    // file a machine of the person's own keeps, a line stored when an amount
    // could be "more than" one reads as that count.
    writeFileSync(join(DOCS, "inventory.json"), JSON.stringify({ items: [{ id: "m1", kind: "Magnets", name: "Disc magnet 5 × 3 mm", amount: { n: 10, more: true } }] }));
    const stock = await on("inventory");
    expect(stock.isError).toBeFalsy();
    expect(words(stock)).toMatch(/Magnets:\n- "Disc magnet 5 × 3 mm" — 10$/m);
    const typo = await on("open_document", { id: "typo" });
    expect(typo.isError).toBe(true);
    expect(text(typo).error).toMatch(/no document has the id typo/);
    expect(text(await on("open_document", { id: "made-on-purpose", create: true }))).toMatchObject({ ok: true, document: "made-on-purpose" });
    // The id under the other tools' word for it opens that document, and starts none; a key it takes not at all is refused.
    const before = words(await on("list_documents"));
    expect(text(await on("open_document", { document: "made-on-purpose" }))).toMatchObject({ ok: true, document: "made-on-purpose" });
    const misnamed = await on("open_document", { doc: "made-on-purpose" });
    expect([misnamed.isError, words(misnamed), words(await on("list_documents"))]).toEqual([true, expect.stringContaining("open_document takes id (the document to open) and create, not doc: nothing was opened"), before]);
    // An id that would name a folder outside the documents' is none a document can have.
    const outside = await on("open_document", { id: "../outside", create: true });
    expect([outside.isError, text(outside).error]).toEqual([true, expect.stringMatching(/^\.\.\/outside is no id a document can have/)]);
    await other.close();
  });

  it("a client that starts a new connection for every call builds a part by naming the document with each", async () => {
    /** One call on a connection of its own, as ChatGPT's connector makes each: nothing of the last one is on it. */
    const alone = async (name: string, args: Record<string, unknown> = {}) => {
      const { other, call: on } = await connect();
      try {
        return await on(name, args);
      } finally {
        await other.close();
      }
    };
    const opened = text(await alone("open_document"));
    const document = opened.document as string;
    writeWs(opened.workspace as string, "main.py", CUBE);
    const built = await alone("build_project", { views: [], document });
    expect([built.isError, words(built)]).toEqual([false, expect.stringContaining("built version 1 — ok")]);
    expect(readWs(opened.workspace as string, "main.py")).toContain(SIDES);
    expect(text(await alone("set_title", { title: "Carried cube", document }))).toEqual({ ok: true, title: "Carried cube" });
    expect(words(await alone("set_param", { name: "size", value: 30, views: [], document }))).toMatch(/size = 30/);
    expect(versions(await alone("history", { document })).map((v) => v.label)).toEqual(["build project", expect.stringContaining("size")]);
    expect(words(await alone("export_model", { format: "stl", document }))).toMatch(new RegExp(`stl: http://app\\.test/api/session/${document}/export\\?format=stl`));
    expect(words(await alone("list_documents", { document }))).toMatch(new RegExp(`^${document} — "Carried cube".*\\(this document\\)`, "m"));

    // An id no document has is answered as open_document answers one, and nothing is made of it.
    const typo = await alone("build_project", { views: [], document: "no-such-part" });
    expect([typo.isError, text(typo).error, text(await alone("open_document", { id: "no-such-part" })).error]).toEqual([true, expect.stringMatching(/^no document has the id no-such-part;/), text(typo).error]);
    expect(words(await alone("list_documents"))).not.toContain("no-such-part");
  });

  it("open_document starts a document and gives its link and workspace; a build reports it and returns one sheet of renders", async () => {
    const opened = text(await call("open_document"));
    const { workspaceDir } = await import("../commands/draft");
    expect(opened.document).toMatch(/^[0-9a-f-]{36}$/);
    expect(opened.workspace).toBe(workspaceDir(opened.document));
    expect(opened.url).toBe(`http://app.test/?session=${opened.document}`);
    const r = await writeMain(CUBE);
    expect(r.isError).toBe(false);
    // The report in the words the app's agent reads: the same commands give both.
    expect(words(r)).toMatch(/^built version 1 — ok\nvolume 8000 mm³/);
    expect(words(r)).toMatch(/\n1 body · watertight/);
    expect(words(r)).toMatch(/\nnext: when the part is what was asked for, export_model \(3mf-bambu\)/);
    expect(pictures(r)).toHaveLength(1);
    const png = Buffer.from((pictures(r)[0] as { data: string }).data, "base64");
    expect(png.readUInt32BE(16)).toBe(1452);
    expect(png.readUInt32BE(20)).toBe(588);
    expect(words(r)).toMatch(/\(pictures: isometric, top, front, left, section, bottom, back, right \(section: .*\), tiled 4 across/);
    // Written down, where the app will find it.
    expect((await import("../store/store")).documentStore.load(opened.document)).not.toBeNull();
  });

  it("shows four pictures after a change that leaves the size, volume and bodies as they were, saying how to see the rest, and all eight after one that moves them", async () => {
    const { call: on } = await connect();
    await on("open_document", { id: `glance-${Date.now()}`, create: true });
    const build = async (code: string) => {
      writeWs(on.workspace(), "main.py", code);
      return words(await on("build_project", {}));
    };
    expect(await build(CUBE)).toMatch(/\(pictures: isometric, top, front, left, section, bottom, back, right /);
    const small = await build(CUBE.replace("show(", "echo(note=1)\nshow("));
    expect(small).toMatch(/\(pictures: isometric, top, front, section \(section: .*\), tiled \d across/);
    expect(small).toContain("(left, bottom, back, and right left out, the part's size, volume and bodies having changed little: views asks for them.)");
    const large = await build(sized(30, "size", "[5:1:50]"));
    expect(large).toMatch(/\(pictures: isometric, top, front, left, section, bottom, back, right /);
    expect(large).not.toContain("left out");
  });

  it("open_document hands over a build's report with its keys in the order a report has always had: the model reads it as it is", async () => {
    const { call: on } = await connect();
    const id = `report-order-${Date.now()}`;
    await on("open_document", { id, create: true });
    writeWs(on.workspace(), "main.py", py(`red = ${block(10)}\nred.color = Color("red")\nblue = Pos(20, 0, 0) * ${block(10)}\nblue.color = Color("blue")\nshow(red, blue)`));
    expect((await on("build_project", { views: [] })).isError).toBe(false);
    const { report } = text(await on("open_document", { id }));
    expect(Object.keys(report)).toEqual(["ok", "build", "volume", "area", "bbox", "centerOfMass", "faceCount", "solidCount", "bodyVolumes", "printability", "pieces", "diagnostics", "colors"]);
  });

  it("a look builds and shows the project as it stands, unbuilt changes and all, without making a version", async () => {
    const before = versions(await call("history")).length;
    editWs(call.workspace(), "main.py", SIDES, "Box(size * 2, size * 2, size * 2");
    const r = await call("look", { views: ["isometric"] });
    expect(words(r)).toMatch(/^a look at the project as it stands, not a version — ok\nvolume 64000 mm³/);
    expect(pictures(r)).toHaveLength(1);
    expect(versions(await call("history"))).toHaveLength(before);
    // A check reads a version: asked before the change is built, it says so, rather than answer for the version before.
    const checked = await call("check_params");
    expect([checked.isError, words(checked)]).toEqual([true, "main.py changed since the last version: this would check the part as it was\nnext: build_project, then ask again."]);
    editWs(call.workspace(), "main.py", "Box(size * 2, size * 2, size * 2", SIDES);
  });

  it("a look says what is new in its report since the last its agent was given: all of it to a chat that just opened the document, to another program and to another of the app's sessions", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", py(`show(${block("size", "size", "wall")})`, "size = 20  # [5:1:50]\nwall = 3  # [0.6:0.2:5]"));
    await on("build_project", { views: [] });
    const look = async (call = on, params = {}) => words(await call("look", { document: id, views: [], params }));
    const AGAIN = "a look at the project as it stands, not a version — ok\n(Its report is the last one you were given, line for line; build_project gives it whole.)";
    expect(await look()).toBe(AGAIN);
    expect(await look(on, { wall: 0.6 })).toMatch(/^a look at wall = 0\.6, not a version — ok\nvolume 240 mm³, -960 since the last build · .*\n1 body · .* thinnest wall 0\.6 mm .*\nprinting advice:\n {2}- [^\n]*0\.6 mm[^\n]*\n\(1 more line is as in the last report you were given; build_project gives a whole one\.\)$/);
    expect(await look()).toMatch(/^a look at the project as it stands, not a version — ok\nvolume 1200 mm³.*\n1 body · .*\nno longer said:\n {2}- printing advice: [^\n]*0\.6 mm[^\n]*\n\(1 more line is /);
    const WHOLE = /^a look at the project as it stands, not a version — ok\nvolume 1200 mm³.*\n1 body · .*\nparameters \(2\): size, wall$/;
    const { other: program, call: theirs } = await connect({ name: "another" });
    expect([await look(theirs), await look(theirs)]).toEqual([expect.stringMatching(WHOLE), AGAIN]);
    const [{ other: one, call: first }, { other: two, call: second }] = [await connect({ inApp: id, reader: "session 1" }), await connect({ inApp: id, reader: "session 2" })];
    expect([await look(first), await look(second), await look(first)]).toEqual([expect.stringMatching(WHOLE), expect.stringMatching(WHOLE), AGAIN]);
    await on("open_document", { id });
    expect(await look()).toMatch(WHOLE);
    await Promise.all([other, program, one, two].map((c) => c.close()));
  });

  it("editing workspace files and building renders the change, views: [] leaves the pictures out, and history records the versions", async () => {
    const r = await editMain("size = 20", "size = 10", []);
    expect(words(r)).toMatch(/^built version 2 — ok\nvolume 1000 mm³, -7000 since the last build · bounding box 10 × 10 × 10 mm \(Δ -10, -10, -10\)/);
    expect(pictures(r)).toHaveLength(0);
    const h = versions(await call("history"));
    expect(h.map((v) => v.label)).toEqual(["write program", "edit: size = 20"]);
    // Numbered as the app numbers them, and as a revert's label says.
    expect(h.map((v) => v.version)).toEqual([1, 2]);
  });

  it("builds with a label longer than the history keeps, cut short there", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    writeWs(on.workspace(), "main.py", CUBE);
    const label = `the base 60 mm wide, ${"and the hinge pins further out ".repeat(4)}`;
    expect(words(await on("build_project", { label, views: [] }))).toMatch(/^built version 1 — ok\n/);
    expect(versions(await on("history"))).toEqual([{ version: 1, label: `${label.slice(0, 80)}…`, by: "test" }]);
    await other.close();
  });

  it("building unchanged workspace files makes no version: the version on screen answers, said so", async () => {
    const { call: on } = await connect();
    await on("open_document");
    writeWs(on.workspace(), "main.py", CUBE);
    expect(words(await on("build_project", { label: "cube", views: [] }))).toMatch(/^built version 1 — ok\n/);
    const same = await on("build_project", { label: "size 10", views: [] });
    expect([same.isError, words(same)]).toEqual([false, expect.stringMatching(/^no version was made: nothing changed since version 1, "cube" — ok\nvolume 8000 mm³/)]);
    expect(words(same)).not.toMatch(/since the last build/);
    // Its pictures as a build's, by default.
    expect(pictures(await on("build_project", {}))).toHaveLength(1);
    // Changed and changed back is the same files.
    writeWs(on.workspace(), "main.py", CUBE.replace("size = 20", "size = 30"));
    writeWs(on.workspace(), "main.py", CUBE);
    expect(words(await on("build_project", { views: [] }))).toMatch(/^no version was made: nothing changed since version 1/);
    // A note beside the program changes the project: a version, as ever.
    writeWs(on.workspace(), "notes.md", "20 fits the shelf\n");
    expect(words(await on("build_project", { label: "note", views: [] }))).toMatch(/^built version 2 — ok\n/);
    expect(versions(await on("history")).map((v) => v.label)).toEqual(["cube", "note"]);
  });

  it("builds again the project on screen where its build failed or another program made it, the version before a failed build as that version", async () => {
    const { call: on } = await connect();
    const id = text(await on("open_document")).document as string;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { label: "cube", views: [] });
    writeWs(on.workspace(), "main.py", broken(CUBE));
    expect(words(await on("build_project", { views: [] }))).toMatch(/^the build did not build; version 1 stays the last one that did/);
    expect(words(await on("build_project", { views: [] }))).toMatch(/^the build did not build; version 1 stays the last one that did/);
    writeWs(on.workspace(), "main.py", CUBE);
    // The last version's program again: that version, no copy of it labelled as the change meant, and the failure gone.
    expect(words(await on("build_project", { label: "repaired", views: [] }))).toMatch(/^no version was made: nothing changed since version 1, "cube" — ok\n/);
    expect(versions(await on("history")).map((v) => v.label)).toEqual(["cube"]);
    const { getSession } = await import("../document/session");
    const s = await getSession(id);
    expect([s.report?.ok, s.draft]).toEqual([true, undefined]);
    // A build kept under another program's name, as one an earlier release made: made again, not taken for this one's.
    const { outputKey } = await import("../engine/build/runner");
    const key = await outputKey(s.code, s.filesId);
    s.shown = { ...s.shown!, output: "made-by-another-program", ms: -1 };
    expect(words(await on("build_project", { label: "again", views: [] }))).toMatch(/^built version 2 — ok\n/);
    // Rendered, where it was that build kept under this program's name.
    expect([s.shown.output, s.shown.ms >= 0]).toEqual([key, true]);
  });

  it("a version says who made it: the client, and the model its harness ran (src/author)", async () => {
    const { createMcpServer } = await import("./server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const codex = new Client({ name: "codex-mcp-client", version: "0.156.1" });
    await codex.connect(b);
    const on = (name: string, args: Record<string, unknown>, _meta?: Record<string, unknown>) => codex.callTool({ name, arguments: name === "open_document" ? args : { ...args, document: "authored" }, ...(_meta ? { _meta } : {}) }) as Promise<CallToolResult>;
    const ws = text(await on("open_document", { id: "authored", create: true })).workspace as string;
    writeWs(ws, "main.py", CUBE);
    await on("build_project", { label: "first", views: [] }, { "x-codex-turn-metadata": { model: "gpt-6-astra", reasoning_effort: "medium" } });
    await on("set_param", { name: "size", value: 30, views: [] }, { "x-codex-turn-metadata": { model: "gpt-6-astra", reasoning_effort: "high" } });
    const h = versions(await on("history", {}));
    expect(h.map((v) => v.by)).toEqual(["Codex · gpt-6-astra · medium", "Codex · gpt-6-astra · high"]);
    await codex.close();
  });

  it("a client's build is a revision the panel's Reset returns to, whatever its label says", async () => {
    // A connection of its own, so the document the other tests share is left as it is.
    const { other, call: on } = await connect();
    const { document } = text(await on("open_document"));
    for (const [content, label] of [[sized(2, "wall", "[1:9]"), "write program"], [sized(3, "wall", "[1:9]"), "set wall to 3 mm"]]) {
      writeWs(on.workspace(), "main.py", content);
      await on("build_project", { label, views: [] });
    }
    await on("set_param", { name: "wall", value: 5 });
    await other.close();
    const { getSession } = await import("../document/session");
    // set_param adjusts the revision: the baseline is the client's build, labeled as a panel edit is.
    expect((await getSession(document)).baseline?.code).toBe(sized(3, "wall", "[1:9]"));
  });

  it("set_param turns a parameter by name and refuses a value the program does not offer", async () => {
    const r = await call("set_param", { name: "size", value: 30, views: ["isometric"] });
    expect(words(r)).toMatch(/^set size = 30: version 3 — ok\nvolume 27000 mm³ \(27 cm³\), \+26000 since the last build/);
    expect(pictures(r)).toHaveLength(1);
    // Refused as an error in the command's words (which values are refused is program.test's), and nothing is made.
    const refused = await call("set_param", { name: "size", value: 60 });
    expect(refused.isError).toBe(true);
    expect(words(refused)).toBe("size: 60 is outside its range, 5 to 50");
    expect(readMain()).toContain("size = 30");
  });

  it("compare_versions says what the current version changed from the one before, the lines with diff, and the two builds with a picture", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    await on("set_param", { name: "size", value: 40, views: [] });
    const r = await on("compare_versions", { diff: true });
    expect(words(r)).toMatch(
      /^Version 2 against version 1:\nSettings: size 20 → 40\.\nFiles: main\.py \+1 −1\.\n--- main\.py\n@@ 1: line 1, 2: line 1 @@\n from build123d import \*\n from ocp_vscode import show\n \n-size = 20 {2}# \[5:1:50\]\n\+size = 40 {2}# \[5:1:50\]\n \n show\(Box\(size, size, size, align=\(Align\.MIN, Align\.MIN, Align\.MIN\)\)\)\n/,
    );
    expect(words(r)).toContain("Added — material #2 has and #1 lacks, largest first: ");
    expect(pictures(r)).toHaveLength(1);
    // Without diff, no lines; a version that is not there is refused.
    expect(words(await on("compare_versions", { version: 2, against: 1 }))).not.toContain("--- main.py");
    expect((await on("compare_versions", { version: 3 })).isError).toBe(true);
    await other.close();
  });

  it("set_param says when it dropped unbuilt work", async () => {
    editWs(call.workspace(), "main.py", SIDES, "Box(size + 1, size, size");
    expect(words(await call("set_param", { name: "size", value: 30, views: [] }))).toMatch(/never built; they were dropped/);
    expect(readMain()).toContain(SIDES);
    // Nothing unbuilt the second time, so nothing to say.
    expect(words(await call("set_param", { name: "size", value: 30, views: [] }))).not.toMatch(/dropped/);
  });

  it("check_params right after set_param sweeps the version set_param made, as a client calls them", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    expect(words(await on("set_param", { name: "size", value: 30, views: [] }))).toMatch(/^set size = 30: version 2 — ok/);
    // Nothing was written since: the workspace is the build's from before set_param, which is no change of the client's.
    const checked = await on("check_params");
    expect([checked.isError, words(checked).split("\n")[0]]).toEqual([false, expect.stringMatching(/^Swept 1 parameter \(size\)/)]);
    await other.close();
  });

  it("set_param reports what build_project reports, and finds a parameter an edit moved", async () => {
    expect(words(await call("set_param", { name: "size", value: 30, views: [] }))).toMatch(/\n1 body · watertight/);
    // The edit moves the parameter's bytes; the set must find it where it is now.
    const edit = await editMain("size = 30", "# a comment first\nsize = 30", [], "edit: size = 30");
    const set = await call("set_param", { name: "size", value: 31, views: [] });
    expect(words(edit)).toMatch(/— ok/);
    expect(words(set)).toMatch(/^set size = 31: version \d+ — ok/);
    expect(readMain()).toContain("size = 31");
    await call("revert", { version: 3 });
  });

  /** The panel's edits of a document, as its page sends them. */
  const byHand = async (id: string, edits: import("../shared/types").PanelEdit[], gesture?: string) => {
    const { panelEdit } = await import("../commands/draft");
    const { getSession } = await import("../document/session");
    await panelEdit(await getSession(id), edits, gesture ? { coalesce: gesture } : {});
  };
  const TWO = py(`show(${block("size", "size", "tall")})`, "size = 20  # [5:1:50]\ntall = 10  # [5:1:50]");
  /** What a call was told after its answer; empty where it was told nothing. */
  const told = (r: CallToolResult) => r.content.slice(1).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
  const KEEP = "Keep it as they set it unless they ask otherwise";
  const READ = "The files are as that left them: read them before you edit.";

  it("tells a client what changed outside it since its last call, once, and builds nothing when a hand edit dropped its unbuilt changes", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    editWs(on.workspace(), "main.py", `${SIDES}, align=(Align.MIN, Align.MIN, Align.MIN))`, "Sphere(size)");
    // The person turns the slider in the panel meanwhile, as its route does: a hand edit, which drops unbuilt work.
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    const r = await on("build_project", { views: [] });
    expect(r.isError).toBe(true);
    expect(words(r)).toBe("Nothing was built: the files are those of version 2 now.\nnext: write your changes again, then build_project.");
    expect((r.content[1] as { text: string }).text).toBe('Since your last build the person changed by hand in the app: size 20 → 25. Keep it as they set it unless they ask otherwise. The files are as that left them: read them before you edit.\nThe changes the workspace held that were not built yet were dropped: write them again if they are still wanted.');
    expect(versions(await on("history"))).toHaveLength(2);
    expect(readWs(on.workspace(), "main.py")).toContain("size = 25");
    await other.close();
  });

  it("tells a client the values the person set by hand, in its first answer after and again with its next version", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", TWO);
    expect(told(await on("build_project", { views: [] }))).toBe("");
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    await byHand(id, [{ op: "set", name: "tall", value: 12 }]);
    const set = "Since your last call the person changed by hand in the app: size 20 → 25; tall 10 → 12.";
    expect(told(await on("history"))).toBe(`${set} ${KEEP}. ${READ}`);
    expect(told(await on("history"))).toBe("");
    // A client that scripts its calls keeps only the build's answer.
    writeWs(on.workspace(), "main.py", TWO.replace("size = 20", "size = 25").replace("tall = 10", "tall = 12"));
    expect(told(await on("build_project", { views: [] }))).toBe(`Since your last build the person changed by hand in the app: size 20 → 25; tall 10 → 12. ${KEEP}.`);
    expect(told(await on("set_param", { name: "size", value: 25, views: [] }))).toBe("");
    // Opened again, as a chat does before anything else, its answer says it and the next is not told it twice.
    await byHand(id, [{ op: "set", name: "size", value: 30 }]);
    expect(text(await on("open_document", { id })).changed).toBe(`Since your last call the person changed by hand in the app: size 25 → 30. ${KEEP}. ${READ}`);
    expect(told(await on("history"))).toBe("");
    // A value they put back themselves is no change; their own text, a range and an undo are, by their versions.
    await byHand(id, [{ op: "set", name: "tall", value: 40 }]);
    await byHand(id, [{ op: "set", name: "tall", value: 12 }]);
    await byHand(id, [{ op: "range", name: "tall", min: 5, step: 1, max: 60 }]);
    expect(told(await on("history"))).toBe(`Since your last call the person changed by hand in the app: version 8, "range tall". ${KEEP}. ${READ}`);
    await other.close();
  });

  it("makes no version of a client's that does not keep a value the person set by hand, unless it says they asked, and keeps its files for one edit", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", TWO);
    await on("build_project", { views: [] });
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    // The program written whole from memory, with the value the client wrote before, by another conversation of its own that was never told.
    const { other: second, call: again } = await connect();
    await again("open_document", { id });
    writeWs(again.workspace(), "main.py", TWO.replace("tall = 10", "tall = 11"));
    const refused = await again("build_project", { views: [] });
    expect(refused.isError).toBe(true);
    expect(words(refused)).toBe('No version was made: the person set size to 25 by hand, and this has size 20. Unless they asked for that, write size = 25 back. If they asked for it, build_project again with asked: ["size"]; if what they ask cannot be made with their value, ask them.');
    expect(readWs(again.workspace(), "main.py")).toContain("tall = 11");
    editWs(again.workspace(), "main.py", "size = 20", "size = 25");
    expect(words(await again("build_project", { views: [] }))).toMatch(/^built version 3 — ok/);
    await second.close();
    // set_param and revert are held the same way; a value asked for is the client's from then on.
    expect(words(await on("set_param", { name: "size", value: 30, views: [] }))).toBe("No version was made: the person set size to 25 by hand, and this has size 30. If they asked for it, set_param again with asked: true; if what they ask cannot be made with their value, ask them.");
    expect(words(await on("set_param", { name: "size", value: 30, asked: true, views: [] }))).toMatch(/^set size = 30: version 4 — ok/);
    await byHand(id, [{ op: "set", name: "tall", value: 12 }]);
    writeWs(on.workspace(), "main.py", TWO);
    expect(words(await on("build_project", { views: [], asked: ["size"] }))).toContain("the person set tall to 12 by hand, and this has tall 10.");
    expect(words(await on("build_project", { views: [], asked: ["tall"] }))).toMatch(/^built version 6 — ok/);
    await byHand(id, [{ op: "set", name: "tall", value: 13 }]);
    expect(words(await on("revert", { version: 4, views: [] }))).toBe('No version was made: the person set tall to 13 by hand, and this has tall 11. If they asked for it, revert again with asked: ["tall"]; if what they ask cannot be made with their value, ask them.');
    expect(words(await on("revert", { version: 4, asked: ["tall"], views: [] }))).toMatch(/^reverted to version 4: version 8 — ok/);
    await other.close();
  });

  it("holds a value the person set by hand until a version of an agent's changes it, but for one they put back or undid, and not under another name", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    const { getSession, revert } = await import("../document/session");
    const build = async (code: string) => {
      writeWs(on.workspace(), "main.py", code);
      return words(await on("build_project", { views: [] }));
    };
    await build(TWO);
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    await byHand(id, [{ op: "set", name: "size", value: 20 }]);
    expect(await build(TWO.replace("size = 20", "size = 33"))).toMatch(/^built version 4 — ok/);
    await byHand(id, [{ op: "set", name: "tall", value: 12 }]);
    const { handEdit } = await import("../commands/draft");
    const s = await getSession(id);
    await handEdit(s, () => revert(s, 3));
    expect(await build(TWO.replace("size = 20", "size = 33").replace("tall = 10", "tall = 15"))).toMatch(/^built version 7 — ok/);
    await byHand(id, [{ op: "set", name: "size", value: 40 }]);
    expect(await build(TWO.replaceAll("size", "side"))).toMatch(/^built version 9 — ok/);
    await other.close();
  });

  it("tells a client what the person set by hand while its call ran, a drag going on after it among it", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    // A part that takes seconds to build at its range's end, which the check builds.
    writeWs(on.workspace(), "main.py", `import time\n${TWO.replace("show(", "if size == 50:\n    time.sleep(3)\nshow(")}`);
    await on("build_project", { views: [] });
    const check = on("check_params");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await byHand(id, [{ op: "set", name: "size", value: 25 }], "drag");
    expect(told(await check)).toBe(`Since your last call the person changed by hand in the app: size 20 → 25. ${KEEP}. ${READ}`);
    expect(told(await on("history"))).toBe("");
    // The same drag goes on: its version is made anew, not another.
    await byHand(id, [{ op: "set", name: "size", value: 28 }], "drag");
    const again = await on("history");
    expect(versions(again)).toHaveLength(2);
    expect(told(again)).toBe(`Since your last call the person changed by hand in the app: size 20 → 28. ${KEEP}. ${READ}`);
    await other.close();
  });

  it("tells a client of the unbuilt changes a hand edit dropped while its call came in, and builds nothing for them", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    // Another client turns the size, a hand edit, which drops unbuilt work, taking half a second to settle; the client's call comes in meanwhile.
    const docStore = await import("../document/store");
    const kept = docStore.dropDraft;
    const slow = vi.spyOn(docStore, "dropDraft").mockImplementation(async (s) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return kept(s);
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await (await import("./server")).createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const another = new Client({ name: "another", version: "0" });
    await another.connect(b);
    const meanwhile = async (size: number, name: string, args: Record<string, unknown>) => {
      editWs(on.workspace(), "main.py", `${SIDES}, align=(Align.MIN, Align.MIN, Align.MIN))`, "Sphere(size)");
      const set = another.callTool({ name: "set_param", arguments: { name: "size", value: size, views: [], document: id } });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const r = await on(name, args);
      await set;
      return r;
    };
    const dropped = (version: number) => `Since your last call, the document changed outside your calls: version ${version}, "set size" (another). The files are as that left them: read them before you edit.\nThe changes the workspace held that were not built yet were dropped: write them again if they are still wanted.`;
    try {
      const built = await meanwhile(25, "build_project", { views: [] });
      expect(built.isError).toBe(true);
      expect(words(built)).toBe("Nothing was built: the files are those of version 2 now.\nnext: write your changes again, then build_project.");
      expect((built.content[1] as { text: string }).text).toBe(dropped(2));
      expect(versions(await on("history"))).toHaveLength(2);
      // A read call arriving while another client drops unbuilt work reports the drop and leaves the workspace synced.
      const checked = await meanwhile(26, "inspect_file", { path: "main.py" });
      expect((checked.content[1] as { text: string }).text).toBe(dropped(3));
      expect(readWs(on.workspace(), "main.py")).toContain("size = 26");
    } finally {
      slow.mockRestore();
      await Promise.all([other.close(), another.close()]);
    }
  });

  it("names the version a call made, though a file the person added while it built made the next before the call answered", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    // A part whose build takes a second at sizes 33 and 34: long enough for the person to add a file meanwhile, which waits its turn behind it.
    writeWs(on.workspace(), "main.py", `import time\n${py(`if size in (33, 34):\n    time.sleep(1)\nshow(${block("size")})`, "size = 20  # [5:1:50]")}`);
    await on("build_project", { views: [] });
    const { addFiles } = await import("../commands/draft");
    const { getSession } = await import("../document/session");
    const s = await getSession(id);
    const added = async (name: string) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await addFiles(s, [{ name, bytes: new TextEncoder().encode(name) }]);
    };
    const [set] = await Promise.all([on("set_param", { name: "size", value: 33, views: [] }), added("a.txt")]);
    expect(words(set)).toMatch(/^set size = 33: version 2 — ok\n/);
    editWs(on.workspace(), "main.py", "size = 33", "size = 34");
    const [built] = await Promise.all([on("build_project", { label: "size 34", views: [] }), added("b.txt")]);
    expect(words(built)).toMatch(/^built version 4 — ok\n/);
    expect(versions(await on("history")).map((v) => v.label)).toEqual(["build project", "set size", "add assets/a.txt", "size 34", "add assets/b.txt"]);
    // The person's value and file in a chat's view of it, each of which the view tells the model by its version's number.
    const view = async (name: string, args: Record<string, unknown>) => (await other.callTool({ name, arguments: { document: id, ...args } })) as Awaited<ReturnType<typeof on>>;
    const made = (r: Awaited<ReturnType<typeof on>>) => [(r.structuredContent as { made?: number }).made, words(r)];
    const [edited] = await Promise.all([view("view_edit", { edits: [{ op: "set", name: "size", value: 33 }] }), added("c.txt")]);
    expect(made(edited)).toEqual([6, "version 6, edited by hand in its view"]);
    // A file the view adds beside changes not built yet makes no version: the next build has it.
    writeWs(on.workspace(), "notes.md", "# Fit\n");
    const data = Buffer.from("d\n").toString("base64");
    expect(made(await view("view_add_file", { name: "d.txt", upload: "d", size: data.length, from: 0, data }))).toEqual([undefined, "added assets/d.txt by hand in its view, beside the changes not built yet: the next build has it"]);
    expect(versions(await on("history"))).toHaveLength(7);
    await other.close();
  });

  it("a chat that draws MCP Apps draws the document under show_document (and list_documents), not on every build or open, from a page that reads it and edits it by hand", async () => {
    const { other, call: on } = await connect();
    const byName = Object.fromEntries((await other.listTools()).tools.map((t) => [t.name, t]));
    const VIEW = `ui://${brand().id}/cad.html`;
    expect(byName.show_document._meta).toEqual({ ui: { resourceUri: VIEW }, "ui/resourceUri": VIEW });
    for (const name of ["open_document", "build_project", "set_param", "revert", "look", "inspect_file", "check_params", "history"]) expect([name, byName[name]._meta]).toEqual([name, undefined]);
    // The view's own, which every host that draws it keeps from the model (the ones that read say they are read only, above).
    for (const name of ["view_document", "view_documents", "view_edit", "view_add_file", "view_point", "view_annotate"]) expect([name, byName[name]._meta]).toEqual([name, { ui: { visibility: ["app"] } }]);
    // list_documents draws the view too, naming no document, and is the app Claude may open by itself (its "global entry point").
    expect([byName.list_documents.title, byName.list_documents._meta]).toEqual(["Your documents", { ui: { resourceUri: VIEW }, "ui/resourceUri": VIEW, "openai/ui": { entrypoints: [{ type: "global" }] } }]);
    // The page, one HTML file under what T3 Code takes of one (5 MiB), at the address the tools name.
    expect((await other.listResources()).resources).toContainEqual(expect.objectContaining({ uri: VIEW, mimeType: "text/html;profile=mcp-app" }));
    const [page] = (await other.readResource({ uri: VIEW })).contents as Array<{ mimeType: string; text: string }>;
    expect(page.mimeType).toBe("text/html;profile=mcp-app");
    expect(page.text).toMatch(/^<!doctype html>.*<script type="module">/s);
    expect(page.text.length).toBeLessThan(5 * 2 ** 20);
    // Its stylesheet reaches no address, its typeface among it: T3 Code lets a view's fonts in from data: alone.
    const style = /<style>(.*?)<\/style>/s.exec(page.text)?.[1] ?? "";
    expect([...style.matchAll(/url\(\s*["']?([^"')\s]+)/g)].map((m) => m[1]).filter((u) => !u.startsWith("data:"))).toEqual([]);
    expect(style).toMatch(/@font-face\{[^}]*src:url\(data:font\/woff2;base64,/);

    const id = text(await on("open_document", {})).document;
    const beforeBuild = await on("show_document", {});
    expect([beforeBuild.isError, text(beforeBuild)]).toEqual([true, { ok: false, document: id, error: "nothing is built in this document yet: call build_project first, then show_document" }]);
    const view = async (args: Record<string, unknown> = {}) => (await other.callTool({ name: "view_document", arguments: { document: id, ...args } })).structuredContent as unknown as import("../shared/types").AppView;
    expect(await view()).toMatchObject({ document: id, version: 0, url: `http://app.test/?session=${id}`, stage: {} });
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    const shown = await on("show_document", {});
    expect([shown.isError, text(shown)]).toEqual([false, { ok: true, document: id, version: 1, url: `http://app.test/?session=${id}` }]);
    // What it lists where no document is named: the person's documents, newest first, this one now it holds a program.
    expect(((await other.callTool({ name: "view_documents", arguments: {} })).structuredContent as { documents: Array<{ id: string }> }).documents[0].id).toBe(id);
    const drawn = await view();
    expect(drawn).toMatchObject({ document: id, version: 1, level: "ok", problems: 0, panel: { groups: [""], params: [expect.objectContaining({ name: "size", value: { kind: "number", value: 20 } })] } });
    // The build's mesh, the viewport's, gzipped in base64: whole in a chunk for a cube, and from where the view asks, for the mesh it names.
    const stage = drawn.stage as { mesh: string; size: number; from: number; chunk: string };
    expect([stage.from, stage.chunk.length]).toEqual([0, stage.size]);
    const { gunzipSync } = await import("node:zlib");
    const { readMade } = await import("../engine/build/outputs");
    expect(new Uint8Array(gunzipSync(Buffer.from(stage.chunk, "base64")))).toEqual(new Uint8Array((await readMade(stage.mesh))!));
    expect((await view({ mesh: stage.mesh, from: 10 })).stage).toEqual({ mesh: stage.mesh, size: stage.size, from: 10, chunk: stage.chunk.slice(10) });
    // Asked for more of a mesh the document moved past, it is the one on screen from its start.
    expect((await view({ mesh: "another.mesh", from: 10 })).stage).toMatchObject({ mesh: stage.mesh, from: 0 });

    // The person's slider in the view: a version made by hand, which the model's next call is told of.
    const edit = async (edits: unknown[]) => (await other.callTool({ name: "view_edit", arguments: { document: id, edits } })).structuredContent as unknown as import("../shared/types").AppView;
    const edited = await edit([{ op: "set", name: "size", value: 30 }]);
    expect(edited).toMatchObject({ version: 2, panel: { params: [expect.objectContaining({ name: "size", value: { kind: "number", value: 30 }, was: "20" })] } });
    expect(edited.said).toBeUndefined();
    expect((edited.stage as { mesh: string }).mesh).not.toBe(stage.mesh);
    const told = await on("history");
    expect(versions(told).at(-1)).toEqual({ version: 2, label: "set size", by: "by hand in the app" });
    expect((told.content[1] as { text: string }).text).toBe("Since your last call the person changed by hand in the app: size 20 → 30. Keep it as they set it unless they ask otherwise. The files are as that left them: read them before you edit.");
    // One the program does not take changes nothing, and says why.
    const refused = await edit([{ op: "set", name: "size", value: "big" }]);
    expect(refused).toMatchObject({ version: 2, said: expect.stringMatching(/size/) });
    expect((await edit([{ op: "reset", name: "size" }])).panel.params[0].value).toEqual({ kind: "number", value: 20 });
    await other.close();
  });

  it("a chat's view of a part asks for the views derived from its build, adds a file a piece at a time, and keeps what the person points at and draws, which the model's next call is told of", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    const viewCall = async (name: string, args: Record<string, unknown>) => (await other.callTool({ name, arguments: { document: id, ...args } })).structuredContent as Record<string, unknown>;
    const { gunzipSync } = await import("node:zlib");

    // A derived view, as /mesh answers it, its query's own names alone: a cube pulled apart is none, said as JSON.
    const derived = (await viewCall("view_document", { derived: "?explode=1&other=2" })).stage as { derived: string; type: string; size: number; from: number; chunk: string };
    expect(derived).toMatchObject({ derived: "?explode=1", type: expect.stringContaining("application/json"), from: 0 });
    expect(JSON.parse(gunzipSync(Buffer.from(derived.chunk, "base64")).toString())).toMatchObject({ empty: true });

    // A file in three pieces, one sent past where the file got to: the view is told where to go on from, and the whole is a version of its own.
    const data = Buffer.from("a note the person added\n".repeat(40)).toString("base64");
    const piece = (from: number, to: number) => viewCall("view_add_file", { name: "note.txt", upload: "u1", size: data.length, from, data: data.slice(from, to) });
    expect(await piece(0, 300)).toEqual({ document: id, from: 300 });
    expect(await piece(600, 900)).toEqual({ document: id, from: 300 });
    expect(await piece(300, 600)).toEqual({ document: id, from: 600 });
    const added = await piece(600, data.length);
    expect(added).toMatchObject({ document: id, version: 2, added: "assets/note.txt" });
    expect(readWs(on.workspace(), "assets/note.txt")).toContain("a note the person added");
    // The same name again keeps the first.
    expect(await viewCall("view_add_file", { name: "note.txt", upload: "u2", size: 8, from: 0, data: "YWdhaW4K" })).toMatchObject({ version: 3, added: "assets/note-2.txt" });

    // What the person points at there: pointed shows it, and the model's next call is told it is new.
    const face = { kind: "planar", area: 400, center: [10, 10, 20] };
    expect(await viewCall("view_point", { pointed: { faces: [face] } })).toEqual({ document: id });
    const told = await on("history");
    expect(told.content.map((c) => (c as { text: string }).text).join("\n")).toMatch(/The person is pointing at .*1 face selected/);
    expect(words(await on("pointed"))).toMatch(/400/);

    // What the person draws there: an edit the view does not make is refused in a sentence, and nothing is kept; one it makes is kept as theirs, answered with the drawings as they then are, and the model's next call is told.
    const ink = (id: string, color: string) => ({ id, points: [[0, 0, 20], [20, 0, 20]], color, width: 4 });
    const malformed = await other.callTool({ name: "view_annotate", arguments: { document: id, edit: { op: "draw", drawing: "d1", strokes: [ink("s1", "green")] } } });
    expect([malformed.isError, (malformed.content as Array<{ text: string }>)[0].text]).toEqual([true, expect.stringMatching(/^not an edit the view makes: strokes\.0\.color: /)]);
    expect(await viewCall("view_annotate", { edit: { op: "draw", drawing: "d1", strokes: [ink("s2", "#22c55e")] } })).toEqual({ document: id, drawings: [expect.objectContaining({ id: "d1", by: "person", strokes: [expect.objectContaining({ id: "s2" })] })] });
    const drawn = await on("history");
    expect(drawn.content.map((c) => (c as { text: string }).text).join("\n")).toMatch(/The person is pointing at .*1 drawing \(1 stroke\) drawn/);
    expect(words(await on("pointed"))).toMatch(/"Drawing 1" \(id d1\), drawn by the person/);
    await other.close();
  });

  it("read_drawings gives the person's drawings without sending the model on to pointed for them, but for a face they selected besides", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    const viewCall = (name: string, args: Record<string, unknown>) => other.callTool({ name, arguments: { document: id, ...args } });
    const all = (r: CallToolResult) => r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    const ink = (id: string) => ({ id, points: [[0, 0, 20], [20, 0, 20]], color: "#22c55e", width: 4 });
    await viewCall("view_annotate", { edit: { op: "draw", drawing: "d1", strokes: [ink("s1")] } });
    const read = all(await on("read_drawings"));
    expect(read).toMatch(/"Drawing 1" \(id d1\), drawn by the person/);
    expect(read).not.toMatch(/pointing|pointed/);
    await viewCall("view_point", { pointed: { faces: [{ kind: "planar", area: 400, center: [10, 10, 20] }] } });
    await viewCall("view_annotate", { edit: { op: "draw", drawing: "d2", strokes: [ink("s2")] } });
    expect(all(await on("read_drawings"))).toMatch(/"Drawing 2" \(id d2\)[^]*\nThe person is pointing at the part in the app: 1 face selected\. pointed shows what and where\.$/);
    await other.close();
  });

  it("a file a chat's view stopped sending halfway is let go of ten minutes after its last chunk, though no other comes", async () => {
    const { collected } = await import("../shared/collect.testing");
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    /** What the process holds once it has collected, MB. */
    const held = async () => {
      await collected();
      const { heapUsed, external } = process.memoryUsage();
      return (heapUsed + external) / 2 ** 20;
    };
    const before = await held();
    /** 40 MB of a file said to be a few bytes longer, its last chunk never sent: where it would go on from. */
    const sent = async () => {
      const data = Buffer.alloc(30 * 2 ** 20, 7).toString("base64");
      const r = (await other.callTool({ name: "view_add_file", arguments: { document: id, name: "scan.bin", upload: "left", size: data.length + 4, from: 0, data } })).structuredContent;
      return [r, data.length];
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    try {
      const [r, length] = await sent();
      expect(r).toEqual({ document: id, from: length });
      vi.advanceTimersByTime(10 * 60_000);
    } finally {
      vi.useRealTimers();
    }
    expect((await held()) - before).toBeLessThan(10);
    await other.close();
  });

  it("a coding agent the app runs, whose page shows the document, is offered no view of it nor the tools it has its own of, and reads the guide by topic", async () => {
    const { createMcpServer } = await import("./server");
    const { newDocument } = await import("../document/session");
    const { openWorkspace } = await import("../commands/draft");
    const s = await newDocument(`inapp-guide-${Date.now()}`);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/", inApp: true, docId: s.id }).connect(a);
    const agent = new Client({ name: "test", version: "0" });
    await agent.connect(b);
    const tools = (await agent.listTools()).tools;
    expect(tools.filter((t) => t._meta).map((t) => t.name)).toEqual([]);
    for (const name of ["view_document", "show_document", "open_document", "add_file"]) expect(tools.map((t) => t.name)).not.toContain(name);
    expect(tools.map((t) => t.name)).toContain("read_guide");
    expect((await agent.listResources()).resources.filter((r) => r.uri.startsWith("ui://"))).toEqual([]);
    // Its opening hands it the core of the app's guide (agent/cad.ts): no client instructions, read_guide serves the app guide's topics, and the modeling-guide prompt its core.
    expect(agent.getInstructions()).toBeUndefined();
    const prompt = await agent.getPrompt({ name: "modeling-guide" });
    expect((prompt.messages[0]?.content as { text?: string })?.text).toBe((guideTopic(guide(), "core") as { text: string }).text);
    // A clean build suggests nothing next: the turn's completion gate runs the checks, and the person exports from the app.
    writeWs(await openWorkspace(s), "main.py", CUBE);
    const built = (await agent.callTool({ name: "build_project", arguments: { views: [] } })) as CallToolResult;
    expect([built.isError, words(built)]).toEqual([false, expect.stringMatching(/^built version 1 — ok\n/)]);
    expect(words(built)).not.toContain("\nnext:");
    // A document named wrongly is answered without the open_document it has not got.
    const typo = (await agent.callTool({ name: "history", arguments: { document: "no-such-part" } })) as CallToolResult;
    expect([typo.isError, text(typo).error]).toEqual([true, expect.stringMatching(/^no document has the id no-such-part; list_documents shows them, and a call without document acts on this conversation's own$/)]);
    await agent.close();
  });

  it("tells the app's agent and another session of the same program each what the other changed", async () => {
    const { other, call: outside } = await connect();
    const id = text(await outside("open_document", {})).document;
    writeWs(outside.workspace(), "main.py", CUBE);
    await outside("build_project", { views: [] });
    const { other: own, call: inApp } = await connect({ inApp: id });
    await inApp("history");
    editWs(outside.workspace(), "main.py", "size = 20", "size = 31");
    await outside("build_project", { label: "bigger", views: [] });
    expect(told(await inApp("history"))).toBe(`Since your last call, the document changed outside your calls: version 2, "bigger" (test). ${READ}`);
    expect(told(await outside("history"))).toBe("");
    editWs(outside.workspace(), "main.py", "size = 31", "size = 32");
    await inApp("build_project", { label: "bigger still", views: [] });
    expect(told(await outside("history"))).toBe(`Since your last call, the document changed outside your calls: version 3, "bigger still" (test). ${READ}`);
    await Promise.all([other.close(), own.close()]);
  });

  it("tells the app's agent nothing of a version the app built of files it left unbuilt, in this turn or one before, and says whose another agent's was", async () => {
    const [{ actingFor, getSession, withDocument, withSession }, { buildIfChanged }, { checkpoint }, { driver, registerDriver }] = await Promise.all([import("../document/session"), import("../commands/build"), import("../commands/workspace"), import("../document/driver")]);
    const none = driver();
    registerDriver({ ...none, work: (_s, turn) => ({ by: { harness: turn.startsWith("codex") ? "Codex" : "Claude Code" }, ended: false }) });
    const { other, call: open } = await connect();
    try {
      const id = text(await open("open_document", {})).document;
      const ws = open.workspace();
      const s = await getSession(id);
      const { other: own, call: agent } = await connect({ inApp: id });
      const inTurn = (turn: string) => (name: string) => actingFor(id, turn, () => agent(name, { views: [] }));
      /** The agent edits the files with its own tools, its last call before, and the app builds what it left. */
      const leaves = async (turn: string, size: number) => {
        writeWs(ws, "main.py", CUBE.replace("size = 20", `size = ${size}`));
        await withSession(s, () => buildIfChanged(s, "the files left unbuilt"), turn);
      };
      writeWs(ws, "main.py", CUBE);
      await inTurn("claude-1")("build_project");
      await leaves("claude-1", 21);
      expect(told(await inTurn("claude-1")("look"))).toBe("");
      // Not built yet at its last call, and built since: not dropped, either.
      editWs(ws, "main.py", "size = 21", "size = 22");
      await withSession(s, () => withDocument(s, () => checkpoint(s)), "claude-1");
      expect(told(await inTurn("claude-1")("look"))).toBe("");
      expect(s.draft).toBeDefined();
      await leaves("claude-1", 22);
      expect(told(await inTurn("claude-1")("look"))).toBe("");
      // Its turn's last files are built as the turn ends, and its next turn's first call is its own agent's again.
      await leaves("claude-1", 23);
      expect(told(await inTurn("claude-2")("look"))).toBe("");
      // The person picked another agent for a turn between.
      await leaves("codex-1", 24);
      expect(told(await inTurn("claude-3")("look"))).toBe(`Since your last call, the document changed outside your calls: version 5, "the files left unbuilt" (the app's agent). ${READ}`);
      expect(s.history).toHaveLength(5);
      await own.close();
    } finally {
      registerDriver(none);
      await other.close();
    }
  });

  it("tells a client that another's build took in the changes it had not built yet, or that a hand edit dropped them, and nothing of those it took back itself", async () => {
    const { other, call: on } = await connect();
    const { other: theirs, call: another } = await connect({ name: "another" });
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    await another("open_document", { id });
    const [{ getSession, withDocument }, { checkpoint }] = await Promise.all([import("../document/session"), import("../commands/workspace")]);
    const s = await getSession(id);
    /** The client edits main.py with its own tools, the app's watcher keeps the edit as a draft, and its next call finds it there. */
    const edits = async (from: string, to: string) => {
      editWs(on.workspace(), "main.py", from, to);
      await withDocument(s, () => checkpoint(s));
      expect(told(await on("look", { views: [] }))).toBe("");
    };
    await edits("size = 20", "size = 21");
    expect(s.draft).toBeDefined();
    await another("build_project", { label: "theirs", views: [] });
    const took = await on("build_project", { views: [] });
    expect(words(took)).toMatch(/^no version was made: nothing changed since version 2, "theirs" — ok/);
    expect(told(took)).toBe(`Since your last call, the document changed outside your calls: version 2, "theirs" (another). ${READ}\nThe changes the workspace held that were not built yet were built with that.`);
    await edits("size = 21", "size = 22");
    expect(s.draft).toBeDefined();
    await edits("size = 22", "size = 21");
    expect(s.draft).toBeUndefined();
    // Dropped by the person's slider, and said so though the app, which counts drops in memory, was started again since.
    await edits("size = 21", "size = 23");
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    delete s.draftDropped;
    expect(told(await on("look", { views: [] }))).toBe(`Since your last call the person changed by hand in the app: size 21 → 25. ${KEEP}. ${READ}\nThe changes the workspace held that were not built yet were dropped: write them again if they are still wanted.`);
    await Promise.all([other.close(), theirs.close()]);
  });

  it("tells a client of files the person added as files they added, which it has nothing to keep of", async () => {
    const { other, call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", TWO);
    await on("build_project", { views: [] });
    const { addFiles } = await import("../commands/draft");
    const { getSession } = await import("../document/session");
    const s = await getSession(id);
    const photo = { name: "image.jpg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) };
    // As the message box sends one, for the agent to look at.
    await addFiles(s, [photo], { unique: true });
    expect(told(await on("look", { views: [] }))).toBe('Since your last call the person added files in the app: version 2, "add assets/image.jpg".');
    await addFiles(s, [photo], { unique: true });
    await byHand(id, [{ op: "set", name: "size", value: 25 }]);
    expect(told(await on("look", { views: [] }))).toBe(`Since your last call the person changed by hand in the app: size 20 → 25. ${KEEP}. ${READ}\nSince your last call the person added files in the app: version 3, "add assets/image-2.jpg".`);
    await other.close();
  });

  it("tells another client, not the app's agent itself, of the changes the agent's turn has not built yet", async () => {
    const [{ actingFor, getSession, withDocument, withSession }, { checkpoint }, { createMcpServer }] = await Promise.all([import("../document/session"), import("../commands/workspace"), import("./server")]);
    const { other, call: agent } = await connect();
    // What a client has been told is kept by its name, so the other client goes by its own.
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const watcher = new Client({ name: "another", version: "0" });
    await watcher.connect(b);
    const elsewhere = caller(watcher);
    const id = text(await agent("open_document", {})).document;
    writeWs(agent.workspace(), "main.py", CUBE);
    await agent("build_project", { views: [] });
    await elsewhere("history", { document: id });
    // The agent edits main.py with its own tools; the app's watcher keeps the edit as its turn's draft.
    const s = await getSession(id);
    writeWs(agent.workspace(), "main.py", `${CUBE}\n# the turn's own edit\n`);
    await actingFor(id, "turn-a", () => withSession(s, () => withDocument(s, () => checkpoint(s)), "turn-a"));
    expect(s.draft?.turn).toBe("turn-a");
    const notes = (r: CallToolResult) => r.content.slice(1).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    const unbuilt = "The workspace holds changes not built yet that were made outside your calls";
    expect(notes(await actingFor(id, "turn-a", () => agent("history")))).not.toContain(unbuilt);
    expect(notes(await elsewhere("history", { document: id }))).toContain(unbuilt);
    await Promise.all([other.close(), watcher.close()]);
  });

  it("a build's report and set_param's carry the printing advice: the client's request is not known here", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    writeWs(on.workspace(), "main.py", py("show(Sphere(size))", "size = 10  # [5:1:20]"));
    const advice = /\nprinting advice:\n {2}- \d+% of the surface overhangs more than 45°/;
    expect(words(await on("build_project", { views: [] }))).toMatch(advice);
    expect(words(await on("set_param", { name: "size", value: 12, views: [] }))).toMatch(advice);
    await other.close();
  });

  it("revert goes back to a version from history and is itself a version", async () => {
    expect(words(await call("revert", { version: 2 }))).toMatch(/^reverted to version 2: version \d+ — ok\nvolume 1000 mm³/);
    const h = versions(await call("history"));
    expect(h.map((v) => v.label)).toEqual(["write program", "edit: size = 20", "set size", "set size", "set size", "set size", "edit: size = 30", "set size", "revert to #3", "revert to #2"]);
  });

  it("a failed render is an error result with no pictures", async () => {
    const r = await editMain(")))\n", "))\n");
    expect(r.isError).toBe(true);
    expect(words(r)).toMatch(/^the build did not build; version \d+ stays the last one that did\nerror: /);
    expect(pictures(r)).toHaveLength(0);
    await editMain("))\n", ")))\n");
  });

  it("a look's pictures are the views asked for, on the plane asked for, for that call", async () => {
    const r = await call("look", { views: ["isometric", "section"], width: 320, section: { axis: "x", offset: 5 } });
    expect(pictures(r)).toHaveLength(1);
    const png = Buffer.from((pictures(r)[0] as { data: string }).data, "base64");
    expect(png.readUInt32BE(20)).toBe(240 + 22);
    expect(words(r)).toMatch(/section: X = 5 mm/);
    // The plane is for that call: the pictures with later edits are cut as before.
    const e = await editMain("size = 10", "size = 12");
    expect(words(e)).not.toMatch(/X = 5 mm/);
  });

  it("a look at a parameter turned, a motion's value, or a region close up makes no version", async () => {
    const before = versions(await call("history")).length;
    const r = await call("look", { views: ["front"], params: { size: 5 } });
    expect(pictures(r)).toHaveLength(1);
    expect(words(r)).toMatch(/^a look at size = 5, not a version — ok\nvolume 125 mm³/);
    const crop = await call("look", { views: ["front"], box: { min: [-1, -1, -1], max: [3, 3, 3] } });
    expect(words(crop)).toMatch(/only what lies in \(-1, -1, -1\)–\(3, 3, 3\)/);
    const nope = await call("look", { params: { nope: 1 } });
    expect(nope.isError).toBe(true);
    expect(words(nope)).toMatch(/no parameter named nope/);
    // A value the program does not offer is refused, not built into its fallback.
    expect(words(await call("look", { params: { size: 60 } }))).toBe("size: 60 is outside its range, 5 to 50");
    // The cube slid along x by a motion.
    const still = sized(12, "size", "[5:1:50]");
    const sliding = py(
      `cube = ${block("size")}\ncube_at = cube.location\n\ndef slide(x):  # [0:100]\n    cube.location = Pos(x, 0, 0) * cube_at\n\nshow(cube)`,
      "size = 12  # [5:1:50]",
    );
    await editMain(still, sliding, undefined, "a motion");
    const moment = await call("look", { motions: { slide: 50 }, views: [] });
    expect(words(moment)).toMatch(/^a look at slide = 50, not a version — ok/);
    expect(words(moment)).toMatch(/from \(50, 0, 0\)/);
    await editMain(sliding, still, undefined, "no motion");
    expect(versions(await call("history"))).toHaveLength(before + 2);
  });

  it("set_title names the document on one line, refuses a name of only spaces, and exports are named after it", async () => {
    expect(text(await call("set_title", { title: " Test\n  cube " }))).toMatchObject({ ok: true, title: "Test cube" });
    const blank = await call("set_title", { title: " \n\t " });
    expect([blank.isError, text(blank).error]).toEqual([true, expect.stringMatching(/^a title needs words/)]);
    // The name it had stays, on the document's one line of the list.
    expect(words(await call("list_documents"))).toMatch(/^\S+ — "Test cube", .*\(this document\)$/m);
    const r = words(await call("export_model", { format: "stl" }));
    expect(r).toMatch(/^stl: http:\/\/app\.test\/api\/session\//);
    // A path would name the server's disk: only the link, whose file is named after the document.
    expect(r).not.toMatch(/file:/);
    // Downloaded as the route answers it; signed links are supported when configured.
    expect((await exported(new URL(/^stl: (\S+)/.exec(r)![1]))).headers.get("content-disposition")).toMatch(/filename="Test cube v\d+\.stl"/);
  });

  it("set_title keeps the name the person gave until they ask for another, which is then theirs", async () => {
    const { getSession, setTitle } = await import("../document/session");
    const { call: on } = await connect();
    const id = text(await on("open_document", {})).document;
    expect(text(await on("set_title", { title: "Cube" }))).toEqual({ ok: true, title: "Cube" });
    await setTitle(await getSession(id), "Desk foot", "person");
    const kept = await on("set_title", { title: "Small cube" });
    expect([kept.isError, text(kept)]).toEqual([true, { ok: false, title: "Desk foot", error: expect.stringMatching(/asked: true/) }]);
    expect(text(await on("set_title", { title: "Table foot", asked: true }))).toEqual({ ok: true, title: "Table foot" });
    expect(text(await on("set_title", { title: "Small cube" }))).toMatchObject({ ok: false, title: "Table foot" });
  });

  it("export_model exports the last good version at a setting, saves nothing, and refuses what the program does not offer", async () => {
    const { other, call: on } = await connect();
    const two = py(
      `left = ${block("size")}\nright = Pos(size * 2, 0, 0) * ${block("size")}\nif side == "left":\n    show(left)\nelif side == "right":\n    show(right)\nelse:\n    show(left + right)`,
      'side = "both"  # [both, left, right]\nsize = 10  # [5:1:50]',
    );
    const id = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", two);
    await on("build_project", { label: "two cubes", views: [] });
    await on("set_title", { title: "Two cubes" });
    // Unbuilt work in the workspace: the export is of the last good version, not of this.
    editWs(on.workspace(), "main.py", `left = ${block("size")}`, "left = Sphere(size)");
    const r = words(await on("export_model", { format: "stl", params: { side: "left", size: 20 } }));
    const link = new URL(/^stl: (\S+)/.exec(r)![1]);
    expect(link.searchParams.get("format")).toBe("stl");
    expect(JSON.parse(link.searchParams.get("params")!)).toEqual({ side: "left", size: 20 });
    const got = await exported(link);
    expect(got.headers.get("content-disposition")).toMatch(/filename="Two cubes v1 side=left, size=20\.stl"/);
    // The left cube alone: twelve triangles of 50 bytes after the 84-byte header.
    expect((await got.arrayBuffer()).byteLength).toBe(84 + 12 * 50);
    // Nothing saved: the same one version, its program, and the workspace as it was left.
    expect(versions(await on("history"))).toHaveLength(1);
    expect(((await other.readResource({ uri: `${brand().id}://document/${id}/program.py` })).contents[0] as { text: string }).text).toBe(two);
    expect(readWs(on.workspace(), "main.py")).toContain("Sphere(size)");
    // Refused in one sentence, before a file or a link is made (which settings are refused is the export route test's).
    const refused = await on("export_model", { format: "stl", params: { side: "middle" } });
    expect(refused.isError).toBe(true);
    expect(words(refused)).toBe('side: "middle" is not one of: both, left, right');
    await other.close();
  });

  it("the program is a resource and the guide a prompt", async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates[0].uriTemplate).toBe(`${brand().id}://document/{id}/program.py`);
    const { resources } = await client.listResources();
    const mine = resources.find((r) => r.name === "Test cube");
    expect(mine).toBeDefined();
    const read = await client.readResource({ uri: mine!.uri });
    expect((read.contents[0] as { text: string }).text).toContain("size = 12");
    const prompt = await client.getPrompt({ name: "modeling-guide" });
    expect((prompt.messages[0].content as { text: string }).text).toContain("revolve(face, Axis.Z)");
    // What a client lists among its own commands (Claude Code's /mcp__<server>__fix): the guide, and the app's Fix, review, /shop and /ams.
    expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(["adversarial-review", "ams", "fix", "modeling-guide", "shop"]);
  });

  it("Fix is a prompt in the app's words, for every problem the checks flag on the document it names, refused when they flag none", async () => {
    const { NOTHING_TO_FIX } = await import("../engine/checks/checks");
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    const fix = async () => ((await other.getPrompt({ name: "fix", arguments: { document } })).messages[0].content as { text: string }).text;
    // Two warnings of the program's own.
    writeWs(on.workspace(), "main.py", py(`echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\nshow(${block(10)})`));
    await on("build_project", { label: "two warnings", views: [] });
    expect(await fix()).toMatch(/^Fix all 2 problems the checks flag on version #1:\n- [^\n]+\n- [^\n]+$/);
    writeWs(on.workspace(), "main.py", cube(10));
    await on("build_project", { label: "one cube", views: [] });
    await expect(fix()).rejects.toThrow(NOTHING_TO_FIX);
    await other.close();
  });

  it("Fix counts an assembly's pieces that sit inside each other, as build_project does, with no page having read the document", async () => {
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    const fix = async () => ((await other.getPrompt({ name: "fix", arguments: { document } })).messages[0].content as { text: string }).text;
    writeWs(on.workspace(), "main.py", py(`base = ${block(20)}\nbase.label = "base"\nlid = Pos(0, 0, 4) * ${block(20)}\nlid.label = "lid"\nshow(base, lid)`));
    expect(words(await on("build_project", { views: [] }))).toMatch(/ — ok, 1 fault\nfaults of pieces:\n {2}- pieces inside each other as the program stands: base and lid share /);
    expect(await fix()).toMatch(/^Fix the problem the checks flag on version #1:\n- pieces inside each other as the program stands: base and lid share /);
    await other.close();
  });

  it("a fault the person marked intended is listed apart in look's, check_params' and check_motion's answers, and Fix sends it not", async () => {
    const { NOTHING_TO_FIX } = await import("../engine/checks/checks");
    const { getSession, markIntended, viewOf } = await import("../document/session");
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    const fix = async () => ((await other.getPrompt({ name: "fix", arguments: { document } })).messages[0].content as { text: string }).text;
    // A slider wired to nothing, and a warning of the program's own.
    writeWs(on.workspace(), "main.py", py(`echo("WARNING: the lid is loose")\nshow(${block(20)})`, "size = 10  # [5:1:20]"));
    expect(words(await on("build_project", { views: [] }))).toMatch(/ — ok, 1 fault\nfaults:\n {2}- echo: "WARNING: the lid is loose"/);
    expect(await fix()).toMatch(/^Fix the problem the checks flag on version #1:\n- [^\n]*the lid is loose/);
    // Each as the person marks it, from the status bar's item.
    const s = await getSession(document);
    const mark = async (kind: string) => {
      const item = (await viewOf(s)).checks.find((i) => i.fault?.kind === kind)!;
      await markIntended(s, { ...item.fault!, said: item.title, at: Date.now() });
    };
    await mark("echo-warning");
    const looked = words(await on("look", { views: [] }));
    expect(looked).toMatch(/^a look at the project as it stands, not a version — ok\n/);
    expect(looked).toMatch(/\nmarked intended, not to repair:\n {2}- echo: "WARNING: the lid is loose" — marked intended by the person\n\(\d+ more lines are as in the last report you were given; build_project gives a whole one\.\)$/);
    await expect(fix()).rejects.toThrow(NOTHING_TO_FIX);
    expect(words(await on("check_params"))).toMatch(/; 1 problem:\n- size is never used/);
    await mark("sweep-dead");
    const checked = await on("check_params");
    expect([checked.isError, words(checked)]).toEqual([false, expect.stringMatching(/; no problems but what is marked intended\.\nmarked intended, not to repair:\n- size: size is never used: [^\n]* — marked intended by the person\nnext: the sliders hold at both ends\.$/)]);
    // An arm that swings through the block it turns beside, its collisions marked intended as the gate takes them apart.
    writeWs(
      on.workspace(),
      "main.py",
      py(`still = ${block(10)}\nstill.label = "still"\narm = Pos(8, 0, 0) * Box(6, 6, 6)\narm.label = "arm"\narm_at = arm.location\n\ndef swing(angle):  # [0:360]\n    arm.location = Rot(0, 0, angle) * arm_at\n\nshow(still, arm)`),
    );
    await on("build_project", { views: [] });
    expect(words(await on("check_motion"))).toMatch(/^swing: \d+ of the 24 positions are wrong\n/);
    await markIntended(s, { kind: "motion-collision", place: "swing", said: "swing: the arm through the block", at: Date.now() });
    const moved = await on("check_motion");
    expect([moved.isError, words(moved)]).toEqual([false, expect.stringMatching(/^swing: 24 positions from 0 to 360, round and round, nothing to repair but what is marked intended\n[\s\S]*\nmarked intended, not to repair:\n- swing: position \d+ of 24 \(swing = [\d.]+\): [^\n]* — marked intended by the person\n/)]);
    await other.close();
  });

  it("the review is a prompt in the app's words, where to look first its argument, its question asked in the reply, refused while nothing is built", async () => {
    const { NOTHING_TO_REVIEW } = await import("../commands/guide");
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    const review = async (focus?: string) => ((await other.getPrompt({ name: "adversarial-review", arguments: { document, ...(focus ? { focus } : {}) } })).messages[0].content as { text: string }).text;
    await expect(review()).rejects.toThrow(NOTHING_TO_REVIEW);
    writeWs(on.workspace(), "main.py", cube(10));
    await on("build_project", { label: "a cube", views: [] });
    const words = await review("the lid fit");
    expect(words).toMatch(/^Review version #1 of the part adversarially: [^\n]+ Look first at: the lid fit\n\n/);
    // A client has no ask_user: the question ends its reply, after the report.
    expect(words).not.toContain("ask_user");
    expect(words.split("\n\n").at(-1)).toMatch(/^End the reply, after the report, with one question to the person: what to do about them, with these choices: Fix them — /);
    expect((await review()).split("\n\n")[0]).not.toContain("Look first at");
    // The latest version does not build: the app offers no review then, and the prompt refuses one.
    writeWs(on.workspace(), "main.py", broken(cube(10)));
    await on("build_project", { label: "broken", views: [] });
    await expect(review("the lid fit")).rejects.toThrow(NOTHING_TO_REVIEW);
    await other.close();
  });

  it("/shop is a prompt in the app's words, for the parts to buy of the document it names, refused when none is without a link", async () => {
    const { shopRequest, NOTHING_TO_SHOP } = await import("../cad/print/bom/shop");
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", py(`for _ in range(2):\n    echo(bom="608 bearing")\nshow(${block(10)})`));
    await on("build_project", { label: "a block on two bearings", views: [] });
    const prompt = await other.getPrompt({ name: "shop", arguments: { document, shop: "a hardware store" } });
    expect((prompt.messages[0].content as { text: string }).text).toBe(shopRequest([{ name: "608 bearing", count: 2 }], "a hardware store"));
    // The person picks the document from theirs as they type its id.
    expect((await other.complete({ ref: { type: "ref/prompt", name: "shop" }, argument: { name: "document", value: document.slice(0, 8) } })).completion.values).toContain(document);
    editWs(on.workspace(), "main.py", 'bom="608 bearing"', 'bom="608 bearing", url="https://shop.example/608"');
    await on("build_project", { label: "linked", views: [] });
    await expect(other.getPrompt({ name: "shop", arguments: { document } })).rejects.toThrow(NOTHING_TO_SHOP);
    await other.close();
  });

  it("/ams is a prompt in the app's words for the part it names, refused while it prints in one filament, and for an id that is no document of the asker's", async () => {
    const { amsRequest, ONE_FILAMENT } = await import("../cad/print/requests");
    const { other, call: on } = await connect();
    const document = text(await on("open_document", {})).document;
    writeWs(on.workspace(), "main.py", py(`body = ${block(10)}\nbody.color = Color("#2f4f4f")\nshow(body)`));
    await on("build_project", { label: "one color", views: [] });
    await expect(other.getPrompt({ name: "ams", arguments: { document } })).rejects.toThrow(ONE_FILAMENT);
    editWs(on.workspace(), "main.py", "show(body)", `cap = Pos(0, 0, 10) * ${block(4)}\ncap.color = Color("#f2c14e")\nshow(body, cap)`);
    await on("build_project", { label: "two colors", views: [] });
    expect(((await other.getPrompt({ name: "ams", arguments: { document } })).messages[0].content as { text: string }).text).toBe(amsRequest());
    await expect(other.getPrompt({ name: "ams", arguments: { document: "no-such-part" } })).rejects.toThrow(/no document has the id no-such-part/);
    await other.close();
  });

  it("list_documents and open_document find the document again, and read_document reads it from another", async () => {
    const listed = words(await call("list_documents", { query: "test CUBE" }));
    const id = await idOf("Test cube");
    const opened = text(await call("open_document", { id }));
    expect(listed).toMatch(/^\S+ — "Test cube", 4 lines, \d+ versions, changed .* \(this document\)\nnext: read_document/);
    expect(opened).toMatchObject({ ok: true, document: id, title: "Test cube", rendered: true, lines: 7 });
    expect(words(await call("read_document", { id }))).toBe("that is this document: read its files directly in the workspace");
    const fresh = text(await call("open_document"));
    expect(fresh.document).not.toBe(id);
    expect(fresh).toMatchObject({ lines: 0, rendered: false, versions: 0 });
    // From the new one, the earlier document's program and files, as they stand.
    const other = words(await call("read_document", { id }));
    expect(other).toMatch(/^main\.py of "Test cube", as it stands:\nfrom build123d import \*\n[^]*\nsize = \d+  # \[5:1:50\]\n/);
    expect(words(await call("read_document", { id, path: "notes/none.md" }))).toMatch(/^"Test cube" has no file notes\/none\.md/);
    // A client that names only the document to read, as every tool's document, reads it.
    expect(words(await call("read_document", { document: id }))).toMatch(/^main\.py of "Test cube", as it stands:\n/);
    const stranger = await connect();
    expect(words(await stranger.call("read_document"))).toBe("name the document to read: document, or id beside the document you work in\nnext: list_documents shows them.");
    await stranger.other.close();
  });
  it("counts an assembly's pieces pulled apart, a lid resting on its body", async () => {
    const r = words(
      await writeMain(
        py(
          `assert lid_h > 1, "lid too thin"\nbody = ${block(20)}\nbody.label = "body"\nbody.color = Color("red")\nlid = Pos(0, 0, 20) * ${block(20, 20, "lid_h")}\nlid.label = "lid"\nlid.color = Color("blue")\n\ndef exploded():\n    lid.location = Pos(0, 0, 30) * lid.location\n\nshow(body, lid)`,
          "lid_h = 4",
        ),
        [],
      ),
    );
    // Two bodies, two pieces pulled apart; the assert builds nothing, so it is not a piece; the colors are the pieces' own, no fault.
    expect(r).toMatch(/\n2 bodies \(8000, 1600 mm³\) · 2 pieces pulled apart: body, lid · colors #ff0000, #0000ff · /);
    expect(r).not.toMatch(/\nfaults:/);
  }, 30000);

  it("shows an assembly put together, pulled apart where look asks, and keeps a thin piece's wall out of the report", async () => {
    // A 0.4 mm lid is a thin wall: print advice, for the printable check at the end of a turn, not a fault.
    const r = await writeMain(
      py(`body = ${block(20)}\nbody.label = "body"\nlid = Pos(0, 0, 20) * ${block(20, 20, 0.4)}\nlid.label = "lid"\n\ndef exploded():\n    lid.location = Pos(0, 0, 30) * lid.location\n\nshow(body, lid)`),
      ["front"],
    );
    // A thin wall is print advice, not a fault of the geometry: it is not in the report.
    expect(words(r)).not.toMatch(/faults of pieces/);
    // The build's picture is the part as it stands, as a look without apart shows it; apart pulls the lid off.
    const seen = (c: CallToolResult) => (pictures(c)[0] as { data: string }).data;
    const together = await call("look", { views: ["front"] });
    const apart = await call("look", { views: ["front"], apart: true });
    expect(words(r)).not.toMatch(/by the system/);
    expect(seen(r)).toBe(seen(together));
    expect(words(apart)).toMatch(/pulled apart by the system for the pictures, the program as you wrote it/);
    expect(seen(apart)).not.toBe(seen(together));
    // A single part is shown as it is, and has nothing to pull apart.
    const plain = await writeMain(CUBE, ["front"]);
    expect(words(plain)).not.toMatch(/faults of pieces|pulled apart/);
    expect(words(await call("look", { views: ["front"], apart: true }))).toMatch(/nothing pulled apart: the part is not an assembly of pieces/);
  }, 30000);
  it("answers a library lookup as text alone, from the libraries it documents", async () => {
    const r = await call("library_docs", { query: "flux capacitor" });
    // Structured content beside the text is what some clients show instead of it.
    expect(r.structuredContent).toBeUndefined();
    expect(words(r)).toMatch(/Nothing in build123d or bd_warehouse matches "flux capacitor"/);
    // An MCP client searches the web with its own tools; the server lends it none.
    expect(words(r)).not.toMatch(/A web search/);
    await call("open_document", {});
    expect(words(await call("library_docs", { query: "Cylinder" }))).toMatch(/Cylinder/);
  });

  it("builds multi-file projects edited directly in the workspace returned by open_document", async () => {
    await call("open_document", {});
    writeWs(call.workspace(), "parts/peg.py", "from build123d import *\n\ndef peg():\n    return Cylinder(2, 10)\n");
    // Nothing is a version until it is built.
    expect(versions(await call("history"))).toEqual([]);
    writeWs(call.workspace(), "main.py", `${HEAD}from parts.peg import peg\n\nshow(peg())\n`);
    expect(words(await call("build_project", { label: "peg", views: [] }))).toMatch(/^built version 1 — ok\n.*\n1 body/);
    expect(versions(await call("history")).map((v) => v.label)).toEqual(["peg"]);
    rmSync(join(call.workspace(), "parts/peg.py"));
    const gone = await call("build_project", { views: [] });
    expect(gone.isError).toBe(true);
    expect(words(gone)).toMatch(/ModuleNotFoundError: No module named 'parts(\.peg)?'/);
  }, 60_000);

  it("inspect_file returns a picture in the project as an image, or an area of it pictured closer, and only from inside it", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const ws = text(await call("open_document", {})).workspace as string;
    writeFileSync(join(ws, "ref.png"), Buffer.from(png, "base64"));
    const r = await call("inspect_file", { path: "ref.png" });
    expect(pictures(r)).toHaveLength(1);
    expect((pictures(r)[0] as { mimeType: string }).mimeType).toBe("image/png");
    for (const path of ["./ref.png", join(ws, "ref.png")]) expect([path, pictures(await call("inspect_file", { path }))]).toEqual([path, pictures(r)]);
    expect((await call("inspect_file", { path: "../../x.png" })).isError).toBe(true);
    // A screenshot of a sheet, 1600 × 900: a corner enlarged up to 4x; a half clamped to PICTURE width.
    const { jpegOf, pixelsOf } = await import("../engine/build/standin.testing");
    writeFileSync(join(ws, "sheet.jpg"), await jpegOf(new Uint8Array(1600 * 900 * 4).fill(255), 1600, 900, 80));
    const size = async (c: { data?: unknown }) => {
      const { width, height } = await pixelsOf(new Uint8Array(Buffer.from(c.data as string, "base64")), "image/jpeg");
      return [width, height];
    };
    const corner = await call("inspect_file", { path: "sheet.jpg", region: [0.9, 0, 1, 0.1] });
    expect(await Promise.all(corner.content.map(async (c) => (c.type === "text" ? c.text : [(c as { mimeType: string }).mimeType, await size(c as { data?: unknown })])))).toEqual([
      "sheet.jpg (1600 × 900 px), from 90% to 100% across and 0% to 10% down, 160 × 90 px of it pictured at 4.00 px a pixel, 640 × 360 px",
      ["image/jpeg", [640, 360]],
    ]);
    const half = await call("inspect_file", { path: "sheet.jpg", region: [0, 0, 1, 0.5] });
    expect([words(half), await size(pictures(half)[0] as { data?: unknown })]).toEqual(["sheet.jpg (1600 × 900 px), from 0% to 100% across and 0% to 50% down, 1600 × 450 px of it pictured at 0.98 px a pixel, 1568 × 441 px", [1568, 441]]);
    writeFileSync(join(ws, "anim.gif"), Buffer.from("GIF89a"));
    const refused = await Promise.all([
      call("inspect_file", { path: "anim.gif", region: [0, 0, 1, 1] }),
      call("inspect_file", { path: "sheet.jpg", region: [0.5, 0, 0.2, 1] }),
      call("inspect_file", { path: "main.py", region: [0, 0, 1, 1] }),
    ]);
    expect(refused.map((x) => [!!x.isError, words(x)])).toEqual([
      [true, expect.stringContaining("anim.gif is no PNG, JPEG or PDF: region is an area of one")],
      [true, expect.stringContaining("sheet.jpg: a region is [left, top, right, bottom], fractions of the picture from its top left, each from 0 to 1, left before right and top before bottom, not [0.5, 0, 0.2, 1]")],
      [true, expect.stringContaining("main.py is no PNG, JPEG or PDF: region is an area of one")],
    ]);
  });

  it("inspect_file directs regular files to native workspace tools", async () => {
    const ws = text(await call("open_document", {})).workspace as string;
    writeFileSync(join(ws, "data.bin"), Buffer.from([0, 255, 0, 255]));
    expect(words(await call("inspect_file", { path: "data.bin" }))).toContain("native file tools");
  });

  it("inspect_file reads a PDF in the project a few pages at a time and pictures a region of a page closer", async () => {
    const ws = text(await call("open_document", {})).workspace as string;
    mkdirSync(join(ws, "assets"), { recursive: true });
    writeFileSync(join(ws, "assets/drawing.pdf"), pdfOf([1, 2, 3, 4, 5].map((n) => `Sheet ${n}: 71.85 mm`)));
    const size = (c: { data?: unknown }) => [16, 20].map((at) => Buffer.from(c.data as string, "base64").readUInt32BE(at));
    const first = await call("inspect_file", { path: "assets/drawing.pdf" });
    expect(first.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text)).toEqual([
      expect.stringMatching(/^assets\/drawing\.pdf: a PDF of [\d.]+ k?B, 5 pages\. Pages 1 to 4, each its text and a picture of it\. Page 5: inspect_file with pages "5-8"\.$/),
      ...[1, 2, 3, 4].map((n) => `page ${n} (612 × 396 pt, pictured at 2.6 px a point):\nSheet ${n}: 71.85 mm`),
    ]);
    expect(first.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "image", "text", "image", "text", "image"]);
    expect(pictures(first).map(size)).toEqual(Array(4).fill([1568, 1015]));
    const next = await call("inspect_file", { path: "assets/drawing.pdf", pages: "5" });
    expect([words(next), (next.content[1] as { text: string }).text, pictures(next).length]).toEqual([expect.stringMatching(/Page 5, each its text and a picture of it\.$/), "page 5 (612 × 396 pt, pictured at 2.6 px a point):\nSheet 5: 71.85 mm", 1]);
    expect(words(await call("inspect_file", { path: "assets/drawing.pdf", pages: "7" }))).toMatch(/: a PDF of [\d.]+ k?B, of which nothing is read: it has 5 pages, so none from page 7\.$/);
    const quarter = await call("inspect_file", { path: "assets/drawing.pdf", pages: "2", region: [0, 0, 0.5, 0.5] });
    expect(quarter.content.map((c) => (c.type === "text" ? c.text : size(c as { data?: unknown })))).toEqual([
      expect.stringMatching(/^assets\/drawing\.pdf: a PDF of [\d.]+ k?B, 5 pages\. An area of page 2, its text and a picture of it\.$/),
      "page 2 (612 × 396 pt), from 0% to 50% across and 0% to 50% down, pictured at 5.1 px a point (369 dpi), 1568 × 1015 px:\nSheet 2: 71.85 mm",
      [1568, 1015],
    ]);
    const corner = await call("inspect_file", { path: "assets/drawing.pdf", pages: "2", region: [0.9, 0.9, 1, 1] });
    expect([(corner.content[1] as { text: string }).text, size(pictures(corner)[0])]).toEqual(["page 2 (612 × 396 pt), from 90% to 100% across and 90% to 100% down, pictured at 12.0 px a point (864 dpi), 734 × 475 px:\nno text; what it says is drawn, in its picture", [734, 475]]);
    expect(words(await call("inspect_file", { path: "assets/drawing.pdf", region: [0.5, 0, 0.2, 1] }))).toMatch(/of which nothing is read: a region is \[left, top, right, bottom\], fractions of the page from its top left, each from 0 to 1, left before right and top before bottom, not \[0\.5, 0, 0\.2, 1\]\.$/);
  });

  it("measure opens a measuring sheet at the app's address, reads back its answers, and replaces one not done, keeping what the person filled in", async () => {
    const id = text(await call("open_document", {})).document;
    expect((await call("measure", {})).isError).toBe(true);
    const steps = [
      { id: "rim-depth", title: "Across the rim", how: "Close the big jaws across the rim, front to back.", tool: "outside", readings: 3 },
      { id: "top", kind: "photo", title: "From above", how: "Inside up, the phone flat above it." },
    ];
    expect((await call("measure", { title: "Original bottom", steps: [steps[0], steps[0]] })).isError).toBe(true);
    const opened = words(await call("measure", { title: "Original bottom", steps }));
    expect(opened).toContain(`Measuring sheet 1, "Original bottom", is open with 2 steps: http://app.test/measure/${id}`);
    expect(opened).toContain("measure with no steps gives the answers");
    const { getSession } = await import("../document/session");
    const { setSheet, sheetOf } = await import("../cad/measure/measurements");
    const s = await getSession(id);
    expect(sheetOf(s)).toMatchObject({ n: 1, door: "mcp", steps: [{ kind: "number" }, { kind: "photo" }] });
    await setSheet(s, { ...sheetOf(s)!, answers: { "rim-depth": { at: 1, values: [136.6, 136.7, 136.6] } } });
    const progress = words(await call("measure", {}));
    expect(progress).toContain("1 of 2 steps answered so far");
    expect(progress).toContain("- rim-depth (Across the rim): 136.6, 136.7, 136.6 mm");
    expect(progress).toContain(`the person is still measuring at http://app.test/measure/${id}`);
    const { getBlob, putBlob } = await import("../store/blobs");
    const { photoBlob } = await import("../cad/measure/measurements");
    const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await putBlob(photoBlob(id, { n: 1 }, "top"), PHOTO);
    await setSheet(s, { ...sheetOf(s)!, answers: { "rim-depth": { at: 1, values: [136.6, 136.7, 136.6], again: true }, top: { at: 2, photo: true } } });
    // Sent again with a step asking fewer readings: the answers stay, as many readings as it asks, the photo with them; "show me again" is answered by the new sheet.
    // The third reading it no longer holds keeps sheet 1 in the project as it stood.
    const again = words(await call("measure", { title: "Original bottom, again", steps: [{ ...steps[0], readings: 2, how: "Close the big jaws across the rim, at the front." }, steps[1]] }));
    expect(again).toContain(
      `Measuring sheet 2, "Original bottom, again", is open with 2 steps: http://app.test/measure/${id}?sheet=2 It replaces sheet 1, "Original bottom", which was not done, and keeps the person's answers to rim-depth, top. Sheet 1 is kept in measurements.json as it stood, marked replaced, its photos under measurements/. rim-depth keeps the first 2 of its 3 readings.`,
    );
    expect(sheetOf(s)?.answers).toEqual({ "rim-depth": { at: 1, values: [136.6, 136.7] }, top: { at: 2, photo: true } });
    expect(Buffer.from((await getBlob(photoBlob(id, { n: 2 }, "top")))!).equals(Buffer.from(PHOTO))).toBe(true);
    expect(await getBlob(photoBlob(id, { n: 1 }, "top"))).toBeNull();
    // A sheet that asks none of them keeps none, and the agent is told what they were and where they are kept.
    const other = words(await call("measure", { title: "Lid", steps: [{ id: "lid", title: "Lid height", how: "Close the big jaws on the lid." }] }));
    expect(other).toContain('It replaces sheet 2, "Original bottom, again", which was not done. Sheet 2 is kept in measurements.json as it stood, marked replaced, its photos under measurements/.');
    expect(other).toContain("Sheet 2's answers to the steps this one does not ask:\n- rim-depth (Across the rim): 136.6, 136.7 mm\n- top (From above): photo taken");
    expect(sheetOf(s)?.answers).toEqual({});
    expect(await getBlob(photoBlob(id, { n: 2 }, "top"))).toBeNull();
    // Nothing the person entered is gone: both replaced sheets are in the project, readings and photos, on a document with no version yet in its draft.
    const { filesOf } = await import("../store/project");
    const files = await filesOf(s.draft?.filesId);
    const kept = JSON.parse(new TextDecoder().decode(files.get("measurements.json"))).sheets;
    expect(kept).toMatchObject([
      { sheet: 1, replaced_by: 2, steps: [{ id: "rim-depth", values: [136.6, 136.7, 136.6], again: true }, { id: "top", photo: "measurements/1-top.jpg" }] },
      { sheet: 2, replaced_by: 3, steps: [{ id: "rim-depth", values: [136.6, 136.7] }, { id: "top", photo: "measurements/2-top.jpg" }] },
    ]);
    for (const n of [1, 2]) expect(Buffer.from(files.get(`measurements/${n}-top.jpg`)!).equals(Buffer.from(PHOTO))).toBe(true);
  });

  it("measure's dry run shows each step's line on the built part without giving the person a sheet", async () => {
    const id = text(await call("open_document", {})).document;
    const on = { id: "width", title: "Across the cube", how: "Close the big jaws across it.", tool: "outside", on: { from: [0, 0, 20], to: [20, 0, 20] } };
    expect(words(await call("measure", { title: "Cube", steps: [on], dry_run: true }))).toContain("Nothing is built yet");
    await writeMain(CUBE, []);
    const dry = await call("measure", { title: "Cube", steps: [on, { id: "top", kind: "photo", title: "From above", how: "Flat above it." }], dry_run: true });
    expect(words(dry)).toContain("A dry run: the person has not been given the sheet. The picture shows step 1 (width), as the person will see them: a line on the part in red");
    expect(pictures(dry)).toHaveLength(1);
    const { getSession } = await import("../document/session");
    const { sheetOf } = await import("../cad/measure/measurements");
    expect(sheetOf(await getSession(id))).toBeUndefined();
  });

  it("measure marks a photo an earlier sheet took, and refuses one the project does not hold", async () => {
    const id = text(await call("open_document", {})).document;
    await writeMain(CUBE, []);
    const { getSession } = await import("../document/session");
    const { putBlob } = await import("../store/blobs");
    const { photoBlob } = await import("../cad/measure/measurements");
    const { finishSheet, setSheet, sheetOf } = await import("../cad/measure/measurements");
    const { jpegOf } = await import("../engine/build/standin.testing");
    // Sheet 1 asks for a photo; the person takes it and presses Done.
    await call("measure", { title: "Photos", steps: [{ id: "top", kind: "photo", title: "From above", how: "Flat above it." }] });
    const s = await getSession(id);
    await putBlob(photoBlob(id, sheetOf(s)!, "top"), await jpegOf(new Uint8Array(64 * 48 * 4).fill(90), 64, 48, 90));
    await setSheet(s, { ...sheetOf(s)!, answers: { top: { at: 1, photo: true } } });
    expect(await finishSheet(s)).toMatchObject({ saved: "version" });

    const mark = { id: "rim", title: "Across the rim", how: "Close the big jaws where the line is.", tool: "outside", photo: "measurements/1-top.jpg", marks: [{ at: [0.2, 0.5], to: [0.8, 0.5], label: "1" }] };
    const dry = await call("measure", { title: "Rim", steps: [mark], dry_run: true });
    expect(words(dry)).toContain("step 1 (rim), as the person will see them");
    expect(words(dry)).toContain("a grid of tenths numbered 1 to 9");
    expect(pictures(dry)).toHaveLength(1);
    const wrong = await call("measure", { title: "Rim", steps: [{ ...mark, photo: "measurements/9-nothing.jpg" }] });
    expect(wrong.isError).toBe(true);
    expect(words(wrong)).toContain("measurements/9-nothing.jpg is not a JPEG in the project");
  });

  it("measure({ dismiss: true }) closes an open sheet, reports it dismissed, and lets a later sheet start cleanly", async () => {
    const id = text(await call("open_document", {})).document;
    expect((await call("measure", { dismiss: true })).isError).toBe(true);
    await call("measure", { title: "Original bottom", steps: [{ id: "rim", title: "Across the rim", how: "Close the big jaws across the rim." }] });
    expect((await call("measure", { dismiss: true, steps: [{ id: "rim", title: "Across the rim", how: "Close the big jaws." }] })).isError).toBe(true);
    const closed = await call("measure", { dismiss: true });
    expect(closed.isError).toBeFalsy();
    expect(words(closed)).toContain('Measuring sheet 1, "Original bottom", dismissed.');
    expect(words(closed)).toContain("carry on without the measuring sheet");
    // Reading back after dismissal reports dismissed; opening a new sheet numbers it 2 and does not mark sheet 1 replaced.
    const status = words(await call("measure", {}));
    expect(status).toContain('Measuring sheet 1, "Original bottom": dismissed.');
    const next = words(await call("measure", { title: "Retry", steps: [{ id: "width", title: "Width", how: "Measure the width." }] }));
    expect(next).toContain(`/measure/${id}?sheet=2`);
    expect(next).not.toContain("replaces sheet 1");
  });

  // Route a synthetic public hostname to the loopback fixture server so guardedFetch still enforces its loopback block.
  it("brings a STEP file from an address, imports it as it is, and compares a rebuild with it", async () => {
    const id = text(await call("open_document", {})).document;
    const step = join(import.meta.dirname, "..", "engine", "fixtures", "bracket.step");
    const served = createServer((_req, res) => res.end(readFileSync(step)));
    await new Promise<void>((up) => served.listen(0, "127.0.0.1", up));
    const port = (served.address() as AddressInfo).port;
    const address = `http://fixture.test:${port}/bracket.step`;
    const outside = await import("@platform/shared/outside.ts");
    const realGuardedFetch = outside.guardedFetch;
    const routed = vi.spyOn(outside, "guardedFetch").mockImplementation((input, init) =>
      realGuardedFetch(input, init, {
        lookup: async (host) => (host === "fixture.test" ? [{ address: "93.184.216.34" }] : []),
        fetch: (url, opts) => fetch(String(url).replace(`://fixture.test:${port}`, `://127.0.0.1:${port}`), opts),
      }),
    );
    onTestFinished(() => {
      routed.mockRestore();
      served.close();
    });
    expect(words(await call("add_file", { path: "assets/bracket.step", from: address }))).toMatch(/^assets\/bracket\.step: \d+ kB from .*bracket\.step, in the project; build_project makes it part of a version\.\nnext: import_model reads it/);
    const imported = await call("import_model", { path: "assets/bracket.step" });
    expect(imported.isError).toBeFalsy();
    expect(words(imported)).toMatch(/^assets\/bracket\.step: STEP, one body, in millimeters/);
    expect(words(imported)).toContain('For build123d: assets/bracket_step.py — `from assets.bracket_step import *`, then `show_object(bracket_step())` places the model as it is. Written into the workspace; build_project makes it part of a version.');
    expect(words(imported)).toMatch(/- 4 × Ø3\.4 along z, z 0 to 5/);
    expect(pictures(imported)).toHaveLength(1);
    // As it is, the part is the model.
    expect((await writeMain("from build123d import *\nfrom ocp_vscode import show_object\nfrom assets.bracket_step import *\n\nshow_object(bracket_step())\n", [])).isError).toBe(false);
    const same = await call("compare_model", { path: "assets/bracket.step" });
    expect(words(same)).toMatch(/^The part matches assets\/bracket\.step within 0\.05 mm\./);
    expect(pictures(same)).toHaveLength(1);
    // Over HTTP a path names the server's disk: refused, with the upload that works instead.
    const { other, call: on } = await connect();
    await on("open_document", { id });
    const refused = await on("add_file", { path: "assets/x.step", from: step });
    expect(refused.isError).toBe(true);
    expect(words(refused)).toContain(`curl -F "file=@<file>" -F dir=assets http://app.test/api/session/${id}/files`);
    await other.close();
    expect(words(await call("add_file", { path: "../x.step", from: address }))).toMatch(/not plainly inside the project/);
    expect(words(await call("import_model", { path: "assets/case.f3d" }))).toMatch(/Fusion design/);
  });

  it("keeps the document a call is on in memory while the call runs, however many others are read meanwhile", async () => {
    const id = text(await call("open_document", {})).document;
    const { getSession, loadedSession } = await import("../document/session");
    const s = await getSession(id);
    let asked!: () => void;
    const fetching = new Promise<void>((done) => (asked = done));
    let answer!: () => void;
    const answered = new Promise<void>((done) => (answer = done));
    const served = createServer((_req, res) => {
      asked();
      void answered.then(() => res.end("a note"));
    });
    await new Promise<void>((up) => served.listen(0, "127.0.0.1", up));
    const port = (served.address() as AddressInfo).port;
    const outside = await import("@platform/shared/outside.ts");
    const realGuardedFetch = outside.guardedFetch;
    const routed = vi.spyOn(outside, "guardedFetch").mockImplementation((input, init) =>
      realGuardedFetch(input, init, {
        lookup: async (host) => (host === "fixture.test" ? [{ address: "93.184.216.34" }] : []),
        fetch: (url, opts) => fetch(String(url).replace(`://fixture.test:${port}`, `://127.0.0.1:${port}`), opts),
      }),
    );
    onTestFinished(() => {
      routed.mockRestore();
      served.close();
    });
    const adding = call("add_file", { path: "assets/note.txt", from: `http://fixture.test:${port}/note.txt` });
    // The call fetches its file outside the document's queue while more documents are read than this process keeps idle.
    await fetching;
    for (let i = 0; i < 64; i++) await getSession(`${id}-other-${i}`);
    answer();
    expect(words(await adding)).toMatch(/^assets\/note\.txt: 1 kB from /);
    expect(loadedSession(id)).toBe(s);
  });

  it("look supports hardware: true alone and with apart/section/params, and degrades cleanly when no bought parts exist", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    const hwCode = py(
      `body = ${block(20, 20, 10)}\nbody.label = "body"\nscrew = Pos(10, 10, 10) * Cylinder(3, screw_h, align=(Align.CENTER, Align.CENTER, Align.MIN))\nscrew.label = "screw"\nscrew.color = Color("#ff0000")\nscrew.bought = True\nshow(Compound(children=[body, screw], label="box"))`,
      "screw_h = 12  # [6:2:20]",
    );
    writeWs(on.workspace(), "main.py", hwCode);
    await on("build_project", { views: [] });
    const dataOf = (r: CallToolResult) => (pictures(r)[0] as { data: string }).data;
    const printedOnly = await on("look", { views: ["front"] });
    const withHw = await on("look", { views: ["front"], hardware: true });
    expect(words(withHw)).toContain("with bought hardware drawn");
    expect(dataOf(withHw)).not.toBe(dataOf(printedOnly));
    const apartHw = await on("look", { views: ["front"], hardware: true, apart: true });
    expect(words(apartHw)).toContain("with bought hardware drawn");
    expect(words(apartHw)).toContain("pulled apart by the system");
    expect(dataOf(apartHw)).not.toBe(dataOf(withHw));
    const paramHw = await on("look", { views: ["front", "section"], hardware: true, params: { screw_h: 20 }, section: { axis: "y", offset: 10 } });
    expect(words(paramHw)).toContain("with bought hardware drawn");
    expect(words(paramHw)).toContain("section: Y = 10 mm");
    expect(pictures(paramHw)).toHaveLength(1);
    // On a part with no bought hardware, hardware: true still renders the printed part cleanly.
    writeWs(on.workspace(), "main.py", CUBE);
    await on("build_project", { views: [] });
    const noHw = await on("look", { views: ["front"], hardware: true });
    expect([noHw.isError, pictures(noHw).length, words(noHw)]).toEqual([false, 1, expect.stringContaining("no bought hardware to draw")]);
    await other.close();
  }, 60_000);

  it("look pictures only its eye's view where it is given one, finds a group's pieces by the group's name, and maps the fit of the pieces it shows", async () => {
    const { other, call: on } = await connect();
    await on("open_document", {});
    // A screw in a hole 0.2 mm wider than it, and above it a lid of two pieces, the nearest 5 mm off.
    writeWs(
      on.workspace(),
      "main.py",
      py(`base = ${block(40, 40, 10)} - Pos(10, 10, 0) * Cylinder(3.2, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
top = Pos(0, 0, 20) * ${block(40, 40, 4)}
top.label = "top"
knob = Pos(30, 30, 24) * Cylinder(5, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
knob.label = "knob"
screw = Pos(10, 10, 0) * Cylinder(3, 15, align=(Align.CENTER, Align.CENTER, Align.MIN))
screw.label = "screw"
screw.bought = True
show(Compound(children=[base, Compound(children=[top, knob], label="lid"), screw], label="box"))`),
    );
    expect(words(await on("build_project", { views: [] }))).toMatch(/^built version 1 — ok/);
    const shows = (r: CallToolResult) => [pictures(r).length, /^\(pictures: (.*)\.\)$/m.exec(words(r))?.[1]];
    const eye = { at: [90, -90, 70], target: [20, 20, 10] };
    expect(shows(await on("look", { eye }))).toEqual([1, "as drawn"]);
    expect(shows(await on("look", { eye, views: [] }))).toEqual([1, "as drawn"]);
    expect(shows(await on("look", { eye, views: ["top"] }))).toEqual([1, "as drawn, top, tiled 2 across, each named under it"]);
    expect(shows(await on("look", { views: [] }))).toEqual([0, undefined]);
    // A group's name picks out its pieces, as a piece's own name picks out the piece.
    expect(shows(await on("look", { views: ["front"], pieces: ["lid"] }))).toEqual([1, "front; isolated pieces: lid/top, lid/knob"]);
    expect(shows(await on("look", { views: ["front"], pieces: ["knob"] }))).toEqual([1, "front; isolated pieces: lid/knob"]);
    const whole = await on("look", { views: ["top"], fit_map: true });
    const lid = await on("look", { views: ["top"], fit_map: true, pieces: ["lid"] });
    expect(Number(/^base is ([\d.]+) mm from screw at \(/m.exec(words(whole))?.[1])).toBeCloseTo(0.2, 1);
    expect(words(lid)).toMatch(/^fit map of lid\/top, lid\/knob against bought hardware: nothing within 0\.5 mm; the nearest, lid\/top is 5 mm from screw at \(.*, 20\)$/m);
    expect(shows(lid)[1]).toMatch(/^top; fit map of lid\/top, lid\/knob against bought hardware/);
    expect(words(await on("look", { fit_map: true, pieces: ["lid/none"] }))).toMatch(/^no piece named lid\/none; available pieces: base, lid\/top, lid\/knob$/m);
    await other.close();
  }, 60_000);

  it("rejects unknown properties on MCP tool calls with strict schemas and notifies opts.answered for build_project", async () => {
    const { createMcpServer } = await import("./server");
    const cards: Array<{ words: string; ok: boolean }> = [];
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/", answered: (w, card) => cards.push({ words: w, ok: card.ok }) }).connect(a);
    const strictClient = new Client({ name: "test", version: "0" });
    await strictClient.connect(b);
    const on = caller(strictClient);
    await on("open_document", {});
    writeWs(on.workspace(), "main.py", CUBE);
    const clean = await on("build_project", { views: [] });
    expect(clean.isError).toBe(false);
    expect(cards.at(-1)).toMatchObject({ ok: true, words: expect.stringMatching(/^built version 1 — ok/) });
    writeWs(on.workspace(), "main.py", broken(CUBE));
    const failed = await on("build_project", { views: [] });
    expect(failed.isError).toBe(true);
    expect(cards.at(-1)).toMatchObject({ ok: false, words: expect.stringMatching(/^the build did not build/) });
    // Unknown parameters on any MCP tool are rejected instead of silently stripped.
    const badLook = await on("look", { views: ["front"], bogusOption: true });
    expect(badLook.isError).toBe(true);
    expect(words(badLook)).toMatch(/unrecognized|bogusOption/i);
    const badBuild = await on("build_project", { views: [], extraFlag: 1 });
    expect(badBuild.isError).toBe(true);
    expect(words(badBuild)).toMatch(/unrecognized|extraFlag/i);
    const badGuide = await on("read_guide", { topic: "core", nope: 1 });
    expect(badGuide.isError).toBe(true);
    expect(words(badGuide)).toMatch(/unrecognized|nope/i);
    const badTitle = await on("set_title", { title: "Cube", nope: 1 });
    expect(badTitle.isError).toBe(true);
    expect(words(badTitle)).toMatch(/unrecognized|nope/i);
    await strictClient.close();
  }, 60_000);
});

describe("the tools of a coding agent's turn", () => {
  it("switched off are not listed, wherever they are registered, and a call to one is refused; the rest are there", async () => {
    const { createMcpServer } = await import("./server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    // A command's tool and one registered on its own.
    await createMcpServer({ appUrl: "http://app.test/", off: ["list_documents", "read_guide"] }).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["open_document", "read_document", "look"]));
    for (const off of ["list_documents", "read_guide"]) expect(names).not.toContain(off);
    await expect(client.callTool({ name: "list_documents", arguments: {} })).rejects.toThrow(/list_documents disabled/);
    await client.close();
  });

  it("for the app's own agent, mark only the core tools to load at once and act on the bound document where a call names none", async () => {
    const { createMcpServer } = await import("./server");
    const { newDocument } = await import("../document/session");
    const { openWorkspace } = await import("../commands/draft");
    const s = await newDocument(`inapp-${Date.now()}`);
    writeFileSync(join(await openWorkspace(s), "main.py"), CUBE, "utf8");
    const words = (r: CallToolResult) => (r.content[0] as { text: string }).text;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/", inApp: true, docId: s.id, toolMeta: { "anthropic/alwaysLoad": true } }).connect(a);
    const client = new Client({ name: "inapp-test", version: "0" });
    await client.connect(b);
    const { tools } = await client.listTools();
    for (const t of tools) expect([t.name, t.inputSchema.required ?? []]).toEqual([t.name, expect.not.arrayContaining(["document"])]);
    // The rest wait behind the agent's tool search, each found by its own name.
    const eager = tools.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true).map((t) => t.name).sort();
    expect(eager).toEqual(["build_project", "inspect_file", "library_docs", "look", "read_guide", "set_param"]);
    const built = (await client.callTool({ name: "build_project", arguments: { views: [] } })) as CallToolResult;
    expect([built.isError, words(built)]).toEqual([false, expect.stringMatching(/^built version 1 — ok/)]);
    // Rebuilding when a valid version is already on screen must read the workspace only once (not in both versionOnScreen and buildHeld).
    writeFileSync(join(await openWorkspace(s), "main.py"), sized(25, "size", "[5:1:50]"), "utf8");
    const files = await import("../store/files");
    const capture = vi.spyOn(files, "captureDir");
    try {
      const rebuilt = (await client.callTool({ name: "build_project", arguments: { views: [] } })) as CallToolResult;
      expect([rebuilt.isError, words(rebuilt)]).toEqual([false, expect.stringMatching(/^built version 2 — ok/)]);
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      capture.mockRestore();
    }
    const topic = (await client.callTool({ name: "read_guide", arguments: { topic: "motion" } })) as CallToolResult;
    expect([topic.isError, words(topic)]).toEqual([undefined, expect.stringContaining("check_motion")]);
    await client.close();
  });
});
