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
import { applySection, applySectionPlane, frame, frameBox, frameInk, lookedFrom, readSectionState } from "./viewportScene";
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
  /** When true, clicking a face invokes `onSimPick` with exact hit point and surface normal instead of selecting faces. */
  simPicking?: boolean;
  onSimPick?: (hit: SurfaceHit) => void;
}

/**
 * 3D CAD viewport React shell. Demand-driven rendering via `state.redraw()`:
 * only renders when camera, scene, overlays, or canvas change.
 */
export const Viewport = forwardRef<ViewportHandle, Props>(function Viewport(
  { sessionId, mesh, motions, onPick, selectedFaceIds, mode, onMeasure, onEpoch, onPosed, hardware, onHardware, finishes, display, onStage, drawings, draw, numbered, onHoverBody, onBodyContextMenu, source, allowZoom = true, simPicking = false, onSimPick },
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
  const simPickingRef = useRef(simPicking);
  simPickingRef.current = simPicking;
  const onSimPickRef = useRef(onSimPick);
  onSimPickRef.current = onSimPick;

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
    if (!s) return;
    s.onFrame = cb;
    s.redraw();
  };

  const setSimRender = (input: SimRenderInput | null) => {
    if (state.current) syncSimRender(state.current, input);
  };

  const pickSurface = (clientX: number, clientY: number, bodyFilter?: number): SurfaceHit | null =>
    state.current ? pickMainSurface(state.current, clientX, clientY, bodyFilter) : null;

  useImperativeHandle(ref, () => {
    const { loadExplode, setExplode, loadMotions, showMotions, motionValues, showRest, putBack, setPrintBed, setFitMap } = derived;
    return { capture, setSection, setSectionPlane, sectionState, loadExplode, setExplode, loadMotions, showMotions, motionValues, showRest, putBack, setPrintBed, setFitMap, fit, setView, screenshot, recordOrbit, clearMeasure, eye, lookFrom, showSpot, focusPart, setOrtho, onOrientation, onFrame, setSimRender, pickSurface };
  });

  useEffect(() => {
    const el = host.current!;
    const fingers = new Set<number>();
    const down = (e: PointerEvent) => {
      pressed.current = { x: e.clientX, y: e.clientY, button: e.button };
      if (e.pointerType === "touch") fingers.add(e.pointerId);
      if (modeRef.current === "draw" && state.current && drawRef.current) {
        startDrawGesture(state.current, e, e.pointerType === "touch" ? fingers.size : 1, drawRef.current, {
          host: el,
          drawInk: drawInk.current!,
          pillsById: pillsById.current,
          erasing: erasing.current,
        });
      }
    };
    const lift = (e: PointerEvent) => fingers.delete(e.pointerId);
    const unring = (e: KeyboardEvent) => e.key === "Escape" && state.current?.spotRing.visible && showSpotAt(state.current, null);
    el.addEventListener("pointerdown", down, { capture: true });
    window.addEventListener("pointerup", lift);
    window.addEventListener("pointercancel", lift);
    window.addEventListener("keydown", unring);
    return () => {
      el.removeEventListener("pointerdown", down, { capture: true });
      window.removeEventListener("pointerup", lift);
      window.removeEventListener("pointercancel", lift);
      window.removeEventListener("keydown", unring);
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
    if (s.spotRing.visible && still(e)) showSpotAt(s, null);
    if (simPickingRef.current && onSimPickRef.current) {
      if (!still(e)) return;
      const hit = pickMainSurface(s, e.clientX, e.clientY);
      if (hit) onSimPickRef.current(hit);
      return;
    }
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
