import * as THREE from "three";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MakingPlan } from "../../../cad/making/types";
import { IDENTITY, slid } from "../../../cad/moves";
import type { BuildMesh } from "../mesh";
import type { Stage } from "../onStage";
import { spread, whole } from "../spread";
import { Kit } from "./kit";
import * as machines from "./machines";
import { playOf, playsOn } from "./play";
import { makePrinter } from "./printer";

/** Minimal 2D canvas stub for Node so procedural workshop textures can run without a browser. */
function stubCanvas() {
  const gradient = () => ({ addColorStop() {} });
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    save() {},
    restore() {},
    beginPath() {},
    clip() {},
    rect() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fill() {},
    stroke() {},
    fillRect() {},
    createLinearGradient: gradient,
    createRadialGradient: gradient,
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {},
  };
  return { width: 0, height: 0, getContext: () => ctx };
}

/** A single 20 × 20 × 10 mm printed block as a BuildMesh and MakingPlan. */
function fixture(): { plan: MakingPlan; mesh: BuildMesh } {
  const box = new THREE.BoxGeometry(20, 20, 10).translate(0, 0, 5);
  const count = box.getAttribute("position").count;
  box.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(count * 3).fill(0.8), 3));
  const index = box.index!;
  const mesh: BuildMesh = {
    geometry: box,
    groups: [{ faceId: "f0", start: 0, count: index.count, body: 0, kind: "planar", area: 400, center: [0, 0, 10], color: "#cccccc" }],
    edges: { lines: new Uint32Array(), starts: new Uint32Array(), closed: new Uint8Array() },
  };
  const plan: MakingPlan = {
    build: "b1",
    title: "Block",
    pieces: [{ id: "printed:block", name: "block", count: 1, process: "print", copies: [[0]], rests: [[...IDENTITY]] }],
    before: [],
    tools: [],
    buy: [],
    groups: [{
      id: "plate-1",
      title: "Print the block",
      heading: "Make the block",
      process: "print",
      makes: [{ id: "printed:block", count: 1 }],
      plate: 0,
      bed: [120, 120],
      layerMm: 0.2,
      how: [],
      ticks: [],
      lies: [{ solid: 0, move: [...slid([60, 60, 0])] }],
    }],
    steps: [{ number: 1, title: "Check the block over", body: "", takes: [], moves: [], about: [0], tick: "t1" }],
  };
  return { plan, mesh };
}

function stubStage(warm: Stage["warm"]): Stage {
  return {
    redraw: vi.fn(),
    frame: vi.fn(),
    fly: vi.fn(),
    look: vi.fn(),
    eye: () => ({ from: [0, -100, 100], to: [0, 0, 0] }),
    before: () => ({ from: [0, -100, 100], to: [0, 0, 0] }),
    project: () => null,
    size: () => ({ width: 800, height: 600 }),
    warm,
    room: () => new THREE.Texture(),
  };
}

const later = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("Build it player and workshop lifecycle", () => {
  beforeAll(() => {
    vi.stubGlobal("document", { createElement: () => stubCanvas() });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not dispose the shared BuildMesh geometry when Play is disposed", () => {
    const { plan, mesh } = fixture();
    const dispose = vi.spyOn(mesh.geometry, "dispose");
    const play = playOf(plan, mesh);
    play.dispose();
    expect(dispose).not.toHaveBeenCalled();
    mesh.geometry.dispose();
  });

  it("disposes the temporary TubeGeometry on every Strand.lay update while posing a printer", () => {
    const geometry = new THREE.BoxGeometry(20, 20, 10).translate(60, 60, 5);
    const printer = whole(makePrinter({ geometry, bed: [120, 120], layerMm: 0.2, color: "#cccccc" }));
    const dispose = vi.spyOn(THREE.TubeGeometry.prototype, "dispose");
    printer.pose(0.2);
    printer.pose(0.5);
    printer.pose(0.8);
    expect(dispose).toHaveBeenCalledTimes(3);
    printer.dispose();
    geometry.dispose();
  });

  it("disposes partial Kit resources when makePrinter is aborted mid-yield", async () => {
    const geometry = new THREE.BoxGeometry(20, 20, 10).translate(60, 60, 5);
    const kitDispose = vi.spyOn(Kit.prototype, "dispose");
    const gen = makePrinter({ geometry, bed: [120, 120], layerMm: 0.2, color: "#cccccc" });
    // Advance past layBeads and initial kit.put calls, then abort while suspended at a yield.
    for (let i = 0; i < 4; i++) expect(gen.next().done).toBe(false);
    const stop = new AbortController();
    void spread(gen, () => false, stop.signal);
    stop.abort();
    expect(kitDispose).toHaveBeenCalledTimes(1);
    geometry.dispose();
  });

  it("recovers cleanly when warming a machine fails, keeps playback advancing, and retries on re-attach", async () => {
    const { plan, mesh } = fixture();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});
      const kitDispose = vi.spyOn(Kit.prototype, "dispose");
      let attempt = 0;
      const warm = vi.fn<Stage["warm"]>(async () => {
        attempt++;
        if (attempt === 1) throw new Error("context lost");
      });
      const stage = stubStage(warm);
      const play = playOf(plan, mesh);
      play.attach(stage);
      play.play(true);
      await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      await later(30);
      expect(unhandled).not.toHaveBeenCalled();
      expect(kitDispose).toHaveBeenCalledTimes(1);
      // Playback is not wedged at t = 0 while the failed machine's chapter is active.
      expect(play.tick(0)).toBe(true);
      expect(play.tick(60)).toBe(true);
      expect(play.time()).toBeCloseTo(0.06, 4);
      // Jumping chapters and returning skips the failed machine instead of spinning forever.
      play.goTo(1);
      play.goTo(0);
      await later(30);
      expect(warm).toHaveBeenCalledTimes(1);
      // Re-attaching clears failed machines and retries preparation cleanly.
      play.attach(stage);
      await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(3), { timeout: 10_000 });
      play.dispose();
    } finally {
      process.off("unhandledRejection", unhandled);
      mesh.geometry.dispose();
    }
  });

  it("keeps playback advancing and moves on when building a machine throws before its station is recorded", async () => {
    const { plan, mesh } = fixture();
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = vi.spyOn(machines, "makePrinter").mockImplementation(function* () {
      throw new Error("corrupt beads");
    });
    const warm = vi.fn<Stage["warm"]>(async () => {});
    const stage = stubStage(warm);
    const play = playOf(plan, mesh);
    try {
      play.attach(stage);
      play.play(true);
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(warm).not.toHaveBeenCalled();
      expect(play.tick(0)).toBe(true);
      expect(play.tick(80)).toBe(true);
      expect(play.time()).toBeCloseTo(0.08, 4);
      expect(broken).toHaveBeenCalledTimes(1);
    } finally {
      play.dispose();
      mesh.geometry.dispose();
    }
  });

  it("starts no preparation or stage work after dispose", async () => {
    const { plan, mesh } = fixture();
    const warm = vi.fn<Stage["warm"]>(async () => {});
    const stage = stubStage(warm);
    const play = playOf(plan, mesh);
    try {
      play.attach(stage);
      play.dispose();
      const redraws = (stage.redraw as ReturnType<typeof vi.fn>).mock.calls.length;
      const warms = warm.mock.calls.length;
      play.goTo(1);
      play.goTo(0);
      play.seek(0.5);
      play.play(true);
      play.next();
      play.back();
      play.attach(stage);
      expect(play.tick(100)).toBe(false);
      await later(40);
      expect(stage.redraw).toHaveBeenCalledTimes(redraws);
      expect(warm).toHaveBeenCalledTimes(warms);
    } finally {
      mesh.geometry.dispose();
    }
  });

  it("plays on through a finished slice and through a build that is made the same, and starts again where either the plan or the part is another", () => {
    const { plan, mesh } = fixture();
    const other = fixture();
    try {
      const was = { plan: { ...plan, before: ["Have PLA ready."] }, mesh };
      const sliced: MakingPlan = { ...plan, before: ["Have PLA ready, about 42 g in all."], groups: plan.groups.map((g) => ({ ...g, minutes: 35, grams: 42 })) };
      expect(playsOn(was, { plan: sliced, mesh })).toBe(true);
      // A build that changed a study alone: another by its name, its mesh read anew.
      expect(playsOn(was, { plan: { ...sliced, build: "b2" }, mesh: other.mesh })).toBe(true);
      expect(playsOn(was, { plan: { ...was.plan, groups: plan.groups.map((g) => ({ ...g, bed: [256, 256] as [number, number] })) }, mesh })).toBe(false);
      expect(playsOn(was, { plan: { ...was.plan, steps: [] }, mesh })).toBe(false);
      const blue = { ...other.mesh, groups: other.mesh.groups.map((g) => ({ ...g, color: "#0000ff" })) };
      expect(playsOn(was, { plan: was.plan, mesh: blue })).toBe(false);
      other.mesh.geometry.getAttribute("position").setZ(0, 11);
      expect(playsOn(was, { plan: was.plan, mesh: other.mesh })).toBe(false);
    } finally {
      mesh.geometry.dispose();
      other.mesh.geometry.dispose();
    }
  });

  it("lands paused manual stepping at each step's completed state, replays from start on Play, and steps back reliably", () => {
    const { plan, mesh } = fixture();
    const stage = stubStage(vi.fn<Stage["warm"]>(async () => {}));
    const play = playOf(plan, mesh);
    try {
      play.attach(stage);
      // Paused navigation on a print chapter lands on the completed piece on the machine bed in its printed() orientation.
      play.goTo(0);
      const ch0 = play.line.chapters[0]!;
      expect(play.state.get().chapter).toBe(0);
      expect(ch0.settled).toBeDefined();
      expect(play.time()).toBeCloseTo(ch0.settled!, 4);
      expect(play.line.at(play.time()).machine).toMatchObject({ group: "plate-1", done: 1, making: true });
      // Stepping forward while paused lands at the last step's completed state before `built`.
      play.next();
      expect(play.state.get().chapter).toBe(1);
      expect(play.state.get().built).toBe(false);
      expect(play.time()).toBeCloseTo(play.line.built - 0.05, 4);
      // Pressing Play from a paused settled step replays that chapter from its start.
      play.play(true);
      expect(play.time()).toBeCloseTo(play.line.chapters[1]!.start + 1e-4, 4);
      play.play(false);
      // Next from the last step enters Built; Back returns to the last step, then the previous step.
      play.next();
      expect(play.state.get().built).toBe(true);
      play.back();
      expect(play.state.get().built).toBe(false);
      expect(play.state.get().chapter).toBe(1);
      play.back();
      expect(play.state.get().chapter).toBe(0);
    } finally {
      play.dispose();
      mesh.geometry.dispose();
    }
  });

  it("clamps user camera orbit above the workbench plane so dragging never clips underneath the cutting mat", () => {
    const { plan, mesh } = fixture();
    let currentEye: { from: [number, number, number]; to: [number, number, number] } = { from: [0, -150, -40], to: [0, 0, -5] };
    const look = vi.fn((eye: { from: [number, number, number]; to: [number, number, number] }) => {
      currentEye = eye;
    });
    const stage: Stage = {
      ...stubStage(vi.fn<Stage["warm"]>(async () => {})),
      eye: () => currentEye,
      look,
    };
    const play = playOf(plan, mesh);
    try {
      play.attach(stage);
      play.goTo(1);
      play.turned();
      look.mockClear();
      play.tick(100);
      expect(look).toHaveBeenCalledTimes(1);
      expect(currentEye.to[2]).toBeGreaterThanOrEqual(0);
      expect(currentEye.from[2]).toBeGreaterThanOrEqual(8);
      const dist = Math.hypot(currentEye.from[0] - currentEye.to[0], currentEye.from[1] - currentEye.to[1], currentEye.from[2] - currentEye.to[2]);
      expect((currentEye.from[2] - currentEye.to[2]) / dist).toBeGreaterThanOrEqual(Math.sin(0.08) - 1e-4);
    } finally {
      play.dispose();
      mesh.geometry.dispose();
    }
  });

  it("frames the target chapter immediately on goTo while playing instead of lingering on the previous chapter shot", () => {
    const { plan, mesh } = fixture();
    let looked: { from: [number, number, number]; to: [number, number, number] } | undefined;
    const stage: Stage = {
      ...stubStage(vi.fn<Stage["warm"]>(async () => {})),
      look: vi.fn((eye) => {
        looked = eye;
      }),
    };
    const play = playOf(plan, mesh);
    try {
      play.attach(stage);
      play.play(true);
      // Jump straight to step 2 (chapter index 1): its entry frame must use step 2's shot directly rather than step 1's printer shot.
      play.goTo(1);
      play.tick(100);
      expect(looked).toBeDefined();
      const ch1Start = play.line.chapters[1]!.start + 1e-4;
      const snapped = play.line.shotAt(ch1Start, true).shots;
      const blended = play.line.shotAt(ch1Start, false).shots;
      expect(snapped).toHaveLength(1);
      expect(blended[0]!.share).toBeLessThan(0.01);
      // Look target must sit near the block at origin (0, 0), not the printer off to the left.
      expect(Math.abs(looked!.to[0])).toBeLessThan(30);
    } finally {
      play.dispose();
      mesh.geometry.dispose();
    }
  });

  it("restarts playback when plan.flexible or plan.host changes between builds", () => {
    const { plan, mesh } = fixture();
    try {
      expect(playsOn({ plan, mesh }, { plan: { ...plan, build: "b2" }, mesh })).toBe(true);
      expect(playsOn({ plan, mesh }, { plan: { ...plan, build: "b2", flexible: [0] }, mesh })).toBe(false);
      expect(
        playsOn(
          { plan, mesh },
          {
            plan: {
              ...plan,
              build: "b2",
              host: {
                kind: "desk",
                solids: [0],
                dAxis: 1,
                sAxis: 0,
                frontSign: 1,
                outward: [0, 1, 0],
                sMin: -50,
                sMax: 50,
                dBack: -40,
                dFront: 40,
                dFar: -640,
                zMin: -25,
                zMax: 0,
                widthMm: 1400,
                depthMm: 680,
                floorDropMm: 740,
                profile: [[-640, -25], [40, -25], [40, 0], [-640, 0]],
                cutProfile: [[-40, -25], [40, -25], [40, 0], [-40, 0]],
                color: "#c8a97e",
              },
            },
            mesh,
          },
        ),
      ).toBe(false);
    } finally {
      mesh.geometry.dispose();
    }
  });
});
