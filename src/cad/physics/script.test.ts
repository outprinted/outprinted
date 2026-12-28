import { Worker } from "node:worker_threads";
import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { beforeAll, describe, expect, it } from "vitest";
import { readPublishedProgram } from "../../shared/published";
import { onlyDraws, reachesOf } from "../../shared/reaches";
import { block, joint, scene, trial } from "./blocks.testing";
import { checkInitialPenetrations, listHeadlessScriptChecks, runHeadlessScriptChecks, stepHeadlessTo } from "./nodeRunner";
import { createScriptRuntime, loadQuickJs } from "./script";
import { createPhysicsSim } from "./sim";
import type { CompiledPhysicsScene, Vec3 } from "./types";

let mj: MainModule;
let qjs: QuickJSWASMModule;
beforeAll(async () => {
  [mj, qjs] = await Promise.all([loadMujoco(), loadQuickJs()]);
});

function withScript(sc: CompiledPhysicsScene, source: string, name = "sim.js"): CompiledPhysicsScene {
  return { ...sc, script: { name, source } };
}

/** Realistic 6-DOF mini-quadcopter frame resting on the floor at z = 15 mm (mass 120 g). */
function quadcopterScene(scriptSource: string): CompiledPhysicsScene {
  const base = scene([block("drone", [160, 160, 30], [0, 0, 15], 120)]);
  return withScript(base, scriptSource, "sim.js");
}

function applyRoom3x4M(m: readonly number[], pM: Vec3): Vec3 {
  const px = pM[0] * 1000;
  const py = pM[1] * 1000;
  const pz = pM[2] * 1000;
  return [
    (m[0]! * px + m[1]! * py + m[2]! * pz + m[3]!) * 1e-3,
    (m[4]! * px + m[5]! * py + m[6]! * pz + m[7]!) * 1e-3,
    (m[8]! * px + m[9]! * py + m[10]! * pz + m[11]!) * 1e-3,
  ];
}

function rotateRoom3x4(m: readonly number[], v: Vec3): Vec3 {
  return [
    m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2],
    m[4]! * v[0] + m[5]! * v[1] + m[6]! * v[2],
    m[8]! * v[0] + m[9]! * v[1] + m[10]! * v[2],
  ];
}

const QUADCOPTER_SIM_JS = `
class PID {
  constructor(kp, ki, kd, iCap) {
    this.kp = kp;
    this.ki = ki;
    this.kd = kd;
    this.iCap = iCap;
    this.integral = 0;
  }
  update(err, errDot, dt) {
    this.integral = Math.max(-this.iCap, Math.min(this.iCap, this.integral + err * dt));
    return this.kp * err + this.ki * this.integral + this.kd * errDot;
  }
}

const MOTORS = [
  { pos: [0.075, 0.075, 0], spin: 1 },
  { pos: [-0.075, 0.075, 0], spin: -1 },
  { pos: [-0.075, -0.075, 0], spin: 1 },
  { pos: [0.075, -0.075, 0], spin: -1 },
];

export function init(w) {
  w.control.slider("target_alt", "Target altitude", { min: 0.1, max: 1.5, step: 0.05, value: 0.5, unit: "m" });
  w.control.button("gust", "Crosswind gust");
  w.state.altPid = new PID(18, 2.0, 8.6, 0.08);
  w.state.gustUntil = -1;
  w.state.gustTriggered = false;
  w.state.maxGustTiltDeg = 0;
  w.state.postSettleMaxTiltDeg = 0;
  w.draw.ring([0, 0, 0.5], [0, 0, 1], 90, { color: "#22c55e" });
  w.show("alt", "Altitude", 0, "m");
  w.show("tilt", "Tilt", 0, "°");
  w.show("thrust", "Total thrust", 0, "N");
}

export function step(w) {
  const targetAlt = w.control.slider("target_alt", "Target altitude", { min: 0.1, max: 1.5, step: 0.05, value: 0.5, unit: "m" });
  const gustClicked = w.control.button("gust", "Crosswind gust");
  const b = w.body("drone");
  if (!b) return;

  if (gustClicked) {
    w.state.gustUntil = w.t + 0.25;
    w.state.gustTriggered = true;
  }

  const inGust = w.t < w.state.gustUntil;
  if (inGust) {
    w.setWind([4.5, 0, 0]);
    // Lateral gust drag + slight off-center roll disturbance so recovery is genuinely tested.
    w.applyForce("drone", [0.28, 0.04, 0], b.worldPoint([0, 0, 0.012]));
  } else {
    w.setWind([0, 0, 0]);
  }

  const g = 9.81;
  const altErr = targetAlt - b.pos[2];
  const azCmd = w.state.altPid.update(altErr, -b.vel[2], w.dt);

  // Horizontal hold PD -> desired world acceleration (capped tilt <= 16 deg).
  const axCmd = Math.max(-2.6, Math.min(2.6, -3.5 * b.pos[0] - 2.6 * b.vel[0]));
  const ayCmd = Math.max(-2.6, Math.min(2.6, -3.5 * b.pos[1] - 2.6 * b.vel[1]));
  const azTotal = Math.max(2.0, g + azCmd);

  const uMag = Math.hypot(axCmd, ayCmd, azTotal);
  const uDes = [axCmd / uMag, ayCmd / uMag, azTotal / uMag];

  // World attitude error cross(b.up, uDes), converted to body frame.
  const errW = [
    b.up[1] * uDes[2] - b.up[2] * uDes[1],
    b.up[2] * uDes[0] - b.up[0] * uDes[2],
    b.up[0] * uDes[1] - b.up[1] * uDes[0],
  ];
  const errB = b.localVec(errW);
  const omegaB = b.localVec(b.angvel);

  // Yaw error toward body +X aligned with world +X.
  const yawErr = Math.atan2(-b.forward[1], b.forward[0]);

  const kpAtt = 0.085;
  const kdAtt = 0.014;
  const tauX = kpAtt * errB[0] - kdAtt * omegaB[0];
  const tauY = kpAtt * errB[1] - kdAtt * omegaB[1];
  const tauZ = 0.04 * yawErr - 0.008 * omegaB[2];

  const cosTilt = Math.max(0.5, b.up[2]);
  const totalThrust = Math.max(0, Math.min(3.2, (b.mass * azTotal) / cosTilt));
  const arm = 0.075;

  // Mix 4 individual motor thrusts (each clamped to [0, 0.9 N]).
  const fBase = totalThrust / 4;
  const dfRoll = tauX / (4 * arm);
  const dfPitch = -tauY / (4 * arm);
  const thrusts = [
    fBase + dfRoll + dfPitch,
    fBase + dfRoll - dfPitch,
    fBase - dfRoll - dfPitch,
    fBase - dfRoll + dfPitch,
  ].map((f) => Math.max(0, Math.min(0.9, f)));

  let appliedTotal = 0;
  for (let i = 0; i < 4; i++) {
    const m = MOTORS[i];
    const fi = thrusts[i];
    appliedTotal += fi;
    w.applyLocalForce("drone", [0, 0, fi], m.pos);
    const pW = b.worldPoint(m.pos);
    const tipW = b.worldPoint([m.pos[0], m.pos[1], m.pos[2] + fi * 0.25]);
    w.draw.arrow(pW, tipW, { color: "#38bdf8", radiusMm: 1.5 });
  }
  w.applyLocalTorque("drone", [0, 0, tauZ]);
  w.draw.ring([0, 0, targetAlt], [0, 0, 1], 90, { color: inGust ? "#f97316" : "#22c55e" });

  const tiltDeg = (Math.acos(Math.max(-1, Math.min(1, b.up[2]))) * 180) / Math.PI;
  if (inGust && tiltDeg > w.state.maxGustTiltDeg) w.state.maxGustTiltDeg = tiltDeg;
  if (w.t > 1.2 && !inGust && tiltDeg > w.state.postSettleMaxTiltDeg) w.state.postSettleMaxTiltDeg = tiltDeg;

  w.show("alt", "Altitude", b.pos[2], "m");
  w.show("tilt", "Tilt", tiltDeg, "°");
  w.show("thrust", "Total thrust", appliedTotal, "N");
}

export const checks = [
  {
    name: "hover_05m",
    durationMs: 2000,
    check(s) {
      const b = s.body("drone");
      const altErr = Math.abs(b.pos[2] - 0.5);
      const tiltDeg = s.readouts.tilt.value;
      const passed = altErr < 0.03 && tiltDeg < 5 && Math.abs(b.vel[2]) < 0.08;
      return { passed, note: "z=" + b.pos[2].toFixed(3) + "m tilt=" + tiltDeg.toFixed(2) + "deg" };
    },
  },
  {
    name: "crosswind_recovery",
    durationMs: 2600,
    schedule: [{ atMs: 1200, inputs: { gust: true } }],
    check(s) {
      const b = s.body("drone");
      const altErr = Math.abs(b.pos[2] - 0.5);
      const tiltDeg = s.readouts.tilt.value;
      const passed = Boolean(s.state.gustTriggered) && s.state.maxGustTiltDeg > 0.5 && altErr < 0.04 && tiltDeg < 5;
      return {
        passed,
        note: "gustTilt=" + s.state.maxGustTiltDeg.toFixed(2) + "deg finalTilt=" + tiltDeg.toFixed(2) + "deg z=" + b.pos[2].toFixed(3) + "m",
      };
    },
  },
];
`;

function compileViaSim(source: string) {
  const sim = createPhysicsSim(mj, withScript(scene([block("box", [40, 40, 20], [0, 0, 10], 100)]), source), qjs);
  try {
    const err = sim.snapshot().scriptError;
    if (err) throw new Error(err);
    const checkNames = sim.scriptCheckNames();
    const snap = sim.step(1);
    if (snap.scriptError) throw new Error(snap.scriptError);
    return { checkNames, snap };
  } finally {
    sim.close();
  }
}

describe("QuickJS-NG sandboxed compiler & deterministic runtime", () => {
  it("compiles all supported ESM export styles and preserves deterministic Math.random / w.rand", () => {
    const named = compileViaSim(`
      class Helper { constructor(k) { this.k = k; } }
      export function init(w) { w.state.h = new Helper(2); }
      export function step(w) { w.show("r", "R", w.state.h.k + Math.random(), ""); }
      export let checks = [{ name: "a", durationMs: 100 }];
    `);
    expect(named.checkNames).toEqual(["a"]);
    expect(named.snap.readings.find((r) => r.id === "r")?.value).toBeGreaterThanOrEqual(2);

    const defExport = compileViaSim(`
      function myInit(w) { w.state.ok = 7; }
      function myStep(w) { w.show("ok", "Ok", w.state.ok, ""); }
      export default { init: myInit, step: myStep, checks: [{ name: "d" }] };
    `);
    expect(defExport.checkNames).toEqual(["d"]);
    expect(defExport.snap.readings.find((r) => r.id === "ok")?.value).toBe(7);

    const braced = compileViaSim(`
      const doInit = (w) => { w.state.ok = 9; };
      const doStep = (w) => { w.show("ok", "Ok", w.state.ok, ""); };
      const list = [{ name: "b" }];
      export { doInit as init, doStep as step, list as checks };
    `);
    expect(braced.checkNames).toEqual(["b"]);
    expect(braced.snap.readings.find((r) => r.id === "ok")?.value).toBe(9);

    // Seeded Math.random and w.rand() reset identically on every reset().
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function init(w) { w.state.seq = [Math.random(), w.rand()]; }
      export function step(w) { w.state.seq.push(Math.random(), w.rand()); }
      export const checks = [{ name: "rng", durationMs: 5, check(s) { return s.state.seq.length === 12; } }];
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      sim.reset(0);
      sim.step(3);
      const run1 = sim.runScriptChecks("rng")[0]!;
      sim.reset(0);
      const run2 = sim.runScriptChecks("rng")[0]!;
      expect(run1.passed).toBe(true);
      expect(run2).toEqual(run1);

      const seqScript = withScript(
        scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
        `
        export function step(w) { w.show("r", "R", Math.random() + w.rand(), ""); }
        `,
      );
      const simA = createPhysicsSim(mj, seqScript, qjs);
      const simB = createPhysicsSim(mj, seqScript, qjs);
      try {
        const a1 = simA.step(10).readings[0]!.value;
        const b1 = simB.step(10).readings[0]!.value;
        simA.reset(0);
        const a2 = simA.step(10).readings[0]!.value;
        expect(a1).toBe(b1);
        expect(a2).toBe(a1);
      } finally {
        simA.close();
        simB.close();
      }
    } finally {
      sim.close();
    }
  });

  it("blocks static/dynamic imports, neutralizes all sandbox escapes, and provides deterministic Date & performance", () => {
    // Static import fails cleanly via QuickJS module loader.
    expect(() => compileViaSim(`import fs from "fs"; export function step() {}`)).toThrow(/Imports are not allowed/i);

    // Syntax wrapper breakout `}).call()` fails as a SyntaxError inside QuickJS module evaluation.
    expect(() => compileViaSim(`}).call(this); export function step() {}`)).toThrow();

    // Comments and string literals containing blocked words compile cleanly.
    expect(() =>
      compileViaSim(`
      // import fs from "fs"; x.constructor.constructor
      export function step(w) { w.draw.label([0, 0, 0], 'import("fs") ["constructor"]'); }
    `),
    ).not.toThrow();

    // All 4 classic sandbox escape patterns + host globals cannot reach host `process`, `require`, `fetch`, `crypto`, `Intl`, or `setTimeout`.
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
    const escapeProbes = [
      `const k = "const" + "ructor"; export function step() { return ({})[k][k]("return process")(); }`,
      `export function step() { const { constructor: F } = () => {}; return F("return process")(); }`,
      `export function step() { return (() => {}).\\u0063onstructor("return process")(); }`,
      `export function step() { return import("fs"); }`,
      `export function step() { return fetch("https://example.com"); }`,
      `export function step() { return process.env.HOME; }`,
      `export function step() { return require("fs"); }`,
      `export function step() { return crypto.getRandomValues(new Uint8Array(4)); }`,
      `export function step() { return new Intl.DateTimeFormat(); }`,
      `export function step() { return setTimeout(() => {}, 1); }`,
    ];
    for (const src of escapeProbes) {
      const sim = createPhysicsSim(mj, withScript(base, src), qjs);
      try {
        const snap = sim.step(1);
        expect(snap.scriptError, src).toBeTruthy();
      } finally {
        sim.close();
      }
    }

    // Verify guest globalThis lacks host APIs and Date/performance are deterministic sim-clock values.
    const clockSc = withScript(
      base,
      `
      export function init(w) {
        w.state.t0DateNow = Date.now();
        w.state.t0NewDate = new Date().getTime();
        w.state.t0Perf = performance.now();
      }
      export function step(w) {
        w.state.lastDateNow = Date.now();
        w.state.lastNewDate = new Date().getTime();
        w.state.lastPerf = performance.now();
      }
      export const checks = [{
        name: "clock_and_globals",
        durationMs: 250,
        check(s) {
          const { constructor: F } = () => {};
          const g = F("return globalThis")();
          const noHostGlobals =
            typeof g.process === "undefined" &&
            typeof g.require === "undefined" &&
            typeof g.fetch === "undefined" &&
            typeof g.crypto === "undefined" &&
            typeof g.Intl === "undefined" &&
            typeof g.setTimeout === "undefined";
          const explicitMs = new Date(1700000000000).getTime() === 1700000000000;
          const isDateInst = new Date() instanceof Date;
          const parseOk = Date.parse("2020-01-01T00:00:00.000Z") === 1577836800000;
          const utcOk = Date.UTC(2020, 0, 1) === 1577836800000;
          const startZero = s.state.t0DateNow === 0 && s.state.t0NewDate === 0 && s.state.t0Perf === 0;
          const endClock =
            s.state.lastDateNow === 249 &&
            s.state.lastNewDate === 249 &&
            Math.abs(s.state.lastPerf - 249) < 0.01 &&
            Date.now() === 250 &&
            Math.abs(performance.now() - 250) < 0.01;
          return {
            passed: noHostGlobals && explicitMs && isDateInst && parseOk && utcOk && startZero && endClock,
            note: "noHost=" + noHostGlobals + " start0=" + startZero + " end=" + s.state.lastDateNow + "/" + Date.now(),
          };
        },
      }];
      `,
    );
    const clockSim = createPhysicsSim(mj, clockSc, qjs);
    try {
      const [rep1] = clockSim.runScriptChecks();
      const [rep2] = clockSim.runScriptChecks();
      expect(rep1!.passed, rep1!.notes.join("; ")).toBe(true);
      expect(rep2).toEqual(rep1);
    } finally {
      clockSim.close();
    }
  });

  it("isolates prototype mutations across documents and cannot bypass teleported detection", () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
    const poisonSc = withScript(
      base,
      `
      Array.prototype.push = function() { throw new Error("poisoned push"); };
      Float64Array.prototype.set = function() {};
      export function step(w) { w.show("ok", "OK", 1, ""); }
      `,
    );
    const cleanSc = withScript(
      base,
      `
      export function init(w) {
        const arr = [1, 2];
        arr.push(3);
        const f = new Float64Array(2);
        f.set([4, 5]);
        w.state.sum = arr.length + f[0] + f[1];
      }
      export const checks = [{
        name: "clean_protos",
        durationMs: 10,
        check(s) { return s.state.sum === 12; },
      }];
      `,
    );

    const simA = createPhysicsSim(mj, poisonSc, qjs);
    const simB = createPhysicsSim(mj, cleanSc, qjs);
    try {
      simA.step(2);
      // Host V8 prototypes are completely untouched.
      const hostArr: number[] = [];
      hostArr.push(7);
      const hostF64 = new Float64Array(2);
      hostF64.set([3, 4]);
      expect(hostArr).toEqual([7]);
      expect(Array.from(hostF64)).toEqual([3, 4]);

      // Document B sees completely clean prototypes.
      const [repB] = simB.runScriptChecks();
      expect(repB!.passed).toBe(true);

      // Defense-in-depth: even if Float64Array.prototype.set is sabotaged on the host, snapshotQState uses indexed loops and still detects qpos tampering.
      const simC = createPhysicsSim(
        mj,
        withScript(
          base,
          `
          export function step(w) {
            w.show("t", "T", w.t, "s");
          }
          `,
        ),
        qjs,
      );
      const origSet = Float64Array.prototype.set;
      let setCalls = 0;
      Float64Array.prototype.set = function () {
        setCalls++;
      };
      try {
        const snap = simC.step(2);
        expect(snap.scriptError).toBeNull();
        expect(snap.teleported).toBe(false);
        expect(setCalls).toBe(0);

        // Verify honesty check detects qpos mutation while Float64Array.prototype.set is sabotaged in both guest and host.
        const fakeQpos = new Float64Array([0, 0, 0.01]);
        const fakeSnap = new Float64Array(3);
        const rt = createScriptRuntime(
          `Float64Array.prototype.set = () => {}; export function step(w) { w.body("box"); }`,
          qjs,
          {
            dt: 0.001,
            defaultGravity: [0, 0, -9.81],
            defaultWind: [0, 0, 0],
            time: () => 0,
            resolveBody: () => {
              fakeQpos[2] = 0.5;
              return null;
            },
            readBody: () => {
              throw new Error("unreachable");
            },
            bodyComM: () => [0, 0, 0],
            rotateByBody: (_b, v) => v,
            readSite: () => null,
            resolveJoint: () => null,
            readJoint: () => null,
            readSensor: () => null,
            readTendon: () => null,
            setCtrl: () => false,
            setEqActive: () => false,
            setGravity: () => {},
            setWind: () => {},
            restoreEnvironment: () => {},
            applyBufferedWrenches: () => {},
            snapshotSolvedContacts: () => [],
            snapshotQState: () => {
              for (let i = 0; i < fakeSnap.length; i++) fakeSnap[i] = fakeQpos[i]!;
            },
            didQStateChange: () => {
              for (let i = 0; i < fakeSnap.length; i++) if (fakeQpos[i] !== fakeSnap[i]) return true;
              return false;
            },
          },
        );
        try {
          rt.resetAndInit();
          rt.runStep();
          expect(rt.teleported).toBe(true);
        } finally {
          rt.dispose();
        }
      } finally {
        Float64Array.prototype.set = origSet;
        simC.close();
      }
    } finally {
      simA.close();
      simB.close();
    }
  });

  it("interrupts infinite loops in top-level, init, step, and check in under 1 s without hanging", { timeout: 30_000 }, async () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
    const cases: Array<{ label: string; src: string }> = [
      { label: "top-level", src: `while (true) {} export function step() {}` },
      { label: "init", src: `export function init() { while (true) {} } export const checks = [{ name: "hang_init", durationMs: 20 }];` },
      { label: "step", src: `export function step() { while (true) {} } export const checks = [{ name: "hang_step", durationMs: 20 }];` },
      {
        label: "check",
        src: `export function step() {} export const checks = [{ name: "hang_check", durationMs: 20, check() { while (true) {} } }];`,
      },
    ];

    for (const c of cases) {
      const t0 = performance.now();
      // Pass a tight callTimeoutMs for init (which runs once on construct and once inside runScriptChecks) so every case finishes well under 1 s.
      const sim = createPhysicsSim(mj, withScript(base, c.src), qjs, { callTimeoutMs: 120, stepTimeoutMs: 80 });
      try {
        const [rep] = sim.runScriptChecks();
        const elapsed = performance.now() - t0;
        expect(elapsed, c.label).toBeLessThan(1000);
        expect(rep!.passed, c.label).toBe(false);
        expect(rep!.error, c.label).toMatch(/timed out|interrupted/i);
      } finally {
        sim.close();
      }
    }

    // Default watchdog budgets also interrupt step(w) cleanly in headless worker_threads and leave the pool healthy.
    const healthy = withScript(
      base,
      `
      export function step(w) { w.show("t", "T", w.t, "s"); }
      export const checks = [{ name: "ok", durationMs: 50, check: (s) => s.readouts.t.value > 0.04 }];
      `,
    );
    const infiniteStep = withScript(
      base,
      `
      export function step() { while (true) {} }
      export const checks = [{ name: "hang", durationMs: 50 }];
      `,
    );

    const baseline = await runHeadlessScriptChecks(healthy);
    expect(baseline[0]?.passed).toBe(true);

    const t0 = performance.now();
    const [hungRep] = await runHeadlessScriptChecks(infiniteStep);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(hungRep!.passed).toBe(false);
    expect(hungRep!.error).toMatch(/timed out|interrupted/i);

    const after = await runHeadlessScriptChecks(healthy);
    expect(after).toEqual(baseline);
  });

  it("rejects async hooks and Promise returns cleanly without leaking host unhandled rejections", async () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
    const leaked: unknown[] = [];
    const onUnhandled = (reason: unknown) => leaked.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const asyncCases = [
        `export async function init() { throw new Error("init reject"); } export const checks = [{ name: "c", durationMs: 10 }];`,
        `export async function step() { throw new Error("step reject"); } export const checks = [{ name: "c", durationMs: 10 }];`,
        `export const checks = [{ name: "c", durationMs: 10, schedule: [{ atMs: 0, async run() { throw new Error("sched reject"); } }] }];`,
        `export const checks = [{ name: "c", durationMs: 10, check() { return Promise.reject(new Error("check reject")); } }];`,
        `export const checks = [{ name: "c", durationMs: 10, check() { return Promise.resolve(true); } }];`,
        `export function step() { queueMicrotask(() => {}); } export const checks = [{ name: "c", durationMs: 10 }];`,
      ];

      for (const src of asyncCases) {
        const sim = createPhysicsSim(mj, withScript(base, src), qjs);
        try {
          const [rep] = sim.runScriptChecks();
          expect(rep!.passed, src).toBe(false);
          expect(rep!.error, src).toMatch(/synchronous/i);
        } finally {
          sim.close();
        }
      }

      // Allow any stray host microtasks/rejections to surface if they existed.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(leaked).toEqual([]);

      // Subsequent headless job succeeds cleanly.
      const healthy = withScript(
        base,
        `export const checks = [{ name: "ok", durationMs: 20, check: () => true }];`,
      );
      const [okRep] = await runHeadlessScriptChecks(healthy);
      expect(okRep!.passed).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("enforces the strict check(summary) return contract", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export const checks = [
        { name: "ret_false", durationMs: 5, check: () => false },
        { name: "ret_string", durationMs: 5, check: () => "height too low" },
        { name: "ret_empty_string", durationMs: 5, check: () => "   " },
        { name: "ret_undefined", durationMs: 5, check: () => undefined },
        { name: "ret_null", durationMs: 5, check: () => null },
        { name: "ret_zero", durationMs: 5, check: () => 0 },
        { name: "ret_nan", durationMs: 5, check: () => NaN },
        { name: "ret_typo_obj", durationMs: 5, check: () => ({ pass: false }) },
        { name: "ret_promise", durationMs: 5, check: () => Promise.resolve(true) },
        { name: "ret_true", durationMs: 5, check: () => true },
        { name: "ret_obj_true", durationMs: 5, check: () => ({ passed: true, note: "verified" }) },
        { name: "ret_obj_false", durationMs: 5, check: () => ({ passed: false, note: "failed check" }) },
      ];
      `,
    );

    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const reps = Object.fromEntries(sim.runScriptChecks().map((r) => [r.name, r]));
      expect(reps.ret_false!.passed).toBe(false);
      expect(reps.ret_string!.passed).toBe(false);
      expect(reps.ret_string!.notes).toContain("height too low");
      expect(reps.ret_empty_string!.passed).toBe(false);
      expect(reps.ret_empty_string!.notes.join(" ")).toMatch(/empty string/i);
      expect(reps.ret_undefined!.passed).toBe(false);
      expect(reps.ret_undefined!.notes.join(" ")).toMatch(/Check must return true, false, or \{ passed: boolean/);
      expect(reps.ret_null!.passed).toBe(false);
      expect(reps.ret_zero!.passed).toBe(false);
      expect(reps.ret_nan!.passed).toBe(false);
      expect(reps.ret_typo_obj!.passed).toBe(false);
      expect(reps.ret_promise!.passed).toBe(false);
      expect(reps.ret_true!.passed).toBe(true);
      expect(reps.ret_obj_true!.passed).toBe(true);
      expect(reps.ret_obj_true!.notes).toContain("verified");
      expect(reps.ret_obj_false!.passed).toBe(false);
      expect(reps.ret_obj_false!.notes).toContain("failed check");
    } finally {
      sim.close();
    }
  });

  it("caps overlay commands at 256 per tick and clears them each tick", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function step(w) {
        const n = w.tick === 0 ? 400 : 3;
        for (let i = 0; i < n; i++) w.draw.sphere([0, 0, i * 0.001], 5);
      }
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      expect(sim.step(1).overlay).toHaveLength(256);
      expect(sim.step(1).overlay).toHaveLength(3);
    } finally {
      sim.close();
    }
  });
});

describe("schedule preservation, trial determinism, sleep guard, overlays, poses, and disclosure", () => {
  it("preserves schedule[].run(w) upward force into step(1) so 5 N lifts a 60 g block", () => {
    // 60 g block resting at z = 10 mm; schedule applies 5 N upward on ticks 0..24 even while step(w) also runs.
    const events = Array.from({ length: 25 }, (_, i) => `{ atMs: ${i}, run(w) { w.applyForce("box", [0, 0, 5]); w.draw.sphere([0, 0, 0.05], 8); } }`).join(",");
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 60)]),
      `
      export function step(w) {
        const b = w.body("box");
        if (b && b.pos[2] > (w.state.peakZ || 0)) w.state.peakZ = b.pos[2];
      }
      export const checks = [{
        name: "schedule_lift",
        durationMs: 120,
        schedule: [${events}],
        check(s) {
          return { passed: s.state.peakZ > 0.04, note: "peakZ=" + s.state.peakZ.toFixed(4) };
        },
      }];
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const [rep] = sim.runScriptChecks();
      expect(rep!.passed, rep!.notes.join("; ")).toBe(true);
      expect(rep!.peakScriptForceN).toBeCloseTo(5, 3);
    } finally {
      sim.close();
    }

    // schedule[].run(w) toggling setEqActive applies before step(1)'s substeps even without a step(w) export.
    const baseWeld = scene([block("payload", [40, 40, 40], [0, 0, 220], 100)]);
    const weldMjcf = baseWeld.mjcf.replace(
      "</mujoco>",
      `  <equality>\n    <weld name="sched_latch" body1="payload" active="true"/>\n  </equality>\n</mujoco>`,
    );
    const weldSc = withScript(
      { ...baseWeld, mjcf: weldMjcf },
      `
      export const checks = [{
        name: "sched_eq_release",
        durationMs: 450,
        schedule: [{ atMs: 100, run(w) { w.setEqActive("sched_latch", false); } }],
        check(s) {
          const b = s.body("payload");
          return { passed: b.pos[2] < 0.05, note: "finalZ=" + b.pos[2].toFixed(3) };
        },
      }];
      `,
    );
    const weldSim = createPhysicsSim(mj, weldSc, qjs);
    try {
      const [rep] = weldSim.runScriptChecks();
      expect(rep!.passed, rep!.notes.join("; ")).toBe(true);
      expect(rep!.eqToggled).toEqual(["sched_latch"]);
    } finally {
      weldSim.close();
    }
  });

  it("keeps declared trials deterministic regardless of order when sim.js is present", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function init(w) {
        w.state.count = 0;
      }
      export function step(w) {
        w.state.count++;
        // Time- and state-dependent lateral nudge that depends on settle ticks advancing script state identically.
        if (w.state.count > 120 && w.state.count <= 260) {
          w.applyForce("box", [0.8 + 0.002 * w.state.count, 0, 0]);
        }
      }
      `,
    );
    const tr1 = trial("push", "box", { id: "t1", name: "t1", forceN: 1.2, dir: [1, 0, 0], durationMs: 120, settleMs: 150, runMs: 500 });
    const tr2 = trial("push", "box", { id: "t2", name: "t2", forceN: 1.2, dir: [1, 0, 0], durationMs: 120, settleMs: 150, runMs: 500 });

    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const r1 = sim.runTrial(tr1);
      const r2 = sim.runTrial(tr2);
      expect(r1.maxDisplacementMm).toBeGreaterThan(5);
      expect(r2.maxDisplacementMm).toBe(r1.maxDisplacementMm);
      expect(r2.peakSpeedMps).toBe(r1.peakSpeedMps);
      expect(r2.finalTiltDeg).toBe(r1.finalTiltDeg);
    } finally {
      sim.close();
    }
  });

  it("never auto-sleeps live playback while a healthy script has step(w) waiting for w.t >= 2", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function init(w) {
        w.state.fired = false;
      }
      export function step(w) {
        if (w.t >= 2.0 && w.t < 2.06) {
          w.state.fired = true;
          w.applyForce("box", [0, 0, 8]);
        }
        w.show("fired", "Fired", w.state.fired ? 1 : 0, "");
      }
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      sim.rest();
      const at800 = sim.step(800);
      expect(at800.still).toBe(false);
      const at1600 = sim.step(800);
      expect(at1600.still).toBe(false);
      const at2100 = sim.step(500);
      expect(at2100.still).toBe(false);
      expect(at2100.readings.find((r) => r.id === "fired")?.value).toBe(1);
      expect(at2100.bodies[0]!.posMm[2]).toBeGreaterThan(30);
    } finally {
      sim.close();
    }
  });

  it("transforms w.draw overlays into room space while the surface leans", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function step(w) {
        w.draw.arrow([0, 0, 0.01], [0.02, 0.01, 0.08], { color: "#38bdf8" });
        w.draw.line([[0, 0, 0.02], [0.04, 0, 0.02]], { color: "#f97316" });
        w.draw.ring([0, 0, 0.05], [0, 0, 1], 25, { color: "#22c55e" });
        w.draw.sphere([0.01, -0.02, 0.04], 10, { color: "#eab308" });
        w.draw.label([0, 0, 0.09], "top", { color: "#ffffff" });
      }
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      expect(sim.act(trial("tilt", "box", { dir: [1, 0, 0], targetDeg: 30, speed: 60, runMs: 1200 }))).toBeNull();
      const snap = sim.step(800);
      expect(snap.surface).not.toBeNull();
      expect(snap.surface!.leanDeg).toBeGreaterThan(20);
      const m = snap.surface!.move;
      const overlay = snap.overlay!;
      expect(overlay).toHaveLength(5);

      const arrow = overlay[0]!;
      expect(arrow.kind).toBe("arrow");
      if (arrow.kind === "arrow") {
        expect(arrow.fromM).toEqual(applyRoom3x4M(m, [0, 0, 0.01]));
        expect(arrow.toM).toEqual(applyRoom3x4M(m, [0.02, 0.01, 0.08]));
      }
      const line = overlay[1]!;
      expect(line.kind).toBe("line");
      if (line.kind === "line") {
        expect(line.pointsM).toEqual([applyRoom3x4M(m, [0, 0, 0.02]), applyRoom3x4M(m, [0.04, 0, 0.02])]);
      }
      const ring = overlay[2]!;
      expect(ring.kind).toBe("ring");
      if (ring.kind === "ring") {
        expect(ring.centerM).toEqual(applyRoom3x4M(m, [0, 0, 0.05]));
        const expectedNormal = rotateRoom3x4(m, [0, 0, 1]);
        expect(ring.normal[0]).toBeCloseTo(expectedNormal[0], 6);
        expect(ring.normal[1]).toBeCloseTo(expectedNormal[1], 6);
        expect(ring.normal[2]).toBeCloseTo(expectedNormal[2], 6);
        expect(ring.normal[0]).toBeGreaterThan(0.3);
      }
      const sphere = overlay[3]!;
      expect(sphere.kind).toBe("sphere");
      if (sphere.kind === "sphere") {
        expect(sphere.centerM).toEqual(applyRoom3x4M(m, [0.01, -0.02, 0.04]));
      }
      const label = overlay[4]!;
      expect(label.kind).toBe("label");
      if (label.kind === "label") {
        expect(label.posM).toEqual(applyRoom3x4M(m, [0, 0, 0.09]));
      }
    } finally {
      sim.close();
    }
  });

  it("uses the default spawn pose when pose is omitted, lists script check names, and returns [] for unmatched filters", async () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)], {
      spawnPoses: [{ id: "raised", name: "Raised", default: true, poses: { box: { offsetMm: [0, 0, 120], rotDeg: [0, 0, 0] } } }],
    });
    const sc = withScript(
      base,
      `
      export function init(w) {
        w.state.startZ = w.body("box").pos[2];
      }
      export const checks = [
        {
          name: "default_pose_check",
          durationMs: 10,
          check(s) {
            return { passed: s.state.startZ > 0.12 && s.state.startZ < 0.14, note: "startZ=" + s.state.startZ.toFixed(3) };
          },
        },
        {
          name: "explicit_cad_check",
          durationMs: 10,
          pose: "cad",
          check(s) {
            return { passed: s.state.startZ < 0.02, note: "startZ=" + s.state.startZ.toFixed(3) };
          },
        },
      ];
      `,
    );

    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      expect(sim.scriptCheckNames()).toEqual(["default_pose_check", "explicit_cad_check"]);
      expect(sim.runScriptChecks("does_not_exist")).toEqual([]);
      const reps = sim.runScriptChecks();
      expect(reps.map((r) => r.passed)).toEqual([true, true]);
    } finally {
      sim.close();
    }

    expect(await listHeadlessScriptChecks(sc)).toEqual(["default_pose_check", "explicit_cad_check"]);
    expect(await runHeadlessScriptChecks(sc, { name: "does_not_exist" })).toEqual([]);
    const snapAt0 = await stepHeadlessTo(sc, { atMs: 0 });
    expect(snapAt0.activePoseId).toBe("raised");
    expect(snapAt0.bodies[0]!.posMm[2]).toBeCloseTo(130, 0);
  });

  it("discloses active script interventions and script errors during declared trials", () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
    const tiltTr = trial("tilt", "box", { dir: [1, 0, 0], targetDeg: 35, speed: 40, settleMs: 0, runMs: 900 });

    const cheatSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        export function step(w) {
          w.applyForce("box", [0, 0, -5]);
        }
        `,
      ),
      qjs,
    );
    try {
      const rep = cheatSim.runTrial(tiltTr);
      expect(rep.notes.some((n) => /sim\.js/i.test(n) && /5\.00 N/.test(n))).toBe(true);
    } finally {
      cheatSim.close();
    }

    const throwSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        export function step() {
          throw new Error("boom in step");
        }
        `,
      ),
      qjs,
    );
    try {
      const rep = throwSim.runTrial(tiltTr);
      expect(rep.notes.some((n) => /boom in step/.test(n))).toBe(true);
    } finally {
      throwSim.close();
    }
  });
});

describe("buffered substep actuation, MuJoCo primitives, and magnetic latch", () => {
  it("applies buffered applyLocalForce and applyLocalTorque accurately across sub > 1 substeps and discloses gravityOverride", () => {
    // Include a stiff sprung light joint so neededSubsteps() forces sub >= 4 on EVERY tick!
    const sc = withScript(
      scene(
        [
          block("base", [20, 20, 20], [200, 0, 10], 200, { fixed: true }),
          block("vibrator", [10, 10, 10], [200, 0, 30], 5, { parentId: "base" }),
          block("flyer", [40, 40, 40], [0, 0, 100], 100),
        ],
        {
          joints: [joint("stiff_j", "vibrator", "base", [200, 0, 30], { kind: "slide", axis: [0, 0, 1], range: [-5, 5], stiffness: 5000, damping: 0.2 })],
        },
      ),
      `
      export function init(w) {
        w.setGravity([0, 0, 0]);
      }
      export function step(w) {
        // 0.5 N on 0.1 kg -> a = 5 m/s^2; 0.002 N·m about Z on I_zz = 100*(40^2+40^2)/12 * 1e-9 = 2.6667e-5 kg·m^2 -> alpha = 75 rad/s^2.
        w.applyLocalForce("flyer", [0, 0, 0.5]);
        w.applyLocalTorque("flyer", [0, 0, 0.002]);
        const b = w.body("flyer");
        w.show("vz", "Vz", b.vel[2], "m/s");
        w.show("wz", "Wz", b.angvel[2], "rad/s");
        w.show("z", "Z", b.pos[2], "m");
      }
      export const checks = [{
        name: "substep_impulse",
        durationMs: 200,
        check(s) {
          const b = s.body("flyer");
          // Exact analytical: vz = 5 * 0.2 = 1.0 m/s, dz = 0.5 * 5 * 0.04 = 0.10 m, wz = 75 * 0.2 = 15.0 rad/s.
          return Math.abs(b.vel[2] - 1.0) < 0.02 && Math.abs((b.pos[2] - 0.1) - 0.1) < 0.005 && Math.abs(b.angvel[2] - 15.0) < 0.3;
        },
      }];
      `,
    );

    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const [rep] = sim.runScriptChecks();
      expect(rep!.passed).toBe(true);
      expect(rep!.peakScriptForceN).toBeCloseTo(0.5, 3);
      expect(rep!.peakScriptTorqueNm).toBeCloseTo(0.002, 4);
      expect(rep!.gravityOverride).toEqual([0, 0, 0]);
      expect(sim.model.opt.gravity[2]).toBeCloseTo(0, 6);
    } finally {
      sim.close();
    }
  });

  it("toggles a MuJoCo 4.2 weld magnetic latch via setEqActive, reads primitives, and discloses actuator torque and toggled equalities", () => {
    const base = scene(
      [
        block("anchor", [30, 30, 20], [0, 0, 350], 200, { fixed: true }),
        block("arm", [60, 14, 14], [30, 0, 350], 40, { parentId: "anchor", restPos: [0, 0, 350] }),
        block("payload", [40, 40, 40], [0, 0, 220], 100),
      ],
      {
        joints: [joint("arm_j", "arm", "anchor", [0, 0, 350], { axis: [0, 1, 0], damping: 0.002 })],
      },
    );

    const mjcf = base.mjcf
      .replace(
        '<geom name="payload_p0"',
        '<site name="payload_top" pos="0 0 0.02" size="0.005"/>\n      <geom name="payload_p0"',
      )
      .replace(
        '<geom name="anchor_p0"',
        '<site name="anchor_bot" pos="0 0 -0.01" size="0.005"/>\n      <geom name="anchor_bot_mark" type="sphere" size="0.001" contype="0" conaffinity="0"/>\n      <geom name="anchor_p0"',
      )
      .replace(
        "</mujoco>",
        [
          "  <tendon>",
          '    <spatial name="tether"><site site="anchor_bot"/><site site="payload_top"/></spatial>',
          "  </tendon>",
          "  <actuator>",
          '    <motor name="arm_motor" joint="arm_j" gear="1"/>',
          "  </actuator>",
          "  <equality>",
          '    <weld name="mag_latch" body1="payload" active="true"/>',
          "  </equality>",
          "  <sensor>",
          '    <framepos name="payload_pos" objtype="site" objname="payload_top"/>',
          '    <jointpos name="arm_angle" joint="arm_j"/>',
          "  </sensor>",
          "</mujoco>",
        ].join("\n"),
      );

    const latchScript = `
      export function init(w) {
        w.control.button("latch", "Magnet", { toggle: true, active: true });
        w.state.heldZ = null;
        w.state.floorHit = false;
        w.state.sawSite = false;
        w.state.sawTendon = false;
        w.state.sawSensor = false;
      }
      export function step(w) {
        const on = w.control.button("latch", "Magnet", { toggle: true, active: true });
        w.setEqActive("mag_latch", on);
        w.setCtrl("arm_motor", 0.02);

        const b = w.body("payload");
        const s = w.site("payload_top");
        const ten = w.tendon("tether");
        const pSens = w.sensor("payload_pos");
        const jSens = w.sensor("arm_angle");
        if (s && Math.abs(s.pos[2] - (b.pos[2] + 0.02)) < 0.005) w.state.sawSite = true;
        if (ten && ten.length > 0.05) w.state.sawTendon = true;
        if (Array.isArray(pSens) && pSens.length === 3 && typeof jSens === "number") w.state.sawSensor = true;

        if (w.tick === 150) w.state.heldZ = b.pos[2];
        const hits = w.contacts("payload");
        if (hits.some((c) => c.other === "world_floor" && c.forceN > 0.5)) {
          w.state.floorHit = true;
        }
        w.show("z", "Payload Z", b.pos[2], "m");
      }
      export const checks = [
        {
          name: "magnetic_latch_release",
          durationMs: 700,
          schedule: [{ atMs: 200, inputs: { latch: false } }],
          check(s) {
            const b = s.body("payload");
            const j = s.joint("arm_j");
            const heldOk = s.state.heldZ > 0.21;
            const droppedOk = b.pos[2] < 0.05;
            const actuatorOk = Math.abs(j.qDeg) > 10;
            const passed = heldOk && droppedOk && actuatorOk && s.state.floorHit && s.state.sawSite && s.state.sawTendon && s.state.sawSensor;
            return { passed, note: "heldZ=" + s.state.heldZ.toFixed(3) + " finalZ=" + b.pos[2].toFixed(3) + " armDeg=" + j.qDeg.toFixed(1) };
          },
        },
      ];
    `;

    const sc = withScript({ ...base, mjcf }, latchScript);
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const [rep] = sim.runScriptChecks();
      expect(rep!.passed).toBe(true);
      expect(rep!.teleported).toBe(false);
      expect(rep!.diverged).toBe(false);
      expect(rep!.peakActuatorTorqueNm).toBeCloseTo(0.02, 4);
      expect(rep!.eqToggled).toEqual(["mag_latch"]);
    } finally {
      sim.close();
    }
  });
});

describe("6-DOF mini-quadcopter hover, live/headless parity, and stepHeadlessTo", () => {
  it("lifts off, stabilizes at 0.5 m (< 5 deg tilt), recovers from crosswind gust, and matches live vs headless bit-for-bit", { timeout: 30_000 }, async () => {
    const sc = quadcopterScene(QUADCOPTER_SIM_JS);

    // 1. Headless scripted checks pass both hover & crosswind recovery.
    const headlessReports = await runHeadlessScriptChecks(sc);
    expect(headlessReports).toHaveLength(2);
    for (const r of headlessReports) {
      expect(r.passed, `${r.name}: ${r.notes.join("; ")}`).toBe(true);
      expect(r.teleported).toBe(false);
      expect(r.diverged).toBe(false);
      expect(r.peakScriptForceN).toBeGreaterThan(1.0);
      expect(r.readouts.alt?.value).toBeCloseTo(0.5, 1);
      expect(r.readouts.tilt?.value).toBeLessThan(5);
    }
    expect(headlessReports[1]!.windOverride).toEqual([4.5, 0, 0]);

    // 2. Live createPhysicsSim().runScriptChecks() is bit-exact with headless runHeadlessScriptChecks().
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      const liveReports = sim.runScriptChecks();
      expect(liveReports).toEqual(headlessReports);

      // 3. rest() on a scripted scene starts cleanly at t=0 with init(w) controls & overlay and does NOT sleep.
      const openSnap = sim.rest();
      expect(openSnap.simTimeS).toBe(0);
      expect(openSnap.still).toBe(false);
      expect(openSnap.scriptControls?.map((c) => c.id)).toEqual(["target_alt", "gust"]);
      expect(openSnap.overlay?.length).toBeGreaterThan(0);

      // 4. Live step(1500) matches stepHeadlessTo(sc, { atMs: 1500 }) bit-for-bit!
      const liveAt1500 = sim.step(1500);
      const headlessAt1500 = await stepHeadlessTo(sc, { atMs: 1500 });

      expect(headlessAt1500).toEqual(liveAt1500);
      expect(headlessAt1500.simTimeS).toBeCloseTo(1.5, 3);
      expect(headlessAt1500.bodies[0]!.posMm[2]).toBeGreaterThan(470);
      expect(headlessAt1500.bodies[0]!.posMm[2]).toBeLessThan(530);
      expect(headlessAt1500.bodies[0]!.tiltDeg).toBeLessThan(5);
      expect(headlessAt1500.still).toBe(false);
      expect(headlessAt1500.teleported).toBe(false);
      expect(headlessAt1500.scriptError).toBeNull();
      expect(headlessAt1500.overlay?.filter((c) => c.kind === "arrow")).toHaveLength(4);
      expect(headlessAt1500.overlay?.some((c) => c.kind === "ring")).toBe(true);
      expect(headlessAt1500.readings.find((r) => r.id === "alt")?.measure).toBe("custom");
      expect(headlessAt1500.readings.find((r) => r.id === "alt")?.value).toBeCloseTo(0.5, 1);

      // 5. stepHeadlessTo with custom slider input hovers cleanly at 0.8 m.
      const highHover = await stepHeadlessTo(sc, { atMs: 1800, inputs: { target_alt: 0.8 } });
      expect(highHover.bodies[0]!.posMm[2]).toBeGreaterThan(760);
      expect(highHover.bodies[0]!.posMm[2]).toBeLessThan(840);
    } finally {
      sim.close();
    }
  });

  it("handles momentary buttons cleanly while staying awake with step(w), and wakes init-only scripts on setScriptInput", () => {
    const stepSc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function init(w) {
        w.control.button("kick", "Kick");
        w.state.boostTicks = 0;
        w.state.clicks = 0;
      }
      export function step(w) {
        if (w.control.button("kick", "Kick")) {
          w.state.clicks++;
          w.state.boostTicks = 50;
        }
        if (w.state.boostTicks > 0) {
          w.state.boostTicks--;
          w.applyForce("box", [0, 0, 5]);
        }
        w.show("clicks", "Clicks", w.state.clicks, "");
      }
      `,
    );
    const sim = createPhysicsSim(mj, stepSc, qjs);
    try {
      sim.rest();
      // Healthy step(w) never auto-sleeps after REST.ms (700 ms).
      const awake = sim.step(800);
      expect(awake.still).toBe(false);
      // Clicking the momentary button fires once and lifts the block.
      sim.setScriptInput("kick", true);
      const afterKick = sim.step(50);
      expect(afterKick.bodies[0]!.posMm[2]).toBeGreaterThan(25);
      expect(afterKick.readings.find((r) => r.id === "clicks")?.value).toBe(1);
      const kickBtn = afterKick.scriptControls?.find((c) => c.kind === "button" && c.id === "kick");
      expect(kickBtn?.kind === "button" && kickBtn.active).toBe(false);
    } finally {
      sim.close();
    }

    // Without a step(w) export, a resting script sleeps after REST.ms and wakes immediately on setScriptInput.
    const initOnlySc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `export function init(w) { w.control.button("ping", "Ping"); }`,
    );
    const initSim = createPhysicsSim(mj, initOnlySc, qjs);
    try {
      initSim.rest();
      expect(initSim.step(800).still).toBe(true);
      initSim.setScriptInput("ping", true);
      expect(initSim.snapshot().still).toBe(false);
    } finally {
      initSim.close();
    }
  });
});

describe("shared security hardening for sim.js", () => {
  it("flags network, dynamic eval, and fs access in sim.js while approving clean physics scripts", () => {
    expect(onlyDraws(reachesOf([{ path: "sim.js", text: QUADCOPTER_SIM_JS }]))).toBe(true);

    const flagged = reachesOf([
      {
        path: "sim.js",
        text: `export function step() { fetch("https://x.test"); eval("1"); require("fs").readFileSync("/etc/passwd"); }`,
      },
    ]);
    expect(onlyDraws(flagged)).toBe(false);
    expect(flagged.internet).toContain("fetch()");
    expect(flagged.hidden).toContain("eval()");
    expect(flagged.files).toContain("fs");
    expect(flagged.programs).toContain("require()");
  });

  it("refuses base64-encoded sim.js in readPublishedProgram while accepting UTF-8 text sim.js", () => {
    const ok = readPublishedProgram(
      JSON.stringify({
        format: 1,
        files: [
          { path: "main.py", text: "from build123d import Box" },
          { path: "sim.js", text: "export function step() {}" },
        ],
      }),
    );
    expect(ok?.files).toHaveLength(2);

    const smuggled = readPublishedProgram(
      JSON.stringify({
        format: 1,
        files: [
          { path: "main.py", text: "from build123d import Box" },
          { path: "sim.js", base64: Buffer.from("export function step() {}").toString("base64") },
        ],
      }),
    );
    expect(smuggled).toBeUndefined();
  });

  it("enforces WASM memory ceiling, host string/readout/control caps, 32 KB stack cap, nested deadlines, and rejects generators", () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);

    // 1. Repeated TypedArray allocations hit the hard WASM memory ceiling cleanly without crashing or leaking.
    const oomSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        export function step(w) {
          const bag = [];
          for (let i = 0; i < 4000; i++) bag.push(new Uint8Array(100000));
          w.show("n", "N", bag.length);
        }
        `,
      ),
      qjs,
    );
    try {
      const snap = oomSim.step(1);
      expect(snap.scriptError).toBeTruthy();
    } finally {
      oomSim.close();
    }

    // 2. Host string lengths and readout/control counts are bounded.
    const capSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        export function step(w) {
          const huge = "X".repeat(50000);
          for (let i = 0; i < 200; i++) {
            w.show("r" + i + "_" + huge, huge, i, huge);
            w.control.button("b" + i + "_" + huge, huge);
          }
          w.draw.label([0, 0, 0.1], huge);
        }
        `,
      ),
      qjs,
    );
    try {
      const snap = capSim.step(1);
      expect(snap.scriptError).toBeNull();
      expect(snap.readings.filter((r) => r.measure === "custom").length).toBeLessThanOrEqual(64);
      expect((snap.scriptControls ?? []).length).toBeLessThanOrEqual(32);
      for (const r of snap.readings.filter((x) => x.measure === "custom")) {
        expect(r.id.length).toBeLessThanOrEqual(64);
        expect(r.label.length).toBeLessThanOrEqual(120);
        expect(r.unit.length).toBeLessThanOrEqual(24);
      }
      const lbl = snap.overlay?.find((c) => c.kind === "label");
      expect(lbl && lbl.kind === "label" ? lbl.text.length : 0).toBeLessThanOrEqual(120);
    } finally {
      capSim.close();
    }

    // 3. 32 KB QuickJS stack cap turns runaway recursion, recursive getters, and deep parser nesting into ordinary script errors with clean dispose().
    const recursionScripts = [
      `export function step() { (function f() { f(); })(); }`,
      `export function step(w) { const o = {}; Object.defineProperty(o, "color", { get() { w.draw.label([0,0,0], "x", o); return "#fff"; } }); w.draw.label([0,0,0], "x", o); }`,
      `export function step() { eval("[".repeat(4000) + "]".repeat(4000)); }`,
    ];
    for (const src of recursionScripts) {
      const sim = createPhysicsSim(mj, withScript(base, src), qjs);
      try {
        const snap = sim.step(1);
        expect(snap.scriptError).toBeTruthy();
      } finally {
        sim.close();
      }
    }

    // 4. Nested withDeadline inside w.body() does not clear the enclosing step interrupt handler.
    const nestedSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        export function step(w) {
          w.body("box");
          while (true) {}
        }
        `,
      ),
      qjs,
    );
    try {
      const t0 = Date.now();
      const snap = nestedSim.step(1);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(snap.scriptError).toMatch(/interrupted/i);
    } finally {
      nestedSim.close();
    }

    // 5. Generator step export is rejected at compile time.
    expect(() => compileViaSim(`export function* step(w) { yield 1; }`)).toThrow(/generator/i);
  });

  it("clips huge guest strings inside QuickJS (readouts, check names, notes, errors) and skips init() during static overlap checks", async () => {
    const base = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);

    // 1. 64 readouts with 20M-char labels/units finish fast (< 1 s) and store bounded clipped strings.
    const hugeSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        const big = "A".repeat(20_000_000);
        export function step(w) {
          for (let i = 0; i < 64; i++) w.show("r" + i, big, i, big);
        }
        `,
      ),
      qjs,
    );
    try {
      const t0 = Date.now();
      const snap = hugeSim.step(1);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(snap.scriptError).toBeNull();
      const custom = snap.readings.filter((r) => r.measure === "custom");
      expect(custom).toHaveLength(64);
      for (const r of custom) {
        expect(r.label.length).toBeLessThanOrEqual(120);
        expect(r.unit.length).toBeLessThanOrEqual(24);
      }
    } finally {
      hugeSim.close();
    }

    // 2. Huge check names, notes, and thrown errors are clipped inside QuickJS.
    const capCheckSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        const mega = "Z".repeat(1_000_000);
        export const checks = [
          { name: mega, durationMs: 10, check: () => ({ passed: false, note: mega, notes: [mega, mega] }) },
          { name: "thrower", durationMs: 10, check: () => { throw new Error(mega); } },
        ];
        `,
      ),
      qjs,
    );
    try {
      const [r1, r2] = capCheckSim.runScriptChecks();
      expect(r1!.name.length).toBeLessThanOrEqual(120);
      expect(r1!.notes.every((n) => n.length <= 500)).toBe(true);
      expect((r2!.error ?? "").length).toBeLessThanOrEqual(520);
    } finally {
      capCheckSim.close();
    }

    // 3. Static checkInitialPenetrations skips untrusted sim.js init() so a native loop in init() never stalls /physics.
    const hangInitScene = withScript(
      base,
      `export function init() { const a = []; a.length = 4294967295; a.indexOf(1); }`,
    );
    const t0 = Date.now();
    const start = await checkInitialPenetrations(hangInitScene);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(start.initialPenetrations).toEqual([]);

    // 4. Tampering with Function.prototype.call cannot bypass clipStr or fnKind (Reflect.apply is captured in bootstrap).
    const tamperSim = createPhysicsSim(
      mj,
      withScript(
        base,
        `
        const big = "B".repeat(20_000_000);
        Function.prototype.call = () => big;
        export function step(w) {
          for (let i = 0; i < 64; i++) w.show("t" + i, big, i, big);
        }
        `,
      ),
      qjs,
    );
    try {
      const tStart = Date.now();
      const snap = tamperSim.step(1);
      expect(Date.now() - tStart).toBeLessThan(1500);
      expect(snap.scriptError).toBeNull();
      for (const r of snap.readings.filter((x) => x.measure === "custom")) {
        expect(r.label.length).toBeLessThanOrEqual(120);
        expect(r.unit.length).toBeLessThanOrEqual(24);
      }
    } finally {
      tamperSim.close();
    }

    // 5. Works identically in browser workers where Node's global `Buffer` is absent (even when clipping numeric units or long errors).
    const origBuffer = (globalThis as { Buffer?: unknown }).Buffer;
    (globalThis as { Buffer?: unknown }).Buffer = undefined;
    try {
      const noBufSim = createPhysicsSim(
        mj,
        withScript(
          base,
          `export function step(w) { w.show("a", "Drift", w.t, -1.2345678901234567e-6); }`,
        ),
        qjs,
      );
      try {
        const snap = noBufSim.step(1);
        expect(snap.scriptError).toBeNull();
        expect(snap.readings.find((r) => r.id === "a")?.unit.length).toBeLessThanOrEqual(24);
      } finally {
        noBufSim.close();
      }
    } finally {
      (globalThis as { Buffer?: unknown }).Buffer = origBuffer;
    }

    // 6. Declaring more than 32 checks fails compilation explicitly instead of silently dropping check #33.
    const tooManyChecks = Array.from({ length: 33 }, (_, i) =>
      i < 32
        ? `{ name: "ok_${i + 1}", durationMs: 10, check: () => true }`
        : `{ name: "hidden_fail", durationMs: 10, check: () => false }`,
    ).join(",\n");
    const overLimitSource = `export const checks = [${tooManyChecks}];`;
    expect(() => compileViaSim(overLimitSource)).toThrow(/declares 33 checks; at most 32/i);
    const overLimitReports = await runHeadlessScriptChecks(withScript(base, overLimitSource));
    expect(overLimitReports).toHaveLength(1);
    expect(overLimitReports[0]!.passed).toBe(false);
    expect(overLimitReports[0]!.error).toMatch(/declares 33 checks; at most 32/i);

    // 7. A fresh headless worker allocating a >=16 MB table must not detach QuickJS WASM views (checks and applyForce stay intact).
    const heavyAllocScene = withScript(
      base,
      `
      const table = new Uint8Array(16 * 1024 * 1024);
      table[table.length - 1] = 42;
      export function step(w) {
        w.applyForce("box", [0, 0, 3]);
      }
      export const checks = [
        {
          name: "must_fail_after_large_alloc",
          durationMs: 40,
          check(s) {
            return { passed: false, note: "z=" + s.body("box").pos[2].toFixed(3) };
          },
        },
        {
          name: "force_survives_large_alloc",
          durationMs: 40,
          check(s) {
            return { passed: s.body("box").pos[2] > 0.02 && table[table.length - 1] === 42, note: "z=" + s.body("box").pos[2].toFixed(3) };
          },
        },
      ];
      `,
    );
    const freshReports = await new Promise<Array<{ name: string; passed: boolean; peakScriptForceN: number; notes: string[] }>>((resolve, reject) => {
      let settled = false;
      const w = new Worker(new URL("./headless.ts", import.meta.url), {
        execArgv: ["--import", new URL("../../../scripts/import-hooks.ts", import.meta.url).href],
      });
      w.on("message", (msg: { result?: Array<{ name: string; passed: boolean; peakScriptForceN: number; notes: string[] }>; error?: string }) => {
        if ("result" in msg && msg.result) {
          settled = true;
          void w.terminate();
          resolve(msg.result);
        } else if ("error" in msg) {
          settled = true;
          void w.terminate();
          reject(new Error(msg.error));
        }
      });
      w.on("error", (err) => {
        if (!settled) {
          settled = true;
          void w.terminate();
          reject(err);
        }
      });
      w.on("exit", (code) => {
        if (!settled) {
          settled = true;
          reject(new Error(`headless worker exited with code ${code}`));
        }
      });
      w.postMessage({ what: "scriptChecks", scene: heavyAllocScene });
    });
    expect(freshReports).toHaveLength(2);
    expect(freshReports[0]!.name).toBe("must_fail_after_large_alloc");
    expect(freshReports[0]!.passed).toBe(false);
    expect(freshReports[1]!.name).toBe("force_survives_large_alloc");
    expect(freshReports[1]!.passed).toBe(true);
    expect(freshReports[1]!.peakScriptForceN).toBeCloseTo(3, 1);
  });

  it("exposes live user grab state via w.grabbed and body.grabbed, and releases Hold when a script button fires", () => {
    const sc = withScript(
      scene([block("box", [40, 40, 20], [0, 0, 10], 100)]),
      `
      export function init(w) {
        w.control.button("go", "Go");
      }
      export function step(w) {
        const go = w.control.button("go", "Go");
        const b = w.body("box");
        w.show("grabbed", "Grabbed", b && b.grabbed ? 1 : 0, "");
        w.show("world_grab", "WorldGrab", w.grabbed === "box" ? 1 : 0, "");
        if (go) w.show("fired", "Fired", 1, "");
      }
      `,
    );
    const sim = createPhysicsSim(mj, sc, qjs);
    try {
      sim.reset(20);
      sim.step(16);
      expect(sim.snapshot().readings.find((r) => r.label === "Grabbed")?.value).toBe(0);

      // Grabbing the body exposes w.grabbed === "box" and body.grabbed === true.
      sim.holdBody("box");
      sim.step(16);
      const whileHeld = sim.snapshot();
      expect(whileHeld.grabLine?.bodyId).toBe("box");
      expect(whileHeld.readings.find((r) => r.label === "Grabbed")?.value).toBe(1);
      expect(whileHeld.readings.find((r) => r.label === "WorldGrab")?.value).toBe(1);

      // Firing a boolean script button immediately releases active Hold/grab (exclusive ownership).
      sim.setScriptInput("go", true);
      sim.step(16);
      const afterBtn = sim.snapshot();
      expect(afterBtn.grabLine).toBeNull();
      expect(afterBtn.readings.find((r) => r.label === "Grabbed")?.value).toBe(0);
      expect(afterBtn.readings.find((r) => r.label === "WorldGrab")?.value).toBe(0);
    } finally {
      sim.close();
    }
  });
});
