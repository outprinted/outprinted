import type { Vec3 } from "./types";

/**
 * The surface a part stands on, as an action leans or shakes it. The solver
 * stays in the surface's own frame, where its floor never moves: a lean turns
 * the pull of gravity, and a shake adds the surface's own acceleration to it,
 * which is the same motion seen from the surface. What is drawn is then put
 * back into the room (`roomFrom`), so the surface is seen to lean while the
 * camera, the light and the pointer stay where they are.
 */

const RAD = Math.PI / 180;

/** The board a part stands on while its surface moves: what is drawn under it, and at its foot the lip that stops what slides down. mm, in the surface's frame. */
export interface Board {
  /** Drawn under the part. Not where a fixed base leans directly. */
  drawn: boolean;
  /** The middle of its top. */
  at: Vec3;
  /** The way down, level, and half its length that way and across. */
  dir: Vec3;
  half: [along: number, across: number];
  thick: number;
  /** What it stands on, across its underside: two battens, by how far the middle of each is from `at` along `dir`, the high one first, how wide they are and how far short of the board's sides they end. */
  battens: { at: [high: number, low: number]; wide: number; short: number } | null;
  /** How far its top is over the table: its own thickness, and its battens'. */
  stands: number;
  /** How high its lip stands, and how thick that is; a board that only shakes has none. */
  lip: { high: number; thick: number } | null;
}

/** Where the surface is now: how far it leans down along `board.dir`, and how far a shake has it along `shakeDir`. */
export interface SurfaceNow {
  board: Board;
  leanDeg: number;
  shakeMm: number;
  shakeDir: Vec3;
}

/** Height of the battens under a board, leaving room for its folding leg hinges, mm. */
const BATTEN_HIGH = 12;
/** How far a board overhangs its battens: small enough that its foot stays off the table at steep lean angles, mm. */
const HANGS = 4;

/** The board for what stands in `box` (low corner, high corner), leaning down along `dir`, with room to slide down it. */
export function boardUnder(box: readonly number[], floorZ: number, dir: Vec3, leans: boolean): Board {
  const spans = [box[3]! - box[0]!, box[4]! - box[1]!] as const;
  const along = (Math.abs(dir[0]) * spans[0] + Math.abs(dir[1]) * spans[1]) / 2;
  const across = (Math.abs(dir[1]) * spans[0] + Math.abs(dir[0]) * spans[1]) / 2;
  const edge = Math.max(10, Math.min(28, (along + across) * 0.16));
  const wide = Math.max(12, Math.min(20, (along + across) * 0.15));
  // Keep what stands on the board between its battens so the board does not tip up under it.
  const end = Math.max(edge, HANGS + wide + 4 - along);
  const run = leans ? Math.max(36, Math.min(130, along * 1.1)) : end;
  const lip = leans ? { high: Math.max(5, Math.min(12, (box[5]! - box[2]!) * 0.14)), thick: 5 } : null;
  const shift = (run - end) / 2;
  const half: Board["half"] = [along + (run + end) / 2 + (lip ? lip.thick / 2 : 0), across + edge];
  const thick = Math.max(5, Math.min(10, (along + across) * 0.09));
  const batten = half[0] - HANGS - wide / 2;
  return {
    drawn: true,
    at: [(box[0]! + box[3]!) / 2 + dir[0] * shift, (box[1]! + box[4]!) / 2 + dir[1] * shift, floorZ],
    dir,
    half,
    thick,
    battens: { at: [-batten, batten], wide, short: Math.min(12, half[1] * 0.08) },
    stands: thick + BATTEN_HIGH,
    lip,
  };
}

/** What a fixed base leans about when tilted directly: the edge of its own foot, `box` being the box round it. */
export function baseOf(box: readonly number[], dir: Vec3): Board {
  const at: Vec3 = [(box[0]! + box[3]!) / 2, (box[1]! + box[4]!) / 2, box[2]!];
  return { drawn: false, at, dir, half: [(Math.abs(dir[0]) * (box[3]! - box[0]!) + Math.abs(dir[1]) * (box[4]! - box[1]!)) / 2, 0], thick: 0, battens: null, stands: 0, lip: null };
}

/** The turn that takes the surface's frame to the room's: up leans towards `dir` by `deg`. Row by row, 3x3. */
function turn(dir: Vec3, deg: number): number[] {
  // About z × dir, so what lies along `dir` goes down.
  const [ax, ay] = [-dir[1], dir[0]];
  const [c, s] = [Math.cos(deg * RAD), Math.sin(deg * RAD)];
  return [c + ax * ax * (1 - c), ax * ay * (1 - c), ay * s, ax * ay * (1 - c), c + ay * ay * (1 - c), -ax * s, -ay * s, ax * s, c];
}

/** Where what is in the surface's frame is in the room, a 3x4 matrix, row by row, mm: up on the board, which turns about the edge that is on the table at its foot. */
export function roomFrom({ board, leanDeg, shakeMm, shakeDir }: SurfaceNow): number[] {
  const r = turn(board.dir, leanDeg);
  const out = board.battens ? board.battens.at[1] + board.battens.wide / 2 : board.half[0];
  const foot: Vec3 = [board.at[0] + board.dir[0] * out, board.at[1] + board.dir[1] * out, board.at[2] - board.stands];
  const rows = [0, 1, 2].map((k) => {
    const row = r.slice(k * 3, k * 3 + 3);
    const held = foot[k]! - (row[0]! * foot[0] + row[1]! * foot[1] + row[2]! * foot[2]);
    return [...row, held + shakeDir[k]! * shakeMm + (k === 2 ? board.stands : 0)];
  });
  return rows.flat();
}

/** The pull in the surface's frame while it leans and shakes: `gravity` of the room turned into it, less what the surface itself speeds up by, m/s². */
export function pullOn(gravity: Vec3, dir: Vec3, leanDeg: number, shakeDir: Vec3, shakeMps2: number): Vec3 {
  const r = turn(dir, leanDeg);
  return [0, 1, 2].map((k) => r[k]! * gravity[0] + r[k + 3]! * gravity[1] + r[k + 6]! * gravity[2] - shakeDir[k]! * shakeMps2) as Vec3;
}

/** How far a shake of `mm` either way, `hz` times a second, for `lasts` s has the surface at `t` s. It starts and ends at rest. */
export function shakeAt(t: number, mm: number, hz: number, lasts: number): number {
  if (t <= 0 || t >= lasts) return 0;
  const ends = Math.min(1, t / 0.2, (lasts - t) / 0.2);
  const swell = ends * ends * ends * (ends * (6 * ends - 15) + 10);
  return mm * swell * Math.sin(2 * Math.PI * hz * t);
}

/** What the surface speeds up by at `t` in that shake, m/s². */
export function shakePull(t: number, mm: number, hz: number, lasts: number): number {
  const h = 1e-4;
  return (shakeAt(t + h, mm, hz, lasts) - 2 * shakeAt(t, mm, hz, lasts) + shakeAt(t - h, mm, hz, lasts)) / (h * h) / 1000;
}
