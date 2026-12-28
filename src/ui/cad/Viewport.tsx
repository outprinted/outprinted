import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import * as THREE from "three";
import type { Drawing, Eye } from "../../cad/drawings";
import type { SectionPlane } from "../../cad/section";
import type { Spot } from "../../shared/types";
import type { MotionRange } from "../../cad/shared";
import type { Pick, Reading } from "./measure";
import { paintSelection, type FaceGroup, type MeshSource, type ShownMesh } from "./mesh";
import type { StageScene } from "./onStage";
import { captureScreenshot, captureView, recordOrbitClip } from "./viewportCapture";
import { createDerivedController, type DerivedController } from "./viewportDerived";
import { clearMarks, hoverMeasureEdge, pickBody, pickFace, pickMeasure, rayAt, showDepth, startDrawGesture } from "./viewportDraw";
import { applyDisplay, applyFinishes, applyOrtho, attachOnStage, eyeOf, flyToEye, focusPartInView, mountViewport, showSpotAt, syncDrawings } from "./viewportEngine";
import { applySection, applySectionPlane, frame, frameBox, frameInk, lookedFrom, readSectionState, refit, syncEditorHost } from "./viewportScene";
import {
  activeCamera,
  CLICK_SLOP_PX,
  cursorOf,
  STANDARD,
  type DrawTool,
  type HardwareState,
  type LeftPose,
  type PartDisplay,
  type StandardView,
  type State,
  type ViewMode,
  type ViewportHandle,
} from "./viewportState";
import type { PartRef } from "./partFocus";
import { showCoin } from "./physics/moving";
import {
  alignSideViewDragDepth,
  applyPhysicsFrame,
  beginPhysicsGizmoDrag,
  buildSmartDragPlane,
  cameraWorldAxes,
  disposePhysicsScene,
  framePhysicsScene,
  highlightPhysicsGizmo,
  mountPhysicsScene,
  outlinePhysicsTarget,
  pickPhysicsGizmo,
  pickPhysicsTarget,
  projectOnDragPlane,
  setPhysicsCollisionsVisible,
  shiftDragPlaneDepth,
  stepPhysicsGizmoDrag,
  updatePhysicsPenetrations,
  type GizmoDragSession,
  type SideViewDragGuide,
} from "./physics/physicsView";
import type { Vec3 } from "../../cad/physics/types";
import { pickMainSurface, syncSimRender, type SimRenderInput, type SurfaceHit } from "./sim/simView";

export type { HardwareState, LeftPose, StandardView, ViewMode, ViewportHandle };

interface Props {
  sessionId: string;
  mesh: ShownMesh | null;
  motions: MotionRange[] | undefined;
  onPick: (face: FaceGroup | null, extend: boolean) => void;
  selectedFaceIds: string[];
  mode: ViewMode;
  onMeasure: (picks: Pick[], reading: Reading | null) => void;
  onEpoch: (build: string | null) => void;
  onPosed: (posed: boolean, left?: LeftPose) => void;
  hardware: boolean;
  /** Whether toggling `hardware` should auto-frame the Editor camera (false while Try it loads hardware for physics). */
  frameHardware?: boolean;
  onHardware: (state: HardwareState) => void;
  finishes: boolean;
  display?: PartDisplay | null;
  onStage?: StageScene | null;
  drawings?: readonly Drawing[];
  draw?: DrawTool;
  numbered?: boolean;
  onHoverBody?: (body: number | null) => void;
  onBodyContextMenu?: (body: number, pos: { x: number; y: number }) => void;
  /** Optional static source for derived views (`?hardware=1`, `?explode=1`, `?poses=1`) instead of `/api/session/`. */
  source?: MeshSource | null;
  /** Disable wheel zoom/pan and preserve vertical page touch-scroll when embedded in a scrolling page. */
  allowZoom?: boolean;
  /** Interactive MuJoCo `Try it` 6-DOF spring grabbing, Click-to-Hold 3D gizmo, & joint-space dragging hooks. */
  physicsGrab?: {
    heldBodyId: string | null;
    onStart: (bodyId: string, label: string, pointMm: Vec3) => void;
    onHold: (bodyId: string, label: string) => void;
    onMove: (targetMm: Vec3) => void;
    onRotate: (axisWorld: Vec3, angleRad: number) => void;
    onLevel: () => void;
    onSyncTarget: () => void;
    onEnd: () => void;
  };
  /** Surface pick handler while Stress test clamp/force placement tool is armed. */
  onSimPick?: (hit: SurfaceHit) => void;
  /** Active simulated body index when Stress test already has clamps/forces, so ghosted peers do not steal picks. */
  simPickBody?: number;
}

/**
 * 3D CAD viewport React shell. Demand-driven rendering via `state.redraw()`:
 * only renders when camera, scene, overlays, or canvas change.
 */
export const Viewport = forwardRef<ViewportHandle, Props>(function Viewport(
  { sessionId, mesh, motions, onPick, selectedFaceIds, mode, onMeasure, onEpoch, onPosed, hardware, frameHardware = true, onHardware, finishes, display, onStage, drawings, draw, numbered, onHoverBody, onBodyContextMenu, source, allowZoom = true, physicsGrab, onSimPick, simPickBody },
  ref,
) {
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const motionsRef = useRef(motions);
  motionsRef.current = motions;
  const onEpochRef = useRef(onEpoch);
  onEpochRef.current = onEpoch;
  const onPosedRef = useRef(onPosed);
  onPosedRef.current = onPosed;
  const hardwareRef = useRef(hardware);
  hardwareRef.current = hardware;
  const frameHardwareRef = useRef(frameHardware);
  frameHardwareRef.current = frameHardware;
  const onHardwareRef = useRef(onHardware);
  onHardwareRef.current = onHardware;
  const selectedRef = useRef(selectedFaceIds);
  selectedRef.current = selectedFaceIds;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onMeasureRef = useRef(onMeasure);
  onMeasureRef.current = onMeasure;
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const numberedRef = useRef(numbered);
  numberedRef.current = numbered;
  const onHoverBodyRef = useRef(onHoverBody);
  onHoverBodyRef.current = onHoverBody;
  const onBodyContextMenuRef = useRef(onBodyContextMenu);
  onBodyContextMenuRef.current = onBodyContextMenu;
  const physicsGrabRef = useRef(physicsGrab);
  physicsGrabRef.current = physicsGrab;
  const onSimPickRef = useRef(onSimPick);
  onSimPickRef.current = onSimPick;
  const simPickBodyRef = useRef(simPickBody);
  simPickBodyRef.current = simPickBody;
  const activeDragRef = useRef<
    | {
        kind: "gizmo";
        pointerId: number;
        session: GizmoDragSession;
      }
    | {
        kind: "body";
        pointerId: number;
        bodyId: string;
        label: string;
        isFreeBody: boolean;
        wasAlreadyHeld: boolean;
        downX: number;
        downY: number;
        moved: boolean;
        plane: THREE.Plane;
        sideViewGuide?: SideViewDragGuide;
        lastX: number;
        lastY: number;
        offsetX: number;
        offsetY: number;
        rotatingRight: boolean;
        horizontalShift: boolean;
        comOffsetMm: Vec3;
      }
    | null
  >(null);

  const host = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const spotLabel = useRef<HTMLDivElement>(null);
  const drawInk = useRef<SVGPolylineElement>(null);
  const inkLabels = useRef<HTMLDivElement>(null);
  const pillsById = useRef(new Map<string, HTMLElement>());
  const inkNumbers = useRef<HTMLDivElement>(null);
  const erasing = useRef(new Set<string>());
  const state = useRef<State | null>(null);
  /** Where the last press began: a click that did not move from it, not a turn of the view, takes a spot's ring away. */
  const pressed = useRef({ x: 0, y: 0, button: 0 });
  const hoverRaf = useRef(0);
  const hoverPos = useRef<{ clientX: number; clientY: number } | null>(null);
  const lastHoveredBody = useRef<number | null>(null);

  const derivedRef = useRef<DerivedController | null>(null);
  if (!derivedRef.current) {
    derivedRef.current = createDerivedController({
      getState: () => state.current,
      getSessionId: () => sessionIdRef.current,
      getSource: () => sourceRef.current,
      onEpoch: (build) => onEpochRef.current(build),
      onPosed: (posed, left) => onPosedRef.current(posed, left),
      onHardware: (st) => onHardwareRef.current(st),
      shouldFrameHardware: () => frameHardwareRef.current,
    });
  }
  const derived = derivedRef.current;

  useEffect(() => {
    const { state: st, dispose } = mountViewport(
      { host: host.current!, label, spotLabel, inkLabels, inkNumbers, pillsById, erasing, numberedRef },
      hardwareRef.current,
      allowZoom,
    );
    state.current = st;
    return () => {
      dispose();
      state.current = null;
    };
  }, []);

  const clearMeasure = () => {
    if (state.current) clearMarks(state.current);
    onMeasureRef.current([], null);
  };

  useEffect(() => {
    derived.applyMesh(mesh, sessionId, selectedRef.current, clearMeasure);
    // A spot is of the build it was found on.
    if (state.current) showSpotAt(state.current, null);
  }, [mesh, sessionId]);

  useEffect(() => {
    derived.applyHardware(hardware);
  }, [hardware]);

  useEffect(() => {
    const s = state.current;
    if (!s?.shown) return;
    paintSelection(s.shown.mesh.geometry, s.shown.groups, selectedFaceIds);
    s.redraw();
  }, [selectedFaceIds]);

  useEffect(() => {
    const s = state.current;
    if (!s || !drawings) return;
    syncDrawings(s, drawings, { inkLabels: inkLabels.current, pillsById: pillsById.current, erasing: erasing.current }, derived.namesForInk);
  }, [drawings, mesh]);

  useEffect(() => state.current?.redraw(), [numbered]);

  useEffect(() => {
    if (state.current) applyFinishes(state.current, finishes);
  }, [finishes]);

  useEffect(() => {
    if (state.current) applyDisplay(state.current, display ?? null);
  }, [display]);

  // By its scene: one whose overlay alone is another goes on as it is seen.
  useEffect(() => {
    const s = state.current;
    if (!s || !onStage) return;
    return attachOnStage(s, onStage);
  }, [onStage?.scene]);

  const look = (from: (s: State) => [number, number, number]) => {
    const s = state.current;
    if (!s) return;
    if (s.onStage) frameBox(s, s.onStage.box, from(s));
    else if (s.physics?.active) framePhysicsScene(s, from(s));
    else if (s.shown) frame(s, s.shown.mesh, from(s));
    else frameInk(s, from(s));
  };

  const fit = () => look(lookedFrom);

  const setView = (view: StandardView) => look(() => STANDARD[view]);

  const setSection = (on: boolean) => {
    if (state.current) applySection(state.current, on);
  };

  const setSectionPlane = (plane: SectionPlane) => {
    if (state.current) applySectionPlane(state.current, plane);
  };

  const sectionState = () => readSectionState(state.current);

  const capture = () => captureView(state.current, selectedRef.current);

  const screenshot = () => captureScreenshot(state.current, host.current!, label.current, selectedRef.current);

  const recordOrbit = ({ moves, explodes }: { moves: boolean; explodes: boolean }) =>
    recordOrbitClip(state.current, label.current, selectedRef.current, {
      moves,
      explodes,
      hasMotions: !!motionsRef.current,
      loadMotions: derived.loadMotions,
      loadExplode: derived.loadExplode,
    });

  const eye = (): Eye => eyeOf(state.current);

  const lookFrom = (to: Eye) => {
    if (state.current) flyToEye(state.current, to);
  };

  const showSpot = (spot: Spot | null) => {
    if (state.current) showSpotAt(state.current, spot);
  };

  const focusPart = (part: PartRef) => {
    if (state.current) focusPartInView(state.current, part);
  };

  const setOrtho = (ortho: boolean) => {
    if (state.current) applyOrtho(state.current, ortho);
  };

  const onOrientation = (cb: ((quat: [number, number, number, number]) => void) | null) => {
    const s = state.current;
    if (!s) return;
    s.onOrientation = cb;
    if (cb) {
      const q = activeCamera(s).quaternion;
      cb([q.x, q.y, q.z, q.w]);
    }
  };

  const onFrame: ViewportHandle["onFrame"] = (cb) => {
    const s = state.current;
    if (!s) return () => {};
    s.onFrame.add(cb);
    s.redraw();
    return () => void s.onFrame.delete(cb);
  };

  const mountPhysics: ViewportHandle["mountPhysics"] = async (sc, pens, showCols, weighed, signal) => {
    if (state.current) await mountPhysicsScene(state.current, sc, pens, showCols, weighed, signal);
  };

  const applyPhysics: ViewportHandle["applyPhysics"] = (snap, drawn) => {
    if (state.current) applyPhysicsFrame(state.current, snap, drawn);
  };

  const setPhysicsCollisions: ViewportHandle["setPhysicsCollisions"] = (vis) => {
    if (state.current) setPhysicsCollisionsVisible(state.current, vis);
  };

  const setPhysicsPenetrations: ViewportHandle["setPhysicsPenetrations"] = (pens) => {
    if (state.current) updatePhysicsPenetrations(state.current, pens);
  };

  const cover: ViewportHandle["cover"] = (top, foot) => {
    const s = state.current;
    if (!s || (s.covered[0] === top && s.covered[1] === foot)) return;
    s.covered = [top, foot];
    refit(s);
  };

  const physicsCoin: ViewportHandle["physicsCoin"] = (on) => {
    if (state.current) showCoin(state.current, on);
  };

  const disposePhysics: ViewportHandle["disposePhysics"] = () => {
    if (state.current) disposePhysicsScene(state.current);
  };

  const setSimRender: ViewportHandle["setSimRender"] = (input: SimRenderInput | null) => {
    if (state.current) {
      state.current.simActive = !!input?.active;
      syncSimRender(state.current, input);
      syncEditorHost(state.current);
    }
  };

  const pickSurface: ViewportHandle["pickSurface"] = (clientX, clientY, bodyFilter) => {
    return state.current ? pickMainSurface(state.current, clientX, clientY, bodyFilter) : null;
  };

  useImperativeHandle(ref, () => {
    const { loadExplode, setExplode, loadMotions, showMotions, motionValues, showRest, putBack, setPrintBed, setFitMap } = derived;
    return { capture, setSection, setSectionPlane, sectionState, loadExplode, setExplode, loadMotions, showMotions, motionValues, showRest, putBack, setPrintBed, setFitMap, fit, setView, screenshot, recordOrbit, clearMeasure, eye, lookFrom, showSpot, focusPart, setOrtho, onOrientation, onFrame, mountPhysics, applyPhysics, setPhysicsCollisions, setPhysicsPenetrations, physicsCoin, cover, disposePhysics, setSimRender, pickSurface };
  });

  useEffect(() => {
    const el = host.current!;
    const fingers = new Set<number>();
    const setCanvasCursor = (cur: string) => {
      const target = state.current?.renderer.domElement ?? el;
      if (cur) target.style.cursor = cur;
      else target.style.removeProperty("cursor");
    };
    const down = (e: PointerEvent) => {
      // Blur any focused HUD input (e.g. mass field) when clicking the 3D viewport so keyboard hold shortcuts work immediately.
      if (document.activeElement instanceof HTMLElement && document.activeElement !== el) {
        document.activeElement.blur();
      }
      pressed.current = { x: e.clientX, y: e.clientY, button: e.button };
      if (e.pointerType === "touch") fingers.add(e.pointerId);
      // Right-button hold during an active left-button direct body drag rotates the held body in 3D without orbiting.
      if (
        e.button === 2 &&
        activeDragRef.current?.kind === "body" &&
        physicsGrabRef.current &&
        state.current?.physics?.active
      ) {
        e.stopPropagation();
        e.preventDefault();
        activeDragRef.current.rotatingRight = true;
        activeDragRef.current.lastX = e.clientX;
        activeDragRef.current.lastY = e.clientY;
        return;
      }
      if (e.button === 0 && physicsGrabRef.current && state.current?.physics?.active) {
        // 1. Prioritize 3D Hold Gizmo handles (move arrows, plane pads, rotation rings) when a body is held.
        const gizmoId = pickPhysicsGizmo(state.current, e.clientX, e.clientY);
        if (gizmoId) {
          const session = beginPhysicsGizmoDrag(state.current, gizmoId, e.clientX, e.clientY);
          if (session) {
            e.stopPropagation();
            e.preventDefault();
            activeDragRef.current = { kind: "gizmo", pointerId: e.pointerId, session };
            try {
              el.setPointerCapture(e.pointerId);
            } catch {
              // Ignore synthetic mouse events without active pointer capture.
            }
            setCanvasCursor("grabbing");
            return;
          }
        }

        // 2. Raycast dynamic CAD bodies and props.
        const hit = pickPhysicsTarget(state.current, e.clientX, e.clientY, e.shiftKey);
        if (hit) {
          e.stopPropagation();
          e.preventDefault();
          const wasAlreadyHeld = hit.isFreeBody && physicsGrabRef.current.heldBodyId === hit.bodyId;
          const liveCom = state.current.physics.lastGrabLine?.bodyComMm ?? hit.pointMm;
          const comOffsetMm: Vec3 = wasAlreadyHeld
            ? [liveCom[0] - hit.pointMm[0], liveCom[1] - hit.pointMm[1], liveCom[2] - hit.pointMm[2]]
            : [0, 0, 0];
          const sideViewGuide: SideViewDragGuide | undefined = hit.sideViewGuide
            ? {
                planeNormal: hit.sideViewGuide.planeNormal,
                travelXY: hit.sideViewGuide.travelXY,
                restAnchorMm: [
                  hit.sideViewGuide.restAnchorMm[0] - comOffsetMm[0],
                  hit.sideViewGuide.restAnchorMm[1] - comOffsetMm[1],
                  hit.sideViewGuide.restAnchorMm[2] - comOffsetMm[2],
                ],
              }
            : undefined;
          activeDragRef.current = {
            kind: "body",
            pointerId: e.pointerId,
            bodyId: hit.bodyId,
            label: hit.label,
            isFreeBody: hit.isFreeBody,
            wasAlreadyHeld,
            downX: e.clientX,
            downY: e.clientY,
            moved: false,
            plane: hit.dragPlane,
            sideViewGuide,
            lastX: e.clientX,
            lastY: e.clientY,
            offsetX: 0,
            offsetY: 0,
            rotatingRight: false,
            horizontalShift: e.shiftKey,
            comOffsetMm,
          };
          try {
            el.setPointerCapture(e.pointerId);
          } catch {
            // Ignore synthetic mouse events without active pointer capture.
          }
          setCanvasCursor("grabbing");
          outlinePhysicsTarget(state.current, hit.bodyId);
          if (!wasAlreadyHeld) {
            physicsGrabRef.current.onStart(hit.bodyId, hit.label, hit.pointMm);
          }
          return;
        }
      }
      if (modeRef.current === "draw" && state.current && drawRef.current) {
        startDrawGesture(state.current, e, e.pointerType === "touch" ? fingers.size : 1, drawRef.current, {
          host: el,
          drawInk: drawInk.current!,
          pillsById: pillsById.current,
          erasing: erasing.current,
        });
      }
    };
    let lastHoverCheck = 0;
    const moveGrab = (e: PointerEvent) => {
      const drag = activeDragRef.current;
      if (drag && state.current && physicsGrabRef.current) {
        if (e.pointerType === "mouse" && (e.buttons & 1) === 0) {
          activeDragRef.current = null;
          setCanvasCursor("");
          if (drag.kind === "gizmo") {
            highlightPhysicsGizmo(state.current, null, null);
            physicsGrabRef.current.onSyncTarget();
          } else if (drag.wasAlreadyHeld) {
            physicsGrabRef.current.onSyncTarget();
          } else {
            physicsGrabRef.current.onEnd();
          }
          return;
        }
        if (drag.kind === "gizmo") {
          if (drag.pointerId !== e.pointerId) return;
          e.stopPropagation();
          const res = stepPhysicsGizmoDrag(state.current, drag.session, e.clientX, e.clientY, e.shiftKey);
          if (res?.targetMm) physicsGrabRef.current.onMove(res.targetMm);
          if (res?.rotate) physicsGrabRef.current.onRotate(res.rotate.axis, res.rotate.deltaRad);
          return;
        }
        // Per Pointer Events spec, pressing/releasing the right mouse button while left is held fires pointermove with buttons bit 2.
        const rightDown = (e.buttons & 2) !== 0;
        if (rightDown && !drag.rotatingRight) {
          drag.rotatingRight = true;
          drag.moved = true;
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
        } else if (!rightDown && drag.rotatingRight) {
          drag.rotatingRight = false;
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
        }
        if (drag.rotatingRight) {
          e.stopPropagation();
          const dx = e.clientX - drag.lastX;
          const dy = e.clientY - drag.lastY;
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
          // Preserve cursor offset across right-drag rotation so exiting rotation never jumps the grab target.
          drag.offsetX += dx;
          drag.offsetY += dy;
          const axes = cameraWorldAxes(state.current);
          if (Math.abs(dx) > 0) physicsGrabRef.current.onRotate([0, 0, 1], dx * 0.012);
          if (Math.abs(dy) > 0) physicsGrabRef.current.onRotate(axes.right, dy * 0.012);
          return;
        }
        if (drag.pointerId === e.pointerId) {
          e.stopPropagation();
          if (!drag.moved && Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY) >= CLICK_SLOP_PX) {
            drag.moved = true;
          }
          // Holding/releasing Shift mid-drag seamlessly switches between vertical (Z) and horizontal (XY) glide planes.
          if (drag.isFreeBody && e.shiftKey !== drag.horizontalShift) {
            const curPt = projectOnDragPlane(state.current, drag.lastX - drag.offsetX, drag.lastY - drag.offsetY, drag.plane);
            drag.horizontalShift = e.shiftKey;
            if (curPt) {
              const smart = buildSmartDragPlane(
                state.current,
                new THREE.Vector3(curPt[0], curPt[1], curPt[2]),
                e.shiftKey,
                drag.bodyId,
              );
              drag.plane = smart.plane;
              drag.sideViewGuide = smart.sideViewGuide
                ? {
                    planeNormal: smart.sideViewGuide.planeNormal,
                    travelXY: smart.sideViewGuide.travelXY,
                    restAnchorMm: [
                      smart.sideViewGuide.restAnchorMm[0] - drag.comOffsetMm[0],
                      smart.sideViewGuide.restAnchorMm[1] - drag.comOffsetMm[1],
                      smart.sideViewGuide.restAnchorMm[2] - drag.comOffsetMm[2],
                    ],
                  }
                : undefined;
            }
          }
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
          const cursorX = e.clientX - drag.offsetX;
          const cursorY = e.clientY - drag.offsetY;
          if (drag.moved && drag.sideViewGuide && !drag.horizontalShift && !drag.rotatingRight) {
            alignSideViewDragDepth(state.current, cursorX, cursorY, drag.bodyId, drag.plane, drag.sideViewGuide);
          }
          const pt = projectOnDragPlane(state.current, cursorX, cursorY, drag.plane);
          if (pt) {
            if (drag.wasAlreadyHeld) {
              const minZ = (state.current.physics?.floorZ ?? 0) + 1;
              physicsGrabRef.current.onMove([
                pt[0] + drag.comOffsetMm[0],
                pt[1] + drag.comOffsetMm[1],
                Math.max(minZ, pt[2] + drag.comOffsetMm[2]),
              ]);
            } else {
              physicsGrabRef.current.onMove(pt);
            }
          }
          return;
        }
      }
      if (!drag && physicsGrabRef.current && state.current?.physics?.active && e.target instanceof Node && el.contains(e.target)) {
        const now = performance.now();
        if (now - lastHoverCheck > 28) {
          lastHoverCheck = now;
          const gizmoHit = pickPhysicsGizmo(state.current, e.clientX, e.clientY);
          highlightPhysicsGizmo(state.current, gizmoHit, null);
          const hit = gizmoHit ? null : pickPhysicsTarget(state.current, e.clientX, e.clientY);
          setCanvasCursor(gizmoHit || hit ? "grab" : "");
          outlinePhysicsTarget(state.current, hit?.bodyId ?? null);
        }
      } else if (!drag && state.current) outlinePhysicsTarget(state.current, null);
    };
    const wheelGrab = (e: WheelEvent) => {
      const drag = activeDragRef.current;
      if (!drag || drag.kind !== "body" || !state.current || !physicsGrabRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      drag.moved = true;
      drag.sideViewGuide = undefined;
      // Smoothly normalize deltaY across both stepped mouse wheels and high-frequency trackpads (never jump 100+ mm on swipe).
      const rawPx = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      const gain = e.shiftKey ? 0.14 : 0.065;
      const stepMm = Math.max(-14, Math.min(14, -rawPx * gain));
      shiftDragPlaneDepth(state.current, drag.plane, stepMm);
      const pt = projectOnDragPlane(state.current, drag.lastX - drag.offsetX, drag.lastY - drag.offsetY, drag.plane);
      if (pt) {
        if (drag.wasAlreadyHeld) {
          const minZ = (state.current.physics?.floorZ ?? 0) + 1;
          physicsGrabRef.current.onMove([
            pt[0] + drag.comOffsetMm[0],
            pt[1] + drag.comOffsetMm[1],
            Math.max(minZ, pt[2] + drag.comOffsetMm[2]),
          ]);
        } else {
          physicsGrabRef.current.onMove(pt);
        }
      }
    };
    const blockContextWhileGrab = (e: MouseEvent) => {
      if (activeDragRef.current) e.preventDefault();
    };
    const lift = (e: PointerEvent) => {
      fingers.delete(e.pointerId);
      const drag = activeDragRef.current;
      if (!drag) return;
      if (drag.kind === "body" && e.button === 2 && drag.rotatingRight) {
        drag.rotatingRight = false;
        return;
      }
      if (drag.pointerId !== e.pointerId) return;
      activeDragRef.current = null;
      setCanvasCursor("");
      // What was held is not pointed at any more: a finger is off the glass, and a mouse says anew what it is over as it moves.
      if (state.current) outlinePhysicsTarget(state.current, null);
      if (drag.kind === "gizmo") {
        if (state.current) highlightPhysicsGizmo(state.current, null, null);
        physicsGrabRef.current?.onSyncTarget();
        return;
      }
      // Cancelled touch/pointer events must never enter Click-to-Hold mode.
      if (e.type === "pointercancel") {
        if (drag.wasAlreadyHeld) {
          physicsGrabRef.current?.onSyncTarget();
        } else {
          physicsGrabRef.current?.onEnd();
        }
        return;
      }
      // Short click (< 5 px) on a free rigid body -> enter Click-to-Hold 3D Gizmo mode (camera orbits freely)!
      if (!drag.moved && drag.isFreeBody) {
        if (drag.wasAlreadyHeld) {
          physicsGrabRef.current?.onSyncTarget();
        } else {
          physicsGrabRef.current?.onHold(drag.bodyId, drag.label);
        }
        return;
      }
      if (drag.wasAlreadyHeld) {
        physicsGrabRef.current?.onSyncTarget();
        return;
      }
      physicsGrabRef.current?.onEnd();
    };
    const keyGrab = (e: KeyboardEvent) => {
      if (e.key === "Escape" && state.current?.spotRing.visible) showSpotAt(state.current, null);
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!state.current?.physics?.active || !physicsGrabRef.current) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const isActiveGrab = activeDragRef.current !== null || physicsGrabRef.current.heldBodyId !== null;
      if (!isActiveGrab) return;
      const k = e.key.toLowerCase();
      if ((k === " " || e.key === "Escape") && activeDragRef.current === null && physicsGrabRef.current.heldBodyId !== null) {
        e.preventDefault();
        physicsGrabRef.current.onEnd();
        return;
      }
      const step = (e.shiftKey ? 22.5 : 10) * (Math.PI / 180);
      const axes = cameraWorldAxes(state.current);
      if (k === "q") {
        e.preventDefault();
        physicsGrabRef.current.onRotate(axes.cardinalRoll, -step);
      } else if (k === "e") {
        e.preventDefault();
        physicsGrabRef.current.onRotate(axes.cardinalRoll, step);
      } else if (k === "w") {
        e.preventDefault();
        physicsGrabRef.current.onRotate(axes.right, -step);
      } else if (k === "s") {
        e.preventDefault();
        physicsGrabRef.current.onRotate(axes.right, step);
      } else if (k === "a") {
        e.preventDefault();
        physicsGrabRef.current.onRotate([0, 0, 1], step);
      } else if (k === "d") {
        e.preventDefault();
        physicsGrabRef.current.onRotate([0, 0, 1], -step);
      } else if (k === "r") {
        e.preventDefault();
        physicsGrabRef.current.onLevel();
      }
    };
    el.addEventListener("pointerdown", down, { capture: true });
    el.addEventListener("wheel", wheelGrab, { capture: true, passive: false });
    el.addEventListener("contextmenu", blockContextWhileGrab);
    window.addEventListener("pointermove", moveGrab, { capture: true });
    window.addEventListener("pointerup", lift);
    window.addEventListener("pointercancel", lift);
    window.addEventListener("keydown", keyGrab);
    return () => {
      el.removeEventListener("pointerdown", down, { capture: true });
      el.removeEventListener("wheel", wheelGrab, { capture: true });
      el.removeEventListener("contextmenu", blockContextWhileGrab);
      window.removeEventListener("pointermove", moveGrab, { capture: true });
      window.removeEventListener("pointerup", lift);
      window.removeEventListener("pointercancel", lift);
      window.removeEventListener("keydown", keyGrab);
    };
  }, []);

  useEffect(() => {
    if (mode !== "measure") clearMeasure();
    const s = state.current;
    if (s) s.anchor = null;
    if (mode !== "draw" && s) showDepth(s, drawRef.current?.pen, null);
    const inking = mode === "draw";
    const c = s?.controls;
    if (c) {
      c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: inking ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN };
      c.touches = inking ? { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE } : { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    }
    if (mode === "select") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (mode === "measure") clearMeasure();
      if (mode === "draw" && s?.drag) {
        s.drag.abort();
        e.preventDefault();
      }
    };
    // First of all: Escape mid-stroke drops the stroke, and Draw's own Escape, which ends Draw, then leaves it on.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode]);

  /** A click where it was pressed: one that ends a turn of the view is none. */
  const still = (e: React.MouseEvent) => Math.hypot(e.clientX - pressed.current.x, e.clientY - pressed.current.y) < CLICK_SLOP_PX;

  const handleClick = (e: React.MouseEvent) => {
    const s = state.current;
    if (s?.onStage) {
      if (still(e)) s.onStage.click?.(rayAt(s, e).ray, e.detail > 1);
      return;
    }
    if (!s?.shown) return;
    if (s.physics?.active) return;
    if (s.spotRing.visible && still(e)) showSpotAt(s, null);
    if (onSimPickRef.current && still(e)) {
      const targetBody = s.sim ? simPickBodyRef.current : undefined;
      const hit =
        (targetBody !== undefined ? pickMainSurface(s, e.clientX, e.clientY, targetBody) : null) ??
        pickMainSurface(s, e.clientX, e.clientY);
      if (hit) onSimPickRef.current(hit);
      return;
    }
    if (s.sim) return;
    if (modeRef.current === "measure") return pickMeasure(s, e, onMeasureRef.current);
    if (modeRef.current === "draw") return;
    onPick(pickFace(s, e), e.shiftKey);
  };

  /** The pointer is over a scene on the stage, with the cursor it gave there. */
  const overStage = useRef(false);
  const leaveStage = () => {
    if (!overStage.current) return;
    overStage.current = false;
    state.current?.onStage?.over?.(null);
    host.current?.style.removeProperty("cursor");
  };

  const clearBodyHover = () => {
    if (hoverRaf.current) {
      cancelAnimationFrame(hoverRaf.current);
      hoverRaf.current = 0;
    }
    hoverPos.current = null;
    if (lastHoveredBody.current !== null) {
      lastHoveredBody.current = null;
      onHoverBodyRef.current?.(null);
    }
    leaveStage();
  };

  useEffect(() => clearBodyHover, [mode, sessionId]);

  const handleMove = (e: React.MouseEvent) => {
    const s = state.current;
    if (!s) return;
    if (!s.onStage) leaveStage();
    if (!s.onStage && modeRef.current === "measure") {
      hoverMeasureEdge(s, e);
      return;
    }
    if (s.onStage ? !s.onStage.over : modeRef.current !== "select" || !onHoverBodyRef.current) return;
    // Skip raycasting while orbiting/panning or recording a clip so camera motion stays 60 fps.
    if (e.buttons !== 0 || s.clip) {
      clearBodyHover();
      return;
    }
    hoverPos.current = { clientX: e.clientX, clientY: e.clientY };
    if (!hoverRaf.current) {
      hoverRaf.current = requestAnimationFrame(() => {
        hoverRaf.current = 0;
        const pos = hoverPos.current;
        const cur = state.current;
        if (!pos || !cur) return;
        if (cur.onStage) {
          overStage.current = true;
          host.current!.style.cursor = cur.onStage.over?.(rayAt(cur, pos).ray) ? "pointer" : "default";
          return;
        }
        if (modeRef.current !== "select") return;
        const body = pickBody(cur, pos);
        if (body !== lastHoveredBody.current) {
          lastHoveredBody.current = body;
          onHoverBodyRef.current?.(body);
        }
      });
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    const s = state.current;
    if (!s?.shown || s.onStage || modeRef.current !== "select" || !onBodyContextMenuRef.current) return;
    if (pressed.current.button !== 2 || !still(e)) return;
    const body = pickBody(s, e);
    if (body === null) return;
    e.preventDefault();
    onBodyContextMenuRef.current(body, { x: e.clientX, y: e.clientY });
  };

  const handleDrawHover = (e: React.PointerEvent) => {
    const s = state.current;
    if (!s || modeRef.current !== "draw" || s.drag || e.pointerType === "touch") return;
    showDepth(s, drawRef.current?.pen, e);
  };

  return (
    <div
      ref={host}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onMouseMove={handleMove}
      onMouseLeave={clearBodyHover}
      onPointerMove={handleDrawHover}
      onPointerLeave={() => mode === "draw" && state.current && showDepth(state.current, drawRef.current?.pen, null)}
      className="relative h-full w-full cursor-crosshair overflow-hidden"
      style={mode === "draw" && draw ? { cursor: cursorOf(draw.pen) } : undefined}
      data-testid="viewport"
    >
      <div ref={inkLabels} className="pointer-events-none absolute inset-0" />
      <div ref={label} hidden className="pointer-events-none absolute left-0 top-0 whitespace-nowrap rounded-md border border-border-strong bg-surface/90 px-2 py-0.5 font-mono text-meta text-foreground shadow" />
      <div ref={spotLabel} hidden data-testid="spot-label" className="pointer-events-none absolute left-0 top-0 whitespace-nowrap rounded-full bg-warning px-2 py-0.5 font-semibold text-meta text-background shadow-md shadow-black/40" />
      <div ref={inkNumbers} className="pointer-events-none absolute inset-0" data-testid="stroke-numbers" />
      <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible">
        <polyline ref={drawInk} style={{ visibility: "hidden" }} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
});
