import * as THREE from "three";
import type { Print } from "./beads";
import { during } from "./kit";
import { along } from "./slices";

/** When each part of the job is over: the line drawn to start the plastic, the first layer, the last. */
export const PURGED = 0.04;
const FIRST = 0.27;
export const PRINTED = 0.965;
/** Of the first layer's time, what goes to its outlines. */
const OUTLINES = 0.72;
/** How far the head goes round the outlines while the rest is put down, mm: a pace the eye can follow, where the nozzle's own would be a blur. */
const GOES = 2000;

/**
 * A plate's print at any moment of it. The first layer goes down move by
 * move under the nozzle. The rest would go by too fast to see, so each layer
 * grows all along at once while the head goes round its outline.
 */
export class Printing {
  readonly object = new THREE.Group();
  /** How high the print gets, mm. */
  readonly tall: number;
  readonly bead: { high: number; wide: number };
  private readonly print: Print;
  private readonly down: THREE.BufferGeometry;
  private readonly now: THREE.BufferGeometry;
  private readonly live: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  private readonly grown = { value: 1 };
  private readonly top = { value: 0 };
  private readonly rounds: number;
  private readonly made: Array<{ dispose(): void }>;

  constructor(print: Print) {
    this.print = print;
    const { geometry, layers, high, wide } = this.print;
    this.bead = { high, wide };
    this.tall = layers.length * high;
    this.rounds = THREE.MathUtils.clamp(GOES / (layers.reduce((sum, l) => sum + l.long, 0) / layers.length || 1), 1, 8);
    this.down = geometry;
    this.now = new THREE.BufferGeometry();
    for (const [name, of] of Object.entries(geometry.attributes)) this.now.setAttribute(name, of);
    this.now.setIndex(geometry.index);
    const coats = [plastic({ value: 1 }, this.top, high), plastic(this.grown, this.top, high)] as const;
    const meshes = [new THREE.Mesh(this.down, coats[0]), new THREE.Mesh(this.now, coats[1])];
    this.live = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0, 0.5), new THREE.MeshStandardMaterial({ roughness: 0.55 }));
    this.live.scale.set(1, wide * 0.8, high * 0.96);
    for (const mesh of [...meshes, this.live]) {
      mesh.castShadow = mesh.receiveShadow = true;
      this.object.add(mesh);
    }
    this.made = [this.down, this.now, ...coats, this.live.geometry, this.live.material];
  }

  /** Show it at `p` of the job, and say how high the nozzle is. */
  pose(p: number): number {
    const { layers, first, high } = this.print;
    this.live.visible = false;
    this.top.value = high;
    if (p < FIRST) {
      const i = this.move(p);
      this.down.setDrawRange(0, i > 0 ? first[i - 1]!.index : 0);
      this.now.setDrawRange(0, 0);
      const it = first[i];
      if (p > PURGED && it) {
        const [x, y] = this.first(p);
        const long = Math.hypot(x - it.from[0], y - it.from[1]);
        this.live.visible = long > 0.01;
        this.live.position.set(it.from[0], it.from[1], 0);
        this.live.rotation.z = Math.atan2(it.to[1] - it.from[1], it.to[0] - it.from[0]);
        this.live.scale.x = long;
        this.live.material.color.setRGB(...it.color);
      }
      return high;
    }
    const [k, grown] = this.layer(p);
    const { from, to } = layers[k]!;
    this.down.setDrawRange(0, from);
    this.now.setDrawRange(from, to - from);
    this.grown.value = grown;
    this.top.value = (k + grown) * high;
    return this.top.value;
  }

  /** Where the nozzle is over the plate at `p`: where it puts plastic down, its turns rounded off a little as it goes faster. */
  nozzle(p: number): [number, number] {
    const slack = 0.0015 + 0.011 * during(p, PURGED + (FIRST - PURGED) * OUTLINES, FIRST);
    let [x, y, weight] = [0, 0, 0];
    for (let i = -5; i <= 5; i++) {
      const by = 6 - Math.abs(i);
      const [a, b] = this.raw(p + (slack * i) / 5);
      x += by * a;
      y += by * b;
      weight += by;
    }
    return [x / weight, y / weight];
  }

  private raw(p: number): readonly [number, number] {
    return p < FIRST || this.print.layers.length < 2 ? this.first(Math.min(p, FIRST)) : this.around(Math.min(p, PRINTED));
  }

  /** How far the nozzle has come on the first layer. */
  private far(p: number): number {
    const { first, outlined } = this.print;
    const whole = first.at(-1)?.far ?? 0;
    const q = THREE.MathUtils.clamp((p - PURGED) / (FIRST - PURGED), 0, 1);
    return q < OUTLINES ? (outlined * q) / OUTLINES : outlined + ((whole - outlined) * (q - OUTLINES)) / (1 - OUTLINES);
  }

  /** The move of the first layer it is at. */
  private move(p: number): number {
    const far = this.far(p);
    let [low, high] = [0, this.print.first.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.print.first[mid]!.far <= far) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  private first(p: number): readonly [number, number] {
    const { first } = this.print;
    const it = first[Math.min(this.move(p), first.length - 1)];
    if (!it) return [0, 0];
    const long = Math.hypot(it.to[0] - it.from[0], it.to[1] - it.from[1]) || 1;
    const back = THREE.MathUtils.clamp((it.far - this.far(p)) / long, 0, 1);
    return [THREE.MathUtils.lerp(it.to[0], it.from[0], back), THREE.MathUtils.lerp(it.to[1], it.from[1], back)];
  }

  /** The layer after the first that is going down at `p`, and how much of it is. */
  private layer(p: number): [number, number] {
    const more = this.print.layers.length - 1;
    if (!more) return [0, 1];
    const at = THREE.MathUtils.clamp((p - FIRST) / (PRINTED - FIRST), 0, 1) * more;
    const k = Math.min(more - 1, Math.floor(at));
    return [k + 1, at - k];
  }

  private around(p: number): readonly [number, number] {
    const { loops, long } = this.print.layers[this.layer(p)[0]]!;
    const at = (this.rounds * (p - FIRST)) / (PRINTED - FIRST);
    return along(loops, (at - Math.floor(at)) * long);
  }

  dispose(): void {
    for (const it of this.made) it.dispose();
  }
}

/** Printed plastic: where a layer is still going down, each stretch of it as far as `grown`; and the inside the darker the further it is below `top`, where little light gets. */
function plastic(grown: { value: number }, top: { value: number }, high: number): THREE.MeshStandardMaterial {
  // A skin has a top alone, and shades what is under it all the same.
  const coat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.52, shadowSide: THREE.DoubleSide });
  coat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { uGrown: grown, uTop: top, uDeep: { value: 7 * high } });
    shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\nattribute vec2 bead;\nvarying vec3 vBead;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvBead = vec3(bead, position.z);");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vBead;\nuniform float uGrown;\nuniform float uTop;\nuniform float uDeep;")
      .replace("#include <color_fragment>", "#include <color_fragment>\nif (uGrown < 1.0 && fract(vBead.x) > uGrown) discard;\ndiffuseColor.rgb *= mix(1.0, mix(0.8, 0.22, smoothstep(0.0, uDeep, uTop - vBead.z)), clamp(vBead.y, 0.0, 1.0));");
  };
  return coat;
}
