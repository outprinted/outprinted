import * as THREE from "three";
import type { Work } from "../spread";
import type { Kit } from "./kit";
import { pulled } from "./kit";
import { along, around, Cutter, type Loop } from "./slices";
import type { PieceLoad } from "./workshop";

/** The outlines of a piece at a height, with nothing in them finer than a cutter follows. */
function* outlinesAt(geometry: THREE.BufferGeometry, z: number): Work<Loop[]> {
  return (yield* Cutter.of(geometry, [1, 1, 1])).loops(z, 0.05);
}

const pathOf = <P extends THREE.Path>(path: P, { points: p }: Loop): P => {
  path.moveTo(p[0]!, p[1]!);
  for (let i = 2; i < p.length; i += 2) path.lineTo(p[i]!, p[i + 1]!);
  path.closePath();
  return path;
};

/** A `w` by `d` block as it is with the piece taken out of it at height `z`: what is round the piece, and what stands in its holes. */
export function* sunk(geometry: THREE.BufferGeometry, z: number, w: number, d: number): Work<THREE.Shape[]> {
  return left(yield* outlinesAt(geometry, z), w, d);
}

function left(loops: readonly Loop[], w: number, d: number): THREE.Shape[] {
  const round = new THREE.Shape().moveTo(-w / 2, -d / 2).lineTo(w / 2, -d / 2).lineTo(w / 2, d / 2).lineTo(-w / 2, d / 2).closePath() as THREE.Shape;
  for (const l of loops) if (l.area > 0) round.holes.push(pathOf(new THREE.Path(), l));
  return [round, ...loops.filter((l) => l.area < 0).map((l) => pathOf(new THREE.Shape(), l))];
}

/**
 * A sheet the piece is cut out of along its own outline: the piece in its
 * place, what is left of the sheet round it, and the line of the cut as far
 * as the cut has come, glowing where it is `hot` and still fresh, and drawn ahead in
 * pencil where it is not.
 */
export class Sheet {
  /** The sheet and the cut in it, without the piece. */
  readonly object = new THREE.Group();
  readonly piece: THREE.Mesh;
  readonly size: THREE.Vector3;
  /** How far the cut goes, mm. */
  readonly long: number;
  private readonly rest = new THREE.Group();
  /** The sheet in one until it is cut through: the piece and what is round it only touch, and would show a hairline between them. */
  private readonly whole: THREE.Mesh;
  private readonly loops: Loop[];
  private readonly come = { value: 0 };

  static *of(kit: Kit, load: PieceLoad, spare: number, hot: boolean): Work<Sheet> {
    load.geometry.computeBoundingBox();
    const size = load.geometry.boundingBox!.getSize(new THREE.Vector3());
    // Holes first, while the piece is still held by the sheet, and its outside last.
    const loops = (yield* outlinesAt(load.geometry, size.z / 2)).sort((a, b) => Math.sign(a.area) - Math.sign(b.area));
    return new Sheet(kit, load, size, loops, spare, hot);
  }

  private constructor(kit: Kit, load: PieceLoad, size: THREE.Vector3, loops: Loop[], spare: number, hot: boolean) {
    this.size = size;
    this.loops = loops;
    const { x, y, z } = size;
    this.long = this.loops.reduce((sum, l) => sum + around(l), 0);
    const stuff = kit.own(new THREE.MeshStandardMaterial({ color: load.color, roughness: 0.6 }));
    for (const shape of left(this.loops, x + 2 * spare, y + 2 * spare)) kit.put(this.rest, stuff, pulled(shape, z));
    const own = kit.own(new THREE.MeshStandardMaterial({ roughness: 0.6, vertexColors: !!load.geometry.getAttribute("color"), ...(load.geometry.getAttribute("color") ? {} : { color: load.color }) }));
    this.piece = new THREE.Mesh(load.geometry, own);
    this.piece.castShadow = this.piece.receiveShadow = true;
    this.whole = new THREE.Mesh(kit.own(new THREE.BoxGeometry(x + 2 * spare, y + 2 * spare, z).translate(0, 0, z / 2)), stuff);
    this.whole.castShadow = this.whole.receiveShadow = true;
    const line = new THREE.Mesh(kit.own(ribbon(this.loops, 0.9)), kit.own(kerf(this.come, hot)));
    line.position.z = z + 0.12;
    this.object.add(this.rest, this.whole, line);
  }

  /** Cut `part` of the way, 0 to 1: where the cutter is now, and which way it goes, in radians. */
  cut(part: number): { x: number; y: number; way: number } {
    this.come.value = part * this.long;
    this.whole.visible = part < 1;
    this.rest.visible = this.piece.visible = part >= 1;
    const [x, y] = along(this.loops, this.come.value);
    const [a, b] = along(this.loops, Math.max(0, this.come.value - 2));
    return { x, y, way: Math.atan2(y - b, x - a) };
  }
}

/** A flat line `wide` along outlines, each point with how far along it is. */
function ribbon(loops: readonly Loop[], wide: number): THREE.BufferGeometry {
  const [at, far, index] = [[] as number[], [] as number[], [] as number[]];
  let gone = 0;
  for (const { points: p } of loops)
    for (let i = 0; i < p.length; i += 2) {
      const j = (i + 2) % p.length;
      const [x0, y0, x1, y1] = [p[i]!, p[i + 1]!, p[j]!, p[j + 1]!];
      const long = Math.hypot(x1 - x0, y1 - y0) || 1;
      const [dx, dy] = [((x1 - x0) / long) * wide * 0.5, ((y1 - y0) / long) * wide * 0.5];
      const from = at.length / 3;
      // A little past its ends, so the line has no notches at its corners.
      at.push(x0 - dx - dy, y0 - dy + dx, 0, x0 - dx + dy, y0 - dy - dx, 0, x1 + dx + dy, y1 + dy - dx, 0, x1 + dx - dy, y1 + dy + dx, 0);
      far.push(gone, gone, gone + long, gone + long);
      index.push(from, from + 1, from + 2, from, from + 2, from + 3);
      gone += long;
    }
  const shape = new THREE.BufferGeometry();
  shape.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
  shape.setAttribute("far", new THREE.Float32BufferAttribute(far, 1));
  shape.setIndex(index);
  return shape;
}

const kerf = (come: { value: number }, hot: boolean): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    uniforms: { uCome: come, uHot: { value: hot ? 1 : 0 } },
    vertexShader: "attribute float far;\nvarying float vFar;\nvoid main() { vFar = far; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform float uCome;
uniform float uHot;
varying float vFar;
void main() {
  float ago = uCome - vFar;
  if (ago < 0.0) {
    // By hand it follows a pencil's line.
    if (uHot > 0.5) discard;
    gl_FragColor = vec4(0.12, 0.09, 0.07, 0.42);
    return;
  }
  float heat = uHot * exp(-ago / 22.0);
  gl_FragColor = vec4(mix(vec3(0.05, 0.04, 0.035), mix(vec3(1.0, 0.32, 0.05), vec3(1.0, 0.93, 0.7), heat * heat), smoothstep(0.02, 0.6, heat)), 0.92);
}`,
    transparent: true,
    depthWrite: false,
  });
