import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAsDeclared } from "../../../cad/physics/actions";
import type { PhysicsSnapshot } from "../../../cad/physics/sim";
import type { CompiledPhysicsScene, DeclaredTrial } from "../../../cad/physics/types";
import type { State } from "../viewportState";
import { createPhysicsGizmoRig } from "./physicsGizmo";
import { applyPhysicsFrame, framePhysicsScene, type PhysicsVisualState, tickPhysics } from "./physicsView";
import { SetupCallout } from "./SetupCallout";
import { TryPanel } from "./TryPanel";
import { type AsSet, formatScriptControlValue, type Outcome, type Physics, scriptControlInputStep, scriptControlStep, usePhysics } from "./usePhysics";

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

describe("physics auto-framing for moving bodies and telemetry pills, and where a held body began", () => {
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

  it("shows a held body's silhouette where its pose had it begin, once it is away from there", () => {
    const { state, physics } = makeStageHarness();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(190, 190, 55));
    const shown = { mesh, groups: [{ body: 0, start: 0, count: mesh.geometry.getIndex()!.count }], xform: { worldBoxes: [], localBoxes: [], bodyOfSolid: [0], set: () => {}, rest: () => {} } };
    const [face, fill, wire] = [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial(), new THREE.LineBasicMaterial()];
    Object.assign(state, { shown, section: { on: false } });
    Object.assign(physics, { laid: { at: [0, 0] }, restGhostCache: new Map(), restGhostSourceGeom: null, restGhostBodyId: null, restGhostMaterials: { face, fill, wire } });
    const heldAt = (x: number) => {
      const at: [number, number, number] = [x, 0, 30];
      const startMove = [1, 0, 0, 300, 0, 1, 0, 0, 0, 0, 1, 0];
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
        solidMoves: [[1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0]],
        propMatrices: [],
        bodies: [],
        joints: [],
        contactCount: 0,
        peakContactForceN: 0,
        grabLine: { bodyId: "body_1", anchorMm: at, targetMm: at, bodyComMm: at, bodyQuat: [1, 0, 0, 0], startMove, mode: "free6dof", held: true },
        still: false,
      };
      applyPhysicsFrame(state, snap, () => {});
      return physics.restGhostGroup.visible;
    };
    // Put 300 mm from where it is drawn, and only picked up.
    expect(heldAt(300)).toBe(false);
    expect(heldAt(340)).toBe(true);
    expect(new THREE.Vector3().setFromMatrixPosition(physics.restGhostGroup.children[0]!.matrix).toArray()).toEqual([300, 0, 0]);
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
      asSet: () => undefined,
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
      settingUp: false,
      about: () => "",
    }) as unknown as Physics;

  /** The button of what is drawn, as a press finds it: nothing where it is off, as in the browser. */
  const press = (drawn: ReactNode) => {
    const buttons: Array<{ disabled?: boolean; onClick?: () => void }> = [];
    const look = (node: ReactNode): void => {
      if (Array.isArray(node)) return node.forEach(look);
      if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(node)) return;
      if (node.props.onClick) buttons.push(node.props);
      look(node.props.children);
    };
    look(drawn);
    expect(buttons).toHaveLength(1);
    if (!buttons[0]!.disabled) buttons[0]!.onClick!();
  };

  it("asks the agent for the part's own actions as its button is pressed, and not while it is off", () => {
    const ask = vi.fn();
    let real: Physics | undefined;
    const Hook = () => {
      real = usePhysics({ active: false, sessionId: "s", build: "b1", viewport: { current: null }, ask, working: false, own: true });
      return null;
    };
    renderToStaticMarkup(createElement(Hook));
    const callout = (over: Partial<Parameters<typeof SetupCallout>[0]>) => SetupCallout({ scene: { declared: false, trials: [sampleTrial(true)] }, loading: false, settingUp: false, onSetUp: real!.setUp, ...over });
    for (const off of [{ loading: true }, { settingUp: true }, { refusal: "The agent is at work: ask when it is done" }]) press(callout(off));
    expect(ask).not.toHaveBeenCalled();
    press(callout({}));
    expect(ask.mock.calls).toEqual([[{ request: "try" }]]);
  });

  it("says in sight why its button is off: being made ready, being set up, or the agent at something else", () => {
    const drawn = (physics: Partial<Physics>, refusal?: string) => renderToStaticMarkup(createElement(TryPanel, { physics: { ...makePhysics({ trials: [sampleTrial(true)] }), ...physics }, phone: false, refusal }));
    // The words on the page, without what is in attributes: a title of a button that is off never shows.
    const words = (html: string) => html.replace(/<[^>]*>/g, "\n");
    const preparing = words(drawn({ loading: true }));
    expect(preparing).toContain("Preparing Try it…");
    expect(preparing).not.toContain("Set up Try it for this part");
    const busy = "The agent is at work: ask when it is done";
    const elsewhere = words(drawn({}, busy));
    expect(elsewhere).toContain("Set up Try it for this part");
    expect(elsewhere).toContain(busy);
    const settingUp = words(drawn({ settingUp: true }, busy));
    expect(settingUp).toContain("Setting up Try it…");
    expect(settingUp).not.toContain(busy);
  });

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

  const NUDGE: DeclaredTrial = { ...sampleTrial(false), id: "nudge", name: "Nudge the stand", action: "bump", forceN: 0.5, slider: { label: "How hard", min: 0.1, max: 5 } };
  const passed: Outcome = { name: NUDGE.name, said: "It stays where it is. Holds 2 of 2.", passed: true, notes: [], tippedOver: false, toppled: [], cameOff: false, fell: [], retainedProps: 2 };
  const toppled: Outcome = { name: NUDGE.name, said: "It moves 402 mm and comes off. The phone stand tips over. Holds 0 of 2.", passed: null, notes: [], tippedOver: false, toppled: ["Stand"], cameOff: true, fell: [], retainedProps: 0 };
  const row = (report: Outcome | undefined, asSet?: AsSet) => {
    const html = renderToStaticMarkup(
      createElement(TryPanel, {
        physics: {
          ...makePhysics({ declared: true, trials: [NUDGE] }),
          reports: report ? { [NUDGE.id]: report } : {},
          asSet: (t) => (t.id === NUDGE.id ? asSet : undefined),
        },
        phone: false,
      }),
    );
    return html.match(/<li[\s\S]*?<\/li>/)![0];
  };
  const text = (html: string) => html.replace(/<[^>]*>/g, "");

  it("says how an action came out once with its default amount where its slider is as the program sets it", () => {
    const html = row(passed);
    expect(html).toContain('aria-label="Passed"');
    expect(html).toContain('data-testid="action-default-amount"');
    expect(text(html)).toBe("Nudge the stand0.50 NIt stays where it is. Holds 2 of 2.");
  });

  it("never puts the check of what passed on what an action comes to where its slider was dragged", () => {
    const html = row(passed, { amount: 3, report: toppled });
    // The row leads with what was set, marked for what went over, and the check is on the amount that passed.
    const [set, designed] = html.split('data-testid="action-as-designed"') as [string, string];
    expect(set).not.toContain('aria-label="Passed"');
    expect(set).toContain('aria-label="Worse than as designed"');
    expect(text(`${set}>`)).toContain("At 3.0 N: It moves 402 mm and comes off. The phone stand tips over. Holds 0 of 2.");
    expect(designed).toContain('aria-label="Passed"');
    expect(text(designed)).toContain("Passed at 0.50 N: It stays where it is. Holds 2 of 2.");
    // No worse than as designed, it is only marked as set by hand; not yet worked out, it is said to be at that.
    expect(row(passed, { amount: 1, report: { ...passed, passed: null } })).toContain('aria-label="As you set it"');
    const waiting = row(passed, { amount: 2, report: undefined }).split('data-testid="action-as-designed"')[0]!;
    expect(waiting).toContain("Working it out…");
    expect(waiting).not.toContain('aria-label="Passed"');
    // One that failed as designed keeps its reasons with that amount.
    const failed = row({ ...passed, passed: false, notes: ["It moved 9.0 mm, and should stay within 5 mm"] }, { amount: 1, report: passed }).split('data-testid="action-as-designed"')[1]!;
    expect(text(failed)).toContain("Failed at 0.50 N: It stays where it is. Holds 2 of 2.It moved 9.0 mm, and should stay within 5 mm.");
  });

  it("takes a slider put back for the program's own amount, on one of its steps or between two", () => {
    expect([0.5, 0.5 + 1e-12, 0.6, 3].map((v) => isAsDeclared(NUDGE, v))).toEqual([true, true, false, false]);
    // 0.47 N lies between two steps of the slider, 0.4 and 0.5: it can only be put back near it.
    const between = { ...NUDGE, forceN: 0.47 };
    expect([0.4, 0.5, 0.6].map((v) => isAsDeclared(between, v))).toEqual([false, true, false]);
    // A lid that opens the negative way is set by how far.
    const lid = { ...NUDGE, action: "drive" as const, forceN: null, targetDeg: -90, slider: { label: "How far", min: 0, max: 110 } };
    expect([90, 89].map((v) => isAsDeclared(lid, v))).toEqual([true, false]);
  });
});
