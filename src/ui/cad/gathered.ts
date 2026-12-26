import * as THREE from "three";

/** Points gathered for one mesh, by its attributes: in arrays that double as they fill, as a part can have a million. */
export class Gathered {
  private readonly lists: Record<string, { size: number; values: Float32Array; used: number }> = {};
  constructor(sizes: Record<string, number>) {
    for (const [name, size] of Object.entries(sizes)) this.lists[name] = { size, values: new Float32Array(1024 * size), used: 0 };
  }
  /** The array of `name` with room for `more`, and where they go. */
  private room(name: string, more: number): [Float32Array, number] {
    const list = this.lists[name]!;
    const at = list.used;
    list.used += more;
    if (list.used > list.values.length) {
      const larger = new Float32Array(Math.max(list.used, 2 * list.values.length));
      larger.set(list.values.subarray(0, at));
      list.values = larger;
    }
    return [list.values, at];
  }
  /** `values`, `times` over: what every point of a piece says alike. */
  add(name: string, values: ArrayLike<number>, times = 1): void {
    const [into, at] = this.room(name, values.length * times);
    // A copy the browser makes takes longer to start than a point's few numbers take to write.
    if (times === 1 && values.length > 64) into.set(values, at);
    else for (let i = 0; i < times; i++) for (let c = 0; c < values.length; c++) into[at + i * values.length + c] = values[c]!;
  }
  get count(): number {
    return this.lists.position!.used / 3;
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    for (const [name, { size, values, used }] of Object.entries(this.lists)) g.setAttribute(name, new THREE.BufferAttribute(values.slice(0, used), size));
    return g;
  }
}
