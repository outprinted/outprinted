import * as THREE from "three";
import type { Work } from "../spread";
import { at, block, cable, dice, during, hex, Kit, pulled, ring, rod, screwHead, spot, tile, turned } from "./kit";
import { sunk } from "./sheet";
import type { Machine, PieceLoad } from "./workshop";

/**
 * An injection press at work: the mold closes, turns to glass so the plastic
 * can be seen running into the piece's shape from the nozzle at its side, and
 * opens on the piece, which its pins lift out.
 */

/** When each part of the job is. */
const SHUT = [0.04, 0.2] as const;
const CLEAR = [0.18, 0.27] as const;
const FILL = [0.26, 0.66] as const;
const DULL = [0.7, 0.77] as const;
const OPEN = [0.77, 0.93] as const;
const LIFT = [0.88, 1] as const;

const TABLE = 96;

export function* makeMold(load: PieceLoad): Work<Machine> {
  const kit = new Kit();
  let committed = false;
  try {
    const object = new THREE.Group();
    const body = new THREE.Group();
    object.add(body);
    load.geometry.computeBoundingBox();
    const size = load.geometry.boundingBox!.getSize(new THREE.Vector3());
    // The mold goes round the piece with room to spare; the press goes round the mold.
    const spare = 26 + 0.12 * Math.max(size.x, size.y);
    const [mw, md] = [Math.max(130, size.x + 2 * spare), Math.max(100, size.y + 2 * spare)];
    const parting = 24 + 0.5 * size.z;
    const [low, high] = [parting, 0.5 * size.z + 26];
    const [bw, bd] = [mw + 60, md + 56];
    const unit = Math.max(150, 0.62 * mw);
    const wide = bw + unit + 70;
    const deep = bd + 130;
    // High enough to see the piece under it from where one stands.
    const lift = size.z + Math.max(60, 0.62 * md);
    const bed = TABLE + 16;
    const plate = bed + 9;
    const top = plate + low + high + lift + 104;
    body.position.x = -bw / 2 - 40;
    const [left, right] = [-bw / 2 - unit - 40, bw / 2 + 30];
    const middle = (left + right) / 2;

    // The bench of it: a painted cabinet with doors, a machined table on top.
    kit.put(body, "blue", block(wide, deep, TABLE - 14, 5), at(middle, 40, 6));
    kit.put(body, "blue", block(wide + 8, deep + 8, 10, 3), at(middle, 40, TABLE - 10));
    const doors = Math.max(3, Math.round(wide / 120));
    const door = (wide - 24) / doors;
    const front = 40 - deep / 2;
    for (let i = 0; i < doors; i++) {
      const x = middle - wide / 2 + 12 + door * (i + 0.5);
      kit.put(body, "hole", block(door - 5, 0.6, 62, 0.2), at(x, front - 0.1, 16));
      kit.put(body, "navy", block(door - 8, 3, 59, 1.2), at(x, front - 0.4, 17.5));
      kit.put(body, "chrome", turned([[0, 0], [3.6, 0], [3.6, 1.6], [2.4, 2.4], [0, 2.4]], 16), at(x - door / 2 + 13, front - 1.8, 62, [90, 0, 0]));
    }
    const vents = Math.floor((deep - 90) / 8);
    kit.put(body, "hole", block(0.6, 3, 40, 0.2), ...Array.from({ length: vents }, (_, i) => at(middle + wide / 2 + 0.1, front + 60 + i * 8, 26)));
    kit.put(body, "rubber", rod(14, 7), ...[-1, 1].flatMap((s) => [-1, 1].map((e) => at(middle + s * (wide / 2 - 30), 40 + e * (deep / 2 - 30), 0))));
    kit.put(body, "brushed", block(bw, bd, 16, 1), at(0, 0, TABLE));
    const taps = Math.floor((bw - 30) / 22);
    kit.put(body, "hole", spot(2.6), ...Array.from({ length: taps + 1 }, (_, i) => at(-bw / 2 + 15 + i * ((bw - 30) / taps), -bd / 2 + 9, bed)));
    yield;

    // Behind it: a white column, a crown on two bars, and the platen that rides them, with arms out over the mold.
    const back = md / 2 + 46;
    const bars = bw / 2 - 34;
    const tower = new THREE.Group();
    body.add(tower);
    kit.put(tower, "white", block(24, 40, top - TABLE - 20, 4), at(-bars - 6, back + 50, TABLE), at(bars + 6, back + 50, TABLE));
    kit.put(tower, "grey", block(2 * bars, 8, top - TABLE - 30, 1), at(0, back + 52, TABLE));
    kit.put(tower, "blue", block(2 * bars + 70, 84, 38, 4), at(0, back + 18, top - 38));
    for (const s of [-1, 1]) {
      kit.put(tower, "chrome", rod(8, top + 8 - TABLE, 24), at(s * bars, back, TABLE));
      kit.put(tower, "dark", ring(8, 14, 10), at(s * bars, back, TABLE));
      kit.put(tower, "black", hex(28, 10), at(s * bars, back, top));
    }
    kit.put(tower, "black", turned([[0, 0], [21, 0], [21, 10], [16, 12], [16, 40], [14, 42], [0, 42]], 32), at(0, back, top));
    // A light on a stalk: green while it runs.
    kit.put(tower, "steel", rod(1.8, 16, 10), at(bars + 26, back + 44, top));
    kit.put(tower, "redLight", rod(5.5, 9), at(bars + 26, back + 44, top + 33));
    kit.put(tower, "amberLight", rod(5.5, 9), at(bars + 26, back + 44, top + 24));
    kit.put(tower, "greenLight", rod(5.5, 9), at(bars + 26, back + 44, top + 15));
    yield;

    const platen = new THREE.Group();
    body.add(platen);
    kit.put(platen, "blue", block(2 * bars + 50, 44, 32, 4), at(0, back, 6));
    kit.put(platen, "brass", ring(8.2, 13, 5), ...[-1, 1].map((s) => at(s * bars, back, 37)));
    const ram = new THREE.Group();
    ram.position.set(0, back, 37);
    platen.add(ram);
    kit.put(ram, "chrome", rod(9, 1, 24, 0));
    const upper = new THREE.Group();
    platen.add(upper);
    for (const s of [-1, 1]) kit.put(upper, "blue", pulled([[0, 0], [0, 24], [-back - 0.28 * md, 5], [-back - 0.28 * md, 0]], 13, 1), at(s * 0.24 * mw - 6.5, back - 10, 1, [90, 0, 90]));
    yield;

    // The mold's halves, polished where they meet, with the piece's shape sunk in the lower one.
    const mold = new THREE.Group();
    mold.position.z = plate;
    body.add(mold);
    const metal = kit.own(new THREE.MeshStandardMaterial({ color: "#a9adb3", roughness: 0.42, metalness: 0.7, map: tile(milled, 200), transparent: true }));
    const cap = kit.own(metal.clone());
    cap.color.set("#74787e");
    kit.put(body, "ground", block(mw + 26, md + 10, 9, 0.8), at(0, 0, bed));
    // The lower half is a solid base with the hollow's floor on it, and above that what is round the hollow and what stands up in it.
    kit.put(mold, metal, block(mw, md, low - size.z / 2, 1.2));
    for (const shape of yield* sunk(load.geometry, size.z / 2, mw, md)) kit.put(mold, metal, pulled(shape, size.z / 2), at(0, 0, low - size.z / 2));
    kit.put(upper, metal, block(mw, md, high, 1.2), at(0, 0, -high - 8));
    kit.put(upper, cap, block(mw + 14, md + 8, 9, 1), at(0, 0, -8.5));
    const pins = [-1, 1].flatMap((s) => [-1, 1].map((e) => [s * (mw / 2 - 11), e * (md / 2 - 11)] as const));
    kit.put(mold, "dark", turned([[0, 0], [4.6, 0], [4.6, 10], [2.6, 15], [0, 15.6]], 18), ...pins.map(([x, y]) => at(x, y, low)));
    kit.put(upper, "black", screwHead(4.4, 2.4), ...pins.map(([x, y]) => at(x, y, 0.4)));
    yield;
    // On the side: the hole it is lifted by, and its maker's plate.
    for (const [on, z] of [[mold, low / 2 - 3], [upper, -8 - high / 2]] as const) {
      kit.put(on, "hole", spot(4, 18), ...[-1, 1].map((s) => at(mw / 2, s * 0.36 * md, z, [0, 90, 0])));
      kit.put(on, "black", block(0.8, 30, 13, 0.3), at(mw / 2, 0, z - 6.5));
      kit.put(on, "satin", block(0.4, 24, 1.6, 0.1), at(mw / 2 + 0.4, 0, z + 1.4), at(mw / 2 + 0.4, 0, z - 3));
    }
    yield;
    // Cooling water in and out of both halves, blue and red.
    const pairs = Math.max(2, Math.round((mw - 60) / 52));
    for (const [on, z] of [[mold, low / 2 - 3], [upper, -8 - high / 2]] as const)
      for (let i = 0; i < 2 * pairs; i++) {
        const x = -mw / 2 + 32 + (i * (mw - 64)) / (2 * pairs - 1);
        kit.put(on, "brass", hex(8, 4), at(x, -md / 2, z, [90, 0, 0]));
        kit.put(on, "brass", rod(2.6, 9, 12), at(x, -md / 2, z, [90, 0, 0]));
        kit.put(on, i % 2 ? "red" : "blue", rod(3.8, 5, 16), at(x, -md / 2 - 7, z, [90, 0, 0]));
      }
    for (const [x, y] of [[-1, -0.6], [-1, 0.6], [1, -0.6], [1, 0.6]] as const) {
      const cx = x * (mw / 2 + 13);
      kit.put(body, "black", block(34, 11, 6, 1), at(cx + x * 5, (y * md) / 2, bed + 9));
      kit.put(body, "black", block(9, 11, 9, 1), at(cx + x * 17, (y * md) / 2, bed));
      kit.put(body, "steel", hex(8, 4), at(cx + x * 5, (y * md) / 2, bed + 15));
      kit.put(body, "steel", rod(2.6, 9, 12), at(cx + x * 5, (y * md) / 2, bed + 15));
    }
    yield;

    // The unit that melts and pushes: a hopper of pellets, a heated barrel, a nozzle against the mold.
    const push = new THREE.Group();
    push.position.set(-mw / 2, 0, plate + low);
    body.add(push);
    const plastic = kit.own(new THREE.MeshStandardMaterial({ color: load.color, roughness: 0.45 }));
    const lying = (x: number) => at(x, 0, 0, [0, 90, 0]);
    kit.put(push, "steel", turned([[0, 0], [9, 0], [9, 12], [5.5, 16], [2.6, 27], [0, 27.6]], 24), lying(-27));
    kit.put(push, "dark", hex(20, 7), lying(-24));
    kit.put(push, "ground", rod(13, 58, 28), lying(-82));
    for (const x of [-78, -59, -40]) {
      kit.put(push, "brass", ring(13, 15.4, 14), lying(x));
      kit.put(push, "steel", ring(13, 16, 1.6), lying(x), lying(x + 12.6));
      kit.put(push, "white", block(9, 7, 7, 1), at(x + 7, 0, 15));
      kit.put(push, "black", block(9, 3.5, 7, 0.8), at(x + 7, -16.6, -4));
    }
    for (const [from, rise] of [[-71, 10], [-52, 15], [-33, 20]] as const) kit.put(push, "black", cable([[from, 0, 21], [from - rise / 2, 2, 21 + rise], [-90, rise / 2, 20 + rise], [-98, rise / 2, 18]], 1.3));
    kit.put(push, "blue", block(44, 50, 48, 3), at(-104, 0, -26));
    kit.put(push, "amberLight", new THREE.CircleGeometry(8, 3), at(-104, -25.2, -4, [90, 30, 0]));
    kit.put(push, "white", block(unit - 86, 58, 56, 7), at(-126 - (unit - 86) / 2, 0, -28));
    yield;
    const pedestal = plate + low - 28 - TABLE;
    kit.put(push, "satin", block(unit - 40, 40, 6, 1), at(-unit / 2 - 30, 0, -34));
    kit.put(push, "white", block(unit - 20, 70, Math.max(8, pedestal - 8), 3), at(-unit / 2 - 30, 0, -28 - pedestal));
    const cone = [-104, 0, 22] as const;
    kit.put(push, "steel", turned([[0, 0], [15, 0], [15, 3], [9, 3.4], [9, 12], [30, 34], [31, 35], [31, 62], [29.6, 62], [29, 36], [0, 14]], 36), at(...cone));
    const roll = dice(31);
    const pellet = block(4.4, 3.6, 3.6, 1);
    const heap = Array.from({ length: 170 }, () => {
      const [r, a] = [27 * Math.sqrt(roll()), 2 * Math.PI * roll()];
      return at(cone[0] + r * Math.cos(a), r * Math.sin(a), cone[2] + 50 + 5 * (1 - r / 27) + 3 * roll(), [360 * roll(), 360 * roll(), 0]);
    });
    kit.put(push, plastic, pellet, ...heap);
    kit.put(push, plastic, rod(28.6, 6, 24), at(cone[0], 0, cone[2] + 45));
    yield;

    // Where it is run from.
    kit.put(tower, "black", block(12, 44, 70, 3), at(right + 4, back + 14, top - 150));
    kit.put(tower, kit.own(new THREE.MeshStandardMaterial({ color: "#1f252c", roughness: 0.25 })), block(34, 0.6, 28, 0.2), at(right + 4, back - 8.2, top - 114, [0, 0, 0]).multiply(new THREE.Matrix4().makeScale(0.3, 1, 1)));
    kit.put(tower, "greenLight", spot(3.4, 18), at(right + 4, back - 8.4, top - 128, [90, 0, 0]));
    yield;
    kit.join();
    yield;

    // The piece, and the plastic running into it: what of it the front has reached.
    const made = new THREE.Group();
    body.add(made);
    const reached = { value: 0 };
    const gate = new THREE.Vector2(-size.x / 2 - 1, 0);
    const far = Math.hypot(size.x + 2, size.y / 2) * 1.04;
    const coat = kit.own(new THREE.MeshStandardMaterial({ color: "#ffffff", vertexColors: !!load.geometry.getAttribute("color"), roughness: 0.45, side: THREE.DoubleSide }));
    if (!coat.vertexColors) coat.color.set(load.color);
    coat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { uReached: reached, uGate: { value: gate } });
      shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vRun;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvRun = position;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vRun;\nuniform float uReached;\nuniform vec2 uGate;")
        .replace("#include <color_fragment>", "#include <color_fragment>\nvec2 vRan = vRun.xy - uGate;\nif (length(vRan) + 1.6 * sin(atan(vRan.y, vRan.x) * 7.0) * step(uReached, 1e5) > uReached) discard;");
    };
    const piece = new THREE.Mesh(load.geometry, coat);
    piece.castShadow = piece.receiveShadow = true;
    made.add(piece);
    // What feeds it: a runner from the nozzle to the piece's side.
    const runner = new THREE.Mesh(kit.own(rod(2.4, 1, 12, 0).rotateY(Math.PI / 2)), plastic);
    runner.position.set(-mw / 2, 0, plate + low);
    const run = mw / 2 - size.x / 2;
    body.add(runner);

    const seat = plate + low - size.z / 2;
    const pose = (p: number) => {
      const shut = during(p, ...SHUT) - during(p, ...OPEN);
      platen.position.z = plate + low + high + 8 + lift * (1 - shut);
      // The rest of it is up in its cylinder.
      ram.scale.z = top - 37 - 37 - platen.position.z;
      const clear = during(p, ...CLEAR) - during(p, ...DULL);
      metal.opacity = cap.opacity = 1 - 0.8 * clear;
      metal.depthWrite = cap.depthWrite = clear < 0.02;
      const at = THREE.MathUtils.clamp((p - FILL[0]) / (FILL[1] - FILL[0]), 0, 1);
      runner.scale.x = Math.max(0.001, run * Math.min(1, at / 0.12));
      runner.visible = at > 0 && p < OPEN[0] + 0.06;
      reached.value = at >= 1 ? 1e6 : at <= 0.12 ? -10 : far * ((at - 0.12) / 0.88) ** 0.8;
      piece.visible = at > 0.12;
      made.position.z = seat + (size.z / 2 + 14) * during(p, ...LIFT);
      push.position.x = -mw / 2 - 34 * (1 - during(p, 0.14, 0.24) + during(p, 0.7, 0.8));
    };
    pose(0);
    const box = new THREE.Box3(new THREE.Vector3(left - 10 + body.position.x, front - 6, 0), new THREE.Vector3(0, 40 + deep / 2 + 6, top + 44));
    const work = new THREE.Box3(new THREE.Vector3(-mw / 2, -md / 2, plate), new THREE.Vector3(mw / 2, md / 2, plate + low + high)).translate(body.position);
    committed = true;
    return { object, box, work, made, pose, dispose: () => kit.dispose() };
  } finally {
    if (!committed) kit.dispose();
  }
}

/** Milled steel: broad passes of a cutter. */
function milled(pen: CanvasRenderingContext2D, side: number): void {
  const roll = dice(41);
  pen.fillStyle = "#e4e4e4";
  pen.fillRect(0, 0, side, side);
  for (let i = 0; i < 1500; i++) {
    const v = roll() < 0.5 ? 255 : 170;
    pen.fillStyle = `rgba(${v},${v},${v},${0.05 + 0.1 * roll()})`;
    const [x, y, w] = [roll() * side, roll() * side, side * (0.1 + 0.5 * roll())];
    pen.fillRect(x, y, w, 1);
    pen.fillRect(x - side, y, w, 1);
  }
}
