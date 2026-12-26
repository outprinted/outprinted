import type { Vec3 } from "./types";

/** How far down from an end still belongs to it, maximum crank-pin width, and maximum knob span before gripping near the rim, mm. */
const END = 1.5;
const PIN = 30;
const SPANS = 78;

/**
 * Where a rotary trial applies effort to `solids` to turn them on `axis`
 * (through `anchor`, away from what holds them): at the pin of a crank, a
 * knob's end, the far end of a lever, flap, or lid, or near the rim on the
 * front side for wide discs.
 */
export function handleOf(mesh: { positions: ArrayLike<number>; index: ArrayLike<number>; groups: ReadonlyArray<{ start: number; count: number; body: number }> }, solids: readonly number[], anchor: Vec3, axis: Vec3): Vec3 | undefined {
  const { positions: p, index } = mesh;
  const mine = mesh.groups.filter((g) => solids.includes(g.body)).flatMap((g) => Array.from({ length: g.count }, (_, i): Vec3 => [0, 1, 2].map((k) => p[index[g.start + i]! * 3 + k]!) as Vec3));
  if (!mine.length) return undefined;
  const along = (v: Vec3) => v.reduce((sum, x, k) => sum + (x - anchor[k]!) * axis[k]!, 0);
  const aside = (v: Vec3) => Math.hypot(...v.map((x, k) => x - anchor[k]! - along(v) * axis[k]!));
  /** The middle of what stands out farthest by `far`, and how wide that is. */
  const endBy = (far: (v: Vec3) => number) => {
    const most = mine.reduce((m, v) => Math.max(m, far(v)), -Infinity);
    const end = mine.filter((v) => far(v) > most - END);
    const sides = [0, 1, 2].map((k) => end.reduce(([a, b], v) => [Math.min(a, v[k]!), Math.max(b, v[k]!)] as const, [Infinity, -Infinity] as const));
    return { at: sides.map(([a, b]) => (a + b) / 2) as Vec3, wide: Math.max(...sides.map(([a, b]) => b - a)) };
  };
  const { at, wide } = endBy(along);
  if (aside(at) >= 4) return wide < PIN ? at : endBy(aside).at;
  if (wide <= SPANS) return at;
  // Towards the front, or up where it faces that way.
  const [x, y, z] = Math.abs(axis[1]) > 0.8 ? [0, 0, 1] : [0, -1, 0];
  const over = x! * axis[0] + y! * axis[1] + z! * axis[2];
  const way = [x! - over * axis[0], y! - over * axis[1], z! - over * axis[2]];
  const long = Math.hypot(...way);
  return at.map((v, k) => v + (way[k]! / long) * wide * 0.36) as Vec3;
}
