import type { Shot, V3 } from "./director";

/**
 * Where the camera stands for a shot: far enough back that all of its box
 * shows on a stage of this shape, over the dock at its foot. Shots are mixed
 * as a way round and a distance, so the camera swings from one to the next
 * rather than cutting through the bench.
 */

export interface Eye {
  from: V3;
  to: V3;
}

export interface Frame {
  /** Width over height. */
  aspect: number;
  /** The camera's upright field of view, degrees. */
  fov: number;
  /** The share of the stage's height the dock takes at its foot, and the share kept clear at its top. */
  foot: number;
  head: number;
}

/** The share of the stage's width a shot fills. */
const WIDE = 0.86;

/** A shot as the camera takes it: what it turns about, how far off, and which way round and up, degrees. */
interface Stand {
  about: V3;
  away: number;
  turn: number;
  rise: number;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The camera's own axes at a turn and a rise: toward it, to its right, and up. */
function axes(turn: number, rise: number): { back: V3; right: V3; up: V3 } {
  const [a, b] = [(turn * Math.PI) / 180, (Math.min(86, Math.max(-20, rise)) * Math.PI) / 180];
  const back: V3 = [Math.sin(a) * Math.cos(b), -Math.cos(a) * Math.cos(b), Math.sin(b)];
  const right: V3 = [Math.cos(a), Math.sin(a), 0];
  return { back, right, up: [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]] };
}

/** Where the camera stands to show all of a shot from there, as near as that lets it: each point of it, as far off as it is, inside what the dock and the margins leave. */
function standFor({ box, points, turn, rise }: Shot, { aspect, fov, foot, head }: Frame): Stand {
  const { back, right, up } = axes(turn, rise);
  const tall = Math.tan((fov * Math.PI) / 360), across = tall * aspect * WIDE;
  // How far up and down the clear part of the stage reaches from its middle.
  const [over, under] = [tall * (1 - 2 * head), tall * (1 - 2 * foot)];
  const middle = box.min.map((v, k) => (v + box.max[k]!) / 2) as V3;
  const of = points ?? Array.from({ length: 8 }, (_, i) => [0, 1, 2].map((k) => ((i >> k) & 1 ? box.max[k]! : box.min[k]!)) as V3);
  let [left, rightmost, low, high] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const p of of) {
    const v = p.map((c, k) => c - middle[k]!) as V3, [x, y, near] = [dot(v, right), dot(v, up), dot(v, back)];
    left = Math.min(left, x - near * across);
    rightmost = Math.max(rightmost, x + near * across);
    low = Math.min(low, y - near * under);
    high = Math.max(high, y + near * over);
  }
  const away = Math.max(12, (rightmost - left) / (2 * across), (high - low) / (over + under));
  // In the middle of what is clear, whichever way it has room to spare.
  const [x, y] = [(left + rightmost) / 2, (high - away * over + low + away * under) / 2];
  return { about: middle.map((v, k) => v + right[k]! * x + up[k]! * y) as V3, away, turn, rise };
}

/** The camera's place for some shots, each by its share. */
export function eyeFor(shots: ReadonlyArray<{ shot: Shot; share: number }>, frame: Frame): Eye {
  const mixed = { about: [0, 0, 0] as V3, away: 0, turn: 0, rise: 0 };
  const first = shots[0]?.shot.turn ?? 0;
  for (const { shot, share } of shots) {
    const s = standFor(shot, frame);
    // The short way round.
    const turn = first + ((((s.turn - first + 180) % 360) + 360) % 360) - 180;
    mixed.about = mixed.about.map((v, k) => v + s.about[k]! * share) as V3;
    mixed.away += Math.log(s.away) * share;
    mixed.turn += turn * share;
    mixed.rise += s.rise * share;
  }
  const { back } = axes(mixed.turn, mixed.rise), away = Math.exp(mixed.away);
  return { from: mixed.about.map((v, k) => v + back[k]! * away) as V3, to: mixed.about };
}

/** Between two places of the camera, `s` of the way. */
export const eyeBetween = (a: Eye, b: Eye, s: number): Eye => ({ from: a.from.map((v, k) => v + (b.from[k]! - v) * s) as V3, to: a.to.map((v, k) => v + (b.to[k]! - v) * s) as V3 });
