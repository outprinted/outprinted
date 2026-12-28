import * as THREE from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FURNITURE, furnish, type Thing, type Window } from "../../../../cad/physics/furniture";
import { placeOf, type Room } from "../../../../cad/physics/layout";
import { block, trial } from "../../../../cad/physics/blocks.testing";
import type { CollisionPrimitive, SettingKind } from "../../../../cad/physics/types";
import { Kit, type Paint } from "./kit";
import { PLACES } from "./places";

/** What is drawn of a place and what the solver has of it are the same things: held against each other here, as both are of one list. */

const DEG = Math.PI / 180;

type Spot = { at: Partial<Thing["at"]>; firm: THREE.Vector3[]; all: THREE.Vector3[] };

/** What is drawn of a place, as points in the place's frame: at each spot of it all that is there and what is firm, as leaves give way; and each shape that is put down at none. */
class Seen extends Kit {
  readonly spots: Spot[] = [];
  readonly bare: THREE.Box3[] = [];
  private deep = 0;
  override at(at: Parameters<Kit["at"]>[0], draw: Parameters<Kit["at"]>[1]): this {
    if (!this.deep++) this.spots.push({ at, firm: [], all: [] });
    super.at(at, draw);
    this.deep--;
    return this;
  }
  override add(shape: THREE.BufferGeometry, paint: Paint, at?: Parameters<Kit["add"]>[2]): this {
    super.add(shape, paint, at);
    const [given, points] = [shape.getAttribute("position"), [] as THREE.Vector3[]];
    for (let i = 0; i < given.count; i++) points.push(new THREE.Vector3().fromBufferAttribute(given, i));
    if (!this.deep) this.bare.push(new THREE.Box3().setFromPoints(points));
    else for (const p of points) {
      this.spots.at(-1)!.all.push(p);
      if (!paint.thin || paint.coat) this.spots.at(-1)!.firm.push(p);
    };
    return this;
  }
}

beforeAll(() => {
  // Nothing of a picture is looked at here: its pen is one that takes whatever it is given.
  const pen: unknown = new Proxy(() => {}, { get: (_, key) => (key === "getImageData" ? (_x: number, _y: number, width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) : key === Symbol.toPrimitive ? () => 1 : pen), apply: () => pen, set: () => true });
  vi.stubGlobal("ImageData", function (width: number, height: number) { return { width, height, data: new Uint8ClampedArray(4 * width * height) }; });
  vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => pen }) });
});

const rooms = (setting: SettingKind): Room[] => ([[30, 24, 20], [120, 90, 110], [420, 260, 330]] as const).map(([w, d, h]) => placeOf({ bodies: [block("part", [w, d, h], [0, 0, h / 2], 100)], props: [], spawnPoses: [], floorZ: 0, setting, trials: [trial("tilt", "part", { targetDeg: 20 })] }).laid.room);

function drawn(setting: Exclude<SettingKind, "studio">, room: Room): Seen {
  const kit = new Seen();
  const work = PLACES[setting](kit, room);
  while (!work.next().done);
  return kit;
}

/** The corners of the box round a shape, or enough points of its outline, in the frame of its thing. */
function outline(shape: CollisionPrimitive): THREE.Vector3[] {
  const turn = new THREE.Quaternion(...((q) => [q[1], q[2], q[3], q[0]] as const)(shape.kind !== "sphere" && shape.quat ? shape.quat : [1, 0, 0, 0]));
  const [r, z] = shape.kind === "box" ? [0, 0] : [shape.radius, shape.kind === "sphere" ? 0 : shape.halfHeight];
  const own = shape.kind === "box" ? [-1, 1].flatMap((i) => [-1, 1].flatMap((j) => [-1, 1].map((k) => new THREE.Vector3(i * shape.size[0]!, j * shape.size[1]!, k * shape.size[2]!)))) : [...Array(24).keys()].flatMap((i) => [-1, 1].flatMap((s) => [new THREE.Vector3(r * Math.cos(i * 15 * DEG), r * Math.sin(i * 15 * DEG), s * z), ...(shape.kind === "cylinder" ? [] : [new THREE.Vector3(0, 0, s * (z + r))])]));
  return own.map((v) => v.applyQuaternion(turn).add(new THREE.Vector3(...shape.pos)));
}

/** Things there is more of, up or forward, than is solid: what is on a shelf over a window and across the room, out of reach, and what a vine hangs down by. */
const LADEN = ["kitchen shelf", "playroom toys", "shelf vine"];

describe("what there is of a place for the solver", () => {
  for (const setting of Object.keys(FURNITURE) as Array<keyof typeof FURNITURE>)
    it(`has the size and the place of what is drawn: ${setting}`, () => {
      for (const room of rooms(setting)) {
        const { spots, bare } = drawn(setting, room);
        const { top, boards, walls, things } = furnish(setting, room)!;
        for (const { x0, x1, y0, y1, z } of [...(top ? [top] : []), ...boards]) expect(bare.some(({ min, max }) => [min.x - x0, max.x - x1, min.y - y0, max.y - y1, max.z - z].every((off) => Math.abs(off) < 0.2)), `${setting}, what is flat at ${z}`).toBe(true);
        for (const s of [-1, 1]) if (setting !== "garden") expect(bare.some(({ min, max }) => Math.abs(min.x - s * walls.half) < 0.2 && Math.abs(max.x - s * walls.half) < 0.2), `${setting}, a side wall`).toBe(true);
        for (const [name, { at, meets }] of Object.entries(things)) {
          const said = `${setting} ${name}`;
          // A window is drawn about its middle.
          const mid = ((things as Record<string, Partial<Window>>)[name]!.h ?? 0) / 2;
          const here = spots.filter((spot) => (["x", "y", "z", "turn", "tip"] as const).every((k) => Math.abs((spot.at[k] ?? 0) - (at[k] ?? 0) - (k === "z" ? mid : 0)) < 1e-9));
          const back = new THREE.Matrix4().compose(new THREE.Vector3(at.x, at.y, at.z ?? 0), new THREE.Quaternion().setFromEuler(new THREE.Euler((at.tip ?? 0) * DEG, 0, (at.turn ?? 0) * DEG, "ZYX")), new THREE.Vector3(1, 1, 1)).invert();
          const boxOf = (points: THREE.Vector3[]) => new THREE.Box3().setFromPoints(points.map((p) => p.clone().applyMatrix4(back)));
          const [all, firm, solid] = [boxOf(here.flatMap((s) => s.all)), boxOf(here.flatMap((s) => s.firm)), new THREE.Box3().setFromPoints(meets.flatMap(outline))];
          for (const k of ["x", "y", "z"] as const) {
            // Solid nowhere but where something is seen, and there for most of what is firm.
            expect(all.min[k] - solid.min[k], `${said}, ${k}`).toBeLessThan(3);
            expect(solid.max[k] - all.max[k], `${said}, ${k}`).toBeLessThan(3);
            if (!mid && !(k !== "x" && LADEN.includes(said))) expect((solid.max[k] - solid.min[k]) / (firm.max[k] - firm.min[k]), `${said}, ${k}`).toBeGreaterThan(0.6);
          }
        }
      }
    });
});
