import * as THREE from "three";
import type { Work } from "../spread";
import { at, block, during, Kit, pulled, rounded, smooth, turned } from "./kit";
import { Sheet } from "./sheet";
import type { Machine, PieceLoad } from "./workshop";

const CUT = [0.05, 0.84] as const;
const APART = [0.86, 1] as const;
/** Thicker than this a knife does not go through it, and it is sawn, mm. */
const KNIFE = 8;
/** How high battens hold what is sawn over the board, for the blade to come out under it. */
const RAISED = 26;

/** By hand: the piece cut out of a sheet along its outline, with a knife where it is thin and a keyhole saw where it is not, on a board that takes the cuts. */
export function* makeByHand(load: PieceLoad): Work<Machine> {
  const kit = new Kit();
  let committed = false;
  try {
    const object = new THREE.Group();
    const body = new THREE.Group();
    object.add(body);
    const sheet = yield* Sheet.of(kit, load, 16, false);
    const { x: px, y: py, z: thick } = sheet.size;
    const sawn = thick > KNIFE;
    const [w, d] = [Math.max(190, px + 90), Math.max(150, py + 90)];
    const board = 14;
    const lies = board + (sawn ? RAISED : 0);
    body.position.x = -w / 2 - 20;
    kit.put(body, "satin", pulled(rounded(w, d, 10), 5, 0.8), at(0, 0, 0));
    kit.put(body, "dark", pulled(rounded(w - 6, d - 6, 8), 9, 1), at(0, 0, 5));
    const lines = kit.own(new THREE.MeshBasicMaterial({ color: "#5d646d" }));
    for (let x = -Math.floor((w / 2 - 14) / 10) * 10; x <= w / 2 - 14; x += 10) kit.put(body, lines, new THREE.PlaneGeometry(x % 50 ? 0.25 : 0.6, d - 26), at(x, 0, board + 0.12));
    for (let y = -Math.floor((d / 2 - 13) / 10) * 10; y <= d / 2 - 13; y += 10) kit.put(body, lines, new THREE.PlaneGeometry(w - 26, y % 50 ? 0.25 : 0.6), at(0, y, board + 0.12));
    yield;
    // A steel rule by it, and the pencil it was marked with.
    const rule = Math.min(200, w - 24);
    kit.put(body, "satin", block(rule, 17, 1.2, 0.3), at(0, d / 2 - 17, board));
    kit.put(body, "hole", new THREE.PlaneGeometry(0.35, 1), ...Array.from({ length: Math.floor((rule - 8) / 2.5) }, (_, i) => at(-rule / 2 + 5 + i * 2.5, d / 2 - 24 + (i % 4 ? 1.1 : 1.8), board + 1.26).scale(new THREE.Vector3(1, i % 4 ? 2.2 : 4, 1))));
    yield;

    const wood = kit.own(new THREE.MeshStandardMaterial({ color: "#c79a63", roughness: 0.62 }));
    if (sawn) kit.put(body, wood, block(18, py + 50, RAISED, 1), ...[-1, 1].map((s) => at(s * (px / 2 + 8), 0, board)));
    yield;

    const tool = new THREE.Group();
    body.add(tool);
    const blade = new THREE.Group();
    tool.add(blade);
    if (sawn) keyholeSaw(kit, blade, thick);
    else knife(kit, blade);
    yield;
    kit.join();

    const made = new THREE.Group();
    made.position.z = lies;
    made.add(sheet.piece);
    sheet.object.position.z = lies;
    body.add(made, sheet.object);
    const pose = (p: number) => {
      const cut = sheet.cut(THREE.MathUtils.clamp((p - CUT[0]) / (CUT[1] - CUT[0]), 0, 1));
      const away = 1 - during(p, 0, CUT[0]) + during(p, CUT[1], CUT[1] + 0.08);
      tool.position.set(cut.x + away * 40, cut.y - away * 30, lies + (sawn ? 0 : thick * 0.4) + away * (thick + 40));
      // The blade faces the way it cuts; a saw goes up and down in it as well.
      blade.rotation.z = cut.way;
      blade.position.z = sawn ? 9 * Math.sin(p * 260) : 0;
      const apart = during(p, ...APART);
      made.position.z = lies + (thick + 12) * apart;
    };
    pose(0);
    const box = new THREE.Box3(new THREE.Vector3(-w - 34, -d / 2, 0), new THREE.Vector3(0, d / 2, lies + (sawn ? 2.7 * thick + 190 : thick + 130)));
    const work = new THREE.Box3(new THREE.Vector3(-px / 2 - 16, -py / 2 - 16, lies), new THREE.Vector3(px / 2 + 16, py / 2 + 16, lies + thick + 20)).translate(body.position);
    committed = true;
    return { object, box, work, made, pose, dispose: () => kit.dispose() };
  } finally {
    if (!committed) kit.dispose();
  }
}

/** A craft knife, its point at the origin, cutting toward +x. */
function knife(kit: Kit, on: THREE.Object3D): void {
  const held = at(0, 0, 0, [0, -48, 0]);
  const put = (finish: Parameters<Kit["put"]>[1], shape: THREE.BufferGeometry, place = at(0, 0, 0)) => kit.put(on, finish, shape, held.clone().multiply(place));
  put("chrome", pulled([[0, 0], [5, 13], [5, 26], [-2.4, 26], [-2.4, 7]], 0.7, 0.15), at(0, 0.35, 0, [90, 0, 0]));
  put("satin", turned([[2.6, 0], [4.4, 3], [4.4, 14], [5, 15], [5, 17]], 24), at(0.8, 0, 20));
  put("hole", block(0.9, 9.4, 10, 0.2), at(0.8, 0, 22));
  put("red", turned([[5.2, 0], [5.6, 3], [5, 14], [5.4, 40], [5.9, 74], [5.2, 82], [0, 84]], 28), at(0.8, 0, 37));
  for (let i = 0; i < 7; i++) put("black", turned([[5.3, 0], [5.95, 0.8], [5.3, 1.6]], 28), at(0.8, 0, 42 + 3 * i));
}

/** A keyhole saw held upright, its blade down through the origin to under what it cuts, its teeth toward +x. */
function keyholeSaw(kit: Kit, on: THREE.Object3D, thick: number): void {
  const [low, high] = [-0.6 * RAISED, 1.7 * thick + 40];
  const wide = (z: number) => 2.4 + (8 * (z - low)) / (high - low);
  const edge: Array<[number, number]> = [];
  for (let z = low; z < high - 6; z += 2.8) edge.push([0.6, z], [1.7, z + 1.4]);
  edge.push([0.6, high]);
  kit.put(on, "steel", pulled([...edge, [-wide(high), high], [-wide(low), low + 3]], 0.9), at(0, 0.45, 0, [90, 0, 0]));
  kit.put(on, "brass", turned([[0, 0], [7, 0], [8, 2], [8, 9], [0, 9]], 24), at(-4, 0, high - 3));
  const wood = kit.own(new THREE.MeshStandardMaterial({ color: "#a8693a", roughness: 0.5 }));
  kit.put(on, wood, turned(smooth([[7.6, 0], [10.6, 8], [12, 28], [9.8, 54], [12, 78], [9.6, 89], [4, 93], [0, 93.4]]), 32), at(-4, 0, high + 5));
}
