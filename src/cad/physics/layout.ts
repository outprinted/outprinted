import type { MountedHost } from "../host";
import { amountOf, targetOf } from "./actions";
import { eulerDegToQuat, rotateVecByQuat } from "./inertia";
import { type Board, boardUnder } from "./surface";
import type { CompiledPhysicsScene, DeclaredTrial, SettingKind, Vec3, Wall } from "./types";

/**
 * Where a place is laid round a part, for the picture and the solver both:
 * what stays clear for it, how near the things of the place come
 * (`furniture.ts`), and where the wall behind it stands. The things keep their
 * real sizes, so a knob stands among large things near it, and a rack among
 * small ones further off.
 */

/** What a place is laid round, mm: a floor kept clear, `hx` to either side of the middle and `hy` to the front and back, and what stands on it. */
export interface Room {
  hx: number;
  hy: number;
  /** How far past that, to the left and to the right, what comes off a board still gets: what would stand in its way stands past there too. */
  run: readonly [left: number, right: number];
  /** How high what stands there reaches, and how far over that it is lifted or dropped from. */
  tall: number;
  rise: number;
  /** How near the things of the place come to the clear floor. */
  near: number;
  /** How far behind the clear floor the wall stands; 0 where the place has none there. */
  back: number;
  /** The longest side of what is tried. */
  size: number;
}

/** A place's own frame in the scene: its middle, on the surface at z = 0, and how far it is turned about Z, degrees. Who looks stands at its -Y. */
export interface Laid {
  at: Vec3;
  turn: number;
  room: Room;
}

interface Bounds {
  min: Vec3;
  max: Vec3;
}

/** The box round all of `scene` as it starts, in each of its start poses, mm. */
function boundsOf({ bodies, props, spawnPoses, floorZ }: Pick<CompiledPhysicsScene, "bodies" | "props" | "spawnPoses" | "floorZ">): Bounds {
  const [min, max]: [Vec3, Vec3] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const add = (p: readonly number[]) => p.forEach((v, k) => ((min[k] = Math.min(min[k]!, v)), (max[k] = Math.max(max[k]!, v))));
  for (const { id, boxMm: box, com } of bodies) {
    if (!box) continue;
    add(box.slice(0, 3));
    add(box.slice(3));
    for (const { poses } of spawnPoses) {
      const pose = poses[id];
      if (!pose) continue;
      const turn = eulerDegToQuat(pose.rotDeg);
      for (let i = 0; i < 8; i++) add(rotateVecByQuat(turn, [0, 1, 2].map((k) => box[k + (i & (1 << k) ? 3 : 0)]! - com[k]!) as Vec3).map((v, k) => v + com[k]! + pose.offsetMm[k]!));
    }
  }
  for (const { kind, size, pos } of props) {
    // As far as it reaches whichever way it lies.
    const r = Math.hypot(...size.slice(0, kind === "box" ? 3 : kind === "sphere" ? 1 : 2));
    add([pos[0] - r, pos[1] - r, Math.max(floorZ, pos[2] - r)]);
    add(pos.map((v) => v + r));
  }
  return min[0] <= max[0] ? { min, max } : { min: [-40, -40, floorZ], max: [40, 40, floorZ + 80] };
}

const within = (v: number, least: number, most: number) => Math.min(most, Math.max(least, v));

/** What a push or a pull is given to move what it moves, beside the part's own length, mm. */
const RUN = 90;

/** What holds back a thing that has slid, tipped and rolled off a board, as a share of its weight: about half of what a plain slide would. */
const HELD = 0.2;
/** No thing of a place is put farther off than this for what comes off a board, mm. */
const FARTHEST = 900;
/** The most that is asked for of what a trial is given, by its program or its slider. */
const most = (given: number | null | undefined, { slider }: DeclaredTrial) => Math.max(...[given, slider?.min, slider?.max].map((v) => Math.abs(v ?? 0)));
/** How steep `trial` can be set, degrees. */
const steepest = (trial: DeclaredTrial) => Math.min(90, most(trial.targetDeg, trial));

type Scene = Pick<CompiledPhysicsScene, "floorZ" | "trials"> & Partial<Omit<CompiledPhysicsScene, "laid">>;

/** How near the things of a place come to what stands `size` large among them. */
const nearOf = (size: number) => within(size * 0.2, 26, 90);
/** How far behind the clear floor a room's wall stands, of the places that have one near enough for the part to get there. */
const farBehind = (size: number) => within(size * 1.1, 330, 640);
const WALLS: Partial<Record<SettingKind, (size: number) => number>> = {
  desk: farBehind,
  kitchen: farBehind,
  workbench: farBehind,
  // No deeper than what is tried needs, so all that stands on it is in the way of that.
  shelf: (size) => Math.max(26, nearOf(size) * 0.6),
};

/** The wall behind what is tried where `laid` says; none where the place has none near. */
const wallOf = ({ at, room }: Laid): Wall | undefined => (room.back ? { at: [at[0], at[1] + room.hy + room.back, at[2]], toward: [0, -1, 0] } : undefined);

/** The board `trial` puts under all that stands in `bounds`, as the solver lays it; none where nothing leans or shakes, or a fixed base tilts directly. */
function boardOf(scene: Scene, { min, max }: Bounds, trial: DeclaredTrial): Board | null {
  if ((trial.action !== "tilt" && trial.action !== "shake") || targetOf({ bodies: [], props: [], joints: [], ...scene } as Partial<CompiledPhysicsScene> as CompiledPhysicsScene, trial).body?.fixed) return null;
  const [x, y] = trial.dir ?? [1, 0];
  const long = Math.hypot(x, y);
  return boardUnder([...min, ...max], scene.floorZ, long > 1e-6 ? [x / long, y / long, 0] : [1, 0, 0], trial.action === "tilt");
}

/** Where the place `scene` is tried in is laid round all that stands in `bounds` and all that is given room there; round what hangs on `wall`, against that. */
function layOut({ bounds, wall, ...scene }: { bounds: Bounds } & Scene): Laid {
  const [{ min, max }, { floorZ, trials }] = [bounds, scene];
  const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1);
  // The wall's own way round: what looks along +Y from who looks, seen from above.
  const turn = wall ? (Math.atan2(wall.toward[0], -wall.toward[1]) * 180) / Math.PI : 0;
  const [c, s] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
  const middle = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2] as const;
  const half = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2] as const;
  let [hx, hy] = [Math.abs(c) * half[0] + Math.abs(s) * half[1], Math.abs(s) * half[0] + Math.abs(c) * half[1]];
  let [left, right, front, behind] = [hx, hx, hy, hy];
  const back = WALLS[scene.setting ?? "studio"]?.(size) ?? 0;
  for (const trial of trials) {
    const { action, dir } = trial;
    if (!dir || (action !== "push" && action !== "pull" && action !== "slide")) continue;
    const [x, y] = [dir[0] * c + dir[1] * s, -dir[0] * s + dir[1] * c];
    const run = action === "slide" ? most(trial.targetMm, trial) : RUN + Math.min(size, 160) * 0.4;
    // What is slid back a long way goes to the wall, and the wall no further off for it.
    if (action === "slide" && y > 0 && back) {
      behind = Math.max(behind, hy + y * Math.min(run, RUN) - back);
      continue;
    }
    if (x > 0) right = Math.max(right, hx + x * run);
    else left = Math.max(left, hx - x * run);
    if (y > 0) behind = Math.max(behind, hy + y * run);
    else front = Math.max(front, hy - y * run);
  }
  const run: [number, number] = [0, 0];
  for (const trial of trials) {
    const board = boardOf(scene, bounds, trial);
    if (!board) continue;
    const tall = max[2] - min[2];
    // Past its low end goes what slides or falls off it, about as far as that is high.
    const past = board.lip ? RUN + Math.min(260, tall) : 0;
    if (board.lip) {
      // It gets as far as what holds it back takes to use up what it fell, from the board's top and from standing.
      const gets = Math.min(FARTHEST, (2 * board.half[0] * Math.sin((steepest(trial) * Math.PI) / 180) + tall / 2) / HELD);
      const x = board.dir[0] * c + board.dir[1] * s;
      const side = x > 0 ? 1 : 0;
      run[side] = Math.max(run[side], (gets - past) * Math.abs(x));
    }
    const [ax, ay] = [board.dir[0], board.dir[1]];
    for (const along of [-board.half[0], board.half[0] + past])
      for (const across of [-board.half[1], board.half[1]]) {
        const [px, py] = [board.at[0] + ax * along - ay * across - middle[0], board.at[1] + ay * along + ax * across - middle[1]];
        const [x, y] = [px * c + py * s, -px * s + py * c];
        [left, right] = [Math.max(left, -x), Math.max(right, x)];
        [front, behind] = [Math.max(front, -y), Math.max(behind, y)];
      }
  }
  const rise = Math.max(0, ...trials.map((trial) => (trial.action === "lift" || trial.action === "drop" ? most(amountOf(trial).value, trial) : 0)));
  const [mx, my] = [(right - left) / 2, (behind - front) / 2];
  hx = Math.max(44, (left + right) / 2);
  hy = Math.max(34, (front + behind) / 2);
  // Along the wall as far as the part is, and against it; anywhere else, under the part.
  const [across, deep] = [middle[0] * c + middle[1] * s + mx, wall ? -wall.at[0] * s + wall.at[1] * c : middle[1] + my];
  return {
    at: [across * c - deep * s, across * s + deep * c, floorZ],
    turn,
    room: { hx, hy, run, tall: Math.max(20, max[2] - floorZ), rise, near: nearOf(size), back, size },
  };
}

/** The place of `scene` as it starts, and the wall in it: `hung`, where it hangs on one; `host`, where a fixed desk/table/shelf edge anchors the room. */
export function placeOf(scene: Scene & Parameters<typeof boundsOf>[0], hung?: Wall, host?: MountedHost): { laid: Laid; wall?: Wall } {
  if (host) {
    const bounds = boundsOf(scene);
    const turn = (Math.atan2(host.outward[0], -host.outward[1]) * 180) / Math.PI;
    const sMid = 0.5 * (host.sMin + host.sMax);
    const at: Vec3 = host.dAxis === 0 ? [host.dFront, sMid, host.zMax] : [sMid, host.dFront, host.zMax];
    const size = Math.max(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2], 120);
    const hx = Math.max(90, 0.5 * (host.sMax - host.sMin) + 45);
    // Keep desktop props cleanly behind the front bevel edge while aligning the far wall with the rear desk edge.
    const hy = host.kind === "shelf" ? 70 : 210;
    const back = Math.max(host.kind === "shelf" ? 180 : 300, host.depthMm - hy);
    const tall = Math.max(80, bounds.max[2] - host.zMax + 60);
    const laid: Laid = {
      at,
      turn,
      room: { hx, hy, run: [0, 0], tall, rise: 0, near: nearOf(size), back, size },
    };
    const [c, s] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
    const wallDist = hy + back;
    const wall: Wall = {
      at: [at[0] - s * wallDist, at[1] + c * wallDist, at[2]],
      toward: [s, -c, 0],
    };
    return { laid, wall };
  }
  const laid = layOut({ ...scene, bounds: boundsOf(scene), ...(hung ? { wall: hung } : {}) });
  const wall = hung ?? wallOf(laid);
  return { laid, ...(wall ? { wall } : {}) };
}
