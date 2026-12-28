import * as THREE from "three";
import type { MountedHost } from "../../../../cad/host";
import type { Laid } from "../../../../cad/physics/layout";
import type { DeclaredProp, SettingKind } from "../../../../cad/physics/types";
import { buildHostVisual } from "../../hostMesh";
import type { Work } from "../../spread";
import { disposeAll, Kit } from "./kit";
import { type Place, PLACES } from "./places";
import { Sun } from "./sun";
import { THINGS } from "./things";

/** A place, drawn and lit. */
export interface SettingView {
  /** In the scene's coordinates: the things, the backdrop, the sun. */
  object: THREE.Group;
  /** Extended stationary mounting surface mesh (used for drop-plumb raycasts when a fixed host is present). */
  hostMesh?: THREE.Mesh;
  sun: Sun;
  /** What the place's own light looks like from the part, which everything in the scene is lit by, and how strongly. */
  around: THREE.Texture;
  fill: number;
  /** Which way round the place is, degrees about Z: who looks stands at its -Y. */
  turn: number;
  dispose: () => void;
}

/** How far off the backdrop is, mm: past everything, and past where the view goes. */
const FAR = 9000;

/** A backdrop all the way round, its level at the height of the eye. */
const dome = (round: THREE.Texture, radius: number) => {
  const shape = new THREE.SphereGeometry(radius, 48, 32).rotateX(Math.PI / 2);
  return new THREE.Mesh(shape, new THREE.MeshBasicMaterial({ map: round, side: THREE.BackSide, depthWrite: false }));
};

/** The light that comes to the part from all round, off the place's air and the bright panes. */
function lightOf(renderer: THREE.WebGLRenderer, { air, panes }: Place): THREE.WebGLRenderTarget {
  const scene = new THREE.Scene();
  const sky = new THREE.SphereGeometry(10, 32, 24).rotateX(Math.PI / 2);
  const at = sky.getAttribute("position");
  const [above, level, below] = air.map((c) => new THREE.Color(c)) as [THREE.Color, THREE.Color, THREE.Color];
  const tones = new Float32Array(at.count * 3);
  for (let i = 0; i < at.count; i++) {
    const z = at.getZ(i) / 10;
    level.clone().lerp(z > 0 ? above : below, Math.min(1, Math.abs(z) * 1.6)).toArray(tones, i * 3);
  }
  sky.setAttribute("color", new THREE.BufferAttribute(tones, 3));
  scene.add(new THREE.Mesh(sky, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
  for (const { at, w, h, bright, color = "#ffffff" } of panes) {
    const pane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    pane.material.color.set(color).multiplyScalar(bright);
    pane.position.set(...at);
    pane.lookAt(0, 0, 0);
    scene.add(pane);
  }
  const pmrem = new THREE.PMREMGenerator(renderer);
  const made = pmrem.fromScene(scene, 0.03, 0.1, 40);
  pmrem.dispose();
  scene.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    o.geometry.dispose();
    o.material.dispose();
  });
  return made;
}

/** The place `kind` names, drawn where `laid` says; null for the studio, which is the view's own floor. */
export function* makeSetting(renderer: THREE.WebGLRenderer, kind: SettingKind, { at, turn, room }: Laid, host?: MountedHost): Work<SettingView | null> {
  if (kind === "studio") return null;
  const object = new THREE.Group();
  const things = new THREE.Group();
  things.position.set(...at);
  things.rotation.z = (turn * Math.PI) / 180;
  const kit = new Kit();
  const place = yield* PLACES[kind](kit, room, host);
  yield;
  const round = dome(place.round, FAR);
  round.position.z = room.tall + 160;
  round.renderOrder = -10;
  things.add(kit.build(), round);
  const hostVisual = host ? buildHostVisual(host) : null;
  if (hostVisual) object.add(hostVisual.group);
  const sun = new Sun(place.sun, at, turn);
  object.add(things, sun.object);
  yield;
  object.updateMatrixWorld(true);
  object.traverse((o) => o instanceof THREE.Mesh && o.castShadow && sun.coverShape(o.geometry, o.matrixWorld));
  yield;
  const around = lightOf(renderer, place);
  return {
    object,
    ...(hostVisual ? { hostMesh: hostVisual.slabMesh } : {}),
    sun,
    around: around.texture,
    fill: place.fill,
    turn,
    dispose: () => {
      hostVisual?.dispose();
      disposeAll(object);
      sun.dispose();
      around.dispose();
    },
  };
}

/** A prop as its `look` draws it, over the plain shape the physics has of it (its own coordinates, about its middle); null draws the shape. */
export function makeProp({ look, size, color, id }: DeclaredProp): THREE.Object3D | null {
  if (!look || look === "plain") return null;
  const kit = new Kit();
  THINGS[look](kit, size, color, id);
  return kit.build();
}
