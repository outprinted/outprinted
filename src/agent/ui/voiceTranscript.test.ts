import { describe, expect, it } from "vitest";
import { applyVoiceTranscript } from "@platform/agent/protocol.ts";

describe("applyVoiceTranscript", () => {
  it("merges streaming deltas per speaker role and commits canonical final text", () => {
    let lines = applyVoiceTranscript([], { type: "transcript-delta", role: "user", delta: "Make a " });
    lines = applyVoiceTranscript(lines, { type: "transcript-delta", role: "user", delta: "box" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "user", text: "Make a box", final: false });

    lines = applyVoiceTranscript(lines, { type: "transcript-done", role: "user", text: "Make a box." });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "user", text: "Make a box.", final: true });

    lines = applyVoiceTranscript(lines, { type: "transcript-delta", role: "assistant", delta: "Sure" });
    lines = applyVoiceTranscript(lines, { type: "transcript-done", role: "assistant", text: "Sure, building a box." });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ role: "assistant", text: "Sure, building a box.", final: true });
  });

  it("tracks item-keyed v3 transcripts independently", () => {
    let lines = applyVoiceTranscript([], { type: "transcript-delta", role: "user", itemId: "u1", delta: "Hello" });
    lines = applyVoiceTranscript(lines, { type: "transcript-delta", role: "assistant", itemId: "a1", delta: "Hi" });
    lines = applyVoiceTranscript(lines, { type: "transcript-done", role: "user", itemId: "u1", text: "Hello!" });
    expect(lines).toEqual([
      { id: "u1", role: "user", text: "Hello!", final: true },
      { id: "a1", role: "assistant", text: "Hi", final: false },
    ]);
  });
});
