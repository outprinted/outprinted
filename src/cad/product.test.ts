import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brand } from "../shared/built";

/**
 * The product over MCP, as an outside agent works in it, with its own lists
 * (apps/product) and its brand: an assembly of three labelled, colored
 * parts builds into its three pieces, and its STEP export is the build's
 * STEP, which reads back with the same pieces, names and colors, its
 * sphere closed; one solid is a part with nothing between it and
 * handover; a word inlaid in a tag is part of the tag, which its Bambu
 * project prints as one object in two colors, and the inlay's depth is a
 * live setting; check_params says nothing of the assembly's base growing
 * under its post, names a cap left at a fixed height as its post's height
 * moves at both ends of it, against how the two sat at the defaults, and
 * says a gap that slides a foot off as the gap working; a word's letters, one
 * colored part of several solids, keep its color; a program Python
 * refuses is refused at its line, in Python's words; a gear pair plays, the page sent its
 * pieces' moves, and passes check_motion from its one build, out of phase it collides by name;
 * a box's lid of two pieces is pictured stood up on its hinge by a look at
 * that motion's value; a ratchet driver's pieces keep their labels' names,
 * a "body" among them, its letters, a group inside a group, set in it, and
 * turn clear with its handle, its ring, turned by two motions about one axis, is said nothing
 * of and is looked at as the viewport combines them, tilted on the handle
 * it is said of, and shown by itself it is the part; a wheel turning in a
 * knuckle that steers is said nothing of where the knuckle's motion comes
 * first, and is the other way round; a box's lid pulls apart as `exploded()` moves it, by a setting check_params
 * finds live, and prints top down as
 * `printed()` lays it; a cup shown upside down is advised on as
 * `printed()` stands it, where nothing overhangs; a pin sunk into a ball, which `exploded()` takes
 * out of it, shares space with it as the
 * program stands, and a cap sharing the ball's curved face does not, at
 * rest or turning; a plate's faces reach the viewport as their exact
 * surfaces, a hole's cylinder and its fillets' radii; a plate with a
 * magnet drawn under its hardware switch prints, its Bambu project pausing
 * before the layer that seals the magnet in; a vendor's STEP imported and
 * placed beside a bracket keeps its solids' own faces in the bracket's
 * STEP export, and compare_model reads it; and
 * nothing the server hands a client — its name and instructions, the guide,
 * each tool's description, the prompts, and its answers to building,
 * looking at and checking a part — names OpenSCAD's things or quotes its
 * syntax that is no Python's (`OPENSCAD_LEAKS`), but where `TOLD` lists them,
 * held both ways.
 *
 * The local run only: its builds run Python build123d, which `pnpm
 * setup:build123d` installs, in the sandbox. The store is a fresh one.
 */
const DOCS = mkdtempSync(join(tmpdir(), "app-mcp-"));
process.env.APP_DOCS = DOCS;
afterAll(() => rmSync(DOCS, { recursive: true, force: true }));
const { locatePython } = await import("./build123d/run");
await (await import("../testing/restart")).installed();

/** Of each text, what of OpenSCAD's or another app's it says, and why it still does. */
const TOLD: Record<string, Record<string, string>> = {
  "answer library_docs": { module: "a gear's module, its size, as SpurGear's docstring names its first argument" },
  "guide Libraries: reuse before you write": { module: "a Python module beside main.py" },
  "guide Writing good build123d": { module: "a Python module beside main.py" },
};

const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";
const MIN3 = "MIN3 = (Align.CENTER, Align.CENTER, Align.MIN)\n\n";

/** The line of a program whose text starts as given. */
const lineOf = (program: string, start: string) => program.split("\n").findIndex((l) => l.trimStart().startsWith(start)) + 1;

/** An assembly of three labelled, colored parts: a base, a post on it, a cap on the post. */
const ASSEMBLY = `${HEAD}# [Stand]
# Base width
width = 40  # [30:1:80]

base = Box(width, width, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
base.color = Color("#2E3742")
post = Pos(0, 0, 5) * Cylinder(4, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
post.label = "post"
post.color = Color("#c0c0c0")
cap = Pos(0, 0, 35) * Sphere(6)
cap.label = "cap"
cap.color = Color("orange")
show(Compound(children=[base, post, cap], label="stand"))
`;

/**
 * A stand whose cap is placed at a fixed height, on the post's top only as
 * long as the post is as tall as it is at the defaults; a foot under its
 * base that a gap slides off it; and a setting that leaves the cap out.
 */
const STAND = `${HEAD}# [Stand]
# Post height
height = 30  # [20:1:60]
# Gap under the base
gap = 0  # [0:1:10]
# Cap on the post
cap_on = True

base = Box(40, 40, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
base.color = Color("#2E3742")
post = Pos(0, 0, 5) * Cylinder(4, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
post.label = "post"
post.color = Color("#c0c0c0")
foot = Pos(0, 0, -gap) * Box(30, 30, 2, align=(Align.CENTER, Align.CENTER, Align.MAX))
foot.label = "foot"
foot.color = Color("#555555")
parts = [base, post, foot]
if cap_on:
    cap = Pos(0, 0, 35) * Box(12, 12, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
    cap.label = "cap"
    cap.color = Color("orange")
    parts.append(cap)
show(Compound(children=parts, label="stand"))
`;

/** A tag with a word inlaid flush, its depth a setting, marked one piece: the tag's pocket and the word fill each other, so only how the volume is shared between them changes. */
const INLAY = `${HEAD}# Inlay depth
inlay = 1.0  # [0.4:0.2:2]

tag = Box(60, 25, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
word = Pos(0, 0, 4 - inlay) * Box(30, 10, inlay, align=(Align.CENTER, Align.CENTER, Align.MIN))
tag -= word
tag.label = "tag"
tag.color = Color("white")
word.label = "word"
word.color = Color("red")
luggage = Compound(children=[tag, word], label="luggage tag")
luggage.one_piece = True
show(luggage)
`;

/** A glazed cup with a band of bare clay at its foot, cut from its curved side and marked one piece: the two share the band's faces. */
const BAND = `${HEAD}side = Spline((30, 0, 0), (36, 0, 40), (34, 0, 90))
body = revolve(make_face([Line((0, 0, 0), (30, 0, 0)), side, Line((34, 0, 90), (0, 0, 90)), Line((0, 0, 90), (0, 0, 0))]), Axis.Z)
band = body & Box(200, 200, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
band -= Cylinder(25, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
glazed = body - band
glazed.label = "glaze"
glazed.color = Color("#2E4A55")
band.label = "clay"
band.color = Color("#CDB79A")
cup = Compound(children=[glazed, band], label="cup")
cup.one_piece = True
show(cup)
`;

/** A gear pair in mesh, turned `phase` degrees: the small gear turns twice to the big one's once, each moved where it is built by the motion `turn`, which comes round to its start. */
const GEARS = (phase: number) => `from bd_warehouse.gear import SpurGear
${HEAD}big = SpurGear(2, 20, 20, thickness=6, root_fillet=0.4)
small = Pos(30, 0, 0) * Rot(0, 0, ${phase}) * SpurGear(2, 10, 20, thickness=6, root_fillet=0.4)
big.label = "big gear"
big.color = Color("orange")
small.label = "small gear"
small.color = Color("gray")
big_at = big.location
small_at = small.location
show(Compound(children=[big, small], label="gear pair"))

def turn(angle):  # [0:360] Big gear (°)
    big.location = big_at * Rot(0, 0, angle)
    small.location = Pos(30, 0, 0) * Rot(0, 0, -2 * angle) * Pos(-30, 0, 0) * small_at
`;

/** A box whose lid, a plate with a latch on it, opens on a hinge along its back edge, upward, or downward through its walls where `swing` is -1, and whose knob on the front turns: two motions, the first moving a group. */
const HINGED = (swing: number) => `${HEAD}HINGE = Pos(0, 20, 30)

body = Box(60, 40, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Pos(0, 0, 2) * Box(56, 36, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
body.color = Color("#2E3742")
plate = Pos(0, 0, 30) * Box(60, 40, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
plate.color = Color("orange")
latch = Pos(0, -16, 32) * Box(10, 4, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
latch.label = "latch"
latch.color = Color("gray")
lid = Compound(children=[plate, latch], label="lid")
knob = Pos(0, -22, 20) * Cylinder(4, 4, rotation=(90, 0, 0))
knob.label = "knob"
knob.color = Color("gray")
lid_at = lid.location
knob_at = knob.location
show(Compound(children=[body, lid, knob], label="box"))

def lid_open(angle):  # [0:110] Lid angle (°)
    lid.location = HINGE * Rot(${-swing} * angle, 0, 0) * HINGE.inverse() * lid_at

def knob_turn(angle):  # [0:90] Knob (°)
    knob.location = Pos(0, -22, 20) * Rot(0, angle, 0) * Pos(0, 22, -20) * knob_at
`;

/**
 * A ratchet driver as an agent built one: a handle,
 * marked one piece, whose body, labelled "body", has a grip keyed into it
 * and two letters inlaid in a group of their own, and a ring with a tab, which turns with
 * the handle and about the same axis on it; its ring tilted instead where
 * `tilted`, which turns it about another axis, or shown by itself where
 * `alone`.
 */
const DRIVER = ({ tilted = false, alone = false } = {}) => `${HEAD}${MIN3}body = Cylinder(10, 60, align=MIN3)
key = Pos(9.5, 0, 25) * Box(3, 2, 10, align=MIN3)
inlays = [Pos(9.6, -2, 45) * Box(1, 1.5, 2, align=MIN3), Pos(9.6, 2, 45) * Box(1, 1.5, 2, align=MIN3)]
body -= [key, inlays[0], inlays[1]]
body.label = "body"
body.color = Color("black")
grip = Pos(0, 0, 20) * (Cylinder(12, 20, align=MIN3) - Cylinder(10, 20, align=MIN3)) + key
grip.label = "grip"
grip.color = Color("green")
for i, inlay in enumerate(inlays):
    inlay.label = f"print {i + 1}"
    inlay.color = Color("white")
handle = Compound(children=[body, grip, Compound(children=inlays, label="print")], label="handle")
handle.one_piece = True
ring = Pos(0, 0, 62) * (Cylinder(12, 4) - Cylinder(10.5, 4)) + Pos(19.5, 0, 62) * Box(17, 2, 4)
ring.label = "ring"
handle_at = handle.location
ring_at = ring.location
show(Compound(children=[handle, ring], label="driver"))
${alone ? "show(ring)\n" : ""}
def ratchet(turn):  # [0:360] Handle turn (°)
    handle.location = Rot(0, 0, turn) * handle_at
    ring.location = Rot(0, 0, turn) * ring_at

def ring_switch(angle):  # [-30:30] Ring (°)
    ring.location = ${tilted ? "Pos(0, 0, 62) * Rot(angle / 3, 0, 0) * Pos(0, 0, -62)" : "Rot(0, 0, -angle)"} * ring_at
`;

/** A wheel, a tyre on its rim, that turns on its axle in a knuckle that steers about an upright, the wheel in the knuckle's group, so the program's two motions put it where they combine; the wheel's motion defined first where `wheelFirst`. */
const KNUCKLE = ({ wheelFirst = false } = {}) => {
  const steer = `def steer(angle):  # [-30:30] Steering (°)
    knuckle.location = Rot(0, 0, angle) * knuckle_at
`;
  const drive = `def drive(turn):  # [0:360] Wheel turn (°)
    wheel.location = wheel_at * Rot(0, turn, 0)
`;
  return `${HEAD}upright = Box(10, 10, 40)
upright.label = "upright"
tyre = Pos(0, 20, 0) * Rot(90, 0, 0) * (Cylinder(15, 6) - Cylinder(9, 6))
tyre.label = "tyre"
tyre.color = Color("black")
rim = Pos(0, 20, 0) * Rot(90, 0, 0) * Cylinder(9, 6)
rim.label = "rim"
wheel = Compound(children=[tyre, rim], label="wheel")
knuckle = Compound(children=[upright, wheel], label="knuckle")
knuckle_at = knuckle.location
wheel_at = wheel.location
show(Compound(children=[knuckle], label="corner"))

${wheelFirst ? drive + "\n" + steer : steer + "\n" + drive}`;
};

/** A box whose lid, a plate with a lip into the box, comes off `lift` mm upward, 40 as it is set, and prints top down beside it. */
const LIDDED = `${HEAD}# Lid lifted, pulled apart
lift = 40  # [20:1:60]

body = Box(60, 40, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Pos(0, 0, 2) * Box(56, 36, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
body.color = Color("#2E3742")
lid = Pos(0, 0, 30) * Box(60, 40, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid += Pos(0, 0, 27) * Box(55.6, 35.6, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid.label = "lid"
lid.color = Color("orange")
show(Compound(children=[body, lid], label="box"))

def exploded():
    lid.location = Pos(0, 0, lift) * lid.location

def printed():
    lid.location = Pos(80, 0, 2) * Rot(180, 0, 0) * Pos(0, 0, -30) * lid.location
`;

/** A cup shown upside down, as a phone case is shown back up, which `printed()` stands on its foot where `printed`. */
const CUP = (printed: boolean) => `${HEAD}TURN = Pos(0, 0, 20) * Rot(180, 0, 0)

cup = TURN * (Box(40, 40, 20, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Box(36, 36, 20, align=(Align.CENTER, Align.CENTER, Align.MIN)))
cup.label = "cup"
show(cup)
${printed ? "\ndef printed():\n    cup.location = TURN * cup.location\n" : ""}`;

/** A ball under a cap that sits on it, the two sharing the ball's upper half, the cap turning on it; a pin under the ball, sunk `sunk` mm into it (clear of it where that is less than 0), a piece of its own that comes out of it. */
const DOME = (sunk: number) => `${HEAD}ball = Sphere(40)
ball.label = "ball"
ball.color = Color("#2E3742")
cap = (Sphere(44) - ball) & Box(100, 100, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
cap.label = "cap"
cap.color = Color("orange")
pin = Pos(0, 0, -40 + ${sunk}) * Cylinder(0.5, 2, align=(Align.CENTER, Align.CENTER, Align.MAX))
pin.label = "pin"
pin.color = Color("gray")
cap_at = cap.location
show(Compound(children=[ball, cap, pin], label="dome"))

def spin(angle):  # [0:90] Cap (°)
    cap.location = Rot(0, 0, angle) * cap_at

def exploded():
    pin.location = Pos(0, 0, -20) * pin.location
`;

/** A 1 m plate with a 10 mm block sunk 0.25 mm into its top: a slab thinner than the plate's own cut, but not the block's. */
const SUNK = `${HEAD}plate = Box(1000, 1000, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
plate.color = Color("#2E3742")
block = Pos(0, 0, 19.75) * Box(10, 10, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
block.label = "block"
block.color = Color("orange")
show(Compound(children=[plate, block], label="sunk"))
`;

/** A plate with rounded corners and a hole whose rim is rounded: cylinders of 3 and 2.5 mm, and a torus of 0.5 mm round the rim. */
const HOLED = `${HEAD}plate = Box(40, 30, 6)
plate = fillet(plate.edges().filter_by(Axis.Z), 3)
plate -= Pos(10, 0, 0) * Cylinder(2.5, 10)
plate = fillet(plate.edges().filter_by(GeomType.CIRCLE).filter_by(lambda e: abs(e.radius - 2.5) < 0.01).group_by(Axis.Z)[-1], 0.5)
plate.label = "plate"
show(plate)
`;

/** A chrome post under a see-through glass cover on a base, the base taking its group's finish; the post's finish `post` as written. */
const DISPLAY = (post = "chrome") => `${HEAD}${MIN3}base = Box(40, 40, 4, align=MIN3)
base.label = "base"
base.color = Color("#2E3742")
post = Pos(0, 0, 4) * Cylinder(3, 20, align=MIN3)
post.label = "post"
post.color = Color("silver")
post.finish = "${post}"
cover = Pos(0, 0, 4) * (Box(30, 30, 30, align=MIN3) - Box(28, 28, 29, align=MIN3))
cover.label = "cover"
cover.color = Color("#38414D", alpha=0.4)
cover.finish = "glass"
display = Compound(children=[base, post, cover], label="display")
display.finish = "satin"
show(display)
`;

/** A block shown as one group, its lid with a mark inlaid, one piece, and a bought magnet in the housing's pocket shown beside it with show_object, which the Hardware switch shows. */
const BLOCK = `from build123d import *
from ocp_vscode import show, show_object

${MIN3}housing = Box(40, 40, 10, align=MIN3) - Pos(0, 0, 3) * Cylinder(5.2, 7, align=MIN3)
housing.label = "housing"
housing.color = Color("#2E3742")
mark = Pos(12, 12, 12.4) * Box(6, 6, 0.6, align=MIN3)
lid = Pos(0, 0, 10) * Box(40, 40, 3, align=MIN3) - mark
lid.label = "lid"
lid.color = Color("orange")
mark.label = "mark"
mark.color = Color("white")
top = Compound(children=[lid, mark], label="lid")
top.one_piece = True
show(Compound(children=[housing, top], label="block"))
magnet = Pos(0, 0, 3) * Cylinder(5, 3, align=MIN3)
magnet.label = "magnet"
magnet.color = Color("silver")
magnet.bought = True
show_object(magnet)
`;

/** A plate with a magnet sealed inside, 1.6 to 4.8 mm up, the magnet marked bought as `bought`: drawn in its pocket, which the Hardware switch shows. */
const MAGNET = (bought = "True") => `${HEAD}# [Plate]
# Length
size = 40  # [30:1:60]

plate = Box(size, 30, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate -= Pos(0, 0, 1.6) * Cylinder(5.2, 3.2, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
plate.color = Color("#2E3742")
magnet = Pos(0, 0, 1.6) * Cylinder(5, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
magnet.label = "magnet"
magnet.color = Color("silver")
magnet.bought = ${bought}
show(plate, magnet)
`;

/** A plate held by two screws drawn and marked bought in a loop, by their shop's name with its page, each with a nut declared by an echo and not drawn; a magnet fitted after, with a page that is none, declared by an echo too; and a washer the person has. */
const BOUGHT = `${HEAD}${MIN3}plate = Box(40, 20, 6, align=MIN3)
screws = []
for x in (-12.0, 12.0):
    plate -= Pos(x, 0, 0) * Cylinder(1.7, 6, align=MIN3)
    screw = Pos(x, 0, 0) * Cylinder(1.5, 10, align=MIN3)
    screw.label = "M3×10 socket head screw, ISO 4762"
    screw.color = Color("silver")
    screw.bought = True
    screw.url = "https://shop.example/m3"
    screws.append(screw)
    echo(bom="M3 hex nut")
plate.label = "plate"
plate.color = Color("#2E3742")
magnet = Pos(0, 6, 6) * Cylinder(3, 2, align=MIN3)
magnet.label = "magnet"
magnet.color = Color("gray")
magnet.bought = "after"
magnet.url = "shop.example/magnet"
echo(bom="magnet")
washer = Pos(0, -6, 6) * Cylinder(2, 1, align=MIN3)
washer.label = "shower head washer"
washer.color = Color("black")
washer.bought = "after"
washer.have = True
show(Compound(children=[plate, *screws, magnet, washer], label="panel"))
`;

/** A tag with a word inlaid flush: the word one part of a solid per letter, colored as one. */
const WORD = `${HEAD}tag = Box(60, 25, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
word = Pos(0, 0, 3.4) * extrude(Text("HOME", 12, align=(Align.CENTER, Align.CENTER)), 0.6)
tag -= word
tag.label = "tag"
tag.color = Color("white")
word.label = "word"
word.color = Color("red")
show(Compound(children=[tag, word], label="luggage tag"))
`;

/** One solid, shown in an assembly of its own, as a model writes a plate. */
const ONE = `${HEAD}plate = Box(80, 40, 10) - Cylinder(1.7, 30)
plate.label = "plate"
show(Compound(children=[plate], label="plate assembly"))
`;

/** A program Python refuses: a fillet's radius given as text. */
const BROKEN = `${HEAD}plate = Box(10, 10, 10)
plate = fillet(plate.edges(), "2")
show(plate)
`;

/** OpenSCAD syntax and names that are not Python (checked against MCP output below). */
const OPENSCAD_LEAKS: Record<string, RegExp> = {
  module: /\bmodules?\b/,
  "/* [group] */": /\/\* \[/,
  undef: /\bundef\b/,
  "assert(": /\bassert\(/,
  call: /\b(translate|rotate|children|union|difference|cube|cylinder|linear_extrude)\(/,
  openscad: /openscad|\.scad\b|main\.json|bosl2|\$t\b/i,
};

describe.skipIf(!locatePython())("the app over MCP", () => {
  beforeAll(async () => (await import("../testing/restart")).installed());
  afterAll(async () => (await import("../testing/restart")).installed());

  it("builds a labelled assembly into its pieces, exports its own STEP, refuses a program Python refuses at its line, moves its pieces from one build, and says nothing of OpenSCAD or another app", { timeout: 300_000 }, async () => {
    const { createMcpServer } = await import("../mcp/server");
    const told = new Map<string, string[]>();
    const docs = [realpathSync(DOCS), DOCS];
    const tell = (label: string, text: string) => told.set(label, [...(told.get(label) ?? []), docs.reduce((t, d) => t.replaceAll(d, "<docs>"), text)]);
    let guide = "";
    const withoutGuide = (text: string) => (guide ? text.replaceAll(guide, "") : text);

    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const client = new Client({ name: "a test", version: "0" });
    await client.connect(b);
    const server = client.getServerVersion();
    tell("server", `${server?.name}`);
    tell("instructions", client.getInstructions() ?? "");
    for (const { name, ...tool } of (await client.listTools()).tools) tell(`tool ${name}`, JSON.stringify(tool));
    for (const prompt of (await client.listPrompts()).prompts) tell(`prompt ${prompt.name}`, JSON.stringify(prompt));
    let doc = "";
    const answer = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: doc ? { ...args, document: doc } : args })) as CallToolResult;
      return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const text = await answer(name, args);
      tell(`answer ${name}`, withoutGuide(text));
      return text;
    };
    guide = await answer("read_guide");
    for (const section of guide.split(/\n(?=## )/)) tell(`guide ${/^## (.*)/.exec(section)?.[1] ?? "opening"}`, section);
    expect([server?.name, told.has("guide Writing good build123d")]).toEqual([brand().id, true]);

    const opened = JSON.parse(await answer("open_document")) as { document: string; workspace: string };
    doc = opened.document;
    const writeMain = (content: string) => writeFileSync(join(opened.workspace, "main.py"), content);
    writeMain(ASSEMBLY);
    const built = await call("build_project");
    expect(built).toMatch(/built version 1 — ok/);
    // Its sphere closed, and its pictures put together; pulled apart, with no explode setting of the program's.
    expect(built).not.toMatch(/not watertight|by the system/);
    expect(told.get("tool export_model")?.join("\n")).toMatch(/'step': exact CAD solid/);
    const pulled = await call("look", { apart: true });
    expect(pulled).toMatch(/pulled apart by the system for the pictures, the program as you wrote it/);
    expect(pulled).not.toMatch(/explode included/);
    // Its base grows with width under the post, which stands on it at every width, the cap still on the post: nothing sits otherwise than at the defaults.
    expect(await call("check_params")).toMatch(/Nothing to fix/);
    await call("library_docs", { query: "SpurGear" });

    // Its pieces by their labels, and the STEP it exports, which is its build's, read back with them.
    const session = await import("../document/session");
    const { cadAfterRead, unmetOf } = await import("./read");
    const s = await session.getSession(doc);
    await new Promise<void>((done) => void cadAfterRead(s, done).then(done));
    expect(((await session.viewOf(s)) as { pieces?: string[] }).pieces).toEqual(["base", "post", "cap"]);
    const { exportFile } = await import("../engine/output/export");
    const step = (await exportFile(s, "step")) as { body: ReadableStream | Uint8Array };
    const bytes = new Uint8Array(await new Response(step.body as BodyInit).arrayBuffer());
    const { getBlob } = await import("../store/blobs");
    expect(Buffer.from(bytes).equals(Buffer.from((await getBlob(`outputs/${s.shown!.output}.step`))!))).toBe(true);
    const { readBack } = await import("./build123d/exact.testing");
    expect((await readBack(bytes)).map((x) => [x.name, x.colors[0]])).toEqual([
      ["base", "#2e3742"],
      ["post", "#c0c0c0"],
      ["cap", "#ffa500"],
    ]);

    // One solid has no pieces to check apart: nothing stands between it and handover.
    writeMain(ONE);
    expect(await call("build_project")).toMatch(/built version 2 — ok/);
    expect((await unmetOf(await session.getSession(doc))).faults).toEqual([]);

    // A word inlaid flush in a tag marked one piece is part of it: one piece, the word its insert, which the Bambu project prints as one object, a part in each color.
    writeMain(INLAY);
    expect(await call("build_project")).toMatch(/built version 3 — ok[\s\S]*2 bodies \(\+1\), 1 of them colored insert/);
    const { entryText } = await import("../shared/unzip.testing");
    const tagged = (await exportFile(await session.getSession(doc), "3mf-bambu")) as { body: ReadableStream | Uint8Array };
    const objects = (await entryText(new Uint8Array(await new Response(tagged.body as BodyInit).arrayBuffer()), "Metadata/model_settings.config")) ?? "";
    expect([objects.match(/<object id=/g)?.length, objects.match(/subtype="normal_part"/g)?.length]).toEqual([1, 2]);
    // Its depth is a live setting, though the whole keeps its volume and size.
    expect(await call("check_params")).not.toMatch(/changes nothing/);

    // A band cut from a curved body shares faces with what is left of it: each is cut into triangles whole, and the body has no hole where the band meets it.
    writeMain(BAND);
    expect(await call("build_project")).toMatch(/built version 4 — ok[\s\S]*2 bodies, 1 of them colored insert[\s\S]* · watertight/);

    // A cap left at a fixed height as its post's height moves is left behind by the post, or run through by it, which check_params says against how the two sat at the defaults; a foot a gap slides off the base is said as the gap working, not a problem; and the setting that leaves the cap out compares none of its pairs.
    writeMain(STAND);
    expect(await call("build_project")).toMatch(/built version 5 — ok/);
    const stand = await call("check_params");
    expect(stand).toMatch(/^Swept 3 parameters in \d+ renders; 2 problems:\n- height = 20: cap is 10 mm from post, within 0\.05 mm of it at the defaults \(line 6[^\n]*\n- height = 60: cap shares 1\d\d mm³ with post, within 0\.05 mm of it at the defaults \(line 6/);
    expect(stand).toMatch(/\nAlso seen, settings that only move pieces apart \([^\n]*\): gap = 10: moves pieces apart and changes none of them — foot is 10 mm from base, within 0\.05 mm of it at the defaults\n/);
    expect(stand).not.toMatch(/cap_on/);

    // A word's letters, each a solid of one colored part, come back in its color.
    writeMain(WORD);
    expect(await call("build_project")).toMatch(/colors #ffffff, #ff0000/);

    // A program Python refuses is refused at its line, the line quoted.
    writeMain(BROKEN);
    const refused = await call("build_project");
    expect(refused).not.toMatch(/built version \d+ — ok/);
    expect(refused).toContain(`at line ${lineOf(BROKEN, "plate = fillet(")}: \`plate = fillet(plate.edges(), "2")\``);

    // A gear pair plays from its one build, round and round, and passes the motion check; out of phase, its teeth pass through each other, by name.
    writeMain(GEARS(18));
    expect(await call("build_project")).toMatch(/built version \d+ — ok[\s\S]*moves: turn from 0 to 360, round and round/);
    expect(await call("check_motion")).toMatch(/turn: 24 positions from 0 to 360, round and round, all clear — 2 separate pieces throughout/);
    // What the page moves the gears with (?poses=1): a quarter of the way round, the big gear turned 90° about its axis.
    const { treeMoments } = await import("./build123d/tree");
    const [turning] = treeMoments(await session.getSession(doc))!;
    expect([turning.name, turning.loops, turning.moments.length, turning.moments[0]]).toEqual(["turn", true, 25, [null, null]]);
    expect(turning.moments[6]![0]!.map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]);
    writeMain(GEARS(0));
    await call("build_project");
    expect(await call("check_motion")).toMatch(/big gear and small gear share/);

    // A box with two motions, each played there and back and checked by name, one at a time or one asked for; a lid that swings down through its walls collides, by name and value.
    writeMain(HINGED(1));
    expect(await call("build_project")).toMatch(/moves: lid_open from 0 to 110, there and back\n[^\n]*moves: knob_turn from 0 to 90, there and back\n/);
    // The status report titles each whole, the second not left to the line under the first.
    const moving = (await session.viewOf(await session.getSession(doc))).checks.filter((i) => i.title.startsWith("moves:"));
    expect(moving.map((i) => [i.title, i.detail])).toEqual([["moves: lid_open from 0 to 110, there and back", undefined], ["moves: knob_turn from 0 to 90, there and back", undefined]]);
    const both = await call("check_motion");
    expect([both.match(/lid_open: 25 positions from 0 to 110, all clear/), both.match(/knob_turn: 25 positions from 0 to 90, all clear/)].every(Boolean)).toBe(true);
    expect(await call("check_motion", { motion: "knob_turn" })).not.toMatch(/lid_open/);
    expect(await call("look", { motions: { lid: 90 } })).toMatch(/main\.py has no motion named lid: its motions are lid_open, knob_turn/);
    // A look at a motion's value is the part posed there, a group of pieces too, the motion still played from where the part is built: the lid stood up on its hinge.
    const open = await call("look", { motions: { lid_open: 90 }, views: ["left"] });
    expect(open).toMatch(/a look at lid_open = 90, not a version — ok\n/);
    expect(/bounding box ([\d.]+) × ([\d.]+) × ([\d.]+) mm/.exec(open)!.slice(1).map((v) => Math.round(Number(v)))).toEqual([60, 48, 70]);
    // Its GLB, read back by three.js's own loader: its pieces under one node, the lid's plate and the latch on it under the lid's, in meters with Y up, each motion an animation as Play plays it, the lid stood up on its hinge halfway through its two seconds there and back.
    const glbFile = (await exportFile(await session.getSession(doc), "glb")) as { body: ReadableStream | Uint8Array };
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    const gltf = await new GLTFLoader().parseAsync(await new Response(glbFile.body as BodyInit).arrayBuffer(), "");
    const [part] = gltf.scene.children;
    expect([part.children.map((c) => c.name).sort(), part.getObjectByName("lid")!.children.map((c) => c.name).sort(), part.scale.x]).toEqual([["body", "knob", "lid"], ["latch", "plate"], 0.001]);
    expect(gltf.animations.map((a) => [a.name, a.duration])).toEqual([["lid_open", 2], ["knob_turn", 2]]);
    const { AnimationMixer } = await import("three");
    const mixer = new AnimationMixer(gltf.scene);
    mixer.clipAction(gltf.animations[0]).play();
    mixer.setTime(1);
    const plate = part.getObjectByName("plate")!;
    expect([plate.quaternion.x, plate.quaternion.w].map((v) => Math.round(v * 1000) / 1000)).toEqual([-Math.round(Math.sin((55 * Math.PI) / 180) * 1000) / 1000, Math.round(Math.cos((55 * Math.PI) / 180) * 1000) / 1000]);
    writeMain(HINGED(-1));
    await call("build_project");
    expect(await call("check_motion", { motion: "lid_open" })).toMatch(/at lid_open = [\d.]+, (body and lid\/plate|lid\/plate and body) share/);
    // A range that leaves out 0, where the part is built, is said, and the motion not played.
    writeMain(HINGED(1).replace("# [0:110]", "# [10:110]"));
    expect(await call("build_project")).toMatch(/lid_open's range \[10:110\] leaves out 0, where the part is built; it is not played[\s\S]*moves: knob_turn from 0 to 90/);
    // A lid whose place is no number past 100° is played up to there, the first position past it said, and a knob whose range ends past what a number holds is not played; a look past 100° does not build, and says why.
    writeMain(HINGED(1).replace("Rot(-1 * angle, 0, 0)", 'Rot(-1 * angle + (float("nan") if angle > 100 else 0), 0, 0)').replace("# [0:90]", "# [0:1e400]"));
    const unnumbered = await call("build_project");
    expect(unnumbered).toMatch(/built version \d+ — ok[\s\S]*lid_open\(100\.833\) puts lid\/plate at a place that is not a number[^\n]*; its positions from there on are not played[\s\S]*moves: lid_open from 0 to 110, there and back\n/);
    expect(unnumbered).toMatch(/knob_turn's range \[0:inf\] is past what a number holds[^\n]*; it is not played/);
    expect(await call("check_motion", { motion: "lid_open" })).toMatch(/position 22 of 24 \(lid_open = 100\.833\): lid_open\(100\.833\) was not played, as the build's warnings say/);
    expect(await call("look", { motions: { lid_open: 105 }, views: [] })).toMatch(/the look did not build[\s\S]*lid_open\(105\) puts lid\/plate at a place that is not a number[\s\S]*\nThe program did not build, so the previous geometry is still showing/);
    // A knob turned about an axis given as zeros at 0, where the part is built, is said once, and not played from either end.
    writeMain(HINGED(1).replace("Rot(0, angle, 0)", "Rot(Axis((0, 0, 0), (0, angle, 0)), angle)").replace("# [0:90]", "# [-90:90]"));
    const axisless = await call("build_project");
    expect(axisless.match(/knob_turn\(0\) raised .*/g)).toEqual([expect.stringMatching(/^knob_turn\(0\) raised ValueError: Invalid Axis parameters; it is not played/)]);
    expect(axisless).toMatch(/moves: lid_open from 0 to 110, there and back\n/);
    // A range whose two ends are the same is said so, not as one that runs backwards.
    writeMain(HINGED(1).replace("# [0:90]", "# [0:0]"));
    expect(await call("build_project")).toMatch(/knob_turn's range \[0:0\] has no length, its two ends the same: write the ends it moves between, the smaller first; it is not played/);
    // A knob that turns as far again as the lid stands open, which the lid's motion keeps in a global of its own, is measured from the part as built: the lid's last position is not left in it for the knob's.
    writeMain(HINGED(1).replace("def lid_open(angle):  # [0:110] Lid angle (°)\n", "OPENED = 0\n\ndef lid_open(angle):  # [0:110] Lid angle (°)\n    global OPENED\n    OPENED = angle\n").replace("Rot(0, angle, 0)", "Rot(0, angle + OPENED, 0)"));
    const coupled = await call("build_project");
    expect(coupled).not.toMatch(/knob_turn\(0\) moves/);
    expect(coupled).toMatch(/moves: lid_open from 0 to 110, there and back\n[^\n]*moves: knob_turn from 0 to 90, there and back\n/);
    // A knob's motion taking more than one parameter, which the runner does not play, is said so.
    writeMain(HINGED(1).replace("def knob_turn(angle):", "def knob_turn(angle, extra):"));
    expect(await call("build_project")).toMatch(/knob_turn has a range but takes more or fewer than one parameter, so it is not played: a motion takes one value, `def knob_turn\(value\):`[\s\S]*moves: lid_open from 0 to 110, there and back\n/);

    // A ratchet driver's pieces are the handle its program marks one piece, its body, its letters set in it and its soft grip on it, and its ring, so each turns with its handle and the check finds it clear: the letters, a group inside a group, turn with the body only where they are named as the motion moves them.
    writeMain(DRIVER());
    const driver = await call("build_project");
    expect(driver).toMatch(/built version \d+ — ok/);
    const driven = await session.getSession(doc);
    await new Promise<void>((done) => void cadAfterRead(driven, done).then(done));
    expect([...(((await session.viewOf(driven)) as { pieces?: string[] }).pieces ?? [])].sort()).toEqual(["handle", "ring"]);
    expect(await call("check_motion", { motion: "ratchet" })).toMatch(/ratchet: 24 positions from 0 to 360, round and round, all clear/);
    // Its ring turns with the handle and on it about one axis, which ends it in one place in either order: nothing to say of it. A look at both motions poses it as the viewport combines them, the ring turned 40° less 30°, its tab inside the grip's width.
    expect(driver).not.toMatch(/is moved by|print as one piece/);
    const turned = await call("look", { motions: { ring_switch: 30, ratchet: 40 }, views: [] });
    expect(/bounding box ([\d.]+) × ([\d.]+) × ([\d.]+) mm/.exec(turned)!.slice(1).map((v) => Math.round(Number(v)))).toEqual([40, 24, 64]);
    // Its body turned by itself, out of the handle it prints as one with, is said: Play would turn it inside its grip and the GLB the whole handle.
    writeMain(DRIVER().replace("handle.location = Rot(0, 0, turn) * handle_at", "body.location = Rot(0, 0, turn) * body.location"));
    expect(await call("build_project")).toMatch(/ratchet moves handle\/body and handle\/grip apart, which print as one piece \(handle is marked one_piece\): move their group instead, so every pose moves them as one/);
    // Tilted about another axis on the turning handle, where it goes depends on the order the two combine in, which is said.
    writeMain(DRIVER({ tilted: true }));
    expect(await call("build_project")).toMatch(/ring is moved by ratchet and ring_switch, and where it goes depends on their order/);
    // A wheel turning on its axle in a knuckle that steers turns about another axis too, but in the knuckle's group, whose motion is defined first, as the guide teaches, it goes where the program's own two calls put it: nothing to say of it. With the wheel's motion defined first, the viewport would turn the knuckle inside the wheel's turn, which is said.
    writeMain(KNUCKLE());
    expect(await call("build_project")).not.toMatch(/is moved by|WARNING|fault/);
    writeMain(KNUCKLE({ wheelFirst: true }));
    expect(await call("build_project")).toMatch(/tyre is moved by drive and steer, and where it goes depends on their order/);
    // One piece of the assembly, shown by itself, is the part.
    writeMain(DRIVER({ alone: true }));
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);

    // A box's lid comes off as exploded() moves it, by a setting that changes nothing else and is live, and every file made to print has it top down beside the box, as printed() poses the one build.
    writeMain(LIDDED);
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    expect(await call("check_params")).not.toMatch(/lift changes nothing/);
    const lidded = await session.getSession(doc);
    const { explodeView } = await import("./explode");
    const apart = await explodeView(lidded);
    expect(Object.fromEntries(apart!.map.names.map((name, i) => [name, apart!.map.vectors[i].map((c) => Math.round(c * 100) / 100)]))).toEqual({ body: [0, 0, 0], lid: [0, 0, 0.4] });
    const printing = (await exportFile(lidded, "3mf")) as { body: ReadableStream | Uint8Array };
    const { read3MF } = await import("../engine/build/standin.testing");
    const lidPrinted = (await read3MF(new Uint8Array(await new Response(printing.body as BodyInit).arrayBuffer()))).find((o) => o.name === "lid")!.mesh;
    // Top down: what stands on the bed is its 60 mm plate, not the 55.6 mm lip under it, to the millimeter.
    const corners = Array.from({ length: lidPrinted.count * 3 }, (_, v) => [lidPrinted.tris[v * 3], lidPrinted.tris[v * 3 + 2]]);
    const bed = Math.min(...corners.map(([, z]) => z));
    const onBed = corners.filter(([, z]) => z < bed + 0.01).map(([x]) => x);
    expect(Math.round(Math.max(...onBed) - Math.min(...onBed))).toBe(60);
    // Its STEP is the part as it is built, the lid on the box, not as it prints.
    const asBuilt = (await exportFile(lidded, "step")) as { body: ReadableStream | Uint8Array };
    const stepped = await readBack(new Uint8Array(await new Response(asBuilt.body as BodyInit).arrayBuffer()));
    const lidAt = stepped.find((x) => x.name === "lid")!;
    expect(Math.round(Math.max(...Array.from({ length: lidAt.count * 3 }, (_, v) => lidAt.tris[v * 3])))).toBe(30);

    // A cup shown upside down is advised on as printed() stands it on its foot, where nothing overhangs; built as it is shown, its floor does.
    writeMain(CUP(false));
    expect(await call("build_project")).toMatch(/printing advice:\n {2}- 14% of the surface slopes less than 31° from the horizontal and would need support in PLA/);
    writeMain(CUP(true));
    expect(await call("build_project")).not.toMatch(/slopes less|stand on/);

    // Pieces of an exact build that share space are found as it stands, by name; two that share a curved face, each meshed by itself, do not, at rest or turning.
    writeMain(DOME(3));
    const sunk = await call("build_project");
    expect(sunk).toMatch(/pieces inside each other as the program stands: (ball and pin|pin and ball) share/);
    expect(sunk).not.toMatch(/(cap and|and cap) share/);
    writeMain(DOME(-1));
    expect(await call("build_project")).not.toMatch(/pieces inside each other/);
    expect(await call("check_motion")).toMatch(/spin: 25 positions from 0 to 90, all clear/);
    // Each solid is cut to its own size: a small block sunk a quarter of a millimeter into a meter of plate shares space with it, by name, where the plate's own cut would have hidden it.
    writeMain(SUNK);
    expect(await call("build_project")).toMatch(/pieces inside each other as the program stands: (plate and block|block and plate) share 25 mm³/);

    // A plate's faces reach the viewport as their exact surfaces, and are named so.
    writeMain(HOLED);
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    const { inBox } = await import("./jobs");
    const { output } = await import("./mesh/names");
    const { readMesh } = await import("./mesh/meshbin");
    const { faceNote } = await import("./pointed");
    const { mesh } = readMesh(await inBox("meshBytes", output((await session.getSession(doc)).shown!.output)));
    const round = new Set(mesh.groups.flatMap((g) => (g.surface?.kind === "cylinder" ? [`cylinder ${g.surface.radius}`] : g.surface?.kind === "torus" ? [`torus ${g.surface.minor}`] : [])));
    expect([...round].sort()).toEqual(["cylinder 2.5", "cylinder 3", "torus 0.5"]);
    const hole = mesh.groups.find((g) => g.surface?.kind === "cylinder" && g.surface.radius === 2.5)!;
    expect(faceNote(hole).kind).toMatch(/^cylindrical \(radius 2\.5 mm, Ø 5 mm, axis \(0, 0, -?1\) through \(10, 0, /);
    // A see-through cover and the pieces' finishes reach the viewport's mesh, piece by piece, the base taking its group's; a finish that is none is refused at its line.
    writeMain(DISPLAY());
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    const { objects: solids } = await import("./mesh/names");
    const { inBox: inCad } = await import("./jobs");
    const shownLooks = readMesh(await inCad("exactMesh", solids((await session.getSession(doc)).shown!.output))).header.looks;
    expect(shownLooks).toEqual([{ finish: "satin" }, { finish: "chrome" }, { alpha: 0.4, finish: "glass" }]);
    writeMain(DISPLAY("gold"));
    expect(await call("build_project")).toContain(`'gold' is no finish the app has: a part's finish is one of matte, satin, gloss paint, metal, chrome, rubber, glass, at line ${lineOf(DISPLAY("gold"), "post.finish")}: \`post.finish = "gold"\``);
    // A snap that names no piece of the build, or the piece itself, is refused at its line.
    const snapping = (over: string) => DISPLAY().replace('cover.finish = "glass"', `cover.finish = "glass"\ncover.snaps_over = "${over}"`);
    writeMain(snapping("lid"));
    expect(await call("build_project")).toContain(`"lid" is no piece of the build: a piece snaps over another named by its label, one of base, post, cover, at line ${lineOf(snapping("lid"), "cover.snaps_over")}`);
    writeMain(snapping("display"));
    expect(await call("build_project")).toContain(`"display" is the piece itself: a piece snaps over another, named by its label, at line ${lineOf(snapping("display"), "cover.snaps_over")}`);
    // A magnet sealed in a plate prints: the plate passes the printable check, and its Bambu project pauses before the layer that covers the magnet.
    writeMain(MAGNET());
    const sealed = await call("build_project");
    expect(sealed).toMatch(/built version \d+ — ok/);
    // Marked bought and declared by nothing else, the magnet is in the BOM, counted as built.
    expect(sealed).toMatch(/^ {2}- bought: 1× magnet$/m);
    expect(sealed).not.toMatch(/cannot tell where it declares its bought parts/);
    expect(await call("check_print")).toMatch(/^printable: watertight/);
    const bambu = (await exportFile(await session.getSession(doc), "3mf-bambu")) as { body: ReadableStream | Uint8Array };
    const pauses = (await entryText(new Uint8Array(await new Response(bambu.body as BodyInit).arrayBuffer()), "Metadata/custom_gcode_per_layer.xml"));
    const paused = async () => (await entryText(new Uint8Array(await new Response(((await exportFile(await session.getSession(doc), "3mf-bambu")) as { body: ReadableStream | Uint8Array }).body as BodyInit).arrayBuffer()), "Metadata/custom_gcode_per_layer.xml"));
    expect([...(pauses ?? "").matchAll(/<layer top_z="([\d.]+)" type="1"/g)].map((m) => m[1])).toEqual(["5"]);
    // Marked as fitted once the plate is printed, the same magnet, still drawn by the Hardware switch, has the print pause for nothing.
    writeMain(MAGNET('"after"'));
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    expect([...((await paused()) ?? "").matchAll(/<layer top_z="([\d.]+)" type="1"/g)]).toEqual([]);
    const switchable = async () => ((await session.viewOf(await session.getSession(doc))) as { panel?: { hardware?: boolean } }).panel?.hardware;
    expect(await switchable()).toBe(true);
    // A setting of the program's own named hardware, the magnet shown only under it and marked nothing: no Hardware switch, and the build says why, at the setting's line.
    writeMain(MAGNET().replace("# [Plate]", "# [View]\n# Show the magnet\nhardware = False\n\n# [Plate]").replace("magnet.bought = True\nshow(plate, magnet)", "if hardware:\n    show(plate, magnet)\nelse:\n    show(plate)"));
    expect(await call("build_project")).toMatch(/^ {2}- `hardware` is a setting of this program's own, not the viewport's Hardware switch, which draws the parts the program marks bought, and only those: .* and delete the setting \(line 6\)$/m);
    expect(await switchable()).toBe(false);
    writeMain(MAGNET());
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    // With the Hardware switch on, the bought magnet in its pocket is a piece of its own, of the one build, which Explode pulls out, not the plate's insert.
    const { hardwareView } = await import("./build123d/tree");
    const withMagnet = hardwareView(await session.getSession(doc))!;
    expect((await explodeView(withMagnet))!.pieces.map((p) => p.name)).toEqual(["plate", "magnet"]);
    // Shown beside a group with show_object, the magnet makes the group's pieces "block/…": they are still the build's, the lid's mark its insert, and only the magnet is bought.
    writeMain(BLOCK);
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    const block = hardwareView(await session.getSession(doc))!;
    expect((await explodeView(block))!.pieces.map((p) => p.name)).toEqual(["block/housing", "block/lid", "magnet"]);
    // What the program draws and marks bought is in the BOM, each piece marked one, by its label, with the page and the having its marks give, after what its echoes declare; a part declared both ways is said to be, and so is a page that is no web page's.
    writeMain(BOUGHT);
    const listed = await call("build_project");
    expect(listed).toMatch(/bought: 2× M3 hex nut; 2× magnet; 2× M3×10 socket head screw, ISO 4762 \(https:\/\/shop\.example\/m3\) · have: 1× shower head washer/);
    expect(listed).toMatch(/the part marked bought as magnet gives url "shop\.example\/magnet", which is not a web page's address/);
    expect(listed).toMatch(/the part marked bought as magnet is declared by an echo too, and the BOM counts both: a part drawn and marked bought is declared by its mark alone, so drop its echo/);
    expect(((await session.viewOf(await session.getSession(doc))) as { bought?: unknown }).bought).toEqual([
      { name: "M3 hex nut", count: 2 },
      { name: "magnet", count: 2 },
      { name: "M3×10 socket head screw, ISO 4762", count: 2, url: "https://shop.example/m3" },
      { name: "shower head washer", count: 1, have: true },
    ]);

    // A vendor's STEP, a base and a pin, imported exact and placed beside a bracket: its solids keep their own faces in the bracket's STEP.
    const vendor = readFileSync(join(import.meta.dirname, "..", "engine", "fixtures", "pinned-inch.step"));
    const { putFile } = await import("../commands/addfile");
    expect(await putFile(await session.getSession(doc), "assets/vendor.step", vendor)).toBeUndefined();
    const imported = await call("import_model", { path: "assets/vendor.step" });
    expect(imported).toContain("from assets.vendor_step import *");
    writeMain(`from build123d import *\nfrom ocp_vscode import show, show_object\nfrom assets.vendor_step import *\n\nbracket = Pos(0, 0, -5) * Box(80, 40, 5)\nbracket.label = "bracket"\nshow(bracket)\nshow_object(vendor_step())\n`);
    expect(await call("build_project")).toMatch(/built version \d+ — ok/);
    const placed = (await exportFile(await session.getSession(doc), "step")) as { body: ReadableStream | Uint8Array };
    const faces = async (bytes: Uint8Array) => Object.fromEntries((await readBack(bytes)).map((x) => [x.name, x.surfaces!.length]));
    // Each under the part the header names the model, vendor_step.
    const own = Object.entries(await faces(vendor)).map(([name, count]) => [`vendor_step/${name}`, count]);
    expect(await faces(new Uint8Array(await new Response(placed.body as BodyInit).arrayBuffer()))).toEqual({ bracket: 6, ...Object.fromEntries(own) });
    expect(await call("compare_model", { path: "assets/vendor.step" })).not.toMatch(/could not|refused|not a model/i);

    for (const { name } of (await client.listPrompts()).prompts) {
      const sent = await client.getPrompt({ name, arguments: { document: doc } }).then(
        (r) => r.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n"),
        (e: Error) => e.message,
      );
      tell(`prompt ${name}`, withoutGuide(sent));
    }
    await client.close();

    const said = new Set(
      [...told].flatMap(([label, texts]) => {
        const text = texts.join("\n");
        return Object.keys(OPENSCAD_LEAKS)
          .filter((word) => OPENSCAD_LEAKS[word].test(text))
          .map((word) => `${label}: ${word}`);
      }),
    );
    const held = new Set(Object.entries(TOLD).flatMap(([at, words]) => Object.keys(words).map((word) => `${at}: ${word}`)));
    expect({ new: [...said].filter((p) => !held.has(p)).sort(), gone: [...held].filter((p) => !said.has(p)).sort() }).toEqual({ new: [], gone: [] });
  });
});
