/**
 * Smooth motion ramps and minimum-jerk carry trajectories in solver time, so
 * pause, slow motion, and headless runs step identically.
 */

/** How long something set going takes to get up to its speed, and to come to rest from it, s. */
const SOFT = 0.25;

/** How fast something taken along at `speed` goes, `t` s after it set off and with `left` to go: it gathers speed and loses it as softly. */
export function softly(speed: number, t: number, left: number): number {
  const gathering = Math.min(1, t / SOFT);
  // Never quite still short of its end, or it would not get there.
  return Math.max(speed * 0.02, Math.min(speed * gathering * gathering * (3 - 2 * gathering), Math.sqrt((2 * speed * left) / SOFT)));
}

/** How long that takes over `far`, s, or a little more. */
export const softlyTakes = (far: number, speed: number) => far / speed + SOFT * 1.2;

/** A way something is carried: `far` mm, `speed` mm/s at its fastest, held there for `beat` ms, and brought `back` or not. */
export interface Way {
  far: number;
  speed: number;
  beat: number;
  back: boolean;
}

/** Default carry speed over `far` mm when none is given, mm/s. */
export const carrySpeed = (far: number) => Math.min(600, 150 + far);

/** Least jerk over `far` mm at `speed` mm/s at its fastest, ms. */
const legMs = ({ far, speed }: Pick<Way, "far" | "speed">) => Math.max(320, (1.875 * far * 1000) / speed);

/** Where on its way it is after `ms`: how far, how fast (mm/s), and whether that is the end of it. What was brought back is set down for a moment before release. */
export function onItsWay(way: Way, ms: number): { mm: number; mmps: number; over: boolean } {
  const leg = legMs(way);
  const at = (t: number) => ({ mm: way.far * t * t * t * (10 - 15 * t + 6 * t * t), mmps: (way.far * 30 * t * t * (1 - t) * (1 - t) * 1000) / leg });
  if (ms < leg) return { ...at(ms / leg), over: false };
  if (ms < leg + way.beat) return { mm: way.far, mmps: 0, over: false };
  if (!way.back) return { mm: way.far, mmps: 0, over: true };
  const down = 1 - (ms - leg - way.beat) / leg;
  if (down > 0) return { mm: at(down).mm, mmps: -at(down).mmps, over: false };
  return { mm: 0, mmps: 0, over: ms > wayMs(way) };
}

export const wayMs = (way: Way) => (way.back ? 2 * legMs(way) + way.beat + 150 : legMs(way) + way.beat);
