import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { processesNow } from "../../engine/build/processes.testing";
import { standInEngine } from "../../engine/build/zygote.testing";
import { locatePython, warm } from "./run";

/**
 * build123d/warm.py on POSIX, the engine's zygote for builds (engine/core/engine.hpp `zygote`), run on an engine
 * stood in for: its builds end with it however it ends, and none outlives it held where it stood. Where build123d's
 * Python runtime is not installed nothing is run.
 */
const python = process.platform === "win32" ? null : locatePython();
const DIR = mkdtempSync(join(tmpdir(), "app-forks-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Whether a process of that pid runs, not one ended and not yet waited for. */
const runs = (pid: number) => processesNow().some((p) => p.pid === pid && !p.state.startsWith("Z"));

const until = async (seen: () => boolean, ms = 10_000) => {
  for (let waited = 0; !seen() && waited < ms; waited += 50) await new Promise((r) => setTimeout(r, 50));
  return seen();
};

let built = 0;

/** warm.py as the server starts it (run.ts `warm`), on a stand-in engine, and a build of `main` handed to it as the engine hands one. */
async function daemon() {
  const forked = new Map<number, number>();
  const ended = new Map<number, Record<string, unknown>>();
  const engine = await standInEngine(DIR, (head) => {
    if (typeof head.forked === "number") forked.set(head.forked, head.pid as number);
    if (typeof head.ended === "number") ended.set(head.ended, head);
  });
  const child = spawn(python!.bin, warm.args, { stdio: ["pipe", "pipe", "inherit"], detached: true });
  await new Promise<void>((done, failed) => {
    child.once("exit", (code) => failed(new Error(`the daemon ended before it was ready (${code})`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if ((JSON.parse(line) as { ready?: number }).ready !== undefined) done();
    });
    child.stdin.write(`${JSON.stringify({ ...warm.init(python!), engine: engine.address, job: "build123d" })}\n`);
  });
  const build = (main: string, task: number) => {
    const dir = join(DIR, `run-${built++}`);
    mkdirSync(join(dir, ".cad-home"), { recursive: true });
    writeFileSync(join(dir, "main.py"), main);
    engine.send({ fork: task, nice: 19, idle: true, threads: 1, said: join(dir, ".cad-said") }, [{ nonce: "n", dir, main: join(dir, "main.py"), out: join(dir, ".cad-render.objects"), home: join(dir, ".cad-home"), cache: join(DIR, "cache") }]);
    return dir;
  };
  // child.kill, not process.kill: it leaves alone a daemon already ended and reaped, whose pid may be another's by then.
  const end = () => {
    engine.close();
    child.kill("SIGKILL");
  };
  return { engine, child, forked, ended, build, end };
}

type Daemon = Awaited<ReturnType<typeof daemon>>;

describe.skipIf(!python)("warm.py on POSIX, the engine's zygote", () => {
  it("lets go of the engine's connection before a build it forked may be held: killed outright, its end is seen, and the build held ends with it", { timeout: 60_000 }, async () => {
    const d = await daemon();
    try {
      // Held as soon as the engine may hold it: told in the same breath as it is forked.
      d.build("import time\ntime.sleep(60)\n", 1);
      d.engine.send({ pause: 1 });
      expect(await until(() => d.forked.has(1))).toBe(true);
      d.child.kill("SIGKILL");
      const closed = await Promise.race([d.engine.closed.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 5_000))]);
      expect(closed).toBe(true);
      expect(await until(() => !runs(d.forked.get(1)!))).toBe(true);
    } finally {
      d.end();
    }
  });

  it("says of a build held that it ended only once it did, and of another that ends meanwhile at once", { timeout: 60_000 }, async () => {
    const d = await daemon();
    try {
      const dir = d.build('import os, time\nopen("began", "w").close()\nwhile not os.path.exists("go"):\n    time.sleep(0.05)\nos._exit(3)\n', 1);
      expect(await until(() => existsSync(join(dir, "began")))).toBe(true);
      d.engine.send({ pause: 1 });
      d.build("import os\nos._exit(4)\n", 2);
      expect(await until(() => d.ended.has(2))).toBe(true);
      expect([d.ended.get(2), d.ended.has(1), runs(d.forked.get(1)!)]).toEqual([{ ended: 2, code: 4, signal: 0 }, false, true]);
      writeFileSync(join(dir, "go"), "");
      d.engine.send({ resume: 1 });
      expect(await until(() => d.ended.has(1))).toBe(true);
      expect(d.ended.get(1)).toEqual({ ended: 1, code: 3, signal: 0 });
    } finally {
      d.end();
    }
  });

  // On Linux a build's supervisor is the subreaper of what it starts, which it ends as it ends (warm.py `_kill_descendants_linux`).
  it.skipIf(process.platform !== "linux").each([
    ["the engine goes", (d: Daemon) => d.engine.close()],
    [
      "the engine goes as it hands over another build",
      // Both there as the daemon next looks: it finds the engine gone as it says it forked the second.
      (d: Daemon) => {
        d.child.kill("SIGSTOP");
        d.build("", 2);
        d.engine.close();
        d.child.kill("SIGCONT");
      },
    ],
    ["the server asks the daemon to end", (d: Daemon) => d.child.kill("SIGTERM")],
  ])("ends what a build started in a session of its own as %s", { timeout: 60_000 }, async (_, goes) => {
    const d = await daemon();
    try {
      const dir = d.build('import subprocess, time\np = subprocess.Popen(["sleep", "60"], start_new_session=True)\nopen("started", "w").write(str(p.pid))\ntime.sleep(60)\n', 1);
      expect(await until(() => existsSync(join(dir, "started")) && readFileSync(join(dir, "started"), "utf8") !== "")).toBe(true);
      const started = Number(readFileSync(join(dir, "started"), "utf8"));
      expect(runs(started)).toBe(true);
      goes(d);
      expect(await until(() => d.child.exitCode !== null || d.child.signalCode !== null)).toBe(true);
      expect(await until(() => !runs(started))).toBe(true);
    } finally {
      d.end();
    }
  });
});
