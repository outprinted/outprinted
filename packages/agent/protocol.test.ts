import { describe, expect, it } from "vitest";
import { applyStreamChunk, attachTurns, createStreamState, getToolName, isToolUIPart, messageFiles, messageText, readSseChunks, streamResponse, type UIMessageChunk, userParts } from "./protocol";

describe("attachments named in a message", () => {
  const png = "data:image/png;base64,AA";
  const mp4 = "data:video/mp4;base64,AA";

  it("come back from the message with the names they were sent under, the names not taken for words", () => {
    // [Image #2] was removed before sending: the names left keep their numbers.
    const files = [
      { url: png, label: "[Image #1]" },
      { url: mp4, label: "[Video #1]" },
      { url: png, label: "[Image #3]" },
    ];
    const message = { parts: userParts("the handle of [Image #3]", files) };
    expect(messageText(message)).toBe("the handle of [Image #3]");
    expect(messageFiles(message)).toEqual(files);
  });

  it("are named in order, each kind on its own, when the message came without names", () => {
    const message = { parts: [{ type: "text", text: "[Image #1]" }, { type: "file", mediaType: "image/jpeg", url: png }, { type: "file", mediaType: "video/mp4", url: mp4 }, { type: "file", mediaType: "image/jpeg", url: png }] };
    expect(messageFiles(message).map((f) => f.label)).toEqual(["[Image #1]", "[Video #1]", "[Image #2]"]);
    // A message that is nothing but a name for a picture has no words.
    expect(messageText(message)).toBe("");
  });
});

describe("the thread read back for the panel", () => {
  it("gives answers the id, model and effort of the turn that was running when they were written; the rest are left as they were", () => {
    const turns = [
      { turn: "t1", model: "proxy/model-a", startedAt: Date.parse("2026-09-17T17:43:57Z"), endedAt: Date.parse("2026-09-17T17:49:52Z") },
      { turn: "t2", model: "proxy/model-b", effort: "high", startedAt: Date.parse("2026-09-17T17:49:53Z"), endedAt: Date.parse("2026-09-17T17:51:04Z") },
    ];
    const messages = [
      { role: "user", parts: [], metadata: { createdAt: "2026-09-17T17:43:57.564Z" } },
      { role: "assistant", parts: [], metadata: { createdAt: "2026-09-17T17:44:07.445Z" } },
      { role: "assistant", parts: [], metadata: { createdAt: "2026-09-17T17:50:53.623Z" } },
      { role: "assistant", parts: [], metadata: { turn: "kept", createdAt: "2026-09-17T17:50:53.623Z" } },
      { role: "assistant", parts: [], metadata: { createdAt: "2026-09-18T09:00:00Z" } },
    ];
    const read = attachTurns(messages, turns);
    expect(read.map((m) => (m.metadata as { turn?: string }).turn)).toEqual([undefined, "t1", "t2", "kept", undefined]);
    expect(read[1].metadata).toMatchObject({ model: "proxy/model-a" });
    expect(read[1].metadata).not.toHaveProperty("effort");
    expect(read[2].metadata).toMatchObject({ model: "proxy/model-b", effort: "high" });
    for (const i of [0, 3, 4]) expect(read[i]).toBe(messages[i]);
    // A turn started the moment the one before ended — the next one, from a queued message — keeps its answer, written within the slack of the one before.
    const [, next] = attachTurns([{ role: "user", parts: [], metadata: { createdAt: "2026-09-17T17:49:53.100Z" } }, { role: "assistant", parts: [], metadata: { createdAt: "2026-09-17T17:49:55Z" } }], turns);
    expect(next.metadata).toMatchObject({ turn: "t2" });
  });

  it("leaves the harness's notes out and shows a turn's answer, stored a message per stretch between notes, as one", () => {
    const turns = [{ turn: "t1", startedAt: Date.parse("2026-09-30T10:00:00Z"), endedAt: Date.parse("2026-09-30T10:05:00Z") }];
    const at = (s: number) => new Date(Date.parse("2026-09-30T10:00:00Z") + s * 1000).toISOString();
    const read = attachTurns(
      [
        { role: "user", parts: ["(Renders of the CURRENT model…)"], metadata: { createdAt: at(0), note: true } },
        { role: "user", parts: ["make a cube"], metadata: { createdAt: at(0) } },
        { role: "assistant", parts: ["write_file"], metadata: { createdAt: at(1) } },
        { role: "user", parts: ["(The project was built…)"], metadata: { createdAt: at(2), note: true } },
        { role: "assistant", parts: ["done"], metadata: { createdAt: at(3) } },
      ],
      turns,
    );
    expect(read.map((m) => [m.role, m.parts])).toEqual([
      ["user", ["make a cube"]],
      ["assistant", ["write_file", "done"]],
    ]);
    expect(read[1].metadata).toMatchObject({ turn: "t1" });
  });

  it("puts back how a turn ended, which is no message: at the end of its answer, or alone when it has none", () => {
    const at = (s: number) => new Date(Date.parse("2026-10-13T10:00:00Z") + s * 1000).toISOString();
    const ms = (s: number) => Date.parse(at(s));
    const stopped = { level: "stopped" as const, text: "Stopped here." };
    const failed = { level: "error" as const, text: "The provider refused the request." };
    const read = attachTurns(
      [
        { role: "user", parts: ["make a cube"], metadata: { createdAt: at(0) } },
        { role: "assistant", parts: ["write_file"], metadata: { createdAt: at(1) } },
        { role: "user", parts: ["(The project was built…)"], metadata: { createdAt: at(2), note: true } },
        { role: "assistant", parts: ["execute_command"], metadata: { createdAt: at(3) } },
        { role: "user", parts: ["and a hole"], metadata: { createdAt: at(20) } },
        { role: "user", parts: ["thanks"], metadata: { createdAt: at(40) } },
        { role: "assistant", parts: ["welcome"], metadata: { createdAt: at(41) } },
        { role: "user", parts: ["go on"], metadata: { createdAt: at(60) } },
        { role: "assistant", parts: ["done"], metadata: { createdAt: at(62) } },
      ],
      [
        { turn: "t1", startedAt: ms(0), endedAt: ms(10), notice: stopped },
        { turn: "t2", model: "proxy/model-a", startedAt: ms(20), endedAt: ms(21), notice: failed },
        { turn: "t3", startedAt: ms(40), endedAt: ms(42) },
        { turn: "t4", startedAt: ms(60), endedAt: ms(63) },
      ],
    );
    expect(read.map((m) => [m.role, m.parts])).toEqual([
      ["user", ["make a cube"]],
      ["assistant", ["write_file", "execute_command", { type: "data-notice", data: stopped }]],
      ["user", ["and a hole"]],
      ["assistant", [{ type: "data-notice", data: failed }]],
      ["user", ["thanks"]],
      ["assistant", ["welcome"]],
      ["user", ["go on"]],
      ["assistant", ["done"]],
    ]);
    // Written when its turn ended, as a stored message is.
    expect(read[3].metadata).toMatchObject({ turn: "t2", model: "proxy/model-a", createdAt: at(21) });
  });
});

describe("SSE stream encoding and chunk assembly", () => {
  it("encodes UIMessageChunks to SSE and folds them back into an assistant message in order", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "m1", messageMetadata: { turn: "t1" } },
      { type: "message-metadata", messageMetadata: { model: "acp/claude/opus" } },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "plan " },
      { type: "reasoning-delta", id: "r1", delta: "first" },
      { type: "reasoning-end", id: "r1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "build_project", dynamic: true },
      { type: "tool-input-available", toolCallId: "c1", toolName: "build_project", input: { document: "d1" }, dynamic: true },
      { type: "tool-output-available", toolCallId: "c1", output: { ok: true }, dynamic: true },
      { type: "tool-input-available", toolCallId: "c2", toolName: "check_motion", input: {} },
      { type: "tool-output-error", toolCallId: "c2", errorText: "failed" },
      { type: "data-notice", data: { level: "info", text: "note" } },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Done." },
      { type: "text-end", id: "t1" },
      { type: "finish", messageMetadata: { effort: "high" } },
    ];
    const res = streamResponse(
      new ReadableStream<UIMessageChunk>({
        start(c) {
          for (const ch of chunks) c.enqueue(ch);
          c.close();
        },
      }),
    );
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const state = createStreamState();
    await readSseChunks(res.body!, new AbortController().signal, (chunk) => {
      applyStreamChunk(state, chunk);
    });
    expect(state.message).toEqual({
      id: "m1",
      role: "assistant",
      metadata: { turn: "t1", model: "acp/claude/opus", effort: "high" },
      parts: [
        { type: "reasoning", text: "plan first", state: "done" },
        { type: "dynamic-tool", toolCallId: "c1", toolName: "build_project", state: "output-available", input: { document: "d1" }, output: { ok: true } },
        { type: "dynamic-tool", toolCallId: "c2", toolName: "check_motion", state: "output-error", input: {}, errorText: "failed" },
        { type: "data-notice", data: { level: "info", text: "note" } },
        { type: "text", text: "Done.", state: "done" },
      ],
    });
    const tools = state.message!.parts.filter(isToolUIPart);
    expect(tools.map(getToolName)).toEqual(["build_project", "check_motion"]);
  });

  it("throws on streamed error chunks", () => {
    const state = createStreamState();
    expect(() => applyStreamChunk(state, { type: "error", errorText: "boom" })).toThrow("boom");
  });
});
