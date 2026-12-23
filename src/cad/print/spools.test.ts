import { describe, expect, it } from "vitest";
import { colorName, findSpool, loadedDefaultMaterial, loadedProfileFor, runwayWarning, spoolFor, spoolWords, type Spool } from "./spools";

/** A changer of four, one slot empty, and black PETG on the holder. */
const LOADED: Spool[] = [
  { slot: "1", material: "PLA", name: "PLA High Speed", color: "#ff6910" },
  { slot: "2", material: "PLA", name: "PLA", color: "#000000" },
  { slot: "3", empty: true },
  { slot: "4", material: "PLA", name: "PLA", color: "#ffffff", left: 80 },
  { slot: "external", material: "PETG", name: "PETG", color: "#000000" },
];

type Part = Parameters<typeof spoolFor>[0];

describe("which loaded spool prints a color of the part", () => {
  it.each<[string, Part, string, Spool[]?]>([
    ["a near shade on the spool of the part's material", { color: "#1a1a1a", type: "PLA" }, "2"],
    ["the same color in another material on its own spool", { color: "#000000", type: "PETG" }, "external"],
    ["white on white", { color: "#f4f4f4", type: "PLA" }, "4"],
    ["the nearer of two", { color: "#ff7a20", type: "PLA" }, "1", [{ slot: "2", material: "PLA", color: "#ffb000" }, { slot: "1", material: "PLA", color: "#ff6910" }]],
    // The printer says TPU-AMS of Bambu's TPU for AMS, and TPU of a 95A one, which its preset is not for.
    ["TPU for AMS on its own spool, not on a TPU 95A one", { color: "#000000", type: "TPU-AMS" }, "2", [{ slot: "external", material: "TPU", color: "#000000" }, { slot: "2", material: "TPU-AMS", name: "TPU for AMS", color: "#101010" }]],
  ])("%s", (_, part, slot, spools = LOADED) => {
    expect(spoolFor(part, spools)?.slot).toBe(slot);
  });

  it.each<[string, Part, Spool[]?]>([
    ["a color no spool is near", { color: "#000080", type: "PLA" }],
    ["a material none is loaded in", { color: "#ffffff", type: "TPU" }],
    ["PLA on a spool of PLA-CF", { color: "#000000", type: "PLA" }, [{ slot: "1", material: "PLA-CF", color: "#000000" }]],
    ["no color set", { color: null, type: "PLA" }],
  ])("none for %s", (_, part, spools = LOADED) => {
    expect(spoolFor(part, spools)).toBeUndefined();
  });
});

describe("a spool in words", () => {
  it.each([
    ["#000000", "black"],
    ["#ffffff", "white"],
    ["#ff6910", "orange"],
    ["#808080", "gray"],
    ["#1e5aff", "blue"],
    ["#e02020", "red"],
    ["#2e8b57", "green"],
    ["#7b3f00", "brown"],
  ])("%s is %s", (hex, name) => {
    expect(colorName(hex)).toBe(name);
  });

  it("is its color and filament, or empty, or unassigned", () => {
    expect(LOADED.map(spoolWords)).toEqual(["orange PLA High Speed", "black PLA", "empty", "white PLA", "black PETG"]);
    expect(spoolWords({ slot: "2", unassigned: true })).toBe("loaded spool (unassigned)");
  });
});

describe("AMS runway and slot lookup", () => {
  it("warns when remaining grams fall below needed grams plus safety margin", () => {
    const low: Spool = { slot: "1", material: "PETG", color: "#000000", left: 5, remainGrams: 50 };
    expect(runwayWarning(45, low)).toContain("~50 g left");
    expect(runwayWarning(40, low)).toBeUndefined();
    expect(runwayWarning(100, { slot: "2", material: "PETG", color: "#000000" })).toBeUndefined();
  });

  it("matches slots by number, prefix, A1 alias, HT label, or external", () => {
    const spools: Spool[] = [...LOADED, { slot: "HT-A", material: "ASA", color: "#111111", unitType: "ams_ht" }];
    expect(findSpool("slot 2", spools)?.slot).toBe("2");
    expect(findSpool("A1", spools)?.slot).toBe("1");
    expect(findSpool("ht-a", spools)?.slot).toBe("HT-A");
    expect(findSpool("external", spools)?.slot).toBe("external");
    expect(findSpool("9", spools)).toBeUndefined();
  });
});

describe("default material and filament profile from loaded spools", () => {
  it("maps spool materials and identifies Generic vs Bambu presets", () => {
    const supported = ["PLA", "PETG", "TPU", "TPU for AMS", "ASA"] as const;
    expect(loadedDefaultMaterial([{ slot: "1", material: "PETG" }], supported)).toBe("PETG");
    expect(loadedDefaultMaterial([{ slot: "1", material: "TPU-AMS" }], supported)).toBe("TPU for AMS");
    expect(loadedDefaultMaterial([{ slot: "1", material: "PLA-CF" }], supported)).toBeUndefined();
    expect(loadedDefaultMaterial([{ slot: "1", empty: true }], supported)).toBeUndefined();
    expect(loadedProfileFor("PETG", [{ slot: "1", material: "PETG", preset: "Generic PETG" }])).toBe("generic");
    expect(loadedProfileFor("PETG", [{ slot: "1", material: "PETG", preset: "Bambu PETG HF" }])).toBe("bambu");
    expect(loadedProfileFor("PETG", [{ slot: "1", material: "PETG", name: "PETG" }])).toBe("generic");
    expect(loadedProfileFor("PETG", [{ slot: "1", material: "PETG", name: "PETG HF" }])).toBeUndefined();
  });

  it("picks the dominant AMS material, falling back to external and breaking ties by slot order", () => {
    const supported = ["PLA", "PETG", "TPU", "TPU for AMS", "ASA"] as const;
    const allPetg: Spool[] = [
      { slot: "1", material: "PETG", preset: "Generic PETG" },
      { slot: "2", material: "PETG", preset: "Generic PETG" },
      { slot: "external", material: "TPU", preset: "Generic TPU" },
    ];
    expect(loadedDefaultMaterial(allPetg, supported)).toBe("PETG");

    // Majority wins over first slot in AMS.
    const mostlyPla: Spool[] = [
      { slot: "1", material: "PETG", preset: "Generic PETG" },
      { slot: "2", material: "PLA", preset: "Bambu PLA Basic" },
      { slot: "3", material: "PLA", preset: "Bambu PLA Basic" },
    ];
    expect(loadedDefaultMaterial(mostlyPla, supported)).toBe("PLA");

    // Tie breaks to first slot order.
    const tie: Spool[] = [
      { slot: "1", material: "PETG" },
      { slot: "2", material: "PLA" },
    ];
    expect(loadedDefaultMaterial(tie, supported)).toBe("PETG");

    // External spool is used when AMS holds no supported material.
    expect(loadedDefaultMaterial([{ slot: "1", empty: true }, { slot: "external", material: "PETG" }], supported)).toBe("PETG");
    // Unsupported materials for the active printer (e.g. ASA on A1 mini) are skipped.
    expect(loadedDefaultMaterial([{ slot: "1", material: "ASA" }, { slot: "2", material: "PETG" }], ["PLA", "PETG"])).toBe("PETG");
    expect(loadedDefaultMaterial([{ slot: "1", empty: true }], supported)).toBeUndefined();
  });

  it("resolves Generic vs Bambu brand per material from loaded spools", () => {
    const spools: Spool[] = [
      { slot: "1", material: "PETG", preset: "Generic PETG" },
      { slot: "2", material: "PETG", preset: "Generic PETG" },
      { slot: "3", material: "PLA", preset: "Bambu PLA Basic" },
      { slot: "external", material: "PETG", preset: "Bambu PETG HF" },
    ];
    expect(loadedProfileFor("PETG", spools)).toBe("generic");
    expect(loadedProfileFor("PLA", spools)).toBe("bambu");
    expect(loadedProfileFor("ASA", spools)).toBeUndefined();
  });
});
