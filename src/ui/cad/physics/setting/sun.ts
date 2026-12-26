import * as THREE from "three";
import type { P3 } from "./kit";

/**
 * The one light that throws shadows. Its shadows are of what stands in a box
 * seen from where it stands, and what is past that box throws none: so the box
 * holds everything that throws one, and is made larger as a part is sent off,
 * never moved along with it, or what it leaves behind would float.
 */

/** How many points of shadow there are along the longer side of the box, at most. */
const FINE = 4096;
/** How far a shadow's edge is spread, mm: as wide by a small part as by a large one, where the points are fine enough. */
const SOFT = 1.9;
/** More points than this to an edge and its steps are seen. */
const WIDEST = 3.4;
/** Points left empty round the box, for the soft edge of what stands at its side. */
const RIM = 4;
/** The box is made larger by this much at a time, mm: its points are laid anew each time, which is not to be seen in every frame. */
const STEP = 300;
/** How far under what throws a shadow it may still fall, mm. */
const DEEP = 3000;
/** How far off the light stands, mm. Its rays are level with one another, so only past everything. */
const OFF = 20000;

export interface Sunlight {
  /** Where it stands from the part, its strength and its color. */
  from: P3;
  color: string;
  strength: number;
}

export class Sun {
  readonly object = new THREE.Group();
  /** Everything whose shadow it draws, in its own frame: what it looks along is -Z. */
  readonly holds = new THREE.Box3();
  private readonly light: THREE.DirectionalLight;
  private readonly toLight: THREE.Matrix4;
  private first: THREE.Box3 | null = null;

  /** Over `at`, the place turned by `turn` degrees about Z. */
  constructor({ from, color, strength }: Sunlight, at: P3 = [0, 0, 0], turn = 0) {
    this.light = new THREE.DirectionalLight(color, strength);
    const way = new THREE.Vector3(...from).normalize().applyAxisAngle(new THREE.Vector3(0, 0, 1), (turn * Math.PI) / 180);
    this.light.target.position.set(...at);
    this.light.position.copy(this.light.target.position).addScaledVector(way, OFF);
    this.light.castShadow = true;
    const eye = this.light.shadow.camera;
    this.toLight = new THREE.Matrix4().lookAt(this.light.position, this.light.target.position, eye.up).setPosition(this.light.position).invert();
    this.object.add(this.light, this.light.target);
  }

  /** Has every point of `shape`, where `matrix` puts it, throw its shadow. */
  coverShape(shape: THREE.BufferGeometry, matrix: THREE.Matrix4): void {
    const [at, to, v] = [shape.getAttribute("position"), this.toLight.clone().multiply(matrix), new THREE.Vector3()];
    for (let i = 0; i < at.count; i++) this.holds.expandByPoint(v.fromBufferAttribute(at, i).applyMatrix4(to));
    this.lay();
  }

  /** Has all that is in `box`, in the scene's own frame, throw its shadow. */
  cover(box: THREE.Box3): void {
    if (box.isEmpty()) return;
    const seen = box.clone().applyMatrix4(this.toLight);
    if (this.holds.containsBox(seen)) return;
    // Outwards to whole steps, so that a part on its way asks for a larger one only now and then.
    if (!this.holds.isEmpty()) {
      for (const k of ["x", "y", "z"] as const) {
        if (seen.min[k] < this.holds.min[k]) seen.min[k] = this.holds.min[k] - Math.ceil((this.holds.min[k] - seen.min[k]) / STEP) * STEP;
        if (seen.max[k] > this.holds.max[k]) seen.max[k] = this.holds.max[k] + Math.ceil((seen.max[k] - this.holds.max[k]) / STEP) * STEP;
      }
    }
    this.holds.union(seen);
    this.lay();
  }

  /** What it holds now is what it goes back to. */
  settle(): void {
    this.first = this.holds.clone();
  }

  /** Holds what it did when it was settled, and no more. */
  home(): void {
    if (!this.first || this.first.equals(this.holds)) return;
    this.holds.copy(this.first);
    this.lay();
  }

  private lay(): void {
    const { shadow } = this.light;
    const { min, max } = this.holds;
    const [w, h] = [max.x - min.x, max.y - min.y];
    const point = Math.max(w, h) / (FINE - 2 * RIM);
    const rim = RIM * point;
    shadow.mapSize.set(Math.ceil(w / point) + 2 * RIM, Math.ceil(h / point) + 2 * RIM);
    Object.assign(shadow.camera, { left: min.x - rim, right: max.x + rim, bottom: min.y - rim, top: max.y + rim, near: -max.z - 1, far: -min.z + DEEP });
    shadow.camera.updateProjectionMatrix();
    shadow.radius = Math.min(WIDEST, Math.max(1, SOFT / point));
    // As far off the surface as the picture is read to the side: less, and what the light only grazes is striped by its own shadow.
    shadow.normalBias = point * (shadow.radius + Math.SQRT2);
  }

  dispose(): void {
    this.light.dispose();
  }
}
