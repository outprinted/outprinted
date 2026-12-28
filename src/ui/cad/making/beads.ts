import * as THREE from "three";
import { Gathered } from "../gathered";
import type { Work } from "../spread";
import { around, both, Cutter, Hatch, type Loop, without } from "./slices";
import type { PlateLoad } from "./workshop";

/**
 * A plate's print as the beads it is put down in: round every outline, then
 * across what the outlines enclose, layer upon layer, with the inside left
 * open but for its infill until the next thing up closes it. One geometry in
 * the order it is printed, so a print half done is a part of its index.
 */

/** One straight move of the nozzle with plastic coming out of it. */
interface Stroke {
  from: readonly [number, number];
  to: readonly [number, number];
  /** How far the nozzle has come at its end, mm. */
  far: number;
  /** Where the index stands with it down. */
  index: number;
  color: Loop["color"];
}

export interface Print {
  geometry: THREE.BufferGeometry;
  layers: Array<{ from: number; to: number; loops: Loop[]; long: number }>;
  /** How high a layer is and how wide a bead, mm, as drawn. */
  high: number;
  wide: number;
  /** The first layer move by move: its outlines, up to `outlined`, and its fill. */
  first: Stroke[];
  outlined: number;
}

/** No more points than this round the outlines of a print, all layers together: past it the layers are drawn thicker. */
const MOST_POINTS = 45_000;

/** How far across what is filled the lines of the infill are from each other, in beads. */
const CELL = 7;

/** How long a stretch of an outline fills in as one, mm, as a layer is put down. */
const STRETCH = 45;

export function* layBeads({ geometry, layerMm, color }: PlateLoad): Work<Print> {
  const plain = new THREE.Color(color);
  const cutter = yield* Cutter.of(geometry, [plain.r, plain.g, plain.b]);
  const size = new THREE.Box3().setFromBufferAttribute(geometry.getAttribute("position") as THREE.BufferAttribute).getSize(new THREE.Vector3());
  // As thick as it takes to be seen from where the whole plate is, and never thinner than it prints.
  let high = Math.max(layerMm, Math.max(size.x, size.y) / 140, cutter.top / 100);
  let fine = 0.02;
  let cut: Loop[][];
  for (;;) {
    const count = Math.max(1, cutter.top / layerMm > 6 ? Math.max(6, Math.round(cutter.top / high)) : Math.round(cutter.top / layerMm));
    high = cutter.top / count;
    cut = [];
    let seen = 0;
    for (let k = 0; k < count && (seen < MOST_POINTS || count <= 12); k++) {
      const loops = inOrder(cutter.loops((k + 0.503) * high, fine));
      cut.push(loops);
      seen += loops.reduce((n, l) => n + l.points.length / 2, 0);
      yield;
    }
    if (seen < MOST_POINTS || count <= 12) break;
    high *= 1.4;
    fine *= 2;
  }
  const wide = 1.15 * high;

  const made = new Gathered({ position: 3, normal: 3, color: 3, bead: 2 });
  const index: number[] = [];
  let points = 0;
  const point = (x: number, y: number, z: number, nx: number, ny: number, nz: number, c: Loop["color"], grown: number, deep: number) => {
    made.add("position", [x, y, z]);
    made.add("normal", [nx, ny, nz]);
    made.add("color", c);
    made.add("bead", [grown, deep]);
    return points++;
  };

  const first: Stroke[] = [];
  let far = 0;
  const stroke = (from: Stroke["from"], to: Stroke["to"], c: Loop["color"]) => {
    far += Math.hypot(to[0] - from[0], to[1] - from[1]);
    first.push({ from, to, far, index: index.length, color: c });
  };

  /** A bead round an outline: its outside on the line, rounded over at each layer, and its inside down into what is filled. */
  const round = (loop: Loop, z: number, narrow: Float64Array, traced: boolean) => {
    const { points: p, color: c } = loop;
    const n = p.length / 2;
    const [r, up] = [0.2 * high, 0.24 * high];
    // Out of the piece, on the right of the way round it.
    const out = Array.from({ length: n }, (_, i) => {
      const j = (i + 1) % n;
      const [dx, dy] = [p[2 * j]! - p[2 * i]!, p[2 * j + 1]! - p[2 * i + 1]!];
      const long = Math.hypot(dx, dy) || 1;
      return { x: dy / long, y: -dx / long, long };
    });
    const corner = out.map((b, i) => {
      const a = out[(i + n - 1) % n]!;
      const cos = a.x * b.x + a.y * b.y;
      // Where the outline doubles back, rounding takes this below zero.
      const reach = 1 / Math.max(0.45, Math.sqrt(Math.max(0, (1 + cos) / 2)));
      const long = Math.hypot(a.x + b.x, a.y + b.y) || 1;
      const [x, y] = [(a.x + b.x) / long, (a.y + b.y) / long];
      return { x: x * reach, y: y * reach, soft: cos > 0.8 ? { x, y } : null };
    });
    const whole = out.reduce((sum, o) => sum + o.long, 0);
    const stretches = Math.max(1, Math.round(whole / STRETCH));
    let gone = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const start = points;
      for (const [k, grown] of [[i, gone], [j, gone + out[i]!.long]] as const) {
        const [x, y, { x: mx, y: my, soft }, w] = [p[2 * k]!, p[2 * k + 1]!, corner[k]!, narrow[k]!];
        const { x: nx, y: ny } = soft ?? out[i]!;
        const g = (grown / whole) * stretches * 0.9999;
        point(x - r * mx, y - r * my, z, nx * 0.75, ny * 0.75, -0.66, c, g, 0);
        point(x, y, z + up, nx, ny, 0, c, g, 0);
        point(x, y, z + high - up, nx, ny, 0, c, g, 0);
        point(x - r * mx, y - r * my, z + high, nx * 0.45, ny * 0.45, 0.89, c, g, 0);
        point(x - w * mx, y - w * my, z + high, nx * -0.45, ny * -0.45, 0.89, c, g, 0);
        point(x - w * mx, y - w * my, z + high, -nx, -ny, 0, c, g, 1);
        point(x - w * mx, y - w * my, z, -nx, -ny, 0, c, g, 1);
      }
      for (const q of [0, 1, 2, 3, 5]) index.push(start + q, start + q + 7, start + q + 8, start + q, start + q + 8, start + q + 1);
      gone += out[i]!.long;
      if (traced) stroke([p[2 * i]!, p[2 * i + 1]!], [p[2 * j]!, p[2 * j + 1]!], c);
    }
  };

  /** A straight bead of the fill; one of a skin, side by side with the next, has a top alone. */
  const across = (a: [number, number], b: [number, number], z: number, w: number, c: Loop["color"], skin: boolean, deep: number, traced: boolean) => {
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const [nx, ny] = [(b[1] - a[1]) / long, (a[0] - b[0]) / long];
    const top = z + 0.95 * high;
    const start = points;
    for (const [[x, y], grown] of [[a, 0], [b, 0.999]] as const)
      for (const side of [1, -1]) {
        point(x + side * nx * w * 0.5, y + side * ny * w * 0.5, top, side * nx * 0.4, side * ny * 0.4, 0.92, c, grown, deep);
        if (skin) continue;
        point(x + side * nx * w * 0.5, y + side * ny * w * 0.5, top, side * nx, side * ny, 0, c, grown, 1);
        point(x + side * nx * w * 0.5, y + side * ny * w * 0.5, z, side * nx, side * ny, 0, c, grown, 1);
      }
    const face = (p: number, q: number, u: number, v: number) => index.push(start + p, start + q, start + u, start + p, start + u, start + v);
    if (skin) face(1, 0, 2, 3);
    else {
      face(3, 0, 6, 9);
      face(1, 2, 8, 7);
      face(10, 11, 5, 4);
    }
    if (traced) stroke(a, b, c);
  };

  const half = wide / 2;
  const angles = [Math.PI / 4, -Math.PI / 4] as const;
  const hatches: Hatch[][] = [];
  for (const loops of cut) {
    hatches.push(angles.map((angle) => new Hatch(loops, angle, half)));
    yield;
  }
  const layers: Print["layers"] = [];
  let outlined = 0;
  for (const [k, loops] of cut.entries()) {
    const from = index.length;
    const z = k * high;
    const width = widths(loops, wide);
    loops.forEach((loop, i) => round(loop, z, width[i]!, k === 0));
    if (k === 0) outlined = far;
    angles.forEach((_, way) => {
      const hatch = hatches[k]![way]!;
      const [below, above] = [hatches[k - 1]?.[way], hatches[k + 1]?.[way]];
      for (const line of hatch.every()) {
        if (line % 2) continue;
        // Clear of the outlines to both sides of the bead, and into them by half at its ends.
        const room = both(both(hatch.spans(line), hatch.spans(line - 1)), hatch.spans(line + 1))
          .map((s) => ({ ...s, a: s.a + half, b: s.b - half }))
          .filter((s) => s.b > s.a);
        if (!room.length) continue;
        const over = above ? above.spans(line) : [];
        const under = below ? below.spans(line) : [];
        const lid = without(room, over);
        const floor = without(both(room, over), under);
        const lay = (spans: typeof room, w: number, skin: boolean, deep: number, least: number) => {
          for (const s of spans) if (s.b - s.a > least) across(hatch.point(line, s.a), hatch.point(line, s.b), z, w, loops[s.loop]!.color, skin, deep, k === 0);
        };
        if (k % 2 === way) {
          lay(lid, wide * 1.04, true, 0, wide);
          lay(floor, wide * 1.04, true, 1, wide);
        }
        if (line % (2 * CELL) === 0) lay(without(without(room, lid), floor), 0.5 * wide, false, 0, 0.4 * wide);
      }
    });
    layers.push({ from, to: index.length, loops, long: loops.reduce((sum, l) => sum + around(l), 0) });
    yield;
  }

  const beads = made.geometry();
  beads.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1));
  return { geometry: beads, layers, high, wide, first, outlined };
}

/** The outlines as a nozzle goes to them: a piece at a time, its holes with it, up one row of pieces and down the next, the same way on every layer. */
function inOrder(loops: Loop[]): Loop[] {
  const box = (l: Loop) => {
    const b = [Infinity, Infinity, -Infinity, -Infinity] as [number, number, number, number];
    for (let i = 0; i < l.points.length; i += 2) {
      const [x, y] = [l.points[i]!, l.points[i + 1]!];
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    }
    return b;
  };
  const outer = loops.filter((l) => l.area > 0).map((loop) => ({ loop, box: box(loop), holes: [] as Loop[] }));
  for (const hole of loops) {
    if (hole.area > 0) continue;
    const [x0, y0, x1, y1] = box(hole);
    let of: (typeof outer)[number] | undefined;
    for (const o of outer) if (o.box[0] <= x0 && o.box[1] <= y0 && o.box[2] >= x1 && o.box[3] >= y1 && (!of || o.loop.area < of.loop.area)) of = o;
    of?.holes.push(hole);
  }
  const row = (b: readonly number[]) => Math.floor((b[1]! + b[3]!) / 2 / 40);
  outer.sort((a, b) => row(a.box) - row(b.box) || (row(a.box) % 2 ? b.box[0] - a.box[0] : a.box[0] - b.box[0]));
  return outer.flatMap(({ loop, holes }) => [loop, ...holes]);
}

/** How wide the bead is at each point of each outline: half of what is there where a wall is thinner than two of them. */
function widths(loops: readonly Loop[], wide: number): Float64Array[] {
  const reach = 2 * wide;
  const cells = new Map<number, number[]>();
  const cell = (x: number, y: number) => Math.floor(x / reach) * 65536 + Math.floor(y / reach);
  const sides: number[] = [];
  for (const { points: p } of loops)
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const [x0, y0, x1, y1] = [p[j]!, p[j + 1]!, p[i]!, p[i + 1]!];
      const at = sides.length;
      sides.push(x0, y0, x1, y1);
      const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / reach) + 1;
      let last = NaN;
      for (let s = 0; s <= steps; s++) {
        const key = cell(x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps);
        if (key === last) continue;
        last = key;
        const into = cells.get(key);
        if (into) into.push(at);
        else cells.set(key, [at]);
      }
    }
  return loops.map(({ points: p }) => {
    const n = p.length / 2;
    return Float64Array.from({ length: n }, (_, i) => {
      const [a, b] = [(i + n - 1) % n, (i + 1) % n];
      const [x, y] = [p[2 * i]!, p[2 * i + 1]!];
      // Into the piece: half way between the two sides that meet here.
      const [ax, ay, bx, by] = [x - p[2 * a]!, y - p[2 * a + 1]!, p[2 * b]! - x, p[2 * b + 1]! - y];
      const [la, lb] = [Math.hypot(ax, ay) || 1, Math.hypot(bx, by) || 1];
      let [dx, dy] = [-(ay / la + by / lb), ax / la + bx / lb];
      const long = Math.hypot(dx, dy) || 1;
      dx /= long;
      dy /= long;
      let thick = reach;
      for (let cx = -1; cx <= 1; cx++)
        for (let cy = -1; cy <= 1; cy++)
          for (const at of cells.get(cell(x + cx * reach, y + cy * reach)) ?? []) {
            const [x0, y0, x1, y1] = [sides[at]!, sides[at + 1]!, sides[at + 2]!, sides[at + 3]!];
            const [ex, ey] = [x1 - x0, y1 - y0];
            const det = dx * ey - dy * ex;
            if (Math.abs(det) < 1e-9) continue;
            const far = ((x0 - x) * ey - (y0 - y) * ex) / det;
            const along = ((x0 - x) * dy - (y0 - y) * dx) / det;
            if (far > 0.02 && far < thick && along >= 0 && along <= 1) thick = far;
          }
      return Math.min(wide, 0.49 * thick);
    });
  });
}
