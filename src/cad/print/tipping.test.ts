import { describe, expect, it } from "vitest";
import { concatMeshes } from "../mesh/triangles.testing";
import { box } from "../mesh/mesh.testing";
import { block, py } from "../build123d/programs.testing";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import { faultOf } from "../../engine/checks/intended";
import { runChecks } from "../../engine/checks/verify";
import { installed } from "../../testing/restart";
import { getSession, mutateCode } from "../../document/session";
import { allCommands } from "../../commands/table";
import type { Doc } from "../../commands/commands";
import { printPlan, tipsOf } from "./file";
import { PRINTABLE, printable } from "./printable";
import { printInput, printJob } from "./jobs.testing";
import type { AskedSettings } from "./settings";
import { cannotSlice } from "./slice";

await installed();

/** What the print plan says of a piece that may tip over, standing as it is drawn, rounded to a tenth of a mm; none where it stands firm. */
async function tipping(mesh: ReturnType<typeof box>, settings: AskedSettings = {}) {
  const plan = await printJob("printPlanOf", printInput([{ name: "piece", mesh }], { settings }));
  if (!plan || "refused" in plan) throw new Error("no plan");
  const tip = plan.plates[0].tips[0];
  return tip && Object.fromEntries(Object.entries(tip).map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 10) / 10 : v]));
}

/** A 4 mm square post 30 mm tall with a 20 mm square slab on top held out to one side: its weight past its foot. */
const leaning = () => concatMeshes([box([0, 0, 0], [4, 4, 30]), box([4, -8, 26], [24, 12, 30])]);

describe("a piece that may tip over as it prints", () => {
  it("is a 10 × 10 × 150 mm post standing on end, and not the same post lying down", async () => {
    expect(await tipping(box([0, 0, 0], [10, 10, 150]))).toEqual({ name: "piece", height: 150, base: 10 });
    expect(await tipping(box([0, 0, 0], [150, 10, 10]))).toBeUndefined();
    // Ten times as tall as its base is wide, and no more, it stands.
    expect(await tipping(box([0, 0, 0], [10, 10, 100]))).toBeUndefined();
    // A brim is the fix.
    expect(await tipping(box([0, 0, 0], [10, 10, 150]), { brim: true })).toBeUndefined();
    expect(await tipping(box([0, 0, 0], [10, 10, 150]), { changed: { brim_type: "outer_only" } })).toBeUndefined();
  });

  it("is one whose center of mass stands past the edge of what it stands on, held there only by supports", async () => {
    // 480 mm³ of post over x 0 to 4 and 1600 of slab over 4 to 24: the weight at x 11.2, 7.2 mm past the post's edge.
    expect(await tipping(leaning())).toEqual({ name: "piece", height: 30, base: 4, past: 7.2 });
    expect(await tipping(leaning(), { supports: true })).toBeUndefined();
    expect(await tipping(leaning(), { changed: { enable_support: "1" } })).toBeUndefined();
    // Where its weight is over its foot, it stands, whatever hangs out.
    expect(await tipping(concatMeshes([box([0, 0, 0], [20, 20, 4]), box([8, 8, 4], [12, 12, 30]), box([-10, 8, 26], [30, 12, 30])]))).toBeUndefined();
  });

  it("is held by a brim or supports of its own, and not by the whole print's where it is set to none", async () => {
    const own = (changed: Record<string, string>, print: AskedSettings = {}): AskedSettings => ({ ...print, overrides: { piece: { changed } } });
    expect(await tipping(box([0, 0, 0], [10, 10, 150]), own({ brim_type: "outer_only" }))).toBeUndefined();
    expect(await tipping(box([0, 0, 0], [10, 10, 150]), own({ brim_type: "no_brim" }, { brim: true }))).toMatchObject({ height: 150, base: 10 });
    expect(await tipping(leaning(), own({ enable_support: "1" }))).toBeUndefined();
    expect(await tipping(leaning(), own({ enable_support: "0" }, { supports: true }))).toMatchObject({ past: 7.2 });
  });
});

describe.skipIf(cannotRender())("a built part that may tip over", () => {
  const built = async (code: string) => {
    const { report, build } = await buildPart({ code });
    return { id: "tipping", code, title: "Stand", history: [], report, shown: build };
  };

  it("fails the print check where its weight stands past its foot, and is warned of where it is tall on a narrow base", async () => {
    const stand = await built(py(`show(${block(12, 12, 140)})`));
    expect(tipsOf(await printPlan(stand))).toEqual([{ said: "Stand may tip over as it prints: its base is 12 mm wide and it is 140 mm tall — add a brim or widen the base", piece: "stand" }]);
    expect((await runChecks(stand, new Set(["printable"])))[0].diagnostics.map((d) => d.code)).not.toContain("tips-over");

    const lean = await built(py(`show(${block(4, 4, 30)} + Pos(4, -8, 26) * ${block(20, 20, 4)})`));
    const [said] = tipsOf(await printPlan(lean));
    expect(said).toEqual({ said: "Stand tips over as it prints: its weight stands 7.2 mm past the edge of what it stands on, 4 mm across at its narrowest — widen the base under it, or lay it another way down", piece: "stand", falls: true });
    const [check] = await runChecks(lean, new Set(["printable"]));
    expect([check.state, check.diagnostics.find((d) => d.code === "tips-over")?.message]).toEqual(["failed", said.said]);
  }, 120_000);

  it("is listed in the status bar once its plates are made ahead, the one that tips as the fault the check fails on", async () => {
    const listed = async (s: Awaited<ReturnType<typeof built>>) => (await PRINTABLE.items!(s)).filter((i) => i.id.startsWith("print-tips"));
    const ahead = async (s: Awaited<ReturnType<typeof built>>) => {
      let told = 0;
      await PRINTABLE.prepare!(s, () => true, () => told++);
      return told;
    };
    const stand = await built(py(`show(${block(12, 12, 150)})`));
    // Reading the status bar starts nothing.
    expect(await listed(stand)).toEqual([]);
    expect(await ahead(stand)).toBe(1);
    const may = "Stand may tip over as it prints: its base is 12 mm wide and it is 150 mm tall — add a brim or widen the base";
    expect(await listed(stand)).toEqual([{ id: "print-tips:0", level: "warn", title: "Stand may tip over as it prints", detail: "Its base is 12 mm wide and it is 150 mm tall — add a brim or widen the base.", fault: { kind: "may-tip", place: may } }]);

    const lean = await built(py(`show(${block(4, 4, 32)} + Pos(4, -8, 28) * ${block(20, 20, 4)})`));
    expect(await ahead(lean)).toBe(1);
    const [item] = await listed(lean);
    const [check] = await runChecks(lean, new Set(["printable"]));
    expect([item.level, item.title]).toEqual(["error", "Stand tips over as it prints"]);
    // One mark of it, Intended in the status bar, holds the check too.
    expect(item.fault).toEqual(faultOf(check.diagnostics.find((d) => d.code === "tips-over")!));

    const firm = await built(py(`show(${block(40, 40, 10)})`));
    expect(await ahead(firm)).toBe(0);
    expect(await listed(firm)).toEqual([]);
  }, 120_000);
});

describe.skipIf(cannotRender() || cannotSlice())("the check of one plate, before it is sent to the printer", () => {
  it("fails on what stands on that plate, and says nothing of another's", async () => {
    const code = py(`lean = ${block(4, 4, 30)} + Pos(4, -8, 26) * ${block(20, 20, 4)}\nlean.label = "lean"\nfoot = Pos(60, 0, 0) * ${block(20, 20, 5)}\nfoot.label = "foot"\nshow(lean, foot)`, "# [Print]\nplate_foot = 2\n# [Hidden]");
    const { report, build } = await buildPart({ code });
    const s = { id: "one-plate", code, title: "Stand", history: [], report, shown: build };
    const checked = async (plate?: number) => {
      const { state, diagnostics } = await printable(s, plate);
      return { state, tips: diagnostics.filter((d) => d.code === "tips-over").map((d) => d.message.split(":")[0]) };
    };
    expect(await checked(2)).toEqual({ state: "passed", tips: [] });
    expect(await checked(1)).toEqual({ state: "failed", tips: ["lean tips over as it prints"] });
    expect(await checked()).toEqual({ state: "failed", tips: ["lean tips over as it prints"] });
  }, 60_000);
});

describe.skipIf(cannotRender() || cannotSlice())("check_print, of a tall stand on a narrow base", () => {
  it("passes it, and warns that it may tip over, with the setting that holds it down", async () => {
    const s = await getSession(`check-print-tipping-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(12, 12, 140)})`), "write program");
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    const { lines } = await allCommands().check_print.run(doc, {});
    expect(lines[0]).toMatch(/^printable: watertight/);
    expect(lines).toContainEqual(expect.stringMatching(/^warning: .* may tip over as it prints: its base is 12 mm wide and it is 140 mm tall — add a brim or widen the base: brim = True in the Print group, or a base as wide as a tenth of its height$/));
  }, 240_000);
});
