import { describe, expect, it } from "vitest";
import { priced } from "./price";
import type { Usage } from "./usage";

describe("a turn's list price", () => {
  // Opus 5.5's list price: $4 in, $20 out, $0.20 cache read, $5 cache write per million.
  const turn = { inputTokens: 27_904, outputTokens: 2_183, cacheReadTokens: 11_508, cacheWriteTokens: 0, reasoningTokens: 0 };
  /** The turn's price, run on one model. */
  const on = (usage: Usage, model = "claude/claude-opus-5-5") => priced([{ model, usage }]);

  it("counts each token in one row, so the rows add up to the total", () => {
    const p = on(turn)!;
    const row = (label: string) => p.rows.find((r) => r.label === label)!;
    // Cached input is not charged again as plain input.
    expect(row("Input").tokens).toBe(16_396);
    expect(row("Input").usd).toBeCloseTo(0.065584, 6);
    expect(row("Cache read").usd).toBeCloseTo(0.0023016, 6);
    expect(row("Output").usd).toBeCloseTo(0.04366, 6);
    expect(p.usd).toBeCloseTo(p.rows.reduce((a, r) => a + r.usd, 0), 9);
    expect(p.usd).toBeCloseTo(0.1115456, 6);
  });

  it("takes cache writes and reasoning out of the plain input and output they are counted in", () => {
    const p = on({ ...turn, cacheWriteTokens: 10_000, reasoningTokens: 1_000 })!;
    const row = (label: string) => p.rows.find((r) => r.label === label)!;
    expect(row("Input").tokens).toBe(6_396);
    expect(row("Cache write").usd).toBeCloseTo(0.05, 6);
    expect(row("Output").tokens).toBe(1_183);
    // No reasoning price of its own: it costs what output does.
    expect(row("Reasoning").usd).toBeCloseTo(0.02, 6);
  });

  it("prices cache writes kept for an hour at twice the input price, apart from the five-minute ones", () => {
    const p = on({ ...turn, cacheWriteTokens: 3_000, cacheWrite1hTokens: 2_000 })!;
    const row = (label: string) => p.rows.find((r) => r.label === label)!;
    expect(row("Cache write").tokens).toBe(1_000);
    expect(row("Cache write").usd).toBeCloseTo(0.005, 6);
    expect(row("Cache write, 1 h").usd).toBeCloseTo(0.016, 6);
    expect(p.usd).toBeCloseTo(p.rows.reduce((a, r) => a + r.usd, 0), 9);
  });

  it("has no price for a model the catalog does not list, nor for a turn one of whose models it does not list", () => {
    expect(on(turn, "local/unknown-model")).toBeUndefined();
    expect(priced([{ model: "claude/claude-opus-5-5", usage: turn }, { model: "local/unknown-model", usage: turn }])).toBeUndefined();
  });
});
