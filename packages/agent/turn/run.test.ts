import { afterEach, describe, expect, it, vi } from "vitest";
import { runSignal, startRun, withRun } from "./run";

afterEach(() => vi.useRealTimers());

describe("startRun", () => {
  it("ends at the deadline and says so", () => {
    vi.useFakeTimers();
    const run = startRun(undefined, 1000);
    vi.advanceTimersByTime(999);
    expect(run.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(run.signal.aborted).toBe(true);
    expect(run.cut()).toEqual({ status: "timeout", message: "reached the 1 s turn limit" });
    run.dispose();
  });

  it("has no deadline when none is given", () => {
    vi.useFakeTimers();
    const run = startRun(undefined, Infinity);
    vi.advanceTimersByTime(24 * 3600_000);
    expect(run.signal.aborted).toBe(false);
    run.dispose();
  });

  it("ends on Stop and says so, and the deadline after it changes nothing", () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const run = startRun(stop.signal, 1000);
    stop.abort();
    vi.advanceTimersByTime(2000);
    expect(run.signal.aborted).toBe(true);
    expect(run.cut()).toEqual({ status: "stopped" });
    run.dispose();
  });

  it("clears its timer and its Stop listener when disposed, on whatever path", () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const remove = vi.spyOn(stop.signal, "removeEventListener");
    const run = startRun(stop.signal, 1000);
    run.dispose();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    stop.abort();
    vi.advanceTimersByTime(2000);
    expect(run.signal.aborted).toBe(false);
  });

  it("starts already stopped when Stop came first", () => {
    const stop = new AbortController();
    stop.abort();
    const run = startRun(stop.signal, 1000);
    expect(run.signal.aborted).toBe(true);
    expect(run.cut()).toEqual({ status: "stopped" });
    run.dispose();
  });
});

describe("the run's scope", () => {
  it("hands its signal to the work it starts, and nothing outside it", async () => {
    const run = startRun(undefined, 10_000);
    expect(runSignal()).toBeUndefined();
    await withRun(run, async () => {
      await Promise.resolve();
      expect(runSignal()).toBe(run.signal);
    });
    run.dispose();
  });
});
