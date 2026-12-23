import { describe, expect, it, vi } from "vitest";
import { bookkeeping, onTurn, runningTurn, turnRunsOn } from "./bookkeeping";
import type { ChatDoc } from "./conversations";

/** A document as the harness keeps it, and what its store was asked to write down. */
function setup(id: string) {
  const doc: ChatDoc = { id, turns: [] };
  const saved: Array<ChatDoc["turns"][number]["state"][]> = [];
  const book = bookkeeping<ChatDoc>(async (d) => void saved.push(d.turns.map((t) => t.state)));
  return { doc, saved, book };
}

describe("a document's turn records", () => {
  it("puts a turn on record as it starts, closes it when it ends, writes each down and tells who listens", () => {
    const { doc, saved, book } = setup("records-a");
    const heard: Array<[string, boolean]> = [];
    const off = onTurn((id, running) => heard.push([id, running]));
    book.startTurn(doc, "t1", "anthropic/claude-opus-5-5", { effort: "high", asked: "[Image #1]  make the lip\n\nthicker" });
    expect(runningTurn(doc)).toMatchObject({ turn: "t1", model: "anthropic/claude-opus-5-5", effort: "high", state: "running", asked: "make the lip thicker" });
    expect(turnRunsOn("records-a")).toBe(true);
    book.recordProgress(doc, "t1", { usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } });
    const answer = `The lip is 0.8 mm now. ${"It snaps on. ".repeat(40)}`;
    book.finishTurn(doc, "t1", { answered: answer });
    off();
    expect(runningTurn(doc)).toBeUndefined();
    expect(turnRunsOn("records-a")).toBe(false);
    expect(doc.turns).toMatchObject([{ state: "completed", usage: { inputTokens: 10 } }]);
    expect(doc.turns[0].endedAt).toBeGreaterThanOrEqual(doc.turns[0].startedAt);
    // What History's header says of it: cut short at the end of a word.
    const kept = doc.turns[0].answered!.slice(0, -1);
    expect(doc.turns[0].answered).toMatch(/…$/);
    expect(kept.length).toBeLessThanOrEqual(300);
    expect(`${answer.slice(0, kept.length)}|${answer[kept.length]}`).toBe(`${kept}| `);
    expect(saved).toEqual([["running"], ["running"], ["completed"]]);
    expect(heard).toEqual([
      ["records-a", true],
      ["records-a", false],
    ]);
  });

  it("reports a turn a gone process left running as interrupted, and writes that down; one this process runs stays running", () => {
    const { doc, saved, book } = setup("records-b");
    doc.turns.push({ turn: "gone", model: "local/auto", startedAt: Date.now(), state: "running" });
    expect(runningTurn(doc)).toBeUndefined();
    book.startTurn(doc, "here", "local/auto");
    expect(book.turnRecords(doc).map((t) => [t.turn, t.state, t.error])).toEqual([
      ["gone", "interrupted", "The server stopped before this turn finished."],
      ["here", "running", undefined],
    ]);
    expect(saved.at(-1)).toEqual(["interrupted", "running"]);
    book.finishTurn(doc, "here", {});
  });

  it("gives a turn on record from before turns kept them what it was asked and answered, from the conversation, and writes that down once", () => {
    const { doc, saved, book } = setup("records-d");
    doc.turns.push({ turn: "old", model: "local/auto", startedAt: 1, endedAt: 2, state: "completed" }, { turn: "unanswered", model: "local/auto", startedAt: 3, endedAt: 4, state: "error" });
    const messages = [
      { role: "user", parts: [{ type: "text", text: "[Image #1]" }, { type: "file" }, { type: "text", text: "(1 reference image attached above.)" }], metadata: { display: "[Image #1] the case sits loose" } },
      { role: "assistant", parts: [{ type: "text", text: "Tightening the lip." }, { type: "tool-write_file" }, { type: "text", text: "The lip grips 0.2 mm tighter." }, { type: "data-notice" }], metadata: { turn: "old" } },
      { role: "user", parts: [{ type: "text", text: "and the camera?" }] },
    ];
    book.fillGists(doc, messages);
    expect(doc.turns.map((t) => [t.asked, t.answered])).toEqual([
      ["the case sits loose", "The lip grips 0.2 mm tighter."],
      [undefined, undefined],
    ]);
    expect(saved).toEqual([["completed", "error"]]);
    book.fillGists(doc, messages);
    expect(saved).toHaveLength(1);
  });

  it("keeps an answer's last words as they read, its Markdown's links, emphasis and code as text, and reads one kept before so", () => {
    const { doc, saved, book } = setup("records-e");
    const markdown = "## Done\n\nThe **Wera** handle is in `main.py`; open it [here](http://127.0.0.1:3301/?session=wera), and hole_spacing stays at 24.";
    const text = "Done: The Wera handle is in main.py; open it here, and hole_spacing stays at 24.";
    book.startTurn(doc, "t1", "local/auto");
    book.finishTurn(doc, "t1", { answered: markdown });
    expect(doc.turns[0].answered).toBe(text);
    doc.turns.push({ turn: "old", model: "local/auto", startedAt: 1, endedAt: 2, state: "completed", asked: "the handle", answered: "Open it [here](http://127.0.0.1:3301/api/se…" });
    book.fillGists(doc, []);
    expect(doc.turns.map((t) => t.answered)).toEqual([text, "Open it here"]);
    expect(saved).toHaveLength(3);
  });

  it("reads an answer's gist from its start, in time of what is kept, however long a line of it is", () => {
    const { doc, book } = setup("records-g");
    book.startTurn(doc, "t1", "local/auto");
    const started = performance.now();
    book.finishTurn(doc, "t1", { answered: `# Bracket${" ".repeat(80_000)}done\n\nThe bracket is built.` });
    // 10 s on the server's one thread when the whole line was read.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(doc.turns[0].answered).toBe("Bracket:");
  });

  it("keeps a code span's text as it was, and reads no answer kept as text again as Markdown", () => {
    const { doc, saved, book } = setup("records-f");
    book.startTurn(doc, "t1", "local/auto");
    book.finishTurn(doc, "t1", { answered: "Call `__init__` with `r**2`, then **build** it." });
    const text = "Call __init__ with r**2, then build it.";
    expect(doc.turns[0].answered).toBe(text);
    const writes = saved.length;
    // Each page that reads the conversation: the answer stays as it is, and nothing is written.
    book.fillGists(doc, []);
    book.fillGists(doc, []);
    expect(doc.turns[0].answered).toBe(text);
    expect(saved).toHaveLength(writes);
  });

  it("keeps the running turns when the module is evaluated again, as Vite does in dev", async () => {
    const { doc, book } = setup("records-c");
    book.startTurn(doc, "t1", "local/auto");
    vi.resetModules();
    const again = await import("./bookkeeping");
    expect(again.runningTurn(doc)?.turn).toBe("t1");
    expect(again.bookkeeping<ChatDoc>(async () => undefined).turnRecords(doc)[0].state).toBe("running");
    book.finishTurn(doc, "t1", {});
  });
});
