import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

/**
 * The shapes the things in a place are made of, Z up and in mm, and the kit
 * they are put together in: everything painted alike becomes one mesh, so a
 * desk full of things is a few draws.
 */

/** How a shape is finished. Shapes finished alike but for their `color` are drawn together. */
export interface Paint {
  color?: string;
  rough?: number;
  metal?: number;
  /** A picture on it, over the shape's own mapping. */
  map?: THREE.Texture;
  relief?: { map: THREE.Texture; by: number };
  /** Seen through, as glass is: how much of it shows, face on; its edges show more. */
  glass?: number;
  /** It gives off its own light, this many times its color: a shade, a screen. */
  glow?: number;
  /** What it gives off is a view all the way round, twice as wide as high, as far off as the horizon: what is seen in it is where it is looked through, as out of a window. */
  view?: THREE.Texture;
  /** Drawn from both sides: leaves, sheets. */
  thin?: boolean;
  /** A lacquer over it. */
  coat?: number;
  /** It throws no shadow: what is far, or lies flat. */
  still?: boolean;
}

type At = { x?: number; y?: number; z?: number; /** Turned about Z, degrees. */ turn?: number; /** Tipped about X, then Y, before it is turned, degrees. */ tip?: number; roll?: number; scale?: number };

const DEG = Math.PI / 180;
const matrixOf = ({ x = 0, y = 0, z = 0, turn = 0, tip = 0, roll = 0, scale = 1 }: At) =>
  new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(tip * DEG, roll * DEG, turn * DEG, "ZYX")), new THREE.Vector3(scale, scale, scale));

/** Edges show more than what is seen face on: a glass is drawn by its outline. */
const showEdges = (shader: THREE.WebGLProgramParametersWithUniforms) => {
  shader.fragmentShader = shader.fragmentShader.replace(
    "#include <opaque_fragment>",
    "float rim = pow(1.0 - saturate(abs(dot(geometryNormal, geometryViewDir))), 2.2);\ndiffuseColor.a = clamp(diffuseColor.a + rim * 0.62 + max(max(outgoingLight.r, outgoingLight.g), outgoingLight.b) * 0.06, 0.0, 0.92);\n#include <opaque_fragment>",
  );
};

/** Looked up by the way a point is seen in, in the place's own frame, its middle straight ahead of who looks. */
const fromAfar = (shader: THREE.WebGLProgramParametersWithUniforms) => {
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", "varying vec3 vWay;\nvoid main() {")
    .replace("#include <project_vertex>", "#include <project_vertex>\nvWay = transpose(mat3(modelMatrix)) * ((modelMatrix * vec4(transformed, 1.0)).xyz - cameraPosition);");
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", "varying vec3 vWay;\nvoid main() {")
    .replace("#include <map_fragment>", "vec3 way = normalize(vWay);\ndiffuseColor *= texture2D(map, vec2(atan(way.x, way.y) * 0.15915494 + 0.5, asin(way.z) * 0.31830989 + 0.5));");
};

function materialOf({ rough = 0.6, metal = 0, map, relief, glass, glow, view, thin, coat }: Paint): THREE.Material {
  const side = thin || glass !== undefined ? THREE.DoubleSide : THREE.FrontSide;
  if (glow !== undefined) {
    const lit = new THREE.MeshBasicMaterial({ vertexColors: true, map: view ?? map ?? null, side });
    lit.color.setScalar(glow);
    if (view) {
      lit.onBeforeCompile = fromAfar;
      lit.customProgramCacheKey = () => "place-view";
    }
    return lit;
  }
  const shared = { vertexColors: true, roughness: rough, metalness: metal, map: map ?? null, side, ...(relief ? { bumpMap: relief.map, bumpScale: relief.by } : {}) };
  // Both sides of everything stop the light: a lamp's shade and a leaf have no back to do it.
  const made = coat ? new THREE.MeshPhysicalMaterial({ ...shared, clearcoat: coat, clearcoatRoughness: 0.18 }) : new THREE.MeshStandardMaterial(shared);
  made.shadowSide = THREE.DoubleSide;
  if (glass !== undefined) {
    Object.assign(made, { transparent: true, opacity: glass, depthWrite: false });
    made.onBeforeCompile = showEdges;
    made.customProgramCacheKey = () => "place-glass";
  }
  return made;
}

/** One soft shadow where a thing meets the surface it stands on, mm: `w` by `d`, its corners rounded by `r`, fading out over `fade`. */
interface Rest {
  matrix: THREE.Matrix4;
  w: number;
  d: number;
  r: number;
  fade: number;
  dark: number;
}

export class Kit {
  private readonly made = new Map<string, { paint: Paint; shapes: THREE.BufferGeometry[] }>();
  private readonly rests: Rest[] = [];
  private frame = new THREE.Matrix4();

  /** Put things together in a frame of their own, moved and turned by `at`. */
  at(at: At, draw: (kit: Kit) => void): this {
    const was = this.frame;
    this.frame = was.clone().multiply(matrixOf(at));
    draw(this);
    this.frame = was;
    return this;
  }

  add(shape: THREE.BufferGeometry, paint: Paint, at?: At): this {
    if (at) shape.applyMatrix4(matrixOf(at));
    shape.applyMatrix4(this.frame);
    const count = shape.getAttribute("position").count;
    const own = shape.getAttribute("color") as THREE.BufferAttribute | undefined;
    const tint = new THREE.Color(paint.color ?? "#ffffff").toArray();
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) colors[i * 3 + c] = tint[c]! * (own ? own.getComponent(i, c) : 1);
    shape.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    if (!shape.getIndex()) shape.setIndex(Array.from({ length: count }, (_, i) => i));
    for (const name of Object.keys(shape.attributes)) if (!["position", "normal", "uv", "color"].includes(name)) shape.deleteAttribute(name);
    shape.clearGroups();
    const { color: _, map, view, relief, ...plain } = paint;
    const key = JSON.stringify([plain, map?.uuid, view?.uuid, relief?.map.uuid, relief?.by]);
    const mine = this.made.get(key) ?? { paint, shapes: [] };
    mine.shapes.push(shape);
    this.made.set(key, mine);
    return this;
  }

  /** The dark under a thing, where little light comes: a soft patch on the surface at the frame's own zero. */
  rest(w: number, d: number, { r = Math.min(w, d) / 2, fade = 14, dark = 0.42, ...at }: { r?: number; fade?: number; dark?: number } & At = {}): this {
    this.rests.push({ matrix: this.frame.clone().multiply(matrixOf(at)), w, d, r: Math.min(r, w / 2, d / 2), fade, dark });
    return this;
  }

  /** All of it, a mesh to each finish. What it is drawn with goes with it (`disposeAll`). */
  build(): THREE.Group {
    const group = new THREE.Group();
    for (const { paint, shapes } of this.made.values()) {
      const merged = mergeGeometries(shapes, false)!;
      for (const s of shapes) s.dispose();
      const mesh = new THREE.Mesh(merged, materialOf(paint));
      mesh.castShadow = !paint.still && paint.glass === undefined && paint.glow === undefined;
      mesh.receiveShadow = paint.glow === undefined;
      if (paint.glass !== undefined) mesh.renderOrder = 3;
      group.add(mesh);
    }
    if (this.rests.length) group.add(restsOf(this.rests));
    return group;
  }
}

/** Free what a place's things were drawn with, their pictures too. */
export function disposeAll(object: THREE.Object3D): void {
  const [shapes, materials] = [new Set<THREE.BufferGeometry>(), new Set<THREE.Material>()];
  object.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) shapes.add(mesh.geometry);
    for (const m of [mesh.material ?? []].flat()) materials.add(m);
    if (mesh.customDepthMaterial) materials.add(mesh.customDepthMaterial);
  });
  for (const s of shapes) s.dispose();
  for (const m of materials) {
    for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
    m.dispose();
  }
}

function restsOf(rests: readonly Rest[]): THREE.Mesh {
  const [at, where, size, how, index]: number[][] = [[], [], [], [], []];
  const v = new THREE.Vector3();
  rests.forEach(({ matrix, w, d, r, fade, dark }, i) => {
    for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const [px, py] = [x * (w / 2 + fade), y * (d / 2 + fade)];
      v.set(px, py, 0).applyMatrix4(matrix);
      at!.push(v.x, v.y, v.z + 0.12);
      where!.push(px, py);
      size!.push(w / 2, d / 2);
      how!.push(r, fade, dark);
    }
    index!.push(...[0, 1, 2, 0, 2, 3].map((k) => i * 4 + k));
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(at!, 3));
  geometry.setAttribute("where", new THREE.Float32BufferAttribute(where!, 2));
  geometry.setAttribute("size", new THREE.Float32BufferAttribute(size!, 2));
  geometry.setAttribute("how", new THREE.Float32BufferAttribute(how!, 3));
  geometry.setIndex(index!);
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    vertexShader: "attribute vec2 where; attribute vec2 size; attribute vec3 how; varying vec2 vWhere; varying vec2 vSize; varying vec3 vHow; void main() { vWhere = where; vSize = size; vHow = how; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    // From well under the thing out to `fade` past it, by how far a point is from its outline.
    fragmentShader: "varying vec2 vWhere; varying vec2 vSize; varying vec3 vHow; void main() { vec2 q = abs(vWhere) - vSize + vHow.x; float far = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - vHow.x; float k = 1.0 - smoothstep(-vHow.y * 0.5, vHow.y, far); gl_FragColor = vec4(0.09, 0.055, 0.03, k * k * vHow.z); }",
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 1;
  return mesh;
}

/** Map a shape by its own mm, from the side each point faces: what `paint.ts` tiles lies at its real size on it. `along` turns the grain to run along y. */
export function inMm(shape: THREE.BufferGeometry, along: "x" | "y" = "x"): THREE.BufferGeometry {
  const [at, normal] = [shape.getAttribute("position"), shape.getAttribute("normal")];
  const uv = new Float32Array(at.count * 2);
  for (let i = 0; i < at.count; i++) {
    const [x, y, z] = [at.getX(i), at.getY(i), at.getZ(i)];
    const [nx, ny, nz] = [Math.abs(normal.getX(i)), Math.abs(normal.getY(i)), Math.abs(normal.getZ(i))];
    const [u, v] = nz >= nx && nz >= ny ? [x, y] : ny >= nx ? [x, z] : [y, z];
    uv.set(along === "x" ? [u, v] : [v, u], i * 2);
  }
  shape.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  return shape;
}

/** A box `w` by `d` by `h` about its middle, its edges rounded by `r`. */
export const box = (w: number, d: number, h: number, r = Math.min(w, d, h) * 0.12): THREE.BufferGeometry => inMm(new RoundedBoxGeometry(w, d, h, 3, Math.min(r, w / 2.01, d / 2.01, h / 2.01)));

/** A flat sheet `w` by `d`, facing up, its picture right way up seen from -Y. */
export const sheet = (w: number, d: number): THREE.BufferGeometry => new THREE.PlaneGeometry(w, d);

/** A sheet with rounded corners, facing up, its picture once across it. */
export function pane(w: number, d: number, r: number): THREE.BufferGeometry {
  const made = new THREE.ShapeGeometry(rounded(w, d, r), 14);
  const [at, uv] = [made.getAttribute("position"), made.getAttribute("uv")];
  for (let i = 0; i < at.count; i++) uv.setXY(i, at.getX(i) / w + 0.5, at.getY(i) / d + 0.5);
  return made;
}

/** A card `w` by `h` standing up, facing -Y. */
export const card = (w: number, h: number): THREE.BufferGeometry => new THREE.PlaneGeometry(w, h).rotateX(Math.PI / 2);

export const ball = (r: number, squash = 1): THREE.BufferGeometry => new THREE.SphereGeometry(r, 32, 22).rotateX(Math.PI / 2).scale(1, 1, squash);

/** Round a shape's outline where it says so: each `[radius, height, by?]` a corner, `by` how much it is rounded. */
function profile(corners: ReadonlyArray<readonly [number, number, number?]>): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  corners.forEach(([r, z, by = 0], i) => {
    const here = new THREE.Vector2(r, z);
    const [before, after] = [corners[i - 1], corners[i + 1]];
    if (!by || !before || !after) return void out.push(here);
    const a = new THREE.Vector2(before[0], before[1]).sub(here);
    const b = new THREE.Vector2(after[0], after[1]).sub(here);
    const [from, to] = [Math.min(by, a.length() / 2.05), Math.min(by, b.length() / 2.05)];
    const [p, q] = [here.clone().addScaledVector(a.normalize(), from), here.clone().addScaledVector(b.normalize(), to)];
    for (let k = 0; k <= 5; k++) {
      const t = k / 5;
      out.push(new THREE.Vector2().addScaledVector(p, (1 - t) ** 2).addScaledVector(here, 2 * t * (1 - t)).addScaledVector(q, t * t));
    }
  });
  return out;
}

/** What a lathe makes, standing on Z: `corners` are `[radius, height, rounded by?]` from its foot up. */
export function turned(corners: ReadonlyArray<readonly [number, number, number?]>, around = 44): THREE.BufferGeometry {
  return new THREE.LatheGeometry(profile(corners), around).rotateX(Math.PI / 2);
}

/** Two faces that turn more than this from one another meet in an edge: the cosine of 40 degrees. */
const SHARP = Math.cos((40 * Math.PI) / 180);

/** A flat shape `h` thick from z = 0 up, its edges softened by `soft`. */
export function cut(outline: THREE.Shape, h: number, by = Math.min(h / 3, 1)): THREE.BufferGeometry {
  const made = new THREE.ExtrudeGeometry(outline, { depth: h - 2 * by, bevelEnabled: by > 0, bevelThickness: by, bevelSize: by, bevelOffset: -by, bevelSegments: 3, curveSegments: 18 });
  made.translate(0, 0, by);
  return rounding(inMm(made));
}

/** Has the light run evenly round the corners and edges of what `ExtrudeGeometry` makes in flat strips, while its two flat faces and what is sharp stay so. */
function rounding(made: THREE.BufferGeometry): THREE.BufferGeometry {
  const at = made.getAttribute("position");
  const normal = made.getAttribute("normal");
  const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const faces: THREE.Vector3[] = [];
  const met = new Map<string, number[]>();
  const keyOf = (i: number) => `${Math.round(at.getX(i) * 500)},${Math.round(at.getY(i) * 500)},${Math.round(at.getZ(i) * 500)}`;
  for (let f = 0; f * 3 < at.count; f++) {
    a.fromBufferAttribute(at, f * 3);
    b.fromBufferAttribute(at, f * 3 + 1).sub(a);
    c.fromBufferAttribute(at, f * 3 + 2).sub(a);
    // As long as the face is large, so that a wide flat strip is not bent by the narrow ones next to it.
    faces.push(new THREE.Vector3().crossVectors(b, c));
    for (let k = 0; k < 3; k++) {
      const key = keyOf(f * 3 + k);
      const here = met.get(key);
      if (here) here.push(f);
      else met.set(key, [f]);
    }
  }
  faces.forEach((own, f) => {
    if (Math.abs(own.z) > own.length() * 0.9999) return;
    for (let k = 0; k < 3; k++) {
      const all = new THREE.Vector3();
      for (const g of met.get(keyOf(f * 3 + k))!) if (faces[g]!.dot(own) > SHARP * faces[g]!.length() * own.length()) all.add(faces[g]!);
      all.normalize();
      normal.setXYZ(f * 3 + k, all.x, all.y, all.z);
    }
  });
  return made;
}

/** A rectangle with rounded corners, about its middle. */
export function rounded(w: number, d: number, r: number): THREE.Shape {
  const [x, y] = [w / 2, d / 2];
  return new THREE.Shape()
    .moveTo(-x + r, -y)
    .lineTo(x - r, -y)
    .absarc(x - r, -y + r, r, -Math.PI / 2, 0, false)
    .lineTo(x, y - r)
    .absarc(x - r, y - r, r, 0, Math.PI / 2, false)
    .lineTo(-x + r, y)
    .absarc(-x + r, y - r, r, Math.PI / 2, Math.PI, false)
    .lineTo(-x, -y + r)
    .absarc(-x + r, -y + r, r, Math.PI, 1.5 * Math.PI, false);
}

export type P3 = readonly [number, number, number];

/** A rod along `through`, smoothly, as thick as `radius` says along its run (0 to 1), its ends rounded. `flat` squashes it across, as a mug's handle is. */
export function rod(through: readonly P3[], radius: number | ((t: number) => number), { steps = 28, around = 14, flat = 1, straight = false }: { steps?: number; around?: number; flat?: number; straight?: boolean } = {}): THREE.BufferGeometry {
  const points = through.map((p) => new THREE.Vector3(...p));
  const path = straight || points.length < 3 ? new THREE.CurvePath<THREE.Vector3>() : new THREE.CatmullRomCurve3(points, false, "centripetal");
  if (path instanceof THREE.CurvePath) for (let i = 1; i < points.length; i++) path.add(new THREE.LineCurve3(points[i - 1]!, points[i]!));
  const wide = typeof radius === "number" ? () => radius : radius;
  const [at, uv, index]: number[][] = [[], [], []];
  const caps = 4;
  const rings: Array<{ t: number; out: number; past: number }> = [];
  for (let k = 0; k < caps; k++) rings.push({ t: 0, out: Math.sin((k / caps) * (Math.PI / 2)), past: -Math.cos((k / caps) * (Math.PI / 2)) });
  for (let k = 0; k <= steps; k++) rings.push({ t: k / steps, out: 1, past: 0 });
  for (let k = caps - 1; k >= 0; k--) rings.push({ t: 1, out: Math.sin((k / caps) * (Math.PI / 2)), past: Math.cos((k / caps) * (Math.PI / 2)) });
  const [tangent, side, up, p] = [path.getTangentAt(0), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  // A frame carried along the run without twisting, begun square to it.
  side.crossVectors(tangent, Math.abs(tangent.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)).normalize();
  for (const { t, out, past } of rings) {
    const now = path.getTangentAt(t).normalize();
    side.addScaledVector(now, -side.dot(now)).normalize();
    up.crossVectors(now, side);
    const r = wide(t);
    path.getPointAt(t, p).addScaledVector(now, past * r * Math.min(1, flat + 0.3));
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI * 2;
      const [c, s] = [Math.cos(a) * r * out, Math.sin(a) * r * out * flat];
      at!.push(p.x + side.x * c + up.x * s, p.y + side.y * c + up.y * s, p.z + side.z * c + up.z * s);
      uv!.push(i / around, t);
    }
  }
  const row = around + 1;
  for (let j = 0; j < rings.length - 1; j++)
    for (let i = 0; i < around; i++) {
      const a = j * row + i;
      index!.push(a, a + 1, a + row, a + 1, a + row + 1, a + row);
    }
  const made = new THREE.BufferGeometry();
  made.setAttribute("position", new THREE.Float32BufferAttribute(at!, 3));
  made.setAttribute("uv", new THREE.Float32BufferAttribute(uv!, 2));
  made.setIndex(index!);
  made.computeVertexNormals();
  // The seam's two edges are one: they take one light.
  const normal = made.getAttribute("normal");
  for (let j = 0; j < rings.length; j++) {
    const [a, b] = [j * row, j * row + around];
    const n = new THREE.Vector3(normal.getX(a) + normal.getX(b), normal.getY(a) + normal.getY(b), normal.getZ(a) + normal.getZ(b)).normalize();
    normal.setXYZ(a, n.x, n.y, n.z);
    normal.setXYZ(b, n.x, n.y, n.z);
  }
  return made;
}

/** A leaf from the origin along +Y, `long` by `wide`, bowing by `bow` of its length up and then over, folded along its middle; `far` off, in a few faces. */
export function leaf(long: number, wide: number, bow = 0.25, fold = 0.25, far = false): THREE.BufferGeometry {
  const made = far ? new THREE.PlaneGeometry(1, 1, 2, 4) : new THREE.PlaneGeometry(1, 1, 4, 10);
  const at = made.getAttribute("position");
  for (let i = 0; i < at.count; i++) {
    const [u, t] = [at.getX(i) * 2, at.getY(i) + 0.5];
    const half = (wide / 2) * Math.sin(Math.PI * Math.min(1, t * 0.94 + 0.06) ** 0.72) ** 0.8;
    at.setXYZ(i, u * half, t * long * (1 - bow * 0.35 * t), bow * long * Math.sin(t * Math.PI * 0.86) * (1 - t * 0.55) + Math.abs(u) * half * fold);
  }
  made.computeVertexNormals();
  return made;
}
