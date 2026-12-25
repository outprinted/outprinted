import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { CAMERA_FOV, type State } from "../viewportState";
import {
  createPhysicsGizmoRig,
  gizmoViewDir,
  pickGizmoHandle,
  scalePhysicsGizmo,
  startGizmoDrag,
} from "./physicsGizmo";

function gizmoState(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera): State {
  return {
    camera,
    ortho: camera instanceof THREE.OrthographicCamera ? camera : new THREE.OrthographicCamera(-100, 100, 100, -100, 0.1, 10000),
    projection: camera instanceof THREE.OrthographicCamera ? "ortho" : "perspective",
  } as unknown as State;
}

describe("physics gizmo view-ray culling (H2 + G2 + N11)", () => {
  it("hides and rejects edge-on rot-x and plane-yz on an off-center part in perspective", () => {
    const rig = createPhysicsGizmoRig();
    const partPos = new THREE.Vector3(90, 0, 20);
    rig.gizmoGroup.position.copy(partPos);
    rig.gizmoGroup.visible = true;

    // Camera orbited ~15 deg from Front (-Y) at 12 deg elevation, placing cam.x near the part's YZ plane (x=100)
    // while camera forward still looks toward the origin (so cam.getWorldDirection().x is ~-0.26 > 0.22,
    // whereas the actual camera-to-part ray has |dot(X)| ≈ 0.03 < 0.22).
    const cam = new THREE.PerspectiveCamera(CAMERA_FOV, 1.5, 0.1, 10000);
    cam.up.set(0, 0, 1);
    cam.position.set(100, -350, 95);
    cam.lookAt(0, 0, 20);
    cam.updateMatrixWorld(true);

    const s = gizmoState(cam);
    const camFwd = new THREE.Vector3();
    cam.getWorldDirection(camFwd);
    expect(Math.abs(camFwd.x)).toBeGreaterThan(0.22);

    const viewDir = gizmoViewDir(s, partPos);
    expect(Math.abs(viewDir.x)).toBeLessThan(0.1);

    scalePhysicsGizmo(rig, s, 900);
    expect(rig.rotHolders.get("rot-x")?.visible).toBe(false);
    expect(rig.planeHolders.get("plane-yz")?.visible).toBe(false);
    expect(rig.rotHolders.get("rot-y")?.visible).toBe(true);

    // Ray aimed through the rot-x ring edge on the part's YZ plane must not pick rot-x or start a drag.
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(0, 0), cam);
    const targetOnRing = partPos.clone().add(new THREE.Vector3(0, 0, rig.gizmoGroup.scale.x * 0.62));
    ray.ray.origin.copy(cam.position);
    ray.ray.direction.copy(targetOnRing.sub(cam.position).normalize());

    expect(pickGizmoHandle(rig, ray, viewDir)).not.toBe("rot-x");
    expect(startGizmoDrag(rig, "rot-x", s, ray, [90, 0, 20])).toBeNull();
    expect(startGizmoDrag(rig, "plane-yz", s, ray, [90, 0, 20])).toBeNull();
  });

  it("hides end-on Z arrow and edge-on X/Y rings in orthographic Top view while keeping rot-z", () => {
    const rig = createPhysicsGizmoRig();
    rig.gizmoGroup.position.set(40, -25, 15);
    rig.gizmoGroup.visible = true;

    const ortho = new THREE.OrthographicCamera(-200, 200, 150, -150, 0.1, 10000);
    ortho.up.set(0, 1, 0);
    ortho.position.set(0, 0, 500);
    ortho.lookAt(0, 0, 0);
    ortho.updateMatrixWorld(true);

    const s = gizmoState(ortho);
    scalePhysicsGizmo(rig, s, 900);
    expect(rig.axisHolders.get("move-z")?.visible).toBe(false);
    expect(rig.rotHolders.get("rot-x")?.visible).toBe(false);
    expect(rig.rotHolders.get("rot-y")?.visible).toBe(false);
    expect(rig.rotHolders.get("rot-z")?.visible).toBe(true);
    expect(rig.planeHolders.get("plane-xy")?.visible).toBe(true);
  });
});
