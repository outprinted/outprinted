import * as THREE from "three";
import type { PhysicsSnapshot } from "../../../cad/physics/sim";
import type { Board } from "../../../cad/physics/surface";
import type { DeclaredProp, Vec3 } from "../../../cad/physics/types";
import { moved } from "../../../cad/moves";
import { matrixOf } from "../matrix";
import { GRID_CELL, type State } from "../viewportState";
import type { PhysicsVisualState } from "./physicsView";
import type { Contact } from "./setting/contact";
import { cut, disposeAll, rounded } from "./setting/kit";

/**
 * What Try it draws that comes and goes as the part is tried: the board under
 * it while its surface leans or shakes, a coin beside it for its size, and the
 * camera going along with a part that is sent off across the floor.
 */

export interface Moving {
  board: LaidBoard | null;
  coin: THREE.Object3D | null;
  /** What the view goes along with; null while that is nothing. */
  sent: PhysicsSnapshot["follow"];
  /** How far the view has gone from where it was found; null while it is there. */
  follow: Follow | null;
}

interface Follow {
  /** Where the grid lay. */
  grid: THREE.Vector3;
  /** How far the view has gone along with that. */
  gone: THREE.Vector3;
  at: number;
}

/** Planed beech, drawn once for every board: its rings as streaks along it. */
let wood: THREE.CanvasTexture | undefined;
function woodGrain(): THREE.CanvasTexture {
  if (wood) return wood;
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [1024, 256];
  const ink = canvas.getContext("2d")!;
  ink.fillStyle = "#c39a6b";
  ink.fillRect(0, 0, 1024, 256);
  // The same board every time.
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 190; i++) {
    const [y, dark, wave, turn] = [next() * 256, next(), 1.5 + next() * 5, next() * 6];
    ink.strokeStyle = dark > 0.45 ? `rgba(112, 72, 38, ${0.05 + next() * 0.13})` : `rgba(238, 206, 160, ${0.05 + next() * 0.12})`;
    ink.lineWidth = 0.6 + next() * 2.6;
    ink.beginPath();
    for (let x = 0; x <= 1024; x += 32) ink.lineTo(x, y + Math.sin(x / 170 + turn) * wave);
    ink.stroke();
  }
  wood = new THREE.CanvasTexture(canvas);
  wood.colorSpace = THREE.SRGBColorSpace;
  wood.wrapS = wood.wrapT = THREE.RepeatWrapping;
  wood.anisotropy = 8;
  return wood;
}

/** A slab with rounded edges, its top at z = 0, its grain along x. */
function slab(x: number, y: number, thick: number, corner: number): THREE.BufferGeometry {
  const by = Math.min(1.4, thick / 4);
  const made = cut(rounded(x, y, Math.max(0.5, Math.min(corner, x / 2 - 0.1, y / 2 - 0.1))), thick, by).translate(0, 0, -thick);
  // The grain in mm, so a small board is of the same wood as a large one.
  const uv = made.getAttribute("uv");
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) / 260 + 0.5, uv.getY(i) / 130 + 0.5);
  return made;
}

/** How thick the legs are that hold a board of this one's thickness, mm across the half. */
const legOf = (of: Board) => Math.max(1.8, Math.min(4, of.thick * 0.42));

/** Where the legs of a board that leans are hinged, about the middle of its top: against its high batten, between that and the foot. */
function hingesOf(of: Board): Array<[x: number, y: number, z: number]> {
  if (!of.lip || !of.battens) return [];
  const [leg, across] = [legOf(of), of.half[1]];
  return [-1, 1].map((s) => [of.battens!.at[0] + of.battens!.wide / 2 + leg * 1.35 + 2, s * (across - of.battens!.short - Math.min(16, across * 0.2)), -(of.thick + of.stands) / 2]);
}

/** All of a board but its legs, as it is drawn: about the middle of its top, its low end at +X. */
function piecesOf(of: Board): Array<{ shape: THREE.BufferGeometry; steel: boolean }> {
  const [along, across] = of.half;
  const made = [{ shape: slab(along * 2, across * 2, of.thick, 7), steel: false }];
  const wood = (shape: THREE.BufferGeometry, x: number, z: number) => made.push({ shape: shape.translate(x, 0, z), steel: false });
  if (of.lip) wood(slab(of.lip.thick, across * 2 - 8, of.lip.high + 1.5, 2), along - of.lip.thick / 2 - 0.6, of.lip.high);
  // Let into the board by a hair, so no light comes through between them.
  if (of.battens) for (const x of of.battens.at) wood(slab((across - of.battens.short) * 2, of.battens.wide, of.stands - of.thick + 0.5, 3).rotateZ(Math.PI / 2), x, 0.5 - of.thick);
  const r = legOf(of) * 1.35;
  for (const [x, y, z] of hingesOf(of)) made.push({ shape: new THREE.CylinderGeometry(r, r, r * 3, 20).translate(x, y, z), steel: true });
  return made;
}

/** The frame those are in, in the frame of the surface. */
const frameOf = ({ at, dir }: Board): THREE.Matrix4 => new THREE.Matrix4().makeRotationZ(Math.atan2(dir[1], dir[0])).setPosition(...at);

/** How steep the legs stand, and from how high up their hinges they are seen to, mm: under a board that all but lies down they are folded away. */
const STEEP = (80 * Math.PI) / 180;
const OUT_FROM = 14;

/** A board, and the two legs that are drawn out under its high end to hold it there: a board does not lean on nothing. */
class LaidBoard {
  readonly object = new THREE.Group();
  private readonly top = new THREE.Group();
  private readonly legs = new THREE.Group();
  private readonly outs: Array<() => void> = [];

  readonly of: Board;
  private readonly contact: Contact;

  constructor(of: Board, contact: Contact) {
    [this.of, this.contact] = [of, contact];
    const wood = new THREE.MeshStandardMaterial({ map: woodGrain(), roughness: 0.62 });
    const steel = new THREE.MeshStandardMaterial({ color: "#4a4e56", roughness: 0.38, metalness: 0.55 });
    const rubber = new THREE.MeshStandardMaterial({ color: "#26282d", roughness: 0.9 });
    const add = (to: THREE.Group, geometry: THREE.BufferGeometry, material: THREE.Material, y = 0) => {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.y = y;
      mesh.castShadow = mesh.receiveShadow = true;
      to.add(mesh);
      this.outs.push(contact.add(mesh, { under: true }));
    };
    for (const { shape, steel: metal } of piecesOf(of)) add(this.top, shape, metal ? steel : wood);
    this.top.matrixAutoUpdate = false;
    // Each leg one tube in another, a unit long down from its hinge, on a rubber foot.
    const leg = legOf(of);
    const tube = (r: number, from: number, to: number) => new THREE.CylinderGeometry(r, r, to - from, 20).rotateX(Math.PI / 2).translate(0, 0, -(from + to) / 2);
    for (const [, y] of hingesOf(of)) {
      add(this.legs, tube(leg, 0, 0.56), steel, y);
      add(this.legs, tube(leg * 0.7, 0.5, 0.97), steel, y);
      add(this.legs, tube(leg * 1.1, 0.95, 1), rubber, y);
    }
    this.object.add(this.top, this.legs);
    this.legs.matrixAutoUpdate = false;
    contact.onto({ object: this.top, w: of.half[0] * 2, d: of.half[1] * 2 });
  }

  /** Where `move` has the surface now, a 3x4 matrix, row by row. */
  put(move: readonly number[]) {
    const { at, dir } = this.of;
    matrixOf(move, this.top.matrix).multiply(frameOf(this.of));
    const [hinged] = hingesOf(this.of);
    if (!hinged) return this.object.updateMatrixWorld(true);
    const hinge = new THREE.Vector3(hinged[0], 0, hinged[2]).applyMatrix4(this.top.matrix);
    const high = hinge.z - at[2];
    this.legs.visible = high > OUT_FROM;
    // The feet stand a little farther out than the hinge, or the weight would tip them over.
    const [long, out] = [high / Math.sin(STEEP), high / Math.tan(STEEP)];
    const up = new THREE.Vector3(dir[0] * out, dir[1] * out, high).normalize();
    const across = new THREE.Vector3(-dir[1], dir[0], 0);
    this.legs.matrix.makeBasis(new THREE.Vector3().crossVectors(across, up), across, up.multiplyScalar(long)).setPosition(hinge);
    this.object.updateMatrixWorld(true);
  }

  /** The room it takes up. */
  box() {
    return new THREE.Box3().setFromObject(this.top);
  }

  dispose() {
    this.contact.onto(null);
    for (const out of this.outs) out();
    disposeAll(this.object.removeFromParent());
  }
}

/** One board is another where any of what it is drawn by is. */
const sameBoard = (a: Board, b: Board) => JSON.stringify(a) === JSON.stringify(b);

function drawBoard({ rootGroup, contact, sun }: PhysicsVisualState, moving: Moving, surface: PhysicsSnapshot["surface"]) {
  const of = surface?.board.drawn ? surface.board : null;
  if (moving.board && (!of || !sameBoard(moving.board.of, of))) {
    moving.board.dispose();
    moving.board = null;
  }
  if (!of || !surface) return;
  if (!moving.board) rootGroup.add((moving.board = new LaidBoard(of, contact)).object);
  moving.board.put(surface.move);
  sun.cover(moving.board.box());
}

/** How much of the view's height what is followed may stray from where it stood before the view goes along with it. */
const LOOSE = 0.06;
/** How far the view is to have gone along with what is `sent`, once that has strayed from where it began: not at all where that is put back, or has yet to go. */
function goalOf(s: State, sent: Moving["sent"]): THREE.Vector3 {
  if (!sent) return new THREE.Vector3();
  // Level only: a part that is dropped or lifted is not run after.
  const strayed = new THREE.Vector3(sent.at[0] - sent.from[0], sent.at[1] - sent.from[1], 0);
  const far = s.camera.position.distanceTo(s.controls.target);
  const loose = far * Math.tan((s.camera.fov * Math.PI) / 360) * 2 * LOOSE;
  return strayed.multiplyScalar(Math.max(0, 1 - loose / Math.max(1e-6, strayed.length())));
}

/** Has the view go along with what is `moving.sent`. True while it still moves of itself. */
export function follow(s: State, moving: Moving): boolean {
  const now = performance.now();
  const { sent } = moving;
  let f = moving.follow;
  if (!f) {
    if (!sent) return false;
    f = moving.follow = { grid: s.grid.position.clone(), gone: new THREE.Vector3(), at: now };
  }
  const step = goalOf(s, sent).sub(f.gone).multiplyScalar(1 - Math.exp(-(now - f.at) / (sent ? 40 : 60)));
  f.at = now;
  if (!sent && f.gone.length() < 0.5) {
    step.copy(f.gone).negate();
    moving.follow = null;
  }
  const moves = step.lengthSq() > 1e-8;
  if (moves) goAlong(s, f, step);
  return moving.follow !== null && (moves || !sent);
}

/** The lines of the grid that are heavier, which it is moved by, so it never seems to move. */
const HEAVY = GRID_CELL * 5;

/** Takes the view `step` along. */
function goAlong(s: State, f: Follow, step: THREE.Vector3) {
  f.gone.add(step);
  for (const eye of [s.camera, s.orthoCamera]) eye?.position.add(step);
  s.controls.target.add(step);
  for (const o of s.physics!.along) o.position.add(step);
  s.grid.position.set(f.grid.x + Math.round(f.gone.x / HEAVY) * HEAVY, f.grid.y + Math.round(f.gone.y / HEAVY) * HEAVY, f.grid.z);
  if (!s.fitted) return;
  s.fitted.at.add(step);
  s.fitted.target.add(step);
  s.fitted.sphere.center.add(step);
  s.fitted.box?.translate(step);
}

/** Takes the view back to where it was before it went along with anything, as the scene is put away. */
export function comeBack(s: State) {
  const f = s.physics?.moving?.follow;
  if (f) goAlong(s, f, f.gone.clone().negate());
}

/** Nothing is lit past this far from the part's own place, mm: a thing that has fallen out of the scene falls for good. */
const LIT = 4500;

/** Has everything that moves throw its shadow wherever it has got to, and darken the floor there. */
function light({ scene, sun, contact, laid, floorZ }: PhysicsVisualState, { propMatrices, solidMoves, follow }: PhysicsSnapshot) {
  const here = new THREE.Box3();
  const add = (x: number, y: number, z: number, r: number) => {
    if (Math.hypot(x - laid.at[0], y - laid.at[1]) < LIT && z > floorZ - LIT) here.union(new THREE.Box3(new THREE.Vector3(x - r, y - r, z - r), new THREE.Vector3(x + r, y + r, z + r)));
  };
  scene.props.forEach(({ size }, i) => {
    const m = propMatrices[i];
    if (m) add(m[3]!, m[7]!, m[11]!, Math.hypot(...size));
  });
  for (const { boxMm, solids } of scene.bodies) {
    if (!boxMm) continue;
    const m = solidMoves[solids[0]!];
    const [x, y, z] = [0, 1, 2].map((k) => (boxMm[k]! + boxMm[k + 3]!) / 2) as Vec3;
    const at = m ? moved(m, [x, y, z]) : [x, y, z];
    add(at[0]!, at[1]!, at[2]!, Math.hypot(...[0, 1, 2].map((k) => (boxMm[k + 3]! - boxMm[k]!) / 2)));
  }
  sun.cover(here);
  contact.follow(follow && { x: follow.at[0], y: follow.at[1] });
}

/** Draws what the snapshot says has come under the part, and keeps what is on its way in sight. */
export function showMoving(s: State, snap: PhysicsSnapshot) {
  const p = s.physics;
  if (!p) return;
  p.moving ??= { board: null, coin: null, sent: null, follow: null };
  drawBoard(p, p.moving, snap.surface);
  // What was sent off is back where it was.
  if (snap.placed) p.sun.home();
  light(p, snap);
  p.moving.sent = snap.follow;
}

/** A US quarter, 24.26 mm across and 1.75 mm thick. */
const COIN = { across: 24.26, thick: 1.75 };

/** Puts a coin down on the floor before the part, in the view's near left, or takes it away. */
export function showCoin(s: State, on: boolean) {
  const p = s.physics;
  if (!p) return;
  p.moving ??= { board: null, coin: null, sent: null, follow: null };
  const { moving } = p;
  if (moving.coin) {
    disposeAll(moving.coin.removeFromParent());
    moving.coin = null;
  }
  if (on) {
    const box = new THREE.Box3();
    for (const b of p.scene.bodies) if (b.boxMm) box.union(new THREE.Box3(new THREE.Vector3(...(b.boxMm.slice(0, 3) as Vec3)), new THREE.Vector3(...(b.boxMm.slice(3) as Vec3))));
    const pos: Vec3 = [box.min.x - COIN.across * 0.2, box.min.y - COIN.across * 0.95, p.floorZ + COIN.thick / 2];
    // In front of a thing that stands there, not under it.
    for (const thing of p.propMeshes.values()) {
      const { min, max } = new THREE.Box3().setFromObject(thing).expandByScalar(COIN.across * 0.7);
      if (pos[0] > min.x && pos[0] < max.x && pos[1] > min.y && pos[1] < max.y) pos[1] = min.y;
    }
    const prop: DeclaredProp = { id: "coin", label: "Coin", look: "coin", kind: "cylinder", pos, eulerDeg: [0, 0, 0], size: [COIN.across / 2, COIN.thick / 2], massG: 5.67, color: "#c3c6ca", fixed: true, friction: null };
    const coin = p.drawing.makeProp(prop)!;
    coin.position.set(...pos);
    p.propsGroup.add(coin);
    moving.coin = coin;
  }
  s.redraw();
}
