import * as THREE from "three";
import type { MeshPayload } from "../../cad/shared";
import { fmt } from "@platform/shared/fmt.ts";

/**
 * Pure-geometry measurement over feature edge chains extracted by the native
 * engine (`engine/cad/viewport.cpp`): classifies picked chains as lines,
 * circles, or arcs and computes point/edge distances.
 */

export type V3 = [number, number, number];

export interface Edge {
  kind: "line" | "circle" | "arc" | "curve";
  /** Ordered points along the chain; a closed chain repeats none. */
  points: V3[];
  closed: boolean;
  length: number;
  /** For circles and circular arcs. */
  center?: V3;
  radius?: number;
  /** Unit direction for lines; plane normal for circles and arcs. */
  dir?: V3;
}

/** The surface a face lies on, where the build knows it exactly (an exact build's). */
type Surface = NonNullable<MeshPayload["groups"][number]["surface"]>;

export type Pick = { kind: "point"; at: V3; surface?: Surface } | { kind: "edge"; edge: Edge; index: number };

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dist = (a: V3, b: V3) => len(sub(a, b));

function classify(points: V3[], closed: boolean): Edge {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += dist(points[i - 1], points[i]);
  if (closed) length += dist(points[points.length - 1], points[0]);
  if (points.length === 2) return { kind: "line", points, closed: false, length, dir: norm(sub(points[1], points[0])) };
  // Collinear polyline: one line.
  const d0 = norm(sub(points[points.length - 1], points[0]));
  if (!closed && points.every((p) => len(cross(sub(p, points[0]), d0)) < 1e-3 * Math.max(1, length))) {
    return { kind: "line", points: [points[0], points[points.length - 1]], closed: false, length, dir: d0 };
  }
  const circle = fitCircle(points);
  if (circle) return { kind: closed ? "circle" : "arc", points, closed, length: closed ? 2 * Math.PI * circle.radius : length, ...circle };
  return { kind: "curve", points, closed, length };
}

/** Least-squares-ish circle through points that lie on one plane, or null. */
function fitCircle(points: V3[]): { center: V3; radius: number; dir: V3 } | null {
  const c0 = mul(points.reduce(add, [0, 0, 0]), 1 / points.length);
  // Plane normal from the two longest spreads.
  let nrm: V3 = [0, 0, 0];
  for (let i = 0; i < points.length; i++) {
    const a = sub(points[i], c0), b = sub(points[(i + 1) % points.length], c0);
    nrm = add(nrm, cross(a, b));
  }
  if (len(nrm) < 1e-9) return null;
  nrm = norm(nrm);
  const span = Math.max(...points.map((p) => len(sub(p, c0))));
  if (points.some((p) => Math.abs(dot(sub(p, c0), nrm)) > 1e-3 * Math.max(1, span))) return null;
  // Circumcenter of three well-spread points, then check the rest.
  const i1 = Math.floor(points.length / 3), i2 = Math.floor((2 * points.length) / 3);
  const a = points[0], b = points[i1], c = points[i2];
  const ab = sub(b, a), ac = sub(c, a);
  const abXac = cross(ab, ac);
  const denom = 2 * dot(abXac, abXac);
  if (denom < 1e-12) return null;
  const toC = mul(add(mul(cross(abXac, ab), dot(ac, ac)), mul(cross(ac, abXac), dot(ab, ab))), 1 / denom);
  const center = add(a, toC);
  const radius = len(toC);
  const tol = 0.01 * radius + 1e-3;
  if (points.some((p) => Math.abs(dist(p, center) - radius) > tol)) return null;
  return { center, radius, dir: nrm };
}

/** Closest points between two segments; the standard clamped solve. */
function segSeg(p1: V3, q1: V3, p2: V3, q2: V3): [V3, V3] {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s = 0, t = 0;
  if (a <= 1e-12 && e <= 1e-12) return [p1, p2];
  if (a <= 1e-12) t = Math.min(1, Math.max(0, f / e));
  else {
    const c = dot(d1, r);
    if (e <= 1e-12) s = Math.min(1, Math.max(0, -c / a));
    else {
      const b = dot(d1, d2), den = a * e - b * b;
      s = den !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); }
      else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }
  return [add(p1, mul(d1, s)), add(p2, mul(d2, t))];
}

function segmentsOf(e: Edge): Array<[V3, V3]> {
  const out: Array<[V3, V3]> = [];
  for (let i = 1; i < e.points.length; i++) out.push([e.points[i - 1], e.points[i]]);
  if (e.closed) out.push([e.points[e.points.length - 1], e.points[0]]);
  return out;
}

function pointToEdge(p: V3, e: Edge): [V3, V3] {
  if (e.kind === "circle" && e.center && e.radius && e.dir) {
    // The true circle, not its chords: drop onto the plane, go radially.
    const rel = sub(p, e.center);
    const off = dot(rel, e.dir);
    const inPlane = sub(rel, mul(e.dir, off));
    const radial = len(inPlane);
    const q = radial < 1e-9 ? add(e.center, mul(e.points[0] ? norm(sub(e.points[0], e.center)) : [1, 0, 0], e.radius)) : add(e.center, mul(inPlane, e.radius / radial));
    return [p, q];
  }
  let best: [V3, V3] = [p, e.points[0]];
  let bd = Infinity;
  for (const [a, b] of segmentsOf(e)) {
    const [, q] = segSeg(p, p, a, b);
    const d = dist(p, q);
    if (d < bd) { bd = d; best = [p, q]; }
  }
  return best;
}

function edgeToEdge(e1: Edge, e2: Edge): [V3, V3] {
  let best: [V3, V3] = [e1.points[0], e2.points[0]];
  let bd = Infinity;
  for (const s1 of segmentsOf(e1)) for (const s2 of segmentsOf(e2)) {
    const [a, b] = segSeg(s1[0], s1[1], s2[0], s2[1]);
    const d = dist(a, b);
    if (d < bd) { bd = d; best = [a, b]; }
  }
  return best;
}

export interface Reading {
  /** One line, the headline number first. */
  title: string;
  /** Further lines. */
  details: string[];
  /** Two points to draw the measured span between, when there is one. */
  span?: [V3, V3];
}

const n1 = (x: number) => fmt(x, Math.abs(x) >= 100 ? 1 : 2);
const xyz = (p: V3) => `(${p.map(n1).join(", ")})`;
const mm = (x: number) => `${n1(x)} mm`;

function describe(e: Edge): string {
  switch (e.kind) {
    case "line": return `edge ${mm(e.length)}`;
    case "circle": return `circle ⌀ ${mm(e.radius! * 2)}`;
    case "arc": return `arc ${mm(e.length)}, r ${n1(e.radius!)}`;
    case "curve": return `curve ${mm(e.length)}`;
  }
}

/** What to show for one or two picks. */
export function reading(picks: Pick[]): Reading | null {
  if (picks.length === 0) return null;
  if (picks.length === 1) {
    const p = picks[0];
    if (p.kind === "point") return p.surface ? onSurface(p.at, p.surface) : { title: `point ${xyz(p.at)}`, details: [] };
    const e = p.edge;
    const details: string[] = [];
    if (e.kind === "line") details.push(`from ${xyz(e.points[0])} to ${xyz(e.points[1])}`, `direction ${xyz(e.dir!)}`);
    if (e.center) details.push(`center ${xyz(e.center)}`, `normal ${xyz(e.dir!)}`);
    if (e.kind === "curve") details.push(`${e.points.length} points${e.closed ? ", closed" : ""}`);
    return { title: describe(e), details, span: e.kind === "line" ? [e.points[0], e.points[1]] : undefined };
  }
  const [a, b] = picks;
  if (a.kind === "point" && b.kind === "point") {
    const d = sub(b.at, a.at);
    return { title: `distance ${mm(dist(a.at, b.at))}`, details: [`Δx ${n1(d[0])} · Δy ${n1(d[1])} · Δz ${n1(d[2])}`, `${xyz(a.at)} → ${xyz(b.at)}`], span: [a.at, b.at] };
  }
  if (a.kind === "edge" && b.kind === "edge") {
    const e1 = a.edge, e2 = b.edge;
    const details: string[] = [describe(e1), describe(e2)];
    if (e1.kind === "line" && e2.kind === "line") {
      const ang = (Math.acos(Math.min(1, Math.abs(dot(e1.dir!, e2.dir!)))) * 180) / Math.PI;
      if (ang < 0.5) {
        // Parallel: the spacing between the lines, not between their nearest ends.
        const [p, q] = pointToEdge(e1.points[0], { ...e2, points: [sub(e2.points[0], mul(e2.dir!, 1e6)), add(e2.points[1], mul(e2.dir!, 1e6))] });
        return { title: `parallel · ${mm(dist(p, q))} apart`, details, span: [p, q] };
      }
      const [p, q] = edgeToEdge(e1, e2);
      return { title: `angle ${n1(ang)}° · gap ${mm(dist(p, q))}`, details, span: [p, q] };
    }
    if (e1.center && e2.center) {
      return { title: `centers ${mm(dist(e1.center, e2.center))} apart`, details, span: [e1.center, e2.center] };
    }
    const [p, q] = edgeToEdge(e1, e2);
    return { title: `gap ${mm(dist(p, q))}`, details, span: [p, q] };
  }
  const pt = (a.kind === "point" ? a : b) as Extract<Pick, { kind: "point" }>;
  const ed = (a.kind === "edge" ? a : b) as Extract<Pick, { kind: "edge" }>;
  const [p, q] = pointToEdge(pt.at, ed.edge);
  const details = [describe(ed.edge)];
  if (ed.edge.center) details.push(`to center ${mm(dist(pt.at, ed.edge.center))}`);
  return { title: `point to edge ${mm(dist(p, q))}`, details, span: [p, q] };
}

/** A point on a face the build knows exactly, read off its surface: a hole's or a boss's diameter, a fillet's radius, a sphere's, a cone's angle, a plane's normal. */
function onSurface(at: V3, s: Surface): Reading {
  const point = `point ${xyz(at)}`;
  switch (s.kind) {
    case "cylinder":
      return { title: `Ø ${mm(2 * s.radius)} · radius ${mm(s.radius)}`, details: [`cylinder, axis ${xyz(s.axis)} through ${xyz(s.at)}`, point] };
    case "torus":
      return { title: `radius ${mm(s.minor)}`, details: [`torus, around a circle of radius ${mm(s.major)}, axis ${xyz(s.axis)} through ${xyz(s.center)}`, point] };
    case "sphere":
      return { title: `Ø ${mm(2 * s.radius)} · radius ${mm(s.radius)}`, details: [`sphere, center ${xyz(s.center)}`, point] };
    case "cone":
      return { title: `cone ${n1(2 * s.angle)}°`, details: [`half-angle ${n1(s.angle)}°, axis ${xyz(s.axis)}, apex ${xyz(s.apex)}`, point] };
    case "plane":
      return { title: point, details: [`plane, normal ${xyz(s.normal)}`] };
    case "other":
      return { title: point, details: [`freeform (${s.of})`] };
  }
}

/**
 * Build Three.js line geometry sharing the mesh's position buffer (so explode
 * moves edges with faces) plus segment-to-chain lookup and lazy edge classification.
 */
export function featureLines(geometry: THREE.BufferGeometry, chains: MeshPayload["edges"]): { lines: THREE.BufferGeometry; segmentEdge: Int32Array; edge: (i: number) => Edge } {
  const lines = new THREE.BufferGeometry();
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  lines.setAttribute("position", pos);
  lines.setIndex(new THREE.BufferAttribute(chains.lines, 1));
  const segmentEdge = new Int32Array(chains.lines.length / 2);
  for (let i = 0; i + 1 < chains.starts.length; i++) segmentEdge.fill(i, chains.starts[i], chains.starts[i + 1]);
  const at = (v: number): V3 => [pos.getX(v), pos.getY(v), pos.getZ(v)];
  const edge = (i: number) => {
    const from = chains.starts[i], to = chains.starts[i + 1];
    const points = [at(chains.lines[from * 2])];
    for (let s = from; s < to; s++) points.push(at(chains.lines[s * 2 + 1]));
    // A closed chain repeats none of its points.
    if (chains.closed[i]) points.pop();
    return classify(points, chains.closed[i] === 1);
  };
  return { lines, segmentEdge, edge };
}
