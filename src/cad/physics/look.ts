import type { Session } from "../../document/session";
import { inBox } from "../jobs";
import { type Held, output, placed } from "../mesh/names";
import type { ParsedMesh } from "../mesh/triangles";
import { type Corner, type Ink, sheetColumns } from "../shapes";
import { sayReading } from "./actions";
import { compilePhysicsScene } from "./compile";
import { eulerDegToQuat } from "./inertia";
import { stepHeadlessTo } from "./nodeRunner";
import type { PhysicsSnapshot } from "./sim";
import type { DeclaredProp, DeclaredTrial, SimDrawCmd, Vec3 } from "./types";

/**
 * Headless physics visual inspection for `look({ physics: ... })`: compiles the
 * scene, advances MuJoCo to `atMs` (optionally running a declared `trial` and
 * applying `sim.js` control `inputs`), poses CAD solids + props, converts
 * `w.draw.*` telemetry to C++ `Ink`, and renders a PNG view sheet.
 */

export interface LookPhysicsOptions {
  trial?: string;
  atMs?: number;
  inputs?: Record<string, number | boolean>;
  views?: string[];
  eye?: { from: Vec3; to: Vec3; up: Vec3 };
  corner?: Corner;
  width?: number;
}

export interface LookPhysicsResult {
  dataUrl: string;
  shows: string;
  snapshot: PhysicsSnapshot;
  summary: string[];
}

const DEFAULT_WIDTH = 360;
const RING_SEGMENTS = 24;

const CSS_HEX: Readonly<Record<string, string>> = {
  red: "#ef4444",
  green: "#22c55e",
  blue: "#3b82f6",
  yellow: "#eab308",
  orange: "#f97316",
  cyan: "#06b6d4",
  aqua: "#06b6d4",
  magenta: "#ec4899",
  purple: "#a855f7",
  violet: "#8b5cf6",
  pink: "#ec4899",
  white: "#f8fafc",
  black: "#0f172a",
  gray: "#94a3b8",
  grey: "#94a3b8",
  lime: "#84cc16",
  teal: "#14b8a6",
  gold: "#f59e0b",
};

/** Normalize `#rgb`, `#rrggbb`, `#rrggbbaa`, or common CSS color names to `#rrggbb` for the C++ renderer (`linear_of`). */
function toHexColor(raw: string | undefined, fallback = "#38bdf8"): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{8}$/.test(s)) return s.slice(0, 7);
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return CSS_HEX[s] ?? fallback;
}

const finiteVec = (v: Vec3): boolean => Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

const mToMm = (v: Vec3): Vec3 => [v[0] * 1000, v[1] * 1000, v[2] * 1000];

function propRestMatrix(p: DeclaredProp): number[] {
  const [w, x, y, z] = eulerDegToQuat(p.eulerDeg);
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), p.pos[0],
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), p.pos[1],
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), p.pos[2],
  ];
}

function transformPoint(m: readonly number[], x: number, y: number, z: number): Vec3 {
  return [
    m[0]! * x + m[1]! * y + m[2]! * z + m[3]!,
    m[4]! * x + m[5]! * y + m[6]! * z + m[7]!,
    m[8]! * x + m[9]! * y + m[10]! * z + m[11]!,
  ];
}

function pushTri(out: number[], a: Vec3, b: Vec3, c: Vec3) {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
}

function boxTriangles(hx: number, hy: number, hz: number): number[] {
  const v: Vec3[] = [
    [-hx, -hy, -hz],
    [hx, -hy, -hz],
    [hx, hy, -hz],
    [-hx, hy, -hz],
    [-hx, -hy, hz],
    [hx, -hy, hz],
    [hx, hy, hz],
    [-hx, hy, hz],
  ];
  const faces: ReadonlyArray<[number, number, number]> = [
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 2, 1], [0, 3, 2], // -Z
    [1, 2, 6], [1, 6, 5], // +X
    [0, 7, 3], [0, 4, 7], // -X
    [3, 7, 6], [3, 6, 2], // +Y
    [0, 5, 4], [0, 1, 5], // -Y
  ];
  const out: number[] = [];
  for (const [i, j, k] of faces) pushTri(out, v[i]!, v[j]!, v[k]!);
  return out;
}

function cylinderTriangles(r: number, hh: number, segs = 24): number[] {
  const out: number[] = [];
  const topC: Vec3 = [0, 0, hh];
  const botC: Vec3 = [0, 0, -hh];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const b0: Vec3 = [r * Math.cos(a0), r * Math.sin(a0), -hh];
    const b1: Vec3 = [r * Math.cos(a1), r * Math.sin(a1), -hh];
    const t0: Vec3 = [r * Math.cos(a0), r * Math.sin(a0), hh];
    const t1: Vec3 = [r * Math.cos(a1), r * Math.sin(a1), hh];
    pushTri(out, b0, b1, t1);
    pushTri(out, b0, t1, t0);
    pushTri(out, topC, t0, t1);
    pushTri(out, botC, b1, b0);
  }
  return out;
}

function revolvedRingsTriangles(rings: ReadonlyArray<{ r: number; z: number }>, lonSegs = 16): number[] {
  const out: number[] = [];
  for (let j = 0; j < rings.length - 1; j++) {
    const lo = rings[j]!;
    const hi = rings[j + 1]!;
    for (let i = 0; i < lonSegs; i++) {
      const a0 = (i / lonSegs) * Math.PI * 2;
      const a1 = ((i + 1) / lonSegs) * Math.PI * 2;
      const [c0, s0] = [Math.cos(a0), Math.sin(a0)];
      const [c1, s1] = [Math.cos(a1), Math.sin(a1)];
      const p00: Vec3 = [lo.r * c0, lo.r * s0, lo.z];
      const p10: Vec3 = [lo.r * c1, lo.r * s1, lo.z];
      const p11: Vec3 = [hi.r * c1, hi.r * s1, hi.z];
      const p01: Vec3 = [hi.r * c0, hi.r * s0, hi.z];
      if (lo.r > 1e-6) pushTri(out, p00, p10, p11);
      if (hi.r > 1e-6) pushTri(out, p00, p11, p01);
    }
  }
  return out;
}

function sphereTriangles(r: number, latSegs = 10, lonSegs = 16): number[] {
  const rings: Array<{ r: number; z: number }> = [];
  for (let j = 0; j <= latSegs; j++) {
    const phi = -Math.PI / 2 + (j / latSegs) * Math.PI;
    rings.push({ r: r * Math.cos(phi), z: r * Math.sin(phi) });
  }
  return revolvedRingsTriangles(rings, lonSegs);
}

function capsuleTriangles(r: number, hh: number, hemiSegs = 5, lonSegs = 16): number[] {
  const rings: Array<{ r: number; z: number }> = [];
  for (let j = 0; j <= hemiSegs; j++) {
    const phi = -Math.PI / 2 + (j / hemiSegs) * (Math.PI / 2);
    rings.push({ r: r * Math.cos(phi), z: -hh + r * Math.sin(phi) });
  }
  for (let j = 0; j <= hemiSegs; j++) {
    const phi = (j / hemiSegs) * (Math.PI / 2);
    rings.push({ r: r * Math.cos(phi), z: hh + r * Math.sin(phi) });
  }
  return revolvedRingsTriangles(rings, lonSegs);
}

/** Build a world-space `ParsedMesh` for a prop (custom CAD mesh or primitive) posed at `matrix`. */
function buildPropParsedMesh(p: DeclaredProp, matrix: readonly number[]): ParsedMesh | null {
  const hex = toHexColor(p.color, "#94a3b8");
  if (p.kind === "mesh" && p.mesh) {
    const vb = new Uint8Array(Buffer.from(p.mesh.vertsB64, "base64"));
    const fb = new Uint8Array(Buffer.from(p.mesh.facesB64, "base64"));
    const verts = new Float32Array(vb.buffer, vb.byteOffset, p.mesh.vertCount * 3);
    const faces = new Uint32Array(fb.buffer, fb.byteOffset, p.mesh.triCount * 3);
    const count = p.mesh.triCount;
    if (count <= 0) return null;
    const tris = new Float32Array(count * 9);
    for (let t = 0; t < count; t++) {
      const i0 = faces[t * 3]! * 3;
      const i1 = faces[t * 3 + 1]! * 3;
      const i2 = faces[t * 3 + 2]! * 3;
      const a = transformPoint(matrix, verts[i0]!, verts[i0 + 1]!, verts[i0 + 2]!);
      const b = transformPoint(matrix, verts[i1]!, verts[i1 + 1]!, verts[i1 + 2]!);
      const c = transformPoint(matrix, verts[i2]!, verts[i2 + 1]!, verts[i2 + 2]!);
      const o = t * 9;
      tris[o] = a[0]; tris[o + 1] = a[1]; tris[o + 2] = a[2];
      tris[o + 3] = b[0]; tris[o + 4] = b[1]; tris[o + 5] = b[2];
      tris[o + 6] = c[0]; tris[o + 7] = c[1]; tris[o + 8] = c[2];
    }
    return { tris, count, colors: new Array<string | null>(count).fill(hex) };
  }

  let local: number[];
  if (p.kind === "box") {
    local = boxTriangles(p.size[0] ?? 10, p.size[1] ?? 10, p.size[2] ?? 10);
  } else if (p.kind === "cylinder") {
    local = cylinderTriangles(p.size[0] ?? 5, p.size[1] ?? 20);
  } else if (p.kind === "capsule") {
    local = capsuleTriangles(p.size[0] ?? 4, p.size[1] ?? 40);
  } else if (p.kind === "sphere") {
    local = sphereTriangles(p.size[0] ?? 8);
  } else {
    return null;
  }
  const count = local.length / 9;
  const tris = new Float32Array(local.length);
  for (let i = 0; i < local.length; i += 3) {
    const pt = transformPoint(matrix, local[i]!, local[i + 1]!, local[i + 2]!);
    tris[i] = pt[0];
    tris[i + 1] = pt[1];
    tris[i + 2] = pt[2];
  }
  return { tris, count, colors: new Array<string | null>(count).fill(hex) };
}

function ringPoints(centerMm: Vec3, normal: Vec3, radiusMm: number, segs = RING_SEGMENTS): Vec3[] {
  const len = Math.hypot(normal[0], normal[1], normal[2]);
  const [nx, ny, nz]: Vec3 = len > 1e-9 ? [normal[0] / len, normal[1] / len, normal[2] / len] : [0, 0, 1];
  const ref: Vec3 = Math.abs(nz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let ux = ny * ref[2] - nz * ref[1];
  let uy = nz * ref[0] - nx * ref[2];
  let uz = nx * ref[1] - ny * ref[0];
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen; uy /= uLen; uz /= uLen;
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;
  const pts: Vec3[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const c = Math.cos(a) * radiusMm;
    const s = Math.sin(a) * radiusMm;
    pts.push([centerMm[0] + ux * c + vx * s, centerMm[1] + uy * c + vy * s, centerMm[2] + uz * c + vz * s]);
  }
  return pts;
}

/** Convert `w.draw.*` overlay commands (SI meters) to C++ `Ink` strokes and labels (world mm). */
function overlayToInk(cmds?: readonly SimDrawCmd[]): Ink {
  const strokes: Ink["strokes"] = [];
  const labels: Ink["labels"] = [];
  if (!cmds?.length) return { strokes, labels };

  for (const cmd of cmds) {
    const color = toHexColor(cmd.color);
    switch (cmd.kind) {
      case "arrow": {
        if (!finiteVec(cmd.fromM) || !finiteVec(cmd.toM)) continue;
        const fromMm = mToMm(cmd.fromM);
        const toMm = mToMm(cmd.toM);
        const dist = Math.hypot(toMm[0] - fromMm[0], toMm[1] - fromMm[1], toMm[2] - fromMm[2]);
        if (!Number.isFinite(dist) || dist < 1e-3) continue;
        strokes.push({ points: [fromMm, toMm], color, arrow: true });
        if (cmd.label?.trim()) {
          labels.push({ at: toMm, text: cmd.label.trim(), color });
        }
        break;
      }
      case "line": {
        const points = cmd.pointsM.filter(finiteVec).map(mToMm);
        if (points.length >= 2) strokes.push({ points, color });
        break;
      }
      case "ring": {
        if (!finiteVec(cmd.centerM) || !Number.isFinite(cmd.radiusMm) || cmd.radiusMm <= 0) continue;
        const normal: Vec3 = finiteVec(cmd.normal) ? cmd.normal : [0, 0, 1];
        strokes.push({ points: ringPoints(mToMm(cmd.centerM), normal, cmd.radiusMm), color, closed: true });
        break;
      }
      case "sphere": {
        if (!finiteVec(cmd.centerM)) continue;
        const centerMm = mToMm(cmd.centerM);
        if (Number.isFinite(cmd.radiusMm) && cmd.radiusMm > 0) {
          strokes.push({ points: ringPoints(centerMm, [0, 0, 1], cmd.radiusMm), color, closed: true });
          strokes.push({ points: ringPoints(centerMm, [0, 1, 0], cmd.radiusMm), color, closed: true });
        } else {
          strokes.push({ points: [centerMm], color });
        }
        break;
      }
      case "label": {
        if (!finiteVec(cmd.posM) || !cmd.text.trim()) continue;
        labels.push({ at: mToMm(cmd.posM), text: cmd.text.trim(), color });
        break;
      }
    }
  }
  return { strokes, labels };
}

function summarizeSnapshot(snapshot: PhysicsSnapshot, trial: DeclaredTrial | undefined): string[] {
  const lines: string[] = [
    `Physics snapshot at t=${snapshot.simTimeS.toFixed(2)} s${trial ? ` (trial "${trial.name}")` : ""}${snapshot.still ? " (at rest)" : ""} · contacts: ${snapshot.contactCount}, peak contact: ${snapshot.peakContactForceN.toFixed(2)} N`,
  ];
  if (snapshot.scriptError) lines.push(`- Script error: ${snapshot.scriptError}`);
  if (snapshot.teleported) lines.push("- Warning: body state was moved directly by script (qpos/qvel mutated), not pure MuJoCo physics.");
  if (snapshot.readings.length > 0) {
    lines.push(`- Readouts: ${snapshot.readings.map((r) => `${r.label} = ${sayReading(r)}`).join(" · ")}`);
  }
  for (const b of snapshot.bodies) {
    lines.push(
      `- Body "${b.label}": pos (${b.posMm.map((v) => v.toFixed(1)).join(", ")}) mm · disp ${b.displacementMm.toFixed(1)} mm · tilt ${b.tiltDeg.toFixed(1)}°`,
    );
  }
  if (snapshot.joints.length > 0) {
    lines.push(
      `- Joints: ${snapshot.joints.map((j) => `${j.label} = ${j.value.toFixed(1)}${j.kind === "slide" ? " mm" : "°"}`).join(" · ")}`,
    );
  }
  if (snapshot.scriptControls?.length) {
    lines.push(
      `- Controls: ${snapshot.scriptControls
        .map((c) => (c.kind === "button" ? `${c.label} (${c.active ? "on" : "off"})` : `${c.label} = ${c.value}${c.unit ? ` ${c.unit}` : ""}`))
        .join(" · ")}`,
    );
  }
  if (snapshot.overlay?.length) {
    const counts = new Map<SimDrawCmd["kind"], number>();
    for (const cmd of snapshot.overlay) counts.set(cmd.kind, (counts.get(cmd.kind) ?? 0) + 1);
    const parts = [...counts.entries()].map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`);
    lines.push(`- Overlay: ${parts.join(", ")}`);
  }
  return lines;
}

/** Compile the session's physics scene, step MuJoCo headlessly to `atMs`, and render a posed PNG sheet with overlay telemetry. */
export async function lookAtPhysics(s: Session, opts: LookPhysicsOptions = {}): Promise<LookPhysicsResult> {
  const scene = await compilePhysicsScene(s);
  let trial: DeclaredTrial | undefined;
  if (opts.trial) {
    const wanted = opts.trial.toLowerCase();
    trial = scene.trials.find((t) => t.name.toLowerCase() === wanted || t.id.toLowerCase() === wanted);
    if (!trial) {
      const names = scene.trials.map((t) => t.name).join(", ");
      throw new Error(`no physics trial named "${opts.trial}"${names ? `; available trials: ${names}` : ""}`);
    }
  }

  const snapshot = await stepHeadlessTo(scene, {
    atMs: opts.atMs ?? 1000,
    ...(trial ? { trial } : {}),
    ...(opts.inputs ? { inputs: opts.inputs } : {}),
  });

  const parts: Array<Held | ParsedMesh> = [];
  for (let i = 0; i < scene.solidCount; i++) {
    const base = output(scene.build, i);
    const move = snapshot.solidMoves[i];
    parts.push(move ? placed(base, move) : base);
  }
  scene.props.forEach((prop, idx) => {
    const m = snapshot.propMatrices[idx] ?? propRestMatrix(prop);
    const propMesh = buildPropParsedMesh(prop, m);
    if (propMesh) parts.push(propMesh);
  });

  // `engine/core/mesh.cpp Reader::mesh_at` recursively evaluates every element of `{ held: "joined", of }` as either a `Held` handle or an inline `ParsedMesh`.
  const posedMesh: Held | ParsedMesh | null =
    parts.length === 0 ? null : parts.length === 1 ? parts[0]! : ({ held: "joined", of: parts } as unknown as Held);

  const ink = overlayToInk(snapshot.overlay);
  const hasInk = ink.strokes.length > 0 || ink.labels.length > 0;
  // Pass `views: []` when `eye` is requested alone so the C++ renderer draws a single "as drawn" view instead of a 9-view sheet.
  const views = opts.eye ? (opts.views ?? []) : (opts.views?.length ? opts.views : ["isometric", "front", "right"]);
  const width = opts.width ?? DEFAULT_WIDTH;
  const [picture] = await inBox("pictures", posedMesh, {
    views,
    width,
    height: Math.round((width * 3) / 4),
    sheet: true,
    ...(opts.corner ? { corner: opts.corner } : {}),
    ...(opts.eye ? { eye: opts.eye } : {}),
    ...(hasInk ? { ink } : {}),
  });
  if (!picture) throw new Error("could not render physics snapshot");

  const renderedViews = picture.view.split("+");
  const layout = renderedViews.length > 1 ? `, tiled ${sheetColumns(renderedViews.length)} across, each named under it` : "";
  const shows = `${renderedViews.join(", ")}${layout}; physics at t=${snapshot.simTimeS.toFixed(2)} s${trial ? ` (${trial.name})` : ""}${hasInk ? " with telemetry overlay" : ""}`;

  return {
    dataUrl: picture.dataUrl,
    shows,
    snapshot,
    summary: summarizeSnapshot(snapshot, trial),
  };
}
