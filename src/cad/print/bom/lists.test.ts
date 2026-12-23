import { describe, expect, it } from "vitest";
import { stockOf } from "./lists";

describe("what is on hand", () => {
  it("finds a bought part by its name whatever its case, spacing or the × of its size", () => {
    const items = [
      { id: "a", kind: "Magnets", name: "Disc magnet 5 × 3 mm" },
      { id: "b", kind: "Magnets", name: "Disc magnet 10 × 5 mm" },
    ];
    expect(stockOf("disc magnet 5x3mm", items)?.id).toBe("a");
    expect(stockOf("Disc Magnet 10x5 mm", items)?.id).toBe("b");
    expect(stockOf("Disc magnet 5 × 2 mm", items)).toBeUndefined();
  });
});
