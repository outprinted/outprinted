import { ShapeUtils, Vector2 } from "three";

/** The faces a cut opens, on its plane: the outlines its pieces make, and which of them is a hole in which. */

export type Point = readonly [number, number];

/** A cut face: its outline and its holes, on the plane, with its triangles as places in the points of the outline and then of each hole. */
export interface CutFace {
  outline: Point[];
  holes: Point[][];
  triangles: number[][];
}

/** Two ends of an outline this near are one point, mm. */
const SAME = 1e-4;

/** The closed outlines `rim`'s pieces make, end to end, each once and in no order; one that does not close is left out. */
export function outlines(rim: ReadonlyArray<readonly [Point, Point]>): Point[][] {
  const place = ([x, y]: Point) => Math.round(x / SAME) * 2 ** 26 + Math.round(y / SAME);
  const at = new Map<number, number[]>();
  const ends = rim.map(([a, b], i) => {
    const pair = [place(a), place(b)] as const;
    if (pair[0] !== pair[1])
      for (const k of pair) {
        const met = at.get(k);
        if (met) met.push(i);
        else at.set(k, [i]);
      }
    return pair;
  });
  const used = new Uint8Array(rim.length);
  const out: Point[][] = [];
  for (let first = 0; first < rim.length; first++) {
    if (used[first] || ends[first]![0] === ends[first]![1]) continue;
    const loop: Point[] = [];
    const home = ends[first]![0];
    let [now, end] = [first, home];
    for (;;) {
      used[now] = 1;
      const from = ends[now]![0] === end ? 0 : 1;
      loop.push(rim[now]![from]);
      end = ends[now]![1 - from]!;
      if (end === home) break;
      const next = at.get(end)!.find((i) => !used[i]);
      if (next === undefined) break;
      now = next;
    }
    if (end === home && loop.length > 2) out.push(loop);
  }
  return out;
}

export function areaOf(loop: readonly Point[]): number {
  let twice = 0;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) twice += loop[j]![0] * loop[i]![1] - loop[i]![0] * loop[j]![1];
  return twice / 2;
}

export function inside([x, y]: Point, loop: readonly Point[]): boolean {
  let is = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [[ax, ay], [bx, by]] = [loop[i]!, loop[j]!];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) is = !is;
  }
  return is;
}

/** The faces outlines bound: one in no other is a face, one in it a hole, one in that hole a face again. */
export function facesOf(loops: readonly Point[][]): CutFace[] {
  const sized = loops.map((loop) => ({ loop, area: Math.abs(areaOf(loop)) })).filter(({ area }) => area > SAME * SAME).sort((a, b) => b.area - a.area);
  const deep: number[] = [];
  const faces = new Map<number, CutFace>();
  sized.forEach(({ loop }, i) => {
    // Its middle of an edge, not a corner: outlines that touch do so at their corners.
    const probe: Point = [(loop[0]![0] + loop[1]![0]) / 2, (loop[0]![1] + loop[1]![1]) / 2];
    let within = -1;
    for (let k = 0; k < i; k++) if (inside(probe, sized[k]!.loop)) within = k;
    deep[i] = within < 0 ? 0 : deep[within]! + 1;
    if (deep[i]! % 2) faces.get(within)!.holes.push(loop);
    else faces.set(i, { outline: loop, holes: [], triangles: [] });
  });
  const flat = (loop: readonly Point[]) => loop.map(([x, y]) => new Vector2(x, y));
  for (const face of faces.values()) face.triangles = ShapeUtils.triangulateShape(flat(face.outline), face.holes.map(flat));
  return [...faces.values()];
}
