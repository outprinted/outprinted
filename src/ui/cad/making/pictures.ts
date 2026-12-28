import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { store } from "@platform/ui/store.ts";
import type { MakingPlan, ToolKind } from "../../../cad/making/types";
import { IDENTITY, moved } from "../../../cad/moves";
import { matrixOf } from "../matrix";
import type { Move } from "./director";
import type { Drawn } from "./shapes";
import { makeTool } from "./tools";

/**
 * The panel's small pictures: each piece as it stands on the bench, the part
 * put together, and each tool, drawn once by a renderer of their own that is
 * let go of after, so the stage's keeps the browser's few contexts.
 */

/** A picture's address by what it is of: a piece's id, `whole`, or `tool:` and its kind. */
export type Pictures = ReadonlyMap<string, string>;
export const WHOLE = "whole";
export const toolPicture = (kind: ToolKind) => `tool:${kind}`;

/** Its width and height, px: twice what the panel's rows give it, for a dense screen. */
const SIZE = 112;
/** Time budget per animation frame (ms) while batching thumbnails so all part previews populate rapidly without stalling the main canvas. */
const BUDGET_MS = 14;

/** What is drawn, the ball it fills the picture with, and where it is looked at from, seen from its middle. */
interface Sitter {
  object: THREE.Object3D;
  ball: THREE.Sphere;
  from: THREE.Vector3;
  done(): void;
}

const ABOVE = new THREE.Vector3(-0.62, -1, 0.72).normalize();
const BESIDE = new THREE.Vector3(-0.2, -1, 0.12).normalize();

/** A tool from its side; a long thin one from corner to corner, where it is drawn largest. */
function sitting(kind: ToolKind): Sitter {
  const tool = makeTool(kind);
  const object = new THREE.Group().add(tool.object);
  const size = new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3());
  const slim = Math.max(size.x, size.z) > 2.2 * Math.min(size.x, size.z);
  if (slim) object.rotation.y = size.z > size.x ? Math.PI / 4 : -Math.PI / 4;
  const ball = new THREE.Box3().setFromObject(object, true).getBoundingSphere(new THREE.Sphere());
  // A corner is 1.4 times as far from the middle as a side is.
  if (slim) ball.radius = (Math.max(size.x, size.z) / 2) * 0.76;
  return { object, ball, from: BESIDE, done: () => tool.dispose() };
}

/** Shared thumbnail materials so shaders compile once across all parts, with crisp sheen on dark PETG/TPU parts. */
function thumbMaterials() {
  const vertex = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.44, metalness: 0.08 });
  const metal = new THREE.MeshStandardMaterial({ color: 0xc2c8d0, roughness: 0.32, metalness: 0.65 });
  // Lift very dark plastics slightly along glancing edges so black PETG/TPU thumbnails stay crisp at 40-56 px.
  vertex.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <lights_fragment_end>",
      `#include <lights_fragment_end>
{
  float dark = 1.0 - smoothstep(0.03, 0.24, max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b)));
  float edge = pow(1.0 - saturate(dot(normalize(geometryNormal), normalize(geometryViewDir))), 2.0);
  reflectedLight.indirectDiffuse += vec3(0.14, 0.16, 0.19) * dark;
  reflectedLight.directSpecular += vec3(0.45, 0.50, 0.58) * dark * edge;
}`,
    );
  };
  vertex.customProgramCacheKey = () => "making-thumb-vertex";
  return { vertex, metal, dispose: () => { vertex.dispose(); metal.dispose(); } };
}

/** Draws them in short time-sliced batches so every part thumbnail in Steps and Parts populates swiftly while the stage stays smooth. */
export function picturesOf(plan: MakingPlan, bodies: readonly Drawn[]): { pictures: ReturnType<typeof store<Pictures>>; stop(): void } {
  const pictures = store<Pictures>(new Map());
  const mats = thumbMaterials();
  const drawn = (b: Drawn) => new THREE.Mesh(b.geometry, b.bought && !b.colored ? mats.metal : mats.vertex);
  /** Some bodies as one picture, `move` where they are looked at. Its size is their own: their geometry's is that of the build, whose points it shares. */
  const of = (some: readonly Drawn[], move: Move = IDENTITY): Sitter => {
    const object = new THREE.Group().add(...some.map(drawn));
    object.applyMatrix4(matrixOf(move));
    const ball = new THREE.Box3().setFromPoints(some.flatMap((b) => b.points.map((v) => new THREE.Vector3(...moved(move, v))))).getBoundingSphere(new THREE.Sphere());
    return { object, ball, from: ABOVE, done: () => {} };
  };

  // Fixed mounting hosts (desk/table/workbench/shelf) are rendered as full stationary hosts on stage, never as floating corner chunks in thumbnails.
  const fixedIds = new Set(plan.pieces.filter((p) => p.fixed).map((p) => p.id));
  const wholeBodies = bodies.filter((b) => !fixedIds.has(b.piece));
  const listedPieces = plan.pieces.filter((p) => !p.fixed);

  // Render the thumbnails visible immediately on load first (whole, each group's hero, first gatherable bought piece), then the remaining parts and tools.
  const priority = new Set<string>([
    ...plan.groups.flatMap((g) => (g.makes[0]?.id ? [g.makes[0].id] : [])),
    ...listedPieces.filter((p) => p.process === "buy").slice(0, 1).map((p) => p.id),
  ]);
  const orderedPieces = [...listedPieces.filter((p) => priority.has(p.id)), ...listedPieces.filter((p) => !priority.has(p.id))];

  const wanted: Array<{ id: string; make(): Sitter }> = [{ id: WHOLE, make: () => of(wholeBodies.length ? wholeBodies : bodies) }];
  for (const p of orderedPieces) {
    const body = bodies.find((b) => b.piece === p.id);
    if (body) wanted.push({ id: p.id, make: () => of([body], p.rests[0]) });
  }
  for (const kind of new Set(plan.tools.flatMap((t) => t.kind ?? []))) wanted.push({ id: toolPicture(kind), make: () => sitting(kind) });

  let on = true;
  void taken(wanted, () => on, (batch) => {
    if (!batch.length) return;
    const next = new Map(pictures.get());
    for (const [id, picture] of batch) next.set(id, picture);
    pictures.set(next);
  })
    .catch((err: unknown) => console.error(err))
    .finally(() => mats.dispose());
  return { pictures, stop: () => void (on = false) };
}

const frame = () => new Promise(requestAnimationFrame);

/** Draw each in time-sliced batches and hand over data URLs, for as long as `on` says so. */
async function taken(wanted: ReadonlyArray<{ id: string; make(): Sitter }>, on: () => boolean, take: (batch: Array<[string, string]>) => void): Promise<void> {
  // Not in the frame the tab opens in, which has enough to do.
  await frame();
  if (!on()) return;
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  } catch {
    // No second context to be had: the panel does without pictures.
    return;
  }
  let envTex: THREE.Texture | undefined;
  try {
    renderer.setSize(SIZE, SIZE, false);
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.1;
    const scene = new THREE.Scene();
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const env = new RoomEnvironment();
      envTex = pmrem.fromScene(env, 0.04).texture;
      scene.environment = envTex;
      scene.environmentIntensity = 0.85;
      env.dispose();
      pmrem.dispose();
    } catch {
      // Proceed with direct lights alone if PMREM is unavailable.
    }
    const key = new THREE.DirectionalLight(0xfff6ea, 2.5);
    key.position.set(-1.2, -2, 2.6);
    const fill = new THREE.DirectionalLight(0xeef3ff, 1.35);
    fill.position.set(1.8, -1.2, 1.4);
    const rim = new THREE.DirectionalLight(0xdce8ff, 1.6);
    rim.position.set(0.8, 2.0, 1.8);
    scene.add(key, fill, rim, new THREE.HemisphereLight(0xffffff, 0x767c88, 1.6));
    const camera = new THREE.PerspectiveCamera(24, 1);
    camera.up.set(0, 0, 1);
    const gl = renderer.getContext();
    const pixels = new Uint8Array(4 * SIZE * SIZE);
    const flat = document.createElement("canvas");
    flat.width = flat.height = SIZE;
    const pen = flat.getContext("2d", { willReadFrequently: true })!;
    const image = pen.createImageData(SIZE, SIZE);
    const read = (): string => {
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const at = 4 * (y * SIZE + x), to = 4 * ((SIZE - 1 - y) * SIZE + x);
          const shows = pixels[at + 3]!;
          for (let c = 0; c < 3; c++) image.data[to + c] = shows ? Math.min(255, Math.round((pixels[at + c]! * 255) / shows)) : 0;
          image.data[to + 3] = shows;
        }
      }
      pen.putImageData(image, 0, 0);
      return flat.toDataURL();
    };

    let sliceStart = performance.now();
    let batch: Array<[string, string]> = [];
    for (const w of wanted) {
      if (!on() || gl.isContextLost()) break;
      const { object, ball, from, done } = w.make();
      scene.add(object);
      try {
        const away = (Math.max(ball.radius, 0.1) / Math.sin(((camera.fov / 2) * Math.PI) / 180)) * 0.96;
        camera.position.copy(ball.center).addScaledVector(from, away);
        camera.near = away / 50;
        camera.far = away * 3;
        camera.lookAt(ball.center);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        batch.push([w.id, read()]);
      } finally {
        scene.remove(object);
        done();
      }
      if (performance.now() - sliceStart >= BUDGET_MS) {
        take(batch);
        batch = [];
        await frame();
        sliceStart = performance.now();
      }
    }
    if (on() && batch.length) take(batch);
  } finally {
    envTex?.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
}
