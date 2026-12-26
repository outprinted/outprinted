import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { beforeAll, describe, expect, it } from "vitest";
import { block, car, joint, pieces, roller, scene, trial } from "./blocks.testing";
import { createPhysicsSim, type PhysicsSim } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, TrialAction, Vec3 } from "./types";

/**
 * Live `act()` vs headless `runTrial()` parity across all 12 trial verbs:
 * both paths run identical physics from the same settled start state and
 * match on peak speed, displacement, joint travel/final, and tilt.
 */

let mj: MainModule;
beforeAll(async () => {
  mj = await loadMujoco();
});

const RAD_TO_DEG = 180 / Math.PI;

/** Live metrics gathered by running `act()` and stepping tick-by-tick over the same observation window as `runTrial()`. */
interface LiveMetrics {
  startPos: Vec3;
  startJoint: number | null;
  startQvel: number;
  peakSpeedMps: number;
  maxDisplacementMm: number;
  peakTiltDeg: number;
  finalTiltDeg: number;
  jointMin: number | null;
  jointMax: number | null;
  jointFinal: number | null;
  leanDeg: number;
  firstMoveMs: number | null;
}

function measureLiveOnSim(sim: PhysicsSim, sc: CompiledPhysicsScene, tr: DeclaredTrial, targetBodyId: string, targetJointId: string | null, obsMs: number): LiveMetrics {
  expect(sim.act(tr)).toBeNull();
  const mjBody = sc.mjBodyIds.indexOf(targetBodyId) + 1;
  const jIdx = targetJointId ? sc.joints.findIndex((j) => j.id === targetJointId) : -1;
  const posOf = (): Vec3 => [sim.data.xpos[mjBody * 3]! * 1000, sim.data.xpos[mjBody * 3 + 1]! * 1000, sim.data.xpos[mjBody * 3 + 2]! * 1000];
  const tiltOf = () => Math.acos(Math.max(-1, Math.min(1, sim.data.xmat[mjBody * 9 + 8]!))) * RAD_TO_DEG;
  const jointOf = (snap: ReturnType<PhysicsSim["snapshot"]>) => (jIdx >= 0 ? snap.joints[jIdx]!.value : null);

  const startPos = posOf();
  const initSnap = sim.snapshot();
  const startJoint = jointOf(initSnap);
  let startQvel = 0;
  for (let k = 0; k < sim.model.nv; k++) {
    if (Math.abs(sim.data.qvel[k]!) > Math.abs(startQvel)) startQvel = sim.data.qvel[k]!;
  }
  let peakTiltDeg = tiltOf();
  let maxDisplacementMm = 0;
  let peakSpeedMps = 0;
  let leanDeg = initSnap.surface?.leanDeg ?? 0;
  let jointMin = startJoint;
  let jointMax = startJoint;
  let firstMoveMs: number | null = null;

  // Sample displacement/tilt every 10 ms to match runTrial()'s chunk loop, while sampling speed & joint every 1 ms.
  for (let t = 1; t <= obsMs; t++) {
    const snap = sim.step(1);
    const speed = snap.readings[0]?.value ?? 0;
    if (speed > peakSpeedMps) peakSpeedMps = speed;
    const jv = jointOf(snap);
    if (jv !== null) {
      if (jointMin === null || jv < jointMin) jointMin = jv;
      if (jointMax === null || jv > jointMax) jointMax = jv;
    }
    if (t % 10 === 0 || t === obsMs) {
      const curPos = posOf();
      const disp = Math.hypot(curPos[0] - startPos[0], curPos[1] - startPos[1], curPos[2] - startPos[2]);
      if (disp > maxDisplacementMm) maxDisplacementMm = disp;
      const tilt = tiltOf();
      if (tilt > peakTiltDeg) peakTiltDeg = tilt;
      if (snap.surface) leanDeg = Math.max(leanDeg, snap.surface.leanDeg);
    }
    if (firstMoveMs === null) {
      let maxQvel = 0;
      for (let k = 0; k < sim.model.nv; k++) maxQvel = Math.max(maxQvel, Math.abs(sim.data.qvel[k]!));
      if (maxQvel > 1e-3 || (snap.surface?.leanDeg ?? 0) > 1e-3 || Math.abs(snap.surface?.move[3] ?? 0) > 1e-3) {
        firstMoveMs = t;
      }
    }
  }

  const finalSnap = sim.snapshot();
  return {
    startPos,
    startJoint,
    startQvel,
    peakSpeedMps,
    maxDisplacementMm,
    peakTiltDeg,
    finalTiltDeg: tiltOf(),
    jointMin,
    jointMax,
    jointFinal: jointOf(finalSnap),
    leanDeg,
    firstMoveMs,
  };
}

function measureLive(sc: CompiledPhysicsScene, tr: DeclaredTrial, targetBodyId: string, targetJointId: string | null, obsMs: number): LiveMetrics {
  const withSpeed: CompiledPhysicsScene = { ...sc, readouts: [{ id: "spd", label: "Speed", measure: "speed", of: targetBodyId }] };
  const sim = createPhysicsSim(mj, withSpeed);
  try {
    return measureLiveOnSim(sim, withSpeed, tr, targetBodyId, targetJointId, obsMs);
  } finally {
    sim.close();
  }
}

function measureHeadless(sc: CompiledPhysicsScene, tr: DeclaredTrial) {
  const sim = createPhysicsSim(mj, sc);
  try {
    return sim.runTrial(tr);
  } finally {
    sim.close();
  }
}

/** Hinged lever on a fixed case (0..90 deg) for exact `turn` and `drive` parity checks. */
const leverScene = () =>
  scene(
    [
      block("case", [60, 40, 40], [0, 0, 20], 200, { fixed: true }),
      pieces("lever", [[[8, 8, 60], [0, 0, 70]]], 30, { com: [0, 0, 70], restPos: [0, 0, 40], parentId: "case", handle: [0, 0, 100], diagInertiaGmm2: [1.4e4, 1.4e4, 2e3] }),
    ],
    { joints: [joint("pivot", "lever", "case", [0, 0, 40], { axis: [0, 1, 0], range: [0, 90], damping: 0.005 })] },
  );

/** Sprung slide-joint button on a fixed case (0..6 mm) for exact `press` parity checks. */
const buttonScene = () =>
  scene(
    [
      block("case", [60, 60, 20], [0, 0, 10], 200, { fixed: true }),
      block("button", [14, 14, 8], [0, 0, 26], 5, { parentId: "case" }),
    ],
    { joints: [joint("cap", "button", "case", [0, 0, 26], { kind: "slide", axis: [0, 0, -1], range: [0, 6], stiffness: 180, damping: 0.35 })] },
  );

/** Drawer on a slide joint for `slide` and `drive` parity checks. */
const drawerScene = () =>
  scene(
    [
      block("case", [60, 60, 40], [0, 0, 20], 200, { fixed: true }),
      block("drawer", [40, 40, 10], [80, 0, 30], 30, { parentId: "case" }),
    ],
    { joints: [joint("run", "drawer", "case", [80, 0, 30], { kind: "slide", axis: [1, 0, 0], range: [-10, 40], damping: 0.5 })] },
  );

/** Wheeled cart with a hinged lever for `drive` + `steady` parity checks. */
const steadiedCartScene = () =>
  scene(
    [
      block("hull", [100, 40, 20], [0, 0, 25], 60),
      roller("front", 30, 60, [35, 0, 15], 8, { parentId: "hull" }),
      roller("rear", 30, 60, [-35, 0, 15], 8, { parentId: "hull" }),
      block("lever", [6, 6, 60], [0, 0, 70], 10, { parentId: "hull", restPos: [0, 0, 40] }),
    ],
    {
      joints: [
        joint("front_axle", "front", "hull", [35, 0, 15]),
        joint("rear_axle", "rear", "hull", [-35, 0, 15]),
        joint("pivot", "lever", "hull", [0, 0, 40], { axis: [0, 1, 0], range: [0, 60], damping: 0.002 }),
      ],
    },
  );

/** Spinner arm on a fixed base for `spin` parity checks. */
const spinnerScene = () =>
  scene(
    [
      block("base", [40, 40, 10], [0, 0, 5], 100, { fixed: true }),
      block("arm", [60, 10, 5], [0, 0, 20], 20, { parentId: "base" }),
    ],
    { joints: [joint("pin", "arm", "base", [0, 0, 20], { axis: [0, 0, 1], damping: 0.0005 })] },
  );

const blockScene = () => scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
const tallScene = () => scene([block("tall", [24, 24, 80], [0, 0, 40], 80)]);

/** Slow-damped hinged lid falling under gravity — still mid-swing at 300, 1100, and 2000 ms. */
const softCloseLidScene = () =>
  scene(
    [
      block("case", [60, 40, 40], [0, 0, 20], 200, { fixed: true }),
      pieces("lid", [[[80, 40, 6], [40, 0, 43]]], 40, { com: [40, 0, 43], restPos: [0, 0, 43], parentId: "case", handle: [80, 0, 43], diagInertiaGmm2: [5.5e3, 2.2e4, 2.7e4] }),
    ],
    { joints: [joint("hinge", "lid", "case", [0, 0, 43], { axis: [0, 1, 0], range: [0, 90], damping: 0.09 })] },
  );

/** Swinging hung sign on a low-damped hinge — keeps oscillating briskly past 2000 ms. */
const hungSignScene = () =>
  scene(
    [
      block("mount", [20, 40, 20], [0, 0, 120], 200, { fixed: true }),
      pieces("sign", [[[6, 40, 80], [32, 0, 68]]], 50, { com: [32, 0, 68], restPos: [0, 0, 110], parentId: "mount", diagInertiaGmm2: [3.2e4, 2.6e4, 7e3] }),
    ],
    { joints: [joint("swing", "sign", "mount", [0, 0, 110], { axis: [0, 1, 0], damping: 0.0001 })] },
  );

/** Hung sign with COM 3 mm off the hinge line: settles < 10 mm in `restIn()` so a cached rest pose exists, yet still oscillates cleanly in pure physics. */
const subtleHungSignScene = () =>
  scene(
    [
      block("mount", [20, 40, 20], [0, 0, 120], 200, { fixed: true }),
      pieces("sign", [[[6, 40, 80], [3, 0, 68]]], 50, { com: [3, 0, 68], restPos: [0, 0, 110], parentId: "mount", diagInertiaGmm2: [3.2e4, 2.6e4, 7e3] }),
    ],
    { joints: [joint("swing", "sign", "mount", [0, 0, 110], { axis: [0, 1, 0], damping: 0.0001 })] },
  );

interface ParityCase {
  label: string;
  action: TrialAction;
  make: () => CompiledPhysicsScene;
  tr: DeclaredTrial;
  body: string;
  joint: string | null;
  obsMs: number;
  /** Maximum ms before first motion after `act()` starts; null for static press against floor. */
  maxStartMs: number | null;
}

const CASES: ParityCase[] = [
  { label: "drop (free block 100 mm)", action: "drop", make: blockScene, tr: trial("drop", "box", { targetMm: 100, settleMs: 0, runMs: 1200 }), body: "box", joint: null, obsMs: 1200, maxStartMs: 5 },
  { label: "lift (free block 80 mm)", action: "lift", make: blockScene, tr: trial("lift", "box", { dir: null, targetMm: 80, speed: 200, runMs: 3200 }), body: "box", joint: null, obsMs: 3200, maxStartMs: 25 },
  { label: "push (wheeled car)", action: "push", make: () => car(), tr: trial("push", "hull", { forceN: 0.3, durationMs: 200, runMs: 1500 }), body: "hull", joint: null, obsMs: 1500, maxStartMs: 5 },
  { label: "pull (free block)", action: "pull", make: blockScene, tr: trial("pull", "box", { dir: [1, 0, 0], forceN: 2, durationMs: 600, runMs: 2200 }), body: "box", joint: null, obsMs: 2200, maxStartMs: 120 },
  { label: "press (slide-joint button 3 N, 30 ms)", action: "press", make: buttonScene, tr: trial("press", "cap", { dir: null, forceN: 3, durationMs: 30, runMs: 600 }), body: "button", joint: "cap", obsMs: 600, maxStartMs: 5 },
  { label: "press (free block down)", action: "press", make: blockScene, tr: trial("press", "box", { dir: [0, 0, -1], forceN: 10, durationMs: 400, runMs: 1600 }), body: "box", joint: null, obsMs: 1600, maxStartMs: null },
  { label: "turn (hinged lever 0.0065 N·m, 100 ms)", action: "turn", make: leverScene, tr: trial("turn", "pivot", { dir: null, torqueNm: 0.0065, durationMs: 100, runMs: 800 }), body: "lever", joint: "pivot", obsMs: 800, maxStartMs: 5 },
  { label: "drive (hinged lever with steady= base)", action: "drive", make: steadiedCartScene, tr: trial("drive", "pivot", { dir: null, targetDeg: 45, speed: 90, maxTorqueNm: 0.5, steady: "hull", runMs: 1200 }), body: "lever", joint: "pivot", obsMs: 1200, maxStartMs: 15 },
  { label: "tilt (free block 35 deg)", action: "tilt", make: blockScene, tr: trial("tilt", "box", { dir: [1, 0, 0], targetDeg: 35, speed: 20, runMs: 3500 }), body: "box", joint: null, obsMs: 3500, maxStartMs: 15 },
  { label: "bump (tall block near top)", action: "bump", make: tallScene, tr: trial("bump", "tall", { dir: [1, 0, 0], forceN: 2.5, at: [-12, 0, 68], durationMs: 40, runMs: 1200 }), body: "tall", joint: null, obsMs: 1200, maxStartMs: 5 },
  { label: "shake (free block on shaken board)", action: "shake", make: blockScene, tr: trial("shake", "box", { dir: [1, 0, 0], targetMm: 22, speed: 3, durationMs: 800, runMs: 1800 }), body: "box", joint: null, obsMs: 1800, maxStartMs: 15 },
  { label: "slide (free block 60 mm)", action: "slide", make: blockScene, tr: trial("slide", "box", { dir: [1, 0, 0], targetMm: 60, speed: 80, runMs: 2200 }), body: "box", joint: null, obsMs: 2200, maxStartMs: 120 },
  { label: "slide (slide-joint drawer 20 mm)", action: "slide", make: drawerScene, tr: trial("slide", "run", { dir: [1, 0, 0], targetMm: 20, speed: 60, runMs: 2000 }), body: "drawer", joint: "run", obsMs: 2000, maxStartMs: 15 },
  { label: "spin (hinged arm)", action: "spin", make: spinnerScene, tr: trial("spin", "pin", { speed: 720, durationMs: 500, runMs: 1600 }), body: "arm", joint: "pin", obsMs: 1600, maxStartMs: 5 },
  { label: "spin (free block about Z)", action: "spin", make: blockScene, tr: trial("spin", "box", { dir: [0, 0, 1], speed: 1080, durationMs: 400, runMs: 1500 }), body: "box", joint: null, obsMs: 1500, maxStartMs: 120 },
];

describe("live act() vs headless runTrial() parity across all 12 verbs", () => {
  it("covers all 12 declared trial actions", () => {
    expect(new Set(CASES.map((c) => c.action))).toEqual(new Set(["drop", "lift", "push", "pull", "press", "turn", "drive", "tilt", "bump", "shake", "slide", "spin"]));
  });

  it.each(CASES)("$label matches headless runTrial() in peak speed, displacement, joint travel/final, and tilt", { timeout: 30_000 }, ({ make, tr, body, joint: jId, obsMs, maxStartMs }) => {
    const sc = make();
    const headless = measureHeadless(sc, tr);
    const live = measureLive(sc, tr, body, jId, obsMs);

    if (maxStartMs !== null) {
      expect(live.firstMoveMs).not.toBeNull();
      expect(live.firstMoveMs!).toBeLessThanOrEqual(maxStartMs);
    }

    // Tight parity tolerances between live act() and headless runTrial().
    expect(Math.abs(live.peakSpeedMps - headless.peakSpeedMps)).toBeLessThan(0.01);
    expect(Math.abs(live.maxDisplacementMm - headless.maxDisplacementMm)).toBeLessThan(0.2);
    expect(Math.abs(live.peakTiltDeg - headless.peakTiltDeg)).toBeLessThan(0.2);
    expect(Math.abs(live.finalTiltDeg - headless.finalTiltDeg)).toBeLessThan(0.2);

    if (jId) {
      expect(Math.abs(live.jointMin! - headless.jointMin!)).toBeLessThan(0.1);
      expect(Math.abs(live.jointMax! - headless.jointMax!)).toBeLessThan(0.1);
      expect(Math.abs(live.jointFinal! - headless.jointFinal!)).toBeLessThan(0.1);
    }
    if (tr.action === "tilt") {
      expect(Math.abs(live.leanDeg - headless.leanDeg!)).toBeLessThan(0.1);
    }
  });

  it("executes hinged lever turn (0.0065 N·m, 100 ms) identically without slamming to the 90 deg stop", () => {
    const sc = leverScene();
    const tr = trial("turn", "pivot", { dir: null, torqueNm: 0.0065, durationMs: 100, runMs: 800 });
    const headless = measureHeadless(sc, tr);
    const live = measureLive(sc, tr, "lever", "pivot", 800);
    // Genuine small impulse travel (well below the 90 deg stop), matching identically live and headless.
    expect(headless.jointMax!).toBeGreaterThan(1);
    expect(headless.jointMax!).toBeLessThan(30);
    expect(Math.abs(live.jointMax! - headless.jointMax!)).toBeLessThan(0.05);
    expect(Math.abs(live.jointFinal! - headless.jointFinal!)).toBeLessThan(0.05);
  });

  it("executes slide-joint button press (3 N, 30 ms) identically in speed, travel, and spring return", () => {
    const sc = buttonScene();
    const tr = trial("press", "cap", { dir: null, forceN: 3, durationMs: 30, runMs: 600 });
    const headless = measureHeadless(sc, tr);
    const live = measureLive(sc, tr, "button", "cap", 600);
    expect(headless.jointMax!).toBeGreaterThan(2);
    expect(headless.peakSpeedMps).toBeGreaterThan(0.2);
    expect(Math.abs(live.peakSpeedMps - headless.peakSpeedMps)).toBeLessThan(0.005);
    expect(Math.abs(live.jointMax! - headless.jointMax!)).toBeLessThan(0.05);
    expect(Math.abs(live.jointFinal! - headless.jointFinal!)).toBeLessThan(0.05);
    // Returns cleanly to its static gravity-spring equilibrium (5 g * 9.81 / 180 N/m = 0.27 mm) after the 30 ms press ends.
    expect(live.jointFinal!).toBeCloseTo(0.27, 1);
  });

  it("supports interactive leanTo(deg) cleanly both during and after a tilt action", () => {
    const sc = blockScene();
    const sim = createPhysicsSim(mj, sc);
    try {
      expect(sim.act(trial("tilt", "box", { targetDeg: 10, runMs: 400 }))).toBeNull();
      // Mid-tilt interactive adjustment to 18 deg.
      sim.step(300);
      sim.leanTo(18);
      sim.step(3000);
      const settled = sim.snapshot();
      expect(settled.surface!.leanDeg).toBeCloseTo(18, 1);
      expect(settled.still).toBe(true);
      // Post-settle interactive adjustment back down to 6 deg wakes the sim cleanly.
      sim.leanTo(6);
      expect(sim.snapshot().still).toBe(false);
      sim.step(3000);
      const lowered = sim.snapshot();
      expect(lowered.surface!.leanDeg).toBeCloseTo(6, 1);
      expect(lowered.still).toBe(true);
    } finally {
      sim.close();
    }
  });

  it.each([300, 1100, 2000])("matches headless runTrial() exactly on a slow-damped hinged lid still moving at settleMs=%d (including after rest() and cached repeats)", { timeout: 30_000 }, (settleMs) => {
    const sc = softCloseLidScene();
    const withSpeed: CompiledPhysicsScene = { ...sc, readouts: [{ id: "spd", label: "Speed", measure: "speed", of: "lid" }] };
    const tr = trial("turn", "hinge", { dir: null, torqueNm: -0.02, durationMs: 200, settleMs, runMs: 900 });
    const headless = measureHeadless(sc, tr);

    // Measure exact pure-physics reference start state at settleMs.
    const refSim = createPhysicsSim(mj, withSpeed);
    let refStartPos: Vec3;
    let refStartJoint: number;
    try {
      const refSnap = refSim.reset(settleMs, "cad");
      const mjBody = withSpeed.mjBodyIds.indexOf("lid") + 1;
      refStartPos = [refSim.data.xpos[mjBody * 3]! * 1000, refSim.data.xpos[mjBody * 3 + 1]! * 1000, refSim.data.xpos[mjBody * 3 + 2]! * 1000];
      refStartJoint = refSnap.joints[0]!.value;
    } finally {
      refSim.close();
    }

    // Mimic browser worker lifecycle: rest() on tab open, then act() (cache miss), then move away and act() again (cache hit).
    const sim = createPhysicsSim(mj, withSpeed);
    try {
      sim.rest();
      const first = measureLiveOnSim(sim, withSpeed, tr, "lid", "hinge", 900);
      sim.step(300);
      const cached = measureLiveOnSim(sim, withSpeed, tr, "lid", "hinge", 900);

      // Confirm the lid is genuinely still moving at settleMs so this exercises the unified pure-physics start state.
      expect(Math.abs(first.startQvel)).toBeGreaterThan(0.05);

      // Start state matches pure-physics reset(settleMs) identically, and cached replay is byte-for-byte identical.
      for (let k = 0; k < 3; k++) expect(first.startPos[k]).toBeCloseTo(refStartPos[k]!, 6);
      expect(first.startJoint).toBeCloseTo(refStartJoint, 6);
      expect(cached).toEqual(first);

      // Exact live vs headless parity on all reported telemetry.
      expect(Math.abs(first.peakSpeedMps - headless.peakSpeedMps)).toBeLessThan(0.005);
      expect(Math.abs(first.maxDisplacementMm - headless.maxDisplacementMm)).toBeLessThan(0.1);
      expect(Math.abs(first.peakTiltDeg - headless.peakTiltDeg)).toBeLessThan(0.1);
      expect(Math.abs(first.finalTiltDeg - headless.finalTiltDeg)).toBeLessThan(0.1);
      expect(Math.abs(first.jointMin! - headless.jointMin!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointMax! - headless.jointMax!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointFinal! - headless.jointFinal!)).toBeLessThan(0.05);
    } finally {
      sim.close();
    }
  });

  it.each([300, 1100, 2000])("matches headless runTrial() exactly on a swinging hung sign still moving at settleMs=%d (including after rest() and cached repeats)", { timeout: 30_000 }, (settleMs) => {
    const sc = hungSignScene();
    const withSpeed: CompiledPhysicsScene = { ...sc, readouts: [{ id: "spd", label: "Speed", measure: "speed", of: "sign" }] };
    const tr = trial("bump", "sign", { dir: [1, 0, 0], forceN: 1.5, durationMs: 40, settleMs, runMs: 900 });
    const headless = measureHeadless(sc, tr);

    const refSim = createPhysicsSim(mj, withSpeed);
    let refStartPos: Vec3;
    let refStartJoint: number;
    try {
      const refSnap = refSim.reset(settleMs, "cad");
      const mjBody = withSpeed.mjBodyIds.indexOf("sign") + 1;
      refStartPos = [refSim.data.xpos[mjBody * 3]! * 1000, refSim.data.xpos[mjBody * 3 + 1]! * 1000, refSim.data.xpos[mjBody * 3 + 2]! * 1000];
      refStartJoint = refSnap.joints[0]!.value;
    } finally {
      refSim.close();
    }

    const sim = createPhysicsSim(mj, withSpeed);
    try {
      sim.rest();
      const first = measureLiveOnSim(sim, withSpeed, tr, "sign", "swing", 900);
      sim.step(200);
      const cached = measureLiveOnSim(sim, withSpeed, tr, "sign", "swing", 900);

      expect(Math.abs(first.startQvel)).toBeGreaterThan(0.1);
      for (let k = 0; k < 3; k++) expect(first.startPos[k]).toBeCloseTo(refStartPos[k]!, 6);
      expect(first.startJoint).toBeCloseTo(refStartJoint, 6);
      expect(cached).toEqual(first);

      expect(Math.abs(first.peakSpeedMps - headless.peakSpeedMps)).toBeLessThan(0.005);
      expect(Math.abs(first.maxDisplacementMm - headless.maxDisplacementMm)).toBeLessThan(0.1);
      expect(Math.abs(first.peakTiltDeg - headless.peakTiltDeg)).toBeLessThan(0.1);
      expect(Math.abs(first.finalTiltDeg - headless.finalTiltDeg)).toBeLessThan(0.1);
      expect(Math.abs(first.jointMin! - headless.jointMin!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointMax! - headless.jointMax!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointFinal! - headless.jointFinal!)).toBeLessThan(0.05);
    } finally {
      sim.close();
    }
  });

  it.each([300, 1100, 2000])("honours settleMs=%d instead of restIn()'s damped rest pose when a hung sign moves < 10 mm", { timeout: 30_000 }, (settleMs) => {
    const sc = subtleHungSignScene();
    const withSpeed: CompiledPhysicsScene = { ...sc, readouts: [{ id: "spd", label: "Speed", measure: "speed", of: "sign" }] };
    const tr = trial("bump", "sign", { dir: [1, 0, 0], forceN: 0.4, durationMs: 40, settleMs, runMs: 900 });
    const headless = measureHeadless(sc, tr);

    const sim = createPhysicsSim(mj, withSpeed);
    try {
      // Confirm restIn() actually caches a settled rest pose (< 10 mm travel) that would diverge if act() used it.
      const rested = sim.rest();
      expect(rested.still).toBe(true);

      const first = measureLiveOnSim(sim, withSpeed, tr, "sign", "swing", 900);
      sim.step(200);
      const cached = measureLiveOnSim(sim, withSpeed, tr, "sign", "swing", 900);

      expect(Math.abs(first.startQvel)).toBeGreaterThan(0.02);
      expect(cached).toEqual(first);
      expect(Math.abs(first.peakSpeedMps - headless.peakSpeedMps)).toBeLessThan(0.005);
      expect(Math.abs(first.peakTiltDeg - headless.peakTiltDeg)).toBeLessThan(0.05);
      expect(Math.abs(first.finalTiltDeg - headless.finalTiltDeg)).toBeLessThan(0.05);
      expect(Math.abs(first.jointMin! - headless.jointMin!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointMax! - headless.jointMax!)).toBeLessThan(0.05);
      expect(Math.abs(first.jointFinal! - headless.jointFinal!)).toBeLessThan(0.05);
    } finally {
      sim.close();
    }
  });

  it("reports solved contact forces on live 'force' readouts without unsolved-memory spikes", { timeout: 30_000 }, () => {
    const trayWithBlocks = scene(
      [
        block("tray", [120, 80, 10], [0, 0, 5], 100),
        block("item_a", [20, 20, 20], [-30, 0, 20], 50),
        block("item_b", [20, 20, 20], [0, 0, 20], 50),
        block("item_c", [20, 20, 20], [30, 0, 20], 50),
      ],
      { readouts: [{ id: "f", label: "Force", measure: "force", of: "tray" }] },
    );

    // Slide the loaded tray: solved contact load stays realistic (~2.5 N weight + friction, never 1e6 N garbage).
    const simSlide = createPhysicsSim(mj, trayWithBlocks);
    try {
      expect(simSlide.act(trial("slide", "tray", { dir: [1, 0, 0], targetMm: 80, speed: 120, runMs: 1200 }))).toBeNull();
      let maxForce = 0;
      for (let t = 0; t < 1200; t++) {
        const val = simSlide.step(1).readings[0]?.value ?? 0;
        expect(Number.isFinite(val)).toBe(true);
        if (val > maxForce) maxForce = val;
      }
      expect(maxForce).toBeGreaterThan(2);
      expect(maxForce).toBeLessThan(60);
    } finally {
      simSlide.close();
    }

    // Drop the loaded tray: live 'force' readout captures the real solved impact and decays back to resting load.
    const simDrop = createPhysicsSim(mj, trayWithBlocks);
    try {
      expect(simDrop.act(trial("drop", "tray", { targetMm: 60, settleMs: 0, runMs: 1200 }))).toBeNull();
      let maxForce = 0;
      let finalForce = 0;
      for (let t = 0; t < 1200; t++) {
        const val = simDrop.step(1).readings[0]?.value ?? 0;
        expect(Number.isFinite(val)).toBe(true);
        if (val > maxForce) maxForce = val;
        finalForce = val;
      }
      expect(maxForce).toBeGreaterThan(10);
      expect(maxForce).toBeLessThan(2000);
      expect(finalForce).toBeGreaterThan(2);
      expect(finalForce).toBeLessThan(30);
    } finally {
      simDrop.close();
    }
  });

  it("clears hidden settle hitN after rest(), reset(), and act() so no phantom tap fires", () => {
    const hovering = scene([block("box", [40, 40, 20], [0, 0, 35], 100)]);
    const tr = trial("push", "box", { dir: [1, 0, 0], forceN: 2, durationMs: 100, settleMs: 400, runMs: 500 });
    const sim = createPhysicsSim(mj, hovering);
    try {
      expect(sim.rest().hitN).toBe(0);
      expect(sim.reset(400).hitN).toBe(0);
      expect(sim.act(tr)).toBeNull();
      expect(sim.snapshot().hitN).toBe(0);
      sim.step(250);
      // Cached settle repeat also emits no phantom tap on the act() frame.
      expect(sim.act(tr)).toBeNull();
      expect(sim.snapshot().hitN).toBe(0);
    } finally {
      sim.close();
    }
  });

  it("returns an error message and restores a clean pose when act() diverges during settle", () => {
    const unstable = scene(
      [
        block("base", [40, 40, 20], [0, 0, 10], 200, { fixed: true }),
        pieces("pin", [[[4, 4, 4], [2, 0, 30]]], 0.001, { com: [2, 0, 30], restPos: [0, 0, 30], parentId: "base", diagInertiaGmm2: [1e-3, 1e-3, 1e-3] }),
      ],
      { joints: [joint("spring", "pin", "base", [0, 0, 30], { kind: "hinge", axis: [0, 0, 1], stiffness: 50000, damping: 0, springref: 45 })] },
    );
    const sim = createPhysicsSim(mj, unstable);
    try {
      const err = sim.act(trial("turn", "spring", { dir: null, torqueNm: 0.1, settleMs: 100, runMs: 500 }));
      expect(err).toMatch(/diverged/i);
      const snap = sim.snapshot();
      expect(snap.doing).toBeNull();
      // Cleanly restored to its spawn pose instead of leaving the diverged state on screen.
      const pinZ = sim.data.xpos[2 * 3 + 2]! * 1000;
      expect(Number.isFinite(pinZ)).toBe(true);
      expect(pinZ).toBeCloseTo(30, 1);
    } finally {
      sim.close();
    }
  });
});
