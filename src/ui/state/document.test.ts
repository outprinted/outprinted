import { describe, expect, it } from "vitest";
import { oneAtATime } from "./document";

describe("the page's refresh", () => {
  it("during one request, a burst of events causes one more request, not one per event", async () => {
    const started: Array<() => void> = [];
    const refresh = oneAtATime(() => new Promise<void>((done) => started.push(done)));
    refresh();
    for (let i = 0; i < 5; i++) refresh();
    expect(started).toHaveLength(1);
    started[0]();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toHaveLength(2);
    started[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toHaveLength(2);
    // Idle again: the next event is a request of its own.
    refresh();
    expect(started).toHaveLength(3);
  });

  it("a failed request does not stop the next one", async () => {
    let calls = 0;
    const refresh = oneAtATime(async () => {
      calls++;
      throw new Error("offline");
    });
    refresh();
    await new Promise((r) => setTimeout(r, 0));
    refresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(2);
  });
});
