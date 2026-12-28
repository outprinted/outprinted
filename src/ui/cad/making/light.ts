import * as THREE from "three";
import type { Prop3 } from "./workshop";

/** The workshop's light: a warm lamp above and behind the work that throws its shadows toward whoever watches, what fills them, and the room its metal reflects. */
export interface Light extends Prop3 {
  /** Throw the shadows over `box`: they are as sharp as what they are spread over is small. */
  over(box: THREE.Box3): void;
}

/**
 * The sheen of a strip of light behind the work and one to its side, wherever
 * it is looked at from, on what is dark: a black part is seen by what its
 * surface throws back and by little else, its tops off its walls and one wall
 * off the next. What has a color of its own is kept out of them, as they would
 * only wash that out. It goes where a material's lights are summed up
 * (`lights_fragment_end`).
 */
export const STRIPS = /* glsl */ `
{
  vec3 over = normalize(viewMatrix[2].xyz), eye = geometryViewDir;
  vec3 level = normalize(eye - over * min(dot(eye, over), 0.98)), side = cross(over, level);
  vec3 behind = normalize(over * 0.62 - level), beside = normalize(side + over * 0.3 - level * 0.25);
  // They are wide, so even what is smooth throws them back spread out; and a black top looked at from low stays black.
  PhysicalMaterial spread = material;
  spread.roughness = max(material.roughness, 0.62);
  spread.specularF90 = 0.25;
  vec3 sheen = 0.45 * saturate(dot(geometryNormal, behind)) * BRDF_GGX(behind, eye, geometryNormal, spread) + 2.2 * saturate(dot(geometryNormal, beside)) * BRDF_GGX(beside, eye, geometryNormal, spread);
  float dark = 1.0 - smoothstep(0.03, 0.2, max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b)));
  reflectedLight.directSpecular += vec3(0.86, 0.93, 1.0) * PI * dark * sheen;
}
`;

/** Where the lamp stands, from what it shines on. */
const LAMP = new THREE.Vector3(-0.42, 0.5, 1).normalize();

/** Light `scene`, whose metal reflects `room` (Stage.room). */
export function makeLight(scene: THREE.Scene, room: THREE.Texture): Light {
  const object = new THREE.Group();
  scene.environment = room;
  scene.environmentIntensity = 0.5;
  const sky = new THREE.HemisphereLight(0xfafaf8, 0x66625c, 0.72);
  sky.position.set(0, 0, 1);
  const lamp = new THREE.DirectionalLight(0xfff6ec, 1.6);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(2048, 2048);
  lamp.shadow.radius = 7;
  lamp.shadow.intensity = 0.75;
  // From where one looks: the sides that face the eye are lit too, and cooler.
  const fill = new THREE.DirectionalLight(0xe9efff, 0.7);
  fill.position.set(0.7, -1, 0.6);
  object.add(sky, lamp, lamp.target, fill);
  scene.add(object);
  const over = (box: THREE.Box3) => {
    const { center, radius } = box.getBoundingSphere(new THREE.Sphere());
    lamp.target.position.copy(center);
    lamp.position.copy(center).addScaledVector(LAMP, 2 * radius);
    const eye = lamp.shadow.camera;
    eye.left = eye.bottom = -radius;
    eye.right = eye.top = radius;
    eye.near = radius * 0.5;
    eye.far = radius * 3.5;
    eye.updateProjectionMatrix();
    // As much as a slope rises within the blur, or two things that touch throw specks on each other along where they meet.
    lamp.shadow.normalBias = (3.5 * 2 * radius) / 2048;
    lamp.shadow.bias = -0.0004;
  };
  over(new THREE.Box3(new THREE.Vector3(-300, -300, 0), new THREE.Vector3(300, 300, 200)));
  return {
    object,
    over,
    dispose: () => {
      lamp.dispose();
      object.removeFromParent();
      scene.environment = null;
    },
  };
}
