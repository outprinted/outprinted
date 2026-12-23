import { describe, expect, it } from "vitest";
import { outcomeNotice, recordNotice } from "./outcome";

const words = { stopped: "Stopped.", timeout: (limit: string) => `Stopped at the ${limit} limit.`, incomplete: (unmet: string) => `Unfinished: ${unmet}.`, unchecked: "Not all of it was checked:" };
const said = (o: Parameters<typeof outcomeNotice>[1], timeoutMs = 600_000) => outcomeNotice(words, o, { timeoutMs })?.text;

describe("a turn's outcome for the reader", () => {
  it("is the domain's sentence, with the deadline or what was left unmet filled in; nothing for a completed turn", () => {
    expect(said({ status: "completed" })).toBeUndefined();
    expect(said({ status: "stopped" })).toBe("Stopped.");
    expect(said({ status: "timeout" })).toBe("Stopped at the 10-minute limit.");
    expect(said({ status: "timeout" }, 90_000)).toBe("Stopped at the 90-second limit.");
    expect(said({ status: "incomplete", message: "the folder has not been built" })).toBe("Unfinished: the folder has not been built.");
    expect(said({ status: "error", message: "The provider refused the request." })).toBe("The provider refused the request.");
  });

  it("tells the person of a completed turn what its checks did not reach, and not as a failure", () => {
    const outcome = { status: "completed", details: "parametric: 2 of 40 not built\nmotion: the door not checked" } as const;
    expect(outcomeNotice(words, outcome, { timeoutMs: 1 })).toEqual({ level: "info", text: "Not all of it was checked:\n- parametric: 2 of 40 not built\n- motion: the door not checked" });
    expect(recordNotice(words, { turn: "t", model: "m", startedAt: 0, endedAt: 1, state: "completed", details: outcome.details })).toEqual(outcomeNotice(words, outcome, { timeoutMs: 1 }));
  });

  it("is the same notice read off the turn's record as the stream ended with, and none where no stream said one", () => {
    const record = { turn: "t", model: "anthropic/claude-opus-5-5", startedAt: 0, endedAt: 1 };
    const ended: Array<[Parameters<typeof outcomeNotice>[1], Partial<Parameters<typeof recordNotice>[1]>]> = [
      [{ status: "stopped" }, { state: "stopped" }],
      [{ status: "timeout", message: "reached the 90 s turn limit" }, { state: "timeout", error: "reached the 90 s turn limit", limitMs: 90_000 }],
      [{ status: "incomplete", reason: "no-build", message: "the build failed", details: "main.py, line 3\nno top-level object" }, { state: "incomplete", reason: "no-build", error: "the build failed", details: "main.py, line 3\nno top-level object" }],
      [{ status: "error", reason: "provider", message: "The provider refused the request." }, { state: "error", reason: "provider", error: "The provider refused the request." }],
    ];
    for (const [outcome, kept] of ended) expect(recordNotice(words, { ...record, state: "completed", ...kept }), outcome.status).toEqual(outcomeNotice(words, outcome, { timeoutMs: 90_000 }));
    expect(recordNotice(words, { ...record, state: "stopped" })).toEqual({ level: "stopped", text: "Stopped." });
    expect(recordNotice(words, { ...record, state: "incomplete", error: "the build failed", details: "a\nb" })).toEqual({ level: "error", text: "Unfinished: the build failed.\n- a\n- b" });
    // Completed, still running, lost with the server, or ended at a limit a record from before it was kept does not name.
    for (const kept of [{ state: "completed" }, { state: "running" }, { state: "interrupted", error: "The server stopped before this turn finished." }, { state: "timeout", error: "reached the 90 s turn limit" }] as const) expect(recordNotice(words, { ...record, ...kept }), kept.state).toBeUndefined();
  });
});
