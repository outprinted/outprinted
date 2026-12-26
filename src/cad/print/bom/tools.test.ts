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

  it("reads the drive of a screw from its name or its standard, and says no size where neither tells", () => {
    const tool = (name: string, specs?: Record<string, string>) => inferTools([{ name, count: 1, ...(specs ? { specs } : {}) }]).map((t) => t.name).join(", ");
    for (const name of ["M2.5×12 countersunk Phillips screw, ISO 7046", "M3x8 pan head screw ISO 7045", "M3x8 screw, DIN 965", "M3x10 DIN 7985", "ST2.9 self-tapping screw ISO 7049", "M3 cross-recessed screw"]) expect([name, tool(name)]).toEqual([name, "Phillips screwdriver"]);
    expect(tool("M3x10 screw, DIN 7985")).toBe("Phillips screwdriver");
    expect(tool("M3x10 FHCS", { thread: "M3-0.5", kind: "FHCS", standard: "iso7046" })).toBe("Phillips screwdriver");
    expect(tool("4 × 30 wood screw, Pozidriv")).toBe("Pozidriv screwdriver");
    expect(tool("M3x6 slotted screw ISO 1207")).toBe("Flat-blade screwdriver");
    expect(tool("M3x6 Torx screw")).toBe("Torx driver");
    expect(tool("M3x8 screw ISO 10642")).toBe("2 mm hex key");
    for (const name of ["M3x8 screw ISO 4762", "M3x8 ISO 4762", "M3x8 DIN 912"]) expect(tool(name)).toBe("2.5 mm hex key");
    expect(tool("M5x20 hex bolt")).toBe("8 mm wrench");
    expect(tool("M3 hex screw")).toBe("Hex key");
    for (const name of ["M3x8 screw", "M3x8 countersunk screw", "4x30 wood screw"]) expect(tool(name)).toBe("Screwdriver or hex key");
    for (const name of ["M4 thumb screw", "T8 lead screw", "Screw terminal, 2-way", "M3x10 hex standoff"]) expect(tool(name)).toBe("");
  });

  it("uses ISO 4026 hex key sizes for set screws rather than button-head sizes", () => {
    const tools = inferTools([
      { name: "M3x6 Set Screw", count: 2, specs: { thread: "M3-0.5", kind: "Set Screw" } },
      { name: "M4x6 Set Screw", count: 2, specs: { thread: "M4-0.7", kind: "Set Screw" } },
    ]);
    expect(tools.map((t) => t.name)).toEqual(["1.5 mm hex key", "2 mm hex key"]);
  });
});
