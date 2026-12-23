import { describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { storeFiles } from "../../store/project";
import { stepPicture, stepsSheet } from "./cards";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";

await installed();

/** The pixel at (x, y) of an 8-bit RGB PNG as the rasterizer writes it: one IDAT, rows of a filter byte and pixels. */
function pixel(png: Uint8Array, x: number, y: number): number[] {
  const b = Buffer.from(png);
  const width = b.readUInt32BE(16);
  const raw = inflateSync(b.subarray(41, 41 + b.readUInt32BE(33)));
  const i = y * (width * 3 + 1) + 1 + x * 3;
  return [raw[i], raw[i + 1], raw[i + 2]];
}

const blue = (p: number[]) => p[2] > 120 && p[0] < 90;
const green = (p: number[]) => p[1] > 120 && p[0] < 90 && p[2] < 120;

describe.skipIf(cannotRender())("a step's picture of the part", () => {
  // A green box with a magnet sealed in its floor and a blue lid that lifts off it pulled apart, a screw on top, both bought, and the points the steps put their rings at.
  const code = py(
    `box = ${block(40, 30, 20)} - Pos(2, 2, 2) * ${block(36, 26, 20)} - Pos(20, 15, 1.2) * Cylinder(5.2, 1.2)
box.label = "box"
box.color = Color("#2f9e44")
magnet = Pos(20, 15, 1.2) * Cylinder(5, 1.2)
magnet.label = "magnet"
magnet.bought = True
lid = Pos(0, 0, 20) * ${block(40, 30, 3)}
lid.label = "lid"
lid.color = Color("#1c7ed6")
screw = Pos(20, 15, 25) * Cylinder(3, 4)
screw.label = "screw"
screw.color = Color("#f08c00")
screw.bought = True
echo(lid_corner=Vector(38, 2, 23))
echo(screw_head=Vector(20, 15, 27))
show(box, magnet, lid, screw)

def exploded():
    lid.location = Pos(0, 0, 50) * lid.location
    screw.location = Pos(0, 0, 50) * screw.location`,
  );
  const doc = async (note: string, program = code): Promise<BuildState> => {
    const filesId = await storeFiles("cards", new Map([["how-to-print.md", new TextEncoder().encode(note)]]));
    const { report, build } = await buildPart({ code: program, filesId });
    return { id: "cards", code: program, filesId, history: [], report, shown: build };
  };

  /** A step's picture as the Print tab is streamed it. */
  const png = async (s: BuildState, spec: string): Promise<Uint8Array> => {
    const picture = await stepPicture(s, spec);
    if ("refused" in picture) throw new Error(picture.refused);
    return new Uint8Array(await new Response(picture).arrayBuffer());
  };

  it("draws the bought parts, and rings the point at the picture's middle — pulled apart, the point moves with its piece", async () => {
    const s = await doc("");
    // From above, pulled apart and ringed: the screw the Hardware view draws, lifted with the lid, in its own color, just beside the dot.
    const [r, g, b] = pixel(await png(s, "screw_head apart from top"), 320 + 10, 240);
    expect(r > 180 && g > 100 && b < 80).toBe(true);
    // At rest too: the screw on the lid, the point on its head, nothing in front of it, drawn in its color, not the lid's blue under it.
    const [r2, g2, b2] = pixel(await png(s, "screw_head from top"), 320 + 10, 240);
    expect(r2 > 180 && g2 > 100 && b2 < 80).toBe(true);
    // Apart, the lid has lifted 50 mm: its corner, ringed from the front, is still the lid's blue, not the air over the box where it was.
    expect(blue(pixel(await png(s, "lid_corner apart from front"), 320 - 10, 240 + 10))).toBe(true);
    expect(green(pixel(await png(s, "lid_corner from front"), 320, 240 + 40))).toBe(true);
    expect(await stepPicture(s, "hinge")).toEqual({ refused: expect.stringContaining("echoes no point hinge") });
  }, 120_000);

  it("pulls one printed piece off the bought part it goes on", async () => {
    const mount = py(`mount = ${block(40, 30, 4)}
mount.color = Color("#2f9e44")
motor = Pos(20, 15, 4) * Cylinder(8, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
motor.label = "motor"
motor.color = Color("#1c7ed6")
motor.bought = True
echo(seat=Vector(20, 0, 3))
show(mount, motor)

def exploded():
    motor.location = Pos(0, 0, 60) * motor.location`);
    const s = await doc("## Mount it\nPush it on the motor.\n<!-- picture seat apart from front -->\n", mount);
    // Just over the mount's front edge the motor stands at rest, and the air is left where it has been pulled off.
    const over = async (spec: string) => pixel(await png(s, spec), 320, 240 - 60);
    expect([blue(await over("seat from front")), blue(await over("seat apart from front"))]).toEqual([true, false]);
    expect((await stepsSheet(s)).lines).toEqual([]);
    // With no gear either, there is nothing to pull apart.
    const alone = await doc("", py(`echo(seat=Vector(20, 0, 3))\nshow(${block(40, 30, 4)})`));
    expect(await stepPicture(alone, "seat apart")).toEqual({ refused: "apart pulls the part's pieces and its bought parts apart, and this part is one piece with no bought part" });
  }, 120_000);

  it("shows the agent every step's picture on one sheet, the pause's as the print plan makes it, and says which it cannot draw and what a card cannot show", async () => {
    const s = await doc(`## Magnet in
Dot up.
<!-- picture pause box -->

## Screw
<!-- picture screw_head from top -->

## Lid off
<!-- picture lid_corner apart -->

## Hinge
<!-- picture hinge -->

## Test
Close it.

## Screw in
<!-- picture pause lid -->
`);
    const sheet = await stepsSheet(s);
    expect(sheet.lines).toEqual([
      expect.stringMatching(/^step 1, "Magnet in": the 1 part going into the box at 2 mm is drawn in one color, so the card cannot show which way round/),
      expect.stringMatching(/^step 4, "Hinge": no picture — the program echoes no point hinge/),
      'step 5, "Test": no picture line',
      // A pause named where none is made says why: the screw on the lid is no part the print closes over.
      expect.stringMatching(/^step 6, "Screw in": no pause of the export is in that piece; it pauses in the box at 2 mm; a pause is made for a bought part closed in on every side, .*: one lies outside every piece, so it is a card of its own/),
    ]);
    expect(sheet.picture?.shows).toMatch(/^step 1 \(Magnet in, the pause in the box at 2 mm\), step 2 \(Screw\), step 3 \(Lid off\) of how-to-print\.md/);
    expect(sheet.picture?.dataUrl).toMatch(/^data:image\/png;base64,/);
  }, 120_000);
});
