import { describe, expect, it } from "vitest";
import { FRAMES } from "../shared";
import { checkMotion, type MotionReport, spread } from "./loop";
import { getSession, mutateCode } from "../../document/session";
import { block, py } from "../build123d/programs.testing";

/**
 * A motion of a mechanism measured, from the positions Play shows: where
 * parts pass through each other, a position does not build, or the time
 * ran out before every position was looked at.
 */

/** A document built from a program, as the check is asked of one. */
async function built(name: string, code: string) {
  const s = await getSession(`loop-${name}-${Date.now()}`);
  const r = await mutateCode(s, () => code, "write program");
  expect(r.ok, r.ok ? "" : r.error).toBe(true);
  return s;
}

/** `part` turned about z by `turn`'s angle, once round: the motion the checks below measure. */
const TURN = (part: string, body = "") => `def turn(angle):  # [0:360]\n${body}    ${part}.location = Rot(0, 0, angle) * ${part}.location`;

/** Each two pieces the worst position's fault says share space there, after the motion's value, by name. */
const sharing = (r: MotionReport) => {
  const clause = r.faults.map((f) => f.message.split(`; at ${r.motion.name} = `)[1]).find(Boolean) ?? "";
  return [...clause.matchAll(/(\S+) and (\S+) share/g)].map(([, a, b]) => [a, b].sort());
};

/** A bar turning on its own. */
const BAR = py(`bar = Box(40, 6, 6)\nbar.label = "bar"\nshow(bar)\n\n${TURN("bar")}`);

describe("the motion check", () => {
  // A bar turning beside a post, clear of a stop — and the same bar long enough to sweep through it.
  const mechanism = (reach: number) =>
    py(
      `post = Pos(0, 0, 5) * Cylinder(5, 10)\npost.label = "post"\nstop = Pos(28, -8, 0) * ${block(10, 16, 10)}\nstop.label = "stop"\nbar = Pos(5.5, -3, 2) * ${block(reach, 6, 6)}\nbar.label = "bar"\nshow(post, stop, bar)\n\n${TURN("bar")}`,
    );

  it("passes a mechanism whose parts stay out of each other's way", async () => {
    const r = await checkMotion(await built("clear", mechanism(20)), { motion: "turn" });
    expect(r.faults.map((f) => f.message)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.frames).toBe(FRAMES);
  }, 300_000);

  it("does not pass when the budget leaves requested motion positions unchecked", async () => {
    const s = await built("budget", BAR);
    const partial = await checkMotion(s, { frames: 96, timeBudgetMs: -1, motion: "turn" });
    expect(partial.faults).toEqual([]);
    expect(partial.frames).toBeLessThan(96);
    expect(partial.ok).toBe(false);
    const complete = await checkMotion(s, { frames: 4, motion: "turn" });
    expect(complete.ok).toBe(true);
    expect(complete.frames).toBe(4);
  }, 120_000);

  it("starts no position for a turn that has been stopped, as the sweep does", async () => {
    // Active turn stop signals propagate into the motion check via `withRun`.
    const { startRun, withRun } = await import("@platform/agent/turn/run.ts");
    const s = await built("stopped", `${BAR}# stopped\n`);
    const stop = new AbortController();
    stop.abort();
    const r = await withRun(startRun(stop.signal), () => checkMotion(s, { frames: 8, motion: "turn" }));
    expect([r.frames, r.ok]).toEqual([0, false]);
  }, 120_000);

  it("names the positions where two parts are in the same place at once, and the parts", async () => {
    const r = await checkMotion(await built("collides", mechanism(34)), { motion: "turn" });
    expect(r.ok).toBe(false);
    // The bar sweeps through the stop on the +x side: a few positions either side of angle = 0.
    expect(r.faults.every((f) => f.kind === "collides")).toBe(true);
    expect(r.faults[0].message).toMatch(/in two places at once/);
    expect(r.faults.length).toBeGreaterThan(0);
    expect(r.faults.length).toBeLessThan(FRAMES);
    expect(r.collided).toBe(r.faults.length);
    expect(sharing(r)).toEqual([["bar", "stop"]]);
  }, 300_000);

  it("measures each position where the program puts the pieces, not between the positions its build kept", async () => {
    // A pin carried round a circle 80 mm across without turning, in a crank's bore 0.3 mm wider than it: clear wherever it stands, though a straight line between two of the build's 25 positions cuts 0.68 mm inside the circle.
    const orbit = py(
      `import math\ncrank = Pos(-10, -10, 0) * ${block(100, 20, 5)} - Pos(80, 0, 0) * Cylinder(5.3, 20)\ncrank.label = "crank"\npin = Pos(80, 0, 0) * Cylinder(5, 20)\npin.label = "pin"\nshow(crank, pin)\n\ndef turn(angle):  # [0:360]\n    crank.location = Rot(0, 0, angle) * crank.location\n    pin.location = Pos(80 * math.cos(math.radians(angle)) - 80, 80 * math.sin(math.radians(angle)), 0) * pin.location`,
    );
    const s = await built("orbit", orbit);
    for (const frames of [FRAMES, 36, 48]) {
      const r = await checkMotion(s, { frames, motion: "turn" });
      expect([frames, r.faults.map((f) => f.message)]).toEqual([frames, []]);
      expect([r.ok, r.frames]).toEqual([true, frames]);
    }
  }, 300_000);

  it("names a position that does not build", async () => {
    const half = py(`bar = ${block(20, 4, 4)}\nbar.label = "bar"\nshow(bar)\n\n${TURN("bar", '    assert angle < 180, "only half a turn"\n')}`);
    const r = await checkMotion(await built("broke", half), { motion: "turn" });
    expect(r.ok).toBe(false);
    expect(r.faults.some((f) => f.kind === "broke")).toBe(true);
  }, 300_000);
});

describe("the order positions are taken in", () => {
  it("covers the whole loop as it goes, so a check cut short still looked all the way round", () => {
    const order = spread(24);
    expect([...order].sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, i) => i));
    // The first few already reach across the loop rather than crawling from 0.
    expect(order.slice(0, 4)).toEqual([0, 12, 6, 18]);
  });
});

describe("a snap the program declares", () => {
  /** `angle` turning the clip about z over `range`. */
  const SWING = (name: string, range: string) => `def ${name}(angle):  # [${range}]\n    clip.location = Rot(0, 0, angle) * clip.location`;
  // A clip turning past a catch at `at` degrees, the last millimeter of it through the catch, marked to snap over it or not: `swing` from 0 to 90, `reach` as far as the catch.
  const clip = (declared: boolean, at = 45, swing = "0:90") =>
    py(
      `clip = Pos(5.5, -3, 2) * ${block(20, 6, 6)}\nclip.label = "clip"\nlatch = Rot(0, 0, ${at}) * Pos(24.5, -2, 2) * ${block(4, 4, 4)}\nlatch.label = "catch"\n${declared ? 'clip.snaps_over = "catch"\n' : ""}show(clip, latch)\n\n${SWING("swing", swing)}\n\n${SWING("reach", "0:45")}`,
    );
  const pair = (o: { a: string; b: string }) => [o.a, o.b].sort();

  it("lets the clip pass through its catch in the middle of a motion, said as the snap, and holds it at an end, and undeclared, as before", async () => {
    const declared = await built("snap", clip(true));
    const r = await checkMotion(declared, { motion: "swing" });
    expect(r.faults.map((f) => f.message)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.snapped?.map((x) => [pair(x), x.over.length])).toEqual([[["catch", "clip"], 1]]);
    // A stretch about 45 degrees, where it shares more than any position may lose: the margin is of the rest.
    const [[from, to]] = r.snapped![0].over;
    expect([from < 45, to > 45, from > 0, to < 90]).toEqual([true, true, true, true]);
    expect(r.snapped![0].most).toBeGreaterThan(10 * r.worst!.limit);
    expect(r.worst!.lost).toBeLessThanOrEqual(r.worst!.limit);
    // Turned only as far as the catch, the clip ends in it: held as any two pieces are, and said why.
    const end = await checkMotion(declared, { motion: "reach" });
    expect(end.ok).toBe(false);
    expect(end.snapped).toBeUndefined();
    expect(end.faults.map((f) => f.message).join("\n")).toMatch(/(clip and catch|catch and clip) are declared to snap, but share space at reach = 45, an end of its range/);
    const plain = await checkMotion(await built("unsnapped", clip(false)), { motion: "swing" });
    expect(plain.ok).toBe(false);
    expect(plain.faults.every((f) => f.kind === "collides")).toBe(true);
    expect(sharing(plain)).toEqual([["catch", "clip"]]);
  }, 300_000);

  it("holds a snap whose pieces share space where the part is built", async () => {
    // The catch in the clip's tip at rest, which the motion's 25 positions from -40 to 50 pass either side of.
    const r = await checkMotion(await built("snap-rest", clip(true, 0, "-40:50")), { motion: "swing" });
    expect(r.ok).toBe(false);
    expect(r.snapped).toBeUndefined();
    expect(r.faults.map((f) => f.message).join("\n")).toMatch(/are declared to snap, but share space where the part is built/);
  }, 300_000);
});

describe("the motion check of an assembly", () => {
  // A wheel turning past a pawl, as pieces: the pawl's reach says whether it rides clear of the wheel or sits in it.
  const ratchet = (reach: number) =>
    py(
      `wheel = Pos(0, 0, 2) * Cylinder(10, 4)\nwheel.label = "wheel"\npawl = Pos(${reach}, -1, 0) * ${block(6, 2, 4)}\npawl.label = "pawl"\nshow(wheel, pawl)\n\ndef exploded():\n    pawl.location = Pos(0, 0, 20) * pawl.location\n\n${TURN("wheel")}`,
    );

  it("fails pieces that share space at every position, which no position shows against another", async () => {
    const clear = await checkMotion(await built("ratchet-clear", ratchet(10.1)), { motion: "turn" });
    expect(clear.ok).toBe(true);
    const buried = await checkMotion(await built("ratchet-buried", ratchet(9.9)), { motion: "turn" });
    expect(buried.ok).toBe(false);
    expect(buried.faults[0].message).toMatch(/at every one of the 24 positions .* two pieces share space wherever the mechanism stands/);
    expect(buried.worst?.lost).toBeGreaterThan(buried.worst!.limit);
    // One fault, but every position counted — and the pieces named.
    expect(buried.faults).toHaveLength(1);
    expect(buried.collided).toBe(24);
    expect(sharing(buried)).toEqual([["pawl", "wheel"]]);
    expect(clear.collided).toBe(0);
  }, 300_000);

  it("checks a motion moving a bought multi-solid one_piece assembly against printed parts without self-colliding its sub-solids", async () => {
    // A two-solid bought rotor (overlapping hub + blade marked one_piece) spinning past a printed post, its blade across from it as built: clear at reach 22, strikes at reach 32.
    const boughtRotor = (reach: number) =>
      py(`post = Pos(26, -3, 0) * ${block(6, 6, 12)}
post.label = "post"
hub = Pos(0, 0, 2) * Cylinder(5, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
hub.label = "hub"
hub.color = Color("#b9c2ce")
blade = Rot(0, 0, 180) * Pos(0, -2, 3) * ${block(reach, 4, 4)}
blade.label = "blade"
blade.color = Color("#1c2028")
rotor = Compound(children=[hub, blade], label="rotor")
rotor.bought = "after"
rotor.one_piece = True
rotor_at = rotor.location
show(Compound(children=[post, rotor], label="rig"))

def spin(angle):  # [0:360]
    rotor.location = Rot(0, 0, angle) * rotor_at`);

    const clear = await checkMotion(await built("bought-clear", boughtRotor(22)), { frames: 8, motion: "spin" });
    expect(clear.faults.map((f) => f.message)).toEqual([]);
    expect(clear.ok).toBe(true);
    expect(clear.collided).toBe(0);

    const strike = await checkMotion(await built("bought-strike", boughtRotor(32)), { frames: 8, motion: "spin" });
    expect(strike.ok).toBe(false);
    expect(strike.collided).toBeGreaterThan(0);
    expect(sharing(strike)).toEqual([["post", "rotor"]]);
  }, 300_000);

  it("lets a bought insert share what it shares with its boss as built, and no more", async () => {
    // A bought insert pressed 2 mm into a printed boss, and a bought rotor whose blade, across from the boss as built, sweeps over it: clear of the insert at reach 22, through it at reach 32.
    const pressed = (reach: number) =>
      py(`boss = Pos(26, -3, 0) * ${block(6, 6, 12)}
boss.label = "boss"
insert = Pos(29, 0, 10) * Cylinder(1.5, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
insert.label = "insert"
insert.bought = "after"
hub = Cylinder(5, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))
hub.label = "hub"
blade = Rot(0, 0, 180) * Pos(0, -2, 12.5) * ${block(reach, 4, 1)}
blade.label = "blade"
rotor = Compound(children=[hub, blade], label="rotor")
rotor.bought = "after"
rotor.one_piece = True
rotor_at = rotor.location
show(Compound(children=[boss, insert, rotor], label="rig"))

def spin(angle):  # [0:360]
    rotor.location = Rot(0, 0, angle) * rotor_at`);

    const fitted = await checkMotion(await built("pressed-fitted", pressed(22)), { frames: 8, motion: "spin" });
    expect(fitted.faults.map((f) => f.message)).toEqual([]);
    expect([fitted.ok, fitted.pieces]).toEqual([true, { printed: 1, bought: 2 }]);

    const struck = await checkMotion(await built("pressed-struck", pressed(32)), { frames: 8, motion: "spin" });
    expect(struck.ok).toBe(false);
    expect(struck.collided).toBeGreaterThan(0);
    expect(sharing(struck)).toEqual([["insert", "rotor"]]);
  }, 300_000);

  it("finds a printed arm swung into a bought post, and lets it through one that gives way", async () => {
    // An arm on a base, swung past a steel post that stands in its way at 90 degrees.
    const crane = (mark: string) =>
      py(`base = Pos(0, 0, -3) * Cylinder(12, 6)
base.label = "base"
arm = Pos(20, 0, 4.2) * Box(50, 10, 8)
arm.label = "arm"
post = Pos(0, 30, 6) * Cylinder(4, 24)
post.label = "post"
post.bought = "after"
${mark}
arm_at = arm.location
show(Compound(children=[base, arm, post], label="crane"))

def swing(angle):  # [0:120]
    arm.location = Rot(0, 0, angle) * arm_at`);

    const struck = await checkMotion(await built("crane-struck", crane("post.fixed = True")), { motion: "swing" });
    expect(struck.ok).toBe(false);
    expect([struck.pieces, struck.giving, struck.worst?.limit]).toEqual([{ printed: 2, bought: 1 }, [], 0]);
    expect(struck.collided).toBeLessThan(struck.frames);
    expect(sharing(struck)).toEqual([["arm", "post"]]);
    const worst = struck.faults.find((f) => f.frame === struck.worst!.frame)!;
    expect(worst.message).toMatch(/; post is a bought part: make room for it, or move in the motion what of it turns with the piece; one that bends, presses in or is taken off first is marked gives_way = True$/);

    const giving = await checkMotion(await built("crane-giving", crane("post.gives_way = True")), { motion: "swing" });
    expect(giving.faults.map((f) => f.message)).toEqual([]);
    expect([giving.ok, giving.pieces, giving.giving]).toEqual([true, { printed: 2, bought: 0 }, ["post"]]);
  }, 300_000);
});
