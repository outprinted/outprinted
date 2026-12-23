import { describe, expect, it } from "vitest";
import { inferTools } from "./tools";

describe("inferTools", () => {
  it("infers hex keys, wrenches, soldering iron, and prep wipes from fasteners and hardware", () => {
    const tools = inferTools([
      { name: "M4x16 SHCS", count: 4, specs: { thread: "M4", length_mm: 16, kind: "SHCS" } },
      { name: "M3x10 BHCS", count: 6, specs: { thread: "M3", length_mm: 10, kind: "BHCS" } },
      { name: "M3 Heat-Set Insert", count: 6, specs: { thread: "M3", kind: "heat-set insert" } },
      { name: "M4 Hex Nut", count: 4 },
      { name: "Rubber foot, 12 mm × 6 mm, self-adhesive", count: 4 },
    ]);
    expect(tools.map((t) => t.name)).toEqual([
      "3 mm hex key",
      "2 mm hex key",
      "Soldering iron & insert tip",
      "7 mm wrench",
      "Isopropyl alcohol wipe",
    ]);
    expect(tools[0]?.notes).toBe("×4 M4x16 SHCS");
  });

  it("deduplicates tools shared across multiple fasteners", () => {
    const tools = inferTools([
      { name: "M3x8 SHCS", count: 4 },
      { name: "M3x16 SHCS", count: 2 },
    ]);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("2.5 mm hex key");
    expect(tools[0]?.parts).toEqual(["M3x8 SHCS", "M3x16 SHCS"]);
  });

  it("uses ISO 4026 hex key sizes for set screws rather than button-head sizes", () => {
    const tools = inferTools([
      { name: "M3x6 Set Screw", count: 2, specs: { thread: "M3-0.5", kind: "Set Screw" } },
      { name: "M4x6 Set Screw", count: 2, specs: { thread: "M4-0.7", kind: "Set Screw" } },
    ]);
    expect(tools.map((t) => t.name)).toEqual(["1.5 mm hex key", "2 mm hex key"]);
  });
});
