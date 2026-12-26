import * as THREE from "three";
import { colorLight } from "../../../cad/mesh/triangles";
import { IDENTITY } from "../../../cad/moves";
import type { SectionPlane } from "../../../cad/section";
import { valueAt, within } from "../../../cad/study/reading";
import type { DeclaredStudy, Studies } from "../../../cad/study/types";
import type { PartEntry } from "../../../cad/shared";
import type { V3 } from "../measure";
import type { BuildMesh } from "../mesh";
import { Gathered } from "../gathered";
import type { Stage } from "../onStage";
import { token } from "../viewportState";
import type { Work } from "../spread";
import { bestCut, boxesOf, type CutSolid, cutSolid, type Drawn, drawnOn, middlesOf, type Solids } from "./cut";
import { alongOf, fillLevel, filling, type Row } from "./filling";
import type { Point } from "./outline";
import { INPUT_COLOR, pieceOfSolid, piecesOf, type StudyPiece } from "./pieces";
import { type Coming, posed } from "./posed";
import { type Drawing, seenAt, widest } from "./seen";

/**
 * The part cut open as a drawing of it shows its section: looked at square
 * to the cut and without perspective, the cut faces flat in their piece's
 * color and hatched, each piece at an angle of its own, what is behind the
 * cut softer the deeper it lies, and every edge inked. The pieces the study
 * is about are in color, the rest each in a light gray of its own.
 *
 * It opens as the part stood in the editor, in its own colors and seen from
 * where it was seen: the part moves into the state the study is of, where that
 * is not at rest, the half in front slides off toward the eye and goes, the
 * pieces take the study's colors, and the view turns to face the cut, which
 * says what is cut and from where.
 *
 * It answers the study's input: a piece's cut face turns red as a value of it
 * passes its limit, what the program says it fills stands as high as it
 * would, and a push has an arrow, which the page draws over it.
 *
 * All of it is a few meshes, whatever number of pieces the part has: each
 * point says whose it is (`piece`), so lighting one up or reddening it sets a
 * number and builds nothing.
 */

/** The pieces the study says nothing of, one after the other: near enough to be one family, apart enough to see where one ends. */
const GRAYS = ["#c6c2b8", "#a9b0b8", "#d8d4ca", "#979ea7", "#b6bbc0", "#cbc4b6"];

/** Which way each piece is hatched, degrees, as a drawing tells two cut pieces that touch apart. */
const HATCHED = [45, 135, 30, 150, 60, 120];

/** How long it takes to open, ms, before that to move into the state it is studied in, and a piece to light up. */
const OPEN_MS = 1700;
const COME_MS = 1100;
const LIT_MS = 140;

/** What happens as it opens, each from and to a part of that time: the half in front slides off, and is gone; the study's colors come. */
const OPENS = { slides: [0.08, 0.72], goes: [0.3, 0.66], colors: [0.4, 0.85] } as const;

/** How far the half in front slides, of the part's size. */
const OFF = 0.55;

/** How many pieces can redden: as many as have a color of their own, and some. */
const PIECES = 24;

/** Whose a point is that is no piece's, as the half in front is while it goes. */
const NOBODY = 999;

/** What a line of ink is wide, px: a cut's outline, and an edge behind it, on a part drawn `full` px across. One drawn smaller has thinner lines, down to `least` of that, or they would fill its walls. */
const INK = { cut: 1.9, edge: 1.05, full: 420, least: 0.5 };

const smooth = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const during = (t: number, [from, to]: readonly [number, number]) => smooth(Math.min(1, Math.max(0, (t - from) / (to - from))));

/** What lights and moves every point alike, whichever mesh it is in. While the part moves into its state (`COMES`), each solid has a row of `uMoves`, its move back from there. */
const SHARED = `
  attribute float piece;
  uniform float uLit;
  uniform float uLight;
  uniform float uPast[${PIECES}];
  uniform vec3 uOff;
  varying float vDim;
  varying float vLit;
  varying float vPast;
  #ifdef COMES
    attribute float solid;
    uniform sampler2D uMoves;
    vec4 across(int i) { return texelFetch(uMoves, ivec2(i, int(solid + 0.5)), 0); }
    vec3 turned(vec3 v) { return vec3(dot(across(0).xyz, v), dot(across(1).xyz, v), dot(across(2).xyz, v)); }
    vec3 come(vec3 at) { return turned(at) + vec3(across(0).w, across(1).w, across(2).w); }
  #else
    vec3 turned(vec3 v) { return v; }
    vec3 come(vec3 at) { return at; }
  #endif
  vec3 placed(vec3 at) {
    float mine = 1.0 - step(0.5, abs(piece - uLit));
    vLit = mine * uLight;
    vDim = (1.0 - mine) * uLight;
    int of = int(piece + 0.5);
    vPast = of < ${PIECES} ? uPast[of] : 0.0;
    return come(at) + uOff;
  }
`;

/** A piece in the study's color or its own, its cut face red where a value of it is past its limit; one not pointed at goes back while another is, and the one that is comes up. */
const LIT = `
  uniform vec3 uBehind;
  uniform vec3 uDanger;
  uniform float uStudied;
  varying float vDim;
  varying float vLit;
  varying float vPast;
  vec3 colored(vec3 own, vec3 study) { return mix(own, study, uStudied); }
  vec3 reddened(vec3 c) { return mix(c, uDanger, vPast * uStudied); }
  vec3 lit(vec3 c) { return mix(mix(c, uBehind, 0.62 * vDim), vec3(1.0), 0.16 * vLit); }
`;

/** `uGoes` is the half in front, of which only what is before the plane is drawn; the other meshes have nothing there. */
const SURFACE = {
  vertex: `
    ${SHARED}
    attribute vec3 color;
    attribute vec3 own;
    uniform vec3 uToward;
    uniform float uAt;
    uniform float uDeep;
    varying vec3 vColor;
    varying vec3 vOwn;
    varying vec3 vNormal;
    varying float vBehind;
    void main() {
      vec3 at = placed(position);
      vColor = color;
      vOwn = own;
      vNormal = normalMatrix * turned(normal);
      vBehind = (uAt - dot(uToward, position)) / uDeep;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(at, 1.0);
    }
  `,
  fragment: `
    ${LIT}
    uniform float uAlpha;
    uniform float uGoes;
    varying vec3 vColor;
    varying vec3 vOwn;
    varying vec3 vNormal;
    varying float vBehind;
    void main() {
      if (uGoes > 0.5 && vBehind > 0.0) discard;
      vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
      float facing = max(n.z, 0.0);
      float key = max(dot(n, normalize(vec3(-0.45, 0.75, 0.5))), 0.0);
      vec3 c = colored(vOwn, vColor);
      c = mix(c, vec3(dot(c, vec3(0.21, 0.72, 0.07))), 0.35 * uStudied);
      c *= mix(0.22 + 0.4 * facing + 0.42 * key, 0.26 + 0.3 * facing + 0.2 * key, uStudied);
      c = mix(c, uBehind, 0.4 * clamp(vBehind, 0.0, 1.0) * uStudied);
      gl_FragColor = vec4(lit(c), uAlpha);
      #include <colorspace_fragment>
    }
  `,
};

/** What fills a piece, as high as it stands now, its surface a bright line. */
const FILL = {
  vertex: `
    attribute float along;
    varying float vAlong;
    void main() {
      vAlong = along;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragment: `
    uniform vec3 uColor;
    uniform float uLevel;
    uniform float uPx;
    uniform float uStudied;
    varying float vAlong;
    void main() {
      float under = (uLevel - vAlong) / max(fwidth(vAlong), 1e-6);
      if (under < 0.0) discard;
      float surface = 1.0 - smoothstep(1.6 * uPx, 2.6 * uPx, under);
      gl_FragColor = vec4(mix(uColor, vec3(1.0), 0.7 * surface), mix(0.55, 1.0, surface) * uStudied);
      #include <colorspace_fragment>
    }
  `,
};

/** The hatching keeps its distance on the screen as the view comes nearer: each time it has doubled, a line comes in between two. `11` is how near two are at the least, px. */
const CUT = {
  vertex: `
    ${SHARED}
    attribute vec3 color;
    attribute vec3 own;
    attribute vec3 hatch;
    varying vec3 vColor;
    varying vec3 vOwn;
    varying float vAcross;
    void main() {
      vColor = color;
      vOwn = own;
      vAcross = hatch.x * cos(hatch.z) + hatch.y * sin(hatch.z);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(placed(position), 1.0);
    }
  `,
  fragment: `
    ${LIT}
    uniform float uUnit;
    uniform float uPx;
    varying vec3 vColor;
    varying vec3 vOwn;
    varying float vAcross;
    float line(float every, float px) {
      float off = abs(fract(vAcross / every) - 0.5) * every / px;
      return 1.0 - smoothstep(0.62 * uPx - 0.5, 0.62 * uPx + 0.5, off);
    }
    void main() {
      float px = max(length(vec2(dFdx(vAcross), dFdy(vAcross))), 1e-6);
      float steps = log2(px * 11.0 * uPx / uUnit);
      float every = uUnit * exp2(floor(steps));
      float ink = max(line(2.0 * every, px), line(every, px) * (1.0 - smoothstep(0.0, 0.3, fract(steps))));
      gl_FragColor = vec4(lit(reddened(colored(vOwn, vColor)) * mix(1.0, 0.5, ink)), 1.0);
      #include <colorspace_fragment>
    }
  `,
};

/** Ink of a width in pixels: each line two triangles as wide as asked, held a hair off the surface it lies on. */
const LINES = {
  vertex: `
    ${SHARED}
    attribute vec3 other;
    attribute vec2 side;
    uniform vec2 uSize;
    uniform float uPx;
    uniform float uThin;
    uniform float uLift;
    void main() {
      vec4 a = modelViewMatrix * vec4(placed(position), 1.0);
      vec4 b = modelViewMatrix * vec4(come(other) + uOff, 1.0);
      a.z += uLift;
      b.z += uLift;
      vec4 at = projectionMatrix * a;
      vec4 to = projectionMatrix * b;
      vec2 along = (to.xy / to.w - at.xy / at.w) * uSize;
      along = length(along) > 1e-5 ? normalize(along) : vec2(1.0, 0.0);
      vec2 across = vec2(-along.y, along.x) * side.x;
      at.xy += (across - along) * 0.5 * side.y * uThin * uPx / uSize * at.w;
      gl_Position = at;
    }
  `,
  fragment: `
    ${LIT}
    uniform vec3 uInk;
    uniform float uAlpha;
    void main() {
      gl_FragColor = vec4(mix(uInk, uBehind, 0.5 * vDim), uAlpha);
      #include <colorspace_fragment>
    }
  `,
};

/** A piece's name on the stage, and the places the line to it can end: a tube cut down its middle has two walls. */
export interface Anchor {
  piece: StudyPiece;
  at: V3[];
}

type Spot = { x: number; y: number };

/** Where things are on the stage as a frame is drawn, px, for what lies over it. */
export interface Placed {
  anchors: Array<{ key: string; at: Spot[] }>;
  /** Where what the input fills has its surface, or the push its point; not there where the study draws neither. */
  input: Spot[];
  /** The way a push goes on the stage, one long where it lies along it. */
  way: Spot | null;
  /** The cut's faces, each with the piece it is of, by its key: what a line to a name should not lie across. Empty while the view is off the cut. */
  faces: Array<{ key: string | null; loop: Spot[] }>;
  /** What the part takes up. */
  box: { left: number; right: number; top: number; bottom: number };
}

const linear = (hex: string): V3 => new THREE.Color(hex).toArray() as V3;

type Uniforms = Record<string, { value: unknown }>;

export class CutScene {
  readonly scene = new THREE.Scene();
  readonly box = new THREE.Box3();
  readonly from: V3;
  readonly plane: SectionPlane;
  readonly pieces: StudyPiece[];
  /** The pieces that are seen, each with where. */
  readonly anchors: Anchor[] = [];
  /** The one place a piece's name stands on instead, where the value it says is at one. */
  private spots: ReadonlyMap<string, V3> = new Map();
  /** Told where things are, ahead of each frame. */
  onFrame: ((placed: Placed) => void) | undefined;
  /** Told of the piece pointed at, by its place in `pieces`; null as the pointer leaves it. */
  onOver: ((piece: StudyPiece | null) => void) | undefined;
  onClick: ((piece: StudyPiece) => void) | undefined;
  /** Told once the person has turned the view off the cut. */
  onTurned: (() => void) | undefined;
  private stage: Stage | null = null;
  private readonly study: DeclaredStudy;
  private readonly on: Drawn;
  private readonly shared: Uniforms & { uLit: { value: number }; uLight: { value: number }; uStudied: { value: number }; uThin: { value: number }; uPast: { value: number[] } };
  /** The stage's own half size, device px, which ink is as wide on whatever it is. */
  private readonly half = new THREE.Vector2(1, 1);
  /** The outlines of the cut faces, which a part that is still whole has not. */
  private outlines: THREE.Mesh | undefined;
  private ground: THREE.LineBasicMaterial | undefined;
  private readonly made: Array<{ dispose(): void }> = [];
  private readonly met: THREE.Mesh[] = [];
  private corners: V3[] = [];
  private readonly faces: Array<{ key: string | null; loop: V3[] }> = [];
  /** What the input fills, by rows on the plane, and how high it stands now. */
  private sheet: { rows: Row[]; at(row: Row, x: number): V3; level: { value: number }; sign: 1 | -1 } | null = null;
  private x: number;
  /** The half in front while it goes. */
  private front: { meshes: THREE.Mesh[]; off: THREE.Vector3; far: number; alphas: Array<{ value: unknown }>; all: number[] } | null = null;
  private opens: { start: number | null } | null = null;
  /** How the part comes into its state as it opens, and the moves its shaders read. */
  private comes: { back: Coming; table: THREE.DataTexture } | null = null;
  private light: { from: number; to: number; start: number | null } | null = null;
  /** It is still to open. */
  private opening: boolean;

  /** The part cut as `study` is about it, in the state that is of, whole at first where it is `opening`. */
  static *of(built: BuildMesh, study: DeclaredStudy, { parts, motions }: Pick<Studies, "parts" | "motions">, opening: boolean): Work<CutScene> {
    const { mesh, coming } = yield* posed(built, study, motions);
    let scene: CutScene | null = null;
    let done = false;
    try {
      const solids = solidsOf(mesh);
      const boxes = boxesOf(solids);
      yield;
      scene = new CutScene(study, boxes, opening);
      if (opening && coming) scene.come(coming, solids.runs.length);
      yield* scene.cut(mesh, solids, boxes, parts);
      if (mesh !== built) {
        if (scene.front) scene.made.push(mesh.geometry);
        else mesh.geometry.dispose();
      }
      done = true;
      return scene;
    } finally {
      if (!done) {
        scene?.dispose();
        if (mesh !== built) mesh.geometry.dispose();
      }
    }
  }

  private constructor(study: DeclaredStudy, boxes: readonly number[][], opening: boolean) {
    this.study = study;
    this.x = study.input.start;
    this.opening = opening;
    this.pieces = piecesOf(study);
    this.shared = {
      uLit: { value: -1 },
      uLight: { value: 0 },
      uStudied: { value: opening ? 0 : 1 },
      uThin: { value: 1 },
      uPast: { value: Array.from({ length: PIECES }, () => 0) },
      uBehind: { value: token("--viewport", "#15171b") },
      uDanger: { value: token("--danger", "#ff6b6b") },
    };
    this.plane = bestCut(study, boxes);
    this.on = drawnOn(this.plane);
    this.from = this.plane.axis === "z" ? [0, -0.001, 1] : this.on.toward;
  }

  private *cut(mesh: BuildMesh, solids: Solids, boxes: readonly number[][], parts: readonly PartEntry[]): Work<void> {
    const { on } = this;
    const named = pieceOfSolid(this.pieces);
    // The pieces after those the study names are the part's others, one to a part.
    const other = new Map<number, number>();
    parts.filter((p) => p.bodies.some((b) => !named.has(b))).forEach((p, i) => p.bodies.forEach((b) => !named.has(b) && other.set(b, i)));
    const whose = (solid: number) => named.get(solid) ?? this.pieces.length + (other.get(solid) ?? other.size);
    const colorOf = (piece: number) => linear(this.pieces[piece]?.color ?? GRAYS[(piece - this.pieces.length) % GRAYS.length]!);
    const owns = (mesh.geometry.userData.baseColors as Float32Array | null | undefined) ?? null;
    const ownOf = (solid: number): V3 => {
      const v = solids.runs[solid]?.[0] && solids.index[solids.runs[solid]![0]!.start]!;
      return owns && v !== undefined ? [owns[3 * v]!, owns[3 * v + 1]!, owns[3 * v + 2]!] : colorLight(null);
    };

    const real = boxes.filter((b) => b[0]! <= b[3]!);
    const all = new THREE.Box3();
    for (const b of real) all.union(new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5])));
    const size = all.getSize(new THREE.Vector3()).length() || 1;

    const comes: Record<string, number> = this.comes ? { solid: 1 } : {};
    const surface = { position: 3, normal: 3, color: 3, own: 3, piece: 1, ...comes };
    const [kept, ghost] = [new Gathered(surface), new Gathered(surface)];
    const cut = new Gathered({ position: 3, color: 3, own: 3, piece: 1, hatch: 3, ...comes });
    const lined = { position: 3, other: 3, side: 2, piece: 1, ...comes };
    const [ink, cutInk, frontInk] = [new Gathered(lined), new Gathered(lined), new Gathered(lined)];

    /** Whose move the points of `into` take while the part comes into its state. */
    const moves = (into: Gathered, solid: number, times: number) => this.comes && into.add("solid", [solid], times);

    const plane = on.behind(0, 0, 0);
    /** A place on the cut, `lift` mm toward the eye. */
    const world = ([u, v]: readonly [number, number], lift = 0): V3 => [0, 1, 2].map((c) => on.right[c]! * u + on.up[c]! * v + on.toward[c]! * (plane + lift)) as V3;
    const lineIn = (into: Gathered) => (a: V3, b: V3, width: number, solid: number) => {
      into.add("piece", [into === frontInk ? NOBODY : whose(solid)], 6);
      moves(into, solid, 6);
      // Each end twice, a side each: two triangles, a-, a+, b+ and a-, b+, b-. The far end sees the line come from the other way, so its sides are the other way round.
      for (const [at, to, side] of [[a, b, -1], [a, b, 1], [b, a, -1], [a, b, -1], [b, a, -1], [b, a, 1]] as const) {
        into.add("position", at);
        into.add("other", to);
        into.add("side", [side, width]);
      }
    };
    const cutLine = lineIn(cutInk);

    const cuts: CutSolid[] = [];
    for (const s of solids.runs.keys()) cuts.push(yield* cutSolid(solids, s, on));
    // A piece all of which went is drawn as a ghost over the cut; of one that is still there in part, what went is gone.
    const stays = this.pieces.map((_, i) => cuts.some((c, s) => c.stayed && named.get(s) === i));
    const ghostly = (s: number) => !cuts[s]!.stayed && named.has(s) && !stays[named.get(s)!];
    const wide = boxes.map((b) => Math.max(0, b[3]! - b[0]!) + Math.max(0, b[4]! - b[1]!) + Math.max(0, b[5]! - b[2]!));
    // Where two pieces fill one place (a screw cut into the plastic it bites in), the smaller shows, as it does in a drawing.
    const above = new Map([...wide.keys()].sort((a, b) => wide[b]! - wide[a]!).map((s, rank) => [s, rank * Math.min(2e-4, 0.01 / wide.length) * size]));
    const [under, over]: [Drawing[], Drawing[]] = [[], []];
    for (const [s, { points, normals, faces, stayed }] of cuts.entries()) {
      yield;
      const [piece, color, own] = [whose(s), colorOf(whose(s)), ownOf(s)];
      const into = stayed ? kept : ghostly(s) ? ghost : null;
      if (!into) continue;
      let [at, facing] = [points, normals];
      if (!stayed) [at, facing] = wholeOf(solids, s);
      into.add("position", at);
      into.add("normal", facing);
      into.add("color", color, at.length / 3);
      into.add("own", own, at.length / 3);
      into.add("piece", [piece], at.length / 3);
      moves(into, s, at.length / 3);
      (stayed ? under : over).push({ of: s, points: at });
      const lift = above.get(s)!;
      const turned = (HATCHED[piece % HATCHED.length]! * Math.PI) / 180;
      for (const { outline, holes, triangles } of faces) {
        const on2d = [...outline, ...holes.flat()];
        const drawn: number[] = [];
        for (const t of triangles)
          for (const i of t) {
            drawn.push(...world(on2d[i]!, lift));
            cut.add("hatch", [...on2d[i]!, turned]);
          }
        cut.add("position", drawn);
        cut.add("color", color, 3 * triangles.length);
        cut.add("own", own, 3 * triangles.length);
        cut.add("piece", [piece], 3 * triangles.length);
        moves(cut, s, 3 * triangles.length);
        under.push({ of: s, points: drawn });
        this.faces.push({ key: this.pieces[piece]?.key ?? null, loop: few(outline).map((p) => world(p)) });
        for (const loop of [outline, ...holes]) loop.forEach((p, i) => cutLine(world(p, lift), world(loop[(i + 1) % loop.length]!, lift), INK.cut, s));
      }
    }
    const went = cuts.some((c) => c.went);
    yield* this.edges(mesh, solids, { kept: (s) => cuts[s]!.stayed, whole: ghostly, front: this.opening && went ? (s) => cuts[s]!.went : () => false }, lineIn(ink), lineIn(frontInk));

    yield;
    const px = Math.min(devicePixelRatio, 2);
    const paint = (shader: { vertex: string; fragment: string }, uniforms: Record<string, unknown>, more: THREE.ShaderMaterialParameters = {}) => {
      const own = Object.fromEntries(Object.entries({ uOff: new THREE.Vector3(), uAlpha: 1, uGoes: 0, uPx: px, ...uniforms }).map(([k, value]) => [k, { value }]));
      const m = new THREE.ShaderMaterial({ vertexShader: shader.vertex, fragmentShader: shader.fragment, uniforms: { ...own, ...this.shared }, ...(this.comes ? { defines: { COMES: 1 } } : {}), side: THREE.DoubleSide, toneMapped: false, ...more });
      this.made.push(m);
      return m;
    };
    const depth = Math.max(...cornersOf(all).map((c) => on.behind(...c)), 1);
    const look = { uToward: new THREE.Vector3(...on.toward), uAt: plane, uDeep: depth };
    const lines = { uSize: this.half, uLift: 0.0015 * size, uInk: new THREE.Color("#0a0b0d"), uAlpha: 0.9 };
    const show = (g: THREE.BufferGeometry, material: THREE.ShaderMaterial, order: number) => {
      // The half in front goes past its own points, which the shader alone knows.
      const m = Object.assign(new THREE.Mesh(g, material), { frustumCulled: false, renderOrder: order });
      this.scene.add(m);
      return m;
    };
    const showAll = (from: Gathered, material: THREE.ShaderMaterial, order: number) => {
      if (!from.count) return;
      const g = from.geometry();
      this.made.push(g);
      return show(g, material, order);
    };
    /** See-through as one skin: its nearest surface alone, whatever is folded behind it. */
    const film = (g: THREE.BufferGeometry, uniforms: Record<string, unknown>, order: number) => [
      show(g, paint(SURFACE, uniforms, { colorWrite: false }), order),
      show(g, paint(SURFACE, uniforms, { transparent: true, depthFunc: THREE.LessEqualDepth }), order + 0.1),
    ];
    const surfaces = showAll(kept, paint(SURFACE, look), 0);
    const cutFaces = showAll(cut, paint(CUT, { uUnit: size / 64 }), 1);
    const inked = paint(LINES, lines, { transparent: true });
    showAll(ink, inked, 2);
    this.outlines = showAll(cutInk, inked, 2);
    if (this.outlines) this.outlines.visible = !this.opening;
    if (ghost.count) {
      const g = ghost.geometry();
      this.made.push(g);
      film(g, { ...look, uAlpha: 0.42 }, 3);
    }
    for (const m of [cutFaces, surfaces]) if (m) this.met.push(m);
    if (this.opening && went) {
      // The half in front is the part's own mesh, which the shader shows as far as the plane.
      const g = new THREE.BufferGeometry();
      const { geometry } = mesh;
      const count = geometry.getAttribute("position").count;
      const colors = owns ?? Float32Array.from({ length: 3 * count }, (_, i) => colorLight(null)[i % 3]!);
      const own = new THREE.BufferAttribute(colors, 3);
      for (const [name, a] of Object.entries({ position: geometry.getAttribute("position"), normal: geometry.getAttribute("normal"), color: own, own, piece: new THREE.BufferAttribute(new Float32Array(count).fill(NOBODY), 1), ...(this.comes ? { solid: new THREE.BufferAttribute(Float32Array.from(solidOf(mesh)), 1) } : {}) })) g.setAttribute(name, a);
      g.setIndex(geometry.getIndex());
      this.made.push(g);
      const off = new THREE.Vector3();
      const meshes = film(g, { ...look, uOff: off, uGoes: 1 }, 4);
      const edges = showAll(frontInk, paint(LINES, { ...lines, uOff: off }, { transparent: true }), 5);
      if (edges) meshes.push(edges);
      this.front = { meshes, off, far: OFF * size, alphas: meshes.map((m) => (m.material as THREE.ShaderMaterial).uniforms.uAlpha!), all: meshes.map((m) => (m.material as THREE.ShaderMaterial).uniforms.uAlpha!.value as number) };
    }

    const { fill } = this.study.input;
    const along = fill && alongOf(fill.axis, on);
    const rows = fill && along ? filling(fill.solids.flatMap((s) => cuts[s]?.faces ?? []), fill, on) : [];
    if (fill && along && rows.length > 1) {
      const sign = fill.from === "low" ? 1 : -1;
      const at = (r: Row, x: number): V3 => world(along.across ? [along.way * r.at, x] : [x, along.way * r.at], -1e-3 * size);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(rows.flatMap((r) => [...at(r, r.lo), ...at(r, r.hi)]), 3));
      g.setAttribute("along", new THREE.Float32BufferAttribute(rows.flatMap((r) => [sign * r.at, sign * r.at]), 1));
      g.setIndex(rows.slice(1).flatMap((_, i) => [2 * i, 2 * i + 1, 2 * i + 3, 2 * i, 2 * i + 3, 2 * i + 2]));
      this.made.push(g);
      const material = paint(FILL, { uColor: new THREE.Color(INPUT_COLOR), uLevel: 0 }, { transparent: true, depthWrite: false });
      show(g, material, 1.5);
      this.sheet = { rows, at, level: material.uniforms.uLevel as { value: number }, sign };
      const most = sign * Math.max(...fill.to.filter((v) => v !== null).map((v) => sign * v));
      this.corners = cornersOf(all);
      for (const r of rows.filter((r) => sign * r.at <= sign * most)) for (const x of [r.lo, r.hi]) all.expandByPoint(new THREE.Vector3(...at(r, x)));
    }

    if (!this.corners.length) this.corners = cornersOf(all);

    // A piece the cut misses is named where it is seen, and not at all where it is hidden.
    const cutOf = (i: number) => middlesOf([...named].filter(([, p]) => p === i).flatMap(([s]) => cuts[s]?.faces ?? []));
    const missed = this.pieces.map((_, i) => !cutOf(i).length);
    const seen = missed.includes(true) ? yield* seenAt(under, over, on, new Set([...named].filter(([, p]) => missed[p]).map(([s]) => s))) : new Map<number, { at: V3; wide: number }>();
    this.pieces.forEach((piece, i) => {
      const at = missed[i] ? widest([...named].flatMap(([s, p]) => (p === i && seen.has(s) ? [seen.get(s)!] : []))) : cutOf(i).map((p) => world(p));
      const said = this.study.values.find((v) => v.spot && piece.values.includes(v.key))?.spot;
      if (at.length || said) this.anchors.push({ piece, at: at.length ? at : [said!] });
    });
    this.set(this.x);

    const { push } = this.study.input;
    if (push) all.expandByPoint(new THREE.Vector3(...push.at));
    this.box.copy(all);
    // Room at the sides and over it for the names, and under it for what the tab is run by.
    const side = new THREE.Vector3(...on.right).multiplyScalar(0.1 * size);
    const ends = new THREE.Vector3(...on.up).multiplyScalar(0.05 * size);
    this.box.expandByPoint(all.min.clone().sub(side)).expandByPoint(all.max.clone().add(side)).expandByPoint(all.min.clone().sub(ends)).expandByPoint(all.max.clone().add(ends));
    if (this.plane.axis !== "z") this.floor(all, world, size);
  }

  /** The part's own edges: of the solids that stayed what is behind the cut, of those drawn whole all, and of the half in front what is before it. */
  private *edges(mesh: BuildMesh, { positions: p }: Solids, of: Record<"kept" | "whole" | "front", (solid: number) => boolean>, line: (a: V3, b: V3, width: number, solid: number) => void, front: typeof line): Work<void> {
    const whose = solidOf(mesh);
    const { lines } = mesh.edges;
    const at = (v: number): V3 => [p[3 * v]!, p[3 * v + 1]!, p[3 * v + 2]!];
    /** An edge as far as it is on one side of the plane, its ends that far past it. */
    const part = (a: V3, b: V3, da: number, db: number, solid: number, into: typeof line) => {
      if (da < 1e-4 && db < 1e-4) return;
      if (da < 0) [a, b, da, db] = [b, a, db, da];
      if (db < 0) b = [0, 1, 2].map((c) => a[c]! + ((b[c]! - a[c]!) * da) / (da - db)) as V3;
      into(a, b, INK.edge, solid);
    };
    for (let i = 0; i < lines.length; i += 2) {
      if (i % 2048 === 0) yield;
      const solid = whose[lines[i]!]!;
      const [a, b] = [at(lines[i]!), at(lines[i + 1]!)];
      const [da, db] = [this.on.behind(...a), this.on.behind(...b)];
      if (of.whole(solid)) line(a, b, INK.edge, solid);
      else if (of.kept(solid)) part(a, b, da, db, solid, line);
      if (of.front(solid)) part(a, b, -da, -db, solid, front);
    }
  }

  /** What the part stands on: a line that fades out either side of it, and as the view turns off the cut, which it is an end-on floor to. */
  private floor(all: THREE.Box3, world: (at: readonly [number, number]) => V3, size: number): void {
    const { right } = this.on;
    const across = [all.min, all.max].map((v) => v.x * right[0]! + v.y * right[1]! + v.z * right[2]!);
    const middle = (across[0]! + across[1]!) / 2;
    const g = new THREE.BufferGeometry().setFromPoints([-0.85, -0.35, 0.35, 0.85].map((k) => new THREE.Vector3(...world([middle + k * size, all.min.z]))));
    const [none, some] = [token("--viewport", "#15171b"), token("--line-strong", "#353a43")];
    g.setAttribute("color", new THREE.Float32BufferAttribute([none, some, some, none].flatMap((c) => c.toArray()), 3));
    const m = (this.ground = new THREE.LineBasicMaterial({ vertexColors: true, toneMapped: false, transparent: true }));
    this.made.push(g, m);
    this.scene.add(Object.assign(new THREE.Line(g, m), { renderOrder: -1 }));
  }

  readonly attach = (stage: Stage | null): void => {
    this.stage = stage;
    if (!stage || !this.opening) return;
    this.opening = false;
    const home = stage.eye();
    const { right, up, toward } = this.on;
    // From where the part was last seen, or a view of its front where that was from behind the cut or of another place.
    const was = stage.before();
    const middle = this.box.getCenter(new THREE.Vector3());
    const [eye, to] = [new THREE.Vector3(...was.from), new THREE.Vector3(...was.to)];
    const way = eye.clone().sub(to).normalize();
    const near = to.distanceTo(middle) < 0.5 * this.box.getSize(new THREE.Vector3()).length();
    const aside = new THREE.Vector3(...[0, 1, 2].map((c) => toward[c]! + 0.62 * right[c]! + 0.42 * up[c]!)).normalize();
    const start = near && way.dot(new THREE.Vector3(...toward)) > 0.2 ? was : { from: new THREE.Vector3(...home.to).addScaledVector(aside, new THREE.Vector3(...home.from).distanceTo(new THREE.Vector3(...home.to)) * 1.15).toArray() as V3, to: home.to };
    this.opens = { start: null };
    stage.fly(home, this.comeFor + OPEN_MS, start);
  };

  /** How long it takes to come into its state, ms, before it is cut open. */
  private get comeFor(): number {
    return this.comes ? COME_MS : 0;
  }

  /** Have the part start at rest, and come into its state as it opens. */
  private come(back: Coming, solids: number): void {
    const table = new THREE.DataTexture(new Float32Array(12 * solids), 3, solids, THREE.RGBAFormat, THREE.FloatType);
    this.made.push(table);
    this.shared.uMoves = { value: table };
    this.comes = { back, table };
    this.moveTo(0);
  }

  /** The part at `share` of the way into its state. */
  private moveTo(share: number): void {
    const { back, table } = this.comes!;
    const rows = table.image.data as Float32Array;
    const moves = share < 1 ? back(share) : [];
    for (let s = 0; s < rows.length / 12; s++) rows.set(moves[s] ?? IDENTITY, 12 * s);
    table.needsUpdate = true;
  }

  /** Whether the cut shows its input: what fills it, or a push. */
  get drawsInput(): boolean {
    return !!this.sheet || !!this.study.input.push;
  }

  /** How it stands at `x` of the input: what fills it so high, and red what is past its limit. */
  set(x: number): void {
    this.x = x;
    const { at, values, input } = this.study;
    this.pieces.forEach((piece, i) => {
      if (i < PIECES) this.shared.uPast.value[i] = values.some((v) => piece.values.includes(v.key) && within(v, valueAt(at, v.values, x)) === false) ? 1 : 0;
    });
    if (this.sheet && input.fill) {
      this.sheet.level.value = fillLevel(this.sheet.rows, input.fill.from, valueAt(at, input.fill.to, x));
    }
    this.stage?.redraw();
  }

  /** Have the names of these pieces stand each on its own place, the others where their piece has room; drawn again, as what they say may have another size. */
  stand(spots: ReadonlyMap<string, V3>): void {
    this.spots = spots;
    this.stage?.redraw();
  }

  /** Turn the view back to face the cut. */
  face(): void {
    this.stage?.frame(this.box, this.from);
  }

  /** Light one piece up, the rest going back, or none. */
  point(piece: StudyPiece | null): void {
    const { uLit, uLight } = this.shared;
    const i = piece ? this.pieces.findIndex((p) => p.key === piece.key) : -1;
    if (i >= 0) uLit.value = i;
    this.light = { from: uLight.value, to: i < 0 ? 0 : 1, start: null };
    this.stage?.redraw();
  }

  /** The surface of what fills it, by a place that far in from either end, or where it is pushed. */
  private inputAt(ends = 0.2): V3[] {
    const { push } = this.study.input;
    if (push) return [push.at];
    if (!this.sheet) return [];
    const { rows, at, level, sign } = this.sheet;
    const now = sign * level.value;
    const i = rows.findIndex((r) => r.at >= now);
    const [a, b] = i < 0 ? [rows.at(-1)!, rows.at(-1)!] : [rows[Math.max(0, i - 1)]!, rows[i]!];
    const t = b.at > a.at ? Math.max(0, (now - a.at) / (b.at - a.at)) : 0;
    const row = { at: a.at + t * (b.at - a.at), lo: a.lo + t * (b.lo - a.lo), hi: a.hi + t * (b.hi - a.hi) };
    return [ends, 1 - ends].map((k) => at(row, row.lo + k * (row.hi - row.lo)));
  }

  readonly tick = (now: number): boolean => {
    if (this.opens) {
      this.opens.start ??= now;
      const since = now - this.opens.start;
      if (this.comes) this.moveTo(smooth(Math.min(1, since / COME_MS)));
      const t = Math.min(1, Math.max(0, (since - this.comeFor) / OPEN_MS));
      this.shared.uStudied.value = during(t, OPENS.colors);
      if (this.outlines) this.outlines.visible = t > OPENS.slides[0];
      if (this.front) {
        const { off, far, alphas, all, meshes } = this.front;
        off.set(...this.on.toward).multiplyScalar(far * during(t, OPENS.slides));
        const left = 1 - during(t, OPENS.goes);
        alphas.forEach((a, i) => (a.value = left * all[i]!));
        if (!left) {
          this.scene.remove(...meshes);
          this.front = null;
        }
      }
      if (t >= 1) this.opens = null;
    }
    if (this.light) {
      this.light.start ??= now;
      const t = Math.min(1, (now - this.light.start) / LIT_MS);
      this.shared.uLight.value = this.light.from + (this.light.to - this.light.from) * smooth(t);
      if (t >= 1) this.light = null;
    }
    const { stage } = this;
    if (stage) {
      const size = stage.size();
      this.half.set(size.width, size.height).multiplyScalar(0.5 * Math.min(devicePixelRatio, 2));
      const onStage = (all: readonly V3[]) => all.map((c) => stage.project(c)).filter((c) => c !== null);
      const corners = onStage([...this.corners, ...this.inputAt(0)]);
      const box = { left: Math.min(...corners.map((c) => c.x)), right: Math.max(...corners.map((c) => c.x)), top: Math.min(...corners.map((c) => c.y)), bottom: Math.max(...corners.map((c) => c.y)) };
      this.shared.uThin.value = Math.min(1, Math.max(INK.least, Math.max(box.right - box.left, box.bottom - box.top) / INK.full));
      const { from, to } = stage.eye();
      const facing = new THREE.Vector3(...from).sub(new THREE.Vector3(...to)).normalize().dot(new THREE.Vector3(...this.on.toward));
      if (this.ground) this.ground.opacity = THREE.MathUtils.smoothstep(facing, 0.97, 0.999);
      const { push } = this.study.input;
      const [at, on] = push ? onStage([push.at, push.at.map((c, i) => c + push.way[i]!) as V3]) : [];
      const [o, one] = push && at ? onStage([push.at, push.at.map((c, i) => c + this.on.up[i]!) as V3]) : [];
      const scale = o && one ? Math.hypot(one.x - o.x, one.y - o.y) || 1 : 1;
      // While it opens nothing has a name yet: the view that they are placed by is on its way.
      this.onFrame?.({
        anchors: this.opens ? [] : this.anchors.map(({ piece, at }) => ({ key: piece.key, at: onStage(this.spots.has(piece.key) ? [this.spots.get(piece.key)!] : at) })).filter(({ at }) => at.length),
        input: this.opens ? [] : onStage(this.inputAt()),
        way: at && on && !this.opens ? { x: (on.x - at.x) / scale, y: (on.y - at.y) / scale } : null,
        faces: facing > 0.98 ? this.faces.map(({ key, loop }) => ({ key, loop: onStage(loop) })) : [],
        box,
      });
    }
    return !!this.opens || !!this.light;
  };

  readonly turned = (): void => this.onTurned?.();

  /** The piece the study is about that a ray meets first; none while it opens, under the half in front. */
  private at(ray: THREE.Raycaster): StudyPiece | null {
    if (this.opens) return null;
    const [hit] = ray.intersectObjects(this.met, false);
    if (!hit?.face) return null;
    return this.pieces[(hit.object as THREE.Mesh).geometry.getAttribute("piece").getX(hit.face.a)] ?? null;
  }

  readonly over = (ray: THREE.Raycaster | null): boolean => {
    const piece = ray && this.at(ray);
    this.onOver?.(piece);
    return !!piece;
  };

  readonly click = (ray: THREE.Raycaster): void => {
    const piece = this.at(ray);
    if (piece) this.onClick?.(piece);
  };

  dispose(): void {
    for (const m of this.made) m.dispose();
  }
}

const cornersOf = ({ min, max }: THREE.Box3): V3[] => [min.x, max.x].flatMap((x) => [min.y, max.y].flatMap((y) => [min.z, max.z].map((z): V3 => [x, y, z])));

/** An outline by few enough of its points to be looked over every frame. */
function few(loop: readonly Point[]): Point[] {
  const step = Math.ceil(loop.length / 32);
  return loop.filter((_, i) => i % step === 0);
}

/** Which solid each point of a mesh is of, by its place in the build. */
function solidOf({ geometry, groups }: BuildMesh): Int32Array {
  const whose = new Int32Array(geometry.getAttribute("position").count);
  const index = geometry.getIndex()!.array;
  for (const { body, start, count } of groups) for (let i = start; i < start + count; i++) whose[index[i]!] = body;
  return whose;
}

/** A build's mesh as it is cut, each solid's triangles by its number. */
function solidsOf({ geometry, groups }: BuildMesh): Solids {
  const runs: Array<Array<{ start: number; count: number }>> = [];
  for (const { body, start, count } of groups) (runs[body] ??= []).push({ start, count });
  return { positions: geometry.getAttribute("position").array, normals: geometry.getAttribute("normal").array, index: geometry.getIndex()!.array, runs: Array.from(runs, (r) => r ?? []) };
}

/** A solid's triangles as they are, three points to each. */
function wholeOf({ positions, normals, index, runs }: Solids, solid: number): [number[], number[]] {
  const [at, facing]: [number[], number[]] = [[], []];
  for (const { start, count } of runs[solid] ?? [])
    for (let i = start; i < start + count; i++)
      for (let c = 0; c < 3; c++) {
        at.push(positions[3 * index[i]! + c]!);
        facing.push(normals[3 * index[i]! + c]!);
      }
  return [at, facing];
}
