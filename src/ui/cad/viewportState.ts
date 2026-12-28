import type * as THREE from "three";
import { CircleGeometry, Color, DoubleSide, Group, Mesh, MeshBasicMaterial, RingGeometry } from "three";
import type { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { Eye, Label, Stroke } from "../../cad/drawings";
import type { Spot } from "../../shared/types";
import type { MountedHost } from "../../cad/host";
import type { Look } from "../../cad/mesh/triangles";
import type { Moments } from "../../cad/moves";
import type { ExplodeMap } from "../../cad/pieces";
import { sectionClip, type Frame, type SectionPlane } from "../../cad/section";
import type { FitMapStats, MotionRange, PartEntry } from "../../cad/shared";
import type { HostVisual } from "./hostMesh";
import { InkLayer, onInk, type Pen, type ShownLabel } from "./ink";
import type { Place } from "./Handles";
import type { Inside } from "./inside";
import type { Edge, Pick, V3 } from "./measure";
import type { FaceGroup, Lines } from "./mesh";
import type { StageScene } from "./onStage";
import type { PartRef } from "./partFocus";
import type { PhysicsVisualState } from "./physics/physicsView";
import type { SimRenderInput, SimVisualState, SurfaceHit } from "./sim/simView";
import type { PhysicsSnapshot } from "../../cad/physics/sim";
import type { CompiledPhysicsScene, InitialPenetration } from "../../cad/physics/types";

/** Per-part visibility, highlight, readiness color, ghosting, and X-ray state applied across every viewport view. */
export interface PartDisplay {
  parts: readonly PartEntry[];
  hiddenIds: ReadonlySet<string>;
  highlight: PartRef | null;
  readinessColors?: ReadonlyMap<string, string>;
  ghostIds?: ReadonlySet<string>;
  xray?: boolean;
}

/** Axis-aligned bounding box as `[minX, minY, minZ, maxX, maxY, maxZ]`. */
export type Aabb = [number, number, number, number, number, number];

/** Per-body GPU rigid-transform table sampled by mesh and edge vertex shaders in O(bodies) per frame. */
export interface BodyXform {
  bodyCount: number;
  /** Current per-body 3×4 row-major rigid transform (null = identity). */
  matrices: Array<readonly number[] | null>;
  /** Local at-rest bounding box per body for analytical transformed bounds. */
  localBoxes: Array<Aabb | null>;
  /** Current world-space bounding box per body for O(bodies) bounds and raycast culling. */
  worldBoxes: Array<Aabb | null>;
  /** Face groups grouped by body index for fast per-body transformed raycasting. */
  bodyGroups: Map<number, FaceGroup[]>;
  /** Packed RGBA32F texel data (3 vec4 rows = 12 floats per body). */
  data: Float32Array;
  /** 3×bodyCount FloatType DataTexture updated on pose/explode changes. */
  texture: THREE.DataTexture;
  /** Shared shader uniforms injected into every mesh and edge material on this View. */
  uniforms: { uBodyXform: { value: THREE.DataTexture }; uBodyXformOn: { value: number } };
  /** Which bodies are glass (inside.ts `markGlass`), for their shadow. */
  glass: THREE.DataTexture;
  /** True when at least one body has a non-identity transform. */
  active: boolean;
}

/** One mesh in the scene, with what the tools need to work on it. */
export interface View {
  mesh: THREE.Mesh;
  edges: THREE.LineSegments;
  groups: FaceGroup[];
  /** At-rest face group centers matching `groups` indices. */
  restCenters: V3[];
  edgeInfo: EdgeInfo;
  /** The build whose colors it is painted in: the document's own mesh's, or the one a derived view was made or last repainted for. */
  build: string;
  /** Its feature lines as the server found them. */
  chains: Lines;
  /** How each of its bodies looks, where any has a look (an exact build's solids: see-through, a finish). */
  looks?: Array<Look | null>;
  /** GPU rigid-body transform table for zero-copy Explode, Play, Move, and Print bed poses. */
  xform: BodyXform;
}

/** Which chain each drawn feature-line segment belongs to, and chain i as an edge to measure (measure.ts featureLines). */
interface EdgeInfo {
  segmentEdge: Int32Array;
  edge: (i: number) => Edge;
}

export interface ViewportHandle {
  /** Drop the current measurement picks. */
  clearMeasure: () => void;
  /** The view the user sees the part in, their strokes numbered, as a data URL for an agent; null with no part shown. */
  capture: () => Promise<Frame | null>;
  /** Fetch the assembly pulled apart, ready to be moved; its map, or null when the program has no explode parameter. */
  loadExplode: () => Promise<ExplodeMap | null>;
  /** Frame the whole part in the visible canvas, keeping the direction it is seen from. */
  fit: () => void;
  /** Look from a standard direction, framed. */
  setView: (view: StandardView) => void;
  /** The model alone, as the camera sees it: no selection or measurement, at twice the canvas resolution. */
  screenshot: () => Promise<Blob | null>;
  /** A short clip of the model turning once, looked down on from the Isometric view's height whatever the camera's, pulled apart and back when it `explodes` (an assembly), playing its motion when it `moves`, the motion first when it does both; null where the browser cannot record a canvas. */
  recordOrbit: (what: { moves: boolean; explodes: boolean }) => Promise<Blob | null>;
  /** Show the assembly at this explode value, instantly: the document's own mesh at rest, the pulled-apart one moved back otherwise. */
  setExplode: (value: number) => void;
  /** Fetch where an exact build's motions move its pieces (its build keeps it: `motions`), and the view the page moves them in; its motions, null where the server says it has none to play. */
  loadMotions: () => Promise<MotionRange[] | null>;
  /** Pose an exact build with these of its motions at these values, by name, the others where they are. */
  showMotions: (values: Record<string, number>) => void;
  /** The values an exact build's motions are at, by name; null for the part at rest. */
  motionValues: () => Record<string, number> | null;
  /** Put a posed part back at rest, as the explode slider has it: Play's Stop. The moves are kept. */
  showRest: () => void;
  /** Pose the part again as it was before it went to rest (`LeftPose`); false where the part on screen is no longer the one posed so, or the pose did not come. */
  putBack: (left: LeftPose) => Promise<boolean>;
  /** Cut the part open on the section plane, or put it back together. */
  setSection: (on: boolean) => void;
  /** Move the section plane: which axis it is normal to and where along it. */
  setSectionPlane: (plane: SectionPlane) => void;
  /** The current plane, and the part's extent along each axis, for the slider. */
  sectionState: () => { on: boolean; plane: SectionPlane; bounds: { min: V3; max: V3 } | null };
  /** Where the camera is now: a new drawing's eye. */
  eye: () => Eye;
  /** Glide the camera to look from an eye, a drawing's: the view it was drawn in. */
  lookFrom: (eye: Eye) => void;
  /** Turn the view to a place on the part and ring it, its name beside the ring, until a click, Escape or another build; null takes the ring away. */
  showSpot: (spot: Spot | null) => void;
  /** Glide the camera to the named part and ring its center on the active mesh. */
  focusPart: (ref: PartRef) => void;
  /** Toggle the `printed()` build-plate layout pose instantaneously using cached rigid transforms. */
  setPrintBed: (on: boolean) => Promise<boolean>;
  /** Toggle the signed-distance Fit Map overlay lens against bought hardware; returns stats when loaded. */
  setFitMap: (on: boolean) => Promise<FitMapStats | null>;
  /** Switch between perspective and orthographic camera projection. */
  setOrtho: (ortho: boolean) => void;
  /** Subscribe to live camera quaternion updates for the ViewCube without React re-renders. */
  onOrientation: (cb: ((quat: [number, number, number, number]) => void) | null) => void;
  /** Call back with each frame drawn, for what the page lays over the part (Handles.tsx, tabs/AtWork.tsx): handed where a point of one of the part's solids is on the canvas, in pixels, as that solid is posed. Returns what stops it. */
  onFrame: (cb: (place: Place) => void) => () => void;
  /** Mount MuJoCo `Try it` physics scene (world-fixed floor, props, collision hulls), once it is made: settled when it is drawn, and never where `signal` stops it. One that is only `weighed` anew keeps its place and the view. */
  mountPhysics: (
    scene: CompiledPhysicsScene,
    penetrations: readonly InitialPenetration[],
    showCollisions: boolean,
    weighed: boolean,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Stream a 60 fps MuJoCo snapshot into GPU body transforms and props: `drawn` is called in the frame that shows it, unless another has taken its place by then. */
  applyPhysics: (snapshot: PhysicsSnapshot, drawn: () => void) => void;
  /** Toggle visibility of MuJoCo collision shapes / CoACD convex hulls overlay. */
  setPhysicsCollisions: (visible: boolean) => void;
  /** Refresh collision-overlay red penetration highlighting for the active pose. */
  setPhysicsPenetrations: (penetrations: readonly InitialPenetration[]) => void;
  /** What lies over the stage's top and its foot, px: the physics scene is framed between them, and again if the view is as it was framed. */
  cover: (top: number, foot: number) => void;
  /** Put a coin beside the part in the physics scene, for its size, or take it away. */
  physicsCoin: (on: boolean) => void;
  /** Exit MuJoCo physics mode and restore normal CAD pose/grid behavior. */
  disposePhysics: () => void;
  /** Sync or clear the interactive 3D FEA stress mesh, ghosted peers, and clamp outlines. */
  setSimRender: (input: SimRenderInput | null) => void;
  /** Raycast against the undeformed main mesh while Stress test mode is active. */
  pickSurface: (clientX: number, clientY: number, bodyFilter?: number) => SurfaceHit | null;
}

export type StandardView = "iso" | "front" | "back" | "left" | "right" | "top" | "bottom";

export const STANDARD: Record<StandardView, [number, number, number]> = {
  iso: [0.6, -0.75, 0.55],
  front: [0, -1, 0],
  back: [0, 1, 0],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, -0.001, 1],
  bottom: [0, -0.001, -1],
};

/** Draw mode's pen, and what the viewport hands back of what it lays. */
export interface DrawTool {
  pen: Pen;
  /** A stroke laid, where the program has the part: all but its id. */
  onInk: (stroke: Omit<Stroke, "id">) => void;
  /** The strokes and labels the eraser crossed, by id. */
  onErase: (ids: string[]) => void;
  /** A label's point, where the program has the part at rest, where it is on the canvas, in pixels, and the assembly's pieces under it and the motions' values the part was posed at. */
  onLabel: (at: V3, screen: { x: number; y: number }, of: { pieces?: Label["pieces"]; motions?: Label["motions"] }) => void;
}

export type ViewMode = "select" | "measure" | "draw";

/** The part with its hardware drawn, while the switch is on. */
export type HardwareState = "loading" | "not drawn" | null;

/** What a part's going back to rest left (Viewport `onPosed`), which Undo poses it at again (`putBack`). */
export interface LeftPose {
  values: Record<string, number>;
  motion: string | null;
}

/** How a recolor moved each color: "#rrggbb" before to after, undefined for bare material. */
export type Recolor = Map<string | undefined, string | undefined>;

/** What ink is laid on, and how points/centers map back to where the program has the part at rest. */
export interface LaidOn {
  view: View;
  names?: string[];
  rest: (body: number) => readonly number[];
  restCenter: (face: FaceGroup) => V3;
  motions?: Record<string, number>;
}

/** What a press in Draw mode takes its depth from: a point on the part or on a stroke. */
export interface Depth {
  at: THREE.Vector3;
  normal?: THREE.Vector3;
  rest: readonly number[];
  body?: number;
  pieces?: string[];
}

export interface State {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  orthoCamera?: THREE.OrthographicCamera;
  ortho?: boolean;
  onOrientation?: ((quat: [number, number, number, number]) => void) | null;
  onFrame: Set<(place: Place) => void>;
  controls: OrbitControls;
  shown: View | null;
  marks: THREE.Group;
  hover: THREE.Object3D | null;
  picks: Pick[];
  span: [V3, V3] | null;
  labelText: string;
  drag: AbortController | null;
  inked: number;
  section: { on: boolean; plane: SectionPlane; clip: THREE.Plane };
  views: Set<View>;
  main: View | null;
  hardware: boolean;
  withHardware: View | null;
  /** Extended mounting surface replacing a fixed desk/table/shelf cutaway in Editor hardware/explode/fit-map views. */
  editorHost: { host: MountedHost; solids: ReadonlySet<number>; visual: HostVisual; replaces: boolean; replacesFit: boolean } | null;
  fitMapOn: boolean;
  fitMap: { view: View; stats: FitMapStats } | null;
  bedPose: boolean;
  printedPose: Array<number[] | null> | null;
  build: string | null;
  explode: { map: ExplodeMap; value: number; of: number } | null;
  poses: { motions: Array<MotionRange & { moments: Moments }>; of: number } | null;
  derived: number;
  values: Record<string, number> | null;
  clip: { values: Record<string, number> | null } | null;
  motion: string | null;
  recolor: { from: string; colors: Recolor } | null;
  framed: string | null;
  /** What the view was fitted to, and where it stood then: by the corners of `box` where it has one, by its sphere otherwise. */
  fitted: { sphere: THREE.Sphere; halfH: number; box?: THREE.Box3; hardware?: boolean; dir: [number, number, number]; at: THREE.Vector3; target: THREE.Vector3 } | null;
  /** How much of the stage's top and foot something lies over, px, which a box that is framed keeps clear of. */
  covered: [top: number, foot: number];
  grid: THREE.Mesh;
  finishes: boolean;
  display?: PartDisplay | null;
  room: THREE.Texture | null;
  lamps: Array<{ light: THREE.Light; intensity: number }>;
  redraw: () => void;
  onStage: StageScene | null;
  ink: InkLayer;
  anchor: THREE.Vector3 | null;
  depthRing: THREE.Group;
  /** The ring on a spot asked to be shown (`showSpot`), its name in `userData.name`. */
  spotRing: THREE.Group;
  flight: { from: { at: THREE.Vector3; target: THREE.Vector3 }; to: { at: THREE.Vector3; target: THREE.Vector3 }; start: number; ms: number; /** The distance an orthographic view is at its own size from: it closes in with the camera, which such a view does not see. */ whole?: number } | null;
  physics: PhysicsVisualState | null;
  /** How far what holds others has gone to glass (inside.ts). */
  inside: Inside;
  sim: SimVisualState | null;
  /** True while Stress test tab is active (both pre-solve setup and post-solve heatmap). */
  simActive: boolean;
}

/** The tools' colors, drawn as they are: never tone-mapped with the part (`toneMapped: false`). */
export const HOVER = 0xf59e0b;
export const PICKED = 0x38bdf8;
export const LASSO_PX = 3;
export const LINE_PICK_PX = 6;
export const EDGES_TRIED = 4;
export const SNAP_PX = 8;
export const CLICK_SLOP_PX = 4;
export const YOUNG_STROKE_PX = 48;
export const NEAR_INK_PX = 10;
export const LIFT_PX = 1.5;
export const ERASER_PX = 8;
export const RING_PX = 10;
export const SPOT_PX = 22;
export const FLIGHT_MS = 700;
export const INK_HANDOVER_MS = 250;
export const CAMERA_FOV = 32;
export const LAMPS_UNDER_FINISHES = 0.5;
export const GLIDE_REST = 1e-6;
export const GRID_CELL = 10;
export const GRID_MIN = 400;
export const CLIP_FPS = 30;
export const CLIP_SECONDS = 6;
export const CLIP_LOOK_DOWN = Math.atan2(STANDARD.iso[2], Math.hypot(STANDARD.iso[0], STANDARD.iso[1]));

/** Active camera for rendering, raycasting, and overlay projection (perspective or orthographic). */
export const activeCamera = (s: State): THREE.PerspectiveCamera | THREE.OrthographicCamera => (s.ortho && s.orthoCamera ? s.orthoCamera : s.camera);

/** World units per CSS pixel at `point` for either perspective or orthographic cameras. */
export function worldPerPixel(s: State, point: THREE.Vector3, height: number): number {
  const cam = activeCamera(s);
  const h = Math.max(1, height);
  if (cam.type === "OrthographicCamera") {
    const o = cam as THREE.OrthographicCamera;
    return (o.top - o.bottom) / (Math.max(0.001, o.zoom) * h);
  }
  const p = cam as THREE.PerspectiveCamera;
  return (2 * point.distanceTo(p.position) * Math.tan((p.fov * Math.PI) / 360)) / h;
}

/** What is drawn: a staged scene in the part's place, or the part's. */
export const drawn = (s: State): THREE.Scene => s.onStage?.scene ?? s.scene;

/** What Explode and Play start over on (onEpoch): the build on screen, and whether its hardware is drawn. */
export const epochOf = (build: string | null, hardware: boolean) => (build && hardware ? `${build} hardware` : build);

/** Aim a viewport's clipping plane (`State.section.clip`). */
export function aimSectionPlane(clip: THREE.Plane, plane: SectionPlane): THREE.Plane {
  const { normal, constant } = sectionClip(plane);
  clip.normal.set(...normal);
  clip.constant = constant;
  return clip;
}

/** A color token from the stylesheet, so the scene follows the chosen direction. */
export function token(name: string, fallback: string): THREE.Color {
  const v = typeof document === "undefined" ? "" : getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return new Color(v || fallback);
}

/** A ring drawn over the part: Draw mode's depth ring, which shows where a stroke begun under the pointer will land, in white; a spot's, in its color. */
export function ringObject(color = 0xffffff): THREE.Group {
  const g = new Group();
  const flat = (geometry: THREE.BufferGeometry, color: number, opacity: number, order: number) => {
    const m = new Mesh(geometry, new MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, side: DoubleSide, toneMapped: false }));
    m.renderOrder = order;
    return m;
  };
  const halo = flat(new RingGeometry(0.6, 1.18, 40), 0x000000, 0.45, 14);
  const ring = flat(new RingGeometry(0.72, 1, 40), color, 0.95, 15);
  const dot = flat(new CircleGeometry(0.22, 20), color, 0.95, 15);
  g.add(halo, ring, dot);
  g.userData.inked = ring;
  g.visible = false;
  return g;
}

/** A drawing's label pill rendered over the canvas. */
export function labelPill(l: ShownLabel, key: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "pointer-events-none absolute left-0 top-0";
  el.dataset.key = key;
  el.dataset.label = l.id;
  const dot = document.createElement("span");
  dot.className = "absolute size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full ring-1 ring-black/60";
  dot.style.background = l.color;
  const pill = document.createElement("span");
  pill.className = "absolute bottom-[5px] left-[5px] flex max-w-[260px] items-center gap-1 rounded-full px-2 py-0.5 font-semibold text-meta shadow-md shadow-black/40";
  Object.assign(pill.style, { background: l.color, color: onInk(l.color) });
  if (l.by === "agent") {
    const badge = document.createElement("span");
    badge.textContent = "✦";
    badge.title = "A model's";
    badge.className = "opacity-70";
    pill.append(badge);
  }
  const words = document.createElement("span");
  words.className = "truncate";
  words.textContent = l.text;
  pill.append(words);
  el.append(dot, pill);
  return el;
}

/** The pointer cursor in Draw mode. */
export function cursorOf(pen: Pen): string {
  if (pen.tool === "label") return "text";
  const eraser = pen.tool === "eraser";
  const r = eraser ? ERASER_PX : Math.max(2, Math.min(12, pen.width / 2));
  const c = Math.ceil(r + 4);
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${c * 2}' height='${c * 2}'><circle cx='${c}' cy='${c}' r='${r + 1.5}' fill='none' stroke='black' stroke-opacity='0.55' stroke-width='1.5'/><circle cx='${c}' cy='${c}' r='${r}' fill='${eraser ? "none" : pen.color}' stroke='white' stroke-width='1.2'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${c} ${c}, crosshair`;
}
