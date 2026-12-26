/**
 * Where everything waits on the bench: each kind of thing in its own neat
 * rows, round the room kept in the middle for what is put together. What is
 * bought lies in front, what the person made behind and beside it, and what
 * stands tall behind what is low, so the camera at the front sees it all.
 */

/** Some things of one kind, each as wide, deep and tall as it lies. */
export interface Block {
  sizes: Array<readonly [number, number, number]>;
  /** Set in front of the work rather than behind it. */
  front: boolean;
  /** The last step during which any of it still waits. */
  till: number;
}

/** What is looked at in a step: a stretch of the bench or a block of it, how high the work there begins, and where from, degrees round from the front and up. */
export interface Sight {
  step: number;
  of: Flat | number;
  low: number;
  turn: number;
  rise: number;
}

/** A stretch of the bench, seen from above. */
export interface Flat {
  min: readonly [number, number];
  max: readonly [number, number];
}

/** Room between one thing and the next, as a share of its size, and between one kind and another, mm. */
const BESIDE = 0.35;
const APART = 12;
/** How far round the camera goes as it looks, degrees: what is kept clear for it at its start is clear at its end. */
const ROUND = [0, 9, 18];

/** Whether something as high as `height` over this stretch of the bench stands between the eye and what is looked at. */
function hides({ min, max }: Flat, height: number, of: Flat, { low, turn, rise }: Sight): boolean {
  const far = (height - low) / Math.tan((Math.max(rise, 5) * Math.PI) / 180);
  if (far <= 0) return false;
  return ROUND.some((round) => {
    const a = ((turn + round) * Math.PI) / 180, toward = [Math.sin(a), -Math.cos(a)];
    let [from, to] = [0, far];
    for (const k of [0, 1]) {
      // The stretch, moved toward the eye as far as this reaches up into its view.
      const [lo, hi, d] = [min[k]! - of.max[k]!, max[k]! - of.min[k]!, toward[k]!];
      if (Math.abs(d) < 1e-6) {
        if (lo > 0 || hi < 0) return false;
        continue;
      }
      from = Math.max(from, Math.min(lo / d, hi / d));
      to = Math.min(to, Math.max(lo / d, hi / d));
    }
    return from < to;
  });
}

/** Where each thing's middle goes, block by block, clear of `keep`, of what else is `clear`ed for hands and tools, out of the way of what is `looked` at while it waits, and on a mat of this half-width and half-depth where they fit it; and how far out they reach. */
export function laidOut(blocks: readonly Block[], keep: Flat, clear: readonly Flat[], looked: readonly Sight[], mat: readonly [number, number]): { at: Array<Array<[number, number]>>; reach: [number, number] } {
  const rows = blocks.map(({ sizes, front }, b) => {
    const [w, d, h] = [0, 1, 2].map((k) => Math.max(...sizes.map((s) => s[k]!))) as [number, number, number];
    const step = [w + Math.max(3, Math.min(14, w * BESIDE)), d + Math.max(3, Math.min(14, d * BESIDE))];
    // As near to twice as wide as deep as the count allows: a row, for a few.
    const across = Math.max(1, Math.min(sizes.length, sizes.length <= 6 && w < 40 ? sizes.length : Math.ceil(Math.sqrt((sizes.length * 2 * step[1]!) / step[0]!))));
    const deep = Math.ceil(sizes.length / across);
    return { b, front, height: h, step, across, deep, size: [across * step[0]! - (step[0]! - w), deep * step[1]! - (step[1]! - d)] as [number, number] };
  });
  const taken: Flat[] = [keep, ...clear];
  const placed = new Map<number, Flat>();
  /** Whether a block would stand in front of what is looked at while it waits, or behind one that does. */
  const unseen = (b: number, at: Flat): boolean =>
    looked.some((sight) => {
      const of = typeof sight.of === "number" ? (sight.of === b ? at : placed.get(sight.of)) : sight.of;
      if (!of) return false;
      const stand = (o: number, on: Flat) => o !== sight.of && sight.step <= blocks[o]!.till && hides(on, rows[o]!.height, of, sight);
      return stand(b, at) || (sight.of === b && [...placed].some(([o, on]) => stand(o, on)));
    });
  const at: Array<Array<[number, number]>> = blocks.map(() => []);
  const reach: [number, number] = [Math.max(-keep.min[0], keep.max[0]), Math.max(-keep.min[1], keep.max[1])];
  const largest = [...rows].sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1]);
  for (const row of largest) {
    const [w, d] = row.size;
    const step = Math.max(4, Math.min(w, d) / 3);
    let best: { x: number; y: number; cost: number } | undefined;
    // Looked for further out each time, where the mat has no room left.
    for (let out = 1; !best && out < 40; out *= 1.35) {
      const half = [mat[0] * out - 8, mat[1] * out - 8];
      for (let y = -half[1]! + d / 2; y <= half[1]! - d / 2; y += step) {
        for (let x = -half[0]! + w / 2; x <= half[0]! - w / 2; x += step) {
          if (taken.some((t) => x - w / 2 - APART < t.max[0] && x + w / 2 + APART > t.min[0] && y - d / 2 - APART < t.max[1] && y + d / 2 + APART > t.min[1])) continue;
          if (unseen(row.b, { min: [x - w / 2, y - d / 2], max: [x + w / 2, y + d / 2] })) continue;
          const near = Math.hypot(x / 1.35, y);
          // Low things of the shop's in front, the person's own pieces beside and behind; a tall one never in front of the work.
          const wrong = row.front && row.height < 30 ? Math.max(0, y - keep.min[1]) * 0.9 : Math.max(0, -y) * (0.5 + row.height / 40);
          const cost = near + wrong + 0.04 * Math.abs(x + (row.front ? 40 : -20));
          if (!best || cost < best.cost) best = { x, y, cost };
        }
      }
    }
    const { x, y } = best ?? { x: 0, y: reach[1] + d };
    const on: Flat = { min: [x - w / 2, y - d / 2], max: [x + w / 2, y + d / 2] };
    taken.push(on);
    placed.set(row.b, on);
    reach[0] = Math.max(reach[0], Math.abs(x) + w / 2 + 8);
    reach[1] = Math.max(reach[1], Math.abs(y) + d / 2 + 8);
    const n = blocks[row.b]!.sizes.length;
    at[row.b] = Array.from({ length: n }, (_, k) => {
      const line = Math.floor(k / row.across), inLine = Math.min(row.across, n - line * row.across);
      return [x + ((k % row.across) - (inLine - 1) / 2) * row.step[0]!, y + (line - (row.deep - 1) / 2) * row.step[1]!];
    });
  }
  return { at, reach };
}
