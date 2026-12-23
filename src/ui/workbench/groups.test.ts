import { describe, expect, it } from "vitest";
import type { PanelParam } from "../../shared/types";
import { groupsShown } from "./groups";

const param = (name: string, group: string, more: Partial<PanelParam> = {}): PanelParam => ({ name, group, line: 1, heading: name.replace(/_/g, " "), value: { kind: "number", value: 1 }, ...more });

/** The cable organizer's panel: its must sizes, its advanced knobs, a group of advanced alone, and Print last. */
const PANEL = {
  groups: ["Cables", "Cap", "Style", "Print"],
  params: [
    param("cable_dia", "Cables"),
    param("cols", "Cables"),
    param("fit_gap", "Cables", { advanced: true }),
    param("thread_gap", "Cap"),
    param("thread_len", "Cap", { advanced: true }),
    param("flare", "Style", { advanced: true }),
    param("soften", "Style", { advanced: true, description: "Edge rounding" }),
    param("material", "Print"),
  ],
};

const shown = (query?: string) => {
  const { groups, advanced } = groupsShown(PANEL, query);
  return [groups, advanced].map((gs) => gs.map((g) => [g.name, g.params.map((p) => p.name)]));
};

describe("the panel's groups", () => {
  it("list the advanced controls apart, by their own groups, and no group of nothing else among the rest", () => {
    expect(shown()).toEqual([
      [
        ["Cables", ["cable_dia", "cols"]],
        ["Cap", ["thread_gap"]],
        ["Print", ["material"]],
      ],
      [
        ["Cables", ["fit_gap"]],
        ["Cap", ["thread_len"]],
        ["Style", ["flare", "soften"]],
      ],
    ]);
  });

  it("keep what a search finds, advanced or not", () => {
    expect(shown("rounding")).toEqual([[], [["Style", ["soften"]]]]);
    expect(shown("cap")).toEqual([[["Cap", ["thread_gap"]]], [["Cap", ["thread_len"]]]]);
  });
});
