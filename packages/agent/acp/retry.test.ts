import { describe, expect, it } from "vitest";
import { retryingOf, retryingWords } from "./retry";

/** Sample opencode retry update when a provider reports a model rate-limit cooldown. */
const cooling = {
  sessionUpdate: "session_info_update",
  _meta: {
    "opencode/retry": {
      attempt: 2,
      nextRetryAt: "2026-11-28T23:20:16.675Z",
      error: { type: "provider.rate-limit", message: 'All credentials for model gemini-3.8-flash-high are cooling down via provider antigravity (last error: {\n  "error": {\n    "code": 429' },
    },
  },
} as never;

describe("a model call the agent tries again", () => {
  it("is said with the provider's first line and when the next try is", () => {
    const r = retryingOf(cooling)!;
    expect(r.why).toBe("All credentials for model gemini-3.8-flash-high are cooling down via provider antigravity");
    expect(retryingWords("opencode", r, Date.parse("2026-11-28T23:19:46.675Z"))).toBe(
      "The model refused opencode's call: All credentials for model gemini-3.8-flash-high are cooling down via provider antigravity. opencode keeps trying again by itself (next in 30 s); Stop ends the turn.",
    );
    expect(retryingWords("opencode", r, Date.parse("2026-11-28T23:15:16.675Z"))).toContain("(next in 5 min)");
  });

  it("is none in an update that says no try again: a title, Claude Code's windows", () => {
    expect(retryingOf({ sessionUpdate: "session_info_update", title: "A cube" } as never)).toBeUndefined();
    expect(retryingOf({ sessionUpdate: "usage_update", used: 1, size: 2, _meta: { "_claude/rateLimit": { status: "rejected" } } } as never)).toBeUndefined();
  });
});
