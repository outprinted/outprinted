import { concatMeshes } from "./mesh/triangles.testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { box, boxFaces, mesh } from "./mesh/mesh.testing";
import { sheetColumns, type SnapshotOptions, type StepPicture, type Vec3 } from "./shapes";
import { cadJob } from "./jobs.testing";
import { printInput, printJob } from "./print/jobs.testing";
import { PRINTERS } from "./print/printers";
import type { ParsedMesh } from "./mesh/triangles";
import { jpegOf, pixelsOf } from "../engine/build/standin.testing";
import { type Engine, startEngine } from "../engine/build/engine";
import { cpuOf, processesNow } from "../engine/build/processes.testing";
import { ROOT } from "../shared/env";

/** Render mesh snapshots via the native engine. */
const snapshots = (m: ParsedMesh, opts: SnapshotOptions = {}) => cadJob("pictures", m, opts);
const stepPictures = (m: ParsedMesh | null, items: StepPicture[], opts: { width?: number; height?: number; sheet?: boolean } = {}) => cadJob("stepPictures", m, items, opts);
/** The picture of a print's first pause, as the Print tab shows it: `piece` printed up to where `part` goes in. */
const pausePicture = async (piece: ParsedMesh, part: ParsedMesh) => {
  const plan = await printJob("printPlanOf", printInput([{ name: "box", mesh: piece }], { printer: PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle"), settings: { material: "PLA" }, hardware: part }));
  if (!plan || "refused" in plan) throw new Error(`no print plan: ${plan?.refused}`);
  return plan.plates[0].pauses[0].picture!;
};

/** Decode the 8-bit RGB PNG the encoder writes, IHDR to IEND: rows of filter byte + pixels. */
function decode(dataUrl: string): { width: number; height: number; at: (x: number, y: number) => [number, number, number] } {
  const png = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  // One IDAT chunk follows IHDR: length, type, data.
  const idatLen = png.readUInt32BE(33);
  expect(png.subarray(37, 41).toString("ascii")).toBe("IDAT");
  const raw = inflateSync(png.subarray(41, 41 + idatLen));
  expect(raw.length).toBe((width * 3 + 1) * height);
  expect(png.subarray(png.length - 8, png.length - 4).toString("ascii")).toBe("IEND");
  return { width, height, at: (x, y) => { const i = y * (width * 3 + 1) + 1 + x * 3; return [raw[i], raw[i + 1], raw[i + 2]]; } };
}

const BACKGROUND: [number, number, number] = [0x15, 0x17, 0x1b];
const near = (a: number[], b: number[], tol = 2) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

describe("snapshots", () => {
  it("makes the eight views as PNG data URLs, the section naming its plane", async () => {
    const out = await snapshots(box([-10, -10, 0], [10, 10, 20]), { width: 160, height: 120 });
    expect(out.map((s) => s.view)).toEqual(["isometric", "top", "front", "left", "section", "bottom", "back", "right"]);
    for (const s of out) expect(s.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(out[4].section).toEqual({ axis: "y", offset: 0 });
    const img = decode(out[0].dataUrl);
    expect([img.width, img.height]).toEqual([160, 120]);
  });

  it("pictures a part of any size, its ground grid squares grown with it: 10^12 mm across, high over the ground and seen from below", async () => {
    // From below, the ground is behind the camera, so the 5 × 10^10 lines of 100 mm the code before walked drew nothing, past any time.
    const [below] = await snapshots(box([0, 0, 1e13], [1e12, 1e12, 1.1e13]), { width: 160, height: 120, views: ["bottom"] });
    expect(decode(below.dataUrl).width).toBe(160);
  });

  it("sees the faces the first four views hide: a red bottom shows only from below", async () => {
    const bottom = box([-10, -10, -0.5], [10, 10, 0], "#ff0000");
    const whole = concatMeshes([box([-10, -10, 0], [10, 10, 20]), bottom]);
    const [top, below] = await snapshots(whole, { width: 160, height: 120, views: ["top", "bottom"] });
    const red = (p: number[]) => p[0] > 120 && p[1] < 60 && p[2] < 60;
    expect(red(decode(top.dataUrl).at(80, 60))).toBe(false);
    expect(red(decode(below.dataUrl).at(80, 60))).toBe(true);
  });

  it("sees a side from where it faces: a red right side from the right and the isometric's own corner, not from the left or the isometric's back-left corner", async () => {
    const whole = concatMeshes([box([-10, -10, 0], [10, 10, 20]), box([10, -9, 1], [10.2, 9, 19], "#ff0000")]);
    const reds = (dataUrl: string) => {
      const img = decode(dataUrl);
      let n = 0;
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (img.at(x, y)[0] > 120 && img.at(x, y)[1] < 60) n++;
      return n;
    };
    const [iso, left, right] = await snapshots(whole, { width: 160, height: 120, views: ["isometric", "left", "right"] });
    const [backLeft] = await snapshots(whole, { width: 160, height: 120, views: ["isometric"], corner: "back-left" });
    expect([left.view, right.view, iso.view, backLeft.view]).toEqual(["left", "right", "isometric", "isometric back-left"]);
    // Seen, it fills hundreds of pixels; hidden, a pixel or two where two triangles of the face in front meet.
    expect(Math.min(reds(right.dataUrl), reds(iso.dataUrl))).toBeGreaterThan(500);
    expect(Math.max(reds(left.dataUrl), reds(backLeft.dataUrl))).toBeLessThan(5);
  });

  it("draws no edge hidden under a surface, however near: a block's rim 0.1 mm under a plate's top does not show on it", async () => {
    const top = decode((await snapshots(concatMeshes([box([-10, -10, 0], [10, 10, 0.1]), box([-5, -5, -5], [5, 5, 0])]), { width: 160, height: 120, views: ["top"] }))[0].dataUrl);
    // About 3.4 pixels a millimeter: the plate's edges 34 pixels from the middle, the block's rim 17. Within 25, the plate is all of one shade.
    const plate = top.at(80, 60);
    let marked = 0;
    for (let y = 35; y <= 85; y++) for (let x = 55; x <= 105; x++) if (!near(top.at(x, y), plate)) marked++;
    expect(marked).toBe(0);
  });

  it("captions each view on a sheet under it, in the strip below the picture", async () => {
    const cube = box([-10, -10, 0], [10, 10, 20]);
    const [sheet] = await snapshots(cube, { width: 160, height: 120, views: ["top", "front"], sheet: true });
    const img = decode(sheet.dataUrl);
    const inked = (x0: number) => {
      let n = 0;
      for (let y = 120; y < 142; y++) for (let x = x0; x < x0 + 160; x++) if (!near(img.at(x, y), BACKGROUND)) n++;
      return n;
    };
    // "TOP" is three letters, "FRONT" five: both strips carry ink, the longer name more of it.
    expect(inked(0)).toBeGreaterThan(0);
    expect(inked(164)).toBeGreaterThan(inked(0));
  });

  it("tiles a sheet of eight four across, in two rows", async () => {
    expect([2, 3, 4, 5, 6, 7, 8].map(sheetColumns)).toEqual([2, 2, 2, 3, 3, 4, 4]);
    const [sheet] = await snapshots(box([-10, -10, 0], [10, 10, 20]), { width: 160, height: 120, sheet: true });
    expect(sheet.view).toBe("isometric+top+front+left+section+bottom+back+right");
    const img = decode(sheet.dataUrl);
    expect([img.width, img.height]).toEqual([4 * 160 + 3 * 4, 2 * (120 + 22) + 4]);
  });

  it("paints the part in the middle of the frame and leaves the corners to the background", async () => {
    const [iso] = await snapshots(box([-10, -10, 0], [10, 10, 20]), { width: 160, height: 120, views: ["isometric"] });
    const img = decode(iso.dataUrl);
    const center = img.at(80, 60);
    expect(near(center, BACKGROUND)).toBe(false);
    // Bare material is a light gray, lit: brighter than the background by far.
    expect(center[0]).toBeGreaterThan(80);
    expect(near(img.at(2, 2), BACKGROUND)).toBe(true);
  });

  it("uses the program's color", async () => {
    const [top] = await snapshots(box([-10, -10, 0], [10, 10, 20], "#ff0000"), { width: 160, height: 120, views: ["top"] });
    const [r, g, b] = decode(top.dataUrl).at(80, 60);
    expect(r).toBeGreaterThan(150);
    expect(g).toBeLessThan(80);
    expect(b).toBeLessThan(80);
  });

  it.each(["#000000", "#1b1b1d"])("draws a part in a black filament, %s, charcoal, not a silhouette: its faces apart from the background and from each other, its edges darker, the whole darker than a mid gray", async (color) => {
    // Reports e11b37c3, f12a80a2: every face of a black part was lit to about the background's shade.
    const iso = async (c: string) => decode((await snapshots(box([-10, -10, 0], [10, 10, 20], c), { width: 160, height: 120, views: ["isometric"] }))[0].dataUrl);
    const [img, gray] = await Promise.all([iso(color), iso("#808080")]);
    // From the front right: the top above the middle, the front left of it, the right side right of it, and the corner's edge between those two.
    const top = img.at(80, 35)[0], front = img.at(70, 60)[0], right = img.at(100, 60)[0];
    expect(Math.min(top, front, right) - BACKGROUND[0]).toBeGreaterThan(20);
    expect(top - right).toBeGreaterThan(8);
    const edge = Math.min(...Array.from({ length: 30 }, (_, i) => img.at(70 + i, 60)[0]));
    expect(Math.min(front, right) - edge).toBeGreaterThan(10);
    expect(top).toBeLessThan(gray.at(80, 35)[0] - 30);
  });

  it("lights a part from the side it is seen from: a dark box as light from the back, the left and below as from the front, the right and above, and as plain in a section across x", async () => {
    // The lights stood still over the front right, so what is seen from the other sides, and every section across x, was drawn in its own shade.
    const dark = box([-10, -10, -10], [10, 10, 10], "#2a2f38");
    const middle = Object.fromEntries((await snapshots(dark, { width: 160, height: 120, views: ["front", "back", "right", "left", "top", "bottom"] })).map((s) => [s.view, decode(s.dataUrl).at(80, 60)]));
    expect([middle.back, middle.left, middle.bottom]).toEqual([middle.front, middle.right, middle.top]);
    const [across] = await snapshots(dark, { width: 160, height: 120, views: ["section"], section: { axis: "x", offset: 0 } });
    expect(decode(across.dataUrl).at(80, 60)).toEqual(middle.right);
  });

  it("cuts the section at the plane: nothing of the discarded half is drawn", async () => {
    // A red box and a gray one behind it along Y; the cut at y = 0 keeps y ≥ 0, and the section looks from −Y, where the red one stood in front.
    const mesh = concatMeshes([box([-10, -30, 0], [10, -10, 20], "#ff0000"), box([-10, 10, 0], [10, 30, 20], "#808080")]);
    const cut = decode((await snapshots(mesh, { width: 160, height: 120, views: ["section"], section: { axis: "y", offset: 0 } }))[0].dataUrl);
    const pixels = Array.from({ length: 160 * 120 }, (_, i) => cut.at(i % 160, Math.floor(i / 160)));
    expect(pixels.some(([r, g, b]) => r > 60 && Math.abs(r - g) < 10 && Math.abs(g - b) < 10)).toBe(true);
    expect(pixels.some(([r, g]) => r - g > 40)).toBe(false);
  });

  it("shows through the cut the material the eye is in: a cube of two wedges flush on a slant, cut across, is each wedge's color in its own part", async () => {
    // Split on x + y = 10, each wedge's slant cut corner to corner its own way, as two solids meshed apart are; the blue one first, which won every tie.
    const wedge = (corners: Vec3[], slant: Vec3[][], color: string) => {
      const base: Vec3[][] = [corners.map(([x, y]) => [x, y, 0] as Vec3), corners.map(([x, y]) => [x, y, 10] as Vec3)];
      const sides = corners.flatMap(([x, y], i) => {
        const [u, v] = corners[(i + 1) % 3];
        return x + y === 10 && u + v === 10 ? [] : [[[x, y, 0], [u, v, 0], [u, v, 10]], [[x, y, 0], [u, v, 10], [x, y, 10]]] as Vec3[][];
      });
      const center = [0, 1].map((k) => corners.reduce((s, c) => s + c[k], 0) / 3);
      // Each triangle wound outward, whichever way it was listed.
      return mesh([...base, ...sides, ...slant].map((f) => {
        const [a, b, c] = f;
        const n = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]), (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
        const out = [(a[0] + b[0] + c[0]) / 3 - center[0], (a[1] + b[1] + c[1]) / 3 - center[1], (a[2] + b[2] + c[2]) / 3 - 5];
        return n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0 ? [a, c, b] : f;
      }), color);
    };
    const red = wedge([[0, 0, 0], [10, 0, 0], [0, 10, 0]], [[[10, 0, 0], [0, 10, 0], [0, 10, 10]], [[10, 0, 0], [0, 10, 10], [10, 0, 10]]], "#ff0000");
    const blue = wedge([[10, 0, 0], [10, 10, 0], [0, 10, 0]], [[[10, 0, 0], [0, 10, 0], [10, 0, 10]], [[0, 10, 0], [0, 10, 10], [10, 0, 10]]], "#0000ff");
    const cut = decode((await snapshots(concatMeshes([blue, red]), { width: 160, height: 120, views: ["section"], section: { axis: "y", offset: 2 } }))[0].dataUrl);
    const count = (is: (p: number[]) => boolean) => Array.from({ length: 160 * 120 }, (_, i) => cut.at(i % 160, Math.floor(i / 160))).filter(is).length;
    // Cut at y = 2, the red wedge is x < 8 of the cube's 10 and the blue the rest.
    const reds = count(([r, , b]) => r - b > 40), blues = count(([r, , b]) => b - r > 40);
    expect(reds).toBeGreaterThan(3 * blues);
    expect(blues).toBeGreaterThan(0);
  });

  it("pictures the section face-on along its axis, framed on what the cut leaves: a long tray cut across shows its floor at its true thickness, level, across the picture", async () => {
    // Phone case dimensions (74.55 × 152.7 × 11.3 mm, 1.8 mm walls/floor): few long triangles crossed by the cut plane.
    const [w, l, h, t] = [74.55 / 2, 152.7 / 2, 11.3, 1.8];
    const tray = concatMeshes([box([-w, -l, 0], [w, l, t]), box([-w, -l, t], [-w + t, l, h]), box([w - t, -l, t], [w, l, h]), box([-w + t, -l, t], [w - t, -l + t, h]), box([-w + t, l - t, t], [w - t, l, h])]);
    const pic = decode((await snapshots(tray, { width: 320, height: 240, views: ["section"], section: { axis: "y", offset: 0 } }))[0].dataUrl);
    // The cut profile's color (engine/cad/pictures.cpp CUT_LINE).
    const cut = (x: number, y: number) => near(pic.at(x, y), [0xff, 0xb4, 0x54], 12);
    const columns = Array.from({ length: 320 }, (_, x) => Array.from({ length: 240 }, (_, y) => y).filter((y) => cut(x, y)));
    const across = columns.flatMap((rows, x) => (rows.length ? [x] : []));
    const [left, right] = [across[0], across.at(-1)!];
    // The tray's width is most of the picture's.
    expect(right - left).toBeGreaterThan(320 * 0.85);
    const perMm = (right - left) / 74.55;
    // The floor's two lines, under and over it, 1.8 mm apart, and each in one row from one side to the other.
    const middle = columns[160];
    expect(middle.at(-1)! - middle[0]).toBeCloseTo(t * perMm, -0.3);
    for (const x of [left + 12, right - 12]) expect([columns[x][0], columns[x].at(-1)]).toEqual([middle[0], middle.at(-1)]);
  });

  it("sees through a see-through piece: a red post inside a gray glass case shows red from above, as it does not inside a solid case", async () => {
    // Two solids of an exact build, each with its faces, as a STEP's are read.
    const post = { ...box([-3, -3, 0], [3, 3, 15], "#ff0000"), faces: new Int32Array(12).fill(0) };
    const glass = (alpha?: number) => ({ ...box([-10, -10, 0], [10, 10, 20], "#808080"), faces: new Int32Array(12).fill(0), ...(alpha === undefined ? {} : { looks: [{ alpha }] }) });
    const redness = async (alpha?: number) => {
      const [r, g] = decode((await snapshots(concatMeshes([post, glass(alpha)]), { width: 160, height: 120, views: ["top"] }))[0].dataUrl).at(80, 60);
      return r - g;
    };
    expect(await redness(0.3)).toBeGreaterThan(60);
    expect(await redness()).toBeLessThan(5);
  });

  it.each([
    { what: "solid", looks: {} },
    { what: "see-through", looks: { looks: [{ alpha: 0.5 }] } },
  ])("fills each pixel of a top of two triangles once, its diagonal too: a $what blue box open below, over red", async ({ looks }) => {
    // Open below, as a box's close-up cuts a part open: a pixel of its top left unfilled shows the red; one filled twice, a see-through top laid on twice.
    const blue = { ...mesh(boxFaces([-10, -10, 0], [10, 10, 5]).slice(2), "#3388cc"), faces: new Int32Array(10), ...looks };
    const red = { ...mesh([[[-20, -20, -5], [20, -20, -5], [20, 20, -5]], [[-20, -20, -5], [20, 20, -5], [-20, 20, -5]]], "#ff0000"), faces: new Int32Array(2) };
    const img = decode((await snapshots(concatMeshes([red, blue]), { width: 160, height: 120, views: ["top"] }))[0].dataUrl);
    // Off both diagonals, in the blue top; then out to where its outline is drawn.
    const ref = img.at(80, 70);
    let half = 0;
    while (near(img.at(80 + half + 1, 60), ref)) half++;
    expect(half).toBeGreaterThan(15);
    const off: string[] = [];
    for (let y = 60 - half + 3; y <= 60 + half - 3; y++) for (let x = 80 - half + 3; x <= 80 + half - 3; x++) if (!near(img.at(x, y), ref)) off.push(`(${x}, ${y})`);
    expect(off).toEqual([]);
  });

  it("gives no pictures for an empty mesh", async () => {
    expect((await snapshots({ tris: new Float32Array(0), count: 0, colors: [] }))).toEqual([]);
  });
});

describe("a section's plane", () => {
  /** The plane a part's section was cut on, its box from `min` to `max`. */
  const cutOn = async (axis: "x" | "y" | "z", offset: number, min: Vec3, max: Vec3) => (await snapshots(box(min, max), { width: 160, height: 120, views: ["section"], section: { axis, offset } }))[0].section;

  it("is the one asked where it crosses the part", async () => {
    expect(await cutOn("y", 3, [-10, -10, 0], [10, 10, 20])).toEqual({ axis: "y", offset: 3 });
  });

  it("is moved to the part's middle where it misses the part", async () => {
    expect(await cutOn("y", 0, [-10, 40, 0], [10, 60, 20])).toEqual({ axis: "y", offset: 50 });
    expect(await cutOn("z", -5, [-10, -10, 0], [10, 10, 21])).toEqual({ axis: "z", offset: 10.5 });
  });
});

describe("drawings over the part", () => {
  const cube = box([-10, -10, 0], [10, 10, 20]);
  /** A line across the front face at mid-height, one across the back face lower, hidden from the front, an arrow along the front to its middle, and a label above it. */
  const ink = {
    strokes: [
      { points: [[-5, -10, 10], [5, -10, 10]] as Vec3[], color: "#22c55e" },
      { points: [[-5, 10, 5], [5, 10, 5]] as Vec3[], color: "#ef4444" },
      { points: [[-8, -10, 3], [0, -10, 3]] as Vec3[], color: "#3b82f6", arrow: true },
    ],
    labels: [{ at: [0, -10, 15] as Vec3, text: "too thin", color: "#facc15" }],
  };
  const count = (img: ReturnType<typeof decode>, xs: [number, number], ys: [number, number], is: (p: number[]) => boolean) => {
    let n = 0;
    for (let y = ys[0]; y <= ys[1]; y++) for (let x = xs[0]; x <= xs[1]; x++) if (is(img.at(x, y))) n++;
    return n;
  };

  it("draws each stroke whole where it is seen and faint where the part hides it, an arrow's head, a label's words, and first the view it was drawn from", async () => {
    const [drawn, front, back] = await snapshots(cube, { width: 160, height: 120, views: ["front", "back"], ink, eye: { from: [0, -60, 10], to: [0, 0, 10], up: [0, 0, 1] } });
    expect([drawn.view, front.view, back.view]).toEqual(["as drawn", "front", "back"]);
    const [seen, hidden, behind] = [decode(front.dataUrl), decode(drawn.dataUrl), decode(back.dataUrl)];
    const green = (p: number[]) => near(p, [0x22, 0xc5, 0x5e], 6);
    const red = (p: number[]) => near(p, [0xef, 0x44, 0x44], 6);
    // The front line across the middle of the front view, and of the view from where it was drawn.
    expect([green(seen.at(80, 60)) || green(seen.at(80, 61)), green(hidden.at(80, 60)) || green(hidden.at(80, 61))]).toEqual([true, true]);
    // The back line: hidden from the front, so faint over the face — redder than the face beside it, never its red; whole from the back.
    const face = seen.at(100, 66);
    expect(count(seen, [0, 159], [0, 119], red)).toBe(0);
    expect(count(seen, [72, 88], [68, 75], (p) => p[0] - face[0] > 10 && p[1] < face[1])).toBeGreaterThan(10);
    expect(count(behind, [0, 159], [0, 119], red)).toBeGreaterThan(20);
    // The arrow's head: its barbs above and below the shaft near the tip, none back along it.
    const blue = (p: number[]) => p[2] > p[0] + 60 && p[2] > p[1] + 20;
    expect([count(seen, [72, 79], [76, 82], blue) > 0, count(seen, [58, 66], [76, 82], blue)]).toEqual([true, 0]);
    // The label's words in its yellow, above its dot and right of it, clear of the line through the dot's row.
    const yellow = (p: number[]) => p[0] > 200 && p[1] > 170 && p[2] < 90;
    expect([count(seen, [84, 150], [24, 38], yellow) > 20, count(seen, [84, 150], [41, 45], yellow)]).toEqual([true, 0]);
  });

  it("frames the part and the ink together, and pictures nothing else differently", async () => {
    const far = { strokes: [{ points: [[60, 0, 10], [80, 0, 10]] as Vec3[], color: "#22c55e" }], labels: [] };
    const [plain] = await snapshots(cube, { width: 160, height: 120, views: ["top"] });
    const [inked] = await snapshots(cube, { width: 160, height: 120, views: ["top"], ink: far });
    const [none] = await snapshots(cube, { width: 160, height: 120, views: ["top"], ink: { strokes: [], labels: [] } });
    const green = (p: number[]) => near(p, [0x22, 0xc5, 0x5e], 6);
    expect(count(decode(inked.dataUrl), [0, 159], [0, 119], green)).toBeGreaterThan(10);
    // The box is smaller for the line beside it: less of a row through it is the box (not the middle one, which the ground's y = 0 line runs along).
    const boxed = (img: ReturnType<typeof decode>) => count(img, [0, 159], [55, 55], (p) => !near(p, BACKGROUND, 12));
    expect(boxed(decode(inked.dataUrl))).toBeLessThan(boxed(decode(plain.dataUrl)));
    expect(none.dataUrl).toBe(plain.dataUrl);
  });
});

describe("a close-up in a box", () => {
  // A wall 160 mm long is twelve triangles with their corners at its ends (for example, a phone case's side wall).
  const wall = box([-5, -80, 0], [5, 80, 10], "#336699");

  it.each([
    { where: "around its middle, holding none of its corners", min: [-10, -20, -1], max: [10, 20, 11] },
    { where: "over one end, holding four of its corners", min: [-10, 60, -1], max: [10, 100, 11] },
  ])("pictures what of a long wall lies in a box $where, framed on it", async ({ min, max }) => {
    const [top] = await snapshots(wall, { width: 160, height: 120, views: ["top"], box: { min, max } });
    const [r, g, b] = decode(top.dataUrl).at(80, 60);
    // The wall's blue, lit from above, fills the middle.
    expect(b > r && b > g && b > 60).toBe(true);
  });
});

describe("a measuring sheet's line on the part", () => {
  const plate = box([0, 0, 0], [100, 40, 5]);
  const red = (p: number[]) => p[0] > 200 && p[1] < 140 && p[2] < 140;

  it("frames the line in the middle, drawn over the part in red with a dot at each end", async () => {
    const [shot] = await stepPictures(plate, [{ caption: "", line: { from: [10, 0, 5], to: [90, 0, 5], view: "top" } }], { width: 320, height: 240 });
    const img = decode(shot.dataUrl);
    expect([img.width, img.height]).toEqual([320, 240]);
    // Seen from above the line runs across the middle, about two thirds of the width.
    expect(red(img.at(160, 120))).toBe(true);
    const row = Array.from({ length: 320 }, (_, x) => red(img.at(x, 120)));
    const first = row.indexOf(true), last = row.lastIndexOf(true);
    expect(last - first).toBeGreaterThan(150);
    expect(last - first).toBeLessThan(260);
    // Above and below it is the plate or the background, not the line.
    expect(red(img.at(160, 90))).toBe(false);
  });

  it("stands a line that rises in front view, and shows nothing without a built part", async () => {
    const [shot] = await stepPictures(plate, [{ caption: "", line: { from: [50, 0, 0], to: [50, 0, 5] } }], { width: 320, height: 240 });
    const img = decode(shot.dataUrl);
    const column = Array.from({ length: 240 }, (_, y) => red(img.at(160, y)));
    expect(column.lastIndexOf(true) - column.indexOf(true)).toBeGreaterThan(40);
    expect((await stepPictures(null, [{ caption: "", line: { from: [0, 0, 0], to: [1, 0, 0] } }]))).toEqual([]);
    expect((await stepPictures(plate, [{ caption: "" }]))).toEqual([]);
  });

  it("draws the agent's marks on the person's photo, and keeps it a photo", async () => {
    // A 200 × 100 gray photo; a mark from a quarter to three quarters of the way across, halfway down.
    const gray = new Uint8Array(200 * 100 * 4).fill(128);
    const photo = await jpegOf(gray, 200, 100, 90);
    const [shot] = await stepPictures(null, [{ caption: "", photo: { jpeg: photo, marks: [{ at: [0.25, 0.5], to: [0.75, 0.5], label: "1" }] } }]);
    expect(shot.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    const img = await pixelsOf(new Uint8Array(Buffer.from(shot.dataUrl.split(",")[1], "base64")), "image/jpeg");
    expect([img.width, img.height]).toEqual([200, 100]);
    const at = (x: number, y: number) => [...img.data.subarray((y * 200 + x) * 4, (y * 200 + x) * 4 + 3)];
    expect(red(at(50, 50))).toBe(true);
    expect(red(at(100, 50))).toBe(true);
    expect(red(at(150, 50))).toBe(true);
    expect(red(at(100, 20))).toBe(false);
  });

  it("draws on a photo larger than it is shown at 4096 px on its longer side at most, its marks where they were", async () => {
    const [w, h] = [8192, 2048];
    const photo = await jpegOf(new Uint8Array(w * h * 4).fill(128), w, h, 50);
    const [shot] = await stepPictures(null, [{ caption: "", photo: { jpeg: photo, marks: [{ at: [0.25, 0.5], to: [0.75, 0.5], label: "1" }] } }]);
    const img = await pixelsOf(new Uint8Array(Buffer.from(shot.dataUrl.split(",")[1], "base64")), "image/jpeg");
    expect([img.width, img.height]).toEqual([4096, 1024]);
    const at = (x: number, y: number) => [...img.data.subarray((y * 4096 + x) * 4, (y * 4096 + x) * 4 + 3)];
    expect(red(at(2048, 512))).toBe(true);
    expect(red(at(2048, 200))).toBe(false);
  });

  it("puts a grid of tenths over a photo on the agent's sheet, not on the person's", async () => {
    const gray = new Uint8Array(400 * 300 * 4).fill(40);
    const photo = await jpegOf(gray, 400, 300, 90);
    const [sheet] = await stepPictures(null, [{ caption: "step 1", photo: { jpeg: photo, marks: [] } }], { width: 400, height: 300, sheet: true });
    const img = decode(sheet.dataUrl);
    const yellow = (p: number[]) => p[0] > 100 && p[1] > 90 && p[2] < 90;
    // A tenth across: the fifth line down the middle of the picture.
    expect(yellow(img.at(200, 150))).toBe(true);
    expect(yellow(img.at(220, 170))).toBe(false);
  });

  it("puts several on one captioned sheet for the agent", async () => {
    const shots = await stepPictures(plate, [{ caption: "step 1", line: { from: [0, 0, 5], to: [100, 0, 5] } }, { caption: "step 3", line: { from: [0, 0, 0], to: [0, 40, 0], view: "bottom" } }], { width: 200, height: 150, sheet: true });
    expect(shots.map((s) => s.view)).toEqual(["step 1+step 3"]);
    expect(decode(shots[0].dataUrl).width).toBe(2 * 200 + 4);
  });
});

describe("a print step's place on the part", () => {
  const plate = box([0, 0, 0], [100, 40, 5]);
  const red = (p: number[]) => p[0] > 200 && p[1] < 140 && p[2] < 140;

  it("is in the middle of the picture, close up, a red ring round it and the part inside the ring", async () => {
    const [shot] = await stepPictures(plate, [{ caption: "", mark: { at: [50, 20, 5], view: "top" } }], { width: 320, height: 240 });
    const img = decode(shot.dataUrl);
    const r = Math.round(240 * 0.05);
    expect(red(img.at(160, 120))).toBe(true);
    expect(red(img.at(160 + r, 120))).toBe(true);
    expect(red(img.at(160, 120 - r))).toBe(true);
    // Between the dot and the ring, and outside it, the plate itself.
    for (const at of [[160 + Math.round(r / 2), 120], [160 + 2 * r, 120]] as const) expect(red(img.at(...at)) || near(img.at(...at), BACKGROUND)).toBe(false);
  });

  it("leaves out what stands well in front of the place, so a place inside the closed part is seen", async () => {
    // A closed box: a red floor inside walls and a gray lid; the place is the middle of the floor, seen from above.
    const closed = concatMeshes([box([0, 0, 0], [60, 60, 2], "#e03131"), box([0, 0, 2], [4, 60, 20]), box([56, 0, 2], [60, 60, 20]), box([4, 0, 2], [56, 4, 20]), box([4, 56, 2], [56, 60, 20]), box([0, 0, 20], [60, 60, 23])]);
    const [shot] = await stepPictures(closed, [{ caption: "", mark: { at: [30, 30, 2], view: "top" } }], { width: 320, height: 240 });
    // Inside the ring, round the dot: the floor's red, not the lid's gray.
    const [r, g, b] = decode(shot.dataUrl).at(160 + 6, 120);
    expect(r > 150 && g < 90 && b < 90).toBe(true);
  });

  it("with no place, is the whole part with no ring", async () => {
    const [shot] = await stepPictures(plate, [{ caption: "", mark: {} }], { width: 160, height: 120 });
    const img = decode(shot.dataUrl);
    expect(near(img.at(80, 60), BACKGROUND)).toBe(false);
    expect(Array.from({ length: 160 }, (_, x) => red(img.at(x, 60))).some(Boolean)).toBe(false);
  });
});

describe("a pause in the print", () => {
  // A plate with a pocket sealed under a 2 mm skin: a floor, four walls round the pocket, and the skin over it.
  const piece = concatMeshes([box([0, 0, 0], [30, 30, 2]), box([0, 0, 2], [10, 30, 4]), box([20, 0, 2], [30, 30, 4]), box([10, 0, 2], [20, 10, 4]), box([10, 20, 2], [20, 30, 4]), box([0, 0, 4], [30, 30, 6])]);
  // A magnet filling the pocket to the skin, its marked face a thin red layer on top: above the last layer printed before the pause.
  const magnet = concatMeshes([box([10, 10, 2], [20, 20, 3.95], "#a3a9b0"), box([10, 10, 3.95], [20, 20, 4], "#ff5a5a")]);
  const red = (p: number[]) => p[0] > 200 && p[1] < 140 && p[2] < 140;

  it("cuts the piece at the layer printed, the pocket open, and draws the part in it whole, its marked face seen from above", async () => {
    const img = decode(await pausePicture(piece, magnet));
    expect(red(img.at(320, 240))).toBe(true);
    // The walls round the pocket: the piece is drawn up to the layer printed, not left out with its skin.
    for (const x of [180, 460]) expect(red(img.at(x, 240)) || near(img.at(x, 240), BACKGROUND)).toBe(false);
  });
});

/**
 * Geometry is read in a child process of its own where a child is forked
 * (engine/core/work.hpp `forked`): a mesh it takes long over ends its child
 * at its time, the engine's own threads idle after, and the engine answers
 * the next. On the engine's threads, where Windows still runs CAD's jobs, one
 * past its time goes on as long as its mesh holds it.
 */
describe.skipIf(process.platform === "win32")("geometry that holds CAD's half", () => {
  const folder = mkdtempSync(join(tmpdir(), "cad-cad-"));
  let own: Engine;
  beforeAll(async () => {
    own = await startEngine(ROOT, {}, { folder });
  });
  afterAll(() => {
    own?.end();
    rmSync(folder, { recursive: true, force: true });
  });

  it("ends its child at its time, the engine's own threads idle after, and the engine answers the next: the pictures of 20,000 triangles of 2 mm, each over the one before", async () => {
    const stacked = Array.from({ length: 20_000 }, (_, i): [Vec3, Vec3, Vec3] => [[-1, -1, i * 1e-6], [1, -1, i * 1e-6], [0, 1, i * 1e-6 + 1]]);
    await expect(own.compute("cad.pictures", [mesh(stacked), { width: 360, height: 270 }], { timeout: 1000 })).rejects.toThrow("cad.pictures ran past 1 s and was stopped");
    const pid = processesNow().find((p) => p.ppid === process.pid && p.args.includes(folder))!.pid;
    const from = cpuOf(pid);
    await new Promise((r) => setTimeout(r, 1500));
    expect(cpuOf(pid) - from).toBeLessThan(300);
    expect(((await own.compute("cad.pictures", [box([0, 0, 0], [10, 10, 10]), { views: ["front"] }], { timeout: 10_000 })).result as unknown[]).length).toBe(1);
  });
});
