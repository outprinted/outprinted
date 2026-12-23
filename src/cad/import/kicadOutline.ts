import { atom, child, children, isList, type KicadExpr, num, type P2, readXy } from "./kicadSexpr";

/**
 * A KiCad board's outline in the plane, in CAD's millimeters (Y up): the
 * lines, arcs, circles, rectangles, polygons and curves drawn on Edge.Cuts,
 * open edges chained into closed loops within a join tolerance, and each loop
 * found to be the board or a hole in it by how many others hold it.
 */

type KicadEdge =
  | { kind: "line"; start: P2; end: P2 }
  | { kind: "arc"; start: P2; mid: P2; end: P2 };

export type KicadLoop =
  | { kind: "circle"; cx: number; cy: number; r: number; hole: boolean; depth: number }
  | { kind: "path"; edges: KicadEdge[]; hole: boolean; depth: number };

const JOIN_TOL = 0.05;
const MIN_EDGE = 1e-4;

export const round = (x: number, places = 4): number => {
  const f = 10 ** places;
  const v = Math.round(x * f) / f;
  return v === 0 ? 0 : v;
};

export const r2 = (x: number) => round(x, 2);

export function dist(a: P2, b: P2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Check whether three CAD points are distinct and non-collinear enough for ThreePointArc. */
function isValidArc(a: P2, mid: P2, b: P2): boolean {
  const ab = dist(a, b);
  if (ab < MIN_EDGE) return false;
  const cross = Math.abs((mid[0] - a[0]) * (b[1] - a[1]) - (mid[1] - a[1]) * (b[0] - a[0]));
  return cross / ab > 1e-4 && dist(a, mid) > MIN_EDGE && dist(mid, b) > MIN_EDGE;
}

export interface RawGeometry {
  openEdges: KicadEdge[];
  closedLoops: KicadLoop[];
}

function addClosedPolygon(pts: P2[], out: RawGeometry): void {
  const clean: P2[] = [];
  for (const p of pts) {
    if (!clean.length || dist(clean[clean.length - 1]!, p) > MIN_EDGE) clean.push(p);
  }
  if (clean.length >= 2 && dist(clean[clean.length - 1]!, clean[0]!) <= MIN_EDGE) clean.pop();
  if (clean.length < 3) return;
  const edges: KicadEdge[] = clean.map((p, idx) => ({ kind: "line", start: p, end: clean[(idx + 1) % clean.length]! }));
  out.closedLoops.push({ kind: "path", edges, hole: false, depth: 0 });
}

interface ArcGeometry {
  cx: number;
  cy: number;
  r: number;
  t0: number;
  d1: number;
}

function arcCircle(edge: Extract<KicadEdge, { kind: "arc" }>): ArcGeometry | undefined {
  const [ax, ay] = edge.start;
  const [bx, by] = edge.mid;
  const [cx, cy] = edge.end;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-9) return undefined;
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const t0 = Math.atan2(ay - uy, ax - ux);
  const tm = Math.atan2(by - uy, bx - ux);
  const t1 = Math.atan2(cy - uy, cx - ux);
  const norm = (a: number, ref: number) => {
    let v = a - ref;
    while (v <= -Math.PI) v += 2 * Math.PI;
    while (v > Math.PI) v -= 2 * Math.PI;
    return v;
  };
  const dm = norm(tm, t0);
  let d1 = norm(t1, t0);
  // Pick the sweep direction from t0 through tm to t1.
  if (dm > 0 && d1 < 0) d1 += 2 * Math.PI;
  else if (dm < 0 && d1 > 0) d1 -= 2 * Math.PI;
  else if (Math.abs(d1) < Math.abs(dm)) d1 += dm > 0 ? 2 * Math.PI : -2 * Math.PI;
  return { cx: ux, cy: uy, r, t0, d1 };
}

function sampleArcPoints(edge: Extract<KicadEdge, { kind: "arc" }>, steps = 8): P2[] {
  const arc = arcCircle(edge);
  if (!arc) return [edge.start, edge.end];
  const pts: P2[] = [];
  for (let k = 0; k <= steps; k++) {
    const a = arc.t0 + (arc.d1 * k) / steps;
    pts.push([arc.cx + arc.r * Math.cos(a), arc.cy + arc.r * Math.sin(a)]);
  }
  return pts;
}

export function collectShapeNode(node: KicadExpr[], toCad: (x: number, y: number) => P2, out: RawGeometry, inFootprint: boolean): void {
  const kind = atom(node[0]);
  if (!kind) return;
  if (kind === (inFootprint ? "fp_line" : "gr_line")) {
    const s = readXy(child(node, "start"));
    const e = readXy(child(node, "end"));
    if (!s || !e) return;
    const p0 = toCad(s[0], s[1]);
    const p1 = toCad(e[0], e[1]);
    if (dist(p0, p1) >= MIN_EDGE) out.openEdges.push({ kind: "line", start: p0, end: p1 });
    return;
  }
  if (kind === (inFootprint ? "fp_arc" : "gr_arc")) {
    const s = readXy(child(node, "start"));
    const e = readXy(child(node, "end"));
    if (!s || !e) return;
    const mid = readXy(child(node, "mid"));
    if (mid) {
      const p0 = toCad(s[0], s[1]);
      const pm = toCad(mid[0], mid[1]);
      const p1 = toCad(e[0], e[1]);
      if (dist(p0, p1) < MIN_EDGE && dist(p0, pm) > MIN_EDGE) {
        const cx = (p0[0] + pm[0]) / 2;
        const cy = (p0[1] + pm[1]) / 2;
        const r = dist(p0, pm) / 2;
        if (r > MIN_EDGE) out.closedLoops.push({ kind: "circle", cx, cy, r, hole: false, depth: 0 });
        return;
      }
      if (isValidArc(p0, pm, p1)) out.openEdges.push({ kind: "arc", start: p0, mid: pm, end: p1 });
      else if (dist(p0, p1) >= MIN_EDGE) out.openEdges.push({ kind: "line", start: p0, end: p1 });
      return;
    }
    // Legacy KiCad 5 arc: (start cx cy) (end sx sy) (angle deg).
    const angle = num(child(node, "angle")?.[1]);
    if (angle === undefined) return;
    const dx = e[0] - s[0];
    const dy = e[1] - s[1];
    const r = Math.hypot(dx, dy);
    if (r < MIN_EDGE) return;
    if (Math.abs(angle) >= 359.9) {
      const [cx, cy] = toCad(s[0], s[1]);
      out.closedLoops.push({ kind: "circle", cx, cy, r, hole: false, depth: 0 });
      return;
    }
    const a0 = Math.atan2(dy, dx);
    const rad = (angle * Math.PI) / 180;
    const p0 = toCad(e[0], e[1]);
    const pm = toCad(s[0] + r * Math.cos(a0 + rad / 2), s[1] + r * Math.sin(a0 + rad / 2));
    const p1 = toCad(s[0] + r * Math.cos(a0 + rad), s[1] + r * Math.sin(a0 + rad));
    if (isValidArc(p0, pm, p1)) out.openEdges.push({ kind: "arc", start: p0, mid: pm, end: p1 });
    else if (dist(p0, p1) >= MIN_EDGE) out.openEdges.push({ kind: "line", start: p0, end: p1 });
    return;
  }
  if (kind === (inFootprint ? "fp_rect" : "gr_rect")) {
    const s = readXy(child(node, "start"));
    const e = readXy(child(node, "end"));
    if (!s || !e) return;
    addClosedPolygon([toCad(s[0], s[1]), toCad(e[0], s[1]), toCad(e[0], e[1]), toCad(s[0], e[1])], out);
    return;
  }
  if (kind === (inFootprint ? "fp_circle" : "gr_circle")) {
    const c = readXy(child(node, "center"));
    const e = readXy(child(node, "end"));
    if (!c || !e) return;
    const r = dist(c, e);
    if (r < MIN_EDGE) return;
    const [cx, cy] = toCad(c[0], c[1]);
    out.closedLoops.push({ kind: "circle", cx, cy, r, hole: false, depth: 0 });
    return;
  }
  if (kind === (inFootprint ? "fp_poly" : "gr_poly")) {
    const ptsNode = child(node, "pts");
    if (!ptsNode) return;
    const pts: P2[] = [];
    for (let i = 1; i < ptsNode.length; i++) {
      const item = ptsNode[i];
      if (!isList(item)) continue;
      if (item[0] === "xy") {
        const p = readXy(item);
        if (p) pts.push(toCad(p[0], p[1]));
      } else if (item[0] === "arc") {
        const s = readXy(child(item, "start"));
        const m = readXy(child(item, "mid"));
        const e = readXy(child(item, "end"));
        if (s && m && e) {
          const sampled = sampleArcPoints({ kind: "arc", start: toCad(s[0], s[1]), mid: toCad(m[0], m[1]), end: toCad(e[0], e[1]) });
          for (const p of sampled) pts.push(p);
        }
      }
    }
    addClosedPolygon(pts, out);
    return;
  }
  if (kind === (inFootprint ? "fp_curve" : "gr_curve")) {
    const ptsNode = child(node, "pts");
    if (!ptsNode) return;
    const ctrl = children(ptsNode, "xy").map(readXy).filter((p): p is P2 => !!p).map(([x, y]) => toCad(x, y));
    if (ctrl.length !== 4) return;
    const [p0, p1, p2, p3] = ctrl as [P2, P2, P2, P2];
    const steps = 16;
    let prev = p0;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const u = 1 - t;
      const cur: P2 = [
        u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
        u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
      ];
      if (dist(prev, cur) >= MIN_EDGE) {
        out.openEdges.push({ kind: "line", start: prev, end: cur });
        prev = cur;
      }
    }
  }
}

function chainOpenEdges(open: KicadEdge[]): KicadLoop[] {
  const used = new Array<boolean>(open.length).fill(false);
  const loops: KicadLoop[] = [];

  for (let startIdx = 0; startIdx < open.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = true;
    const chain: KicadEdge[] = [open[startIdx]!];
    const loopStart = chain[0]!.start;
    let loopEnd = chain[0]!.end;
    let closed = false;

    while (true) {
      if ((chain.length >= 2 || (chain.length === 1 && chain[0]!.kind === "arc")) && dist(loopEnd, loopStart) <= JOIN_TOL) {
        closed = true;
        break;
      }
      let bestIdx = -1;
      let bestDist = JOIN_TOL;
      let bestRev = false;
      for (let j = 0; j < open.length; j++) {
        if (used[j]) continue;
        const e = open[j]!;
        const dStart = dist(loopEnd, e.start);
        if (dStart <= bestDist) {
          bestDist = dStart;
          bestIdx = j;
          bestRev = false;
        }
        const dEnd = dist(loopEnd, e.end);
        if (dEnd <= bestDist) {
          bestDist = dEnd;
          bestIdx = j;
          bestRev = true;
        }
      }
      if (bestIdx < 0) break;
      used[bestIdx] = true;
      const chosen = open[bestIdx]!;
      const oriented: KicadEdge = bestRev
        ? chosen.kind === "arc"
          ? { kind: "arc", start: chosen.end, mid: chosen.mid, end: chosen.start }
          : { kind: "line", start: chosen.end, end: chosen.start }
        : chosen;
      chain.push(oriented);
      loopEnd = oriented.end;
    }

    if (!closed) continue;
    // Weld consecutive vertices so build123d BuildLine closes identically to zero gap.
    const welded: KicadEdge[] = chain.map((e) => ({ ...e }));
    for (let k = 0; k < welded.length; k++) {
      const next = welded[(k + 1) % welded.length]!;
      if (next.kind === "line") welded[(k + 1) % welded.length] = { kind: "line", start: welded[k]!.end, end: next.end };
      else welded[(k + 1) % welded.length] = { kind: "arc", start: welded[k]!.end, mid: next.mid, end: next.end };
    }
    const valid = welded.filter((e) => (e.kind === "arc" ? isValidArc(e.start, e.mid, e.end) : dist(e.start, e.end) >= MIN_EDGE));
    if (valid.length >= 2 || (valid.length === 1 && valid[0]!.kind === "arc")) {
      loops.push({ kind: "path", edges: valid, hole: false, depth: 0 });
    }
  }
  return loops;
}

function loopPolygon(loop: KicadLoop): P2[] {
  if (loop.kind === "circle") {
    return Array.from({ length: 24 }, (_, k) => {
      const a = (2 * Math.PI * k) / 24;
      return [loop.cx + loop.r * Math.cos(a), loop.cy + loop.r * Math.sin(a)];
    });
  }
  const pts: P2[] = [];
  for (const e of loop.edges) {
    if (e.kind === "line") pts.push(e.start);
    else {
      const s = sampleArcPoints(e);
      for (let k = 0; k < s.length - 1; k++) pts.push(s[k]!);
    }
  }
  return pts;
}

function loopArea(loop: KicadLoop): number {
  if (loop.kind === "circle") return Math.PI * loop.r * loop.r;
  const pts = loopPolygon(loop);
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) / 2;
}

function pointInLoop(p: P2, loop: KicadLoop): boolean {
  if (loop.kind === "circle") return Math.hypot(p[0] - loop.cx, p[1] - loop.cy) < loop.r - 1e-6;
  const pts = loopPolygon(loop);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function loopProbe(loop: KicadLoop): P2 {
  if (loop.kind === "circle") return [loop.cx + loop.r * 0.5, loop.cy];
  const pts = loopPolygon(loop);
  if (pts.length < 3) return pts[0] ?? [0, 0];
  let sx = 0;
  let sy = 0;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
  }
  const centroid: P2 = [sx / pts.length, sy / pts.length];
  if (pointInLoop(centroid, loop)) return centroid;
  return pts[0]!;
}

export function circleOfLoop(loop: KicadLoop): { cx: number; cy: number; r: number } | undefined {
  if (loop.kind === "circle") return { cx: loop.cx, cy: loop.cy, r: loop.r };
  if (loop.edges.length < 2 || loop.edges.some((e) => e.kind !== "arc")) return undefined;
  let cx = 0;
  let cy = 0;
  let r = 0;
  let sweep = 0;
  for (let i = 0; i < loop.edges.length; i++) {
    const e = loop.edges[i]!;
    if (e.kind !== "arc") return undefined;
    const arc = arcCircle(e);
    if (!arc) return undefined;
    if (i === 0) {
      cx = arc.cx;
      cy = arc.cy;
      r = arc.r;
    } else if (Math.hypot(arc.cx - cx, arc.cy - cy) > 1e-2 || Math.abs(arc.r - r) > 1e-2) {
      return undefined;
    }
    sweep += arc.d1;
  }
  return Math.abs(Math.abs(sweep) - 2 * Math.PI) < 0.05 ? { cx, cy, r } : undefined;
}

export function loopBounds(loop: KicadLoop): { min: P2; max: P2 } {
  if (loop.kind === "circle") {
    return { min: [loop.cx - loop.r, loop.cy - loop.r], max: [loop.cx + loop.r, loop.cy + loop.r] };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = ([x, y]: P2) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  const tau = 2 * Math.PI;
  for (const e of loop.edges) {
    include(e.start);
    include(e.end);
    if (e.kind === "arc") {
      const arc = arcCircle(e);
      if (arc) {
        const absSweep = Math.abs(arc.d1);
        for (const ang of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
          const raw = arc.d1 >= 0 ? ang - arc.t0 : arc.t0 - ang;
          const delta = ((raw % tau) + tau) % tau;
          if (delta <= absSweep + 1e-9 || delta >= tau - 1e-9) include([arc.cx + arc.r * Math.cos(ang), arc.cy + arc.r * Math.sin(ang)]);
        }
      } else {
        include(e.mid);
      }
    }
  }
  return { min: [minX, minY], max: [maxX, maxY] };
}

/** The board's loops, those drawn closed and those its open edges chain into, largest first, each a hole where an odd number of larger ones hold it; none where none encloses an area. */
export function boardLoops(geometry: RawGeometry): KicadLoop[] {
  const allLoops = [...geometry.closedLoops, ...chainOpenEdges(geometry.openEdges)];
  const withArea = allLoops.map((loop) => ({ loop, area: loopArea(loop) })).filter((x) => x.area > 1e-4);
  withArea.sort((a, b) => b.area - a.area);
  const classified: KicadLoop[] = [];
  for (let i = 0; i < withArea.length; i++) {
    const cur = withArea[i]!.loop;
    const probe = loopProbe(cur);
    let depth = 0;
    for (let j = 0; j < i; j++) {
      if (pointInLoop(probe, classified[j]!)) depth++;
    }
    classified.push({ ...cur, hole: depth % 2 === 1, depth });
  }
  return classified;
}
