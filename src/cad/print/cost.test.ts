import { describe, expect, it } from "vitest";
import { estimateBuildCost, formatLinePrice, formatUsd } from "./cost";

describe("estimateBuildCost", () => {
  it("estimates filament and priced bought parts while counting unpriced items", () => {
    const cost = estimateBuildCost({
      filament: [
        { material: "Bambu PLA Basic", grams: 100 },
        { material: "Bambu PETG HF", grams: 50 },
      ],
      bought: [
        { name: "Disc magnet 5 × 3 mm", count: 4, price: 0.5 },
        { name: "M3 Heat-set Insert", count: 6 },
      ],
    });
    expect(cost.hasFilament).toBe(true);
    expect(cost.hasHardware).toBe(true);
    expect(cost.hasToBuyHardware).toBe(true);
    expect(cost.filamentUsd).toBeCloseTo(3.1, 4);
    expect(cost.hardwareUsd).toBeCloseTo(2.0, 4);
    expect(cost.hardwareToBuyUsd).toBeCloseTo(2.0, 4);
    expect(cost.toSpendUsd).toBeCloseTo(5.1, 4);
    expect(cost.totalUsd).toBeCloseTo(5.1, 4);
    expect(cost.unpricedCount).toBe(1);
    expect(cost.unpricedToBuyCount).toBe(1);
    expect(formatUsd(cost.totalUsd)).toBe("$5.10");
  });

  it("excludes owned, stocked, and shipping hardware from toSpendUsd while keeping full BOM totalUsd", () => {
    const cost = estimateBuildCost({
      filament: [{ material: "Bambu PLA Basic", grams: 100 }],
      bought: [
        { name: "Disc magnet 5 × 3 mm", count: 4, price: 0.5 },
        { name: "608 Bearing", count: 2, price: 1.5 },
        { name: "M3×10 Screw", count: 6, price: 0.45 },
        { name: "Spring", count: 1, have: true, price: 2.0 },
      ],
      purchases: { "Disc magnet 5 × 3 mm": "shipping" },
      stock: [{ name: "608 Bearing", amount: { n: 4 } }],
    });
    expect(cost.filamentUsd).toBeCloseTo(2.0, 4);
    expect(cost.hardwareUsd).toBeCloseTo(9.7, 4);
    expect(cost.hardwareToBuyUsd).toBeCloseTo(2.7, 4);
    expect(cost.toSpendUsd).toBeCloseTo(4.7, 4);
    expect(cost.totalUsd).toBeCloseTo(11.7, 4);
    expect(cost.hasToBuyHardware).toBe(true);
  });

  it("formats line prices unambiguously for multi-unit, single-unit, and pack-priced parts", () => {
    expect(formatLinePrice(6, 0.45)).toBe("6 × $0.45 = $2.70");
    expect(formatLinePrice(1, 1.2)).toBe("$1.20");
    expect(formatLinePrice(4, 6.99, 20)).toBe("$6.99 (1× 20pk)");
    expect(formatLinePrice(25, 6.99, 20)).toBe("$13.98 (2× 20pk)");
  });

  it("uses pack-size rounding and active multi-store listing choices in build cost", () => {
    const cost = estimateBuildCost({
      bought: [
        {
          name: "M4x16 SHCS",
          count: 4,
          specs: { thread: "M4", length_mm: 16 },
          listings: [
            { id: "amz", market: "Amazon", url: "https://amazon.example/1", price: 6.99, pack: 20, specs: { thread: "M4", length_mm: 16 } },
            { id: "ali", market: "AliExpress", url: "https://aliexpress.example/1", price: 1.8, pack: 20, specs: { thread: "M4", length_mm: 16 } },
          ],
        },
      ],
      bomChoices: { picked: { "M4x16 SHCS": "ali" } },
    });
    expect(cost.hardwareUsd).toBeCloseTo(1.8, 4);
    expect(cost.hardwareToBuyUsd).toBeCloseTo(1.8, 4);
  });

  it("uses higher $/kg rates for specialty filaments", () => {
    const pla = estimateBuildCost({ filament: [{ material: "Bambu PLA Basic", grams: 1000 }] });
    const pc = estimateBuildCost({ filament: [{ material: "PC Clear", grams: 1000 }] });
    const tpu = estimateBuildCost({ filament: [{ material: "TPU 95A", grams: 1000 }] });
    const pa = estimateBuildCost({ filament: [{ material: "PA-CF", grams: 1000 }] });
    expect(pc.filamentUsd).toBeGreaterThan(pla.filamentUsd);
    expect(pa.filamentUsd).toBeGreaterThan(tpu.filamentUsd);
  });
});
