import * as THREE from "three";
import type { Kit } from "./kit";

/** How large the machine is on the screen, of the way from its middle to its edge, as its front starts to go and as it is gone. */
const [FADES, GONE] = [1, 1.3];

/**
 * Let what is in `part` go as the eye comes near to the work, where it is
 * between the two: seen whole a machine has all its housing, and seen close
 * nothing of it hides what it makes. `work` is the work's middle and `reach`
 * how far the machine goes round it, in the coordinates of the part's parent.
 * It is given materials of its own, the kit's from there.
 */
export function fades(kit: Kit, part: THREE.Object3D, work: THREE.Vector3, reach: number): void {
  const at = new THREE.Box3().setFromObject(part).getCenter(new THREE.Vector3());
  const out = part.parent!.worldToLocal(at).sub(work).setZ(0).normalize();
  for (const mesh of part.children) {
    if (!(mesh instanceof THREE.Mesh)) continue;
    mesh.material = kit.own((mesh.material as THREE.Material).clone());
    lets(mesh, out, work, reach);
  }
}

function lets(mesh: THREE.Mesh, out: THREE.Vector3, work: THREE.Vector3, reach: number): void {
  const material = mesh.material as THREE.Material;
  material.transparent = true;
  const [eye, inverse] = [new THREE.Vector3(), new THREE.Matrix4()];
  mesh.onBeforeRender = (_, __, camera) => {
    eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse.copy(mesh.parent!.parent!.matrixWorld).invert()).sub(work);
    const look = camera.projectionMatrix.elements;
    const large = (reach * Math.max(look[0]!, look[5]!)) / (look[15] ? 1 : eye.length());
    const near = THREE.MathUtils.smoothstep(large, FADES, GONE);
    material.opacity = 1 - near * THREE.MathUtils.smoothstep(out.dot(eye.setZ(0).normalize()), -0.05, 0.1);
    material.depthWrite = material.opacity > 0.98;
  };
}
