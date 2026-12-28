import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./cards";
import { doingOf, STILL } from "./doing";

let n = 0;
const call = (toolName: string, state: string, more: object = {}) => ({ type: `tool-${toolName}`, toolCallId: `c${n++}`, toolName, state, input: {}, ...more });
const answer = (...parts: object[]) => ({ id: "a", role: "assistant", parts }) as unknown as ChatMessage;
const edit = (content: string, state = "output-available") => call("write_file", state, { input: { path: "main.py", content } });
const built = (ok: boolean) => call("build_project", "output-available", { output: { ok } });

describe("doingOf", () => {
  it("says the step that runs, in the words of what it does to the part", () => {
    expect(doingOf(answer(edit("a", "input-available"))).said).toBe("Working on the part");
    expect(doingOf(answer(edit("a"), call("build_project", "input-available"))).said).toBe("Building");
    // The tool's own card says it (words.ts), and the stage the same.
    expect(doingOf(answer(call("check_motion", "input-available"))).said).not.toBe(STILL);
  });

  it("is still working between steps, before the first and where files are only read", () => {
    expect(doingOf(undefined).said).toBe(STILL);
    expect(doingOf({ id: "u", role: "user", parts: [] } as unknown as ChatMessage).said).toBe(STILL);
    expect(doingOf(answer(edit("a"))).said).toBe(STILL);
    expect(doingOf(answer(call("Read", "input-available"))).said).toBe(STILL);
  });

  it("waits for the person while a question or a permission stands, and no longer", () => {
    const asked = { type: "data-question", data: { id: "q1" } };
    expect(doingOf(answer(call("build_project", "input-available"), asked)).said).toBe("Waiting for your answer");
    expect(doingOf(answer(call("build_project", "input-available"), asked, { type: "data-question-settled", data: { id: "q1" } })).said).toBe("Building");
  });

  it("holds what was written since the last build that worked", () => {
    expect(doingOf(answer(edit("first"), built(true), edit("second"), built(false), edit("third"))).writing).toBe("second\n\nthird");
    expect(doingOf(answer(edit("first"), built(true))).writing).toBe("");
  });

  it("reads an edit's diff without the lines it takes away, and before it has one, not the text it replaces", () => {
    const hunks = [{ lines: [" keep", "-gone", "+new"] }];
    expect(doingOf(answer(call("Edit", "output-available", { output: { diffs: [{ hunks }] } }))).writing).toBe("keep\nnew");
    expect(doingOf(answer(call("Edit", "input-available", { input: { file_path: "main.py", old_string: "was", new_string: "is" } }))).writing).toBe("is");
  });
});
