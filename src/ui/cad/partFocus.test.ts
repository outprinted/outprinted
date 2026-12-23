import { describe, expect, it } from "vitest";
import type { PartEntry } from "../../cad/shared";
import { bodyIndicesFor, boughtAs, matchesPart, samePart } from "./partFocus";

describe("partFocus helpers", () => {
  const parts: PartEntry[] = [
    { id: "printed:housing", name: "Ring Housing", kind: "printed", count: 1, bodies: [0, 1], solidNames: ["Ring Housing"] },
    { id: "bought:magnet", name: "Disc magnet 5 × 3 mm", kind: "bought", count: 4, bodies: [2, 3, 4, 5], solidNames: ["magnet"] },
  ];

  it("matches normalized part names regardless of case, spacing, or multiplication sign", () => {
    expect(samePart({ kind: "bought", name: "Disc magnet 5x3mm" }, { kind: "bought", name: "Disc magnet 5 × 3 mm" })).toBe(true);
    expect(samePart({ kind: "printed", name: "housing" }, { kind: "bought", name: "housing" })).toBe(false);
    expect(matchesPart(parts[1]!, { kind: "bought", name: "disc magnet 5x3 mm" })).toBe(true);
    expect(matchesPart(parts[1]!, { kind: "bought", name: "magnet" })).toBe(true);
  });

  it("finds a BOM row bought as a group by each part of it, and the row by any of them", () => {
    const phone: PartEntry[] = ["body", "screen"].map((name, i) => ({ id: `bought:${name}`, name, purchase: "Phone 15", group: "Phone 15", kind: "bought", count: 1, bodies: [i], solidNames: [`Phone 15/${name}`] }));
    const row = { kind: "bought", name: "Phone 15" } as const;
    expect([...bodyIndicesFor(phone.filter((p) => matchesPart(p, row)))]).toEqual([0, 1]);
    // One of them, hovered in the tree, is lit alone in 3D, and lights the row it is bought as.
    const screen = { kind: "bought", name: "screen", purchase: "Phone 15" } as const;
    expect(phone.filter((p) => matchesPart(p, screen)).map((p) => p.name)).toEqual(["screen"]);
    expect([boughtAs("Phone 15", screen), boughtAs("Disc magnet 5 × 3 mm", screen), boughtAs("Phone 15", null), boughtAs("Phone 15", { kind: "printed", name: "Phone 15" })]).toEqual([true, false, false, false]);
  });

  it("resolves body indices for rest views and exploded views", () => {
    expect([...bodyIndicesFor([parts[0]!])]).toEqual([0, 1]);
    expect([
      ...bodyIndicesFor([parts[1]!], {
        value: 100,
        min: 0,
        max: 100,
        rest: 0,
        vectors: [
          [0, 0, 0],
          [0, 0, 10],
          [0, 0, 20],
        ],
        names: ["Ring Housing", "magnet", "magnet"],
        statements: [],
      }),
    ]).toEqual([1, 2]);
  });
});
