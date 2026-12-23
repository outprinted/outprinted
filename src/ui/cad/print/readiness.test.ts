import { describe, expect, it } from "vitest";
import type { PartEntry } from "../../../cad/shared";
import { computeReadiness, ghostIdsFor, printedPieceKey, readinessColorMap, readinessSummaryText } from "./readiness";

describe("computeReadiness", () => {
  const parts: PartEntry[] = [
    { id: "printed:housing", name: "Housing", kind: "printed", count: 1, bodies: [0], solidNames: ["Housing"] },
    { id: "printed:lid", name: "Lid", kind: "printed", count: 1, bodies: [1], solidNames: ["Lid"] },
    { id: "bought:magnet", name: "Disc magnet 5 × 3 mm", kind: "bought", count: 4, bodies: [2, 3], solidNames: ["magnet"] },
    { id: "bought:insert", name: "M3 Heat-set Insert", kind: "bought", count: 6, bodies: [4], solidNames: ["insert"] },
    { id: "bought:bearing", name: "608 Bearing", kind: "bought", count: 2, bodies: [5], solidNames: ["bearing"] },
  ];

  it("separates bought states (have/shipping/buy) from printed states (printed/to_print) even when AMS filament is unloaded", () => {
    const res = computeReadiness({
      parts,
      bought: [
        { name: "Disc magnet 5 × 3 mm", count: 4 },
        { name: "M3 Heat-set Insert", count: 6 },
        { name: "608 Bearing", count: 2 },
      ],
      purchases: { "Disc magnet 5 × 3 mm": "shipping" },
      stock: [{ name: "608 Bearing", amount: { n: 4 } }],
      ticked: [],
      billPrinted: [
        { name: "Housing", colors: ["#202020"] },
        { name: "Lid", colors: ["#ff0000"] },
      ],
      spools: [{ slot: "1", material: "PLA", color: "#222222" }],
    });

    expect(res.statuses.get("printed:housing")).toBe("to_print");
    expect(res.reasons.get("printed:housing")).toBe("To print");
    expect(res.statuses.get("printed:lid")).toBe("to_print");
    expect(res.reasons.get("printed:lid")).toBe("To print · filament not loaded");
    expect(res.statuses.get("bought:magnet")).toBe("shipping");
    expect(res.statuses.get("bought:insert")).toBe("buy");
    expect(res.statuses.get("bought:bearing")).toBe("have");
    expect(res.counts).toEqual({ have: 1, shipping: 1, buy: 1, printed: 0, toPrint: 2, ready: 1, total: 5 });
    expect(readinessSummaryText(res.counts)).toBe("1 to buy · 1 shipping · 2 to print");

    expect([...ghostIdsFor(res.statuses, "ready")].sort()).toEqual(["bought:insert", "bought:magnet", "printed:housing", "printed:lid"]);
    expect([...ghostIdsFor(res.statuses, "ordered")].sort()).toEqual(["bought:insert", "printed:housing", "printed:lid"]);
    expect([...ghostIdsFor(res.statuses, "all")]).toEqual([]);

    const colors = readinessColorMap(res.statuses);
    expect(colors.get("bought:bearing")).toBe("#4fc98a");
    expect(colors.get("bought:magnet")).toBe("#57b6f5");
    expect(colors.get("bought:insert")).toBe("#ff6b6b");
    expect(colors.get("printed:housing")).toBe("#d4a44c");
    expect(colors.get("printed:lid")).toBe("#d4a44c");
  });

  it("has what is bought as a group by the group's row, once for all its parts", () => {
    const motor: PartEntry[] = ["stator", "bell"].map((name, i) => ({ id: `bought:${name}`, name, purchase: "2207 Motor", group: "2207 Motor", kind: "bought", count: 1, bodies: [i], solidNames: [`2207 Motor/${name}`] }));
    const of = (purchases?: Record<string, "have" | "shipping" | "buy">) => computeReadiness({ parts: motor, bought: [{ name: "2207 Motor", count: 1 }], purchases, stock: undefined, ticked: [] });
    expect([...of().statuses]).toEqual([["bought:stator", "buy"], ["bought:bell", "buy"]]);
    expect(of().counts).toEqual({ have: 0, shipping: 0, buy: 1, printed: 0, toPrint: 0, ready: 0, total: 1 });
    expect([...of({ "2207 Motor": "shipping" }).statuses.values()]).toEqual(["shipping", "shipping"]);
  });

  it("marks a ticked printed piece as printed and reports All ready when nothing remains to buy, ship, or print", () => {
    const res = computeReadiness({
      parts: [parts[1]!, parts[4]!],
      bought: [{ name: "608 Bearing", count: 2, have: true }],
      purchases: undefined,
      stock: undefined,
      ticked: [printedPieceKey("Lid")],
      billPrinted: [{ name: "Lid", colors: ["#ff0000"] }],
      spools: [{ slot: "1", material: "PLA", color: "#222222" }],
    });
    expect(res.statuses.get("printed:lid")).toBe("printed");
    expect(res.reasons.get("printed:lid")).toBe("Printed");
    expect(res.statuses.get("bought:bearing")).toBe("have");
    expect(res.counts).toEqual({ have: 1, shipping: 0, buy: 0, printed: 1, toPrint: 0, ready: 2, total: 2 });
    expect(readinessSummaryText(res.counts)).toBe("All ready");
    expect(readinessColorMap(res.statuses).get("printed:lid")).toBe("#4fc98a");
    expect([...ghostIdsFor(res.statuses, "ready")]).toEqual([]);
  });
});
