import * as THREE from "three";
import { store } from "@platform/ui/store.ts";
import type { MakingPlan } from "../../../cad/making/types";
import { FINISHES } from "../../../cad/mesh/triangles";
import { matrixOf } from "../matrix";
import type { BuildMesh } from "../mesh";
import type { Stage } from "../onStage";
import { spread, type Work } from "../spread";
import { sound } from "../tabs/sound";
import { makeBench } from "./bench";
import { type Eye, eyeBetween, eyeFor } from "./camera";
import { boxed, type Station, timelineOf, type Timeline, type V3 } from "./director";
import { type Light, makeLight, STRIPS } from "./light";
import { makeMachine, makePrinter } from "./machines";
import { bodiesOf, colorOf, type Drawn, loadOf } from "./shapes";
import { makeTool } from "./tools";
import type { HandTool, Machine } from "./workshop";

/**
 * The Build it tab at work: the director's picture (director.ts) put on the
 * stage in the workshop, and the line of time it is played along. What moves
 * is posed from the time alone, so a drag of the line, a step jumped to and
 * the play itself draw the same.
 */

/** What of the play the page's controls follow. */
interface Playing {
  /** The step playing, by its place from 0. */
  chapter: number;
  playing: boolean;
  /** The last thing is in its place. */
  built: boolean;
  /** The line is at its end. */
  done: boolean;
}

export interface Play {
  readonly scene: THREE.Scene;
  readonly line: Timeline;
  readonly bodies: readonly Drawn[];
  readonly state: ReturnType<typeof store<Playing>>;
  readonly box: THREE.Box3;
  /** Where the line is, seconds. */
  time(): number;
  /** Tells `f` where the line is each time it moves; the way back stops it. */
  follow(f: (t: number) => void): () => void;
  seek(t: number): void;
  play(on: boolean): void;
  /** To a step's start, by its place from 0, and on from there if it was playing. */
  goTo(chapter: number): void;
  /** To the next step, the built part after the last. */
  next(): void;
  /** To the start of the step it is in, or of the one before where it has only begun. */
  back(): void;
  attach(stage: Stage | null): void;
  tick(now: number): boolean;
  turned(): void;
  dispose(): void;
}

/** What of a body's look the picture changes. */
interface Changing {
  /** How far it is lit white. */
  white: { value: number };
  /** The layers of a print: how high each is, mm, and how much of them shows. */
  layers: { value: THREE.Vector2 };
}

/** A body's material: its own color or finish, lit white and laid in layers as the picture says. `lies` is how it lay on the plate it was printed on. All of a kind share one program. */
function materialOf(body: Drawn, lies: readonly number[] | undefined): THREE.MeshStandardMaterial & Changing {
  const finish = body.look?.finish ? FINISHES[body.look.finish] : undefined;
  const metal = body.bought && !body.colored && !finish;
  const m = new THREE.MeshStandardMaterial({
    ...(metal ? { color: 0xaab0b8, roughness: 0.34, metalness: 0.92 } : { vertexColors: true, roughness: finish?.roughness ?? (body.bought ? 0.45 : 0.62), metalness: finish?.metalness ?? 0 }),
  }) as THREE.MeshStandardMaterial & Changing;
  m.white = { value: 0 };
  m.layers = { value: new THREE.Vector2(1, 0) };
  const plate = { value: new THREE.Vector4(...(lies ? [lies[8]!, lies[9]!, lies[10]!, lies[11]!] : [0, 0, 1, 0])) };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { uWhite: m.white, uLayers: m.layers, uPlate: plate });
    shader.vertexShader = `uniform vec4 uPlate;\nvarying float vHigh;\nvarying vec3 vOffPlate;\n${shader.vertexShader}`.replace("#include <begin_vertex>", "#include <begin_vertex>\nvHigh = dot(uPlate, vec4(position, 1.0));\nvOffPlate = normalMatrix * uPlate.xyz;");
    shader.fragmentShader = `uniform float uWhite;\nuniform vec2 uLayers;\nvarying float vHigh;\nvarying vec3 vOffPlate;\n${shader.fragmentShader}`
      // Each layer is rounded over into the next, as the machine drew it (beads.ts).
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
float layerAt = fract(vHigh / uLayers.x) - 0.5;
float layerOver = smoothstep(0.26, 0.5, abs(layerAt)) * uLayers.y * (1.0 - pow2(dot(normal, vOffPlate))) * (1.0 - smoothstep(0.3, 0.6, fwidth(vHigh / uLayers.x)));
normal = normalize(normal + vOffPlate * sign(layerAt) * layerOver);
diffuseColor.rgb *= 1.0 - 0.5 * layerOver;`)
      .replace("#include <lights_fragment_end>", `#include <lights_fragment_end>${STRIPS}`)
      .replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.94), uWhite);")
      .replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\nmetalnessFactor *= 1.0 - uWhite;")
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(uWhite * 0.22);");
  };
  m.customProgramCacheKey = () => "making-white";
  return m;
}

/** Has some meshes throw as much of their shadow as there is of them to see, 0 to 1: what fades out would leave its shadow on the bench. */
class Shade {
  private readonly material = new THREE.MeshDepthMaterial({ alphaHash: true });
  private readonly of: readonly THREE.Mesh[];
  constructor(of: readonly THREE.Mesh[]) {
    this.of = of;
  }
  to(shown: number) {
    this.material.opacity = shown;
    for (const mesh of this.of) mesh.customDepthMaterial = shown < 1 ? this.material : undefined;
  }
  dispose() {
    this.material.dispose();
  }
}

/** Shows some of an object, 0 to 1. A mesh that sets its own opacity as it is drawn, a machine's housing in the way of the eye, is let to first, and shows that share of what it says. */
class Fading {
  private shown = 1;
  private readonly materials = new Map<THREE.Material, { opacity: number; transparent: boolean }>();
  private readonly object: THREE.Object3D;
  private readonly shade: Shade;
  constructor(object: THREE.Object3D) {
    this.object = object;
    const meshes: THREE.Mesh[] = [];
    object.traverse((o) => {
      if (!(o as THREE.Mesh).material) return;
      meshes.push(o as THREE.Mesh);
      const { material } = o as THREE.Mesh, before = o.onBeforeRender;
      const each = Array.isArray(material) ? material : [material];
      for (const m of each) if (!this.materials.has(m)) this.materials.set(m, { opacity: m.opacity, transparent: m.transparent });
      o.onBeforeRender = (...drawn) => {
        for (const m of each) m.opacity = this.materials.get(m)!.opacity;
        before.apply(o, drawn);
        for (const m of each) m.opacity *= this.shown;
      };
    });
    this.shade = new Shade(meshes);
  }
  to(shown: number) {
    this.object.visible = shown > 0.002;
    if (shown === this.shown) return;
    this.shown = shown;
    this.shade.to(shown);
    for (const [m, own] of this.materials) {
      const transparent = own.transparent || shown < 1;
      if (m.transparent !== transparent) m.needsUpdate = true;
      m.transparent = transparent;
    }
  }
  dispose() {
    this.shade.dispose();
  }
}

const rows = ({ elements: e }: THREE.Matrix4): number[] => [e[0]!, e[4]!, e[8]!, e[12]!, e[1]!, e[5]!, e[9]!, e[13]!, e[2]!, e[6]!, e[10]!, e[14]!];

/** The dark round the bench, lighter above than below, so the bench stands in a room and not on a black page. */
function dark(): THREE.Texture {
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [2, 256];
  const g = canvas.getContext("2d")!;
  const fill = g.createLinearGradient(0, 0, 0, 256);
  fill.addColorStop(0, "#1a1c20");
  fill.addColorStop(0.6, "#101114");
  // The page's own (--bg), which the dock's text stands on.
  fill.addColorStop(1, "#0b0c0e");
  g.fillStyle = fill;
  g.fillRect(0, 0, 2, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** A machine built, on its place in the workshop. */
interface Standing {
  machine: Machine;
  stand: THREE.Group;
  load: THREE.BufferGeometry;
  fading: Fading;
}

/** How much the camera sees up and down, degrees: from far back with a long lens, as a thing on a bench is photographed. */
const FOV = 20;
/** How long the camera takes back to the play from where the person left it, ms. */
const BACK_MS = 800;
/** Machines kept built at once: the one at work, the next to come, and the one before it, which a drag back meets. */
const KEPT = 3;
/** What is looked at while the first machine is made: the bench, with nothing on it yet. */
const BARE = { turn: 24, rise: 30 };

/** Structural key for what `playOf` consumes: omits live slice figures (`minutes`, `grams`, and `before` text) so a finished slice keeps playback going. */
export const playKey = (plan: MakingPlan): string =>
  JSON.stringify([
    plan.build,
    plan.pieces,
    plan.groups.map(({ minutes: _minutes, grams: _grams, ...group }) => group),
    plan.steps,
    plan.before.length > 0,
  ]);

export function playOf(plan: MakingPlan, mesh: BuildMesh): Play {
  const scene = new THREE.Scene();
  const bodies = bodiesOf(plan, mesh);
  let bench = makeBench();
  const machines = new Map<string, Standing>();
  const stations = new Map<string, Station>();
  let stage: Stage | null = null;

  /** Make a group's machine and stand it by the bench, out of sight. */
  const standing = function* (id: string): Work<Standing> {
    const group = plan.groups.find((g) => g.id === id)!;
    const ours = new Set(bodies.filter((b) => b.bought).flatMap((b) => b.solids));
    const printed = group.lies!.filter((l) => !ours.has(l.solid));
    const first = plan.pieces.find((p) => p.id === group.makes[0]?.id)?.copies[0] ?? [];
    let load: THREE.BufferGeometry | undefined;
    let machine: Machine | undefined;
    let stand: THREE.Group | undefined;
    let fading: Fading | undefined;
    let committed = false;
    try {
      load = yield* loadOf(mesh, group.process === "print" ? printed : printed.filter((l) => first.includes(l.solid)));
      const color = colorOf(mesh, printed.map((l) => l.solid));
      machine = yield* group.process === "print" ? makePrinter({ geometry: load, bed: group.bed ?? [256, 256], layerMm: group.layerMm ?? 0.2, color }) : makeMachine(group.process, { geometry: load, color });
      stand = new THREE.Group();
      stand.add(machine.object);
      const { min, max } = machine.box;
      stand.position.copy(bench.machine);
      stand.visible = false;
      scene.add(stand);
      machine.pose(1);
      stand.updateMatrixWorld(true);
      if (!stations.has(id)) {
        const made = rows(machine.made.matrixWorld);
        const at = stand.position;
        load.computeBoundingBox();
        const { min: a, max: b } = load.boundingBox!;
        const corners = Array.from({ length: 8 }, (_, i): V3 => [i & 1 ? b.x : a.x, i & 2 ? b.y : a.y, i & 4 ? b.z : a.z]);
        stations.set(id, { made, machine: { min: [min.x + at.x, min.y + at.y, min.z + at.z], max: [max.x + at.x, max.y + at.y, max.z + at.z] }, work: boxed(corners, made) });
      }
      fading = new Fading(stand);
      committed = true;
      return { machine, stand, load, fading };
    } finally {
      if (!committed) {
        if (stand) scene.remove(stand);
        fading?.dispose();
        machine?.dispose();
        load?.dispose();
      }
    }
  };
  const drop = ({ machine, stand, load, fading }: Standing) => {
    scene.remove(stand);
    fading.dispose();
    machine.dispose();
    load.dispose();
  };

  const fallbackStation = (): Station => {
    const at = bench.machine;
    const min: V3 = [at.x - 100, at.y - 100, 0];
    const max: V3 = [at.x, at.y + 100, 120];
    return { made: [1, 0, 0, at.x - 50, 0, 1, 0, at.y, 0, 0, 1, 40], machine: { min, max }, work: { min, max } };
  };

  const line = timelineOf(plan, bodies, { mat: bench.mat, station: (id) => stations.get(id) ?? fallbackStation() });
  if (line.benchScale > 1) {
    const [w, d] = bench.mat;
    bench.dispose();
    bench = makeBench([w * line.benchScale, d * line.benchScale]);
  }
  scene.add(bench.object);

  const lies = new Map(plan.groups.flatMap((g) => (g.lies ?? []).map((l) => [l.solid, l.move])));
  const meshes = bodies.map((b) => {
    const m = new THREE.Mesh(b.geometry, materialOf(b, lies.get(b.solids[0]!)));
    m.visible = false;
    m.castShadow = m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    scene.add(m);
    return m;
  });
  const shades = meshes.map((m) => new Shade([m]));

  let light: Light | undefined;
  /** What the shadows are spread over: the mat, and the machine beside it while there is one, no wider than it has to be for them to be sharp. */
  const lit = new THREE.Box3();
  const lightOver = (group: string | undefined) => {
    const over = new THREE.Box3(new THREE.Vector3(-bench.mat[0], -bench.mat[1], 0), new THREE.Vector3(bench.mat[0], bench.mat[1], bench.mat[0] * 0.4));
    const work = group ? stations.get(group)?.work : undefined;
    if (work) over.union(new THREE.Box3(new THREE.Vector3(...work.min), new THREE.Vector3(...work.max)));
    if (over.equals(lit)) return;
    lit.copy(over);
    light?.over(over);
  };
  const background = dark();

  const tools = new Map<string, { tool: HandTool; stand: THREE.Group; fading: Fading }>();
  const toolOf = (kind: HandTool["kind"], sizeMm: number | undefined) => {
    const id = `${kind} ${sizeMm ?? ""}`;
    const had = tools.get(id);
    if (had) return had;
    const tool = makeTool(kind, sizeMm);
    const stand = new THREE.Group();
    stand.matrixAutoUpdate = false;
    stand.add(tool.object);
    stand.traverse((o) => void (o.castShadow = true));
    scene.add(stand);
    const made = { tool, stand, fading: new Fading(stand) };
    tools.set(id, made);
    return made;
  };

  /** Puts the picture at `t` on the stage. */
  const draw = (t: number) => {
    const picture = line.at(t), at = line.machineAt(t), made = at === undefined ? undefined : machines.get(at);
    picture.bodies.forEach((b, i) => {
      const m = meshes[i]!;
      m.visible = b.shown > 0.002;
      if (!m.visible) return;
      bodies[i]!.band?.open(b.open ?? 0);
      matrixOf(b.pose, m.matrix);
      m.matrixWorldNeedsUpdate = true;
      m.material.white.value = b.white;
      m.material.layers.value.set(made?.machine.layer ?? 1, made?.machine.layer ? (b.layers ?? 0) : 0);
      const glass = bodies[i]!.look?.alpha ?? 1;
      const transparent = b.shown * glass < 1;
      if (m.material.transparent !== transparent) m.material.needsUpdate = true;
      m.material.transparent = transparent;
      m.material.opacity = b.shown * glass;
      shades[i]!.to(b.shown);
    });
    const shownMachine = picture.machine && machines.get(picture.machine.group);
    for (const [id, { stand }] of machines) if (!shownMachine || id !== picture.machine!.group) stand.visible = false;
    if (picture.machine && shownMachine) {
      const { group } = picture.machine, { machine, fading } = shownMachine;
      // The last one used last, so the first of the map is the one to let go of.
      machines.delete(group);
      machines.set(group, shownMachine);
      machine.pose(picture.machine.done);
      fading.to(picture.machine.shown);
      machine.made.visible = picture.machine.making;
    }
    lightOver(shownMachine ? picture.machine!.group : undefined);
    const held = picture.tool;
    const use = held && toolOf(held.kind, held.sizeMm);
    for (const { stand } of tools.values()) if (stand !== use?.stand) stand.visible = false;
    if (held && use) {
      use.tool.pose(held.turns);
      matrixOf(held.pose, use.stand.matrix);
      use.stand.matrixWorldNeedsUpdate = true;
      use.fading.to(held.shown);
    }
  };

  let time = 0, clock: number | undefined, drawn = Number.NaN;
  /** The person has the camera, till the next step. */
  let theirs = false;
  let back: { from: Eye; since: number } | undefined;
  const state = store<Playing>({ chapter: 0, playing: false, built: false, done: false });
  const following = new Set<(t: number) => void>();
  /** The machine being made. */
  let making: { id: string; stop: AbortController } | undefined;
  /** Machines whose build or GPU warm-up failed on the current stage; skipped so playback never stalls. */
  const failed = new Set<string>();
  let disposed = false;
  /** The bench stands empty, the first machine still being made. */
  let bare = false;
  const ready = () => {
    const id = line.machineAt(time);
    return id === undefined || machines.has(id) || failed.has(id);
  };
  /** Has the machine that is looked at made where it is not, and then the next to come: a little at a time, so neither holds the page. */
  const prepare = () => {
    if (disposed || !stage) return;
    const wanted = () => [line.machineAt(time), line.machineAfter(time)];
    const id = wanted().find((w) => w !== undefined && !machines.has(w) && !failed.has(w));
    if (id === making?.id) return;
    making?.stop.abort();
    making = undefined;
    if (id === undefined) return;
    const stop = new AbortController(), { signal } = stop, on = stage;
    making = { id, stop };
    void spread(standing(id), () => line.machineAt(time) === id, signal)
      .then(async (made) => {
        try {
          // As it fades in and as it stands: a finish that is seen through is another program to the graphics card.
          for (const shown of [0.5, 1]) {
            if (signal.aborted || disposed) return drop(made);
            made.fading.to(shown);
            await on.warm(made.stand, signal);
          }
          if (signal.aborted || disposed) return drop(made);
        } catch (err) {
          drop(made);
          throw err;
        }
        if (making?.stop === stop) making = undefined;
        machines.set(id, made);
        for (const [old, m] of machines) {
          if (machines.size <= KEPT) break;
          if (wanted().includes(old)) continue;
          drop(m);
          machines.delete(old);
        }
        if (line.machineAt(time) === id) stage?.redraw();
        prepare();
      })
      .catch((err: unknown) => {
        if (making?.stop === stop) making = undefined;
        if (signal.aborted || disposed) return;
        console.error(err);
        failed.add(id);
        if (line.machineAt(time) === id) stage?.redraw();
        prepare();
      });
  };
  const place = () => line.chapterAt(time).number - 1;
  const say = (change: Partial<Playing> = {}) => {
    const was = state.get(), now = { ...was, chapter: place(), built: time >= line.built, done: time >= line.end - 1e-3, ...change };
    if (now.chapter !== was.chapter) {
      handBack();
      prepare();
    }
    if (now.chapter !== was.chapter || now.playing !== was.playing || now.built !== was.built || now.done !== was.done) state.set(now);
    for (const f of following) f(time);
  };
  const handBack = () => {
    if (theirs && stage) back = { from: stage.eye(), since: performance.now() };
    theirs = false;
  };
  const seek = (t: number) => {
    if (disposed) return;
    time = Math.min(line.end, Math.max(0, t));
    clock = undefined;
    say();
    stage?.redraw();
  };
  const box = new THREE.Box3(new THREE.Vector3(-bench.mat[0], -bench.mat[1], 0), new THREE.Vector3(bench.mat[0], bench.mat[1], 60));
  const aim = (now: number): boolean => {
    if (!stage || theirs) return false;
    const { width, height } = stage.size();
    if (!width || !height) return false;
    const shots = bare ? [{ shot: { box: { min: box.min.toArray(), max: box.max.toArray() }, ...BARE }, share: 1 }] : line.shotAt(time).shots;
    // What the dock covers at the stage's foot, and a little air above.
    const eye = eyeFor(shots, { aspect: width / height, fov: FOV, foot: Math.min(0.36, 150 / height), head: 0.05 });
    if (!back) {
      stage.look(eye, FOV);
      return false;
    }
    const s = Math.min(1, (now - back.since) / BACK_MS);
    stage.look(eyeBetween(back.from, eye, THREE.MathUtils.smoothstep(s, 0, 1)), FOV);
    if (s >= 1) back = undefined;
    return s < 1;
  };

  return {
    scene,
    line,
    bodies,
    state,
    box,
    time: () => time,
    follow(f) {
      following.add(f);
      return () => void following.delete(f);
    },
    seek,
    play(on) {
      if (disposed) return;
      if (on && time >= line.end - 1e-3) time = 0;
      clock = undefined;
      say({ playing: on });
      stage?.redraw();
    },
    goTo(chapter) {
      if (disposed) return;
      const to = line.chapters[Math.min(line.chapters.length - 1, Math.max(0, chapter))];
      if (!to) return;
      if (theirs) handBack();
      seek(to.start + 1e-4);
    },
    next() {
      const to = state.get().chapter + 1;
      if (to < line.chapters.length) this.goTo(to);
      else seek(line.built);
    },
    back() {
      const at = state.get().chapter;
      this.goTo(time - line.chapters[at]!.start > 1.2 ? at : at - 1);
    },
    attach(to) {
      if (disposed) return;
      stage = to;
      if (!to) {
        making?.stop.abort();
        making = undefined;
        return;
      }
      failed.clear();
      scene.background = background;
      light?.dispose();
      light = makeLight(scene, to.room());
      lit.makeEmpty();
      drawn = Number.NaN;
      prepare();
      to.redraw();
    },
    tick(now) {
      if (disposed) return false;
      const { playing } = state.get();
      if (playing) {
        // A frame long in coming, a tab left and come back to, moves the play on by one step of it and no more.
        const passed = clock === undefined ? 0 : Math.min(0.1, (now - clock) / 1000);
        clock = now;
        const was = time;
        time = Math.min(line.end, time + passed);
        for (const c of line.cues) if (c.at > was && c.at <= time) sound(c.sound, c.gain);
        say(time >= line.end ? { playing: false } : {});
      }
      if (!ready()) {
        // The picture waits where it was, and the line with it: `prepare` has it drawn once the machine is there.
        clock = undefined;
        if (!Number.isNaN(drawn)) return false;
        bare = true;
        return aim(now);
      }
      if (bare) {
        bare = false;
        if (stage) back = { from: stage.eye(), since: now };
      }
      if (drawn !== time) {
        drawn = time;
        draw(time);
      }
      const gliding = aim(now);
      return state.get().playing || gliding;
    },
    turned() {
      theirs = true;
      back = undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stage = null;
      making?.stop.abort();
      making = undefined;
      failed.clear();
      following.clear();
      for (const m of machines.values()) drop(m);
      machines.clear();
      for (const { tool, stand, fading } of tools.values()) {
        scene.remove(stand);
        fading.dispose();
        tool.dispose();
      }
      tools.clear();
      for (const m of meshes) {
        m.geometry.dispose();
        m.material.dispose();
      }
      for (const shade of shades) shade.dispose();
      bench.dispose();
      light?.dispose();
      light = undefined;
      background.dispose();
    },
  };
}
