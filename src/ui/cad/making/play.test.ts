import * as THREE from "three";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MakingPlan } from "../../../cad/making/types";
import { IDENTITY, slid } from "../../../cad/moves";
import type { BuildMesh } from "../mesh";
import type { Stage } from "../onStage";
import { spread, whole } from "../spread";
import { Kit } from "./kit";
import * as machines from "./machines";
import { playKey, playOf } from "./play";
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

  it("keeps playKey identical when a finished slice updates minutes, grams, and before weight text", () => {
    const { plan, mesh } = fixture();
    try {
      const beforeSlice: MakingPlan = {
        ...plan,
        before: ["Have PLA ready."],
      };
      const afterSlice: MakingPlan = {
        ...plan,
        before: ["Have PLA ready, about 42 g in all."],
        groups: plan.groups.map((g) => ({ ...g, minutes: 35, grams: 42 })),
      };
      const differentBed: MakingPlan = {
        ...plan,
        before: ["Have PLA ready."],
        groups: plan.groups.map((g) => ({ ...g, bed: [256, 256] })),
      };
      expect(playKey(afterSlice)).toBe(playKey(beforeSlice));
      expect(playKey(differentBed)).not.toBe(playKey(beforeSlice));
    } finally {
      mesh.geometry.dispose();
    }
  });
});
