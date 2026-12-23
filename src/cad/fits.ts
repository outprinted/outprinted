import { fmt } from "@platform/shared/fmt.ts";
import type { FitMapStats, FitPair } from "./shared";

// The engine's bounds, mm (engine/cad/fit.hpp): a surface deeper inside a
// bought part than INTO goes into it, one up to TOUCH from it touches it,
// and the map tells of two up to FIT_REACH apart.
const INTO = 0.02;
const TOUCH = 0.05;
export const FIT_REACH = 0.5;

/** How many of the pairs the agent's look tells of, past which it says how many more. */
const MOST = 6;

/** A pair as the fit map tells of it: the tightest of `alike` by those names. */
export type FitTold = FitPair & { alike: number };

/** A printed piece and a bought part at their tightest, in words, and `where` after the place it names: "lid is 0.92 mm inside LED ring". */
export function fitSaid({ printed, bought, gap, buried, pressed }: FitPair, where = ""): string {
  const said = buried
    ? `${bought} lies wholly inside ${printed}${where}, ${fmt(-gap)} mm under its surface, with no room made for it`
    : gap < -INTO
      ? `${printed} is ${fmt(-gap)} mm inside ${bought}${where}`
      : gap <= TOUCH
        ? `${printed} touches ${bought}${where}`
        : `${printed} is ${fmt(gap)} mm from ${bought}${where}`;
  return pressed ? `${said}, a press fit as marked` : said;
}

/** Whether a printed piece and a bought part at their tightest are a fault: one goes into the other, and the program marks neither a press fit. */
export const clashes = (pair: FitPair): boolean => !pair.pressed && (!!pair.buried || pair.gap < -INTO);

/**
 * What the fit map tells of: each printed piece and bought part within reach
 * at their tightest, a piece and bought parts of one name once, by the
 * tightest of them, so that a board's eight screws are one; or where none is
 * within reach, the nearest two, `far`.
 */
export function fitTold({ pairs }: FitMapStats): { told: FitTold[]; far: boolean } {
  const near = pairs.filter((p) => p.buried || p.gap <= FIT_REACH);
  if (!near.length) return { told: pairs.slice(0, 1).map((p) => ({ ...p, alike: 1 })), far: true };
  const named = new Map<string, FitTold>();
  for (const pair of near) {
    const key = `${pair.printed}\n${pair.bought}`;
    const was = named.get(key);
    named.set(key, { ...(was && !tighter(pair, was) ? was : pair), alike: (was?.alike ?? 0) + 1 });
  }
  return { told: [...named.values()].sort((a, b) => (tighter(a, b) ? -1 : tighter(b, a) ? 1 : 0)), far: false };
}

/** Whether `a` is the worse fit: buried where `b` is not, or else the tighter. */
const tighter = (a: FitPair, b: FitPair) => (!!a.buried !== !!b.buried ? !!a.buried : a.gap < b.gap);

/** `stats` with each pair of a piece in `pressed` (tree.ts pressedOf) marked a press fit, which goes in by design. */
export const pressedIn = (stats: FitMapStats, pressed: ReadonlySet<string>): FitMapStats =>
  pressed.size ? { ...stats, pairs: stats.pairs.map((p) => (pressed.has(p.printed) || pressed.has(p.bought) ? { ...p, pressed: true as const } : p)) } : stats;

/** The fit map's figures as the agent's look says them under `head`, what it maps: what it tells of (`fitTold`), a line each, then its printed surface by gap. */
export function fitNotes(stats: FitMapStats, head: string): string[] {
  const { told, far } = fitTold(stats);
  const line = (p: FitTold) => `${fitSaid(p, ` at (${p.at.join(", ")})`)}${p.alike > 1 ? `, the tightest of ${p.alike} by those names` : ""}`;
  const pairs = far
    ? [`${head}: nothing within ${FIT_REACH} mm${told[0] ? `; the nearest, ${line(told[0])}` : ""}`]
    : [`${head}, each two within ${FIT_REACH} mm at their tightest:`, ...told.slice(0, MOST).map(line), ...(told.length > MOST ? [`… and ${told.length - MOST} more, none tighter`] : [])];
  return [
    ...pairs,
    `surface area by gap: ${stats.interferingAreaMm2} mm² interfering (red, < -${INTO} mm) · ${stats.touchingAreaMm2} mm² touching (amber, -${INTO}..${TOUCH} mm) · ${stats.closeFitAreaMm2} mm² close fit (green, ${TOUCH}..${FIT_REACH} mm) · ${stats.clearAreaMm2} mm² clear (blue, > ${FIT_REACH} mm)`,
  ];
}
