import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { ahead } from "./ahead";
import { boxFolders, type Job, rendersAtOnce, run } from "./box";
import { computesAsCountedOn, job, makesAsCountedOn, runsAsCountedOn, SHELL } from "./box.testing";
import { runsAtOnce } from "./direct";
import { CAD_GEOMETRY } from "../../cad/box.testing";

runsAsCountedOn();
computesAsCountedOn(CAD_GEOMETRY);
makesAsCountedOn(CAD_GEOMETRY);

describe.runIf(SHELL)("work nobody asked for, beside work someone waits on", () => {
  const said = (out: string) => Number(out.trim().split("\n").at(-1)) / 1e6;

  it("asks the engine for nothing while a job someone waits on is in flight, nor for a quarter of a second after it ended; and ends as stopped where its work ends meanwhile", async () => {
    const asked = run(job("sleep 0.5; date +%s%N"));
    await new Promise((r) => setTimeout(r, 100));
    const made = ahead(new AbortController().signal, () => run(job("date +%s%N", { now: false })));
    const ended = new AbortController();
    const dropped = ahead(ended.signal, () => run(job("date +%s%N", { now: false })));
    ended.abort();
    const [a, m, d] = await Promise.all([asked, made, dropped]);
    expect(said(m.stdout) - said(a.stdout)).toBeGreaterThanOrEqual(200);
    expect([d.end, d.stdout]).toEqual(["stopped", ""]);
  });
});

describe.runIf(SHELL)("a run's folder", () => {
  // Exclusive while in flight so concurrent runs never collide on scratch files or write-growth accounting (box.ts Job `run`).
  it("is its own while it runs: a second run in it is refused, and it is taken again once the first has ended", async () => {
    const first = job("sleep 0.3");
    const running = run(first);
    await expect(run(job("true", { run: first.run }))).rejects.toThrow(/folder of a run in flight/);
    expect((await running).end).toBe("exited");
    expect((await run(job("true", { run: first.run }))).end).toBe("exited");
  });
});

describe("this machine's line", () => {
  const timed = (more: Pick<Job, "kind" | "now" | "alone">) => run(job("date +%s%N; sleep 0.4; date +%s%N", { now: false, ...more })).then((ran) => ran.stdout.trim().split("\n").map(Number) as [number, number]);
  const atOnce = (spans: Array<[number, number]>) => Math.max(...spans.map(([began]) => spans.filter(([b, e]) => b <= began && began < e).length));
  const renders = rendersAtOnce();

  it.runIf(SHELL)("runs one job that runs alone at a time (print's slice)", async () => {
    expect(atOnce(await Promise.all([1, 2, 3].map(() => timed({ kind: "slice", alone: true }))))).toBe(1);
  });

  it.runIf(SHELL)("runs a batch's renders as many at a time as it says, and a render someone waits on at once", async () => {
    const batch = Array.from({ length: renders + 2 }, () => timed({ kind: "render" }));
    const waited = timed({ kind: "render", now: true });
    const spans = await Promise.all(batch);
    expect(atOnce(spans)).toBe(renders);
    const firstEnd = Math.min(...spans.map(([, ended]) => ended));
    expect((await waited)[0]).toBeLessThan(firstEnd);
  });

  it("is half a machine's threads long, no longer than its memory holds at 4 GB a run, and never none", () => {
    const GB = 1024 ** 3;
    const machines: Array<[number, number]> = [[16, 47 * GB], [64, 32 * GB], [8, 16 * GB], [1, 3 * GB], [16, 2 * GB]];
    expect(machines.map(([cores, memory]) => runsAtOnce(cores, memory))).toEqual([8, 8, 4, 1, 1]);
  });
});

describe("this machine's engine's folder", () => {
  it("is the one APP_ENGINE_FOLDER names (the desktop app's, in its home, which outlives the app), its runs and its languages' programs there", async () => {
    // Under /tmp on macOS: in its TMPDIR (/private/var/folders/…/T) the engine's socket's path, its name 16 hex digits, is past the 104 bytes a Unix socket's may take.
    const folder = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "cad-engine-folder-")));
    process.env.APP_ENGINE_FOLDER = folder;
    try {
      const { runs, languages } = await boxFolders();
      expect([relative(folder, runs).split(sep)[0], relative(folder, languages)]).toEqual(["runs", "languages"]);
    } finally {
      delete process.env.APP_ENGINE_FOLDER;
    }
  });
});
