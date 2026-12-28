import type { Made } from "./build123d/poses";
import type { SettingKind, Vec3 } from "./physics/types";

/**
 * Shared detection and exact cross-section extraction for fixed horizontal
 * mounting surfaces (`have=True, fixed=True` desk, table, workbench, counter,
 * or shelf cutaways). One source of truth for Try it (collision + furnished
 * room) and Build it (stationary installation host).
 */

export type HostKind = Extract<SettingKind, "desk" | "table" | "workbench" | "shelf">;

export interface MountedHost {
  kind: HostKind;
  /** Solid indices belonging to the CAD cutaway of this host. */
  solids: number[];
  /** Depth axis (0 = X, 1 = Y) running from back cut edge toward the working front edge. */
  dAxis: 0 | 1;
  /** Span axis (1 = Y, 0 = X) running along the desk/table edge. */
  sAxis: 0 | 1;
  /** Sign (+1 or -1) along `dAxis` pointing from the tabletop interior out past the front edge. */
  frontSign: 1 | -1;
  /** Unit horizontal vector pointing out from the front edge into open room space. */
  outward: Vec3;
  /** Original CAD cutaway span along `sAxis` (mm). */
  sMin: number;
  sMax: number;
  /** Original CAD cutaway depth along `dAxis` (mm): `dBack` is the rear cut face, `dFront` is the frontmost edge. */
  dBack: number;
  dFront: number;
  /** Extended far rear edge along `dAxis` (mm). */
  dFar: number;
  /** Exact underside and topside Z heights of the slab (mm). */
  zMin: number;
  zMax: number;
  /** Full extended span width (mm) and depth (mm). */
  widthMm: number;
  depthMm: number;
  /** Distance from `zMax` down to the room floor (mm). */
  floorDropMm: number;
  /** Exact closed CCW 2D cross-section `(d, z)` of the full extended tabletop (preserving front bevel, fillets, and thickness). */
  profile: Array<[number, number]>;
  /** Exact closed CCW 2D cross-section `(d, z)` of the original CAD cutaway (used for left/right wing collision). */
  cutProfile: Array<[number, number]>;
  /** Hex color sampled from the CAD cutaway solid (`#rrggbb`). */
  color: string;
}

const HOST_DEFAULTS: Record<HostKind, { widthMm: number; depthMm: number; floorDropMm: number }> = {
  desk: { widthMm: 1400, depthMm: 680, floorDropMm: 740 },
  table: { widthMm: 1200, depthMm: 680, floorDropMm: 740 },
  workbench: { widthMm: 1500, depthMm: 720, floorDropMm: 900 },
  shelf: { widthMm: 1100, depthMm: 280, floorDropMm: 430 },
};

const SUFFIX = "(?:\\s+(?:edge|top|board|panel|slab|mock|section|cutaway|surface|lip|rail))?$";
const HOST_PATTERNS: ReadonlyArray<readonly [HostKind, RegExp]> = [
  ["workbench", new RegExp(`\\b(?:workbench|bench|counter(?:top)?)${SUFFIX}`, "i")],
  ["desk", new RegExp(`\\bdesk${SUFFIX}`, "i")],
  ["table", new RegExp(`\\btable${SUFFIX}`, "i")],
  ["shelf", new RegExp(`\\bshelf${SUFFIX}`, "i")],
];

/** Recognize a named horizontal mounting host from its CAD label (excluding brackets/mounts that name what they fit). */
export function hostKindOf(name: string): HostKind | null {
  const clean = name.toLowerCase().replaceAll(/[_/()]+/g, " ").trim();
  if (!clean) return null;
  for (const [kind, re] of HOST_PATTERNS) {
    if (re.test(clean)) return kind;
  }
  return null;
}

export interface IndexedMeshView {
  positions: ArrayLike<number>;
  index: ArrayLike<number>;
  groups: ReadonlyArray<{ start: number; count: number; body: number; color?: string }>;
}

/** Compute the 3D bounding box `[x0, y0, z0, x1, y1, z1]` of `solidSet` in `mesh`. */
function boundsOfSolids(
  mesh: IndexedMeshView,
  solidSet: ReadonlySet<number>,
): [number, number, number, number, number, number] | null {
  const { positions: p, index } = mesh;
  let x0 = Infinity,
    y0 = Infinity,
    z0 = Infinity;
  let x1 = -Infinity,
    y1 = -Infinity,
    z1 = -Infinity;
  for (const g of mesh.groups) {
    if (!solidSet.has(g.body)) continue;
    for (let i = g.start, end = g.start + g.count; i < end; i++) {
      const vi = index[i]! * 3;
      const x = p[vi]!,
        y = p[vi + 1]!,
        z = p[vi + 2]!;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (z < z0) z0 = z;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      if (z > z1) z1 = z;
    }
  }
  return x0 <= x1 ? [x0, y0, z0, x1, y1, z1] : null;
}

/** Shoelace signed area of a 2D polygon `[(d, z), ...]`. */
function signedArea2D(pts: ReadonlyArray<readonly [number, number]>): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return 0.5 * a;
}

/** Remove near-duplicate and collinear points from a closed 2D polygon while preserving curved fillets and sharp bevel corners. */
function simplifyClosed2D(pts: Array<[number, number]>, eps = 0.02): Array<[number, number]> {
  const dedup: Array<[number, number]> = [];
  for (const pt of pts) {
    const prev = dedup.at(-1);
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > eps) dedup.push(pt);
  }
  while (dedup.length > 2 && Math.hypot(dedup[0]![0] - dedup.at(-1)![0], dedup[0]![1] - dedup.at(-1)![1]) <= eps) {
    dedup.pop();
  }
  if (dedup.length < 3) return dedup;
  const out: Array<[number, number]> = [];
  const n = dedup.length;
  for (let i = 0; i < n; i++) {
    const a = dedup[(i + n - 1) % n]!;
    const b = dedup[i]!;
    const c = dedup[(i + 1) % n]!;
    const abx = b[0] - a[0],
      aby = b[1] - a[1];
    const bcx = c[0] - b[0],
      bcy = c[1] - b[1];
    const lenAB = Math.hypot(abx, aby);
    const lenBC = Math.hypot(bcx, bcy);
    if (lenAB < eps || lenBC < eps) continue;
    // Distance of `b` from segment `a -> c`
    const cross = Math.abs(abx * bcy - aby * bcx);
    const dot = abx * bcx + aby * bcy;
    if (dot > 0 && cross / Math.max(lenAB, lenBC) < 0.015) continue;
    out.push(b);
  }
  return out.length >= 3 ? out : dedup;
}

/**
 * Slice triangles of `solidSet` at plane `pos[sAxis] = sVal` and return the
 * largest closed 2D outer contour in `(d, z)` coordinates (CCW).
 */
function sliceOuterLoop(
  mesh: IndexedMeshView,
  solidSet: ReadonlySet<number>,
  sAxis: 0 | 1,
  dAxis: 0 | 1,
  sVal: number,
): Array<[number, number]> | null {
  const { positions: p, index } = mesh;
  // Tiny offset avoids exact vertex-on-plane degeneracies without shifting real bevel geometry.
  const planeS = sVal + 1.37e-4;
  const segs: Array<[[number, number], [number, number]]> = [];

  for (const g of mesh.groups) {
    if (!solidSet.has(g.body)) continue;
    for (let i = g.start, end = g.start + g.count; i < end; i += 3) {
      const ia = index[i]! * 3;
      const ib = index[i + 1]! * 3;
      const ic = index[i + 2]! * 3;
      const sa = p[ia + sAxis]! - planeS;
      const sb = p[ib + sAxis]! - planeS;
      const sc = p[ic + sAxis]! - planeS;
      const posCount = (sa > 0 ? 1 : 0) + (sb > 0 ? 1 : 0) + (sc > 0 ? 1 : 0);
      if (posCount === 0 || posCount === 3) continue;

      const hits: Array<[number, number]> = [];
      const edges: Array<[number, number, number, number]> = [
        [ia, ib, sa, sb],
        [ib, ic, sb, sc],
        [ic, ia, sc, sa],
      ];
      for (const [u, v, su, sv] of edges) {
        if ((su > 0 && sv <= 0) || (su <= 0 && sv > 0)) {
          const t = su / (su - sv);
          const d = p[u + dAxis]! + t * (p[v + dAxis]! - p[u + dAxis]!);
          const z = p[u + 2]! + t * (p[v + 2]! - p[u + 2]!);
          hits.push([d, z]);
        }
      }
      if (hits.length === 2 && Math.hypot(hits[0]![0] - hits[1]![0], hits[0]![1] - hits[1]![1]) > 1e-4) {
        segs.push([hits[0]!, hits[1]!]);
      }
    }
  }
  if (segs.length < 3) return null;

  // Chain undirected segments into closed loops by matching endpoints within 0.08 mm.
  const used = new Uint8Array(segs.length);
  const loops: Array<Array<[number, number]>> = [];
  const tolSq = 0.08 * 0.08;

  for (let startIdx = 0; startIdx < segs.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = 1;
    const chain: Array<[number, number]> = [segs[startIdx]![0], segs[startIdx]![1]];
    for (;;) {
      const tail = chain.at(-1)!;
      const head = chain[0]!;
      if (chain.length >= 4 && (tail[0] - head[0]) ** 2 + (tail[1] - head[1]) ** 2 <= tolSq) {
        chain.pop();
        loops.push(chain);
        break;
      }
      let bestIdx = -1;
      let bestEnd: 0 | 1 = 0;
      let bestDistSq = tolSq;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const s = segs[j]!;
        const d0 = (s[0][0] - tail[0]) ** 2 + (s[0][1] - tail[1]) ** 2;
        if (d0 < bestDistSq) {
          bestDistSq = d0;
          bestIdx = j;
          bestEnd = 0;
        }
        const d1 = (s[1][0] - tail[0]) ** 2 + (s[1][1] - tail[1]) ** 2;
        if (d1 < bestDistSq) {
          bestDistSq = d1;
          bestIdx = j;
          bestEnd = 1;
        }
      }
      if (bestIdx < 0) {
        // Check loose closure on open chain if very close to head.
        if (chain.length >= 3 && (tail[0] - head[0]) ** 2 + (tail[1] - head[1]) ** 2 <= 0.5 * 0.5) {
          chain.pop();
          loops.push(chain);
        }
        break;
      }
      used[bestIdx] = 1;
      chain.push(segs[bestIdx]![bestEnd === 0 ? 1 : 0]);
    }
  }

  let best: Array<[number, number]> | null = null;
  let bestArea = 0;
  for (const loop of loops) {
    const clean = simplifyClosed2D(loop);
    if (clean.length < 3) continue;
    const area = Math.abs(signedArea2D(clean));
    if (area > bestArea) {
      bestArea = area;
      best = clean;
    }
  }
  if (!best) return null;
  if (signedArea2D(best) < 0) best.reverse();
  return best;
}

/**
 * Extend the back cut plane (`d ≈ dBack`) of `cutProfile` back to `dFar`
 * while preserving every front-edge bevel, lip, fillet, and slab thickness intact.
 */
function extendBackEdge(
  cutProfile: ReadonlyArray<[number, number]>,
  dBack: number,
  dFar: number,
  cutDepth: number,
): Array<[number, number]> {
  const backTol = Math.max(1.2, Math.min(3.0, cutDepth * 0.04));
  const moved: Array<[number, number]> = cutProfile.map(([d, z]) =>
    Math.abs(d - dBack) <= backTol ? [dFar, z] : [d, z],
  );
  const clean = simplifyClosed2D(moved, 0.05);
  if (signedArea2D(clean) < 0) clean.reverse();
  return clean;
}

/**
 * Detect a fixed horizontal mounting host (`have=True, fixed=True` with a desk,
 * table, workbench, counter, or shelf name) in a build's mesh and `Made` metadata.
 */
export function detectMountedHost(
  mesh: IndexedMeshView,
  made: Made,
): MountedHost | null {
  if (!made.fixed?.length || !made.bought) return null;
  const rested = made.pieces.length - made.bought;
  const fixedSet = new Set(made.fixed);

  // Group fixed bought solids by their bought assembly / piece so a single host solid (or multi-solid slab) is handled together.
  const candidates = new Map<string, { kind: HostKind; solids: number[] }>();
  for (const sIdx of fixedSet) {
    if (sIdx < rested) continue;
    const boughtIdx = made.boughtOf?.[sIdx - rested];
    const marked = boughtIdx !== undefined ? made.marked?.[boughtIdx] : undefined;
    // Require `have=True` (the user's existing furniture/surface) or an explicit named fixed host.
    if (marked && !marked.have) continue;
    const label = marked?.name ?? made.boughtNames?.[sIdx - rested] ?? made.names?.[sIdx] ?? "";
    const kind = hostKindOf(label);
    if (!kind) continue;
    const key = boughtIdx !== undefined ? `bought:${boughtIdx}` : `piece:${made.pieces[sIdx]}`;
    const entry = candidates.get(key);
    if (entry) entry.solids.push(sIdx);
    else candidates.set(key, { kind, solids: [sIdx] });
  }
  if (!candidates.size) return null;

  // Printed solids establish which edge of the cutaway faces the mounted part.
  const printedSet = new Set<number>();
  for (let i = 0; i < rested; i++) printedSet.add(i);
  const printedBox = boundsOfSolids(mesh, printedSet);

  // Pick the largest valid horizontal slab candidate.
  let chosen: { kind: HostKind; solids: number[]; box: [number, number, number, number, number, number]; area: number } | null = null;
  for (const cand of candidates.values()) {
    const box = boundsOfSolids(mesh, new Set(cand.solids));
    if (!box) continue;
    const dx = box[3] - box[0];
    const dy = box[4] - box[1];
    const dz = box[5] - box[2];
    if (dz <= 1 || dz > 140 || Math.max(dx, dy) < 20) continue;
    const area = dx * dy;
    if (!chosen || area > chosen.area) chosen = { ...cand, box, area };
  }
  if (!chosen) return null;

  const { kind, solids, box } = chosen;
  const solidSet = new Set(solids);
  const [hx0, hy0, hz0, hx1, hy1, hz1] = box;

  // Determine which of the 4 horizontal faces (`+X, -X, +Y, -Y`) faces the printed mount.
  let dAxis: 0 | 1 = 0;
  let frontSign: 1 | -1 = 1;
  if (printedBox) {
    const [px0, py0, , px1, py1] = printedBox;
    const hcx = 0.5 * (hx0 + hx1),
      hcy = 0.5 * (hy0 + hy1);
    const pcx = 0.5 * (px0 + px1),
      pcy = 0.5 * (py0 + py1);
    const dirs: Array<{ dAxis: 0 | 1; sign: 1 | -1; protrude: number; shift: number }> = [
      { dAxis: 0, sign: 1, protrude: px1 - hx1, shift: pcx - hcx },
      { dAxis: 0, sign: -1, protrude: hx0 - px0, shift: hcx - pcx },
      { dAxis: 1, sign: 1, protrude: py1 - hy1, shift: pcy - hcy },
      { dAxis: 1, sign: -1, protrude: hy0 - py0, shift: hcy - pcy },
    ];
    dirs.sort((a, b) => b.protrude - a.protrude || b.shift - a.shift);
    dAxis = dirs[0]!.dAxis;
    frontSign = dirs[0]!.sign;
  } else {
    // Fallback without printed parts: face -Y (towards the default viewer).
    dAxis = 1;
    frontSign = -1;
  }
  const sAxis: 0 | 1 = dAxis === 0 ? 1 : 0;
  const outward: Vec3 = dAxis === 0 ? [frontSign, 0, 0] : [0, frontSign, 0];

  const sMin = sAxis === 0 ? hx0 : hy0;
  const sMax = sAxis === 0 ? hx1 : hy1;
  const dMin = dAxis === 0 ? hx0 : hy0;
  const dMax = dAxis === 0 ? hx1 : hy1;
  const dBack = frontSign > 0 ? dMin : dMax;
  const dFront = frontSign > 0 ? dMax : dMin;
  const cutDepth = Math.abs(dFront - dBack);

  const defaults = HOST_DEFAULTS[kind];
  const widthMm = Math.max(defaults.widthMm, sMax - sMin + 800);
  const depthMm = Math.max(defaults.depthMm, cutDepth + 400);
  const dFar = dFront - frontSign * depthMm;

  // Slice at 3 interior planes along `sAxis` (center first, then 18% and 82%) and pick the widest outer contour,
  // avoiding end-cap chamfers and internal screw pilot holes cleanly.
  const span = sMax - sMin;
  const sliceOffsets = [0.5, 0.18, 0.82];
  let cutProfile: Array<[number, number]> | null = null;
  let bestArea = 0;
  for (const frac of sliceOffsets) {
    const loop = sliceOuterLoop(mesh, solidSet, sAxis, dAxis, sMin + frac * span);
    if (!loop) continue;
    const area = Math.abs(signedArea2D(loop));
    if (area > bestArea) {
      bestArea = area;
      cutProfile = loop;
    }
  }
  if (!cutProfile || cutProfile.length < 3) {
    cutProfile = [
      [dMin, hz0],
      [dMax, hz0],
      [dMax, hz1],
      [dMin, hz1],
    ];
  }
  const profile = extendBackEdge(cutProfile, dBack, dFar, cutDepth);

  // Sample CAD color from the cutaway's mesh groups.
  let color = kind === "desk" ? "#C8924A" : kind === "table" ? "#9C7355" : kind === "workbench" ? "#D8BC95" : "#C5A27C";
  for (const g of mesh.groups) {
    if (solidSet.has(g.body) && g.color) {
      color = g.color.slice(0, 7);
      break;
    }
  }

  return {
    kind,
    solids: [...solids],
    dAxis,
    sAxis,
    frontSign,
    outward,
    sMin,
    sMax,
    dBack,
    dFront,
    dFar,
    zMin: hz0,
    zMax: hz1,
    widthMm,
    depthMm,
    floorDropMm: defaults.floorDropMm,
    profile,
    cutProfile,
    color,
  };
}
