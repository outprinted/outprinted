import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { DRAWING_LIMITS, simplify, type Drawer, type Drawing, type Label, type Stroke, strokeNumbers } from "../../cad/drawings";
import { IDENTITY, moved } from "../../cad/moves";
import type { V3 } from "./measure";

/**
 * The drawings on a part in the viewport's scene (the shapes are
 * ../drawings.ts; Viewport's Draw tool lays them): each stroke a line of
 * its ink and width in pixels from any distance, hidden by the part where
 * it passes behind it but for a faint ghost, so a stroke behind reads as
 * behind; a stroke of one point a dot, as wide whatever the distance and
 * hidden or seen whole; an arrowhead where it has one; a model's dashed,
 * its dots rings, so the person knows who drew what; the new ones a model
 * draws pulsed once as they come. Its labels the viewport places over the
 * canvas each frame, and paints into its pictures (`paintLabels`).
 *
 * And what laying ink needs that draws nothing: the screen points of a
 * stroke smoothed and thinned (`smoothInk`, `fitted`), whether it closes
 * (`closes`), and the part's surface under many screen points at once
 * (`SurfaceUnder`).
 */

/** What a press in Draw mode does, in which ink, at which depth: the Draw panel's choices. */
export interface Pen {
  /** Pen and Arrow lay a stroke, Arrow's ending in a head; Eraser takes out what it crosses; Label pins a few words at a point. */
  tool: "pen" | "arrow" | "eraser" | "label";
  /** #rrggbb. */
  color: string;
  /** Pixels on screen. */
  width: number;
  /** Where a stroke is laid: on a plane facing the eye through what the press touched, or on the part's surface point by point. */
  depth: "plane" | "surface";
}

/** A label as the viewport shows it: whose drawing it is in, which a model's says, and where it is now, moved with the piece it was pinned on (`place`). */
export type ShownLabel = Label & { by: Drawer; now: V3 };

/** What moves with a piece as an assembly is pulled apart or posed: a stroke, or a label at its one point. */
export interface Placed {
  id: string;
  pieces?: string[];
  points: readonly V3[];
}

/** Jitter of the hand under this, in pixels, is dropped from a stroke before it is rounded. */
const SMOOTH_PX = 0.7;
/** Passes of Chaikin's corner cutting a stroke's screen points are rounded with. */
const CHAIKIN_PASSES = 2;
/** A stroke whose ends meet within this, in pixels, and that is a few times longer, is a loop. */
const CLOSE_PX = 12;
/** The most of a stroke a hand runs on past where a loop began, or starts before it, as a share of the stroke. */
const RUN_ON = 0.25;

/** A stroke's screen points with the hand's jitter dropped and its corners rounded; a loop rounded all round. */
export function smoothInk(points: ReadonlyArray<[number, number]>, closed: boolean): Array<[number, number]> {
  let out = simplify(points.map(([x, y]): V3 => [x, y, 0]), SMOOTH_PX).map(([x, y]): [number, number] => [x, y]);
  // A loop's last point on its first draws no segment of its own.
  if (closed && out.length > 3 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 2) out.pop();
  for (let i = 0; i < CHAIKIN_PASSES; i++) out = chaikin(out, closed);
  return out;
}

/** One pass of Chaikin's corner cutting: each segment's quarter points in place of its corners; an open line keeps its ends. */
function chaikin(points: Array<[number, number]>, closed: boolean): Array<[number, number]> {
  const n = points.length;
  if (n < 3) return points;
  const out: Array<[number, number]> = closed ? [] : [points[0]];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const [a, b] = [points[i], points[(i + 1) % n]];
    out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
  }
  if (!closed) out.push(points[n - 1]);
  return out;
}

/**
 * The loop a stroke's screen points close into, or none where it is a line:
 * the whole stroke where its ends meet after it went well round, and where
 * the hand ran on across where it began, the loop between the crossing,
 * without what ran on either side of it.
 */
export function loopOf(points: ReadonlyArray<[number, number]>): Array<[number, number]> | undefined {
  if (points.length < 4) return undefined;
  const along = [0];
  for (let i = 1; i < points.length; i++) along.push(along[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  const length = along[along.length - 1];
  if (length <= 4 * CLOSE_PX) return undefined;
  const [a, b] = [points[0], points[points.length - 1]];
  if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= CLOSE_PX) return [...points];
  // The last segment that crosses the earliest closes the largest loop.
  for (let j = points.length - 2; j > 1 && along[j + 1] >= length * (1 - RUN_ON); j--)
    for (let i = 0; i < j - 1 && along[i] <= length * RUN_ON; i++) {
      const at = crossing(points[i], points[i + 1], points[j], points[j + 1]);
      if (at && along[j] - along[i + 1] > 4 * CLOSE_PX) return [at, ...points.slice(i + 1, j + 1)];
    }
  return undefined;
}

/** Where segments pq and rs cross, if they do. */
function crossing(p: [number, number], q: [number, number], r: [number, number], s: [number, number]): [number, number] | undefined {
  const d = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0]);
  if (d === 0) return undefined;
  const t = ((r[0] - p[0]) * (s[1] - r[1]) - (r[1] - p[1]) * (s[0] - r[0])) / d;
  const u = ((r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])] : undefined;
}

/** A point to a micrometer, as ink and the faces it is on are kept. */
export const micro = (p: V3): V3 => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000, Math.round(p[2] * 1000) / 1000];

/** A stroke's points in 3D as they are kept: those within `tolerance` of the line through their neighbors dropped, more as it takes to keep within DRAWING_LIMITS, each to a micrometer. */
export function fitted(points: readonly V3[], tolerance: number): V3[] {
  let out = simplify(points, tolerance);
  for (let t = tolerance * 2; out.length > DRAWING_LIMITS.points; t *= 2) out = simplify(points, t);
  return out.map(micro);
}

/** Side of a bin of the screen the part's triangles are sorted into, in pixels. */
const BIN_PX = 16;

/**
 * Where the part's surface lies under points of the screen, many at once,
 * as the camera sees it now: its triangles sorted once by where they fall
 * on the screen, so each point tries only those under it rather than
 * every triangle of the part, as a raycast each would. Both sides of a
 * face are met, as the part is drawn; what `kept` refuses (what the section
 * cuts away) is not.
 */
export class SurfaceUnder {
  private bins = new Map<number, number[]>();
  private columns: number;
  private ray = new THREE.Raycaster();
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private c = new THREE.Vector3();

  private geometry: THREE.BufferGeometry;
  private camera: THREE.Camera;
  private size: [number, number];
  private kept: (p: THREE.Vector3) => boolean;

  constructor(
    geometry: THREE.BufferGeometry,
    camera: THREE.Camera,
    size: [number, number],
    kept: (p: THREE.Vector3) => boolean,
  ) {
    this.geometry = geometry;
    this.camera = camera;
    this.size = size;
    this.kept = kept;
    this.columns = Math.ceil(size[0] / BIN_PX) + 1;
    const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
    const index = geometry.getIndex()!;
    const [w, h] = size;
    const eye = camera.matrixWorldInverse;
    const v = new THREE.Vector3();
    const xs = [0, 0, 0], ys = [0, 0, 0];
    for (let t = 0, n = index.count / 3; t < n; t++) {
      let behind = false;
      for (let k = 0; k < 3; k++) {
        const i = index.getX(t * 3 + k);
        v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
        // A corner behind the camera projects nowhere useful: the triangle is passed by, as the camera is seldom inside the part.
        if (v.clone().applyMatrix4(eye).z >= 0) behind = true;
        v.project(camera);
        xs[k] = ((v.x + 1) / 2) * w;
        ys[k] = ((1 - v.y) / 2) * h;
      }
      if (behind) continue;
      const x0 = Math.max(0, Math.floor(Math.min(...xs) / BIN_PX)), x1 = Math.min(this.columns - 1, Math.floor(Math.max(...xs) / BIN_PX));
      const y0 = Math.max(0, Math.floor(Math.min(...ys) / BIN_PX)), y1 = Math.min(Math.ceil(h / BIN_PX), Math.floor(Math.max(...ys) / BIN_PX));
      for (let by = y0; by <= y1; by++)
        for (let bx = x0; bx <= x1; bx++) {
          const key = by * this.columns + bx;
          const bin = this.bins.get(key);
          if (bin) bin.push(t);
          else this.bins.set(key, [t]);
        }
    }
  }

  /** The nearest point of the surface under (x, y), in the canvas's pixels, with the triangle there and its normal, turned to the camera. */
  at(x: number, y: number): { point: THREE.Vector3; normal: THREE.Vector3; triangle: number } | null {
    const bin = this.bins.get(Math.floor(y / BIN_PX) * this.columns + Math.floor(x / BIN_PX));
    if (!bin) return null;
    this.ray.setFromCamera(new THREE.Vector2((x / this.size[0]) * 2 - 1, -(y / this.size[1]) * 2 + 1), this.camera);
    const pos = this.geometry.getAttribute("position") as THREE.BufferAttribute;
    const index = this.geometry.getIndex()!;
    const hit = new THREE.Vector3();
    let best: { point: THREE.Vector3; triangle: number; distance: number } | null = null;
    for (const t of bin) {
      for (const [k, v] of [this.a, this.b, this.c].entries()) {
        const i = index.getX(t * 3 + k);
        v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      }
      if (!this.ray.ray.intersectTriangle(this.a, this.b, this.c, false, hit)) continue;
      const distance = hit.distanceTo(this.ray.ray.origin);
      if ((best && distance >= best.distance) || !this.kept(hit)) continue;
      best = { point: hit.clone(), triangle: t, distance };
    }
    if (!best) return null;
    for (const [k, v] of [this.a, this.b, this.c].entries()) {
      const i = index.getX(best.triangle * 3 + k);
      v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
    }
    const normal = new THREE.Triangle(this.a, this.b, this.c).getNormal(new THREE.Vector3());
    if (normal.dot(this.ray.ray.direction) > 0) normal.negate();
    return { point: best.point, normal, triangle: best.triangle };
  }
}

/** How long a model's new ink pulses as it comes, ms. */
const PULSE_MS = 1600;
/** An arrowhead's length, in pixels: this many times its stroke's width, and never less than ARROW_LEAST. */
const ARROW_PER_WIDTH = 3.2;
const ARROW_LEAST = 11;
/** What a stroke behind the part shows of itself. */
const GHOST_OPACITY = 0.25;
/** A model's ink is dashed: dashes and gaps this share of the part's size. */
const DASH = 0.03;
const GAP = 0.018;

/** An arrowhead: a cone whose tip is at its origin, pointing up its Y, one unit long; scaled to pixels each frame. */
const ARROW_GEOMETRY = new THREE.ConeGeometry(0.36, 1, 18).translate(0, -0.5, 0);
const UP = new THREE.Vector3(0, 1, 0);
/** A dot is this many times its stroke's width across, in pixels, and never less than DOT_LEAST. */
const DOT_PER_WIDTH = 2.5;
const DOT_LEAST = 10;
/** A model's dot is a ring: what share of its width across is left open. */
const RING_HOLE = 0.5;

/** How wide a dot of a stroke this wide is on the screen, in pixels. */
const dotPx = (width: number) => Math.max(DOT_LEAST, width * DOT_PER_WIDTH);

/** A dot: a point of the screen as wide as `size` in the canvas's own pixels, round, of one color; a ring where `hole` is more than 0. Hidden or seen by the depth of its middle alone, so a dot on a face is never cut by it. */
const DOT_VERTEX = `uniform float size;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = size;
}`;
const DOT_FRAGMENT = `uniform vec3 color;
uniform float opacity;
uniform float hole;
uniform float size;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  // A pixel's width of the edge, inside and out, shaded off.
  float edge = 2.0 / size;
  float a = clamp((1.0 - r) / edge, 0.0, 1.0) * (hole > 0.0 ? clamp((r - hole) / edge, 0.0, 1.0) : 1.0);
  if (a <= 0.0) discard;
  gl_FragColor = vec4(color, opacity * a);
  #include <colorspace_fragment>
}`;

/** A stroke in the scene: its object, moved as a whole with the piece it is on, holding its line (or dot), ghost and head. */
interface Drawn {
  stroke: Stroke;
  by: Drawer;
  /** What it was made of, which a stroke shown again as it was keeps it by. */
  key: string;
  object: THREE.Group;
  /** What its line or dot is drawn of, which its ghost and a pulse share. */
  geometry: THREE.BufferGeometry;
  head: THREE.Mesh | null;
  /** How it is moved now from where it is kept, with its piece (`place`); none where it is drawn where it was kept. */
  move: readonly number[] | null;
}

/** What a stroke is drawn from: a stroke of the same id drawn again otherwise is made anew. */
function keyOf(s: Stroke, by: Drawer): string {
  let sum = 0;
  s.points.forEach((p, i) => (sum += (p[0] * 3 + p[1] * 5 + p[2] * 7) * (i + 1)));
  return `${by}|${s.color}|${s.width}|${!!s.closed}|${!!s.arrow}|${s.points.length}|${sum}`;
}

/** The drawings in the scene, and where each of their strokes is on the screen. */
export class InkLayer {
  readonly group = new THREE.Group();
  /** The strokes drawn, by id. */
  readonly strokes = new Map<string, Drawn>();
  /** The labels shown, oldest first. */
  labels: ShownLabel[] = [];
  /** The numbers the person's strokes shown go by (drawings.ts `strokeNumbers`), by id. */
  numbers: ReadonlyMap<string, number> = new Map();
  private materials = new Map<string, LineMaterial>();
  private dots = new Map<string, THREE.ShaderMaterial>();
  private heads = new Map<string, THREE.MeshBasicMaterial>();
  private resolution = new THREE.Vector2(1, 1);
  private pulses: Array<{ drawn: Drawn; halo: Line2 | THREE.Points; from: number }> = [];
  /** The ids of every stroke and label shown since the first drawings: one shown again, hidden a while, is not new; none of the first is. */
  private known: Set<string> | null = null;
  private scale = 100;
  /** Each stroke's points on the screen as last projected, and the camera and canvas they were projected for. */
  private projected: { key: string; screens: Map<string, Float32Array> } | null = null;

  constructor() {
    this.group.renderOrder = 8;
  }

  /**
   * Show these drawings and no others; `scale`, the part's size, sets a
   * model's dashes. A stroke shown again as it was is kept as it is. A
   * model's ink never shown here before (and none of the first drawings
   * shown, there as the page opens) is pulsed, and the ids of its new
   * labels answered, for the viewport to pulse them.
   */
  show(drawings: readonly Drawing[], scale: number, now: number): string[] {
    this.scale = scale;
    for (const [key, m] of this.materials) if (key.includes("|dashed")) Object.assign(m, { dashSize: scale * DASH, gapSize: scale * GAP });
    const seen = new Set<string>();
    const newLabels: string[] = [];
    const known = this.known;
    const fresh = (id: string, by: Drawer) => !!known && !known.has(id) && by === "agent";
    this.labels = [];
    for (const d of drawings) {
      for (const stroke of d.strokes) {
        seen.add(stroke.id);
        const key = keyOf(stroke, d.by);
        const was = this.strokes.get(stroke.id);
        if (was?.key === key) {
          was.stroke = stroke;
          continue;
        }
        if (was) this.drop(was);
        const drawn = this.make(stroke, d.by, key);
        this.strokes.set(stroke.id, drawn);
        if (fresh(stroke.id, d.by)) this.pulse(drawn, now);
      }
      for (const label of d.labels) {
        this.labels.push({ ...label, by: d.by, now: label.at });
        if (fresh(label.id, d.by)) newLabels.push(label.id);
      }
    }
    for (const [id, drawn] of this.strokes) if (!seen.has(id)) this.drop(drawn);
    this.numbers = strokeNumbers(drawings);
    this.known ??= new Set();
    for (const id of [...seen, ...this.labels.map((l) => l.id)]) this.known.add(id);
    this.projected = null;
    return newLabels;
  }

  /** The canvas's size, in CSS pixels, which a width in pixels is of. */
  resize(width: number, height: number) {
    this.resolution.set(width, height);
    for (const m of this.materials.values()) m.resolution.copy(this.resolution);
    for (const p of this.pulses) if (p.halo.material instanceof LineMaterial) p.halo.material.resolution.copy(this.resolution);
    this.projected = null;
  }

  /** Move each stroke and label as the piece it is on is moved now (Viewport `inkMove`): its whole move, a 3×4 matrix (moves.ts), or none where it stays where it was drawn. */
  place(move: (item: Placed) => readonly number[] | null) {
    const m = new THREE.Matrix4();
    for (const d of this.strokes.values()) {
      d.move = move(d.stroke);
      const M = d.move ?? IDENTITY;
      m.set(M[0], M[1], M[2], M[3], M[4], M[5], M[6], M[7], M[8], M[9], M[10], M[11], 0, 0, 0, 1).decompose(d.object.position, d.object.quaternion, d.object.scale);
      // Where it is found on the screen before the next frame draws it there.
      d.object.updateMatrix();
    }
    for (const l of this.labels) {
      const lm = move({ id: l.id, pieces: l.pieces, points: [l.at] });
      l.now = lm ? moved(lm, l.at) : l.at;
    }
    this.projected = null;
  }

  /**
   * Where each of the person's strokes shown has its number (`numbers`), as
   * `camera` sees it now: over the point of it highest on the screen, in
   * normalized device coordinates (z past 1 behind the camera), with its
   * ink. None for a stroke hidden for the eraser, or wholly behind the
   * camera.
   */
  numberTags(camera: THREE.Camera): Array<{ at: THREE.Vector3; text: string; color: string }> {
    const tags: Array<{ at: THREE.Vector3; text: string; color: string }> = [];
    const v = new THREE.Vector3();
    for (const [id, n] of this.numbers) {
      const d = this.strokes.get(id);
      if (!d?.object.visible) continue;
      let top: THREE.Vector3 | null = null;
      for (const p of d.stroke.points) {
        v.set(...p).applyMatrix4(d.object.matrix).project(camera);
        if (v.z <= 1 && (!top || v.y > top.y)) top = v.clone();
      }
      if (top) tags.push({ at: top, text: String(n), color: d.stroke.color });
    }
    return tags;
  }

  /** Whether any stroke or label shown is on a piece of an assembly, which it moves with. */
  get onPieces(): boolean {
    return [...this.strokes.values()].some((d) => d.stroke.pieces?.length) || this.labels.some((l) => l.pieces?.length);
  }

  /** Hide these strokes for now, or none: what the eraser has crossed, before it lets go. */
  preview(gone: ReadonlySet<string>) {
    for (const [id, d] of this.strokes) d.object.visible = !gone.has(id);
  }

  /** Each frame: the arrowheads kept their size in pixels (`perPixel`: world units a pixel spans at a point), and the pulses on; whether any pulse goes on, which asks for the next frame. */
  frame(perPixel: (at: THREE.Vector3) => number, now: number): boolean {
    const at = new THREE.Vector3();
    for (const d of this.strokes.values()) {
      if (!d.head) continue;
      d.head.getWorldPosition(at);
      d.head.scale.setScalar(Math.max(ARROW_LEAST, d.stroke.width * ARROW_PER_WIDTH) * perPixel(at));
    }
    this.pulses = this.pulses.filter((p) => {
      const t = (now - p.from) / PULSE_MS;
      const m = p.halo.material as LineMaterial | THREE.ShaderMaterial;
      if (t >= 1 || !this.strokes.has(p.drawn.stroke.id)) {
        p.drawn.object.remove(p.halo);
        m.dispose();
        return false;
      }
      // Twice out and back, fading.
      const wave = Math.abs(Math.sin(t * Math.PI * 2));
      if (m instanceof LineMaterial) {
        m.linewidth = p.drawn.stroke.width + 4 + 10 * wave;
        m.opacity = 0.55 * (1 - t);
      } else {
        m.userData.px = dotPx(p.drawn.stroke.width) + 4 + 20 * wave;
        m.uniforms.opacity.value = 0.55 * (1 - t);
      }
      return true;
    });
    return this.pulses.length > 0;
  }

  /**
   * The stroke nearest a point of the screen within `within` pixels of its
   * line, the point on it there and how far that is from the camera; none
   * where no shown stroke passes so near. `size` is the canvas's, in
   * pixels, and (x, y) in them.
   */
  nearest(camera: THREE.Camera, size: [number, number], x: number, y: number, within: number): { id: string; at: THREE.Vector3; distance: number } | null {
    let best: { id: string; at: THREE.Vector3; d: number } | null = null;
    this.eachSegment(camera, size, (id, d, a, b, sa, sb) => {
      const u = along(sa, sb, x, y);
      const dist = Math.hypot(x - (sa[0] + u * (sb[0] - sa[0])), y - (sa[1] + u * (sb[1] - sa[1])));
      if (dist > within || (best && dist >= best.d)) return;
      best = { id, d: dist, at: new THREE.Vector3().lerpVectors(a, b, u).applyMatrix4(d.object.matrix) };
    });
    const found = best as { id: string; at: THREE.Vector3; d: number } | null;
    return found ? { id: found.id, at: found.at, distance: found.at.distanceTo(camera.getWorldPosition(new THREE.Vector3())) } : null;
  }

  /** The shown strokes whose line passes within `within` pixels of (x, y), more the half of their own width; a dot's, of its own. */
  touched(camera: THREE.Camera, size: [number, number], x: number, y: number, within: number): string[] {
    const hit = new Set<string>();
    this.eachSegment(camera, size, (id, d, _a, _b, sa, sb) => {
      if (hit.has(id)) return;
      const u = along(sa, sb, x, y);
      const reach = (d.stroke.points.length === 1 ? dotPx(d.stroke.width) : d.stroke.width) / 2;
      if (Math.hypot(x - (sa[0] + u * (sb[0] - sa[0])), y - (sa[1] + u * (sb[1] - sa[1]))) <= within + reach) hit.add(id);
    });
    return [...hit];
  }

  /** Let go of everything it made: the strokes' buffers and the materials. */
  dispose() {
    for (const d of [...this.strokes.values()]) this.drop(d);
    for (const m of [...this.materials.values(), ...this.dots.values(), ...this.heads.values()]) m.dispose();
    this.materials.clear();
    this.dots.clear();
    this.heads.clear();
  }

  /** Each segment of each shown stroke, its ends in the world as kept and on the screen as the camera sees them now (where it is moved, by its object's offset), a dot a segment of no length; a segment with an end behind the camera is passed by. */
  private eachSegment(camera: THREE.Camera, size: [number, number], visit: (id: string, d: Drawn, a: THREE.Vector3, b: THREE.Vector3, sa: [number, number], sb: [number, number]) => void) {
    camera.updateMatrixWorld();
    const key = [...camera.matrixWorldInverse.elements, ...camera.projectionMatrix.elements, ...size].join();
    if (this.projected?.key !== key) this.projected = { key, screens: new Map() };
    const screens = this.projected.screens;
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    for (const [id, d] of this.strokes) {
      if (!d.object.visible) continue;
      const pts = d.stroke.points;
      let screen = screens.get(id);
      if (!screen) {
        screen = new Float32Array(pts.length * 3);
        const v = new THREE.Vector3();
        pts.forEach((p, i) => {
          v.set(...p).applyMatrix4(d.object.matrix).project(camera);
          screen!.set([((v.x + 1) / 2) * size[0], ((1 - v.y) / 2) * size[1], v.z], i * 3);
        });
        screens.set(id, screen);
      }
      const n = pts.length;
      for (let i = 0; i < (d.stroke.closed || n === 1 ? n : n - 1); i++) {
        const j = (i + 1) % n;
        if (screen[i * 3 + 2] > 1 || screen[j * 3 + 2] > 1) continue;
        a.set(...pts[i]);
        b.set(...pts[j]);
        visit(id, d, a, b, [screen[i * 3], screen[i * 3 + 1]], [screen[j * 3], screen[j * 3 + 1]]);
      }
    }
  }

  /** A stroke's object: its line and, seen through the part where the part hides it, its ghost, both on one geometry; an arrowhead where it has one; a dot and its ghost, for a stroke of one point. */
  private make(stroke: Stroke, by: Drawer, key: string): Drawn {
    const object = new THREE.Group();
    if (stroke.points.length === 1) {
      const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(stroke.points[0], 3));
      for (const ghost of [false, true]) {
        const dot = this.dotted(geometry, this.dot(stroke.color, dotPx(stroke.width), by === "agent", ghost));
        dot.renderOrder = ghost ? 10 : 9;
        object.add(dot);
      }
      this.group.add(object);
      return { stroke, by, key, object, geometry, head: null, move: null };
    }
    const points = stroke.closed ? [...stroke.points, stroke.points[0]] : stroke.points;
    const geometry = new LineGeometry();
    geometry.setPositions(points.flat());
    const dashed = by === "agent";
    const line = new Line2(geometry, this.material(stroke.color, stroke.width, dashed, false));
    const ghost = new Line2(geometry, this.material(stroke.color, stroke.width, dashed, true));
    if (dashed) {
      line.computeLineDistances();
      ghost.computeLineDistances();
    }
    line.renderOrder = 9;
    ghost.renderOrder = 10;
    object.add(line, ghost);
    let head: THREE.Mesh | null = null;
    const n = stroke.points.length;
    if (stroke.arrow && n > 1) {
      const tip = new THREE.Vector3(...stroke.points[n - 1]);
      // The direction it comes in from: back along the stroke a little way, past points bunched at its end.
      let from = new THREE.Vector3(...stroke.points[n - 2]);
      for (let i = n - 2; i >= 0 && from.distanceTo(tip) < this.scale * 0.01; i--) from = new THREE.Vector3(...stroke.points[i]);
      head = new THREE.Mesh(ARROW_GEOMETRY, this.head(stroke.color));
      head.position.copy(tip);
      head.quaternion.setFromUnitVectors(UP, tip.clone().sub(from).normalize());
      head.renderOrder = 9;
      object.add(head);
    }
    this.group.add(object);
    return { stroke, by, key, object, geometry, head, move: null };
  }

  private drop(d: Drawn) {
    this.group.remove(d.object);
    d.geometry.dispose();
    this.strokes.delete(d.stroke.id);
  }

  /** A model's new stroke, made to pulse: a halo round it that swells and fades. */
  private pulse(d: Drawn, now: number) {
    let halo: Line2 | THREE.Points;
    if (d.stroke.points.length === 1) {
      halo = this.dotted(d.geometry, dotMaterial(d.stroke.color, dotPx(d.stroke.width) + 4, 0, { opacity: 0.5, depthTest: false }));
    } else {
      const m = new LineMaterial({ color: d.stroke.color, linewidth: d.stroke.width + 8, worldUnits: false, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, toneMapped: false });
      m.resolution.copy(this.resolution);
      halo = new Line2(d.geometry as LineGeometry, m);
    }
    halo.renderOrder = 7;
    d.object.add(halo);
    this.pulses.push({ drawn: d, halo, from: now });
  }

  /** A dot of `geometry`'s one point, as wide on the screen as its material says (`userData.px`), whatever the canvas's pixels are to the page's. */
  private dotted(geometry: THREE.BufferGeometry, material: THREE.ShaderMaterial): THREE.Points {
    const dot = new THREE.Points(geometry, material);
    dot.onBeforeRender = (renderer) => {
      material.uniforms.size.value = material.userData.px * renderer.getPixelRatio();
    };
    return dot;
  }

  /** A dot's material, one for each ink, width and kind, as a line's (`material`): a model's a ring. */
  private dot(color: string, px: number, ring: boolean, ghost: boolean): THREE.ShaderMaterial {
    const key = `${color}|${px}${ring ? "|ring" : ""}${ghost ? "|ghost" : ""}`;
    let m = this.dots.get(key);
    if (!m) {
      m = dotMaterial(color, px, ring ? RING_HOLE : 0, ghost ? { opacity: GHOST_OPACITY, depthFunc: THREE.GreaterDepth } : {});
      this.dots.set(key, m);
    }
    return m;
  }

  /**
   * A line's material, one for each ink, width and kind: the line, drawn
   * where nothing of the part is in front of it; or its ghost, drawn only
   * where something is (`GreaterDepth`), faintly. Never tone-mapped, as the
   * tools' colors are not.
   */
  private material(color: string, width: number, dashed: boolean, ghost: boolean): LineMaterial {
    const key = `${color}|${width}${dashed ? "|dashed" : ""}${ghost ? "|ghost" : ""}`;
    let m = this.materials.get(key);
    if (!m) {
      m = new LineMaterial({
        color,
        linewidth: width,
        worldUnits: false,
        toneMapped: false,
        ...(dashed ? { dashed: true, dashSize: this.scale * DASH, gapSize: this.scale * GAP } : {}),
        ...(ghost ? { transparent: true, opacity: GHOST_OPACITY, depthFunc: THREE.GreaterDepth, depthWrite: false } : {}),
      });
      m.resolution.copy(this.resolution);
      this.materials.set(key, m);
    }
    return m;
  }

  private head(color: string): THREE.MeshBasicMaterial {
    let m = this.heads.get(color);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ color, toneMapped: false });
      this.heads.set(color, m);
    }
    return m;
  }
}

/** A dot's material: its ink, `px` pixels across, open in the middle by `hole` of that; faint, or drawn over everything, as `o` says. Never tone-mapped, as the lines are not. */
function dotMaterial(color: string, px: number, hole: number, o: { opacity?: number; depthTest?: boolean; depthFunc?: THREE.DepthModes }): THREE.ShaderMaterial {
  const opacity = o.opacity ?? 1;
  const m = new THREE.ShaderMaterial({
    uniforms: { size: { value: px }, color: { value: new THREE.Color(color) }, opacity: { value: opacity }, hole: { value: hole } },
    vertexShader: DOT_VERTEX,
    fragmentShader: DOT_FRAGMENT,
    // Its edge is shaded off.
    transparent: true,
    depthTest: o.depthTest ?? true,
    depthFunc: o.depthFunc ?? THREE.LessEqualDepth,
    depthWrite: opacity >= 1,
    toneMapped: false,
  });
  m.userData.px = px;
  return m;
}

/** How far along a–b the point nearest (x, y) is, 0 to 1. */
function along(a: [number, number], b: [number, number], x: number, y: number): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  return len2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2)) : 0;
}

/** The ink words are written in on a label of this color: dark on a light one, white on a dark one. */
export function onInk(color: string): string {
  const c = new THREE.Color(color);
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b > 0.42 ? "#0b0c0e" : "#ffffff";
}

/**
 * Labels painted into a picture of the scene as the page draws them over
 * the canvas: a dot at each label's point and its words in a pill of its
 * ink beside it, a model's marked with ✦; seen through `camera`, on a
 * canvas `scale` times the page's pixels. A label behind the camera is
 * not painted.
 */
export function paintLabels(ctx: CanvasRenderingContext2D, labels: readonly ShownLabel[], camera: THREE.Camera, scale: number) {
  const { width, height } = ctx.canvas;
  ctx.save();
  ctx.font = `600 ${12 * scale}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (const l of labels) {
    const v = new THREE.Vector3(...l.now).project(camera);
    if (v.z > 1) continue;
    const x = ((v.x + 1) / 2) * width, y = ((1 - v.y) / 2) * height;
    const text = l.by === "agent" ? `✦ ${l.text}` : l.text;
    const [h, pad] = [20 * scale, 8 * scale];
    const w = ctx.measureText(text).width + pad * 2;
    const [left, top] = [x + 7 * scale, y - 7 * scale - h];
    ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
    ctx.beginPath();
    ctx.roundRect(left, top + 1.5 * scale, w, h, h / 2);
    ctx.fill();
    ctx.fillStyle = l.color;
    ctx.beginPath();
    ctx.roundRect(left, top, w, h, h / 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 3.5 * scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
    ctx.lineWidth = 1.5 * scale;
    ctx.stroke();
    ctx.fillStyle = onInk(l.color);
    ctx.fillText(text, left + pad, top + h / 2 + 0.5 * scale);
  }
  ctx.restore();
}
