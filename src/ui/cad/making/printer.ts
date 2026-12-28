import * as THREE from "three";
import type { Work } from "../spread";
import { layBeads } from "./beads";
import { fades } from "./fading";
import { at, block, cable, dice, during, hex, Kit, pulled, ring, rod, rounded, screwHead, slotted, spot, tile, turned } from "./kit";
import { PRINTED, Printing, PURGED } from "./printing";
import type { Machine, PlateLoad } from "./workshop";

/**
 * A frame printer as big as the plate it is given, printing it: a gantry on
 * two rails that climbs the four posts a layer at a time, the head on it, and
 * the filament going to the head from its spool behind.
 */

const POST = 26;
/** The plate over the floor, and how far the bed's edge is from the posts, mm. */
const BASE = 58;
const BED = BASE + 21;
const [SIDE, FRONT, BACK] = [74, 62, 118];
/** How far the gantry's beam is behind the nozzle, and over it. */
const BEAM = { back: 34, up: 44 };

export function* makePrinter(load: PlateLoad): Work<Machine> {
  const kit = new Kit();
  let committed = false;
  try {
    const object = new THREE.Group();
    const body = new THREE.Group();
    object.add(body);
    const [w, d] = load.bed;
    const [wide, deep] = [w + 2 * SIDE, d + FRONT + BACK];
    kit.shade(body, wide, deep, 70, 0, 0, 0.4, 0.75);
    // Its right side is where it stands from, and the bed's middle is `middle` in front of its own.
    body.position.x = -wide / 2 - 8;
    const middle = (FRONT - BACK) / 2;
    body.position.y = 0;

    const print = kit.own(new Printing(yield* layBeads(load)));
    const { tall } = print;
    const climb = Math.max(tall, 0.62 * Math.max(w, d), 150);
    const head = yield* headOf(kit);
    const top = BED + climb + BEAM.up + 74;

    // The base: a dark tub with slots to breathe by, under a white deck.
    kit.put(body, "dark", block(wide, deep, BASE - 14, 5), at(0, 0, 8));
    kit.put(body, "white", pulled(rounded(wide + 8, deep + 8, 9), 6, 1.2), at(0, 0, BASE - 6));
    const slots = Math.floor(wide / 3 / 7);
    const slot = block(2.6, 1, 21, 0.4);
    kit.put(body, "hole", slot, ...[-1, 1].flatMap((side) => Array.from({ length: slots }, (_, i) => at(-wide / 2 + 34 + i * 7 + (side > 0 ? wide - 68 - (slots - 1) * 7 : 0), -deep / 2 - 0.1, 17))));
    kit.put(body, "hole", slot, ...Array.from({ length: 2 * slots }, (_, i) => at(wide / 2 + 0.1, -deep / 2 + 50 + i * 7, 17, [0, 0, 90])));
    kit.put(body, "rubber", rod(17, 9), ...corners(wide / 2 - 30, deep / 2 - 30).map(([x, y]) => at(x, y, 0)));
    const screws = [...[-0.36, -0.12, 0.12, 0.36].flatMap((f) => [at(-wide / 2 + 12, f * deep, BASE), at(wide / 2 - 12, f * deep, BASE)]), ...[-0.3, 0, 0.3].map((f) => at(f * wide, deep / 2 - 12, BASE))];
    kit.put(body, "steel", screwHead(3.6, 2), ...screws);
    kit.put(body, "hole", spot(1.7, 6), ...screws.map((m) => m.clone().multiply(at(0, 0, 2))));
    yield;

    // The bed: a steel sheet with a grain, on aluminium, on four knobs that level it.
    const bed = new THREE.Group();
    bed.position.set(0, -middle, 0);
    body.add(bed);
    kit.put(bed, "red", turned([[0, 0], [13, 0], [14, 1], [14, 8], [12.5, 9.5], [0, 9.5]], 20), ...corners(w / 2 - 8, d / 2 - 8).map(([x, y]) => at(x, y, BASE + 1)));
    kit.put(bed, "ground", pulled(rounded(w + 12, d + 12, 9), 7, 0.8), at(0, 0, BED - 9));
    kit.shade(bed, w, d, 26, 0, 0, BASE + 0.3, 0.6);
    const sheet = kit.own(new THREE.MeshStandardMaterial({ color: "#84878c", roughness: 0.82, metalness: 0.1, map: tile(pebbled, 60) }));
    kit.put(bed, sheet, pulled(sheetOutline(w + 8, d + 8), 2, 0.3), at(0, 0, BED - 2));
    const mark = kit.own(new THREE.MeshBasicMaterial({ color: "#c9cbcf" }));
    kit.put(bed, mark, new THREE.PlaneGeometry(15, 0.8).translate(7.5, 0, 0), ...corners(w / 2 - 5, d / 2 - 5).flatMap(([x, y]) => [at(x, y, BED + 0.06, [0, 0, x > 0 ? 180 : 0]), at(x, y, BED + 0.06, [0, 0, y > 0 ? -90 : 90])]));
    yield;

    // The frame. What of it is in front of the work goes as the eye comes near.
    const posts = corners(wide / 2 - POST / 2 - 2, deep / 2 - POST / 2 - 2);
    const bars: Array<[THREE.BufferGeometry, THREE.Matrix4]> = [
      ...posts.map(([x, y]): [THREE.BufferGeometry, THREE.Matrix4] => [slotted(POST, top - BASE), at(x, y, BASE)]),
      ...[-1, 1].map((s): [THREE.BufferGeometry, THREE.Matrix4] => [slotted(POST, wide - 2 * POST - 4), at(-wide / 2 + POST + 2, s * (deep / 2 - POST / 2 - 2), top - POST / 2, [0, 90, 0])]),
      ...[-1, 1].map((s): [THREE.BufferGeometry, THREE.Matrix4] => [slotted(POST, deep - 2 * POST - 4), at(s * (wide / 2 - POST / 2 - 2), deep / 2 - POST - 2, top - POST / 2, [90, 0, 0])]),
    ];
    const frame = bars.map(([shape, place]) => {
      const bar = new THREE.Group();
      body.add(bar);
      kit.put(bar, "anodized", shape, place);
      return bar;
    });
    const [px, py] = posts[2]!;
    const upright = top - BASE - 60;
    for (const s of [-1, 1]) {
      // The posts at the back carry the rails the gantry climbs.
      kit.put(body, "satin", rail(upright), at(s * px, py - POST / 2, BASE + 20, [0, 0, 180]));
      kit.put(body, "hole", spot(1.9), ...holes(upright).map((z) => at(s * px, py - POST / 2 - 7.05, BASE + 20 + z, [90, 0, 0])));
    }
    yield;

    // The gantry: two rails at the sides, the beam across them, belts and their pulleys.
    const gantry = new THREE.Group();
    body.add(gantry);
    const run = deep - 2 * POST - 34;
    const aside = wide / 2 - POST - 17;
    for (const s of [-1, 1]) {
      kit.put(gantry, "anodized", slotted(18, run), at(s * aside, run / 2, BEAM.up - 14, [90, 0, 0]));
      kit.put(gantry, "satin", rail(run), at(s * aside, run / 2, BEAM.up - 5, [90, 0, 0]));
      kit.put(gantry, "hole", spot(1.9), ...holes(run).map((y) => at(s * aside, run / 2 - y, BEAM.up + 2.05)));
      for (const e of [-1, 1]) {
        const y = e * (run / 2 + 7);
        kit.put(gantry, "red", block(34, 32, 40, 2.4), at(s * (aside + 6), y, BEAM.up - 32));
        kit.put(gantry, "steel", screwHead(2.6, 1.6), ...[-24, -4].flatMap((z) => [-8, 8].map((x) => at(s * (aside + 6) + x, y - 16, BEAM.up + z, [90, 0, 0]))));
      }
      // Its motors, on the rear corners.
      motor(kit, gantry, at(s * (aside + 4), run / 2 + 7, BEAM.up + 8), 30);
    }
    yield;
    const beam = new THREE.Group();
    gantry.add(beam);
    const long = 2 * aside;
    kit.put(beam, "anodized", slotted(19, long), at(-long / 2, 0, BEAM.up, [0, 90, 0]));
    kit.put(beam, "satin", rail(long - 30), at(-long / 2 + 15, -9.5, BEAM.up, [0, 90, 0]).multiply(at(0, 0, 0, [0, 0, -90])));
    kit.put(beam, "hole", spot(1.9), ...holes(long - 30).map((x) => at(-long / 2 + 15 + x, -16.6, BEAM.up, [90, 0, 0])));
    kit.put(beam, "black", block(long, 1.6, 6.5, 0.4), at(0, -5, BEAM.up + 12), at(0, 5, BEAM.up + 12));
    for (const s of [-1, 1]) {
      kit.put(beam, "black", block(34, 34, 27, 3), at(s * aside, 0, BEAM.up - 17));
      kit.put(beam, "chrome", turned([[0, 0], [8, 0], [8, 1.4], [5.6, 2.2], [5.6, 8.4], [8, 9.2], [8, 10.6], [0, 10.6]], 24), at(s * aside, 0, BEAM.up + 10));
      kit.put(beam, "black", screwHead(3, 2.4), at(s * aside, 0, BEAM.up + 20.6));
    }
    beam.add(head.object);
    yield;

    // The spool, on its stand behind the bed.
    const spool = new THREE.Group();
    const [spoolX, spoolY] = [-0.16 * w, deep / 2 - 46];
    const [round, thick] = [Math.min(70, 0.27 * w), 40];
    const spoolZ = BASE + round + 16;
    spool.position.set(spoolX, spoolY, spoolZ);
    body.add(spool);
    const plastic = kit.own(new THREE.MeshStandardMaterial({ color: load.color, roughness: 0.4 }));
    spoolOf(kit, spool, round, thick, plastic);
    for (const s of [-1, 1]) {
      kit.put(body, "ground", pulled(rounded(20, spoolZ - BASE + 12, 5), 4, 0.6), at(spoolX, spoolY + s * (thick / 2 + 7) + 2, (spoolZ + BASE) / 2 + 6, [90, 0, 0]));
      kit.put(body, "chrome", rod(5.5, 5), at(spoolX, spoolY + s * (thick / 2 + 7) + (s > 0 ? 7 : -2), spoolZ, [90, 0, 0]));
    }
    kit.put(body, "steel", rod(4.5, thick + 14, 16), at(spoolX, spoolY + thick / 2 + 7, spoolZ, [90, 0, 0]));
    const strand = new Strand(plastic, 1.5);
    body.add(strand.mesh);
    kit.own(strand.mesh.geometry);
    yield;

    // The screen: how far the print is.
    const screen = new THREE.Group();
    screen.position.set(0.2 * w, -deep / 2 - 32, 12);
    screen.rotation.x = -0.52;
    body.add(screen);
    kit.put(screen, "black", block(74, 8, 48, 3), at(0, 12, 14, [0, 0, 0]).scale(new THREE.Vector3(0.4, 2, 0.4)));
    kit.put(screen, "black", block(74, 8, 48, 3));
    kit.put(screen, kit.own(new THREE.MeshStandardMaterial({ color: "#20242a", roughness: 0.25 })), block(66, 0.6, 40, 0.2), at(0, -4, 4));
    for (const [z, long] of [[37, 34], [31.5, 22], [26, 28]] as const) kit.put(screen, "blueLight", block(long, 0.4, 1.7, 0.1), at(-28 + long / 2, -4.4, z));
    kit.put(screen, "rubber", block(56, 0.4, 2.6, 0.1), at(0, -4.4, 12));
    const done = new THREE.Mesh(kit.own(block(56, 0.4, 2.6, 0.1).translate(28, 0, 0)), kit.finish("greenLight"));
    done.position.set(-28, -4.6, 12);
    screen.add(done);
    yield;
    kit.join();
    const over = new THREE.Vector3(0, -middle, BED + tall / 2);
    const reach = Math.hypot(wide, deep, top) / 2;
    for (const bar of frame) {
      fades(kit, bar, over, reach);
      // Its shadow would lie over the work in stripes, and stay there when it is gone.
      bar.children[0]!.castShadow = false;
    }
    yield;

    // What it prints lies on the bed by the plate's own corner.
    const made = new THREE.Group();
    made.position.set(-w / 2, -d / 2 - middle, BED);
    body.add(made);
    made.add(print.object);
    const purge = new THREE.Mesh(kit.own(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0, 0.5)), plastic);
    purge.receiveShadow = true;
    const purgeLong = 0.46 * w;
    const purgeAt = [Math.max(10, 0.07 * w), 5] as const;
    purge.position.set(purgeAt[0], purgeAt[1], 0);
    made.add(purge);

    // As far back as the beam goes without meeting the spool.
    const parked = [0.1 * w, Math.min(d + 34, spoolY - thick / 2 - 26 - BEAM.back + d / 2 + middle)] as const;
    const pose = (p: number) => {
      const line = Math.min(1, Math.max(0, p) / PURGED);
      purge.scale.set(Math.max(0.001, line * purgeLong), Math.max(0.8, 0.8 * print.bead.wide), Math.min(0.8, print.bead.high));
      let [x, y] = print.nozzle(p);
      if (p < PURGED + 0.012) {
        const on = during(p, PURGED, PURGED + 0.012);
        [x, y] = [mix(purgeAt[0] + line * purgeLong, x, on), mix(purgeAt[1], y, on)];
      }
      const away = during(p, PRINTED, 1);
      const height = print.pose(p) + 0.2 + away * 18;
      [x, y] = [mix(x, parked[0], away), mix(y, parked[1], away)];
      const [bx, by] = [x - w / 2, y - d / 2 - middle];
      gantry.position.z = BED + height;
      // Its rails do not move along the bed, but the beam on them does.
      beam.position.y = by + BEAM.back;
      head.object.position.set(bx, -BEAM.back, 0);
      head.fan.rotation.y = p * 900;
      spool.rotation.y = -p * 9;
      strand.lay(new THREE.Vector3(spoolX, spoolY - 4, spoolZ + 0.72 * round), new THREE.Vector3(bx, by + head.inlet.y, BED + height + head.inlet.z));
      done.scale.x = Math.max(0.001, Math.min(1, p));
    };
    pose(0);
    // The filament bows up over the frame and the motors reach out behind it, at the end of a tall print.
    const box = new THREE.Box3(new THREE.Vector3(-wide - 16, -deep / 2 - 40, 0), new THREE.Vector3(0, deep / 2 + 24, top + 46));
    const work = new THREE.Box3(new THREE.Vector3(-wide / 2 - 8 - w / 2, -d / 2 - middle, BED), new THREE.Vector3(-wide / 2 - 8 + w / 2, d / 2 - middle, BED + Math.max(40, tall)));
    committed = true;
    return { object, box, work, made, layer: print.bead.high, pose, dispose: () => kit.dispose() };
  } finally {
    if (!committed) kit.dispose();
  }
}

const mix = THREE.MathUtils.lerp;
const corners = (x: number, y: number): Array<[number, number]> => [[-x, -y], [x, -y], [x, y], [-x, y]];

/** A guide rail along z, its back flat at y = 0 and its top toward y. */
const rail = (long: number): THREE.BufferGeometry => pulled([[-6, 0], [6, 0], [6, 2.4], [4.6, 3.4], [4.6, 4.6], [6, 5.6], [6, 7], [-6, 7], [-6, 5.6], [-4.6, 4.6], [-4.6, 3.4], [-6, 2.4]], long);
/** Where along a rail its screws are. */
const holes = (long: number): number[] => Array.from({ length: Math.floor((long - 10) / 25) + 1 }, (_, i) => i * 25 + ((long - 10) % 25) / 2 + 5);

/** A stepper motor standing on its face. */
function motor(kit: Kit, on: THREE.Object3D, place: THREE.Matrix4, side: number): void {
  const plate = pulled([[-0.5, -0.36], [-0.36, -0.5], [0.36, -0.5], [0.5, -0.36], [0.5, 0.36], [0.36, 0.5], [-0.36, 0.5], [-0.5, 0.36]].map(([x, y]) => [x! * side, y! * side] as const), 0.2 * side, 0.4);
  kit.put(on, "ground", plate, place, place.clone().multiply(at(0, 0, 0.72 * side)));
  kit.put(on, "black", block(0.94 * side, 0.94 * side, 0.54 * side, 1.5), place.clone().multiply(at(0, 0, 0.19 * side)));
  kit.put(on, "steel", rod(0.08 * side, 0.06 * side, 12), place.clone().multiply(at(0, 0, 0.92 * side)));
  kit.put(on, "hole", spot(0.045 * side), ...corners(0.36 * side, 0.36 * side).map(([x, y]) => place.clone().multiply(at(x, y, 0.92 * side))));
}

/** The head: the nozzle's tip at the origin, its face to the front. */
function* headOf(kit: Kit): Work<{ object: THREE.Group; fan: THREE.Group; inlet: THREE.Vector3 }> {
  const object = new THREE.Group();
  const face = -21;
  // Nozzle, heater block, and the red neck that keeps the heat down there.
  kit.put(object, "brass", turned([[0, 0], [0.9, 0], [3.4, 4], [3.4, 4.6]], 18));
  kit.put(object, "brass", hex(8.4, 3.6), at(0, 0, 4.4));
  kit.put(object, "ground", block(18, 15, 9.5, 1), at(1.5, 1, 7.8));
  kit.put(object, "copper", rod(2.3, 0.7, 14), at(4.6, -6.4, 12.4, [90, 0, 0]));
  kit.put(object, "hole", spot(1.2), at(-4.4, -6.56, 12.4, [90, 0, 0]));
  kit.put(object, "red", ring(3, 9, 1.5), at(0, 1, 18.4), at(0, 1, 21.2));
  kit.put(object, "steel", rod(3.2, 9, 14), at(0, 1, 16.6));
  yield;
  // The shell: a dark body with fins, a white face with its corners cut.
  kit.put(object, "black", block(40, 28, 48, 2.6), at(0, 2, 23));
  kit.put(object, "hole", block(0.8, 14, 1.6, 0.2), ...Array.from({ length: 9 }, (_, i) => [-1, 1].map((s) => at(s * 20, 3, 31 + i * 3.6))).flat());
  const plate = pulled([[-21, -16], [-12, -25], [12, -25], [21, -16], [21, 19], [16, 24], [-16, 24], [-21, 19]].map(([x, y]) => [x!, y!] as const), 9, 1.6);
  kit.put(object, "white", plate, at(0, -11.6, 47, [90, 0, 0]));
  kit.put(object, "hole", spot(14.2, 32), at(0, face + 0.36, 45, [90, 0, 0]));
  kit.put(object, "white", turned([[13.6, 0], [15.2, 0], [15.2, 1], [14.4, 1.5], [13.6, 1]], 36), at(0, face + 0.5, 45, [90, 0, 0]));
  kit.put(object, "blueLight", block(12, 0.4, 0.9, 0.1), at(0, face + 0.3, 65.6));
  const bolts = corners(15.4, 15.4).map(([x, z]) => at(x, face + 0.4, 45 + z, [90, 0, 0]));
  kit.put(object, "black", screwHead(1.9, 1.3), ...bolts);
  const fan = new THREE.Group();
  fan.position.set(0, face - 0.1, 45);
  object.add(fan);
  kit.put(fan, "black", rod(4.4, 1.6, 20), at(0, 0, 0, [90, 0, 0]));
  kit.put(fan, "dark", block(4.6, 0.5, 8.8, 0.2), ...Array.from({ length: 9 }, (_, i) => at(0, 0, 0, [0, i * 40, 0]).multiply(at(0, -0.2, 4, [0, 0, 32]))));
  yield;
  // Its guard: three rings on a cross.
  const wire = (r: number) => new THREE.TorusGeometry(r, 0.42, 6, 32);
  for (const r of [4.6, 9, 13]) kit.put(object, "chrome", wire(r), at(0, face - 2.4, 45, [90, 0, 0]));
  kit.put(object, "chrome", rod(0.42, 41, 6, 0), ...[45, -45].map((turn) => at(0, face - 2.4, 45, [0, turn, 0]).multiply(at(0, 0, -20.5))));
  // The ducts that blow on what was just put down.
  for (const s of [-1, 1]) kit.put(object, "black", pulled([[-10, 24], [10, 24], [10, 8], [3, 1.5], [-3, 5], [-10, 13]], 4.5, 0.8), at(s * 18 - 2.25, 3, 0, [90, 0, 90]));
  yield;
  // The feeder on top, its gear, its motor behind, and the fitting the filament goes in by.
  kit.put(object, "black", block(24, 24, 22, 1.8), at(-2, 1, 70));
  kit.put(object, "brass", turned([[0, 0], [5.6, 0], [5.6, 1.6], [2.4, 2], [0, 2]], 24), at(-1.5, -11, 82, [90, 0, 0]));
  kit.put(object, "steel", screwHead(1.7, 1.2), at(-1.5, -13, 82, [90, 0, 0]));
  kit.put(object, "hole", spot(0.8, 6), at(-1.5, -14.3, 82, [90, 0, 0]));
  motor(kit, object, at(-1, 12.6, 81, [-90, 0, 0]), 23);
  kit.put(object, "brass", hex(9, 4), at(-1, 1, 92));
  kit.put(object, "blue", rod(4, 3.4, 18), at(-1, 1, 96));
  yield;
  // The carriage it rides the rail on.
  kit.put(object, "ground", block(42, 9, 17, 1.4), at(2, BEAM.back - 17, BEAM.up - 8.5));
  kit.put(object, "red", block(3.4, 11, 18.5, 0.8), at(24.4, BEAM.back - 17, BEAM.up - 9.2), at(-20.4, BEAM.back - 17, BEAM.up - 9.2));
  kit.put(object, "black", block(28, 14, 34, 2), at(0, BEAM.back - 20, BEAM.up - 16));
  kit.put(object, "black", cable([[8, 10, 90], [16, 26, 112], [10, 40, 96], [6, 36, 70]], 2.2));
  return { object, fan, inlet: new THREE.Vector3(-1, 1, 99) };
}

/** A spool lying along y with filament wound on it, its middle at the origin. */
function spoolOf(kit: Kit, on: THREE.Object3D, r: number, wide: number, plastic: THREE.Material): void {
  const face = new THREE.Shape().absarc(0, 0, r, 0, 2 * Math.PI, false);
  const [hub, rim] = [0.4 * r, 0.86 * r];
  for (let i = 0; i < 6; i++) {
    const [a, b] = [(i * Math.PI) / 3 + 0.2, ((i + 1) * Math.PI) / 3 - 0.2];
    face.holes.push(new THREE.Path().absarc(0, 0, rim, a, b, false).absarc(0, 0, hub, b, a, true) as THREE.Path);
  }
  face.holes.push(new THREE.Path().absarc(0, 0, 8, 0, 2 * Math.PI, true));
  for (const s of [-1, 1]) kit.put(on, "dark", pulled(face, 3, 0.5, 40), at(0, s * (wide / 2 - 1.5) + 1.5, 0, [90, 0, 0]));
  // Wound turn on turn: round ridges across it, and rings at its ends, where the sides are open.
  const turns: Array<[number, number]> = [[0.36 * r, -wide / 2 + 4]];
  for (let x = 0.4 * r; x < 0.8 * r; x += 2.6) turns.push([x, -wide / 2 + 3.1], [x + 1.3, -wide / 2 + 3.9]);
  const out = 0.8 * r;
  const across = wide - 7;
  for (let i = 0, n = Math.round(across / 2.6); i < n; i++) turns.push([out - 0.7, -wide / 2 + 3.5 + (i * across) / n], [out, -wide / 2 + 3.5 + ((i + 0.5) * across) / n]);
  turns.push([out - 0.7, wide / 2 - 3.5]);
  for (let x = 0.8 * r - 1.3; x > 0.4 * r; x -= 2.6) turns.push([x, wide / 2 - 3.9], [x - 1.3, wide / 2 - 3.1]);
  turns.push([0.36 * r, wide / 2 - 4]);
  kit.put(on, plastic, turned(turns, 56), at(0, 0, 0, [90, 0, 0]));
  kit.put(on, "dark", ring(7, 12, wide - 2), at(0, wide / 2 - 1, 0, [90, 0, 0]));
}

/** The sheet's outline with the tab it is lifted by at its front. */
function sheetOutline(w: number, d: number): THREE.Shape {
  const [x, y, r] = [w / 2, d / 2, 8];
  const [from, to, out] = [-0.12 * w, 0.14 * w, 11];
  const shape = new THREE.Shape();
  shape.moveTo(-x + r, -y).lineTo(from - out, -y).bezierCurveTo(from - 4, -y, from - 6, -y - out, from + 4, -y - out);
  shape.lineTo(to - 4, -y - out).bezierCurveTo(to + 6, -y - out, to + 4, -y, to + out, -y);
  shape.lineTo(x - r, -y).absarc(x - r, -y + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(x, y - r).absarc(x - r, y - r, r, 0, Math.PI / 2, false);
  shape.lineTo(-x + r, y).absarc(-x + r, y - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(-x, -y + r).absarc(-x + r, -y + r, r, Math.PI, 1.5 * Math.PI, false);
  return shape;
}

/** The grain of a textured sheet. */
function pebbled(pen: CanvasRenderingContext2D, side: number): void {
  const roll = dice(5);
  const grain = pen.createImageData(side, side);
  for (let i = 0; i < side * side; i++) {
    const v = 205 + Math.floor(50 * roll());
    grain.data.set([v, v, v, 255], 4 * i);
  }
  pen.putImageData(grain, 0, 0);
  for (let i = 0; i < 900; i++) {
    pen.fillStyle = `rgba(${roll() < 0.5 ? "255,255,255" : "40,40,40"},0.012)`;
    pen.beginPath();
    pen.arc(roll() * side, roll() * side, 6 + 26 * roll(), 0, 2 * Math.PI);
    pen.fill();
  }
}

/** The filament between its spool and the head: up off the one and down into the other, wherever the head is. */
class Strand {
  readonly mesh: THREE.Mesh;
  private readonly curve = new THREE.CubicBezierCurve3(new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3());
  private readonly r: number;

  constructor(material: THREE.Material, r: number) {
    this.r = r;
    this.mesh = new THREE.Mesh(new THREE.TubeGeometry(this.curve, 36, r, 6), material);
    this.mesh.castShadow = true;
    this.mesh.frustumCulled = false;
  }

  lay(from: THREE.Vector3, to: THREE.Vector3): void {
    const { v0, v1, v2, v3 } = this.curve;
    const lift = 40 + 0.45 * from.distanceTo(to);
    v0.copy(from);
    v1.set(from.x, from.y - 0.2 * lift, from.z + lift);
    v2.set(to.x, to.y + 0.25 * lift, to.z + lift);
    v3.copy(to);
    this.curve.updateArcLengths();
    const next = new THREE.TubeGeometry(this.curve, 36, this.r, 6);
    const mine = this.mesh.geometry;
    for (const name of ["position", "normal"]) (mine.getAttribute(name) as THREE.BufferAttribute).copy(next.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
    next.dispose();
  }
}
