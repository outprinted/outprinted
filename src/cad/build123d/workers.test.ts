import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { processesNow } from "../../engine/build/processes.testing";
import { standInEngine } from "../../engine/build/zygote.testing";
import { locatePython, warm } from "./run";

/**
 * build123d/warm.py's pool of Windows workers (`_Pool`, `_serve_builds`), run here on any system with Windows' own
 * calls stood in for: no Job Object, no priority, no commit charge, no file held open where Windows removes none
 * (those were checked on Windows itself). A worker runs build after build, each as a process of its own would run
 * it, and ends with a build after which it could not, before that build is answered; the pool starts a worker for a
 * build that waits on busy ones, lets one go once long unused, and ends a build cancelled, waiting or under way.
 * Where build123d's Python runtime is not installed nothing is run.
 */
const python = locatePython();
const DIR = mkdtempSync(join(tmpdir(), "app-workers-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** warm.py up to where it starts its daemon, its tunings as the test sets them and Windows' calls stood in for, then a pool or, sent `worker`, one worker. */
const DRIVER = String.raw`import json, subprocess, sys
init = json.loads(sys.stdin.readline())
code = init["code"]
warm = {"_CAD_INIT": init}
exec(compile(code[: code.index('\nif sys.platform == "win32":\n')], "<warm>", "exec"), warm)
warm.update(init["tuned"])
warm["_kernel32"] = lambda: None
warm["_private_bytes"] = lambda kernel32: 0
warm["_open_in"] = lambda folder, kernel32: False
warm["_Pool"].make_job = lambda self: None
class Popen(subprocess.Popen):
    def __init__(self, args, creationflags=0, **kwargs):
        super().__init__(args, **kwargs)
warm["subprocess"] = type("subprocess", (), {"Popen": Popen, "PIPE": subprocess.PIPE, "DEVNULL": subprocess.DEVNULL})
warm["_serve_builds"]() if init.get("worker") else warm["_Pool"]().serve()
`;
const ARGS = ["-I", "-B", "-X", "utf8", "-c", DRIVER];

// Each says which process ran it: a pid as a string, which echo says whole.
const HEAD = "import os\nfrom build123d import *\nfrom ocp_vscode import show\necho(pid=str(os.getpid()))\n";
const BOX = `${HEAD}show(Box(10, 10, 10))\n`;
const SLEEPS = `${HEAD}import time\ntime.sleep(60)\nshow(Box(1, 1, 1))\n`;

/** A build as its run said it, without the run's nonce: its status, its lines, its echoes by name (a value echo says as JSON parsed), and the part it wrote. */
interface Built {
  code: number;
  said: string[];
  echo: Record<string, unknown>;
  output: Buffer | null;
}

let runs = 0;

/** A pool as the server starts one (run.ts `warm`), its builds sent as the engine sends a zygote's (engine/core/engine.hpp `zygote`). */
async function pool(tuned: Record<string, number>) {
  const answered = new Map<number, (code: number) => void>();
  const engine = await standInEngine(DIR, (head) => {
    if (typeof head.ended === "number") answered.get(head.ended)?.(head.code as number);
  });
  const child = spawn(python!.bin, ARGS, { stdio: ["pipe", "pipe", "inherit"] });
  const ready = new Promise<void>((done, failed) => {
    child.once("exit", (code) => failed(new Error(`the pool ended before it was ready (${code})`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if ((JSON.parse(line) as { ready?: number }).ready !== undefined) done();
    });
  });
  child.stdin.write(`${JSON.stringify({ ...warm.init(python!), args: ARGS, tuned, engine: engine.address, job: "build123d" })}\n`);
  await ready;
  let ids = 0;
  const send = (head: Record<string, unknown>) => engine.send(head);
  const start = (files: Record<string, string>, idle = false) => {
    const id = ++ids;
    const dir = join(DIR, `run-${runs++}`);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    mkdirSync(join(dir, ".cad-home"));
    const nonce = `nonce${id}`;
    const said = () => (existsSync(join(dir, ".cad-said")) ? readFileSync(join(dir, ".cad-said"), "utf8") : "").split("\n").flatMap((l) => (l.startsWith(`[${nonce}] `) ? [l.slice(nonce.length + 3)] : []));
    const echo = () =>
      Object.fromEntries(
        said()
          .filter((l) => l.startsWith("ECHO: "))
          .flatMap((l) => (JSON.parse(l.slice(6)) as { args: Array<{ name?: string; value: string }> }).args)
          .map(({ name, value }) => {
            try {
              return [name, JSON.parse(value)];
            } catch {
              return [name, value];
            }
          }),
      );
    const ended = new Promise<Built>((done) =>
      answered.set(id, (code) => {
        const out = join(dir, ".cad-render.objects");
        done({ code, said: said(), echo: echo(), output: existsSync(out) ? readFileSync(out) : null });
      }),
    );
    engine.send({ fork: id, nice: idle ? 19 : 0, idle, threads: 1, said: join(dir, ".cad-said") }, [{ nonce, dir, main: join(dir, "main.py"), out: join(dir, ".cad-render.objects"), home: join(dir, ".cad-home"), cache: join(DIR, "cache") }]);
    return { id, ended, echo };
  };
  const close = async () => {
    const ended = child.exitCode === null ? once(child, "exit") : Promise.resolve();
    child.stdin.end();
    await ended;
    engine.close();
  };
  /** Its workers' pids. */
  const workers = () => processesNow().flatMap((w) => (w.ppid === child.pid && !w.state.startsWith("Z") ? [String(w.pid)] : []));
  return { send, start, build: (files: Record<string, string>) => start(files).ended, workers, close };
}

/** The letters a build's objects say were drawn on them (build123d/letters.py `on`), as the head of its objects holds them. */
const lettersIn = (built: Built): Array<{ line?: number }> => {
  const head = JSON.parse(built.output!.subarray(12, 12 + built.output!.readUInt32LE(8)).toString("utf8")) as { objects: Array<{ letters?: Array<{ line?: number }> }> };
  return head.objects.flatMap((o) => o.letters ?? []);
};

const until = async (seen: () => boolean, ms = 20_000) => {
  for (let waited = 0; !seen() && waited < ms; waited += 100) await new Promise((r) => setTimeout(r, 100));
  expect(seen()).toBe(true);
};

describe.skipIf(!python)("warm.py's Windows workers, run on any system", () => {
  it("run build after build in one worker, each as a process of its own would run it", { timeout: 120_000 }, async () => {
    const p = await pool({ _WORKERS: 1 });
    try {
      const sized = (size: number) => ({ "helper.py": `SIZE = ${size}\n`, "main.py": `${HEAD}from helper import SIZE\necho(size=SIZE)\nshow(Box(SIZE, SIZE, SIZE))\n` });
      // What a program may change of its process, which the worker puts back after it: its environment, where it imports from, its recursion
      // limit, whether it collects, Python's builtins, which warnings it is told, how numpy takes a division by zero, and the builder it is in.
      const changes = `${HEAD}import builtins, gc, sys, warnings, numpy as np
os.environ["LEFT"] = "yes"
gc.disable()
sys.path.append("nowhere")
sys.setrecursionlimit(54321)
builtins.leftover = 1
warnings.simplefilter("ignore")
np.seterr(all="raise")
BuildPart().__enter__()
show(Box(5, 5, 5))
`;
      const finds = `${HEAD}import builtins, gc, sys, warnings, numpy as np
echo(left=os.environ.get("LEFT"), nowhere="nowhere" in sys.path, limit=sys.getrecursionlimit(), collects=gc.isenabled(), leftover=hasattr(builtins, "leftover"), builder=BuildPart._get_context() is None)
warnings.warn("told")
echo(divided=str(np.float64(1) / np.float64(0)))
show(Box(5, 5, 5))
`;
      // What Python adds to build123d's classes itself, as a cold build first copies a joint and reads a class's annotations.
      const lazy = `${HEAD}import copy\nimport build123d.topology.two_d as two_d\nb = Box(2, 2, 2)\ncopy.copy(RigidJoint("j", b))\ntwo_d.Mixin2D.__annotations__\nshow(b)\n`;
      // The same letters drawn a line further down: where a build's letters say they are drawn is its own.
      const lettered = (above: string) => ({ "main.py": `${HEAD}${above}show(extrude(Text("Hi", 10, font="No Such Font"), 2))\n` });
      const first = await p.build(sized(10));
      const edited = await p.build(sized(20));
      const changed = await p.build({ "main.py": changes });
      const found = await p.build({ "main.py": finds });
      const refused = await p.build({ "main.py": `${HEAD}assert False, "refused"\n` });
      const cold = await p.build({ "main.py": lazy });
      const letters = [await p.build(lettered("")), await p.build(lettered("\n"))];
      const again = await p.build(sized(10));
      const all = [first, edited, changed, found, refused, cold, ...letters, again];
      expect(all.map((b) => b.code)).toEqual([0, 0, 0, 0, 1, 0, 0, 0, 0]);
      expect(new Set(all.map((b) => b.echo.pid)).size).toBe(1);
      expect([first.echo.size, edited.echo.size]).toEqual([10, 20]);
      expect(found.echo).toEqual({ pid: first.echo.pid, left: "undef", nowhere: false, limit: 1000, collects: true, leftover: false, builder: true, divided: "inf" });
      expect(found.said.filter((l) => l.startsWith("WARNING: ")).map((l) => (JSON.parse(l.slice(9)) as { message: string }).message)).toContain("told");
      expect(refused.said.filter((l) => l.startsWith("ERROR: "))).toEqual([expect.stringContaining("AssertionError: refused")]);
      // Told of a font each time. (Which of a Text's glyphs comes first varies from one process to the next, in build123d itself: their bytes are not compared.)
      expect(letters.map((b) => b.said.filter((l) => l.includes("'No Such Font' is not installed")).length)).toEqual([1, 1]);
      expect(letters.map((b) => [...new Set(lettersIn(b).map((l) => l.line))])).toEqual([[5], [6]]);
      expect([again.said, again.output]).toEqual([first.said, first.output]);
    } finally {
      await p.close();
    }
  });

  it("end a worker with a build after which it could not, before the build is answered: the next runs in another", { timeout: 120_000 }, async () => {
    const p = await pool({ _WORKERS: 1 });
    try {
      const motion = `${HEAD}import math
b = Box(4, 4, 4)
b.label = "b"
# motions at: {"turn": 1}
def turn(t):  # [0:1] turn
    b.location = Location((math.nan, 0, 0))
show(Compound(children=[b], label="a"))
`;
      const left = {
        "a thread it started running on": `${HEAD}import threading, time\nthreading.Thread(target=time.sleep, args=(30,), daemon=True).start()\nshow(Box(1, 1, 1))\n`,
        "build123d changed": `${HEAD}import build123d\nbuild123d.Box.leftover = 1\nshow(Box(1, 1, 1))\n`,
        "logging set up": `${HEAD}import logging\nlogging.basicConfig(level=logging.DEBUG)\nshow(Box(1, 1, 1))\n`,
        // The runner says its error and ends the build, and what handles that end on its way out ends it again.
        "a motion's error": motion,
        "its process ended": `${HEAD}os._exit(7)\n`,
      };
      for (const [what, main] of Object.entries(left)) {
        const ran = await p.build({ "main.py": main });
        const next = await p.build({ "main.py": BOX });
        expect([what, ran.echo.pid === next.echo.pid, next.code], ran.said.join("\n")).toEqual([what, false, 0]);
        if (what === "a motion's error") expect([ran.code, ran.said.filter((l) => l.startsWith("ERROR: "))]).toEqual([1, [expect.stringContaining("turn(1) puts b at a place that is not a number")]]);
        if (what === "its process ended") expect(ran.code).toBe(7);
      }
    } finally {
      await p.close();
    }
  });

  it("end a worker with its last build", { timeout: 60_000 }, async () => {
    const p = await pool({ _WORKERS: 1, _MOST_BUILDS: 2 });
    try {
      const built = [await p.build({ "main.py": BOX }), await p.build({ "main.py": BOX }), await p.build({ "main.py": BOX })];
      expect(built.map((b) => b.code)).toEqual([0, 0, 0]);
      expect([built[0]!.echo.pid === built[1]!.echo.pid, built[1]!.echo.pid === built[2]!.echo.pid]).toEqual([true, false]);
    } finally {
      await p.close();
    }
  });

  it("start a worker for a build that waits on a busy one, and let it go once long unused", { timeout: 120_000 }, async () => {
    const p = await pool({ _WORKERS: 1, _WAIT_FOR_BUSY: 0.2, _KEEP_EXTRA: 2 });
    try {
      const slept = p.start({ "main.py": SLEEPS });
      await until(() => slept.echo().pid !== undefined);
      const waited = await p.build({ "main.py": BOX });
      expect([waited.code, waited.echo.pid === slept.echo().pid, p.workers().length]).toEqual([0, false, 2]);
      await until(() => p.workers().length === 1);
      p.send({ kill: slept.id });
      expect((await slept.ended).code).not.toBe(0);
    } finally {
      await p.close();
    }
  });

  it("keep a worker free while a build made ahead runs, for one someone asks for", { timeout: 120_000 }, async () => {
    const p = await pool({ _WORKERS: 1, _KEEP_EXTRA: 2 });
    try {
      const ahead = p.start({ "main.py": SLEEPS }, true);
      await until(() => ahead.echo().pid !== undefined && p.workers().length === 2);
      const [free] = p.workers().filter((pid) => pid !== ahead.echo().pid);
      const asked = await p.build({ "main.py": BOX });
      expect([asked.code, asked.echo.pid]).toEqual([0, free]);
      // Asked for and let go again: on Windows its priority, here nothing.
      p.send({ lift: ahead.id });
      p.send({ drop: ahead.id });
      p.send({ kill: ahead.id });
      expect((await ahead.ended).code).not.toBe(0);
      // Once none is made ahead, the worker kept free is let go as any other extra one.
      await until(() => p.workers().length === 1);
    } finally {
      await p.close();
    }
  });

  it("take an asked build before one made ahead, and none the engine holds until it lets it go", { timeout: 120_000 }, async () => {
    // No worker more is started for those that wait.
    const p = await pool({ _WORKERS: 1, _WAIT_FOR_BUSY: 600 });
    try {
      const slept = p.start({ "main.py": SLEEPS });
      await until(() => slept.echo().pid !== undefined);
      const held = p.start({ "main.py": BOX }, true);
      p.send({ pause: held.id });
      const ahead = p.start({ "main.py": SLEEPS }, true);
      const asked = p.start({ "main.py": BOX });
      p.send({ kill: slept.id });
      expect((await asked.ended).code).toBe(0);
      await until(() => ahead.echo().pid !== undefined);
      expect(held.echo().pid).toBeUndefined();
      p.send({ resume: held.id });
      expect((await held.ended).code).toBe(0);
      p.send({ kill: ahead.id });
      await ahead.ended;
    } finally {
      await p.close();
    }
  });

  it("end a build cancelled as it waits at once, and one under way soon", { timeout: 120_000 }, async () => {
    const p = await pool({ _WORKERS: 1, _WAIT_FOR_BUSY: 0.2 });
    try {
      const slept = [p.start({ "main.py": SLEEPS }), p.start({ "main.py": SLEEPS })];
      await until(() => slept.every((build) => build.echo().pid !== undefined));
      const cancelled = p.start({ "main.py": BOX });
      const asked = performance.now();
      p.send({ kill: cancelled.id });
      expect((await cancelled.ended).code).toBe(1);
      expect(performance.now() - asked).toBeLessThan(1_000);
      for (const build of slept) {
        const told = performance.now();
        p.send({ kill: build.id });
        expect((await build.ended).code).not.toBe(0);
        expect(performance.now() - told).toBeLessThan(5_000);
      }
      expect((await p.build({ "main.py": BOX })).code).toBe(0);
    } finally {
      await p.close();
    }
  });
});
