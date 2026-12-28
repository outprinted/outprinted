/** Round steps along an axis: 1, 2 or 5 of a ten, about `count` of them over `lo` to `hi`. */
function stepOf(lo: number, hi: number, count: number): number {
  const rough = (hi - lo) / count;
  const ten = 10 ** Math.floor(Math.log10(rough));
  // A hair under the next one, 0.2 divided out as 0.19999999999999998, is it.
  const over = rough / ten;
  return ten * (over <= 1.0001 ? 1 : over <= 2.0001 ? 2 : over <= 5.0001 ? 5 : 10);
}

/** The round numbers from `lo` to `hi`, `step` apart. */
function ticksOf(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}

const onStep = (offset: number, step: number) => {
  const k = offset / step;
  return Math.abs(k - Math.round(k)) < 1e-6;
};

/** The step both the slider and chart scrubbing quantize to over `lo` to `hi`, refined along clean 1-2-5 steps so `start` sits on the grid. */
export function scrubStep(lo: number, hi: number, start?: number): number {
  const base = stepOf(0, hi - lo, 120);
  if (start === undefined || !Number.isFinite(start)) return base;
  const offset = start - lo;
  if (onStep(offset, base)) return base;
  let ten = 10 ** Math.floor(Math.log10(base));
  for (let decade = 0; decade < 4; decade++, ten /= 10) {
    for (const m of [5, 2, 1]) {
      const candidate = Number((m * ten).toPrecision(12));
      if (candidate >= base) continue;
      if (onStep(offset, candidate)) return candidate;
    }
  }
  return base;
}

/** Snap `v` onto the slider's step grid between `lo` and `hi`, keeping both ends reachable even when `hi - lo` is not a whole multiple of `step`. */
export function snapToStep(v: number, lo: number, hi: number, start?: number): number {
  if (v <= lo) return lo;
  if (v >= hi) return hi;
  const step = scrubStep(lo, hi, start);
  const snapped = lo + Math.round((v - lo) / step) * step;
  if (snapped >= hi - step * 1e-6) return hi;
  if (snapped + step > hi && Math.abs(hi - v) <= Math.abs(v - snapped)) return hi;
  return Number(Math.max(lo, snapped).toPrecision(12));
}

/** X-axis ticks over `lo` to `hi` within `plotWidth` px: always includes both ends and adds round interior ticks that leave breathing room. */
export function xTicksOf(lo: number, hi: number, plotWidth: number): number[] {
  if (hi <= lo || plotWidth <= 0) return [lo];
  const format = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 6 });
  const labelW = (v: number) => 6.4 * format(v).length;
  const px = (v: number) => ((v - lo) / (hi - lo)) * plotWidth;
  const loEnd = labelW(lo) + 8;
  const hiStart = plotWidth - labelW(hi) - 8;
  const step = stepOf(lo, hi, Math.max(3, Math.round(plotWidth / 56)));
  const out = [lo];
  let rightMost = loEnd;
  for (const v of ticksOf(lo, hi, step)) {
    if (v <= lo + (hi - lo) * 1e-9 || v >= hi - (hi - lo) * 1e-9) continue;
    const half = labelW(v) / 2;
    const x = px(v);
    if (x - half >= rightMost && x + half <= hiStart) {
      out.push(v);
      rightMost = x + half + 8;
    }
  }
  out.push(hi);
  return out;
}

/** A limit this many times past the most a value reaches is said at the chart's edge, not drawn to: the value would lie flat along the foot. */
const FAR = 3;

export interface Up {
  lo: number;
  hi: number;
  ticks: number[];
  /** The limit is past what is drawn: up, or down. */
  off?: "up" | "down";
}

/** Over the most it draws there is this much air, of its height, where a whole step more would leave it empty. */
const AIR = 0.12;

/** What a value's chart goes from and to: from nothing where it is all on one side of it, and to its limit where that is near. */
export function upOf(values: ReadonlyArray<number | null>, limit: { value: number } | undefined, count: number): Up {
  const real = values.filter((v) => v !== null);
  let [lo, hi] = [Math.min(...real), Math.max(...real)];
  // A value that only shifts a little far from nothing (a temperature from 293 to 301) is drawn over its own range.
  const wide = hi - lo;
  if (lo >= 0 && lo < 3 * wide) lo = 0;
  if (hi <= 0 && -hi < 3 * wide) hi = 0;
  if (hi === lo) [lo, hi] = lo > 0 ? [0, 1.25 * hi] : hi < 0 ? [1.25 * lo, 0] : [0, 1];
  let off: Up["off"];
  if (limit) {
    const room = FAR * (hi - lo);
    if (limit.value > lo + room) off = "up";
    else if (limit.value < hi - room) off = "down";
    else [lo, hi] = [Math.min(lo, limit.value), Math.max(hi, limit.value * (limit.value > hi ? 1.06 : 1))];
  }
  const step = stepOf(lo, hi, count);
  // Nothing added turns the -0 a rounding up leaves into 0.
  const from = Math.floor(lo / step + 1e-9) * step + 0;
  const to = Math.min(Math.ceil(hi / step - 1e-9) * step + 0, hi > 0 ? hi + AIR * (hi - from) : 0);
  return { lo: from, hi: to, ticks: ticksOf(from, to, step), ...(off ? { off } : {}) };
}

/** A place for some words on a chart, px. */
export interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const over = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Whether the line from one point to another goes through `r`. */
function crosses([ax, ay]: readonly [number, number], [bx, by]: readonly [number, number], r: Rect): boolean {
  let [from, to] = [0, 1];
  for (const [a, b, lo, hi] of [[ax, bx, r.left, r.right], [ay, by, r.top, r.bottom]] as const) {
    if (a === b) {
      if (a <= lo || a >= hi) return false;
      continue;
    }
    const [s, t] = [(lo - a) / (b - a), (hi - a) / (b - a)];
    from = Math.max(from, Math.min(s, t));
    to = Math.min(to, Math.max(s, t));
  }
  return from < to;
}

/** Of some places for words, the first that lies on the least: on other words, or on the lines drawn through each of `lines`. */
export function clearest(places: readonly Rect[], words: readonly Rect[], lines: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): number {
  const on = places.map((r) => 100 * words.filter((w) => over(r, w)).length + lines.flatMap((line) => line.filter((p, i) => i > 0 && crosses(line[i - 1]!, p, r))).length);
  return on.indexOf(Math.min(...on));
}
