import loadMujoco from "@mujoco/mujoco";
import { describe, expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { compilePhysicsScene } from "./compile";
import { createPhysicsSim } from "./sim";
import type { CompiledPhysicsScene, PropLook, SettingKind } from "./types";

/** Every name of each, which the types hold these to. */
const SETTINGS = Object.keys({ studio: 1, desk: 1, kitchen: 1, table: 1, workbench: 1, garden: 1, playroom: 1, wall: 1, shelf: 1 } satisfies Record<SettingKind, 1>);
const THINGS = Object.keys({ mug: 1, glass: 1, bottle: 1, can: 1, plate: 1, book: 1, phone: 1, laptop: 1, pencil: 1, coin: 1, ball: 1, block: 1, apple: 1, plant: 1, lamp: 1 } satisfies Record<Exclude<PropLook, "plain">, 1>);

async function built(name: string, body: string) {
  const doc = await getSession(`props-${name}-${Date.now()}`);
  const { ok, error } = await mutateCode(doc, () => `from build123d import *\nfrom ocp_vscode import show\n\n${body}`, name);
  return { ok, error, scene: ok ? await compilePhysicsScene(doc) : null };
}

/** How each prop has moved after `ms`: where it was, and where it is. */
async function after(scene: CompiledPhysicsScene, ms: number) {
  const sim = createPhysicsSim(await loadMujoco(), scene);
  try {
    sim.step(ms);
    const { propMatrices } = sim.snapshot();
    return scene.props.map((p, i) => ({ look: p.look, from: p.pos, to: [3, 7, 11].map((k) => propMatrices[i]![k]!) }));
  } finally {
    sim.close();
  }
}

/** What is said of the first action of `scene`, played through. */
async function said(scene: CompiledPhysicsScene) {
  const sim = createPhysicsSim(await loadMujoco(), scene);
  try {
    return sim.runTrial(scene.trials[0]!).said;
  } finally {
    sim.close();
  }
}

describe("the things a part is tried with", () => {
  it("are the same ones in the helpers and on the page, each standing where it is put until something moves it", { timeout: 60_000 }, async () => {
    const { error, scene } = await built(
      "all",
      [
        `part = Box(40, 40, 10)`,
        `rigid_body(part, label="Base")`,
        ...THINGS.map((name, i) => `prop("${name}", pos=(${400 * (1 + (i % 4))}, ${400 * Math.floor(i / 4)}))`),
        ...SETTINGS.map((name) => `physics_scene(setting="${name}", floor_z=-25)`),
        `show(part)`,
      ].join("\n"),
    );
    expect(error).toBeFalsy();
    expect(scene!.props.map((p) => p.look)).toEqual(THINGS);
    for (const { look, from, to } of await after(scene!, 400)) {
      expect(Math.hypot(to[0]! - from[0], to[1]! - from[1]), `${look} slid or rolled`).toBeLessThan(1.5);
      expect(Math.abs(to[2]! - from[2]), `${look} fell or sprang up`).toBeLessThan(0.6);
    }
  });

  it("are all named where one is not known, and a plain shape asks for its size", { timeout: 60_000 }, async () => {
    const [unknown, plain, place] = await Promise.all([
      built("unknown", `prop("teapot")\nshow(Box(9, 9, 9))`),
      built("plain", `prop("box")\nshow(Box(9, 9, 9))`),
      built("place", `physics_scene(setting="moon")\nshow(Box(9, 9, 9))`),
    ]);
    expect(unknown.error).toContain(`or a thing: ${THINGS.join(", ")}`);
    expect(plain.error).toContain("needs a size");
    expect(place.error).toContain(SETTINGS.join(", "));
  });

  it("take the size, the weight and the color a program gives them", { timeout: 60_000 }, async () => {
    const { scene } = await built("given", `part = Box(40, 40, 10)\nprop("mug", pos=(90, 0, 60), size=(30, 40), mass_g=200, color="#112233", label="Cup")\nprop("sphere", pos=(-90, 0), size=8)\nshow(part)`);
    const [mug, ball] = scene!.props;
    expect(mug).toMatchObject({ look: "mug", kind: "cylinder", size: [30, 40], massG: 200, color: "#112233", label: "Cup", pos: [90, 0, 60] });
    // Its handle is as much smaller as it is.
    for (const bar of mug!.more!) expect(Math.hypot(bar.pos[0]!, bar.pos[1]!)).toBeLessThan(30 + 24);
    expect(ball!.look).toBeUndefined();
    expect(ball!.pos[2]).toBeCloseTo(scene!.floorZ + 8);
  });

  it("stand on the floor under what is mounted, not in the air beside it", { timeout: 60_000 }, async () => {
    const { scene } = await built("mounted", `part = Box(40, 6, 60)\nrigid_body(part, label="Plate", fixed=True)\nprop("can", pos=(0, -80))\nphysics_scene(setting="wall")\nshow(part)`);
    expect(scene!.floorZ).toBeLessThan(-200);
    expect(scene!.props[0]!.pos[2]).toBeCloseTo(scene!.floorZ + 57.5);
    expect(scene!.wall).toEqual({ at: [0, 3, 0], toward: [0, -1, 0] });
  });

  it("hang by the handle where that is what a mug is hung by", { timeout: 60_000 }, async () => {
    // A peg through the handle, which is on the mug's +X side, and one that misses it.
    const hung = (x: number) => built(`hung-${x}`, `peg = Pos(${x}, 0, 0) * Rotation(90, 0, 0) * Cylinder(4, 120)\nrigid_body(peg, label="Peg", fixed=True)\nmug = prop("mug", pos=(0, 0, -14))\ntrial("Knock it", action="bump", target=mug, force_n=2, duration_ms=60)\nphysics_scene(setting="studio", floor_z=-400)\nshow(peg)`);
    const [on, off] = await Promise.all([hung(51), hung(90)]);
    expect((await after(on.scene!, 500))[0]!.to[2]).toBeGreaterThan(-80);
    expect((await after(off.scene!, 500))[0]!.to[2]).toBeLessThan(-300);
    expect(await said(on.scene!)).toContain("Holds 1 of 1.");
    expect(await said(off.scene!)).toContain("Holds 0 of 1.");
  });

  it("are not said to be let go of where they stood beside the part all along", { timeout: 60_000 }, async () => {
    const { scene } = await built("beside", `part = Box(60, 60, 20)\nbase = rigid_body(part, label="Tray")\nprop("mug", pos=(110, 0))\nprop("block", pos=(-90, 0))\nprop("block", pos=(-90, 41))\nprop("block", pos=(-90, 20, 50))\ntrial("Nudge it", action="bump", target=base, force_n=0.5, duration_ms=40)\nshow(part)`);
    // The last block stands on the other two.
    expect(scene!.props.map((p) => p.standing)).toEqual([true, true, true, true]);
    expect(await said(scene!)).not.toContain("Holds");
  });
});
