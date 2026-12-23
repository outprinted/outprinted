import { describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { getSession, listDocuments, mutateCode, viewOf } from "../document/session";
import { cannotRender } from "../engine/build/runner";
import { installed } from "../testing/restart";
import { createMcpServer } from "../mcp/server";
import { handleApi } from "../routes/api/router";
import { cube } from "./build123d/programs.testing";
import type { Drawing } from "./drawings";
import type { CadView } from "./shared";
import { message as stageMessage } from "./stage";

await installed();

/**
 * The drawings on a part from both sides: the person's edits through CAD's
 * route, called as the server calls it (the core's src/routes/api/router.ts),
 * kept on the document and said in its view; what the app's agent is told
 * of them with a message (the kind's `message`), and an agent outside the
 * app as what the person points at; and a model's own, drawn and read with
 * the commands over the MCP server the app mounts.
 */
const drawings = (id: string, edit?: unknown) =>
  edit === undefined
    ? handleApi(new Request(`http://app.test/api/session/${id}/drawings`))
    : handleApi(new Request(`http://app.test/api/session/${id}/drawings`, { method: "POST", body: JSON.stringify(edit) }));

const stroke = (id: string, from: number[], to: number[]) => ({ id, points: [from, [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, (from[2] + to[2]) / 2 + 2], to], color: "#22c55e", width: 4 });
/** The person's drawing `drawing`, of a stroke across the top of a 20 mm cube, begun from the front. */
const handle = (drawing: string, id = "s1") => ({ op: "draw", drawing, eye: { from: [10, -60, 30], to: [10, 10, 10], up: [0, 0, 1] }, version: 1, strokes: [stroke(id, [2, 10, 20], [18, 10, 20])] });

async function client() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  return { c, call, words: (r: CallToolResult) => r.content.flatMap((x) => (x.type === "text" ? [x.text] : [])).join("\n"), images: (r: CallToolResult) => r.content.filter((x) => x.type === "image").length };
}

describe("the drawings route", () => {
  it("keeps the person's edits on the document and in its view, and refuses what is not an edit in a sentence", async () => {
    const s = await getSession(`drawn-${Date.now()}`);
    const bad = await drawings(s.id, { op: "draw", drawing: "d1", strokes: [{ id: "s1", points: [], color: "#22c55e", width: 4 }] });
    expect([bad.status, (await bad.json()).error]).toEqual([400, "that is not an edit of the drawings: strokes.0.points: Too small: expected array to have >=1 items"]);
    const drawn = await drawings(s.id, handle("d1"));
    expect(drawn.status).toBe(200);
    const kept: Drawing[] = (await drawn.json()).drawings;
    expect(kept.map((d) => [d.id, d.by, d.name])).toEqual([["d1", "person", "Drawing 1"]]);
    expect((await (await drawings(s.id)).json()).drawings).toEqual(kept);
    expect(((await viewOf(s)) as CadView).drawings).toEqual(kept);
    // Erased to nothing, the document keeps none.
    await drawings(s.id, { op: "erase", ids: ["d1"] });
    expect(((await viewOf(s)) as CadView).drawings).toBeUndefined();
  });

  it("keeps both of two edits sent at once", async () => {
    const s = await getSession(`drawn-both-${Date.now()}`);
    const answers = await Promise.all([drawings(s.id, handle("d1")), drawings(s.id, handle("d2", "s2"))]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(((await viewOf(s)) as CadView).drawings?.map((d) => d.id).sort()).toEqual(["d1", "d2"]);
  });
});

describe("what a model is told of the person's drawings", () => {
  it("comes with a message where they changed since it was last told, and is a line while they are unchanged", async () => {
    const s = await getSession(`drawn-told-${Date.now()}`);
    const told = async () => (await stageMessage(s, {})) ?? [];
    expect(await told()).toEqual([]);
    await drawings(s.id, { ...handle("d1"), version: 0 });
    const first = await told();
    // No picture comes with the message: read_drawings is where the model sees them.
    expect(first[0]).toMatch(/^The person drew a 3D sketch before building a part\. Positions are world coordinates in mm, Z up \(the floor grid is z = 0\); read_drawings gives each stroke's points, to build along, and a multi-view picture of the sketch\./);
    expect(first.slice(1)).toEqual(['"Drawing 1" (id d1), drawn by the person before any build: 1 stroke', expect.stringMatching(/^ {2}stroke 1 \(id s1\): green a line 16\.\d mm long from \(2, 10, 20\) to \(18, 10, 20\)/)]);
    expect(await told()).toEqual(["Still drawn, as you were last told: the person's 1 drawing; read_drawings gives them again."]);
    // A document with only a standalone sketch is still listed so the person can return to it.
    expect((await listDocuments()).some((d) => d.id === s.id)).toBe(true);
    await drawings(s.id, { op: "show", drawing: "d1", hidden: true });
    expect(await told()).toEqual(["The person's drawings, which you were told of, are gone: erased or hidden."]);
    expect(await told()).toEqual([]);
  });

  it("reaches an agent outside the app as what the person points at, the next call told once, with a rendered sketch sheet even before a build", async () => {
    const { c, call, words, images } = await client();
    const s = await getSession(`drawn-pointed-${Date.now()}`);
    // A tool's first call on a document is where what it knows of it starts.
    await call("history", { document: s.id });
    await drawings(s.id, { ...handle("d1"), version: 0 });
    expect(words(await call("history", { document: s.id }))).toContain("The person is pointing at the part in the app: 1 drawing (1 stroke) drawn. pointed shows what and where.");
    expect(words(await call("history", { document: s.id }))).not.toContain("pointing at");
    const got = await call("pointed", { document: s.id });
    expect(words(got)).toMatch(/^The person drew a 3D sketch before building a part[^\n]*\n"Drawing 1" \(id d1\), drawn by the person before any build/);
    expect(images(got)).toBe(1);
    const read = await call("read_drawings", { document: s.id });
    expect(words(read)).toContain("Each stroke's points, in order, mm");
    expect(images(read)).toBe(1);
    // A model's own note is no news of the person's, and still renders on the grid without a build.
    const note = await call("draw_on_part", { labels: [{ at: [10, 10, 25], text: "here?" }], document: s.id });
    expect(images(note)).toBe(1);
    expect(words(await call("history", { document: s.id }))).not.toContain("pointing at");
    // Single-point ink on an unbuilt document also renders a valid multi-view sheet (no zero-radius / NaN camera).
    const dotDoc = await getSession(`drawn-dot-${Date.now()}`);
    await drawings(dotDoc.id, { op: "draw", drawing: "d-dot", version: 0, strokes: [{ id: "dot1", points: [[5, 5, 0]], color: "#22c55e", width: 4 }] });
    const dotRead = await call("read_drawings", { document: dotDoc.id });
    expect(images(dotRead)).toBe(1);
    await c.close();
  });
});

describe.skipIf(!!cannotRender())("a model's drawings on the part", () => {
  it("reports on-part wording once a part is built", async () => {
    const s = await getSession(`drawn-on-part-${Date.now()}`);
    await mutateCode(s, () => cube(20), "cube");
    await drawings(s.id, handle("d1"));
    const first = (await stageMessage(s, {})) ?? [];
    expect(first[0]).toMatch(/^The person drew on the part in 3D\. Positions are .*read_drawings gives each stroke's points, to build along, and a picture of them\./);
    expect(await stageMessage(s, {})).toEqual(["Still on the part, as you were last told: the person's 1 drawing; read_drawings gives them again."]);
  }, 60_000);
  it("draw_on_part makes circles, arrows and labels into ink on the part, shown to the model; read_drawings gives every point and the picture", async () => {
    const { c, call, words, images } = await client();
    const s = await getSession(`drawn-model-${Date.now()}`);
    await mutateCode(s, () => cube(20), "cube");
    const drew = await call("draw_on_part", { name: "Thin wall", color: "blue", circles: [{ center: [10, 10, 20], radius: 5 }], arrows: [{ from: [-10, 10, 25], to: [0, 10, 20] }], labels: [{ at: [10, 10, 26], text: "1.2 mm: too thin" }], document: s.id });
    expect(drew.isError).toBeFalsy();
    expect(words(drew)).toMatch(/^"Thin wall" \(id \w+\), drawn by a model on version 1: 2 strokes and 1 label\n {2}stroke \w+: blue a loop 31\.\d mm long round \(5, 5, 20\)–\(15, 15, 20\)\n {2}stroke \w+: blue an arrow/);
    expect(images(drew)).toBe(1);
    const [note] = ((await viewOf(s)) as CadView).drawings!;
    const [ring, arrow] = note.strokes;
    expect([note.by, ring.closed, ring.points.length, arrow.arrow, arrow.points, note.labels.map((l) => [l.text, l.color])]).toEqual(["agent", true, 48, true, [[-10, 10, 25], [0, 10, 20]], [["1.2 mm: too thin", "#3b82f6"]]]);
    expect(ring.points.every((p) => Math.abs(Math.hypot(p[0] - 10, p[1] - 10) - 5) < 1e-9 && p[2] === 20)).toBe(true);

    const read = await call("read_drawings", { document: s.id });
    expect(words(read)).toContain(`Each stroke's points, in order, mm`);
    expect(words(read)).toMatch(new RegExp(` {2}stroke ${arrow.id}: \\[-10, 10, 25\\], \\[0, 10, 20\\]`));
    expect(images(read)).toBe(1);
    await c.close();
  }, 60_000);

  it("a model may not erase the person's drawings, only its own", async () => {
    const { c, call, words } = await client();
    const s = await getSession(`drawn-erase-${Date.now()}`);
    await mutateCode(s, () => cube(20), "cube");
    await drawings(s.id, handle("d1"));
    await call("draw_on_part", { arrows: [{ from: [0, 0, 30], to: [10, 10, 20] }], document: s.id });
    const refused = await call("draw_on_part", { erase: ["s1"], document: s.id });
    expect([refused.isError, words(refused)]).toEqual([true, expect.stringMatching(/^"Drawing 1" \(id d1\) is the person's drawing: a model changes only its own/)]);
    expect(words(await call("draw_on_part", { erase: "mine", document: s.id }))).toMatch(/^Erased every note of yours\./);
    expect(((await viewOf(s)) as CadView).drawings?.map((d) => d.id)).toEqual(["d1"]);
    await c.close();
  }, 60_000);
});
