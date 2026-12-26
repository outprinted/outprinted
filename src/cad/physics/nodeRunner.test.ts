import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { block, scene, trial } from "./blocks.testing";
import { checkInitialPenetrations, overlapsAtStart, runHeadlessTrials } from "./nodeRunner";
import type { CompiledPhysicsScene } from "./types";

/** Blocks heaped up in a pyramid, which come down and take the solver seconds. */
const heap = (rows = 6): CompiledPhysicsScene =>
  scene(Array.from({ length: rows }, (_, row) => Array.from({ length: rows - row }, (_, k) => block(`b${row}_${k}`, [40, 40, 40], [(k - (rows - row) / 2) * 42, 0, 20 + row * 40.2], 60))).flat());

describe("trials on the server", () => {
  it("leave it free to answer while they run", { timeout: 60_000 }, async () => {
    const server = createServer((_, res) => res.end("here"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    let running = true;
    const from = performance.now();
    const run = runHeadlessTrials(heap(), [trial("bump", "b0_0", { forceN: 60, durationMs: 60, runMs: 6000 })]).finally(() => (running = false));
    let slowest = 0;
    let answers = 0;
    while (running) {
      const asked = performance.now();
      expect(await (await fetch(url)).text()).toBe("here");
      slowest = Math.max(slowest, performance.now() - asked);
      answers++;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    server.close();
    const [report] = await run;
    expect(report!.maxDisplacementMm).toBeGreaterThan(5);
    // Long enough that a server that ran it itself would have been seen to stop.
    expect(performance.now() - from).toBeGreaterThan(1500);
    expect(answers).toBeGreaterThan(20);
    expect(slowest).toBeLessThan(500);
  });

  it("come out the same several at a time, and say what is wrong with one without stopping the rest", async () => {
    const one = scene([block("a", [40, 40, 40], [0, 0, 20], 60)]);
    const push = trial("push", "a", { forceN: 3, durationMs: 100, runMs: 600 });
    const broken = { ...one, mjcf: "<mujoco><nothing/></mujoco>" };
    const [first, second, bad, overlap, start] = await Promise.allSettled([runHeadlessTrials(one, [push]), runHeadlessTrials(one, [push]), runHeadlessTrials(broken, [push]), overlapsAtStart(scene([block("a", [40, 40, 40], [0, 0, 20], 60), block("b", [40, 40, 40], [30, 0, 20], 60)]), 1), checkInitialPenetrations(one)]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ status: "fulfilled", value: [{ name: "push" }] });
    expect(bad.status).toBe("rejected");
    expect(overlap).toMatchObject({ value: [{ penetrationMm: expect.closeTo(10, 0) }] });
    expect(start).toMatchObject({ value: { initialPenetrations: [], posePenetrations: { cad: [] } } });
    expect(await runHeadlessTrials(one, [push])).toEqual((first as PromiseFulfilledResult<unknown>).value);
  });

  it("times out a stalled solver, terminates its worker, and keeps the pool healthy", { timeout: 30_000 }, async () => {
    const one = scene([block("a", [40, 40, 40], [0, 0, 20], 60)]);
    const push = trial("push", "a", { forceN: 3, durationMs: 100, runMs: 600 });
    // Warm up a worker so the timeout fires during simulation rather than worker startup.
    const baseline = await runHeadlessTrials(one, [push]);
    const stalled = runHeadlessTrials(heap(), [trial("bump", "b0_0", { forceN: 60, durationMs: 60, runMs: 6000 })], { timeoutMs: 80 });
    await expect(stalled).rejects.toThrow(/timed out after 80 ms on trial "bump" \(0\/1 completed\)/);
    // The pool frees the timed-out worker slot and runs subsequent trials cleanly on a fresh worker.
    expect(await runHeadlessTrials(one, [push])).toEqual(baseline);
  });

  it("applies timeoutMs per trial so a healthy multi-trial batch exceeding one timeout window succeeds", { timeout: 30_000 }, async () => {
    const medium = heap(4);
    const makeTrial = (name: string) => trial("bump", "b0_0", { id: name, name, forceN: 60, durationMs: 60, settleMs: 0, runMs: 900 });
    // Warm up worker and measure one trial's actual wall-clock duration so the cap stays deterministic across machines.
    await runHeadlessTrials(medium, [makeTrial("warm")]);
    const t0 = performance.now();
    await runHeadlessTrials(medium, [makeTrial("measure")]);
    const singleMs = performance.now() - t0;
    const timeoutMs = Math.max(80, Math.round(singleMs * 2.2));
    const batch = [makeTrial("t1"), makeTrial("t2"), makeTrial("t3"), makeTrial("t4")];
    const start = performance.now();
    const reports = await runHeadlessTrials(medium, batch, { timeoutMs });
    const elapsedMs = performance.now() - start;
    expect(reports.map((r) => r.name)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(elapsedMs).toBeGreaterThan(timeoutMs);
  });

  it("reports completed trial count when a later trial in a batch stalls, and keeps the pool healthy", { timeout: 30_000 }, async () => {
    const one = scene([block("a", [40, 40, 40], [0, 0, 20], 60)]);
    const push = trial("push", "a", { forceN: 3, durationMs: 100, runMs: 600 });
    const baseline = await runHeadlessTrials(one, [push]);
    const big = heap();
    const quick = trial("bump", "b0_0", { id: "quick", name: "quick", forceN: 60, durationMs: 60, settleMs: 0, runMs: 100 });
    const stalled = trial("bump", "b0_0", { id: "stalled", name: "stalled", forceN: 60, durationMs: 60, settleMs: 0, runMs: 6000 });
    const t0 = performance.now();
    await runHeadlessTrials(big, [quick]);
    const quickMs = performance.now() - t0;
    const timeoutMs = Math.max(120, Math.round(quickMs * 3.5));
    await expect(runHeadlessTrials(big, [quick, stalled], { timeoutMs })).rejects.toThrow(
      new RegExp(`timed out after ${timeoutMs} ms on trial "stalled" \\(1/2 completed\\)`),
    );
    expect(await runHeadlessTrials(one, [push])).toEqual(baseline);
  });

  it("does not fire a stale timer on a subsequent job after a fast job finishes, and cleans up postMessage errors", { timeout: 30_000 }, async () => {
    const one = scene([block("a", [40, 40, 40], [0, 0, 20], 60)]);
    const fast = trial("push", "a", { forceN: 3, durationMs: 50, settleMs: 0, runMs: 100 });
    // Warm up a worker and calibrate a tight cap above one fast run so it finishes cleanly under CI load.
    const baseline = await runHeadlessTrials(one, [fast]);
    const tFast = performance.now();
    await runHeadlessTrials(one, [fast]);
    const shortCap = Math.max(120, Math.round((performance.now() - tFast) * 4));
    expect(await runHeadlessTrials(one, [fast], { timeoutMs: shortCap })).toEqual(baseline);
    // Immediately run a longer job (> shortCap) on the warm worker; the cleared/guarded prior timer must not fire.
    const heavy = heap(5);
    const longer = trial("bump", "b0_0", { forceN: 60, durationMs: 60, settleMs: 0, runMs: 2500 });
    const t0 = performance.now();
    const [report] = await runHeadlessTrials(heavy, [longer], { timeoutMs: 10_000 });
    expect(report!.name).toBe("bump");
    expect(performance.now() - t0).toBeGreaterThan(shortCap);
    // Non-cloneable payload makes postMessage throw synchronously; the pool must reject cleanly and stay healthy.
    const uncloneable = { ...one, bad: () => undefined } as unknown as CompiledPhysicsScene;
    await expect(runHeadlessTrials(uncloneable, [fast], { timeoutMs: 50 })).rejects.toThrow();
    expect(await runHeadlessTrials(one, [fast])).toEqual(baseline);
  });
});
