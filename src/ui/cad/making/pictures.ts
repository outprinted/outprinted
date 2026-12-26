import * as THREE from "three";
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

/** Draws them one after another, no more than one a frame, so the stage goes on moving, and has each in the store as it comes. The way back stops it. */
export function picturesOf(plan: MakingPlan, bodies: readonly Drawn[]): { pictures: ReturnType<typeof store<Pictures>>; stop(): void } {
  const pictures = store<Pictures>(new Map());
  const wanted: Array<{ id: string; make(): Sitter }> = [];
  const drawn = (b: Drawn) => {
    const metal = b.bought && !b.colored;
    const m = new THREE.Mesh(b.geometry, new THREE.MeshStandardMaterial(metal ? { color: 0xb4bac2, roughness: 0.45, metalness: 0.25 } : { vertexColors: true, roughness: 0.65 }));
    return m;
  };
  /** Some bodies as one picture, `move` where they are looked at. Its size is their own: their geometry's is that of the build, whose points it shares. */
  const of = (some: readonly Drawn[], move: Move = IDENTITY): Sitter => {
    const object = new THREE.Group().add(...some.map(drawn));
    object.applyMatrix4(matrixOf(move));
    const ball = new THREE.Box3().setFromPoints(some.flatMap((b) => b.points.map((v) => new THREE.Vector3(...moved(move, v))))).getBoundingSphere(new THREE.Sphere());
    return { object, ball, from: ABOVE, done: () => object.traverse((o) => ((o as THREE.Mesh).material as THREE.Material | undefined)?.dispose()) };
  };
  wanted.push({ id: WHOLE, make: () => of(bodies) });
  for (const p of plan.pieces) {
    const body = bodies.find((b) => b.piece === p.id);
    if (body) wanted.push({ id: p.id, make: () => of([body], p.rests[0]) });
  }
  for (const kind of new Set(plan.tools.flatMap((t) => t.kind ?? []))) wanted.push({ id: toolPicture(kind), make: () => sitting(kind) });

  let on = true;
  void taken(wanted, () => on, (id, picture) => pictures.set(new Map(pictures.get()).set(id, picture))).catch((err: unknown) => console.error(err));
  return { pictures, stop: () => void (on = false) };
}

const frame = () => new Promise(requestAnimationFrame);

/** Draw each and hand it over as an address, for as long as `on` says so. */
async function taken(wanted: ReadonlyArray<{ id: string; make(): Sitter }>, on: () => boolean, take: (id: string, picture: string) => void): Promise<void> {
  // Not in the frame the tab opens in, which has enough to do.
  await frame();
  if (!on()) return;
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    // No second context to be had: the panel does without pictures.
    return;
  }
  try {
    renderer.setSize(SIZE, SIZE, false);
    const scene = new THREE.Scene();
    const key = new THREE.DirectionalLight(0xfff4e6, 2.6);
    key.position.set(-1.2, -2, 2.6);
    const rim = new THREE.DirectionalLight(0xdfe8ff, 1.1);
    rim.position.set(2, 0.6, 0.8);
    scene.add(key, rim, new THREE.HemisphereLight(0xffffff, 0x5a5f68, 1.5));
    const camera = new THREE.PerspectiveCamera(24, 1);
    camera.up.set(0, 0, 1);
    const read = reader(renderer.getContext() as WebGL2RenderingContext, on);
    for (const w of wanted) {
      await frame();
      if (!on()) break;
      const { object, ball, from, done } = w.make();
      scene.add(object);
      try {
        const away = (Math.max(ball.radius, 0.1) / Math.sin(((camera.fov / 2) * Math.PI) / 180)) * 0.96;
        camera.position.copy(ball.center).addScaledVector(from, away);
        camera.near = away / 50;
        camera.far = away * 3;
        camera.lookAt(ball.center);
        camera.updateProjectionMatrix();
        await renderer.compileAsync(scene, camera);
        if (on()) {
          renderer.render(scene, camera);
          const picture = await read();
          if (picture) take(w.id, picture);
        }
      } finally {
        scene.remove(object);
        done();
      }
    }
  } finally {
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

/** Reads what was just drawn as an address, none once it is no longer wanted. The canvas's own `toDataURL` would hold the page until the graphics card has drawn it. */
function reader(gl: WebGL2RenderingContext, on: () => boolean): () => Promise<string | undefined> {
  const flat = document.createElement("canvas");
  flat.width = flat.height = SIZE;
  // Kept in the page's own memory, where a picture is read at once.
  const pen = flat.getContext("2d", { willReadFrequently: true })!;
  const buffer = gl.createBuffer();
  return async () => {
    const pixels = new Uint8Array(4 * SIZE * SIZE);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, pixels.length, gl.STREAM_READ);
    gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    const done = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!done) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return;
    }
    gl.flush();
    try {
      do await frame();
      while (on() && !gl.isContextLost() && gl.getSyncParameter(done, gl.SYNC_STATUS) !== gl.SIGNALED);
    } finally {
      gl.deleteSync(done);
    }
    if (!on() || gl.isContextLost()) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return;
    }
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    // Its rows come from the bottom up, and its colors already dimmed by how much of each shows.
    const picture = pen.createImageData(SIZE, SIZE);
    for (let y = 0; y < SIZE; y++)
      for (let x = 0; x < SIZE; x++) {
        const [at, to] = [4 * (y * SIZE + x), 4 * ((SIZE - 1 - y) * SIZE + x)];
        const shows = pixels[at + 3]!;
        for (let c = 0; c < 3; c++) picture.data[to + c] = shows ? (pixels[at + c]! * 255) / shows : 0;
        picture.data[to + 3] = shows;
      }
    pen.putImageData(picture, 0, 0);
    return flat.toDataURL();
  };
}
