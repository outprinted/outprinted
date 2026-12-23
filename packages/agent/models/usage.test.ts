import { describe, expect, it } from "vitest";
import { addUsage, emptyUsage } from "./usage";

describe("token counts", () => {
  it("starts at zero and sums usage across calls including optional 1h cache writes", () => {
    const a = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 1, reasoningTokens: 3 };
    const b = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 2, cacheWrite1hTokens: 2, reasoningTokens: 1 };
    expect(addUsage(emptyUsage(), a)).toEqual({ ...a, cacheWrite1hTokens: 0 });
    expect(addUsage(a, b)).toEqual({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3, cacheWrite1hTokens: 2, reasoningTokens: 4 });
  });
});
