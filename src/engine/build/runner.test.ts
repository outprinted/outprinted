import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ahead, Lift } from "./ahead";
import { cannotRender, keptRender, renderProgram } from "./runner";
import { storeFiles, withProject } from "../../store/project";
import { installed } from "../../testing/restart";
import { HEAD, py } from "../../cad/build123d/programs.testing";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/** A program run as a document's build runs it. */
const run = (code: string, opts: Partial<Parameters<typeof renderProgram>[1]> = {}) => renderProgram(code, { format: "objects", ...opts });

/** A build that sleeps its seconds: at 60, one that ends by no means of its own in a test's time. */
const sleeps = (seconds: number) => `import time\n${HEAD}seconds = ${seconds}\ntime.sleep(seconds)\n`;

describe.skipIf(cannotRender())("the runner", () => {
  it("says a syntax error at its line, quoting it, with no scratch paths", async () => {
    const bad = await run(py("show(Box(10, 10)"));
    expect(bad.ok).toBe(false);
    expect(bad.errors).toEqual([expect.stringMatching(/, at line 4: `show\(Box\(10, 10\)`$/)]);
    expect(bad.diagnostics[0]).toMatchObject({ category: "compilation", severity: "error", line: 4 });
    expect(bad.errors.join("\n")).not.toMatch(/\/tmp\/|cad-/);
  });

  it("says how a build that ended before it could say why ended: killed, as the system kills one that takes more memory than the machine has, or by the program's own exit()", async () => {
    const signals: Array<[string, string]> =
      process.platform === "win32"
        ? []
        : [
            [`import os, signal\n${py("os.kill(os.getpid(), signal.SIGKILL)")}`, "the build was killed (SIGKILL) before it could say why: the system kills a build that takes more memory than the machine has — build fewer or simpler shapes at once"],
            [`import os, signal\n${py("os.kill(os.getpid(), signal.SIGTERM)")}`, "the build was ended by SIGTERM before it could say why"],
          ];
    const cases: Array<[string, string]> = [...signals, [`import os\n${py("os._exit(3)")}`, "the program ended itself (exit 3) before finishing, so nothing was built: do not call exit() or sys.exit()"]];
    expect(await Promise.all(cases.map(async ([code]) => (await run(code)).errors))).toEqual(cases.map(([, said]) => [said]));
  });

  it("refuses a part put at a place, or made of a size, that is not a number, in words", async () => {
    const placed = await run(py('show(Pos(float("nan"), 0, 0) * Box(10, 10, 10))'));
    const scaled = await run(py('show(scale(Box(10, 10, 10), float("nan")))'), { timeoutMs: 20_000 });
    expect([placed.errors, scaled.errors]).toEqual([
      ["the program puts part at a place that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one"],
      ["the program makes part of a size that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one"],
    ]);
  });

  it("says an error of a line 200,000 characters long at its line, cut short", async () => {
    const bad = await run(py(`raise ValueError("${"a".repeat(200_000)}")\nshow(Box(10, 10, 10))`));
    const [said, quoted] = bad.errors[0]?.split(", at line 4: ") ?? [];
    expect([bad.ok, bad.diagnostics.map((d) => [d.code, d.line]), /^ValueError: a+…$/.test(said), said.length <= 2_001, quoted]).toEqual([false, [["python-error", 4]], true, true, `\`raise ValueError("${"a".repeat(182)}…\``]);
  });

  it("says 2,000 characters of a message at most, 200 of the line it quotes, and a hundred warnings: a program that raises a megabyte, or warns in a loop", async () => {
    const thrown = await run(py('raise RuntimeError("x" * 1000000 + ";")'));
    expect(thrown.errors).toEqual([`RuntimeError: ${"x".repeat(1986)}…, at line 4: \`raise RuntimeError("x" * 1000000 + ";")\``]);
    const warned = await run(`import warnings\n${py('for i in range(50000):\n    warnings.warn(f"warning {i}")\nshow(Box(10, 10, 10))')}`);
    const said = warned.diagnostics.filter((d) => d.severity === "warning").map((d) => d.message);
    expect([warned.ok, said.length, said.slice(0, 2), said.at(-1)]).toEqual([true, 101, ["warning 0", "warning 1"], "49,900 more warnings, not listed"]);
  });

  it("reads what a run says in one long word in a moment, as an echo of a long string says it", { timeout: 120_000 }, async () => {
    const t0 = performance.now();
    const long = await run(py('echo("x" * 300000)\nshow(Box(10, 10, 10))'));
    // Past the run's own time: the folders a run is named by were once looked for from every place of the word, 46 s of the server's one thread for this one.
    const reading = performance.now() - t0 - long.ms;
    expect([long.ok, long.echo.map((e) => e.text), reading < 10_000]).toEqual([true, [`"${"x".repeat(300_000)}"`], true]);
  });

  it("rebuilds when a project file read by the program changes, whatever kind of file it is", async () => {
    const program = `${HEAD}size = float(open("size.txt").read().strip())\necho(size=size)\nshow(Box(size, 10, 10))\n`;
    const sized = async (size: number) => {
      const filesId = await storeFiles(`included-${size}`, new Map([["size.txt", new TextEncoder().encode(`${size}\n`)]]));
      return (await withProject({ filesId }, () => renderProgram(program, { format: "objects" }))).echo.map((e) => e.text);
    };
    expect([await sized(10), await sized(40)]).toEqual([["size = 10"], ["size = 40"]]);
  });

  /**
   * A program whose `arm` is kept by `cached_part`, saying "made" when it is made, not read back, and how long it
   * is along x. It sleeps past the time under which the cache keeps nothing (opcache.py MIN_CACHE_S); the
   * comment in its source makes it one no earlier run of these tests kept.
   */
  const fresh = `${process.pid} ${Date.now()}`;
  const cachedArm = (setup: string, made: string, param = "") =>
    `${HEAD}import time\n${setup}\n\n@cached_part\ndef arm(${param}):\n    # ${fresh}\n    echo("made")\n    time.sleep(0.01)\n    return ${made}\n\npart = arm()\necho(x=round(part.bounding_box().max.X))\nshow(part)\n`;

  it("builds a cached part again when a project file it reads changes, and reads it back when only the program's other numbers do", async () => {
    const program = (other: number) => cachedArm(`import layout\nfrom layout import width\n\nOTHER = ${other}`, 'Box(layout.LENGTH + width() + float(open("depth.txt").read()), 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))');
    const built = async (length: number, width: number, depth: number, other = 1) => {
      const files = new Map([["layout.py", `LENGTH = ${length}\n\ndef width():\n    return ${width}\n`], ["depth.txt", `${depth}\n`]].map(([path, text]) => [path!, new TextEncoder().encode(text)]));
      const filesId = await storeFiles(`cached-${length}-${width}-${depth}`, files);
      return (await withProject({ filesId }, () => run(program(other)))).echo.map((e) => e.text);
    };
    // A module's number, a module's function and a file it reads, each changed alone; then a number of the program it does not read.
    expect([await built(100, 10, 5), await built(140, 10, 5), await built(140, 12, 5), await built(140, 12, 7), await built(140, 12, 7, 2)]).toEqual([
      ['"made"', "x = 115"],
      ['"made"', "x = 155"],
      ['"made"', "x = 157"],
      ['"made"', "x = 159"],
      ["x = 159"],
    ]);
  });

  it.each([
    ["a placement", "MOUNT = Pos(N, 0, 0)", "MOUNT * Box(10, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "", true],
    ["a number three calls down", "def a():\n    return b()\n\ndef b():\n    return c()\n\ndef c():\n    return N", "Box(a(), 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "", true],
    ["a default", "", "Box(n, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "n=N", true],
    ["a number a lambda reads", "", "Box((lambda: N)(), 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "", true],
    ["an object of its own class", "class Spec:\n    def __init__(self, n):\n        self.n = n\n\nSPEC = Spec(N)", "Box(SPEC.n, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "", true],
    ["a file open, which no key tells", "SPEC = open(__file__)", "Box(N if SPEC else 0, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))", "", false],
  ])("builds a cached part again when %s it reads in the program changes", async (_, setup, made, param, kept) => {
    const program = cachedArm(`N = 10\nOTHER = 1\n${setup}`, made, param);
    const built = async (n: number, other = 1) => (await run(program.replace("N = 10", `N = ${n}`).replace("OTHER = 1", `OTHER = ${other}`))).echo.map((e) => e.text);
    const x = (n: number) => `x = ${n + (made.startsWith("MOUNT") ? 10 : 0)}`;
    expect([await built(10), await built(40), await built(40, 2)]).toEqual([['"made"', x(10)], ['"made"', x(40)], [...(kept ? [] : ['"made"']), x(40)]]);
  });

  /**
   * A program whose `arm` nothing marks, saying how many boxes were made while it was made: none where it was read
   * back. A box is slowed past the time under which a piece is not kept (kept.py _WORTH_S), in the library, whose
   * code no key follows.
   */
  const ownArm = (setup: string, body: string, shown = "part") =>
    `${HEAD}import time\nN = 10\nOTHER = 1\nreal, boxes = Box.__init__, []\ndef slow(self, *sizes, **more):\n    boxes.append(1)\n    time.sleep(0.03)\n    real(self, *sizes, **more)\nBox.__init__ = slow\n${setup}\n\ndef arm(n=0):\n    # ${fresh}\n${body.replace(/^/gm, "    ")}\n\npart = arm()\nBox.__init__ = real\necho(boxes=len(boxes))\nshow(${shown})\n`;
  const at = (program: string, n: number, other: number) => run(program.replace("N = 10", `N = ${n}`).replace("OTHER = 1", `OTHER = ${other}`));

  it.each([
    ["a number", "", "return Box(N, 10, 10)"],
    ["a function that calls another", "def size():\n    return N", "return Box(size(), 10, 10)"],
    ["a piece made before it", "BASE = Cylinder(N, 10)", "return Box(5, 5, 30) + BASE"],
    ["a record of its own class", "from dataclasses import dataclass\n\n@dataclass\nclass Spec:\n    n: float\n\nSPEC = Spec(N)", "return Box(SPEC.n, 10, 10)"],
  ])("reads a piece back when what its function does not read changes, and makes it again when %s it reads does", async (_, setup, body) => {
    const built = [await at(ownArm(setup, body), 10, 1), await at(ownArm(setup, body), 10, 2), await at(ownArm(setup, body), 12, 2)];
    expect(built.map((b) => [b.errors, b.echo.map((e) => e.text)])).toEqual([["boxes = 1"], ["boxes = 0"], ["boxes = 1"]].map((said) => [[], said]));
    expect(Buffer.compare(built[0].output, built[1].output)).toBe(0);
  });

  it("reads back a piece as it was made: its labels, colors, hardware, sizes and words, and the several of one answer", async () => {
    const program = ownArm(
      "",
      'plate = Box(40, 20, 4) + Pos(0, 0, 2) * extrude(Text("Hi", font_size=8), 1)\nplate.label, plate.color = "plate", Color("teal")\npin = Cylinder(3, 12)\npin.label = "pin"\nreturn {"body": Compound(children=[plate, pin], label="kit"), "bolt": hardware(Pos(0, 30, 0) * Cylinder(2, 9), "bolt", finish="metal"), "wide": 40}',
      'part["body"], part["bolt"], Pos(0, 60, 0) * Box(part["wide"], Cylinder(3, 12).radius, 2)',
    );
    const [made, read] = [await at(program, 10, 1), await at(program, 10, 2)];
    expect([made.errors, made.echo.map((e) => e.text), read.echo.map((e) => e.text)]).toEqual([[], ["boxes = 1"], ["boxes = 0"]]);
    expect(Buffer.compare(made.output, read.output)).toBe(0);
  });

  it.each([
    ["says something", "", 'echo(arm="made")\nreturn Box(N, 10, 10)'],
    ["sets something the program reads", "LOG = []", "LOG.append(1)\nreturn Box(N, 10, 10)"],
    ["draws a random number", "import random", "return Box(N + random.random(), 10, 10)"],
    ["asks the time", "", "return Box(N + time.time() % 1, 10, 10)"],
    ["gives back a piece it did not make, which the program may turn", "BASE = Cylinder(3, 10)", "return [BASE, Box(N, 10, 10)]"],
    ["writes a file", "", 'made = Box(N, 10, 10)\nexport_step(made, "arm.step")\nreturn made'],
  ])("makes a piece every time where its function %s", async (_, setup, body) => {
    const program = ownArm(setup, body, body.includes("[BASE") ? "*part" : "part");
    const built = [await at(program, 10, 1), await at(program, 10, 2)];
    expect(built.map((b) => [b.errors, b.echo.at(-1)?.text])).toEqual([[[], "boxes = 1"], [[], "boxes = 1"]]);
  });

  it("refuses a program that shows nothing, saying how to show a part", async () => {
    const empty = await run(py("x = 1"));
    expect([empty.ok, empty.errors, empty.output.length]).toEqual([false, ["the program shows nothing: end it with show(part), part being what it builds"], 0]);
  });

  it("fails a build past its time saying how long it had, and one its signal stops saying so, with no part", { timeout: 120_000 }, async () => {
    const late = await run(sleeps(60), { timeoutMs: 1500 });
    expect([late.ok, late.errors, late.output.length]).toEqual([false, [expect.stringMatching(/^the build took longer than 1\.5s — a loop that never ends, or a part that needs longer: built again as it is, it gets /)], 0]);
    // Asked for again as it is, it has the longer time, which a part that only needed it ends in.
    const slow = `${sleeps(3)}show(Box(1, 1, 1))\n`;
    expect((await run(slow, { timeoutMs: 1500 })).ok).toBe(false);
    expect((await run(slow, { timeoutMs: 1500 })).ok).toBe(true);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 500);
    const stopped = await run(sleeps(61), { signal: stop.signal, now: true });
    expect([stopped.ok, stopped.errors, stopped.output.length]).toEqual([false, ["the build was stopped"], 0]);
  });

  it("holds a build made ahead where it stands while one someone waits on runs, and not one an ask came to wait on", { timeout: 120_000 }, async () => {
    // The longest the build stood still between sleeps of 50 ms, s, by its own clock.
    const still = `import time\n${HEAD}gaps, last = [], time.monotonic()\nfor _ in range(60):\n    time.sleep(0.05)\n    now = time.monotonic()\n    gaps.append(now - last)\n    last = now\necho(still=round(max(gaps), 2))\nshow(Box(1, 1, 1))\n`;
    const stood = async (asked: boolean) => {
      const lift = new Lift();
      const made = ahead(new AbortController().signal, () => run(still, { lift }));
      await new Promise((started) => setTimeout(started, 1000));
      const waited = asked ? lift.wait() : undefined;
      expect((await run(`${sleeps(1.2)}show(Box(1, 1, 1))\n`, { now: true })).ok).toBe(true);
      waited?.();
      return Number((await made).echo.flatMap((e) => e.args).find((a) => a.name === "still")?.raw);
    };
    expect(await stood(false)).toBeGreaterThan(0.9);
    expect(await stood(true)).toBeLessThan(0.5);
  });

  it("answers an ask of a program a build made ahead is building from what that build kept, building it once", { timeout: 120_000 }, async () => {
    const code = `import time\n${HEAD}time.sleep(1.5)\nshow(Box(3, 3, ${process.pid % 997 + 1}.${Date.now() % 1000}))\n`;
    const made = ahead(new AbortController().signal, () => keptRender(code, { format: "objects" }));
    await new Promise((started) => setTimeout(started, 800));
    const asked = await keptRender(code, { format: "objects", now: true });
    expect([asked.run.ok, asked.stored, (await made).stored]).toEqual([true, true, undefined]);
  });

  // What it says is found by its path in /proc, Linux's.
  const leftBehind: ReadonlyArray<readonly ["link" | "pipe", "its file" | "what it says"]> = [
    ["link", "its file"],
    ["pipe", "its file"],
    ...(process.platform === "linux" ? ([["link", "what it says"], ["pipe", "what it says"]] as const) : []),
  ];
  // O_NOFOLLOW | O_NONBLOCK in wroteAt() and readSaid() refuses symlinks and FIFOs on POSIX.
  it.skipIf(process.platform === "win32").each(leftBehind)("builds nothing of a %s a program left where %s was to be, and reads no file it names", async (left, where) => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      const secret = join(outside, "secret.step");
      writeFileSync(secret, "SECRET-7f3a");
      const target = where === "its file" ? '".cad-render.objects"' : 'os.readlink("/proc/self/fd/2")';
      const plant = left === "link" ? `os.symlink(${JSON.stringify(secret)}, t)` : "os.mkfifo(t)";
      const code = `import os\nt = ${target}\nif os.path.lexists(t):\n    os.unlink(t)\n${plant}\nos._exit(0)\n`;
      const built = await run(code);
      expect([built.ok, Buffer.from(built.output).toString(), built.stderr]).toEqual([false, "", ""]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
