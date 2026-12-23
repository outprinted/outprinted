import { describe, expect, it } from "vitest";
import type { ParamValue } from "../../shared/types";
import { addPython, inactivePython, motionsOf, readPython, readsName, setPython, setPythonRange } from "./program";
import { hasHardwarePanel } from "./tree";

/** A program the panel reads: groups, headings, ranges, choices, constants, a derived value. */
const PROGRAM = `from build123d import *
from ocp_vscode import show

# [Box]
# Outside width
width = 64  # [30:1:120]
# Wall (mm)
# as thick as the print allows
wall = 2.5  # [1.2:0.2:4]
lid = True
# Material
material = "PETG"  # [PLA, PETG, TPU]
size = [10, 20.5]
ribs: int = 4  # [0:1:8]

# [Hidden]
fit = 0.2
CLEARANCE = 0.3
BIG = 9

inner = width - 2 * wall
body = Box(width, 40, 30)
print(inner, "mm")
show(body)
`;

describe("a build123d program's parameters", () => {
  it("are its top-level lower_snake_case assignments to literals, with comments as heading/description and trailing brackets as range/options, in groups", async () => {
    const read = await readPython(PROGRAM);
    expect(read.broken).toBe(false);
    expect(read.params.map((p) => [p.name, p.value, p.group, p.hidden, p.description ?? null, p.range ?? null, p.options?.map((o) => o.value) ?? null])).toEqual([
      ["width", { kind: "number", value: 64 }, "Box", false, "Outside width", { min: 30, step: 1, max: 120 }, null],
      ["wall", { kind: "number", value: 2.5 }, "Box", false, "Wall (mm)\nas thick as the print allows", { min: 1.2, step: 0.2, max: 4 }, null],
      ["lid", { kind: "bool", value: true }, "Box", false, null, null, null],
      ["material", { kind: "string", value: "PETG" }, "Box", false, "Material", null, ["PLA", "PETG", "TPU"]],
      ["size", { kind: "vector", values: [10, 20.5] }, "Box", false, null, null, null],
      ["ribs", { kind: "number", value: 4 }, "Box", false, null, { min: 0, step: 1, max: 8 }, null],
      ["fit", { kind: "number", value: 0.2 }, "Hidden", true, null, null, null],
    ]);
    expect(read.groups).toEqual(["Box", "Hidden"]);
    // Uppercase constants and computed top-level values are derived, not editable parameters.
    expect(read.derived.map((d) => d.name)).toEqual(["CLEARANCE", "BIG", "inner"]);
  });

  it("are tied by an assert that tests them together, wherever it stands, or a value derived from them, not by its message", async () => {
    const src = `${PROGRAM}\ndef lid_of(w):\n    assert w > fit, "too thin"\n    return w\n`
      .replace("inner = width - 2 * wall", "inner = max(width - 2 * wall, 1e1)")
      .replace("body = Box", 'assert abs(inner) > 2 * wall, "the width must leave room inside"\nbody = Box');
    const read = await readPython(src);
    expect([read.asserts, read.derived.find((d) => d.name === "inner")?.reads]).toEqual([[["inner", "wall"], ["w", "fit"]], ["width", "wall"]]);
  });

  it("are written in place as Python literals, rounding int-annotated params, leaving the rest byte-for-byte", async () => {
    const read = await readPython(PROGRAM);
    const p = (name: string) => read.params.find((x) => x.name === name)!;
    const written = setPython(PROGRAM, [
      [p("wall"), { kind: "number", value: 3 }],
      [p("lid"), { kind: "bool", value: false }],
      [p("material"), { kind: "string", value: "TPU" }],
      [p("size"), { kind: "vector", values: [12, 30] }],
      [p("ribs"), { kind: "number", value: 5.4 }],
    ]);
    expect(written).toBe(
      PROGRAM
        .replace("wall = 2.5", "wall = 3")
        .replace("lid = True", "lid = False")
        .replace('material = "PETG"', 'material = "TPU"')
        .replace("size = [10, 20.5]", "size = [12, 30]")
        .replace("ribs: int = 4", "ribs: int = 5"),
    );
  });

  it("keep a range set in the trailing # comment: inside its bracket, beside words, or added as a comment", async () => {
    const read = await readPython(PROGRAM);
    const p = (name: string) => read.params.find((x) => x.name === name)!;
    const range = { min: 1, step: 0.5, max: 6 };
    expect(setPythonRange(PROGRAM, p("wall"), range)).toContain("wall = 2.5  # [1:0.5:6]\n");
    expect(setPythonRange(PROGRAM, p("lid"), range)).toContain("lid = True  # [1:0.5:6]\n");
    const mm = "x = 1  # mm\n";
    expect(setPythonRange(mm, (await readPython(mm)).params[0]!, range)).toBe("x = 1  # mm [1:0.5:6]\n");
    // Two assignments on one semicolon line: the first gets its own line so the second keeps its range.
    const two = "a = 1; b = 2  # [0:1:9]\n";
    const set = setPythonRange(two, (await readPython(two)).params[0]!, range);
    expect([set, (await readPython(set)).params.map((x) => [x.name, x.range])]).toEqual([
      "a = 1  # [1:0.5:6]\nb = 2  # [0:1:9]\n",
      [
        ["a", range],
        ["b", { min: 0, step: 1, max: 9 }],
      ],
    ]);
    // Multiline assignment: comment belongs on its closing line.
    const across = "wall = (\n    2.5\n)  # Wall (mm)\nlip = 1\n";
    const ranged = setPythonRange(across, (await readPython(across)).params[0]!, range);
    expect([ranged, (await readPython(ranged)).params.map((x) => [x.name, x.description ?? null, x.range ?? null])]).toEqual([
      "wall = (\n    2.5\n)  # Wall (mm) [1:0.5:6]\nlip = 1\n",
      [
        ["wall", "Wall (mm)", range],
        ["lip", null, null],
      ],
    ]);
  });

  it("read Python escapes, tuples, scientific notation, and ignore non-literal or private names", async () => {
    const src = 'label = "\\u00b0\\x41"\ntol = 0.00005\npair = (1, 2)\n_private = 3\nUPPER = 4\ncomputed = tol + 1\n';
    const read = await readPython(src);
    const p = (name: string) => read.params.find((x) => x.name === name)!;
    expect(p("label").value).toEqual({ kind: "string", value: "°A" });
    expect(p("pair").value).toEqual({ kind: "vector", values: [1, 2] });
    expect(setPython(src, [[p("tol"), { kind: "number", value: 0.000012 }]])).toBe(src.replace("0.00005", "0.000012"));
    expect(setPython(src, [[p("pair"), { kind: "vector", values: [3, 4] }]])).toBe(src.replace("(1, 2)", "(3, 4)"));
    expect(read.params.map((x) => x.name)).toEqual(["label", "tol", "pair"]);
  });

  it("keep a tuple written without parentheses one, so the program can still add a tuple to it", async () => {
    const src = "card = 86, 54\none = 3,\nwall = 2\nshow(Box(*(card + (wall,))))\n";
    const read = await readPython(src);
    const p = (name: string) => read.params.find((x) => x.name === name)!;
    expect(setPython(src, [
      [p("card"), { kind: "vector", values: [90, 54] }],
      [p("one"), { kind: "vector", values: [4] }],
    ])).toBe(src.replace("86, 54", "90, 54").replace("3,", "4,"));
  });

  it("take a word in brackets beside a number as its unit, never as a choice, and the range from the bracket that is one", async () => {
    const src = "# Wall\nwall = 2  # [mm]\nlength = 80  # Length [mm], [40:1:200]\nteeth = 12  # [8, 12, 16:sixteen]\nfinish = \"matte\"  # [matte, gloss]\n";
    const read = await readPython(src);
    expect(read.params.map((p) => [p.name, p.description ?? null, p.unit ?? null, p.range ?? null, p.options?.map((o) => [o.value, o.label]) ?? null])).toEqual([
      ["wall", "Wall", "mm", null, null],
      ["length", "Length [mm]", "mm", { min: 40, step: 1, max: 200 }, null],
      ["teeth", null, null, null, [[8, "8"], [12, "12"], [16, "sixteen"]]],
      ["finish", null, null, null, [["matte", "matte"], ["gloss", "gloss"]]],
    ]);
  });

  it("are advanced where the trailing comment says so beside the range or alone, the tag no part of the words, and a range set keeps it", async () => {
    const src = [
      "# Thread length",
      "thread_len = 8  # [4:1:12] advanced",
      "knurl = True  # advanced",
      'style = "round"  # [round, square] Advanced',
      "flare = 1  # advanced, how much wider the foot is [0:0.5:3]",
      "pro = False  # Advanced mode",
      "gap = 0.2  # [0.1:0.05:0.4]",
      "",
    ].join("\n");
    const read = await readPython(src);
    expect(read.params.map((p) => [p.name, p.advanced ?? false, p.description ?? null, p.range ?? null, p.options?.map((o) => o.value) ?? null])).toEqual([
      ["thread_len", true, "Thread length", { min: 4, step: 1, max: 12 }, null],
      ["knurl", true, null, null, null],
      ["style", true, null, null, ["round", "square"]],
      ["flare", true, "how much wider the foot is", { min: 0, step: 0.5, max: 3 }, null],
      // A heading that starts with the word is no tag.
      ["pro", false, "Advanced mode", null, null],
      ["gap", false, null, { min: 0.1, step: 0.05, max: 0.4 }, null],
    ]);
    const p = (name: string) => read.params.find((x) => x.name === name)!;
    const range = { min: 2, step: 1, max: 16 };
    expect(setPythonRange(src, p("thread_len"), range)).toContain("thread_len = 8  # [2:1:16] advanced\n");
    const ranged = setPythonRange("x = 1  # advanced\n", (await readPython("x = 1  # advanced\n")).params[0]!, range);
    expect([ranged, (await readPython(ranged)).params[0]!.advanced]).toEqual(["x = 1  # advanced [2:1:16]\n", true]);
  });

  it("are found where Python finds them past a comment holding U+2028, U+2029, a form feed or \\x85, none of which ends a line for it", async () => {
    const src = "# Clip, from the datasheet:\u2028 rated 5 N\u2029\x0c\x85\n# Width\nwidth = 60  # [40:1:90]\nshow(Box(width, 1, 1))\n";
    const read = await readPython(src);
    const width = read.params[0]!;
    expect([width.raw, width.line, setPython(src, [[width, { kind: "number", value: 70 }]])]).toEqual(["60", 3, src.replace("= 60", "= 70")]);
  });

  it("add new parameters after imports when no parameters exist, preserving line endings", async () => {
    const brim = [{ name: "brim", value: { kind: "bool" as const, value: true } }];
    const src = "from build123d import *\nfrom ocp_vscode import show\n\nshow(Box(1, 1, 1))\n";
    expect(await addPython(src, "Print", brim)).toBe("from build123d import *\nfrom ocp_vscode import show\n\n# [Print]\nbrim = True\n\nshow(Box(1, 1, 1))\n");
    const tight = "from build123d import *\nshow(Box(1, 1, 1))\n";
    expect(await addPython(tight, "Print", brim)).toBe("from build123d import *\n\n# [Print]\nbrim = True\nshow(Box(1, 1, 1))\n");
    expect(await addPython(src.replaceAll("\n", "\r\n"), "Print", brim)).toBe("from build123d import *\r\nfrom ocp_vscode import show\r\n\r\n# [Print]\r\nbrim = True\r\n\r\nshow(Box(1, 1, 1))\r\n");
  });

  it("add parameters to an existing group or a new group after the last parameter", async () => {
    const added = [
      { name: "layer_height", value: { kind: "number" as const, value: 0.2 } },
      { name: "brim", value: { kind: "bool" as const, value: true } },
    ];
    const into = await addPython(PROGRAM, "Box", added);
    expect((await readPython(into)).params.filter((p) => p.group === "Box").map((p) => p.name)).toEqual(["width", "wall", "lid", "material", "size", "ribs", "layer_height", "brim"]);
    const own = await addPython(PROGRAM, "Print", added);
    expect((await readPython(own)).params.filter((p) => p.group === "Print").map((p) => p.name)).toEqual(["layer_height", "brim"]);
  });
});

describe("the parameters a build123d program's values switch off", () => {
  const idle = async (src: string, setting?: Record<string, ParamValue>) => [...(await inactivePython(await readPython(src))(setting))].sort();

  const BACK = `from build123d import *
from ocp_vscode import show

pattern = "ripples"  # [ripples, fluted, plain]
rings: int = 7  # [3:1:10]
flute_pitch = 3.0  # [2.0:0.5:5.0]
logo_window = True
logo_d = 25.0

back = Box(70, 150, 2)
grooves = None
if pattern == "ripples":
    r0 = logo_d / 2 + 3 if logo_window else 6.0
    for k in range(rings):
        g = Circle(r0 + 3 * k) - Circle(r0 + 3 * k - 0.9)
        grooves = g if grooves is None else grooves + g
elif pattern == "fluted":
    n = int(30 / flute_pitch)
    for i in range(-n, n + 1):
        g = Pos(i * flute_pitch, 0) * Rectangle(0.9, 150)
        grooves = g if grooves is None else grooves + g
if grooves is not None:
    back -= extrude(grooves, 1)
show(back)
`;

  it("hides parameters only read inside untaken if/elif/else or ternary arms", async () => {
    expect(await idle(BACK)).toEqual(["flute_pitch"]);
    expect(await idle(BACK.replace("elif ", "if "))).toEqual(["flute_pitch"]);
    expect(await idle(BACK, { pattern: { kind: "string", value: "fluted" } })).toEqual(["logo_d", "logo_window", "rings"]);
    expect(await idle(BACK, { logo_window: { kind: "bool", value: false } })).toEqual(["flute_pitch", "logo_d"]);
  });

  it("respects shadowing (params, loops, locals, rebinding), runner callbacks (exploded), and broken syntax", async () => {
    const on = (rest: string) => `on = False\nw = 3  # [1:5]\n${rest}`;
    expect(await idle(on("def shown(on):\n    return Box(w, w, w) if on else Box(1, 1, 1)\nshow(shown(True))\n"))).toEqual([]);
    expect(await idle(on("for on in [True]:\n    if on:\n        show(Box(w, w, w))\n"))).toEqual([]);
    expect(await idle(on("def run():\n    on = True\n    if on:\n        show(Box(w, w, w))\nrun()\n"))).toEqual([]);
    expect(await idle(on("on = not on\nif on:\n    show(Box(w, w, w))\n"))).toEqual([]);
    expect(await idle(on("def shown():\n    return Box(w, w, w) if on else Box(1, 1, 1)\nshow(shown())\n"))).toEqual(["w"]);
    expect(await idle(on("lid = Box(9, 9, 1)\ndef exploded():\n    lid.location = Pos(0, 0, w) * lid.location\nif on:\n    exploded()\nshow(lid)\n"))).toEqual([]);
    expect(await idle(on("if on:\n    show(Box(w, w, w))\ndef broken(:\n"))).toEqual([]);
  });
});

describe("a build123d program of any text", () => {
  it("survives pathological inputs (100k-char names/comments/lines and 30,000-term sums) without losing the parser daemon", async () => {
    const long = "x".repeat(100_000);
    const programs = [
      `${"a".repeat(100_000)} = 1\nwidth = 1\n`,
      `# --${long}--\nwidth = 1\n`,
      `# [${long}]\nwidth = 1\n`,
      `"""${" ".repeat(100_000)}x"""\nwidth = 1\n`,
      `width = 1\ndef turn(a):  # ${long}\n    pass\n`,
      `width = 1\nif width > 5 and ${Array(30_000).fill("width").join(" + ")} > 0:\n    show(Box(1, 1, 1))\n`,
    ];
    const read = await Promise.all(programs.map((src) => readPython(src)));
    const idle = await Promise.all(read.map(async (r) => [...(await inactivePython(r)())]));
    expect([read.map((r) => r.params.map((p) => p.name)), idle]).toEqual([programs.map(() => ["width"]), programs.map(() => [])]);
  });
});

describe("a build123d program's motions", () => {
  it("lists top-level single-arg functions other than poses whose def line or first comment/docstring carries a numeric range", async () => {
    const src = `def exploded():
    pass
def printed():
    pass
def doors(angle):  # [0:80] Door angle (°)
    lid.location = Rot(angle, 0, 0) * lid.location
def wheels(turn):
    # [0:360] Wheels
    spin(turn)
def later(a):
    spin(a)  # [0:1]
def twice(a, b):  # [0:1]
    pass
def tau(a):  # [0:math.tau]
    pass
`;
    expect(await motionsOf(src)).toEqual(["doors", "wheels"]);
  });
});

describe("a build123d program's Hardware switch", () => {
  const marked = (mark: string) => `from build123d import *\nfrom ocp_vscode import show\n\nplate = Box(40, 30, 8)\nmagnet = Cylinder(5, 3)\n${mark}show(plate, magnet)\n`;
  const offered = async (src: string) => hasHardwarePanel(await readPython(src)).hardware;

  it("is offered where the program marks a part bought (True or 'after')", async () => {
    expect(await Promise.all([offered(marked("magnet.bought = True\n")), offered(marked('magnet.bought = "after"\n')), offered(marked("parts[0].bought=True\n"))])).toEqual([true, true, true]);
    expect(await Promise.all([offered(marked("")), offered(marked('magnet.url = "https://shop.example/m"\n')), offered(marked("magnet.bought = False\n"))])).toEqual([false, false, false]);
  });

  it("is offered by what the code marks, as Python reads it, not by a comment or a string that says so", async () => {
    expect(await Promise.all([offered(marked('magnet.label, magnet.bought = "magnet", True\n')), offered(marked("magnet.bought = (\n    True\n)\n"))])).toEqual([true, true]);
    expect(await Promise.all([offered(marked("# magnet.bought = True\n")), offered(marked('note = "set magnet.bought = True to buy it"\n')), offered(marked('magnet.bought = False  # or "after"\n'))])).toEqual([false, false, false]);
  });
});

describe("the names a build123d program reads", () => {
  it("are those its code reads anywhere, a function nothing calls too, and not those a comment, a string or another assignment names", async () => {
    const read = await readPython('od = 12\nwall = 2\nbore = 4\nturns = 3\nturns = 5\nlid = 1\nlid += 1\n# bore: the hole\nlabel = "wall"\n\ndef unused_cap():\n    return od / 2\n');
    expect(["od", "wall", "bore", "turns", "lid"].map((name) => readsName(read, name))).toEqual([true, false, false, false, true]);
  });

  it("handles complex fractional powers and oversized integer powers without crashing the parser worker", async () => {
    const src = `a = -1\nb = 4\nc = 10\nbig = ${"1"}${"0".repeat(400)}\nif a ** 0.5 == 1 or b ** 512 == 1:\n    out = c\n`;
    expect([...(await inactivePython(await readPython(src))())]).toEqual([]);
  });
});
