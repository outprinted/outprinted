import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ParsedMesh } from "../../cad/mesh/triangles";
import { writeObjects } from "../../cad/mesh/objects.testing";
import { type Done, type Job, madeAs, madeOfKept, run } from "./box";
import * as outputs from "./outputs";
import { processesNow } from "./processes.testing";
import type { After, Timed } from "./jobs";

/**
 * Shared test suites for local engine job execution (`run`), geometry compute
 * (`compute`), and follow-up `after` jobs (`makesAsCountedOn`).
 */

/** Geometry jobs supplied by CAD (`src/cad/box.testing.ts`) for box tests. */
export interface Geometry {
  cube: ParsedMesh;
  bytes(mesh: ParsedMesh | null): After<Uint8Array>;
  bytesHere(mesh: ParsedMesh): Promise<Uint8Array>;
  weigh(key: string): After<{ volume?: number; bodies?: number }>;
  count(key: string): After<{ triangles?: number }>;
}

const asked = <R>(j: After<R>): Promise<Timed<R>> => madeOfKept([j] as const).then(([done]) => done);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cad-box-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Whether this system has a POSIX shell for script jobs (Windows tests cover runs in engine.test.ts). */
export const SHELL = process.platform !== "win32";

/** A job that runs a shell script in a run folder of its own. */
export function job(script: string, more: Partial<Job> = {}): Job {
  const dir = mkdtempSync(join(scratch, "run-"));
  return { kind: "render", now: true, bin: "/bin/sh", args: ["-c", script], env: { PATH: "/usr/bin:/bin" }, run: dir, outputs: [], timeout: 20_000, maxOutput: 1024 * 1024, maxWritten: 64 * 1024 * 1024, ...more };
}

const mark = () => `600.${randomUUID().replace(/\D/g, "")}`;
const holders = (word: string): string[] => processesNow().flatMap((p) => (p.args.join(" ").includes(word) ? [p.args[0].split("/").pop()!] : []));
const pause = (ms: number) => new Promise((later) => setTimeout(later, ms));
async function running(word: string): Promise<boolean> {
  for (let i = 0; i < 40 && holders(word).length; i++) await pause(50);
  return holders(word).length > 0;
}
async function begun(word: string): Promise<boolean> {
  for (let i = 0; i < 200 && !holders(word).includes("sleep"); i++) await pause(25);
  return holders(word).includes("sleep");
}

const freshKey = () => createHash("sha256").update(randomUUID()).digest("hex");
const objectsOf = (cube: ParsedMesh) => writeObjects([{ name: "cube", mesh: cube }]);

export function runsAsCountedOn(): void {
  describe.runIf(SHELL)("local engine program runs", () => {
    it("runs a job in its folder, with its project's files beside it, and says how it ended", async () => {
      const tree = mkdtempSync(join(scratch, "tree-"));
      mkdirSync(join(tree, "lib"));
      writeFileSync(join(tree, "lib", "part.py"), "SIZE = 2\n");
      const j = job(`cat lib/part.py; echo oops >&2; echo whole > wrote.txt; mkdir -p out/deep; echo plate > out/deep/plate.gcode; pwd; exit 3`, { outputs: ["wrote.txt", "out"] });
      symlinkSync(join(tree, "lib"), join(j.run, "lib"));
      const ran = await run(j);
      expect(ran).toMatchObject({ end: "exited", code: 3, stdout: `SIZE = 2\n${j.run}\n`, stderr: "oops\n" });
      expect(readFileSync(join(j.run, "wrote.txt"), "utf8")).toBe("whole\n");
      expect(readFileSync(join(j.run, "out", "deep", "plate.gcode"), "utf8")).toBe("plate\n");
    });

    it("runs a job with the environment it names and nothing of the host's", async () => {
      const ran = await run(job(`env | cut -d= -f1 | sort | tr '\\n' ' '; echo`, { bin: "/bin/bash", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }));
      expect(ran).toMatchObject({ end: "exited", code: 0, stdout: "LANG PATH PWD SHLVL _ \n" });
    });

    it("ends a run past its time, and leaves nothing of it running", async () => {
      const word = mark();
      const j = job(`echo begun; echo half > wrote.txt; sleep ${word}`, { timeout: 2000, outputs: ["wrote.txt"] });
      const ran = await run(j);
      expect(ran).toMatchObject({ end: "timeout", code: null, stdout: "begun\n" });
      expect(ran.ms).toBeLessThan(10_000);
      expect(await running(word)).toBe(false);
      expect(existsSync(join(j.run, "wrote.txt"))).toBe(true);
    });

    // On Linux PR_SET_CHILD_SUBREAPER adopts detached sessions too so orphans are killed when the run ends.
    it.runIf(process.platform === "linux")("ends what a run left running as it ends, in a session of its own too", async () => {
      const word = mark();
      const ran = await run(job(`setsid sh -c 'echo > apart; exec sleep ${word}' </dev/null >/dev/null 2>&1 & while [ ! -e apart ]; do sleep 0.05; done; echo left`));
      expect(ran).toMatchObject({ end: "exited", code: 0, stdout: "left\n" });
      expect(await running(word)).toBe(false);
    });

    it("ends a run that says more than it may, and leaves nothing of it running", async () => {
      const word = mark();
      const ran = await run(job(`while :; do echo ${word}; done`, { maxOutput: 64 * 1024 }));
      expect(ran).toMatchObject({ end: "overflow", code: null });
      expect(Buffer.byteLength(ran.stdout)).toBeLessThanOrEqual(64 * 1024);
      expect(await running(word)).toBe(false);
    });

    it("ends a run that writes more in its folder than it may, in one file or in many, and says so; one within it runs", async () => {
      const most = 1 << 20;
      const said = "wrote more than 1 MB in its run's folder";
      expect(await run(job("head -c 3000000 /dev/zero > big; sleep 1", { maxWritten: most }))).toMatchObject({ end: "wrote", code: null, error: said });
      expect(await run(job("for i in $(seq 1 40); do head -c 100000 /dev/zero > f$i; done", { maxWritten: most }))).toMatchObject({ end: "wrote", code: null, error: said });
      expect(await run(job("for i in 1 2 3; do head -c 100000 /dev/zero > f$i; done", { maxWritten: most }))).toMatchObject({ end: "exited", code: 0 });
    });

    it("stops a run that has started with its signal, and leaves nothing of it running", async () => {
      const word = mark();
      const stop = new AbortController();
      const j = job(`echo half > wrote.txt; sleep ${word}`, { signal: stop.signal, outputs: ["wrote.txt"] });
      const ending = run(j);
      expect(await begun(word)).toBe(true);
      stop.abort();
      expect(await ending).toMatchObject({ end: "stopped", code: null });
      expect(await running(word)).toBe(false);
      expect(existsSync(join(j.run, "wrote.txt"))).toBe(true);
    });

    it("ends a run at any moment of its start, by its signal or by its time, and leaves nothing of it running", async () => {
      const word = mark();
      for (const ms of [0, 1, 3, 10, 30]) {
        const ends = await Promise.all(
          Array.from({ length: 8 }, (_, i) => {
            const sleeps = job(`sleep ${word}`);
            if (i % 2) return run({ ...sleeps, timeout: ms || 1 });
            const stop = new AbortController();
            const ending = run({ ...sleeps, signal: stop.signal });
            if (ms) setTimeout(() => stop.abort(), ms);
            else stop.abort();
            return ending;
          }),
        );
        expect(ends.map((ran) => ran.end)).toEqual(Array.from({ length: 8 }, (_, i) => (i % 2 ? "timeout" : "stopped")));
      }
      expect(await running(word)).toBe(false);
    });

    it("does not start a run whose signal has already ended", async () => {
      const word = mark();
      const j = job(`echo begun > started; sleep ${word}`, { signal: AbortSignal.abort(), outputs: ["started"] });
      expect(await run(j)).toMatchObject({ end: "stopped", code: null, stdout: "" });
      await pause(500);
      expect(holders(word)).toEqual([]);
      expect(existsSync(join(j.run, "started"))).toBe(false);
    });

    it("says so when a job's program is not there, as of any other run that fails", async () => {
      const ran = await run(job("true", { bin: "/no/such/program" }));
      expect(ran.end).toBe("exited");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toMatch(/no\/such\/program/);
    });

    it("takes a job whose folder is gone as a run that did not end well, not as a throw", async () => {
      const j = job("true");
      rmSync(j.run, { recursive: true });
      const ran = await run(j);
      expect(ran.end === "exited" && ran.code === 0).toBe(false);
      expect(existsSync(j.run)).toBe(false);
    });
  });
}

export function computesAsCountedOn(geometry: Geometry): void {
  const { cube } = geometry;
  describe("local engine geometry compute", () => {
    it("answers what a job made, typed arrays as they were, with how long it ran", async () => {
      const made = (await asked(geometry.bytes(cube))) as Timed<Uint8Array>;
      expect(made.result).toEqual(await geometry.bytesHere(cube));
      expect(made.result).toBeInstanceOf(Uint8Array);
      expect(made.ms).toBeGreaterThanOrEqual(0);
    });

    it("throws what the job threw, in its words", async () => {
      let said = "no throw";
      try {
        await geometry.bytesHere(null as never);
      } catch (e) {
        said = (e as Error).message;
      }
      await expect(asked(geometry.bytes(null))).rejects.toThrow(said);
    });

    it("reads a build it is named, handed from the store once where it does not hold it, and not again", async () => {
      const key = freshKey();
      outputs.keepOutput(key, "objects", { output: objectsOf(cube), stderr: "", ms: 0 }, null);
      const handed = vi.spyOn(outputs, "readOutputFile");
      try {
        const first = (await asked(geometry.weigh(key))) as Timed<{ volume?: number; bodies?: number }>;
        expect(first.result).toMatchObject({ bodies: 1 });
        expect(first.result.volume).toBeCloseTo(6000, 3);
        const again = (await asked(geometry.count(key))) as Timed<{ triangles?: number }>;
        expect(again.result).toMatchObject({ triangles: 12 });
        expect(handed).toHaveBeenCalledTimes(1);
      } finally {
        handed.mockRestore();
      }
    });

    it("says a build is no longer kept where the store has it not either", async () => {
      await expect(asked(geometry.weigh(freshKey()))).rejects.toThrow(/is no longer kept/);
    });
  });
}

export function makesAsCountedOn(geometry: Geometry): void {
  const held = objectsOf(geometry.cube);
  describe.runIf(SHELL)("local engine after-run jobs", () => {
    const key = freshKey();
    const reads = [geometry.weigh(key), geometry.count(key)] as const;
    const writes = async (left?: "link" | "pipe"): Promise<Job> => {
      const tree = mkdtempSync(join(scratch, "tree-"));
      writeFileSync(join(tree, "cube.objects"), held);
      const script = left === "pipe" ? "mkfifo out.objects" : `${left === "link" ? "ln -s" : "cp"} ${tree}/cube.objects out.objects`;
      return job(script, { outputs: ["out.objects"], after: { hold: { file: "out.objects", key }, jobs: [...reads] } });
    };

    it("makes what its `after` asks of the file the program wrote, beside the run, before it answers, and holds the file for the jobs after", async () => {
      const done: Done = await run(await writes());
      expect(done).toMatchObject({ end: "exited", code: 0 });
      const [frame, counts] = madeAs<typeof reads>(done.made!);
      expect(frame.result).toMatchObject({ bodies: 1 });
      expect(frame.result.volume).toBeCloseTo(6000, 3);
      expect(counts.result).toMatchObject({ triangles: 12 });
      const handed = vi.spyOn(outputs, "readOutputFile");
      try {
        expect(((await asked(geometry.count(key))) as Timed<{ triangles?: number }>).result).toMatchObject({ triangles: 12 });
        expect(handed).not.toHaveBeenCalled();
      } finally {
        handed.mockRestore();
      }
    });

    // A pipe opened to be read would wait for a writer that never comes.
    it.each(["link", "pipe"] as const)("makes nothing of a %s a program left where the file was to be", async (left) => {
      const done: Done = await run(await writes(left));
      expect(done).toMatchObject({ end: "exited", code: 0 });
      expect(done.made).toBeUndefined();
    });
  });
}
