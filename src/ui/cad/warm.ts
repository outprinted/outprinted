import * as THREE from "three";
import { spread, type Work } from "./spread";

/**
 * Has the graphics card make what `object` is drawn with, its programs and its
 * pictures, before it is seen: the first frame of it would wait for them all.
 * One at a time between the page's frames, as not every browser makes programs
 * beside the page (`KHR_parallel_shader_compile`). `scene` is what it will
 * stand in, whose light its programs are for. It ends early where `signal`
 * says that `object` is let go of.
 */
export async function warm(renderer: THREE.WebGLRenderer, object: THREE.Object3D, camera: THREE.Camera, scene: THREE.Scene | undefined, signal: AbortSignal): Promise<void> {
  const had = new Set(renderer.info.programs);
  await renderer.compileAsync(object, camera, scene);
  await spread(making(renderer, object, had, signal), () => true, new AbortController().signal);
}

function* making(renderer: THREE.WebGLRenderer, object: THREE.Object3D, had: ReadonlySet<THREE.WebGLProgram>, signal: AbortSignal): Work<void> {
  for (const program of (renderer.info.programs ?? []).filter((p) => !had.has(p))) {
    if (signal.aborted) return;
    // Another scene that was let go of meanwhile may have taken it along.
    if (renderer.info.programs?.includes(program)) program.getUniforms();
    yield;
  }
  const pictures = new Set<THREE.Texture>();
  object.traverse((o) => {
    for (const m of [(o as THREE.Mesh).material ?? []].flat()) for (const v of Object.values(m)) if (v instanceof THREE.CanvasTexture) pictures.add(v);
  });
  for (const picture of pictures) {
    if (signal.aborted) return;
    renderer.initTexture(picture);
    yield;
  }
}
