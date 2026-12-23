import { describe, expect, it } from "vitest";
import { activeOffer, lineCostUsd, packsNeeded, receivedQuantity, specDiffs, verdictKey } from "./listings";
import { type Bought, readBomChoices } from "./types";

describe("BOM pack math, listings, and spec checks", () => {
  it("rounds pack counts up and computes full pack cost and received inventory count", () => {
    expect(packsNeeded(4, 20)).toBe(1);
    expect(packsNeeded(21, 20)).toBe(2);
    expect(lineCostUsd(4, 6.99, 20)).toBeCloseTo(6.99, 4);
    expect(lineCostUsd(25, 6.99, 20)).toBeCloseTo(13.98, 4);
    expect(receivedQuantity(4, 20)).toBe(20);
    expect(receivedQuantity(25, 20)).toBe(40);
    expect(lineCostUsd(4, 0.5)).toBeCloseTo(2.0, 4);
    expect(receivedQuantity(4)).toBe(4);
  });

  it("compares CAD specs against listing specs, checking thread pitch, ISO/DIN standard aliases, and missing fields", () => {
    const diffs = specDiffs(
      { thread: "M4-0.7", length_mm: 16, standard: "iso4762", material: "steel" },
      { thread: "M4", length_mm: 12, standard: "DIN 912" },
    );
    expect(diffs).toEqual([
      { key: "thread", required: "M4-0.7", actual: "M4", status: "match" },
      { key: "length_mm", required: 16, actual: 12, status: "mismatch" },
      { key: "standard", required: "iso4762", actual: "DIN 912", status: "match" },
      { key: "material", required: "steel", status: "missing" },
    ]);

    // Fine vs coarse pitch must NOT falsely match, even when one side omits pitch.
    expect(specDiffs({ thread: "M4-0.7" }, { thread: "M4-0.5" })[0]?.status).toBe("mismatch");
    expect(specDiffs({ thread: "M4" }, { thread: "M4-0.5" })[0]?.status).toBe("mismatch");
    expect(specDiffs({ thread: "M3-0.35" }, { thread: "M3" })[0]?.status).toBe("mismatch");
    expect(specDiffs({ thread: "M3-0.35" }, { thread: "M3-0.35" })[0]?.status).toBe("match");
  });

  it("does not flag a primary url/price listing without recorded specs for review", () => {
    const screw: Bought = {
      name: "M4x16 SHCS",
      count: 4,
      url: "https://shop.example/m4x16",
      price: 6.99,
      pack: 20,
      specs: { thread: "M4-0.7", length_mm: 16, kind: "SHCS", standard: "iso4762" },
    };
    const offer = activeOffer(screw);
    expect(offer.needsReview).toBe(false);
    expect(offer.excludedFromTotal).toBe(false);
    expect(offer.pack).toBe(20);
  });

  it("excludes unapproved spec-mismatched listings from totals until approved, and honors user store picks", () => {
    const screw: Bought = {
      name: "M4x16 SHCS",
      count: 4,
      specs: { thread: "M4-0.7", length_mm: 16 },
      listings: [
        { id: "bad", market: "AliExpress", url: "https://aliexpress.example/1", price: 1.99, pack: 25, specs: { thread: "M4-0.7", length_mm: 12 } },
        { id: "amz", market: "Amazon", url: "https://amazon.example/2", price: 6.99, pack: 20, specs: { thread: "M4-0.7", length_mm: 16 } },
      ],
    };

    const auto = activeOffer(screw);
    expect(auto.listing?.id).toBe("amz");
    expect(auto.excludedFromTotal).toBe(false);
    expect(auto.needsReview).toBe(false);

    const pickedBad = activeOffer(screw, { picked: { "M4x16 SHCS": "bad" } });
    expect(pickedBad.listing?.id).toBe("bad");
    expect(pickedBad.excludedFromTotal).toBe(true);
    expect(pickedBad.needsReview).toBe(true);

    const approvedBad = activeOffer(screw, {
      picked: { "M4x16 SHCS": "bad" },
      verdicts: { [verdictKey("M4x16 SHCS", "bad")]: "approved" },
    });
    expect(approvedBad.listing?.id).toBe("bad");
    expect(approvedBad.excludedFromTotal).toBe(false);
    expect(approvedBad.needsReview).toBe(false);
  });

  it("reads and validates persisted BomChoices from document JSON", () => {
    expect(readBomChoices(null)).toBeUndefined();
    expect(readBomChoices([])).toBeUndefined();
    expect(readBomChoices({ picked: { a: "" }, verdicts: { b: "bogus" } })).toBeUndefined();
    expect(
      readBomChoices({
        picked: { "M4x16 SHCS": "amz", bad: 42 },
        verdicts: { "M4x16 SHCS\0ali": "approved", invalid: "maybe" },
      }),
    ).toEqual({
      picked: { "M4x16 SHCS": "amz" },
      verdicts: { "M4x16 SHCS\0ali": "approved" },
    });
  });
});
