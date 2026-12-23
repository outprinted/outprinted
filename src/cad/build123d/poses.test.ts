import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readObjects } from "../mesh/objects.testing";
import { afterAll, describe, expect, it } from "vitest";
import { leftAsk, leftSaid } from "./behind";
import { runMain } from "./exact.testing";
import { buildPart } from "../kind.testing";
import { motionsOf } from "./program";
import { locatePython } from "./run";
import { inBox } from "../jobs";
import type { ParsedMesh } from "../mesh/triangles";
import { compose, IDENTITY, movesAt } from "../moves";
import { layoutOf, type Made, madeSaid, momentsOf, movesOf, type Poses } from "./poses";

/**
 * Where a build123d program moves its pieces, as its run says it (build123d/runner.py)
 * and its reader keeps it (poses.ts): each piece by its place in the build, so two
 * doors labelled alike, or two pieces left unlabelled, each move as their own motion
 * moves them, with nothing said of their order; a lid resting on its box stays a piece
 * beside a knob that turns, of which no pose speaks for the two; a bought part
 * is left behind by a pose that moves every piece it sits in, as surely built
 * again from the op cache as at first, and not where something that stays holds
 * it, where it is the larger of the two and the piece comes off it, or where the
 * print layout leaves one fitted once printed; the motions the
 * language names before anything is built are those the run plays, and a range or
 * signature the run cannot read is said; and a wheel turning more than half a turn
 * between two of the positions first kept is played the way it turns, one turning too
 * fast even at the most positions said. Where build123d's Python runtime is not
 * installed nothing is run.
 */
const python = locatePython();
const DIR = mkdtempSync(join(tmpdir(), "app-poses-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

let runs = 0;
/** A program run as a build runs it, with the op cache in `cache` where given: its solids' names and meshes, its poses as CAD keeps them, its solids' pieces as it said them, what it warned, and the STEP it wrote. */
async function run(main: string, cache?: string): Promise<{ names: string[]; meshes: ParsedMesh[]; poses?: Poses; made?: Made; warnings: Array<{ file?: string; line?: number; message: string }>; out: string }> {
  const dir = join(DIR, String(runs++));
  mkdirSync(dir);
  const { stderr, out } = await runMain(dir, main, cache);
  const lines = stderr.split("\n");
  const objects = readObjects(new Uint8Array(readFileSync(`${out}.objects`)))!;
  const kept = madeSaid(stderr).kept;
  const left = leftAsk(kept);
  const behind = left ? leftSaid(kept!, await inBox("leftBehind", objects.map((o) => o.mesh), left)).map((message) => ({ message })) : [];
  return {
    names: objects.map((o) => o.name),
    meshes: objects.map((o) => o.mesh),
    poses: kept?.poses,
    made: kept?.made,
    warnings: [...lines.filter((l) => l.startsWith("WARNING: ")).map((l) => JSON.parse(l.slice(9)) as { file?: string; line?: number; message: string }), ...behind],
    out,
  };
}

const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";

/** A cabinet whose two doors are both labelled "door", each swung by a motion of its own. */
const CABINET = `${HEAD}body = Box(100, 40, 80, align=(Align.CENTER, Align.MIN, Align.MIN))
body.label = "cabinet"
body.color = Color("white")
left = Pos(-50, -2, 0) * Box(50, 2, 80, align=(Align.MIN, Align.MIN, Align.MIN))
right = Pos(0, -2, 0) * Box(50, 2, 80, align=(Align.MIN, Align.MIN, Align.MIN))
left.label = "door"
right.label = "door"
left.color = Color("orange")
right.color = Color("orange")
l_at = left.location
r_at = right.location
show(Compound(children=[body, left, right], label="cabinet"))

def open_left(angle):  # [0:90]
    left.location = Pos(-50, -2, 0) * Rot(0, 0, -angle) * Pos(50, 2, 0) * l_at

def open_right(angle):  # [0:90]
    right.location = Pos(50, -2, 0) * Rot(0, 0, angle) * Pos(-50, 2, 0) * r_at
`;

/** A box and its lid shown with no labels, the lid lifted by a motion. */
const UNLABELLED = `${HEAD}base = Box(40, 40, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid = Pos(0, 0, 20) * Box(40, 40, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid_at = lid.location
show(base, lid)

def lift(height):  # [0:30]
    lid.location = Pos(0, 0, height) * lid_at
`;

/** A box, a lid resting on it and a knob on its front that a motion turns. */
const LIDKNOB = `${HEAD}body = Box(60, 40, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Pos(0, 0, 2) * Box(56, 36, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
body.color = Color("white")
lid = Pos(0, 0, 30) * Box(60, 40, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid.label = "lid"
lid.color = Color("orange")
knob = Pos(0, -20, 15) * Rot(90, 0, 0) * Cylinder(5, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
knob.label = "knob"
knob.color = Color("gray")
knob_at = knob.location
show(Compound(children=[body, lid, knob], label="box"))

def turn(angle):  # [0:90] Knob
    knob.location = Pos(0, -20, 15) * Rot(0, angle, 0) * Pos(0, 20, -15) * knob_at
`;

/** A case with a card in a slot in its back, printed face down: the card closed in by the print, or fitted once it is printed where `bought` is `"after"`, in the case's group where `grouped`, else beside it, where the flip leaves it. */
const CASE = (grouped: boolean, bought = "True") => `${HEAD}shell = Box(80, 50, 10, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Box(86, 54, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))
shell.label = "case"
shell.color = Color("white")
card = Pos(0, 0, 2) * Box(86, 54, 1, align=(Align.CENTER, Align.CENTER, Align.MIN)) & Box(80, 50, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
card.label = "card"
card.color = Color("blue")
card.bought = ${bought}
${grouped ? 'case_ = Compound(children=[shell, card], label="case")\nshow(case_)' : "show(shell, card)"}

def printed():
${grouped ? "    case_.location = Pos(0, 0, 10) * Rot(180, 0, 0) * case_.location" : "    shell.location = Pos(0, 0, 10) * Rot(180, 0, 0) * shell.location"}
`;

/**
 * A clamshell with a magnet sealed in the base under the seam, where the lid's hinge knuckle,
 * hanging below the seam behind the base, gives the lid a box round it smaller than the base's; and a hinge pin in
 * the lid's group, which the exploded view pulls out of its knuckle.
 */
const CLAMSHELL = `${HEAD}base = Box(60, 40, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
base -= Pos(-20, -10, 19.2) * Cylinder(4.15, 3.15, align=(Align.CENTER, Align.CENTER, Align.MAX))
base.label = "base shell"
base.color = Color("gray")
magnet = Pos(-20, -10, 16.05) * Cylinder(4, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
magnet.label = "magnet"
magnet.color = Color("silver")
magnet.bought = True
lid = Pos(0, 0, 20) * Box(60, 40, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid += Pos(0, 23, 20) * Box(50, 6, 7.2)
lid -= Pos(0, 23, 20) * Rot(0, 90, 0) * Cylinder(1.1, 52)
lid.label = "lid shell"
lid.color = Color("gray")
pin = Pos(0, 23, 20) * Rot(0, 90, 0) * Cylinder(1, 50)
pin.label = "hinge pin"
pin.color = Color("white")
pin.bought = "after"
lid_grp = Compound(children=[lid, pin], label="lid")
show(Compound(children=[Compound(children=[base, magnet], label="base"), lid_grp], label="box"))

def exploded():
    lid_grp.location = Pos(0, 0, 30) * lid_grp.location
    pin.location = Pos(-70, 0, 0) * pin.location
`;

/**
 * A bought rod through a rounded bracket's bore, 0.2 mm off it, whose triangles run its whole length so that its
 * vertices sit only at its ends, far past the bracket: `printed()` moves the bracket, or their group where `grouped`.
 * The bracket's rounds take its mesh long enough to be kept in the op cache.
 */
const ROD = (grouped: boolean) => `${HEAD}bracket = fillet(Box(20, 12, 16, align=(Align.CENTER, Align.CENTER, Align.MIN)).edges(), 1.5)
bracket -= Pos(0, 0, 8) * Rot(90, 0, 0) * Cylinder(4.2, 20)
bracket.label = "bracket"
rod = Pos(0, 0, 8) * Rot(90, 0, 0) * Cylinder(4, 120)
rod.label = "rod"
rod.bought = True
${grouped ? 'holder = Compound(children=[bracket, rod], label="holder")\nshow(holder)' : "show(bracket, rod)"}

def printed():
${grouped ? "    holder.location = Pos(40, 0, 0) * holder.location" : "    bracket.location = Pos(40, 0, 0) * bracket.location"}
`;

/** A bought shaft through two blocks, longer than either, and a magnet in the right one: the exploded view lifts that block, and a motion slides both along the shaft. */
const SHAFT = `${HEAD}left = Pos(-30, 0, 0) * Box(10, 12, 16, align=(Align.CENTER, Align.CENTER, Align.MIN))
left -= Pos(-30, 0, 8) * Rot(0, 90, 0) * Cylinder(3.15, 20)
left.label = "left block"
right = Pos(30, 0, 0) * Box(10, 12, 16, align=(Align.CENTER, Align.CENTER, Align.MIN))
right -= Pos(30, 0, 8) * Rot(0, 90, 0) * Cylinder(3.15, 20)
magnet = Pos(30, 0, 14) * Cylinder(3, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
right -= magnet
right.label = "right block"
magnet.label = "magnet"
magnet.bought = "after"
shaft = Pos(0, 0, 8) * Rot(0, 90, 0) * Cylinder(3, 90)
shaft.label = "shaft"
shaft.bought = "after"
show(left, right, shaft, magnet)

def exploded():
    right.location = Pos(0, 0, 30) * right.location

def slide(d):  # [0:10]
    left.location = Pos(d, 0, 0) * left.location
    right.location = Pos(d, 0, 0) * right.location
`;

/** A knob on a bought shaft that runs in a bearing of the wall, held to it by four screws of one name, which `mark` says of as a group: the exploded view pulls the knob off, and a motion turns it. */
const KNOB = (mark: string) => `${HEAD}wall = Box(40, 10, 40) - Rot(90, 0, 0) * Cylinder(8, 10)
wall.label = "wall"
bearing = Rot(90, 0, 0) * (Cylinder(8, 10) - Cylinder(4, 10))
bearing.label = "bearing"
bearing.bought = "after"
shaft = Pos(0, -10, 0) * Rot(90, 0, 0) * Cylinder(4, 30)
shaft.label = "shaft"
shaft.bought = "after"
knob = Pos(0, -20, 0) * Rot(90, 0, 0) * (Cylinder(20, 10) - Cylinder(4, 10))
screws = Compound(children=[Rot(0, 90 * i, 0) * Pos(14, -20, 0) * Rot(90, 0, 0) * Cylinder(1.5, 10) for i in range(4)], label="screws")
for screw in screws.children:
    knob -= screw
    screw.label = "M3 screw"
screws.bought = "after"
${mark}
knob.label = "knob"
show(Compound(children=[wall, bearing, shaft, knob, screws], label="dial"))

def exploded():
    knob.location = Pos(0, -40, 0)

def turn(angle):  # [0:90]
    knob.location = Rot(0, angle, 0)
`;

/** A flap on a camera bought whole, a face and a lens, larger than the flap: the exploded view lifts the flap off it, and a motion swings it aside. */
const FLAP = `${HEAD}face = Box(60, 30, 6, align=(Align.CENTER, Align.CENTER, Align.MAX)) - Cylinder(6, 6, align=(Align.CENTER, Align.CENTER, Align.MAX))
face.label = "face"
lens = Cylinder(6, 6, align=(Align.CENTER, Align.CENTER, Align.MAX))
lens.label = "lens"
camera = Compound(children=[face, lens], label="camera")
camera.bought = "after"
flap = Cylinder(9, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
flap.label = "flap"
show(Compound(children=[camera, flap], label="privacy flap"))

def exploded():
    flap.location = Pos(0, 0, 20)

def swing(angle):  # [0:90]
    flap.location = Pos(-20, 0, 0) * Rot(0, 0, angle) * Pos(20, 0, 0)
`;

/** A box whose lid each motion swings, its signature written each way the runner reads one, one whose range is not of numbers, and a function of two values. */
const FORMS = `${HEAD}box = Box(40, 40, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
box.label = "box"
box.color = Color("white")
lid = Pos(0, 0, 20) * Box(40, 40, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid.label = "lid"
lid.color = Color("orange")
lid_at = lid.location
show(Compound(children=[box, lid], label="box"))

def wrapped(
    angle,
):  # [0:110] Lid angle
    lid.location = Pos(0, 20, 20) * Rot(-angle, 0, 0) * Pos(0, -20, -20) * lid_at

def under(angle):
    # [0:90] Lid angle
    lid.location = Pos(0, 20, 20) * Rot(-angle, 0, 0) * Pos(0, -20, -20) * lid_at

def typed(angle: float):  # [0:45] Lid angle
    lid.location = Pos(0, 20, 20) * Rot(-angle, 0, 0) * Pos(0, -20, -20) * lid_at

def spin(a):  # [0:2*pi]
    lid.location = Rot(0, 0, a * 180 / 3.14159265358979) * lid_at

def two(a, b):  # [0:10]
    lid.location = Pos(0, 0, a + b) * lid_at
`;

/**
 * A spinning top's head: a deck screwed onto the body by four screws, a hollow ring turning
 * round the deck whose box holds the screws in its empty bore, its material 3.5 mm off them; and a bearing in the
 * body's bore, in the body's group, a knobbed shaft through it, whose box holds the bearing, turning the other way.
 */
const TOP = `${HEAD}body = Cylinder(20, 10, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Cylinder(5.5, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Cylinder(2.7, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
body.color = Color("white")
bearing = Pos(0, 0, 2) * (Cylinder(5.5, 5, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(2.5, 5, align=(Align.CENTER, Align.CENTER, Align.MIN)))
bearing.label = "bearing"
bearing.color = Color("silver")
bearing.bought = "after"
deck = Pos(0, 0, 10) * (Cylinder(15.5, 3, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(2.7, 3, align=(Align.CENTER, Align.CENTER, Align.MIN)))
deck.label = "deck"
deck.color = Color("orange")
screws = []
for i in range(4):
    at = Rot(0, 0, 90 * i) * Pos(11.2, 0, 8)
    body -= at * Cylinder(1, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
    deck -= at * Cylinder(1, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
    screw = at * Cylinder(1, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
    screw.label = "screw"
    screw.color = Color("gray")
    screw.bought = True
    screws.append(screw)
ring = Pos(0, 0, 8.5) * (Cylinder(23.4, 14.5, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(15.75, 14.5, align=(Align.CENTER, Align.CENTER, Align.MIN)))
ring -= Cylinder(20.5, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
ring.label = "ring"
ring.color = Color("blue")
shaft = Pos(0, 0, -5) * Cylinder(2.5, 30, align=(Align.CENTER, Align.CENTER, Align.MIN)) + Pos(0, 0, 25) * Cylinder(8, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
shaft.label = "shaft"
shaft.color = Color("red")
ring_at = ring.location
shaft_at = shaft.location
show(Compound(children=[Compound(children=[body, bearing], label="body"), Compound(children=[deck, Compound(children=screws, label="screws")], label="deck"), ring, shaft], label="top"))

def turn(angle):  # [0:360] Ring turn
    ring.location = Rot(0, 0, angle) * ring_at
    shaft.location = Rot(0, 0, -3 * angle) * shaft_at
`;

/** A slow wheel and a fast bar geared `ratio`:1 off it, each about its own axis, over the input's one turn. */
const TRAIN = (ratio: number) => `${HEAD}slow = Cylinder(30, 5)
slow.label = "slow"
slow.color = Color("orange")
fast = Pos(60, 0, 0) * Box(20, 4, 5)
fast.label = "fast"
fast.color = Color("gray")
fast_at = fast.location
show(Compound(children=[slow, fast], label="train"))

def drive(angle):  # [0:360] Input
    slow.location = Rot(0, 0, angle)
    fast.location = Pos(60, 0, 0) * Rot(0, 0, -${ratio} * angle) * Pos(-60, 0, 0) * fast_at
`;

/** The line a program defines a function on. */
const lineOf = (program: string, fn: string) => program.split("\n").findIndex((l) => l.startsWith(`def ${fn}(`)) + 1;

/** A base with an arm a motion swings, built where `flag` is set (`setting`, its declaration), and swung only where it is built. */
const ARM = (setting: string, flag = "arm_on") => `${HEAD}${setting}base = Box(20, 20, 4, align=(Align.MIN, Align.MIN, Align.MIN))
base.label = "base"
arm = Pos(0, 0, 4) * Box(20, 4, 4, align=(Align.MIN, Align.MIN, Align.MIN))
arm.label = "arm"
if ${flag}:
    show(base, arm)
else:
    show(base)

def swing(angle):  # [0:90]
    if ${flag}:
        arm.location = Rot(0, 0, angle) * arm.location
`;

describe.skipIf(!python)("a build123d program's poses", () => {
  it("move each piece by its place in the build, two of one name or none apart", { timeout: 60_000 }, async () => {
    const cabinet = await run(CABINET);
    const moved = (name: string) => movesOf(cabinet.names.length, cabinet.poses!.motions!.find((m) => m.name === name)!.positions.at(-1)!).map(Boolean);
    expect([cabinet.names, moved("open_left"), moved("open_right")]).toEqual([["cabinet", "door", "door"], [false, true, false], [false, false, true]]);
    // Each door moved by one motion, nothing is said of two motions' order.
    expect(cabinet.warnings).toEqual([]);
    // Two pieces left unlabelled: the lid lifts alone.
    const box = await run(UNLABELLED);
    expect([box.names, movesOf(box.names.length, box.poses!.motions![0].positions.at(-1)!).map(Boolean)]).toEqual([["part", "part"], [false, true]]);
  });

  it("lay a part looked at partway through a motion out to print from where it is at rest, with a printed() and with none", { timeout: 60_000 }, async () => {
    /** Each solid's lowest corner where `at` moves it, to 0.01 mm. */
    const corners = (meshes: ParsedMesh[], at: Poses["printed"]) =>
      meshes.map(({ tris }, i) => {
        const low = [Infinity, Infinity, Infinity];
        for (let o = 0; o < tris.length; o += 3) {
          const p = compose(at?.[i] ?? IDENTITY, [1, 0, 0, tris[o]!, 0, 1, 0, tris[o + 1]!, 0, 0, 1, tris[o + 2]!]);
          [p[3], p[7], p[11]].forEach((v, k) => (low[k] = Math.min(low[k]!, Math.round(v! * 100) / 100 + 0)));
        }
        return low;
      });
    const flipped = `${UNLABELLED}
def printed():
    lid.location = Pos(60, 0, 0) * Rot(180, 0, 0) * Pos(0, 0, -22) * lid_at
`;
    for (const [program, lies] of [[UNLABELLED, [-20, -20, 20]], [flipped, [40, -20, 0]]] as const) {
      const rest = await run(program), up = await run(`${program}\n# motions at: {"lift": 30}\n`);
      expect([corners(rest.meshes, undefined)[1], corners(up.meshes, undefined)[1]]).toEqual([[-20, -20, 20], [-20, -20, 50]]);
      for (const { meshes, poses } of [rest, up]) expect(corners(meshes, layoutOf(poses))).toEqual([[-20, -20, 0], lies]);
      expect(up.warnings).toEqual([]);
    }
    // A tray a motion turns over prints no worse for it: its floor is no overhang, as at rest.
    const tray = `${HEAD}tray = Box(60, 60, 20, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Box(56, 56, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
show(tray)

def turn_over(angle):  # [0:180]
    tray.location = Rot(angle, 0, 0)
`;
    for (const code of [tray, `${tray}\n# motions at: {"turn_over": 180}\n`]) {
      const { report } = await buildPart({ code });
      expect([report.ok, report.diagnostics.filter((d) => d.category === "printing")]).toEqual([true, []]);
    }
  });

  it("keep a lid resting on its box a piece beside a knob a motion turns", { timeout: 60_000 }, async () => {
    const r = await run(LIDKNOB);
    // Each solid its own piece, as the run says its program's pieces, which the pulled-apart view and the report take.
    expect(new Set(r.made?.pieces).size).toBe(r.names.length);
  });

  it("are of the motions the language names, and a range or signature the run cannot read is said", { timeout: 60_000 }, async () => {
    const r = await run(FORMS);
    expect([await motionsOf(FORMS), r.poses?.motions?.map((m) => m.name)]).toEqual([["wrapped", "under", "typed"], ["wrapped", "under", "typed"]]);
    expect(r.warnings).toEqual([
      { file: "main.py", line: lineOf(FORMS, "spin"), message: "spin's range [0:2*pi] is not of numbers, so it is not played: write its ends as numbers, `# [0:6.2832]`" },
      { file: "main.py", line: lineOf(FORMS, "two"), message: "two has a range but takes more or fewer than one parameter, so it is not played: a motion takes one value, `def two(value):`" },
    ]);
  });

  it("say where a pose leaves behind a bought part that sits in what it moves, and say nothing where it moves them as one group", { timeout: 60_000 }, async () => {
    expect((await run(CASE(false))).warnings).toEqual([
      { message: "printed() moves case and leaves card behind, a bought part that sits in it: put it in case's group (`Compound(children=[...])`), so every pose moves it with what it sits in, or mark it `bought = \"after\"` where it goes in once the part is printed" },
    ]);
    expect((await run(CASE(true))).warnings).toEqual([]);
  });

  it("say nothing of a part fitted once printed that the print layout leaves where it stands in use", { timeout: 60_000 }, async () => {
    expect((await run(CASE(false, '"after"'))).warnings).toEqual([]);
  });

  it("hold a bought part to the piece whose material is round it, not to the smallest box round it, and say nothing of one in its group a pose moves on its own", { timeout: 60_000 }, async () => {
    expect((await run(CLAMSHELL)).warnings).toEqual([]);
  });

  it("hold a bought part to the pieces whose material it sits in, not to one whose box holds it, and leave it behind with none of them", { timeout: 60_000 }, async () => {
    // The screws stay with the deck they sit in while the ring round them turns; the bearing with the body while the shaft through it turns.
    expect((await run(TOP)).warnings).toEqual([]);
    // The shaft is held by the block the exploded view leaves where it is, and is what both blocks slide along; the magnet goes with neither move.
    expect((await run(SHAFT)).warnings).toEqual([
      { message: "exploded() and slide move right block and leave magnet behind, a bought part that sits in it: put it in right block's group (`Compound(children=[...])`), so every pose moves it with what it sits in, or mark it `fixed = True` where it stays put by design" },
    ]);
  });

  it("say what one piece leaves behind once, and nothing of a part held by another bought part, marked fixed or giving way with its group, or larger than the piece that comes off it", { timeout: 60_000 }, async () => {
    expect((await run(KNOB(""))).warnings).toEqual([
      { message: "exploded() and turn move knob and leave 4× M3 screw behind, bought parts that sit in it: put them in knob's group (`Compound(children=[...])`), so every pose moves them with what they sit in, or mark them `fixed = True` where they stay put by design" },
    ]);
    const fixed = await run(KNOB("screws.fixed = True"));
    expect([fixed.warnings, fixed.made?.fixed?.length]).toEqual([[], 4]);
    const giving = await run(KNOB("screws.gives_way = True"));
    expect([giving.warnings, giving.made?.givesWay?.length]).toEqual([[], 4]);
    expect((await run(FLAP)).warnings).toEqual([]);
  });

  it("say the same of a long bought part built again from the op cache, which keeps its triangles and not its solids'", { timeout: 90_000 }, async () => {
    const cache = mkdtempSync(join(DIR, "cache-"));
    const behind = [{ message: "printed() moves bracket and leaves rod behind, a bought part that sits in it: put it in bracket's group (`Compound(children=[...])`), so every pose moves it with what it sits in, or mark it `bought = \"after\"` where it goes in once the part is printed" }];
    for (const [grouped, said] of [
      [false, behind],
      [true, []],
    ] as const) {
      const first = await run(ROD(grouped), cache);
      const again = await run(ROD(grouped), cache);
      expect([first.warnings, again.warnings]).toEqual([said, said]);
    }
  });

  it("keep a motion that moves no piece at a setting still there, unplayed and no warning, and warn of one in a program no setting changes", { timeout: 60_000 }, async () => {
    const off = await run(ARM("arm_on = False\n\n"));
    expect([off.warnings, off.poses?.motions, off.poses?.still]).toEqual([[], undefined, [{ name: "swing", line: lineOf(ARM("arm_on = False\n\n"), "swing") }]]);
    const on = await run(ARM("arm_on = True\n\n"));
    expect([on.warnings, on.poses?.motions?.map((m) => m.name), on.poses?.still]).toEqual([[], ["swing"], undefined]);
    const fixed = ARM("ARM_ON = False\n\n", "ARM_ON");
    const always = await run(fixed);
    expect([always.warnings, always.poses?.still]).toEqual([[{ file: "main.py", line: lineOf(fixed, "swing"), message: "swing moves no piece anywhere in its range; it is not played" }], undefined]);
  });

  it("play a wheel turning fast the way it turns, and say one too fast even at the most positions", { timeout: 60_000 }, async () => {
    const r = await run(TRAIN(20));
    const motion = r.poses!.motions![0];
    const fast = r.names.indexOf("fast");
    // Halfway between the first two kept positions, the fast bar where the program puts it there, about z.
    const t = 0.5 / (motion.positions.length - 1);
    const m = movesAt(momentsOf(r.names.length, motion), t)![fast]!;
    const truth = ((((-20 * 360 * t) % 360) + 540) % 360) - 180;
    expect([(Math.atan2(m[4], m[0]) * 180) / Math.PI, r.warnings]).toEqual([expect.closeTo(truth, 3), []]);
    expect((await run(TRAIN(80))).warnings).toEqual([{ file: "main.py", line: lineOf(TRAIN(80), "drive"), message: `drive turns fast more than a quarter turn between two of its 97 positions, so Play may turn it the wrong way between them: turn it fewer times across the range` }]);
  });
});

