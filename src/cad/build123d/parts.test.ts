import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { buildPart } from "../kind.testing";
import { partsOf } from "./parts";
import { madeOf } from "./poses";
import { block, py } from "./programs.testing";

await installed();

describe("partsOf", () => {
  it("merges one_piece solids into one printed entry and groups repeated names", () => {
    const parts = partsOf({
      pieces: [0, 0, 1, 2, 2, 3, 4, 5],
      bought: 3,
      names: ["lid", "lid", "planet", "planet", "planet", "screw_1", "screw_2", "magnet"],
      boughtNames: ["M3 × 12 SHCS", "M3 × 12 SHCS", "Disc magnet 5 × 3 mm"],
    });
    expect(parts).toEqual([
      { id: "printed:lid", name: "lid", kind: "printed", count: 1, bodies: [0, 1], solidNames: ["lid"] },
      { id: "printed:planet", name: "planet", kind: "printed", count: 2, bodies: [2, 3, 4], solidNames: ["planet"] },
      { id: "bought:M3 × 12 SHCS", name: "M3 × 12 SHCS", kind: "bought", count: 2, bodies: [5, 6], solidNames: ["screw_1", "screw_2"] },
      { id: "bought:Disc magnet 5 × 3 mm", name: "Disc magnet 5 × 3 mm", kind: "bought", count: 1, bodies: [7], solidNames: ["magnet"] },
    ]);
  });

  it("groups multi-solid bought leaves into a single bought entry with count 1", () => {
    const parts = partsOf({
      pieces: [0, 1, 1],
      bought: 2,
      names: ["case", "pcb_chips", "pcb_chips"],
      boughtNames: ["PCB chips", "PCB chips"],
    });
    expect(parts).toEqual([
      { id: "printed:case", name: "case", kind: "printed", count: 1, bodies: [0], solidNames: ["case"] },
      { id: "bought:PCB chips", name: "PCB chips", kind: "bought", count: 1, bodies: [1, 2], solidNames: ["pcb_chips"] },
    ]);
  });

  it("gives each part of a group bought as one the group's name in the BOM, and those bought one by one their own", () => {
    const parts = partsOf({
      pieces: [0, 1, 2, 3, 4],
      bought: 4,
      names: ["case", "phone/body", "phone/screen", "fasteners/1/4-20 screw", "knob"],
      boughtNames: ["body", "screen", "1/4-20 screw", "knob"],
      marked: [{ name: "phone", have: true }, { name: "1/4-20 screw" }, { name: "knob" }],
    });
    expect(parts.map((p) => [p.name, p.group, p.purchase])).toEqual([
      ["case", undefined, undefined],
      ["body", "phone", "phone"],
      ["screen", "phone", "phone"],
      ["1/4-20 screw", "fasteners", undefined],
      ["knob", undefined, undefined],
    ]);
  });

  it("uses fallback names when a cached build lacks MADE names", () => {
    const parts = partsOf({ pieces: [0, 1], bought: 0 }, ["base", "cap"]);
    expect(parts.map((p) => [p.id, p.bodies])).toEqual([
      ["printed:base", [0]],
      ["printed:cap", [1]],
    ]);
  });

  it("returns empty for missing or empty builds", () => {
    expect(partsOf(undefined)).toEqual([]);
    expect(partsOf({ pieces: [], bought: 0 })).toEqual([]);
  });

  it.skipIf(!!cannotRender())("matches BOM count 1 for a multi-solid bought part in a real build", { timeout: 60_000 }, async () => {
    const code = py(`case = ${block(30, 20, 10)}
case.label = "case"
pcb_chips = Pos(2, 2, 10) * ${block(4, 4, 1)} + Pos(14, 2, 10) * ${block(4, 4, 1)}
pcb_chips.label = "PCB chips"
pcb_chips.bought = True
speaker = hardware(Compound(children=[Pos(8, 10, 12) * Cylinder(4, 4), Pos(8, 10, 15) * Cylinder(2, 2)]), "Speaker")
show(Compound(children=[case, pcb_chips, speaker], label="assembly"))`);
    const { report, build } = await buildPart({ code });
    expect(report.ok, report.error).toBe(true);
    const bom = build!.read.bought as Array<{ name: string; count: number }>;
    const tree = partsOf(madeOf(build!)).filter((p) => p.kind === "bought");
    expect(bom).toEqual([{ name: "PCB chips", count: 1 }, { name: "Speaker", count: 1 }]);
    expect(tree).toEqual([
      { id: "bought:PCB chips", name: "PCB chips", kind: "bought", count: 1, bodies: [1, 2], solidNames: ["PCB chips"] },
      { id: "bought:Speaker", name: "Speaker", kind: "bought", count: 1, bodies: [3, 4], solidNames: ["Speaker"] },
    ]);
  });

  it.skipIf(!!cannotRender())("groups a multi-solid bought Compound marked one_piece into one BOM item, one Parts Tree entry, and one explode piece", { timeout: 60_000 }, async () => {
    const session = await import("../../document/session");
    const { explodeView } = await import("../explode");
    const { hardwareView } = await import("./tree");
    const code = py(`frame = ${block(30, 30, 4)}
frame.label = "frame"
stator = Pos(15, 15, 4.2) * Cylinder(8, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
stator.label = "stator"
stator.color = Color("#b86b35")
bell = Pos(15, 15, 8.3) * Cylinder(10, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
bell.label = "bell"
bell.color = Color("#1d6fd8")
motor = Compound(children=[stator, bell], label="2207 Brushless Motor")
motor.bought = "after"
motor.one_piece = True
motor.url = "https://example.com/motor"
motor.price = 14.99
show(Compound(children=[frame, motor], label="drone"))`);
    const s = await session.newDocument(`bought-one-piece-${Date.now()}`);
    const report = await session.mutateCode(s, () => code, "multi-solid bought one_piece", { filesId: null });
    expect(report.ok, report.error).toBe(true);
    const bom = s.shown!.read.bought as Array<{ name: string; count: number; url?: string; price?: number }>;
    const tree = partsOf(madeOf(s.shown!)).filter((p) => p.kind === "bought");
    expect(bom).toEqual([{ name: "2207 Brushless Motor", count: 1, url: "https://example.com/motor", price: 14.99 }]);
    expect(tree).toEqual([
      { id: "bought:2207 Brushless Motor", name: "2207 Brushless Motor", kind: "bought", count: 1, bodies: [1, 2], solidNames: ["2207 Brushless Motor"] },
    ]);
    // Auto-explode keeps both sub-solids of the motor together as a single rigid piece beside the printed frame.
    const hw = hardwareView(s);
    expect(hw).not.toBeNull();
    const view = (await explodeView(hw!))!;
    expect(view.pieces).toHaveLength(2);
  });

  it("keeps print_in_place members separate in the Parts Tree while tagging them with their print group name for BOM matching", () => {
    const parts = partsOf({
      pieces: [0, 1, 2],
      bought: 0,
      names: ["hinged_box/base", "hinged_box/lid", "clip"],
      printInPlace: [{ name: "hinged_box", solids: [0, 1] }],
    });
    expect(parts).toEqual([
      { id: "printed:hinged_box/base", name: "hinged_box/base", group: "hinged_box", kind: "printed", count: 1, bodies: [0], solidNames: ["hinged_box/base", "hinged_box"] },
      { id: "printed:hinged_box/lid", name: "hinged_box/lid", group: "hinged_box", kind: "printed", count: 1, bodies: [1], solidNames: ["hinged_box/lid", "hinged_box"] },
      { id: "printed:clip", name: "clip", kind: "printed", count: 1, bodies: [2], solidNames: ["clip"] },
    ]);
  });
});
