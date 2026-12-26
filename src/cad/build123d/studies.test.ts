import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it } from "vitest";
import { holdsAt, valueAt } from "../study/reading";
import { runMain } from "./exact.testing";
import { madeSaid } from "./poses";
import { readPython, setPython } from "./program";
import { locatePython } from "./run";

/**
 * A study as its program says it (build123d/studies.py), run as a build runs
 * it: each value along the input with its unit, its limit and the solids of
 * the piece it is about, a gap where it is not a number, and one written
 * wrong said by its name and the line of the program that has it. Where
 * build123d's Python runtime is not installed nothing is run.
 */
const DIR = mkdtempSync(join(tmpdir(), "app-studies-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

let runs = 0;
const folder = () => {
  const dir = join(DIR, String(runs++));
  mkdirSync(dir);
  return dir;
};

/** Two pieces, a tank and its lid's two bolts, then the study: its first line is the program's tenth. */
const PART = `from build123d import *
from ocp_vscode import show
import math
import time
tank = Cylinder(20, 40)
tank.label = "tank"
bolts = [Pos(x, 0, 30) * Cylinder(3, 10) for x in (-10, 10)]
for i, b in enumerate(bolts):
    b.label = f"bolt {i + 1}"
`;
const studied = (said: string) => `${PART}${said}\n\nshow(tank, *bolts)\n`;

const studies = async (said: string) => madeSaid((await runMain(folder(), studied(said), join(DIR, "cache"))).stderr).kept!.made!.studies!;

/** What a program written wrong is told, and the line it is told of. */
async function refused(said: string): Promise<{ message: string; line?: number }> {
  const stderr = await runMain(folder(), studied(said), join(DIR, "cache")).then(
    (r) => r.stderr,
    (e: { stderr: string }) => e.stderr,
  );
  const line = stderr.split("\n").find((l) => l.startsWith("ERROR: "));
  return line ? (JSON.parse(line.slice(7)) as { message: string; line?: number }) : { message: `nothing refused: ${stderr}` };
}

describe.skipIf(!locatePython()).concurrent("a study in a build123d program", () => {
  it("is worked out along its input, each value with its limit and the solids of its piece", async ({ expect }) => {
    const [bar, flow] = await studies(`@study("Tank pressure", input="Pressure", unit="bar", to=(0, 12), start=3, about="What it holds.", assumes="Water, cold.", section=("y", 0))
def pressure(bar):
    return {"Wall stress": (bar * 2, "MPa", tank, "max", 20, "PETG across its layers"), "Pull on the bolts": (bar * 100, "N", [bolts[0], bolts[1]]), "Turns": bar}

@study("Flow", input="Head", to=(0, 1))
def flow(head):
    return {"Rate": (head, "max", 5)}`);
    expect(bar).toMatchObject({ id: "study_1", name: "Tank pressure", input: { label: "Pressure", unit: "bar", start: 3 }, assumes: ["Water, cold."], section: { axis: "y", at: 0 } });
    expect(bar!.at).toHaveLength(61);
    expect([bar!.at[0], bar!.at[30], bar!.at[60]]).toEqual([0, 6, 12]);
    expect(bar!.values.map(({ values, ...v }) => ({ ...v, end: values[60] }))).toEqual([
      { key: "v1", label: "Wall stress", unit: "MPa", part: "tank", solids: [0], limit: { side: "max", value: 20, label: "PETG across its layers" }, headline: true, end: 24 },
      { key: "v2", label: "Pull on the bolts", unit: "N", part: "bolt", solids: [1, 2], end: 1200 },
      { key: "v3", label: "Turns", unit: "", end: 12 },
    ]);
    expect(flow).toMatchObject({ id: "study_2", input: { start: 0.5 }, values: [{ limit: { side: "max", value: 5, label: "Limit" } }] });
  });

  it("says how its input is drawn: how far it fills a piece, and where it pushes", async ({ expect }) => {
    const [water, head, pull] = await studies(`@study("Water", input="Water", unit="l", to=(0, 6), fill=(tank, lambda l: l * 10 - 20 if l else None))
def water(l):
    return {"Rate": (l, "l/min")}

@study("Head", input="Head", to=(0, 60), section=("y", 0), fill=(bolts[0], lambda x: 5 - x, "-X"))
def head(x):
    return {"Rate": x}

@study("Pull", input="Pull", unit="N", to=(0, 60), push=((1, 2, 3), Vector(0, 0, -2)))
def pull(n):
    return {"Stress": n}`);
    expect(water!.input).toMatchObject({ unit: "L", fill: { solids: [0], axis: "z", from: "low" } });
    expect(water!.values[0]!.unit).toBe("L/min");
    expect([0, 1, 60].map((i) => water!.input.fill!.to[i])).toEqual([null, -19, 40]);
    expect(head!.input.fill).toMatchObject({ solids: [1], axis: "x", from: "high" });
    expect(pull!.input).toEqual({ label: "Pull", unit: "N", start: 30, push: { at: [1, 2, 3], way: [0, 0, -1] } });
  });

  it("is of the part as its own motions have it stand, each by its name and how far along it", async ({ expect }) => {
    const [up, rest] = await studies(`def lift(v):  # [0:40] Tank lifted (mm)
    tank.location = Pos(0, 0, v)

def turn(v):  # [-90:90] Bolt turned (°)
    bolts[0].location = Pos(-10, 0, 30) * Rot(0, v, 0)

@study("Held up", input="Load", to=(0, 60), motions={"lift": 40, "turn": -30.5}, push=((0, 0, 60), (0, 0, -1)))
def held(n):
    return {"Stress": n}

@study("At rest", input="Load", to=(0, 60), motions={"lift": 0})
def rest(n):
    return {"Stress": n}`);
    expect(up!.motions).toEqual({ lift: 40, turn: -30.5 });
    expect(rest!).not.toHaveProperty("motions");
  });

  it("says where on its piece a value is, for a label to stand there", async ({ expect }) => {
    const [s] = await studies(`@study("Load", input="Load", to=(0, 60))
def load(n):
    return {"Stress": (n, "MPa", tank, (0, -20, 5), "max", 25, "PETG"), "Lift": (n, bolts, Vector(-10, 0, 35)), "Sag": (n, "mm", tank)}`);
    expect(s!.values.map((v) => v.spot)).toEqual([[0, -20, 5], [-10, 0, 35], undefined]);
    expect(s!.values.map((v) => v.solids)).toEqual([[0], [1, 2], [0]]);
    expect(s!.values[0]!.limit).toEqual({ side: "max", value: 25, label: "PETG" });
  });

  it("validates a spot in world coordinates when its piece sits inside a moved compound", async ({ expect }) => {
    const moved = (spot: string) => `from build123d import *
from ocp_vscode import show
base = Box(10, 10, 10)
base.label = "base"
pin = Pos(0, 10, 0) * Cylinder(5, 10)
pin.label = "pin"
sub = Compound(children=[pin], label="sub")
sub.location = Pos(100, 0, 0) * Rot(0, 0, 90)

@study("Load", input="Load", to=(0, 10))
def load(n):
    return {"Stress": (n, "MPa", pin, ${spot})}

show(base, sub)
`;
    // Rot(0, 0, 90) turns (0, 10, 0) to (-10, 0, 0), then Pos(100, 0, 0) puts pin at (90, 0, 0).
    const [ok] = madeSaid((await runMain(folder(), moved("(90, 0, 0)"), join(DIR, "cache"))).stderr).kept!.made!.studies!;
    expect(ok!.values[0]!.spot).toEqual([90, 0, 0]);
    const bad = await runMain(folder(), moved("(0, 10, 0)"), join(DIR, "cache")).then(
      (r) => r.stderr,
      (e: { stderr: string }) => e.stderr,
    );
    const err = bad.split("\n").find((l) => l.startsWith("ERROR: "));
    expect(err && (JSON.parse(err.slice(7)) as { message: string }).message).toMatch(/the spot of 'Stress' is 86 mm off pin/);
  });

  it("scales desk-speaker's Box size range when multiple size sliders raise air past 1 L", async ({ expect }) => {
    const src = readFileSync(join(import.meta.dirname, "examples", "desk-speaker.py"), "utf8");
    const { params } = await readPython(src);
    const byName = new Map(params.map((p) => [p.name, p]));
    const withParams = (values: Record<string, number>) =>
      setPython(
        src,
        Object.entries(values).map(([k, v]) => [byName.get(k)!, { kind: "number", value: v }] as const),
      );
    for (const [values, overOne] of [
      [{ width: 120, depth: 120 }, true],
      [{ width: 140, height: 140, depth: 140, wall: 2.4 }, true],
      [{ width: 94, height: 92, depth: 58, wall: 4 }, false],
    ] as const) {
      const [boxSize] = madeSaid((await runMain(folder(), withParams(values), join(DIR, "cache"))).stderr).kept!.made!.studies!;
      expect(boxSize!.name).toBe("Box size");
      expect(boxSize!.input.start).toBeGreaterThanOrEqual(boxSize!.at[0]!);
      expect(boxSize!.input.start).toBeLessThanOrEqual(boxSize!.at.at(-1)!);
      if (overOne) expect(boxSize!.input.start).toBeGreaterThan(1);
    }
  });

  it("keeps self-watering-planter's tank floor watertight across pot widths and starts Watering within limits", async ({ expect }) => {
    const src = readFileSync(join(import.meta.dirname, "examples", "self-watering-planter.py"), "utf8");
    const { params } = await readPython(src);
    const byName = new Map(params.map((p) => [p.name, p]));
    const withParams = (values: Record<string, number>) =>
      setPython(
        src,
        Object.entries(values).map(([k, v]) => [byName.get(k)!, { kind: "number", value: v }] as const),
      );
    const probe = `
_sec = section(tank, Plane.XY.offset(FLOOR + 0.5))
_faces = list(_sec.faces())
_inners = [len(f.inner_wires()) for f in _faces]
_wall_min = _faces[0].outer_wire().distance_to(_faces[0].inner_wires()[0]) if len(_faces) == 1 and _inners[0] == 1 else -1
echo(floor_faces=len(_faces), floor_inners=_inners, floor_wall=_wall_min)
`;
    for (const [values, minWall] of [
      [{ soil_width: 140, wall: 2.0, pot_gap: 1.5 }, 2.0],
      [{ soil_width: 100 }, 2.4],
    ] as const) {
      const { stderr } = await runMain(folder(), `${withParams(values)}\n${probe}`, join(DIR, "cache"));
      const echo = stderr
        .split("\n")
        .filter((l) => l.startsWith("ECHO: "))
        .map((l) => JSON.parse(l.slice(6)) as { args: Array<{ name?: string; value: string }> })
        .find((e) => e.args.some((a) => a.name === "floor_faces"));
      const measured = Object.fromEntries((echo?.args ?? []).map((a) => [a.name, JSON.parse(a.value)]));
      expect([measured.floor_faces, measured.floor_inners]).toEqual([1, [1]]);
      expect(measured.floor_wall).toBeGreaterThanOrEqual(minWall - 0.1);
    }

    for (const values of [
      { drinks: 15, days: 3 },
      { drinks: 70, days: 10 },
    ] as const) {
      const [watering] = madeSaid((await runMain(folder(), withParams(values), join(DIR, "cache"))).stderr).kept!.made!.studies!;
      expect(watering!.name).toBe("Watering");
      const start = watering!.input.start;
      expect(start).toBeGreaterThanOrEqual(watering!.at[0]!);
      expect(start).toBeLessThanOrEqual(watering!.at.at(-1)!);
      expect(start / values.drinks).toBeGreaterThanOrEqual(values.days);
      const room = watering!.values.find((v) => v.label === "Room under the overflow")!;
      expect(valueAt(watering!.at, room.values, start)).toBeGreaterThanOrEqual(0);
      expect(holdsAt(watering!, start).now).toBe(true);
    }
  });

  it("takes min as minutes where no limit comes after it", async ({ expect }) => {
    const [s] = await studies(`@study("Times", input="x", to=(0, 60))
def times(x):
    return {"Cool": (x, "min", tank, "max", 90), "Wait": (x, "min"), "Left": (x, "min", 5), "Dry": (x, "min", "min", 5)}`);
    expect(s!.values.map((v) => [v.unit, v.limit?.side])).toEqual([["min", "max"], ["min", undefined], ["", "min"], ["min", "min"]]);
  });

  it("has a gap where a value is not a number", async ({ expect }) => {
    const [s] = await studies(`@study("Gaps", input="x", to=(0, 60))
def gaps(x):
    return {"None": None if x < 2 else x, "Root": (x - 30) ** 0.5, "Far": math.inf if x > 58 else x}`);
    const gone = (values: ReadonlyArray<number | null>) => values.flatMap((v, i) => (v === null ? [i] : []));
    expect(gone(s!.values[0]!.values)).toEqual([0, 1]);
    expect(gone(s!.values[1]!.values)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(gone(s!.values[2]!.values)).toEqual([59, 60]);
    const [d] = await studies(`@study("Divided", input="x", to=(0, 60))
def divided(x):
    return {"One over": 1 / x}`);
    expect(gone(d!.values[0]!.values)).toEqual([0]);
  });

  const over = (body: string, head = 'input="x", to=(0, 10)') => `@study("Wrong", ${head})\ndef wrong(x):\n    return ${body}`;
  it.for([
    ["a mistake inside, at its own line", over("{'a': undefined_name}"), /^study 'Wrong': NameError at x = 0: /, 12],
    ["no value anywhere", over("{'a': 1 / 0}"), /no value at any input.*division by zero/, 12],
    ["a value never a number", over("{'a': None}"), /'a' is not a number at any input from 0 to 10/, 10],
    ["no values by label", over("x"), /returns its values by label/, 10],
    ["a word where the number goes", over("{'a': ('5', 'N')}"), /'a' starts with '5', which is not a number/, 10],
    ["a boolean where the number goes", over("{'a': True}"), /'a' starts with True, which is not a number/, 10],
    ["a limit without its side", over("{'a': (x, 'N', tank, 25)}"), /'max' or 'min', limit/, 10],
    ["a boolean limit value", over("{'a': (x, 'N', 'max', True)}"), /'max' or 'min', limit/, 10],
    ["a non-string limit label", over("{'a': (x, 'N', 'max', 25, 99)}"), /'max' or 'min', limit/, 10],
    ["a limit that moves", over("{'a': (x, 'N', 'max', x + 1)}"), /limit of 'a' changes with the input, at x = 0\.166667: .*'min', 0\)/, 10],
    ["a piece not shown", over("{'a': (x, 'N', Box(1, 1, 1))}"), /'a' is about a piece that is not in what the program shows/, 10],
    ["a range the wrong way round", over("{'a': x}", 'input="x", to=(10, 0)'), /to is the input's range/, 10],
    ["a boolean range", over("{'a': x}", 'input="x", to=(False, True)'), /to is the input's range/, 10],
    ["a NumPy boolean range", `import numpy as np\n${over("{'a': x}", 'input="x", to=(np.False_, np.True_)')}`, /to is the input's range/, 11],
    ["a string range", over("{'a': x}", 'input="x", to="05"'), /to is the input's range/, 10],
    ["a bytes range", over("{'a': x}", 'input="x", to=b"05"'), /to is the input's range/, 10],
    ["an overflowing range", over("{'a': x}", 'input="x", to=(0, 10**400)'), /to is the input's range/, 10],
    ["a start outside it", over("{'a': x}", 'input="x", to=(0, 10), start=11'), /start=11 is outside/, 10],
    ["an overflowing start", over("{'a': x}", 'input="x", to=(0, 10), start=10**400'), /is outside/, 10],
    ["a NumPy boolean start", `import numpy as np\n${over("{'a': x}", 'input="x", to=(0, 10), start=np.True_')}`, /is outside/, 11],
    ["a NumPy boolean value", `import numpy as np\n${over("{'a': np.True_}")}`, /'a' starts with np\.True_, which is not a number/, 11],
    ["a NumPy boolean limit", `import numpy as np\n${over("{'a': (x, 'N', 'max', np.True_)}")}`, /'max' or 'min', limit/, 11],
    ["an overflowing limit", over("{'a': (x, 'N', 'max', 10**400)}"), /'a' has a limit that is not a number/, 10],
    ["a cut across nothing", over("{'a': x}", 'input="x", to=(0, 10), section="front"'), /section is the axis/, 10],
    ["a cut at NaN", over("{'a': x}", 'input="x", to=(0, 10), section=("y", math.nan)'), /section is the axis/, 10],
    ["a cut at infinity", over("{'a': x}", 'input="x", to=(0, 10), section=("y", math.inf)'), /section is the axis/, 10],
    ["a cut at a boolean", over("{'a': x}", 'input="x", to=(0, 10), section=("y", True)'), /section is the axis/, 10],
    ["a filling with no function", over("{'a': x}", 'input="x", to=(0, 10), fill=(tank, 5)'), /fill is the piece it fills and a function of the input/, 10],
    ["a filling with a double-minus axis", over("{'a': x}", 'input="x", to=(0, 10), fill=(tank, lambda x: x, "--z")'), /fill is the piece it fills and a function of the input/, 10],
    ["a filling cut across its own way", over("{'a': x}", 'input="x", to=(0, 10), section=("z", 0), fill=(tank, lambda x: x)'), /it fills along z and is cut across it/, 10],
    ["a filling of a piece not shown", over("{'a': x}", 'input="x", to=(0, 10), fill=(Box(1, 1, 1), lambda x: x)'), /it fills a piece that is not in what the program shows/, 10],
    ["a push no way", over("{'a': x}", 'input="x", to=(0, 10), push=((0, 0, 0), (0, 0, 0))'), /push is where it pushes and which way/, 10],
    ["an overflowing push", over("{'a': x}", 'input="x", to=(0, 10), push=((10**400, 0, 0), (0, 0, -1))'), /push is where it pushes and which way/, 10],
    ["a state of no motion of its", over("{'a': x}", 'input="x", to=(0, 10), motions={"open": 1}'), /motions says 'open', which is no motion this part plays: it has none.*# \[0:100\]/, 10],
    ["a state past the end of a motion", `def lift(v):  # [0:40]\n    tank.location = Pos(0, 0, v)\n\n${over("{'a': x}", 'input="x", to=(0, 10), motions={"lift": 90}')}`, /motions says lift is at 90, and it goes from 0 to 40/, 13],
    ["a state that is no number", over("{'a': x}", 'input="x", to=(0, 10), motions="lift"'), /motions is how far along each of the part's motions it stands/, 10],
    ["a state at infinity", over("{'a': x}", 'input="x", to=(0, 10), motions={"lift": math.inf}'), /motions is how far along each of the part's motions it stands/, 10],
    ["an overflowing state", over("{'a': x}", 'input="x", to=(0, 10), motions={"lift": 10**400}'), /motions is how far along each of the part's motions it stands/, 10],
    ["a spot on no piece", over("{'a': (x, 'N', (0, 0, 5))}"), /'a' has a spot and no piece/, 10],
    ["a spot that is no point", over("{'a': (x, 'N', tank, (0, 5))}"), /'a' is \(value, unit, piece, \(x, y, z\)/, 10],
    ["a spot with a boolean", over("{'a': (x, 'N', tank, (True, 0, 0))}"), /'a' is \(value, unit, piece, \(x, y, z\)/, 10],
    ["a spot that overflows", over("{'a': (x, 'N', tank, (10**400, 0, 0))}"), /'a' is \(value, unit, piece, \(x, y, z\)/, 10],
    ["a spot that moves", over("{'a': (x, 'N', tank, (20, 0, x))}"), /the spot of 'a' changes with the input/, 10],
    ["a spot off its piece", over("{'a': (x, 'N', tank, (0, 0, 80))}"), /the spot of 'a' is 60 mm off tank/, 10],
    ["two inputs", '@study("Wrong", input="x", to=(0, 10))\ndef wrong(x, y):\n    return {"a": x}', /takes one input, the study's, got 2/, 10],
    ["a part built at each point", over("{'a': time.sleep(0.2) or x}"), /it takes 0\.2\d* s a point, 1\d s for its 61, where a study gets 2 s: keep arithmetic alone in wrong/, 10],
  ] as Array<[string, string, RegExp, number]>)("refuses %s", async ([, said, message, line], { expect }) => {
    const told = await refused(said);
    expect(told.message).toMatch(message);
    expect(told.line).toBe(line);
  });

  it("refuses two of one name", async ({ expect }) => {
    expect((await refused(`${over("{'a': x}")}\n\n${over("{'a': x}")}`)).message).toMatch(/there is one of that name already/);
  });
});
