import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

/**
 * What the workshop's things are made of: a few finishes, a few shapes, and a
 * kit that puts shapes together. A machine is hundreds of little pieces, and a
 * draw call each would be too many, so a kit merges what moves as one and is
 * finished alike into one mesh. mm, z up; a shape stands on z = 0 with its
 * middle at 0, 0 unless it says otherwise.
 */

type Make = () => THREE.Material;
const metal = (color: string, roughness: number, over: THREE.MeshStandardMaterialParameters = {}): Make => () => new THREE.MeshStandardMaterial({ color, roughness, metalness: 1, ...over });
const paint = (color: string, roughness: number, over: THREE.MeshStandardMaterialParameters = {}): Make => () => new THREE.MeshStandardMaterial({ color, roughness, metalness: 0, ...over });
const glow = (color: string): Make => () => new THREE.MeshBasicMaterial({ color, toneMapped: false });

const FINISHES = {
  white: paint("#c6c7c3", 0.45),
  grey: paint("#62686d", 0.6),
  dark: paint("#262a31", 0.5),
  black: paint("#141518", 0.52),
  rubber: paint("#1b1c1f", 0.85),
  anodized: paint("#33363d", 0.4, { metalness: 0.35 }),
  red: paint("#c21f27", 0.36, { metalness: 0.15 }),
  blue: () => new THREE.MeshStandardMaterial({ color: "#2a4770", roughness: 0.42, metalness: 0.1, bumpMap: tile(hammered, 60, THREE.NoColorSpace), bumpScale: 0.6 }),
  navy: paint("#1a3152", 0.4, { metalness: 0.1 }),
  satin: metal("#cdd0d6", 0.4, { metalness: 0.55 }),
  steel: metal("#c4c8ce", 0.34),
  chrome: metal("#e3e6ea", 0.14),
  brushed: () => new THREE.MeshStandardMaterial({ color: "#8d9197", roughness: 0.46, metalness: 0.85, map: tile(brushed, 180), bumpMap: tile(brushed, 180, THREE.NoColorSpace), bumpScale: 0.15 }),
  ground: () => new THREE.MeshStandardMaterial({ color: "#c3c7cc", roughness: 0.4, metalness: 0.8, map: tile(brushed, 180) }),
  brass: metal("#dda83c", 0.28),
  copper: metal("#c9764a", 0.35),
  hole: () => new THREE.MeshBasicMaterial({ color: "#060708" }),
  blueLight: glow("#6fc3ff"),
  greenLight: glow("#4be07a"),
  amberLight: glow("#ffb02e"),
  redLight: glow("#ff4a3d"),
} satisfies Record<string, Make>;

export type Finish = keyof typeof FINISHES;

type Pen = CanvasRenderingContext2D;
const SIDE = 512;
/** The pictures the finishes are painted with, each drawn once for as long as the page lives. */
const drawn = new Map<(pen: Pen, side: number) => void, HTMLCanvasElement>();

/** A picture repeated every `mm`, for a finish whose shapes are mapped in mm. */
export function tile(draw: (pen: Pen, side: number) => void, mm: number, colorSpace: THREE.ColorSpace = THREE.SRGBColorSpace): THREE.CanvasTexture {
  let canvas = drawn.get(draw);
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIDE;
    draw(canvas.getContext("2d")!, SIDE);
    drawn.set(draw, canvas);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(1 / mm, 1 / mm);
  map.colorSpace = colorSpace;
  map.anisotropy = 8;
  return map;
}

/** The same numbers every time, so a thing looks the same each time it is made. */
export function dice(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fine scratches along x. */
function brushed(pen: Pen, side: number): void {
  const roll = dice(7);
  pen.fillStyle = "#dcdcdc";
  pen.fillRect(0, 0, side, side);
  for (let i = 0; i < 2600; i++) {
    const v = roll() < 0.5 ? 255 : 150;
    pen.fillStyle = `rgba(${v},${v},${v},${0.05 + 0.13 * roll()})`;
    const [x, y, w] = [roll() * side, Math.floor(roll() * side), side * (0.15 + 0.6 * roll())];
    pen.fillRect(x, y, w, 1);
    pen.fillRect(x - side, y, w, 1);
  }
}

/** Paint that dried in small dimples. */
function hammered(pen: Pen, side: number): void {
  const roll = dice(11);
  pen.fillStyle = "#808080";
  pen.fillRect(0, 0, side, side);
  for (let i = 0; i < 1500; i++) {
    const [x, y, r] = [roll() * side, roll() * side, 5 + 11 * roll()];
    const v = roll() < 0.5 ? 200 : 60;
    for (const dx of [0, -side, side])
      for (const dy of [0, -side, side]) {
        if (x + dx < -r || x + dx > side + r || y + dy < -r || y + dy > side + r) continue;
        const soft = pen.createRadialGradient(x + dx, y + dy, 0, x + dx, y + dy, r);
        soft.addColorStop(0, `rgba(${v},${v},${v},0.28)`);
        soft.addColorStop(1, `rgba(${v},${v},${v},0)`);
        pen.fillStyle = soft;
        pen.fillRect(x + dx - r, y + dy - r, 2 * r, 2 * r);
      }
  }
}

/** Where a shape goes: moved there, and turned about x, y and z before it, degrees. */
export function at(x: number, y: number, z: number, turn: readonly [number, number, number] = [0, 0, 0]): THREE.Matrix4 {
  const [a, b, c] = turn.map((v) => (v * Math.PI) / 180) as [number, number, number];
  return new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(a, b, c, "ZYX")).setPosition(x, y, z);
}

/** Shapes put together, merged by what they are fixed to and how they are finished, and let go of together. */
export class Kit {
  private readonly made = new Map<Finish, THREE.Material>();
  private readonly owned = new Set<{ dispose(): void }>();
  private readonly loose = new Map<THREE.Object3D, Map<THREE.Material, THREE.BufferGeometry[]>>();

  /** The one material of that finish in this kit. */
  finish(name: Finish): THREE.Material {
    let made = this.made.get(name);
    if (!made) this.made.set(name, (made = this.own(FINISHES[name]())));
    return made;
  }

  /** Something else that is let go of with the kit, a material with its textures. */
  own<T extends { dispose(): void }>(it: T): T {
    this.owned.add(it);
    if (it instanceof THREE.Material) for (const map of Object.values(it)) if (map instanceof THREE.Texture) this.owned.add(map);
    return it;
  }

  /** Fix a shape to `on`, at each place given. The shape is the kit's from here. */
  put(on: THREE.Object3D, finish: Finish | THREE.Material, shape: THREE.BufferGeometry, ...places: THREE.Matrix4[]): void {
    const material = typeof finish === "string" ? this.finish(finish) : finish;
    let of = this.loose.get(on);
    if (!of) this.loose.set(on, (of = new Map()));
    let into = of.get(material);
    if (!into) of.set(material, (into = []));
    const plain = plainly(shape);
    for (const place of places.length ? places : [new THREE.Matrix4()]) {
      const copy = plain.clone().applyMatrix4(place);
      inMm(copy);
      into.push(copy);
    }
    plain.dispose();
  }

  /** Merge what was put: a mesh for each thing it was fixed to and each finish. */
  join(): void {
    for (const [on, of] of this.loose)
      for (const [material, shapes] of of) {
        const mesh = new THREE.Mesh(this.own(mergeGeometries(shapes)), material);
        for (const shape of shapes) shape.dispose();
        // What glows casts no shadow, and a painted hole is flush with what it is in.
        mesh.castShadow = mesh.receiveShadow = !(material instanceof THREE.MeshBasicMaterial);
        on.add(mesh);
      }
    this.loose.clear();
  }

  /** Lay the dark that is under a thing on what it stands over. */
  shade(on: THREE.Object3D, w: number, d: number, past: number, x: number, y: number, z: number, strength?: number): void {
    const patch = under(w, d, past, strength);
    this.own(patch.geometry);
    this.own(patch.material as THREE.Material);
    patch.position.set(x, y, z);
    on.add(patch);
  }

  dispose(): void {
    for (const of of this.loose.values()) for (const shapes of of.values()) for (const shape of shapes) shape.dispose();
    this.loose.clear();
    for (const it of this.owned) it.dispose();
    this.owned.clear();
  }
}

/** A shape with what every other has, and no more, so that any two merge. */
function plainly(shape: THREE.BufferGeometry): THREE.BufferGeometry {
  for (const name of Object.keys(shape.attributes)) if (name !== "position" && name !== "normal") shape.deleteAttribute(name);
  if (!shape.index) shape.setIndex([...Array(shape.getAttribute("position").count).keys()]);
  shape.clearGroups();
  return shape;
}

/** Map a shape in mm, each point along the way it faces most, so a picture is as large on every shape. */
function inMm(shape: THREE.BufferGeometry): void {
  const [p, n] = [shape.getAttribute("position"), shape.getAttribute("normal")];
  const uv = new Float32Array(2 * p.count);
  for (let i = 0; i < p.count; i++) {
    const [x, y, z] = [Math.abs(n.getX(i)), Math.abs(n.getY(i)), Math.abs(n.getZ(i))];
    const flat = z >= x && z >= y;
    uv[2 * i] = !flat && x > y ? p.getY(i) : p.getX(i);
    uv[2 * i + 1] = flat ? p.getY(i) : p.getZ(i);
  }
  shape.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
}

/** A block `w` by `d` by `h`, its edges rounded. */
export const block = (w: number, d: number, h: number, round = 0.8): THREE.BufferGeometry => new RoundedBoxGeometry(w, d, h, round > 2 ? 3 : 2, Math.min(round, w / 2.01, d / 2.01, h / 2.01)).translate(0, 0, h / 2);

/** What a lathe leaves of `profile`, radius and height from the bottom up along its outside: an edge that turns more than a little stays an edge. */
export function turned(profile: ReadonlyArray<readonly [number, number]>, sides = 28): THREE.BufferGeometry {
  const runs = profile.slice(1).map(([r, z], i) => {
    const [r0, z0] = profile[i]!;
    const long = Math.hypot(r - r0, z - z0) || 1;
    return { a: [r0, z0] as const, b: [r, z] as const, n: [(z - z0) / long, (r0 - r) / long] as const };
  });
  const positions: number[] = [];
  const normals: number[] = [];
  const index: number[] = [];
  const soft = (a: readonly [number, number], b: readonly [number, number] | undefined): readonly [number, number] => {
    if (!b || a[0] * b[0] + a[1] * b[1] < 0.8) return a;
    const [x, y] = [a[0] + b[0], a[1] + b[1]];
    const long = Math.hypot(x, y);
    return [x / long, y / long];
  };
  runs.forEach(({ a, b, n }, i) => {
    const from = positions.length / 3;
    for (const [[r, z], [out, up]] of [[a, soft(n, runs[i - 1]?.n)], [b, soft(n, runs[i + 1]?.n)]] as const)
      for (let s = 0; s <= sides; s++) {
        const [c, d] = [Math.cos((2 * Math.PI * s) / sides), Math.sin((2 * Math.PI * s) / sides)];
        positions.push(r * c, r * d, z);
        normals.push(out * c, out * d, up);
      }
    for (let s = 0; s < sides; s++) {
      const [p, q] = [from + s, from + sides + 1 + s];
      if (a[0] > 0) index.push(p, p + 1, q + 1);
      if (b[0] > 0) index.push(p, q + 1, q);
    }
  });
  const shape = new THREE.BufferGeometry();
  shape.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  shape.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  shape.setIndex(index);
  return shape;
}

/** A profile with its corners taken off, for what is molded and not cut. */
export function smooth(profile: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const curve = new THREE.SplineCurve(profile.map(([r, z]) => new THREE.Vector2(r, z)));
  return curve.getPoints(profile.length * 5).map(({ x, y }, i, all) => [i === all.length - 1 ? 0 : Math.max(0.01, x), y]);
}

/** A round bar, its ends broken a little. */
export const rod = (r: number, h: number, sides = 24, broken = Math.min(0.6, r / 4)): THREE.BufferGeometry =>
  turned([[0, 0], [r - broken, 0], [r, broken], [r, h - broken], [r - broken, h], [0, h]], sides);

/** A ring from `inner` to `outer`. */
export const ring = (inner: number, outer: number, h: number, sides = 32): THREE.BufferGeometry =>
  turned([[inner, h], [inner, 0], [outer - 0.3, 0], [outer, 0.3], [outer, h - 0.3], [outer - 0.3, h], [inner, h]], sides);

type Flat = ReadonlyArray<readonly [number, number]>;

/** An outline with its corners rounded, from its least corner round. */
export function rounded(w: number, d: number, r: number): THREE.Shape {
  const shape = new THREE.Shape();
  const [x, y] = [w / 2, d / 2];
  shape.moveTo(-x + r, -y).lineTo(x - r, -y).absarc(x - r, -y + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(x, y - r).absarc(x - r, y - r, r, 0, Math.PI / 2, false);
  shape.lineTo(-x + r, y).absarc(-x + r, y - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(-x, -y + r).absarc(-x + r, -y + r, r, Math.PI, 1.5 * Math.PI, false);
  return shape;
}

/** An outline pulled up to `h`, its edges broken by `bevel`. */
export function pulled(outline: Flat | THREE.Shape, h: number, bevel = 0, curveSegments = 10): THREE.BufferGeometry {
  const shape = outline instanceof THREE.Shape ? outline : new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y)));
  const deep = Math.max(0.01, h - 2 * bevel);
  return new THREE.ExtrudeGeometry(shape, bevel ? { depth: deep, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelOffset: -bevel, bevelSegments: 1, curveSegments } : { depth: deep, bevelEnabled: false, curveSegments }).translate(0, 0, bevel);
}

/** A six-sided nut or head, `across` its flats. */
export const hex = (across: number, h: number): THREE.BufferGeometry =>
  pulled(Array.from({ length: 6 }, (_, i) => [(across / Math.sqrt(3)) * Math.cos((i * Math.PI) / 3), (across / Math.sqrt(3)) * Math.sin((i * Math.PI) / 3)] as const), h, Math.min(0.4, h / 5));

/** A slotted aluminium bar, `side` square, `long` along z. */
export function slotted(side: number, long: number): THREE.BufferGeometry {
  const [s, mouth, deep, r] = [side / 2, side * 0.15, side * 0.24, side * 0.07];
  const quarter: Array<[number, number]> = [
    [s, -s + r],
    [s, -mouth],
    [s - side * 0.05, -mouth],
    [s - side * 0.09, -mouth * 1.7],
    [s - deep, -mouth * 1.7],
    [s - deep, mouth * 1.7],
    [s - side * 0.09, mouth * 1.7],
    [s - side * 0.05, mouth],
    [s, mouth],
    [s, s - r],
  ];
  const outline: Array<[number, number]> = [];
  for (let turn = 0; turn < 4; turn++) {
    const [c, d] = ([[1, 0], [0, 1], [-1, 0], [0, -1]] as const)[turn]!;
    for (const [x, y] of quarter) outline.push([c * x - d * y, d * x + c * y]);
  }
  return pulled(outline, long);
}

/** A socket-head screw's head, `r` its radius, its socket as a dark spot on it (`socket`). */
export const screwHead = (r: number, h = r * 0.9): THREE.BufferGeometry => turned([[r, 0], [r, h * 0.75], [r * 0.82, h], [0, h]], 14);
export const spot = (r: number, sides = 14): THREE.BufferGeometry => new THREE.CircleGeometry(r, sides).translate(0, 0, 0.05);

/** A round line through `points`, as a cable or a tube runs. */
export const cable = (points: ReadonlyArray<readonly [number, number, number]>, r: number, steps = 24, sides = 7): THREE.BufferGeometry =>
  new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p))), steps, r, sides);

/** The dark there is under a thing that stands close over another: a soft patch, `w` by `d` at its middle and fading out `past` it. */
function under(w: number, d: number, past: number, strength = 0.55): THREE.Mesh {
  const [x, y] = [w / 2, d / 2];
  const cuts = (half: number) => [-half - past, -half - 0.45 * past, -half + 0.3 * past, half - 0.3 * past, half + 0.45 * past, half + past];
  const depth = [0, 0.35, 1, 1, 0.35, 0];
  const [xs, ys] = [cuts(x), cuts(y)];
  const [at, dark, index] = [[] as number[], [] as number[], [] as number[]];
  ys.forEach((b, j) =>
    xs.forEach((a, i) => {
      at.push(a, b, 0);
      dark.push(0, 0, 0, depth[i]! * depth[j]! * strength);
      if (i && j) index.push(6 * j + i - 7, 6 * j + i - 6, 6 * j + i, 6 * j + i - 7, 6 * j + i, 6 * j + i - 1);
    }),
  );
  const shape = new THREE.BufferGeometry();
  shape.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
  shape.setAttribute("color", new THREE.Float32BufferAttribute(dark, 4));
  shape.setIndex(index);
  return new THREE.Mesh(shape, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
}

/** 0 before `from`, 1 past `to`, and eased between: how far one part of a job is, of the whole's `p`. */
export const during: (p: number, from: number, to: number) => number = THREE.MathUtils.smoothstep;
