import { describe, expect, it } from "vitest";
import type { MakingPiece, MakingPlan, PutMove, PutStep } from "../../../cad/making/types";
import { compose, inverse, moved, slid } from "../../../cad/moves";
import { eyeFor, type Frame } from "./camera";
import { type Body, type Box, boxed, type Move, timelineOf, type V3 } from "./director";

/** Where a print stands once made: on the plate of a printer at the mat's left, as the workshop stands one. */
const STATION = { made: slid([-683, -100, 50]), machine: { min: [-765, -258, -30], max: [-345, 242, 330] } as Box, work: { min: [-683, -100, 50], max: [-427, 156, 90] } as Box };
const ROOM = { mat: [225, 150] as const, station: () => STATION };

type Thing = { name: string; process: MakingPiece["process"]; box: [V3, V3] };

/** A plan of boxes: each thing one solid, in order, printed ones on one plate side by side. */
function planOf(things: Thing[], steps: Array<Partial<PutStep> & { moves: PutMove[][] }>, before: string[] = []) {
  const corners = ([a, b]: [V3, V3]): V3[] => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]]);
  const bodies: Body[] = things.map((t, i) => ({ piece: `x:${t.name}`, solids: [i], points: corners(t.box) }));
  const rest = ({ box: [a, b] }: Thing): number[] => slid([-(a[0] + b[0]) / 2, -(a[1] + b[1]) / 2, -a[2]]);
  const names = [...new Set(things.map((t) => t.name))];
  const pieces = names.map((name): MakingPiece => {
    const of = things.map((t, i) => ({ t, i })).filter((x) => x.t.name === name);
    return { id: `x:${name}`, name, count: of.length, process: of[0]!.t.process, copies: of.map((x) => [x.i]), rests: of.map((x) => rest(x.t)) };
  });
  const printed = things.flatMap((t, i) => (t.process === "buy" ? [] : [i]));
  const plan: MakingPlan = {
    build: "b", title: "Test", pieces, before, tools: [], buy: [],
    groups: [{ id: "plate-1", title: "Print", heading: "Make it", process: "print", makes: [...new Set(printed.map((i) => `x:${things[i]!.name}`))].map((id) => ({ id, count: 1 })), plate: 0, bed: [256, 256], how: [], ticks: [], lies: printed.map((solid, k) => ({ solid, move: [...slid([40 + k * 90 - (things[solid]!.box[0][0] + things[solid]!.box[1][0]) / 2, 60, -things[solid]!.box[0][2]])] })) }],
    steps: steps.map((s, k) => ({ number: k + 1, title: `step ${k + 1}`, body: "", takes: [], about: s.moves.flat().flatMap((m) => m.solids), tick: `t${k}`, ...s })),
  };
  return { plan, bodies };
}

/** A box with a lid, two inserts that go into the lid as it lies apart, and two screws from above. */
const BOXED = planOf(
  [
    { name: "body", process: "print", box: [[-30, -20, 0], [30, 20, 30]] },
    { name: "lid", process: "print", box: [[-30, -20, 30], [30, 20, 34]] },
    { name: "insert", process: "buy", box: [[-22, -2, 30], [-18, 2, 33]] },
    { name: "insert", process: "buy", box: [[18, -2, 30], [22, 2, 33]] },
    { name: "screw", process: "buy", box: [[-3, -3, 26], [3, 3, 37]] },
  ],
  [
    { moves: [[{ solids: [2], from: [0, 0, -20], into: 1 }], [{ solids: [3], from: [0, 0, -20], into: 1 }]], up: [0, 0, -1] },
    { moves: [[{ solids: [1, 2, 3], from: [0, 0, 24] }]] },
    { moves: [[{ solids: [4], from: [0, 0, 20], turns: 5, tool: { kind: "hex-key", at: [0, 0, 37], along: [0, 0, 1], sizeMm: 2.5 } }]] },
  ],
  ["Use PETG."],
);

/** The same box, an insert melted into the body as it stands and two into its lid, all in one step; then a cap set on a peg that is put in, both by the last. */
const BOTH = planOf(
  [
    { name: "body", process: "print", box: [[-30, -20, 0], [30, 20, 30]] },
    { name: "lid", process: "print", box: [[-30, -20, 30], [30, 20, 34]] },
    { name: "insert", process: "buy", box: [[-2, -16, 26], [2, -12, 30]] },
    { name: "insert", process: "buy", box: [[-22, -2, 31], [-18, 2, 34]] },
    { name: "insert", process: "buy", box: [[18, -2, 31], [22, 2, 34]] },
    { name: "peg", process: "buy", box: [[-3, 8, 34], [3, 14, 54]] },
    { name: "cap", process: "buy", box: [[-7, 4, 54], [7, 18, 58]] },
  ],
  [
    { moves: [2, 3, 4].map((i) => [{ solids: [i], from: [0, 0, 24], ...(i > 2 ? { into: 1 } : {}), tool: { kind: "soldering-iron", at: [[0, -14, 30], [-20, 0, 34], [20, 0, 34]][i - 2] as V3, along: [0, 0, 1] } }]) },
    { moves: [[{ solids: [1, 3, 4], from: [0, 0, 24] }]] },
    { moves: [[{ solids: [6], from: [0, 0, 20], into: 5 }], [{ solids: [5, 6], from: [0, 0, 24] }]] },
  ],
);

/** A plank that rubber feet are stuck under, turned over for it. */
const PLANK = planOf(
  [
    { name: "plank", process: "print", box: [[-50, -20, 0], [50, 20, 8]] },
    { name: "foot", process: "buy", box: [[-45, -5, -3], [-35, 5, 0]] },
    { name: "foot", process: "buy", box: [[35, -5, -3], [45, 5, 0]] },
  ],
  [{ moves: [[{ solids: [1], from: [0, 0, -20] }], [{ solids: [2], from: [0, 0, -20] }]], up: [0, 0, -1] }],
);

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (v: V3): V3 => v.map((k) => k / Math.hypot(...v)) as V3;
const close = (a: Move, b: Move, by = 1e-6) => a.every((v, i) => Math.abs(v - b[i]!) < by);
/** Where a point is on the stage, from its middle to its edges -1 to 1, seen from where the camera stands at `t`. */
function onStage(line: ReturnType<typeof timelineOf>, t: number, p: V3, frame: Frame): [number, number] {
  const eye = eyeFor(line.shotAt(t).shots, frame);
  const [back, tall] = [unit(minus(eye.from, eye.to)), Math.tan((frame.fov * Math.PI) / 360)];
  const right = unit([-back[1], back[0], 0]);
  const up: V3 = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
  const d = minus(p, eye.from), far = -dot(d, back);
  return [dot(d, right) / (far * tall * frame.aspect), dot(d, up) / (far * tall)];
}
/** The stage of a laptop's window: wide, the dock over its foot. */
const FRAME: Frame = { aspect: 16 / 9, fov: 20, foot: 0.24, head: 0.05 };
const meets = (a: Box, b: Box, by: number) => [0, 1, 2].every((k) => Math.min(a.max[k]!, b.max[k]!) - Math.max(a.min[k]!, b.min[k]!) > by);

describe("the line a plan is played along", () => {
  it("counts what to know, each thing made, what is gathered and each step as one line of steps", () => {
    const line = timelineOf(BOXED.plan, BOXED.bodies, ROOM);
    expect(line.chapters.map((c) => [c.number, c.kind, c.title])).toEqual([
      [1, "before", "Before you start"],
      [2, "make", "Print"],
      [3, "gather", "Gather the other parts"],
      [4, "put", "step 1"],
      [5, "put", "step 2"],
      [6, "put", "step 3"],
    ]);
    line.chapters.slice(1).forEach((c, i) => expect(c.start).toBeCloseTo(line.chapters[i]!.end, 9));
    expect(line.chapters.at(-1)!.end).toBe(line.end);
    expect(line.chapterAt(line.chapters[3]!.start + 0.1).title).toBe("step 1");
    // Nothing to know, and nothing said to be.
    expect(timelineOf(PLANK.plan, PLANK.bodies, ROOM).chapters.map((c) => c.kind)).toEqual(["make", "gather", "put"]);
  });

  it("ends with every part in its place in one whole that stands on the mat the way up it is used", () => {
    for (const { plan, bodies } of [BOXED, PLANK, BOTH]) {
      const line = timelineOf(plan, bodies, ROOM);
      const { bodies: shown } = line.at(line.end);
      for (const b of shown) {
        expect(b.shown).toBe(1);
        expect(close(b.pose, shown[0]!.pose)).toBe(true);
      }
      expect(shown[0]!.pose[10]).toBeCloseTo(1);
      expect(boxed(bodies.flatMap((b) => b.points), shown[0]!.pose).min[2]).toBeCloseTo(0, 6);
    }
  });

  it("is the same picture at a moment however it is come to, so it can be dragged both ways", () => {
    const line = timelineOf(BOXED.plan, BOXED.bodies, ROOM);
    const times = Array.from({ length: 60 }, (_, i) => (i / 59) * line.end);
    const there = times.map((t) => JSON.stringify(line.at(t)));
    const back = [...times].reverse().map((t) => JSON.stringify(line.at(t))).reverse();
    expect(back).toEqual(there);
  });

  it("never jumps, never goes through the mat, and never carries a part through another", () => {
    for (const { plan, bodies } of [BOXED, PLANK, BOTH]) {
      const line = timelineOf(plan, bodies, ROOM);
      let was = line.at(0);
      for (let t = 0; t <= line.end; t += 1 / 60) {
        const now = line.at(t);
        const boxes = now.bodies.map((b, i) => boxed(bodies[i]!.points, b.pose));
        now.bodies.forEach((b, i) => {
          if (!b.shown) return;
          expect(boxes[i]!.min[2], `body ${i} at ${t.toFixed(2)}`).toBeGreaterThan(-0.05);
          if (was.bodies[i]!.shown && t > 3.3) {
            const [x, y] = [moved(b.pose, bodies[i]!.points[0]!), moved(was.bodies[i]!.pose, bodies[i]!.points[0]!)];
            expect(Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]), `body ${i} at ${t.toFixed(2)}`).toBeLessThan(22);
          }
          // What rides or stands with another shares its pose; anything else keeps clear of it but for where it goes in.
          now.bodies.forEach((o, j) => {
            if (j <= i || !o.shown || close(b.pose, o.pose, 1e-3) || along(b.pose, o.pose)) return;
            expect(meets(boxes[i]!, boxes[j]!, 0.5), `bodies ${i} and ${j} at ${t.toFixed(2)}`).toBe(false);
          });
        });
        was = now;
      }
    }
  });

  it("brings what an arm hangs over in from beside it, then down", () => {
    const { plan, bodies } = planOf([{ name: "clamp", process: "print", box: [[0, 0, 0], [60, 20, 20]] }, { name: "cup", process: "print", box: [[8, 0, 20], [28, 20, 35]] }], [{ moves: [[{ solids: [1], from: [0, 0, 12], aside: [-40, 0, 0] }]] }]);
    const line = timelineOf(plan, bodies, ROOM), { start, end } = line.chapters.at(-1)!;
    const off = Array.from({ length: 200 }, (_, i) => {
      const { bodies: [clamp, cup] } = line.at(start + ((i + 1) / 200) * (end - start));
      const by = compose(inverse(clamp!.pose), cup!.pose);
      return [by[3]!, by[11]!] as const;
    });
    const mouth = off.findIndex(([x, z]) => Math.abs(x + 40) < 1 && Math.abs(z - 12) < 0.5);
    expect(mouth).toBeGreaterThan(0);
    // Within the arm's reach it is as high as it was lifted, till it is over its place.
    for (const [x, z] of off.slice(mouth).filter(([x]) => x > -39)) expect(Math.abs(x) < 0.01 || Math.abs(z - 12) < 0.01, `${x}, ${z}`).toBe(true);
    expect(off.at(-1)!.every((v) => Math.abs(v) < 1e-6)).toBe(true);
  });

  it("carries a piece clear of what is still on its way, off the plate and into its place", () => {
    const clear = (kind: string, { plan, bodies }: ReturnType<typeof planOf>) => {
      const line = timelineOf(plan, bodies, ROOM), { start, end } = line.chapters.find((c) => c.kind === kind)!;
      for (let t = start + (kind === "make" ? 5.3 : 0); t < end; t += 1 / 60) {
        const now = line.at(t).bodies, boxes = now.map((b, i) => boxed(bodies[i]!.points, b.pose));
        now.forEach((b, i) => now.forEach((o, j) => {
          if (j <= i || !b.shown || !o.shown || !meets(boxes[i]!, boxes[j]!, 0.5)) return;
          // In its place, or on its one way there.
          const by = compose(inverse(b.pose), o.pose), off = [by[3]!, by[7]!, by[11]!].filter((v) => Math.abs(v) > 0.05);
          expect(off.length, `bodies ${i} and ${j} at ${t.toFixed(2)}`).toBeLessThan(2);
        }));
      }
    };
    // Plates of blocks, some bound for beyond the others or for the other side of them.
    for (const sizes of [[[58, 69, 25], [42, 62, 43], [23, 61, 34], [75, 68, 20], [51, 75, 43]], [[48, 38, 25], [73, 72, 42], [50, 72, 48], [69, 66, 54]], [[58, 50, 37], [46, 57, 51], [77, 48, 48], [79, 59, 31]]])
      clear("make", planOf([{ name: "base", process: "print", box: [[-40, -20, 0], [40, 20, 10]] }, ...sizes.map(([w, d, h], k): Thing => ({ name: `p${k}`, process: "print", box: [[-w! / 2, -d! / 2, 10], [w! / 2, d! / 2, 10 + h!]] }))], [{ moves: [[{ solids: sizes.map((_, k) => k + 1), from: [0, 0, 60] }]] }]));
    // A lever let down, and a pin that comes round it from in front as it does.
    clear("put", planOf(
      [{ name: "base", process: "print", box: [[-40, -20, 0], [40, 20, 10]] }, { name: "lever", process: "print", box: [[-30, -6, 10], [30, 6, 70]] }, { name: "pin", process: "buy", box: [[-4, -25, 40], [4, 25, 48]] }],
      [{ moves: [[{ solids: [1], from: [0, 0, 45] }], [{ solids: [2], from: [0, 70, 0] }]] }],
    ));
  });

  it("lets nothing that waits stand between the eye and what is worked on", () => {
    // A long rack: a jug, a can and two rolls of tape go onto it from above, a rod into its back; and a large lid, set on two posts first, all as tall as it.
    const tall = (name: string, x: number, h: number): Thing => ({ name, process: "buy", box: [[x, -30, 10], [x + 60, 30, 10 + h]] });
    const { plan, bodies } = planOf(
      [{ name: "rack", process: "print", box: [[-160, -45, 0], [160, 45, 10]] }, { name: "rod", process: "buy", box: [[-150, 20, 12], [-140, 60, 24]] }, tall("jug", -130, 130), tall("can", -60, 90), tall("tape", 10, 60), tall("tape", 80, 60)],
      [{ moves: [[{ solids: [1], from: [0, 60, 0] }]] }, { moves: [[{ solids: [5], from: [0, 0, 80] }]] }, { moves: [[{ solids: [4], from: [0, 0, 80] }]] }, { moves: [[{ solids: [3], from: [0, 0, 110] }]] }, { moves: [[{ solids: [2], from: [0, 0, 150] }]] }],
    );
    const line = timelineOf(plan, bodies, ROOM), waits = [[1, 2, 3, 4, 5], [2, 3, 4], [2, 3], [2], []];
    line.chapters.filter((c) => c.kind === "put").forEach((c, k) => {
      const mine = c.step!.about[0]!;
      for (let t = c.start + 1.6; t < c.end; t += 0.2) {
        const now = line.at(t).bodies, { from } = eyeFor(line.shotAt(t).shots, FRAME);
        const { min, max } = boxed(bodies[mine]!.points, now[mine]!.pose);
        for (const i of waits[k]!.filter((w) => w !== mine)) {
          const box = boxed(bodies[i]!.points, now[i]!.pose);
          for (let n = 0; n < 27; n++) {
            const p = [n % 3, Math.floor(n / 3) % 3, Math.floor(n / 9)].map((s, a) => min[a]! + ((max[a]! - min[a]!) * s) / 2) as V3;
            const seen = Array.from({ length: 200 }, (_, s) => p.map((v, a) => v + ((from[a]! - v) * (s + 1)) / 200)).every((q) => q.some((v, a) => v < box.min[a]! || v > box.max[a]!));
            expect(seen, `body ${i} before ${mine} at ${(t - c.start).toFixed(1)}`).toBe(true);
          }
        }
      }
    });
  });

  it("brings a nut into its pocket from beside before it turns, and swings a wrench from flat to flat", () => {
    const { plan, bodies } = planOf(
      [{ name: "deck", process: "print", box: [[-60, -30, 0], [60, 30, 20]] }, { name: "nut", process: "buy", box: [[-30, -6, 4], [-22, 6, 16]] }],
      [{ moves: [[{ solids: [1], from: [10, 0, 0], aside: [0, 0, 50], turns: 4, tool: { kind: "wrench", at: [-26, 0, 10], along: [1, 0, 0], sizeMm: 13 } }]] }],
    );
    const line = timelineOf(plan, bodies, ROOM), c = line.chapters.at(-1)!;
    const at = Array.from({ length: 600 }, (_, i) => line.at(c.start + (i / 599) * (c.end - c.start))).map((p) => {
      const by = compose(inverse(p.bodies[0]!.pose), p.bodies[1]!.pose), middle = moved(by, [-26, 0, 10]);
      return { round: Math.atan2(by[9]!, by[5]!), x: middle[0] + 26, z: middle[2] - 10, tool: p.tool, tip: p.tool && moved(inverse(p.bodies[0]!.pose), [p.tool.pose[3]!, p.tool.pose[7]!, p.tool.pose[11]!]) };
    });
    const mouth = at.findIndex((p) => Math.abs(p.x - 10) < 0.5 && Math.abs(p.z - 50) < 1), home = at.findIndex((p, i) => i > mouth && p.x < 1e-6);
    expect(mouth).toBeGreaterThan(0);
    // Down beside its rod's end, and only from there along it; it turns as it goes along, and clockwise as seen from outside.
    for (const p of at.slice(mouth, home)) expect(p.z < 0.01 || Math.abs(p.x - 10) < 0.5, `${p.x}, ${p.z}`).toBe(true);
    const turns = at.slice(mouth, home + 1).map((p, i, all) => (i ? ((p.round - all[i - 1]!.round + 3 * Math.PI) % (2 * Math.PI)) - Math.PI : 0) / (2 * Math.PI));
    expect(turns.every((v) => v < 1e-6)).toBe(true);
    // The fingers spin it on; the wrench pulls the last half turn, a sixth at a swing, and goes back over the nut between.
    const on = at.filter((p) => p.tool?.shown === 1 && p.x < 5 && p.x > 1e-6 && Math.hypot(...minus(p.tip!, [p.x - 26, 0, 10])) < 0.01);
    const pulled = on.slice(1).map((p, i) => ({ nut: on[i]!.round - p.round, tool: p.tool!.turns - on[i]!.tool!.turns }));
    expect(on.length).toBeGreaterThan(20);
    expect(pulled.reduce((sum, p) => sum + p.nut, 0) / (2 * Math.PI)).toBeCloseTo(0.5, 1);
    expect(pulled.filter((p) => p.nut < 1e-9).length).toBeGreaterThan(5);
    // It is looked at from above, where it is seen to come from, though it goes on level.
    expect(line.shotAt(line.built - 0.5).shots[0]!.shot.rise).toBeGreaterThan(30);
  });

  it("puts an insert into its piece as that lies apart, turned over for it, and takes it along from there", () => {
    const line = timelineOf(BOXED.plan, BOXED.bodies, ROOM);
    const [step, lid] = [line.chapters[3]!, line.chapters[4]!];
    const { bodies: after } = line.at(step.end - 0.05);
    expect(after[1]!.pose[10]).toBeCloseTo(-1);
    expect(close(after[2]!.pose, after[1]!.pose)).toBe(true);
    expect(close(after[1]!.pose, after[0]!.pose)).toBe(false);
    const { bodies: carried } = line.at(lid.start + 1);
    expect(close(carried[3]!.pose, carried[1]!.pose)).toBe(true);
  });

  it("has the tool on each part of a step that goes into more than one piece, and in the picture", () => {
    const line = timelineOf(BOTH.plan, BOTH.bodies, ROOM);
    const step = line.chapters.find((c) => c.title === "step 1")!;
    const tops: V3[] = [[0, -14, 30], [-20, 0, 34], [20, 0, 34]];
    const met = new Set<number>();
    for (let t = step.start; t < step.end; t += 1 / 60) {
      const { tool, bodies } = line.at(t);
      if (!tool || tool.shown < 1) continue;
      const tip: V3 = [tool.pose[3]!, tool.pose[7]!, tool.pose[11]!];
      tops.forEach((top, i) => {
        const at = moved(bodies[i + 2]!.pose, top);
        if (Math.hypot(...minus(at, tip)) > 0.01) return;
        met.add(i);
        const [x, y] = onStage(line, t, at, FRAME);
        expect(Math.abs(x), `insert ${i} across at ${t.toFixed(2)}`).toBeLessThan(0.9);
        expect(y, `insert ${i} up at ${t.toFixed(2)}`).toBeLessThan(0.9);
        expect(y, `insert ${i} up at ${t.toFixed(2)}`).toBeGreaterThan(2 * FRAME.foot - 1);
      });
    }
    expect([...met].sort()).toEqual([0, 1, 2]);
  });

  it("turns a screw home with the tool on its head, and lights each part as it lands", () => {
    const line = timelineOf(BOXED.plan, BOXED.bodies, ROOM);
    const screw = line.chapters[5]!;
    const turning = Array.from({ length: 200 }, (_, i) => screw.start + (i / 199) * (screw.end - screw.start)).map((t) => line.at(t));
    const driven = turning.filter((p) => p.tool && Math.abs(p.tool.turns) > 0.5 && Math.abs(p.tool.turns) < 4.9);
    expect(driven.length).toBeGreaterThan(5);
    for (const p of driven) {
      const head = moved(p.bodies[4]!.pose, [0, 0, 37]);
      const tip = [p.tool!.pose[3]!, p.tool!.pose[7]!, p.tool!.pose[11]!];
      expect(Math.hypot(head[0] - tip[0]!, head[1] - tip[1]!, head[2] - tip[2]!)).toBeLessThan(0.01);
    }
    // Clockwise under the driver as it goes in, as far each time round as a thread does, and the driver round with it.
    const steps = Array.from({ length: 400 }, (_, i) => line.at(screw.start + (i / 399) * (screw.end - screw.start))).map((p) => ({ by: compose(inverse(p.bodies[0]!.pose), p.bodies[4]!.pose), tool: p.tool }));
    let [turned, sunk, drove] = [0, 0, 0];
    steps.slice(1).forEach(({ by, tool }, i) => {
      const was = steps[i]!, spun = compose(inverse(was.by), by), clockwise = Math.atan2(spun[1]!, spun[0]!) / (2 * Math.PI);
      if (Math.abs(clockwise) < 1e-6 || !tool || !was.tool) return;
      turned += clockwise;
      sunk += moved(was.by, [0, 0, 37])[2] - moved(by, [0, 0, 37])[2];
      const round = tool.turns - was.tool.turns;
      drove += round - Math.round(round);
    });
    expect(turned).toBeCloseTo(5, 2);
    expect(drove).toBeCloseTo(turned, 6);
    expect(sunk / turned).toBeCloseTo(1.3, 2);
    // It is set in its hole by hand and stands there till the driver is on it.
    const proud = steps.filter(({ by }) => Math.abs(moved(by, [0, 0, 37])[2] - 43.5) < 1e-6);
    expect(proud.length).toBeGreaterThan(3);
    expect(proud.at(-1)!.tool!.shown).toBe(1);
    expect(Math.max(...turning.map((p) => p.bodies[4]!.white))).toBeGreaterThan(0.1);
    expect(line.at(line.end).bodies[4]!.white).toBeLessThan(0.01);
  });

  it("rests the hot iron on an insert that stands in its hole before that sinks, and goes down with it", () => {
    const line = timelineOf(BOTH.plan, BOTH.bodies, ROOM), step = line.chapters.find((c) => c.title === "step 1")!;
    const tops: V3[] = [[0, -14, 30], [-20, 0, 34], [20, 0, 34]];
    tops.forEach((top, k) => {
      const seen = Array.from({ length: 1200 }, (_, i) => step.start + (i / 1200) * (step.end - step.start)).map((t) => {
        const { bodies, tool } = line.at(t), at = moved(bodies[k + 2]!.pose, top), to = moved(bodies[k ? 1 : 0]!.pose, top);
        return { t, proud: Math.hypot(...minus(at, to)), on: !!tool && tool.shown === 1 && Math.hypot(...minus(at, [tool.pose[3]!, tool.pose[7]!, tool.pose[11]!])) < 0.01 };
      });
      const met = seen.findIndex((s) => s.on), stood = seen[met]!;
      expect(stood.proud, `insert ${k}`).toBeGreaterThan(1);
      expect(seen[met - 10]!.proud, `insert ${k} before the iron is on it`).toBeCloseTo(stood.proud, 6);
      const sinks = seen.findIndex((s, i) => i > met && s.proud < stood.proud - 1e-3), home = seen.findIndex((s, i) => i > met && s.proud < 1e-3);
      expect(seen[sinks]!.t - stood.t, `insert ${k} heats`).toBeGreaterThan(0.25);
      expect(seen.slice(met, home).every((s) => s.on), `the iron on insert ${k}`).toBe(true);
    });
  });

  it("opens a tie to go over what it holds, and closes it only once it is round that", () => {
    const { plan, bodies } = planOf([{ name: "post", process: "print", box: [[-20, -5, 0], [20, 5, 30]] }, { name: "tie", process: "buy", box: [[-2, -8, 8], [2, 8, 33]] }], [{ moves: [[{ solids: [1], from: [0, 0, 40], round: { at: [0, 0, 20], along: [1, 0, 0] } }]] }]);
    const line = timelineOf(plan, bodies, ROOM), { start, end } = line.chapters.at(-1)!;
    const seen = Array.from({ length: 400 }, (_, i) => line.at(start + (i / 399) * (end - start)).bodies).map(([post, tie]) => ({ open: tie!.open!, off: compose(inverse(post!.pose), tie!.pose) }));
    expect([seen[0]!.open, seen.at(-1)!.open]).toEqual([0, 0]);
    const over = seen.filter(({ off }) => Math.hypot(off[3]!, off[7]!) < 0.01 && off[11]! > 0.01 && off[11]! < 39);
    expect(over.length).toBeGreaterThan(5);
    expect(Math.min(...over.map((s) => s.open))).toBeGreaterThan(0.45);
  });

  it("shows what a step is about through all the rest, and only for as long as that lasts", () => {
    const { plan, bodies } = planOf([{ name: "case", process: "print", box: [[-30, -20, 0], [30, 20, 60]] }, { name: "board", process: "buy", box: [[-20, -10, 4], [20, 10, 8]] }], [{ moves: [[{ solids: [1], from: [0, 0, 70] }]] }, { moves: [], about: [1] }]);
    const line = timelineOf(plan, bodies, ROOM), [fit, look] = line.chapters.slice(-2) as [(typeof line.chapters)[0], (typeof line.chapters)[0]];
    const shown = (t: number) => line.at(t).bodies.map((b) => b.shown);
    expect(shown(look.start + 1.3)).toEqual([expect.closeTo(0.2, 6), 1]);
    expect([shown(fit.end - 0.01), shown(line.end)]).toEqual([[1, 1], [1, 1]]);
    // The board goes down past the case's near wall in sight of the camera.
    const met = (fit.start + fit.end) / 2, eye = eyeFor(line.shotAt(met).shots, FRAME).from, frame = line.at(met).bodies[0]!.pose, floor = moved(frame, [0, 0, 8]);
    const away = minus(eye, floor), wall = Math.min(...[[0, 30], [1, 20]].map(([k, half]) => half! / Math.abs(away[k!]!)));
    expect(floor[2] + wall * away[2]).toBeGreaterThan(moved(frame, [0, 0, 60])[2]);
  });

  it("takes prints out by the machine's open front, and none of them back through its side", () => {
    for (const { plan, bodies } of [BOXED, PLANK, BOTH]) {
      const line = timelineOf(plan, bodies, ROOM), make = line.chapters.find((c) => c.kind === "make")!;
      const off = make.start + 5.2, from = line.at(off).bodies;
      for (let t = off; t < make.end; t += 1 / 60) {
        line.at(t).bodies.forEach((b, i) => {
          if (!b.shown || !meets(boxed(bodies[i]!.points, b.pose), STATION.machine, 0)) return;
          expect(Math.abs(b.pose[3]! - from[i]!.pose[3]!), `body ${i} at ${(t - off).toFixed(2)}`).toBeLessThan(2);
        });
      }
    }
  });

  it("keeps each piece in the picture on its way from the plate to the mat", () => {
    const frame: Frame = { aspect: 1.35, fov: 20, foot: 0.24, head: 0.06 };
    const { plan, bodies } = BOXED;
    // A machine that stands well off from the mat, its table high.
    const line = timelineOf(plan, bodies, { ...ROOM, station: () => ({ made: slid([-620, 40, 190]), machine: { min: [-700, -200, 0], max: [-300, 200, 500] }, work: { min: [-620, 40, 190], max: [-450, 140, 224] } }) });
    const make = line.chapters[1]!;
    const off = make.start + 5.2;
    for (let t = off; t < make.end; t += 1 / 30) {
      const { bodies: shown } = line.at(t);
      for (const i of [0, 1]) {
        const { min, max } = boxed(bodies[i]!.points, shown[i]!.pose);
        const [x, y] = onStage(line, t, [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], frame);
        expect(Math.abs(x), `body ${i} across at ${(t - off).toFixed(2)}`).toBeLessThan(1);
        expect(Math.abs(y), `body ${i} up at ${(t - off).toFixed(2)}`).toBeLessThan(1);
      }
    }
  });

  it("puts glue on where a part will stand, and has it out of the way before the part comes", () => {
    const { plan, bodies } = planOf(
      [{ name: "case", process: "print", box: [[-50, -20, 0], [50, 20, 30]] }, { name: "grip", process: "print", box: [[-30, -8, 30], [30, 8, 40]] }],
      [{ moves: [[{ solids: [1], from: [0, 0, 24], tool: { kind: "glue", at: [0, 0, 30], along: [0, 0, 1] } }]] }],
    );
    const line = timelineOf(plan, bodies, ROOM);
    const step = line.chapters.at(-1)!;
    const seen = Array.from({ length: 300 }, (_, i) => line.at(step.start + (i / 299) * (step.end - step.start)));
    const used = seen.filter((p) => p.tool);
    const tips = used.map((p) => moved(compose(inverse(p.bodies[0]!.pose), p.tool!.pose), [0, 0, 0]));
    expect(Math.min(...tips.map((v) => v[2]))).toBeCloseTo(30.5, 1);
    expect(Math.max(...tips.map((v) => v[0])) - Math.min(...tips.map((v) => v[0]))).toBeGreaterThan(30);
    expect(used.every((p) => !meets(boxed(bodies[1]!.points, p.bodies[1]!.pose), boxed([[-30, -8, 30], [30, 8, 40]], p.bodies[0]!.pose), 0))).toBe(true);
    expect(close(seen.at(-1)!.bodies[1]!.pose, seen.at(-1)!.bodies[0]!.pose)).toBe(true);
  });

  it("turns the assembly over for what goes in from below, and builds a machine only once it is looked at", () => {
    let asked = 0;
    const line = timelineOf(PLANK.plan, PLANK.bodies, { ...ROOM, station: () => (asked++, STATION) });
    line.at(line.end);
    line.shotAt(line.end);
    expect(asked).toBe(0);
    const step = line.chapters.at(-1)!;
    expect(line.at(step.start + 1.4).bodies[0]!.pose[10]).toBeCloseTo(-1);
    const work = line.at(1);
    expect(work.machine).toMatchObject({ group: "plate-1", making: true });
    expect(work.bodies.every((b) => b.shown === 0)).toBe(true);
    line.shotAt(1);
    expect(asked).toBeGreaterThan(0);
  });

  it("says ahead which machine each moment needs, so it is there before it is asked for", () => {
    const asked = new Set<string>();
    const { plan, bodies } = planOf([{ name: "body", process: "print", box: [[-30, -20, 0], [30, 20, 30]] }, { name: "lid", process: "print", box: [[-30, -20, 30], [30, 20, 34]] }], [{ moves: [[{ solids: [1], from: [0, 0, 24] }]] }], ["Use PETG."]);
    const [plate] = plan.groups;
    plan.groups = plate!.lies!.map((lie, k) => ({ ...plate!, id: `plate-${k + 1}`, plate: k, makes: [plate!.makes[k]!], lies: [lie] }));
    const line = timelineOf(plan, bodies, { ...ROOM, station: (id) => (asked.add(id), STATION) });
    expect(asked.size).toBe(0);
    for (let t = 0; t <= line.end; t += 1 / 60) {
      asked.clear();
      const { machine } = line.at(t);
      line.shotAt(t);
      const needs = line.machineAt(t);
      for (const id of [...asked, ...(machine ? [machine.group] : [])]) expect(id, `at ${t.toFixed(2)}`).toBe(needs);
      if (needs === undefined && line.machineAfter(t)) expect(line.machineAt(line.chapters.find((c) => c.group?.id === line.machineAfter(t))!.start)).toBe(line.machineAfter(t));
    }
    expect(line.machineAfter(0)).toBe("plate-1");
    expect(line.machineAfter(line.chapters[1]!.start)).toBe("plate-2");
    expect(line.machineAfter(line.chapters[2]!.start)).toBeUndefined();
  });

  it("grows the bench for a part its mat has no room for, and leaves it for one that fits", () => {
    expect(timelineOf(BOXED.plan, BOXED.bodies, ROOM).benchScale).toBe(1);
    const large = planOf([{ name: "table", process: "print", box: [[-400, -300, 0], [400, 300, 20]] }, { name: "leg", process: "print", box: [[-20, -20, 20], [20, 20, 90]] }], [{ moves: [[{ solids: [1], from: [0, 0, 60] }]] }]);
    expect(timelineOf(large.plan, large.bodies, ROOM).benchScale).toBeGreaterThan(1.7);
  });

  it("keeps boxed finite on empty point arrays so ±Infinity and NaN cannot propagate", () => {
    const empty = boxed([]);
    expect(empty).toEqual({ min: [0, 0, 0], max: [0, 0, 0] });
    expect([...empty.min, ...empty.max].every(Number.isFinite)).toBe(true);
  });

  it("highlights bought parts and dims printed parts during Gather the other parts", () => {
    const line = timelineOf(BOXED.plan, BOXED.bodies, ROOM);
    const gather = line.chapters.find((c) => c.kind === "gather")!;
    const settled = gather.end - 0.05;
    const { bodies } = line.at(settled);
    // Printed parts (0, 1) are softly muted while bought hardware (2, 3, 4) is landed at full opacity.
    expect(bodies[0]!.shown).toBeLessThan(0.4);
    expect(bodies[1]!.shown).toBeLessThan(0.4);
    expect(bodies[2]!.shown).toBe(1);
    expect(bodies[3]!.shown).toBe(1);
    expect(bodies[4]!.shown).toBe(1);
    // Printed parts return to full opacity once assembly begins.
    const next = line.chapters.find((c) => c.kind === "put")!;
    expect(line.at(next.start + 0.5).bodies[0]!.shown).toBe(1);
  });

  it("emits a semi-transparent print-layer cutaway on the host during a captive pause step, lands the captive insert early in Gather, and brings it promptly into the open pocket", () => {
    const { plan, bodies } = planOf(
      [
        { name: "clamp", process: "print", box: [[-30, -20, 0], [30, 20, 30]] },
        { name: "nut", process: "buy", box: [[-5, -5, 10], [5, 5, 15]] },
        { name: "bolt", process: "buy", box: [[-5, -5, -15], [5, 5, 10]] },
        { name: "cap", process: "print", box: [[-10, -10, 30], [10, 10, 38]] },
      ],
      [
        { moves: [[{ solids: [1], from: [0, 30, 0] }]], up: [0, 1, 0], pause: { host: 0, z: 24.95 } },
        { moves: [[{ solids: [3], from: [0, 0, 25] }], [{ solids: [2], from: [0, 0, -25] }]], up: [0, 0, -1] },
      ],
    );
    // Simulate plate.lies having the captive nut marked `with: 0`: because step 1 moves solid 1, it must still appear in Gather and animate at the pause step.
    plan.groups[0]!.lies!.push({ solid: 1, move: [...slid([40, 60, 0])], with: 0 });
    const line = timelineOf(plan, bodies, ROOM);
    const gather = line.chapters.find((c) => c.kind === "gather")!;
    // Both bought items (including the captive nut) are visible and landed on the mat well within the first second of Gather.
    const earlyGather = line.at(gather.start + 0.75);
    expect(earlyGather.bodies[1]!.shown).toBe(1);
    expect(earlyGather.bodies[2]!.shown).toBe(1);
    expect(boxed(bodies[1]!.points, earlyGather.bodies[1]!.pose).min[2]).toBeLessThan(1.5);
    expect(boxed(bodies[2]!.points, earlyGather.bodies[2]!.pose).min[2]).toBeLessThan(1.5);

    const pauseStep = line.chapters.find((c) => c.step?.pause !== undefined)!;
    const afterStep = line.chapters.at(-1)!;
    // Pause step uses a steep top-down view into the cutaway pocket and brings the nut promptly over/into the pocket.
    expect(line.shotAt(pauseStep.start, true).shots[0]!.shot.rise).toBeGreaterThanOrEqual(50);
    const earlyPause = line.at(pauseStep.start + 1.0);
    expect(earlyPause.bodies[0]!.cut).toBeCloseTo(24.95, 5);
    expect(boxed(bodies[1]!.points, earlyPause.bodies[1]!.pose).min[2]).toBeGreaterThan(10);

    const settled = pauseStep.end - 0.05;
    const pic = line.at(settled);
    expect(pic.bodies[0]!.cut).toBeCloseTo(24.95, 5);
    expect(pic.bodies[0]!.shown).toBeCloseTo(0.76, 5);
    expect(pic.bodies[1]!.shown).toBe(1);
    expect(close(pic.bodies[1]!.pose, pic.bodies[0]!.pose)).toBe(true);
    // After leaving the pause step, host is solid again with no cutaway.
    const nextPic = line.at(afterStep.start + 0.5);
    expect(nextPic.bodies[0]!.cut).toBeUndefined();
    expect(nextPic.bodies[0]!.shown).toBe(1);
  });

  it("frames the host and all arriving active pieces inside the viewport from step entry through settled on wide assemblies", () => {
    // Wide dock with two wings waiting on opposite sides plus a flipping frame — mimics Quest 3 wings & Headphone bolt+knob entry framing.
    const { plan, bodies } = planOf(
      [
        { name: "frame", process: "print", box: [[-70, -50, 0], [70, 50, 40]] },
        { name: "left wing", process: "print", box: [[-160, -40, 0], [-70, 40, 50]] },
        { name: "right wing", process: "print", box: [[70, -40, 0], [160, 40, 50]] },
        { name: "shoe", process: "buy", box: [[-15, -15, -10], [15, 15, 0]] },
      ],
      [
        { moves: [[{ solids: [3], from: [0, 0, -40] }]], up: [0, 0, -1] },
        { moves: [[{ solids: [1], from: [0, 0, 70] }], [{ solids: [2], from: [0, 0, 70] }]] },
      ],
    );
    const line = timelineOf(plan, bodies, ROOM);
    const wingsStep = line.chapters.at(-1)!;
    const squareFrame: Frame = { aspect: 656 / 660, fov: 20, foot: Math.min(0.36, 150 / 660), head: 0.05 };
    const project = (t: number, snap: boolean, p: V3): [number, number] => {
      const eye = eyeFor(line.shotAt(t, snap).shots, squareFrame);
      const [back, tall] = [unit(minus(eye.from, eye.to)), Math.tan((squareFrame.fov * Math.PI) / 360)];
      const right = unit([-back[1], back[0], 0]);
      const up: V3 = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
      const d = minus(p, eye.from), far = -dot(d, back);
      return [dot(d, right) / (far * tall * squareFrame.aspect), dot(d, up) / (far * tall)];
    };
    for (const [dt, snap] of [[0.001, true], [0.5, false], [1.2, false], [wingsStep.end - wingsStep.start - 0.05, false]] as const) {
      const t = wingsStep.start + dt;
      const pic = line.at(t);
      for (const idx of [0, 1, 2]) {
        for (const pt of bodies[idx]!.points) {
          const [x, y] = project(t, snap, moved(pic.bodies[idx]!.pose, pt));
          expect(Math.abs(x), `body ${idx} x at dt=${dt}`).toBeLessThan(0.95);
          expect(y, `body ${idx} top at dt=${dt}`).toBeLessThan(0.95);
          expect(y, `body ${idx} bottom at dt=${dt}`).toBeGreaterThan(2 * squareFrame.foot - 1 - 0.05);
        }
      }
    }
  });

  it("keeps Gather 100% opaque at its paused settled moment while clearing bench parts before the installed host appears", () => {
    const { plan, bodies } = planOf(
      [
        { name: "mount", process: "print", box: [[-20, -15, -6], [30, 15, 16]] },
        { name: "desk", process: "buy", box: [[-60, -35, 0], [20, 35, 28]] },
        { name: "headset", process: "buy", box: [[10, -70, -100], [50, 70, 20]] },
      ],
      [
        { moves: [[{ solids: [0], from: [50, 0, -4] }]], installed: true },
        { moves: [[{ solids: [2], from: [0, 0, 28], aside: [85, 0, 0] }]], installed: true },
      ],
    );
    plan.host = {
      kind: "desk",
      solids: [1],
      dAxis: 0,
      sAxis: 1,
      frontSign: 1,
      outward: [1, 0, 0],
      sMin: -35,
      sMax: 35,
      dBack: -60,
      dFront: 20,
      dFar: -660,
      zMin: 0,
      zMax: 28,
      widthMm: 1400,
      depthMm: 680,
      floorDropMm: 740,
      profile: [[-660, 0], [0, 0], [20, 28], [-660, 28]],
      cutProfile: [[-60, 0], [0, 0], [20, 28], [-60, 28]],
      color: "#c8924a",
    };
    const line = timelineOf(plan, bodies, ROOM);
    const gather = line.chapters.find((c) => c.kind === "gather")!;
    const install = line.chapters.find((c) => c.step?.installed)!;
    // Paused stepping lands at gather.settled with gathered parts 100% visible (not faded to 10%).
    expect(gather.settled).toBeDefined();
    expect(gather.settled!).toBeLessThan(gather.end - 0.25);
    const pausedPic = line.at(gather.settled!);
    expect(pausedPic.installed).toBeFalsy();
    expect(pausedPic.bodies[2]!.shown).toBeCloseTo(1, 3);
    // At the exact start of the installed step, waiting headset is already completely hidden (zero desk overlap).
    const installStartPic = line.at(install.start);
    expect(installStartPic.installed).toBe(true);
    expect(installStartPic.bodies[2]!.shown).toBe(0);
  });
});

/** Whether two poses differ by a slide or a turn along one line, as a part on its way into its place does. */
function along(a: Move, b: Move): boolean {
  const d = [a[3]! - b[3]!, a[7]! - b[7]!];
  return Math.abs(a[10]! - b[10]!) < 1e-3 && Math.hypot(...d) < 1.5;
}
