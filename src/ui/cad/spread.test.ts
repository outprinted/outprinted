import { describe, expect, it } from "vitest";
import { spread, type Work } from "./spread";

/** `n` pieces of work, each said as it is done and long enough to be a go by itself. */
function* counted(n: number, said: number[]): Work<number> {
  for (let i = 0; i < n; i++) {
    for (const until = performance.now() + 15; performance.now() < until; );
    said.push(i);
    yield;
  }
  return said.length;
}
const later = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("work spread between frames", () => {
  it("comes to what it does at once, with the page free in between", async () => {
    const said: number[] = [];
    let free = 0;
    let done = false;
    const work = spread(counted(6, said), () => true, new AbortController().signal).finally(() => (done = true));
    expect(said).toEqual([]);
    while (!done) {
      await later();
      free++;
    }
    expect(await work).toBe(6);
    expect(free).toBeGreaterThan(2);
  });

  it("stops where it is left off, and says what went wrong in it", async () => {
    const said: number[] = [];
    const stop = new AbortController();
    void spread(counted(50, said), () => true, stop.signal);
    await later(40);
    stop.abort();
    const then = said.length;
    await later(60);
    expect(said.length).toBe(then);
    expect(then).toBeLessThan(50);
    const broken = function* (): Work<void> {
      yield;
      throw new Error("no such piece");
    };
    await expect(spread(broken(), () => false, new AbortController().signal)).rejects.toThrow("no such piece");
  });

  it("runs a generator's finally cleanup when aborted mid-yield", async () => {
    let cleaned = false;
    let started = false;
    let settled = false;
    const stop = new AbortController();
    const work = function* (): Work<void> {
      try {
        started = true;
        for (const until = performance.now() + 10; performance.now() < until; );
        yield;
        for (const until = performance.now() + 10; performance.now() < until; );
        yield;
      } finally {
        cleaned = true;
      }
    };
    void spread(work(), () => false, stop.signal).then(() => (settled = true));
    while (!started) await later(5);
    expect(cleaned).toBe(false);
    stop.abort();
    expect(cleaned).toBe(true);
    await later(30);
    expect(settled).toBe(false);
  });
});
