import { describe, expect, it } from "vitest";
import { getBlob, putBlob } from "../../store/blobs";
import { getSession, mutateCode } from "../../document/session";
import { block, py } from "../build123d/programs.testing";
import { photoBlob } from "./measurements";
import type { Sheet } from "./types";
import { answerFit, carryOver, dismissSheet, finishSheet, newSheetNumber, setSheet, sheetOf as held, stepPicture, unconfirmedOn } from "./measurements";
import { filesOf } from "../../store/project";

/**
 * Done writes a measuring sheet into the project: as a version of its own
 * when the document has one, into the unbuilt draft when it has none yet, and
 * not at all while a step is unanswered.
 */
let n = 0;
const doc = () => `sheet-${Date.now()}-${n++}`;
const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);

function sheetOf(n: number, answered: boolean): Sheet {
  return {
    n,
    title: "Original bottom",
    steps: [
      { id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across it.", tool: "outside" },
      { id: "top", kind: "photo", title: "From above", how: "Inside up." },
    ],
    answers: answered ? { "rim-depth": { at: 1, values: [136.62] }, top: { at: 1, photo: true } } : { "rim-depth": { at: 1, values: [136.62] } },
    at: 0,
    door: "mcp",
  };
}

/** A 10 mm cube, the part the sheet measures for. */
const CUBE = py(`show(${block(10)})`);

describe("a measuring sheet's Done", () => {
  it("adds measurements.json and the photos as a version of their own, the program untouched", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const sheet = sheetOf(await newSheetNumber(s), true);
    expect(sheet.n).toBe(1);
    await setSheet(s, sheet);
    await putBlob(photoBlob(s.id, sheet, "top"), PHOTO);

    const r = await finishSheet(s);
    expect(r).toMatchObject({ saved: "version", photos: [{ step: "top", path: "measurements/1-top.jpg" }] });
    expect(s.history.map((v) => v.label)).toEqual(["write program", "measurements: Original bottom"]);
    expect(s.code).toBe(CUBE);
    const files = await filesOf(s.filesId);
    const saved = JSON.parse(text(files.get("measurements.json"))!);
    expect(saved.sheets[0].steps.map((x: { id: string; values?: number[] }) => [x.id, x.values])).toEqual([["rim-depth", [136.62]], ["top", undefined]]);
    expect(Buffer.from(files.get("measurements/1-top.jpg")!).equals(Buffer.from(PHOTO))).toBe(true);
    expect(held(s)?.done).toBeGreaterThan(0);
    // The photo is in the project now, not waiting in the blob store.
    expect(await getBlob(photoBlob(s.id, sheet, "top"))).toBeNull();
    expect(await newSheetNumber(s)).toBe(2);
    expect(await finishSheet(s)).toEqual({ refused: "this sheet is done already" });
  }, 60_000);

  it("pressed twice at once makes one version, the second told it is done already", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const sheet = sheetOf(await newSheetNumber(s), true);
    await setSheet(s, sheet);
    await putBlob(photoBlob(s.id, sheet, "top"), PHOTO);
    const both = await Promise.all([finishSheet(s), finishSheet(s)]);
    expect(both).toEqual(expect.arrayContaining([expect.objectContaining({ saved: "version" }), { refused: "this sheet is done already" }]));
    expect(s.history.map((v) => v.label)).toEqual(["write program", "measurements: Original bottom"]);
  }, 60_000);

  it("keeps them in the draft on a document with no version yet, for its first build to carry", async () => {
    const s = await getSession(doc());
    await setSheet(s, sheetOf(1, true));
    await putBlob(photoBlob(s.id, held(s)!, "top"), PHOTO);
    expect(await finishSheet(s)).toMatchObject({ saved: "draft" });
    expect(s.history).toHaveLength(0);
    const files = await filesOf(s.draft?.filesId);
    expect(files.has("measurements.json")).toBe(true);
    expect(files.has("measurements/1-top.jpg")).toBe(true);
    // The next sheet counts from the draft's file.
    expect(await newSheetNumber(s)).toBe(2);
  }, 60_000);

  it("draws a step's line on the built part for the page, and nothing for a step without one", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const sheet = sheetOf(1, false);
    await setSheet(s, { ...sheet, steps: [{ ...sheet.steps[0], on: { from: [0, 0, 10], to: [10, 0, 10] } }, sheet.steps[1]] });
    const png = await stepPicture(s, "rim-depth");
    expect(png?.type).toBe("image/png");
    expect(Buffer.from(png!.body.subarray(1, 4)).toString("ascii")).toBe("PNG");
    expect(await stepPicture(s, "top")).toBeNull();
    expect(await stepPicture(s, "../../etc")).toBeNull();
  });

  it("sends a chat turn's sheet on at Done, its answers in words and its photos as JPEGs, on the turn's model and effort, and an MCP client's it only saves", async () => {
    const [{ registerAnswersSender }, { wireAgent }, { done }] = await Promise.all([import("../../document/driver"), import("../../agent/server"), import("./routes")]);
    const asked: unknown[] = [];
    // Stub out the agent answer sender (`src/agent/routes.ts sendAnswers`).
    registerAnswersSender(async ({ message, model, effort, request }) => (asked.push({ text: message.text, files: message.files.map((f) => f.mediaType), model, effort, body: await request.json() }), { sent: true }));
    try {
      const finish = async (id: string) => (await done.POST({ request: new Request(`http://app.test/api/session/${id}/sheet/done`, { method: "POST", body: JSON.stringify({ sheet: 1, endpoint: { baseURL: "http://model.test", apiKey: "k" } }) }), params: { id }, open: () => getSession(id) })).json();
      const chat = await getSession(doc());
      expect((await mutateCode(chat, () => CUBE, "write program")).ok).toBe(true);
      await setSheet(chat, { ...sheetOf(1, true), door: "app", model: "test/model", effort: "high" });
      await putBlob(photoBlob(chat.id, held(chat)!, "top"), PHOTO);
      expect(await finish(chat.id)).toEqual({ ok: true, saved: "version", sent: true });
      expect(asked).toEqual([{ text: expect.stringContaining("The photos are attached in this order: top."), files: ["image/jpeg"], model: "test/model", effort: "high", body: { sheet: 1, endpoint: { baseURL: "http://model.test", apiKey: "k" } } }]);
      const mcp = await getSession(doc());
      expect((await mutateCode(mcp, () => CUBE, "write program")).ok).toBe(true);
      await setSheet(mcp, sheetOf(1, true));
      expect(await finish(mcp.id)).toEqual({ ok: true, saved: "version" });
      expect(asked).toHaveLength(1);
    } finally {
      wireAgent();
    }
  }, 60_000);

  it("numbers a sheet that replaces an open one after it, and a page left on the one replaced neither answers into the new one nor finishes it", async () => {
    const { sheet: answers, done } = await import("./routes");
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    await setSheet(s, sheetOf(await newSheetNumber(s), false));
    // Given again before it was done, asking the same steps, and answered on its own page.
    const next = await newSheetNumber(s);
    expect(next).toBe(2);
    await setSheet(s, sheetOf(next, true));
    await putBlob(photoBlob(s.id, held(s)!, "top"), PHOTO);
    const call = (path: string, body: object) => ({ request: new Request(`http://app.test/api/session/${s.id}${path}`, { method: "POST", body: JSON.stringify(body) }), params: { id: s.id }, open: () => getSession(s.id) });
    const old = await answers.POST(call("/sheet", { sheet: 1, step: "rim-depth", values: [99] }));
    expect([old.status, await old.json()]).toEqual([409, { error: "This is sheet 1, which sheet 2 has replaced: reload the page to answer that one." }]);
    expect((await done.POST(call("/sheet/done", { sheet: 1 }))).status).toBe(409);
    expect(held(s)).toMatchObject({ n: 2, answers: { "rim-depth": { values: [136.62] } } });
    expect(held(s)?.done).toBeUndefined();
    expect(await (await done.POST(call("/sheet/done", { sheet: 2 }))).json()).toEqual({ ok: true, saved: "version" });
  }, 60_000);

  it("keeps a sheet it replaces in the project, as it stood and marked replaced, where the new one holds less of it, and writes nothing where it holds it all", async () => {
    const whole = await getSession(doc());
    expect((await mutateCode(whole, () => CUBE, "write program")).ok).toBe(true);
    await setSheet(whole, sheetOf(1, true));
    await putBlob(photoBlob(whole.id, { n: 1 }, "top"), PHOTO);
    expect(await carryOver(whole, held(whole)!, 2, held(whole)!.steps)).toMatchObject({ recorded: false, kept: ["rim-depth", "top"] });
    expect(whole.history.map((v) => v.label)).toEqual(["write program"]);
    expect(Buffer.from((await getBlob(photoBlob(whole.id, { n: 2 }, "top")))!).equals(Buffer.from(PHOTO))).toBe(true);

    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const open = sheetOf(1, true);
    await setSheet(s, open);
    await putBlob(photoBlob(s.id, open, "top"), PHOTO);
    // The new sheet asks only the rim: the photo step's answer is kept in the project, with the photo.
    expect(await carryOver(s, open, 2, [open.steps[0]])).toMatchObject({ recorded: true, kept: ["rim-depth"], left: ["- top (From above): photo taken"] });
    expect(s.history.map((v) => v.label)).toEqual(["write program", "measurements: Original bottom, replaced by sheet 2"]);
    const files = await filesOf(s.filesId);
    const [kept] = JSON.parse(text(files.get("measurements.json"))!).sheets;
    expect(kept).toMatchObject({ sheet: 1, replaced_by: 2, steps: [{ id: "rim-depth", values: [136.62] }, { id: "top", photo: "measurements/1-top.jpg" }] });
    expect(Buffer.from(files.get("measurements/1-top.jpg")!).equals(Buffer.from(PHOTO))).toBe(true);
    expect(await getBlob(photoBlob(s.id, open, "top"))).toBeNull();
  }, 60_000);

  it("keeps a size marked not sure in doubt in the status bar, the build's report and the fit route, once Done has put it on file", async () => {
    const [{ PRINTABLE }, { reported }, { fit }] = await Promise.all([import("../print/printable"), import("../../engine/output/report"), import("./routes")]);
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const sheet = sheetOf(1, true);
    await setSheet(s, { ...sheet, answers: { ...sheet.answers, "rim-depth": { at: 1, values: [136.62], unsure: true } } });
    await putBlob(photoBlob(s.id, held(s)!, "top"), PHOTO);
    expect(await finishSheet(s)).toMatchObject({ saved: "version" });

    expect((await PRINTABLE.items!(s)).filter((x) => x.id === "fit-untested")).toEqual([
      { id: "fit-untested", level: "info", title: "Fit not tested: Across the rim", detail: 'Marked not sure on the measuring sheet: Across the rim, 136.62 mm (sheet 1). A print of it answered "It fits" on the Print tab confirms it.' },
    ]);
    expect((await reported(s, s.report!, undefined, new Set())).report.unconfirmed).toMatch(/^not confirmed by a print: rim-depth \(Across the rim\): 136.62 mm, with the caliper's outside jaws, sheet 1, marked not sure/);
    const said = await (await fit.GET({ request: new Request(`http://app.test/api/session/${s.id}/fit`), params: { id: s.id }, open: () => getSession(s.id) })).json();
    expect(said).toMatchObject({ unconfirmed: [{ step: "rim-depth", sheet: 1, values: [136.62], unsure: true }], sizes: 1, last: null });

    // Too tight keeps the doubt and words the request; It fits, for the version printed, clears it, each a version of its own.
    const answer = async (body: object) => {
      const res = await fit.POST({ request: new Request(`http://app.test/api/session/${s.id}/fit`, { method: "POST", body: JSON.stringify(body) }), params: { id: s.id }, open: () => getSession(s.id) });
      return [res.status, await res.json()];
    };
    expect(await answer({ answer: "maybe" })).toEqual([400, { error: "answer is one of fits, loose, tight" }]);
    expect(await answer({ answer: "tight" })).toEqual([200, { ok: true, saved: "version", request: expect.stringMatching(/^I printed version 2 of this part, and it is too tight\.\n.*\n- rim-depth \(Across the rim\): 136.62 mm/) }]);
    expect(await unconfirmedOn(s)).toHaveLength(1);
    expect(await answer({ answer: "fits" })).toEqual([200, { ok: true, saved: "version" }]);
    expect(s.history.map((v) => v.label).slice(-2)).toEqual(["printed v2: too tight", "printed v3: it fits"]);
    expect(await unconfirmedOn(s)).toEqual([]);
    expect((await PRINTABLE.items!(s)).some((x) => x.id === "fit-untested")).toBe(false);
    expect((await reported(s, s.report!, undefined, new Set())).report.unconfirmed).toBeUndefined();
  }, 60_000);

  it("keeps no answer to Did it fit? where nothing is built", async () => {
    const s = await getSession(doc());
    expect(await answerFit(s, "fits")).toEqual({ refused: "nothing is built yet, so nothing was printed" });
  });

  it("waits for every step", async () => {
    const s = await getSession(doc());
    await setSheet(s, sheetOf(1, false));
    expect(await finishSheet(s)).toEqual({ refused: "answer every step first: top" });
    expect(held(s)?.done).toBeUndefined();
  });

  it("dismisses an open sheet without writing measurements.json, drops pending photos, refuses later answers/Done, and advances the next sheet number", async () => {
    const { sheet: answers, done } = await import("./routes");
    const s = await getSession(doc());
    expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
    const open = sheetOf(await newSheetNumber(s), true);
    await setSheet(s, open);
    await putBlob(photoBlob(s.id, open, "top"), PHOTO);

    // Wrong sheet number on DELETE is refused; matching sheet number dismisses cleanly.
    const del = (query = "") => answers.DELETE({ request: new Request(`http://app.test/api/session/${s.id}/sheet${query}`, { method: "DELETE" }), params: { id: s.id }, open: () => getSession(s.id) });
    expect((await del("?n=99")).status).toBe(409);
    expect((await del("?n=abc")).status).toBe(409);
    const ok = await del("?n=1");
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);

    expect(held(s)?.dismissed).toBeGreaterThan(0);
    expect(held(s)?.done).toBeUndefined();
    expect(s.history.map((v) => v.label)).toEqual(["write program"]);
    expect((await filesOf(s.filesId)).has("measurements.json")).toBe(false);
    expect(await getBlob(photoBlob(s.id, open, "top"))).toBeNull();
    expect(await newSheetNumber(s)).toBe(2);

    // Further answers, Done, and repeat dismiss are all refused.
    const post = await answers.POST({ request: new Request(`http://app.test/api/session/${s.id}/sheet`, { method: "POST", body: JSON.stringify({ sheet: 1, step: "rim-depth", values: [10] }) }), params: { id: s.id }, open: () => getSession(s.id) });
    expect([post.status, await post.json()]).toEqual([409, { error: "this sheet was dismissed" }]);
    const fin = await done.POST({ request: new Request(`http://app.test/api/session/${s.id}/sheet/done`, { method: "POST", body: JSON.stringify({ sheet: 1 }) }), params: { id: s.id }, open: () => getSession(s.id) });
    expect([fin.status, await fin.json()]).toEqual([409, { error: "this sheet was dismissed" }]);
    expect(await dismissSheet(s)).toEqual({ refused: "this sheet was already dismissed" });
  }, 60_000);
});
