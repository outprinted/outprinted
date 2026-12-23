import { describe, expect, it, vi } from "vitest";
import { follow, liveTurn, openTurn, stopTurn } from "./live";

async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const c of stream as unknown as AsyncIterable<T>) out.push(c);
  return out;
}

describe("a document's live turn", () => {
  it("is read from its start by a reader who comes late, its deltas run together, and then as it goes on", async () => {
    const live = openTurn("doc-a", "t1");
    live.write({ type: "start" });
    live.write({ type: "text-start", id: "x" });
    live.write({ type: "text-delta", id: "x", delta: "Hel" });
    live.write({ type: "text-delta", id: "x", delta: "lo" });
    const late = readAll(follow("doc-a")!);
    live.write({ type: "text-delta", id: "x", delta: "!" });
    live.write({ type: "finish" });
    live.end();
    expect(await late).toEqual([{ type: "start" }, { type: "text-start", id: "x" }, { type: "text-delta", id: "x", delta: "Hello" }, { type: "text-delta", id: "x", delta: "!" }, { type: "finish" }]);
    expect(follow("doc-a")).toBeNull();
    expect(liveTurn("doc-a")).toBeUndefined();
  });

  it("goes on when a reader leaves, stops only when asked, and answers Stop once it has ended", async () => {
    const live = openTurn("doc-b", "t2", { id: "m", role: "user", parts: [{ type: "text", text: "a plate" }] });
    const first = follow("doc-b")!;
    await first.cancel();
    live.write({ type: "start" });
    expect(live.signal.aborted).toBe(false);
    expect(liveTurn("doc-b")).toMatchObject({ turn: "t2", asked: { role: "user" } });
    let answered = false;
    const stopped = stopTurn("doc-b").then((ok) => ((answered = true), ok));
    expect(live.signal.aborted).toBe(true);
    // Still winding down: Stop has not answered, so a message sent after it would find the turn running.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(answered).toBe(false);
    live.end();
    expect(await stopped).toBe(true);
    expect(await stopTurn("doc-b")).toBe(false);
  });

  it("a turn that ends after the next one opened leaves the next one live", () => {
    const old = openTurn("doc-c", "t3");
    openTurn("doc-c", "t4");
    old.end();
    expect(liveTurn("doc-c")?.turn).toBe("t4");
  });

  it("is stopped from the module evaluated again, as Vite does in development when a file changes", async () => {
    const live = openTurn("doc-d", "t5");
    vi.resetModules();
    const again = await import("./live");
    const stopped = again.stopTurn("doc-d");
    expect(live.signal.aborted).toBe(true);
    live.end();
    expect(await stopped).toBe(true);
  });

  it("coalesces transient data-status updates with the same id for late readers", async () => {
    const live = openTurn("doc-e", "t6");
    live.write({ type: "start" });
    live.write({ type: "data-status", id: "gate-0", data: { text: "Checking the part…" } });
    live.write({ type: "data-status", id: "gate-0", data: { text: "Checking parameters…" } });
    const late = readAll(follow("doc-e")!);
    live.write({ type: "data-status", id: "gate-0", data: { text: "" } });
    live.write({ type: "finish" });
    live.end();
    expect(await late).toEqual([
      { type: "start" },
      { type: "data-status", id: "gate-0", data: { text: "Checking parameters…" } },
      { type: "data-status", id: "gate-0", data: { text: "" } },
      { type: "finish" },
    ]);
  });
});
