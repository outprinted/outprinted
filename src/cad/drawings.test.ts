import { describe, expect, it } from "vitest";
import { DRAWING_LIMITS, type Drawer, type Drawing, drawingNotes, EDIT, type Edit, editDrawings, type Stroke } from "./drawings";

/**
 * The rules every edit of a part's drawings is held to, whichever door it
 * comes in by (the page's /drawings, a model's draw_on_part): whose drawing
 * each may change, the limits, and what an erase leaves.
 */
const stroke = (id: string, points: Array<[number, number, number]> = [[0, 0, 0], [10, 0, 0]]) => ({ id, points, color: "#22c55e", width: 4 });
const draw = (drawing: string, strokes: ReturnType<typeof stroke>[], more: Partial<Extract<Edit, { op: "draw" }>> = {}): Edit => EDIT.parse({ op: "draw", drawing, strokes, ...more });
const edited = (drawings: Drawing[], edit: Edit, by: Drawer): Drawing[] => {
  const next = editDrawings(drawings, edit, by, 1000);
  if (typeof next === "string") throw new Error(next);
  return next;
};

describe("editing the drawings on a part", () => {
  const person = edited([], draw("p1", [stroke("ps1"), stroke("ps2")], { eye: { from: [0, -80, 20], to: [0, 0, 10], up: [0, 0, 1] } }), "person");
  const both = edited(person, draw("m1", [stroke("ms1")]), "agent");

  it("names a new drawing by its drawer's next number and keeps where it was begun from", () => {
    expect(both.map((d) => [d.id, d.by, d.name, !!d.eye])).toEqual([
      ["p1", "person", "Drawing 1", true],
      ["m1", "agent", "Model's note 1", false],
    ]);
  });

  it("lets a model change only its own drawings, and the person erase a model's", () => {
    const refusals = ([
      { op: "draw", drawing: "p1", strokes: [stroke("x")], labels: [] },
      { op: "erase", ids: ["ps2"] },
      { op: "erase", ids: ["p1"] },
      { op: "show", drawing: "p1", hidden: true },
      { op: "rename", drawing: "p1", name: "Mine now" },
      { op: "clear" },
    ] as Edit[]).map((edit) => editDrawings(both, edit, "agent", 1000));
    expect(refusals.every((r) => typeof r === "string")).toBe(true);
    expect(refusals[1]).toBe('"Drawing 1" (id p1) is the person\'s drawing: a model changes only its own');
    expect(edited(both, { op: "clear", by: "agent" }, "agent").map((d) => d.id)).toEqual(["p1"]);
    expect(edited(both, { op: "erase", ids: ["ms1"] }, "person").map((d) => d.id)).toEqual(["p1"]);
  });

  it("lets the person's Undo bring back a model's note they erased, still the model's", () => {
    const erased = edited(both, { op: "erase", ids: ["ms1"] }, "person");
    const back = edited(erased, draw("m1", [stroke("ms1")], { by: "agent", name: "Model's note 1" }), "person");
    expect(back).toEqual(both);
    const half = edited(edited(both, draw("m1", [stroke("ms2")]), "agent"), { op: "erase", ids: ["ms2"] }, "person");
    expect(edited(half, draw("m1", [stroke("ms2")]), "person").find((d) => d.id === "m1")?.by).toBe("agent");
  });

  it("begins no drawing where an edit adds nothing", () => {
    expect(edited(both, draw("empty", []), "person")).toEqual(both);
  });

  it("erases strokes, and a drawing whole once nothing of it is left; Undo draws it again as it was begun", () => {
    const one = edited(both, { op: "erase", ids: ["ps1"] }, "person");
    expect(one[0].strokes.map((s) => s.id)).toEqual(["ps2"]);
    const gone = edited(one, { op: "erase", ids: ["ps2"] }, "person");
    expect(gone.map((d) => d.id)).toEqual(["m1"]);
    const back = edited(gone, draw("p1", [stroke("ps1"), stroke("ps2")], { name: "Drawing 1", eye: person[0].eye }), "person");
    expect(back.find((d) => d.id === "p1")).toEqual(person[0]);
  });

  it("refuses an edit that would take the drawings past a limit, and leaves them as they were", () => {
    const full = Array.from({ length: DRAWING_LIMITS.allPoints / DRAWING_LIMITS.points }, (_, i) => stroke(`s${i}`, Array.from({ length: DRAWING_LIMITS.points }, (_, k) => [k, i, 0] as [number, number, number])));
    const filled = edited([], draw("big", full), "person");
    expect(editDrawings(filled, draw("big", [stroke("over")]), "person", 1000)).toBe(`a part's strokes hold at most ${DRAWING_LIMITS.allPoints} points in all: erase some, or draw with fewer points`);
    expect(filled[0].strokes).toHaveLength(full.length);
  });
});

describe("what a model is told of what a stroke is on", () => {
  const top = { kind: "planar (normal (0, 0, 1))", area: 3200, center: [40, 20, 10] as [number, number, number] };
  const side = { kind: "planar (normal (0, -1, 0))", area: 800, center: [40, 0, 5] as [number, number, number] };
  /** The line a model is told of one stroke of the person's. */
  const told = (s: Partial<Stroke>) => drawingNotes([{ id: "d1", by: "person", name: "Drawing 1", at: 0, version: 2, strokes: [{ ...stroke("s1"), ...s }], labels: [] }])[1];

  it("names a dot by the face under it, a loop by the region it circles, a line by the faces it crosses, and many faces by how many and the largest", () => {
    expect(told({ points: [[40, 20, 10.01]], on: { faces: [top] }, pieces: ["lid"] })).toBe("  stroke 1 (id s1): green a dot at (40, 20, 10) on the planar (normal (0, 0, 1)) face, 3200mm² at [40, 20, 10], on the piece lid");
    expect(told({ points: [[-1, -1, 10], [81, -1, 10], [81, 41, 10], [-1, 41, 10]], closed: true, on: { faces: [top], region: { area: 3200, triangles: 2, bounds: [[0, 0, 10], [80, 40, 10]] } } })).toBe(
      "  stroke 1 (id s1): green a loop 248 mm long round (-1, -1, 10)–(81, 41, 10) that circles a region of 3200 mm² (2 triangles) within (0, 0, 10)–(80, 40, 10) on the planar (normal (0, 0, 1)) face, 3200mm² at [40, 20, 10]",
    );
    expect(told({ on: { faces: [top, side] } })).toMatch(/ that crosses the planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]; the planar \(normal \(0, -1, 0\)\) face, 800mm² at \[40, 0, 5\]$/);
    expect(told({ on: { faces: Array.from({ length: DRAWING_LIMITS.faces }, () => top), count: 12 } })).toMatch(/ that crosses 12 faces, the largest being the planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]$/);
  });

  it("numbers the strokes of the person's drawings shown, in order, as their page tags them, and none of a model's", () => {
    const drawing = (id: string, by: Drawer, strokes: string[], hidden = false): Drawing => ({ id, by, name: id, at: 0, ...(hidden ? { hidden } : {}), strokes: strokes.map((s) => stroke(s)), labels: [] });
    const notes = drawingNotes([drawing("d1", "person", ["a", "b"]), drawing("d2", "person", ["c"], true), drawing("m1", "agent", ["m"]), drawing("d3", "person", ["d"])]);
    expect(notes.filter((l) => l.startsWith("  stroke")).map((l) => l.slice(0, l.indexOf(":")))).toEqual(["  stroke 1 (id a)", "  stroke 2 (id b)", "  stroke 3 (id d)", "  stroke m"]);
  });

  it("says the pose of a part's motions ink was drawn on, kept at rest", () => {
    expect(told({ points: [[-50.3, 0, 3]], pieces: ["bar"], motions: { spin: 90 } })).toBe("  stroke 1 (id s1): green a dot at (-50.3, 0, 3), on the piece bar, drawn with spin at 90");
  });
});
