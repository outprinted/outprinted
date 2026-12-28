import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhysicsSnapshot } from "../../../cad/physics/sim";
import type { CompiledPhysicsScene, DeclaredTrial } from "../../../cad/physics/types";
import type { State } from "../viewportState";
import { createPhysicsGizmoRig } from "./physicsGizmo";
import { applyPhysicsFrame, framePhysicsScene, type PhysicsVisualState, tickPhysics } from "./physicsView";
import { TryPanel } from "./TryPanel";
import { formatScriptControlValue, type Physics, scriptControlInputStep, scriptControlStep } from "./usePhysics";

describe("script slider stepping and formatting", () => {
  it("refines HTML range input step when a slider value falls between declared step increments", () => {
    // Drone Target altitude: min=0.15, max=0.85, step=0.05, value=0.42 (0.27 above min, off the 0.05 grid).
    expect(scriptControlStep(0.15, 0.85, 0.05)).toBe(0.05);
    expect(scriptControlInputStep(0.15, 0.85, 0.05, 0.42)).toBe(0.01);
    expect(scriptControlInputStep(0.15, 0.85, 0.05, 0.7)).toBe(0.05);
    expect(scriptControlInputStep(0, 8, 0.5, 0)).toBe(0.5);
    expect(scriptControlInputStep(0.5, 4.5, 0.25, 2.25)).toBe(0.25);
    expect(scriptControlInputStep(0, 1, 0.1, 1 / 3)).toBe("any");
  });

  it("formats slider readouts with exact precision for fractional steps like 0.25 and off-grid values", () => {
    expect(formatScriptControlValue(0.42, 0.05, "m")).toBe("0.42 m");
    expect(formatScriptControlValue(0.7, 0.05, "m")).toBe("0.70 m");
    expect(formatScriptControlValue(2.25, 0.25, "N")).toBe("2.25 N");
    expect(formatScriptControlValue(2.0, 0.25, "N")).toBe("2.00 N");
    expect(formatScriptControlValue(3.5, 0.5, "N")).toBe("3.5 N");
    expect(formatScriptControlValue(2.5, 1, "N")).toBe("2.5 N");
    expect(formatScriptControlValue(5, 1, "")).toBe("5");
    expect(formatScriptControlValue(-0.0001, 0.05, "°")).toBe("0.00°");
  });
});

describe("3D overlay label sprite auto-contrast pills", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("chooses a light frosted pill for dark text colors, a dark frosted pill for bright colors, and safe defaults for invalid colors", () => {
    const draws: Array<{ text: string; pillFill: string; pillBorder: string; textFill: string }> = [];
    const makeCtx = () => {
      let fillStyle = "#000000";
      let strokeStyle = "#000000";
      const record = { text: "", pillFill: "", pillBorder: "", textFill: "" };
      return {
        font: "",
        textAlign: "",
        textBaseline: "",
        lineWidth: 1,
        get fillStyle() {
          return fillStyle;
        },
        set fillStyle(v: string) {
          // Mimic CanvasRenderingContext2D ignoring invalid CSS color strings.
          if (/^(#|rgba?\(|navy$|white$)/i.test(v)) fillStyle = v === "navy" ? "#000080" : v === "white" ? "#ffffff" : v;
        },
        get strokeStyle() {
          return strokeStyle;
        },
        set strokeStyle(v: string) {
          strokeStyle = v;
        },
        measureText: (t: string) => ({ width: t.length * 14 }),
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arcTo: () => {},
        closePath: () => {},
        fill: () => {
          record.pillFill = fillStyle;
        },
        stroke: () => {
          record.pillBorder = strokeStyle;
        },
        fillText: (t: string) => {
          record.text = t;
          record.textFill = fillStyle;
          draws.push({ ...record });
        },
      };
    };

    vi.stubGlobal("document", {
      createElement: () => ({ width: 0, height: 0, getContext: () => makeCtx() }),
    });

    const overlayGroup = new THREE.Group();
    const physics: Partial<PhysicsVisualState> = {
      active: true,
      scene: { bodies: [], props: [], trials: [], spawnPoses: [], joints: [], couplings: [], pairs: [], readouts: [], warnings: [], mjBodyIds: [] } as unknown as PhysicsVisualState["scene"],
      moves: [],
      collisionNodes: new Map(),
      propMeshes: new Map(),
      grabGroup: new THREE.Group(),
      grabLine: new THREE.Line(),
      grabAnchorDot: new THREE.Mesh(),
      grabTargetDot: new THREE.Mesh(),
      gizmoRig: createPhysicsGizmoRig(),
      restGhostGroup: new THREE.Group(),
      overlayGroup,
      overlayLabels: [],
      overlayLabelCache: new Map(),
      overlayAssets: {
        unitCyl: new THREE.BufferGeometry(),
        unitCone: new THREE.BufferGeometry(),
        unitSphere: new THREE.BufferGeometry(),
        unitRing: new THREE.BufferGeometry(),
        meshMats: new Map(),
        lineMats: new Map(),
        spriteMats: [],
      },
      moving: { board: null, coin: null, sent: null, follow: null },
      sun: { cover: () => {} } as unknown as PhysicsVisualState["sun"],
      contact: { follow: () => {} } as unknown as PhysicsVisualState["contact"],
      along: [],
      stale: false,
    };
    const state = {
      physics,
      drawing: { solidMeshes: new Map(), solidEdges: new Map(), root: new THREE.Group() },
      grid: new THREE.Object3D(),
      renderer: { domElement: { clientHeight: 0 } },
      redraw: () => {},
    } as unknown as State;

    const snap: PhysicsSnapshot = {
      simTimeS: 0.1,
      activePoseId: "cad",
      doing: null,
      surface: null,
      readings: [],
      marks: {},
      follow: null,
      placed: false,
      hitN: 0,
      solidMoves: [],
      propMatrices: [],
      bodies: [],
      joints: [],
      contactCount: 0,
      peakContactForceN: 0,
      grabLine: null,
      still: false,
      overlay: [
        { kind: "label", posM: [0, 0, 0.1], text: "ALT 0.42m | 6.0N", color: "#0f172a" },
        { kind: "label", posM: [0, 0, 0.2], text: "Gust 3.4 N", color: "#ef4444" },
        { kind: "label", posM: [0, 0, 0.3], text: "Named navy", color: "navy" },
        { kind: "label", posM: [0, 0, 0.4], text: "Fallback", color: "not-a-color" },
      ],
    };

    applyPhysicsFrame(state, snap, () => {});

    expect(draws).toEqual([
      { text: "ALT 0.42m | 6.0N", pillFill: "rgba(248, 250, 252, 0.94)", pillBorder: "rgba(15, 23, 42, 0.22)", textFill: "#0f172a" },
      { text: "Gust 3.4 N", pillFill: "rgba(15, 23, 42, 0.88)", pillBorder: "rgba(248, 250, 252, 0.22)", textFill: "#ef4444" },
      { text: "Named navy", pillFill: "rgba(248, 250, 252, 0.94)", pillBorder: "rgba(15, 23, 42, 0.22)", textFill: "#000080" },
      { text: "Fallback", pillFill: "rgba(15, 23, 42, 0.88)", pillBorder: "rgba(248, 250, 252, 0.22)", textFill: "#f8fafc" },
    ]);
  });
});

describe("physics auto-framing for moving bodies and telemetry pills", () => {
  function makeStageHarness() {
    const camera = new THREE.PerspectiveCamera(32, 656 / 660, 0.1, 10000);
    camera.up.set(0, 0, 1);
    const controls = {
      target: new THREE.Vector3(),
      enableDamping: true,
      maxDistance: 10000,
      maxPolarAngle: Math.PI,
      update: () => {
        camera.lookAt(controls.target);
        camera.updateMatrixWorld();
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const droneBody = {
      id: "body_1",
      label: "quad",
      solids: [0],
      fixed: false,
      massG: 604,
      com: [0, 0, 30] as [number, number, number],
      boxMm: [-95, -95, 0, 95, 95, 55] as [number, number, number, number, number, number],
      primitives: [],
      hulls: [],
    };
    const gateProp = {
      id: "prop_gate",
      label: "FPV racing gate",
      kind: "mesh" as const,
      pos: [550, 0, 0] as [number, number, number],
      eulerDeg: [0, 0, 0] as [number, number, number],
      size: [30, 260, 550] as [number, number, number],
      boxMm: [-30, -260, 0, 30, 260, 550] as [number, number, number, number, number, number],
      massG: 1000,
      color: "#ef4444",
      fixed: true,
      friction: null,
    };
    const gateMesh = new THREE.Mesh();
    gateMesh.matrixAutoUpdate = false;
    gateMesh.matrix.makeTranslation(550, 0, 0);

    const sprite = new THREE.Sprite();
    sprite.position.set(0, 0, 120);
    sprite.userData.aspect = 5.5;

    const physics: Partial<PhysicsVisualState> = {
      active: true,
      coming: false,
      floorZ: -8,
      scene: {
        bodies: [droneBody],
        props: [gateProp],
        trials: [],
        spawnPoses: [],
        joints: [],
        couplings: [],
        pairs: [],
        readouts: [],
        warnings: [],
        mjBodyIds: [],
      } as unknown as PhysicsVisualState["scene"],
      moves: [null],
      collisionNodes: new Map(),
      propMeshes: new Map([["prop_gate", gateMesh]]),
      propsGroup: new THREE.Group(),
      grabGroup: new THREE.Group(),
      grabLine: new THREE.Line(),
      grabAnchorDot: new THREE.Mesh(),
      grabTargetDot: new THREE.Mesh(),
      gizmoRig: createPhysicsGizmoRig(),
      restGhostGroup: new THREE.Group(),
      overlayGroup: new THREE.Group(),
      overlayLabels: [sprite],
      overlayLabelCache: new Map(),
      overlayAssets: {
        unitCyl: new THREE.BufferGeometry(),
        unitCone: new THREE.BufferGeometry(),
        unitSphere: new THREE.BufferGeometry(),
        unitRing: new THREE.BufferGeometry(),
        meshMats: new Map(),
        lineMats: new Map(),
        spriteMats: [],
      },
      moving: { board: null, coin: null, sent: null, follow: null },
      sun: { cover: () => {}, home: () => {} } as unknown as PhysicsVisualState["sun"],
      contact: { follow: () => {}, draw: () => {} } as unknown as PhysicsVisualState["contact"],
      outline: { draw: () => {} } as unknown as PhysicsVisualState["outline"],
      setting: null,
      along: [],
      stale: false,
      lastGrabLine: null,
      userMovedCamera: false,
      autoFrame: null,
    };

    const state = {
      camera,
      controls,
      covered: [84, 60] as [number, number],
      fitted: null,
      flight: null,
      ortho: false,
      shown: null,
      physics,
      grid: new THREE.Object3D(),
      renderer: { domElement: { clientWidth: 656, clientHeight: 660 } },
      redraw: () => {},
    } as unknown as State;

    return { state, camera, controls, physics: physics as PhysicsVisualState, sprite };
  }

  it("keeps stationary scenes rock-steady with zero camera drift", () => {
    const { state, camera, controls } = makeStageHarness();
    framePhysicsScene(state, [0.6, -0.75, 0.55]);
    const initialPos = camera.position.clone();
    const initialTarget = controls.target.clone();

    for (let t = 16; t <= 1600; t += 16) {
      tickPhysics(state, 660, t);
    }

    expect(camera.position.distanceTo(initialPos)).toBe(0);
    expect(controls.target.distanceTo(initialTarget)).toBe(0);
  });

  it("smoothly expands and pans to keep a flying drone and wide telemetry label inside the viewport, and yields to manual orbit", () => {
    const { state, camera, controls, physics, sprite } = makeStageHarness();
    framePhysicsScene(state, [0.6, -0.75, 0.55]);
    const restPos = camera.position.clone();
    const restTarget = controls.target.clone();

    // Drone flies through gate to x = 910 mm, z = 700 mm with wide `ALT 0.65m | 6.9N` pill above it.
    physics.moves = [[1, 0, 0, 910, 0, 1, 0, 120, 0, 0, 1, 670]];
    sprite.position.set(910, 120, 810);

    // Before auto-framing, the drone and its label extend past the 72% NDC safe zone on the right edge.
    camera.updateMatrixWorld();
    const beforeNdc = new THREE.Vector3(910, 120, 810).project(camera);
    expect(beforeNdc.x).toBeGreaterThan(0.72);

    // Step 2.5 s of smooth ticks.
    for (let t = 16; t <= 2500; t += 32) {
      tickPhysics(state, 660, t);
    }

    expect(controls.target.x).toBeGreaterThan(restTarget.x + 100);
    expect(camera.position.distanceTo(controls.target)).toBeGreaterThan(restPos.distanceTo(restTarget));

    // Verify drone + full label pill width sit cleanly inside viewport NDC bounds [-1, 1].
    camera.updateMatrixWorld();
    const camRight = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    const droneNdc = new THREE.Vector3(910, 120, 700).project(camera);
    const labelRightEdge = sprite.position.clone().addScaledVector(camRight, sprite.scale.x * 0.5).project(camera);
    expect(Math.abs(droneNdc.x)).toBeLessThan(0.85);
    expect(labelRightEdge.x).toBeLessThan(0.95);
    expect(labelRightEdge.y).toBeLessThan(0.85);

    // Manual user orbit locks out auto-framing until Reset view / Restart.
    physics.userMovedCamera = true;
    const userPos = camera.position.clone();
    physics.moves = [[1, 0, 0, 1600, 0, 1, 0, 0, 0, 0, 1, 900]];
    sprite.position.set(1600, 0, 1020);
    for (let t = 2532; t <= 3500; t += 32) {
      tickPhysics(state, 660, t);
    }
    expect(camera.position.distanceTo(userPos)).toBe(0);

    // Reset view (`framePhysicsScene`) re-enables auto-framing.
    physics.moves = [null];
    sprite.position.set(0, 0, 120);
    framePhysicsScene(state, [0.6, -0.75, 0.55]);
    expect(physics.userMovedCamera).toBe(false);
  });
});

describe("TryPanel fallback setup callout", () => {
  const sampleTrial = (workedOut?: boolean): DeclaredTrial => ({
    id: workedOut ? "worked_1" : "t1",
    name: workedOut ? "Tilt it" : "Twist the sun",
    action: "tilt",
    target: "b1",
    forceN: null,
    dir: [1, 0, 0],
    torqueNm: null,
    durationMs: 70,
    settleMs: 800,
    runMs: 2200,
    ...(workedOut ? { workedOut: true } : {}),
    expect: null,
  });

  const makePhysics = (scene: Partial<CompiledPhysicsScene>): Physics =>
    ({
      loading: false,
      error: null,
      scene: {
        build: "b1",
        declared: false,
        material: "PLA",
        infill: 20,
        floorZ: 0,
        gravity: [0, 0, -9.81],
        defaultFriction: [0.4, 0.005, 0.0001],
        timestep: 0.002,
        solidCount: 1,
        bodies: [],
        joints: [],
        couplings: [],
        pairs: [],
        props: [],
        trials: [],
        spawnPoses: [],
        readouts: [],
        warnings: [],
        mjBodyIds: [],
        ...scene,
      } as CompiledPhysicsScene,
      live: { get: () => null, subscribe: () => () => {} },
      penetrations: [],
      posePenetrations: {},
      activePoseId: "cad",
      playing: true,
      setPlaying: () => {},
      slow: false,
      setSlow: () => {},
      showCollisions: false,
      toggleCollisions: () => {},
      coin: false,
      toggleCoin: () => {},
      grabbing: null,
      grabMode: null,
      held: null,
      grab: { onStart: () => {}, onHold: () => {}, onMove: () => {}, onRotate: () => {}, onLevel: () => {}, onSyncTarget: () => {}, onEnd: () => {} },
      massOverrides: {},
      setMass: () => {},
      reports: {},
      reportAsSet: () => undefined,
      doing: null,
      open: null,
      amount: () => 0,
      setAmount: () => {},
      act: () => {},
      restart: () => {},
      resetSeq: 0,
      setScriptInput: () => {},
      fixOverlap: () => {},
      setUp: () => {},
      about: () => "",
    }) as unknown as Physics;

  it("shows a setup callout for undeclared scenes with only fallback actions, and disables it on refusal", () => {
    const html = renderToStaticMarkup(createElement(TryPanel, { physics: makePhysics({ declared: false, trials: [sampleTrial(true)] }), phone: false }));
    expect(html).toContain('data-testid="physics-setup-callout"');
    expect(html).toContain("Not set up for Try it yet");
    expect(html).toContain("guessed from the part&#x27;s shape");
    expect(html).toContain("Set up Try it for this part");

    const refused = renderToStaticMarkup(
      createElement(TryPanel, { physics: makePhysics({ declared: true, trials: [sampleTrial(true)] }), phone: false, refusal: "The agent is at work: ask when it is done" }),
    );
    expect(refused).toContain("No custom actions yet");
    expect(refused).toContain("disabled");
    expect(refused).toContain("The agent is at work: ask when it is done");
  });

  it("hides the setup callout when trials or a simulation script are declared", () => {
    const withTrial = renderToStaticMarkup(createElement(TryPanel, { physics: makePhysics({ declared: true, trials: [sampleTrial(false)] }), phone: false }));
    expect(withTrial).not.toContain('data-testid="physics-setup-callout"');

    const withScript = renderToStaticMarkup(
      createElement(TryPanel, { physics: makePhysics({ declared: true, trials: [], script: { name: "sim.js", source: "" } }), phone: false }),
    );
    expect(withScript).not.toContain('data-testid="physics-setup-callout"');
  });
});
