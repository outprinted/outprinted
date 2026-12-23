import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { brand } from "../../shared/built";

/**
 * Shared fixture programs and snapshot helpers for `mcp.test.ts` and
 * `src/agent/words/agent.test.ts`.
 */

/** A Python build123d program's head, as every one starts. */
const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";
const MIN3 = "align=(Align.MIN, Align.MIN, Align.MIN)";

/** The projects the pins build, by name: each file's text, main.py's first. */
export const PROGRAMS = {
  part: { "main.py": `${HEAD}size = 20  # [5:1:50]\n\nshow(Box(size, size, size, ${MIN3}))\n` },
  insertPlate: {
    "main.py": `${HEAD}fit = 0.02\ndepth = 1\n\nplate = Box(100, 40, 4, ${MIN3})\nfor x in (10, 40, 70):\n    plate -= Pos(x - fit, 10 - fit, 4 - depth - 0.02) * Box(20 + 2 * fit, 20 + 2 * fit, depth + 1, ${MIN3})\nplate.color = Color("#f2f2f2")\nletters = Pos(10, 10, 4 - depth) * Box(20, 20, depth, ${MIN3}) + Pos(40, 10, 4 - depth) * Box(20, 20, depth, ${MIN3}) + Pos(70, 10, 4 - depth) * Box(20, 20, depth, ${MIN3})\nletters.color = Color("#1a1a1a")\nname = Compound(children=[plate, letters], label="name plate")\nname.one_piece = True\nshow(name)\n`,
  },
  libraryColors: {
    "main.py": `${HEAD}from lib import blue_cube, red_cube\n\nshow(red_cube(), Pos(20, 0, 0) * blue_cube())\n`,
    "lib.py": `from build123d import *\n\ndef red_cube():\n    cube = Box(10, 10, 10, ${MIN3})\n    cube.color = Color("red")\n    return cube\n\ndef blue_cube():\n    cube = Box(10, 10, 10, ${MIN3})\n    cube.color = Color("blue")\n    return cube\n`,
  },
  // Its screws cut their own thread into the lid, which has no holes for them: press fits.
  assembly: {
    "main.py": `${HEAD}base = Box(30, 30, 6, ${MIN3}) - Pos(15, 15, 4.5) * Cylinder(3, 5)\nbase.label = "base"\nmagnet = Pos(15, 15, 3.5) * Cylinder(2.9, 3)\nmagnet.label = "magnet"\nmagnet.color = Color("silver")\nmagnet.bought = True\nlid = Pos(0, 0, 6) * Box(30, 30, 2, ${MIN3})\nlid.label = "lid"\nscrew_a = Pos(5, 5, 7) * Cylinder(1, 2)\nscrew_a.label = "screw"\nscrew_a.bought = "after"\nscrew_a.press_fit = True\nscrew_b = Pos(25, 5, 7) * Cylinder(1, 2)\nscrew_b.label = "screw"\nscrew_b.bought = "after"\nscrew_b.press_fit = True\n\ndef exploded():\n    lid.location = Pos(0, 0, 10) * lid.location\n    screw_a.location = Pos(0, 0, 20) * screw_a.location\n    screw_b.location = Pos(0, 0, 20) * screw_b.location\n\nshow(Compound(children=[base, magnet], label="box"), Compound(children=[lid, screw_a, screw_b], label="cover"))\n`,
  },
  mechanism: {
    "main.py": `${HEAD}plate = Box(30, 30, 2, ${MIN3})\nplate.label = "plate"\narm = Pos(5, 13, 2.5) * Box(20, 4, 3, ${MIN3})\narm.label = "arm"\narm_at = arm.location\n\ndef spin(angle):  # [0:360]\n    arm.location = Pos(15, 15, 0) * Rot(0, 0, angle) * Pos(-15, -15, 0) * arm_at\n\nshow(plate, arm)\n`,
  },
  warnings: {
    "main.py": `${HEAD}echo("WARNING: the pin is thicker than its hole")\necho("WARNING: the hole runs out of the part")\nhole = Box(20, 20, 10, ${MIN3}) - Pos(10, 10, 5) * Cylinder(3, 12)\nhole.label = "block"\npin = Pos(10, 10, 8) * Cylinder(3.2, 16)\npin.label = "pin"\nshow(hole, pin)\n`,
  },
  thin: { "main.py": `${HEAD}show(Box(30, 0.3, 10, ${MIN3}))\n` },
  broken: { "main.py": `${HEAD}show(Box(10, 10, 10)\n` },
  steps: { "main.py": `${HEAD}show(Box(40, 20, 6, ${MIN3}))\n`, "how-to-print.md": "## Print the block\n\nFlat on the plate, at {pull} mm layers.\n\n<!-- picture from top -->\n" },
} satisfies Record<string, Record<string, string>>;

export const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * A text with the app's brand put as words that stand for it: its domain
 * as `{domain}`, and its name and its id alike as `{brand}`. What a model
 * reads is pinned so, and a new name for the product (apps/product/brand.json)
 * changes no pin.
 */
export function unbranded(text: string): string {
  const { name, id, domain } = brand();
  return (domain ? text.replaceAll(domain, "{domain}") : text).replaceAll(name, "{brand}").replaceAll(id, "{brand}");
}

/**
 * A fixed text the source holds, in one line: what it is, its SHA-256 and
 * its length, of the text unbranded. Not the text again: the source is its
 * one place, and the source's diff shows how it changed.
 */
export const fixed = (label: string, text: string) => {
  const pinned = unbranded(text);
  return `${label} sha256:${sha(pinned)} ${pinned.length} chars`;
};

/**
 * A picture a model is sent, from its data URL, in one line: a PNG by its
 * size and its pixels — the engine writes unfiltered rows in one IDAT
 * (engine/api/images.hpp write_png), so another compressor would change its
 * bytes and not the picture — and anything else by its bytes.
 */
export function picture(dataUrl: string): string {
  const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "?";
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  if (mime !== "image/png") return `[image ${mime} bytes:${sha(bytes)}]`;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  return `[image ${mime} ${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)} pixels:${sha(inflateSync(Buffer.concat(idat)))}]`;
}
