import * as THREE from "three";
import type { MountedHost } from "../../../../cad/host";
import { FURNITURE, PLANK, type Slab, SUN_ON_SHELF, type Window } from "../../../../cad/physics/furniture";
import type { Room } from "../../../../cad/physics/layout";
import type { SettingKind } from "../../../../cad/physics/types";
import type { Work } from "../../spread";
import { ball, box, card, cut, inMm, type Kit, leaf, type P3, type Paint, rod, rounded, sheet, turned } from "./kit";
import { canvasOf, gardenRound, mixed, mottled, noiseOf, roomRound, seeded, soft, textureOf, tiles, wood, woven } from "./paint";
import type { Sunlight } from "./sun";
import { blockOf, bookOf, greenery, hills, laptopOf, mug, pencil, plate, toyBall } from "./things";

/**
 * The places a part is tried in. What stands on what and where is of one list
 * with the solver's room (`furniture.ts`), whose shapes what is drawn here
 * fills. A place is a second's work on a slow computer, so it is left off
 * (`yield`) before each large thing.
 */

export interface Place {
  /** What is seen all the way round, far off. */
  round: THREE.Texture;
  /** The light that comes off it: from above, from the level of the eye, and off what everything stands on. */
  air: readonly [above: string, level: string, below: string];
  sun: Sunlight;
  /** How bright what is not in the sun is. */
  fill: number;
  /** Bright panes in the room, which shiny things show: where each is, how wide and high, and how bright. */
  panes: ReadonlyArray<{ at: P3; w: number; h: number; bright: number; color?: string }>;
}

const INK = "#23252b";
const STEEL = { color: "#c9ccd1", metal: 0.85, rough: 0.28 };
const BRASS = { color: "#c9a25a", metal: 0.7, rough: 0.3 };

/** Panes high up in front and to both sides: soft light on everything round. */
const SOFT_PANES: Place["panes"] = [
  { at: [-3, -3.4, 4.2], w: 2.6, h: 1.7, bright: 9, color: "#fff3df" },
  { at: [4, -2, 3.4], w: 1.4, h: 2.4, bright: 4.5, color: "#e9f2ff" },
  { at: [0.4, 5, 2.4], w: 3.2, h: 1.8, bright: 3.2, color: "#f3ffe4" },
];

/** How far before the part a room's side walls come, mm: past where the view stands. */
const REACH = 3400;

/**
 * A room's wall facing the part, `h` high, and the two at its ends, which come forward past who looks:
 * a wall that just stopped would show the nothing beside it. A window goes in the `hole`,
 * and `foot` is the skirting along the floor. `paint` lies on all of it in mm.
 */
function wall(kit: Kit, { half, y }: { half: number; y: number }, { h, from = 0, paint, hole, foot }: { h: number; from?: number; paint: Paint; hole?: Window; foot?: { high: number; color: string } }) {
  const flat = { ...paint, still: true };
  const w = 2 * half;
  const piece = (x0: number, x1: number, z0: number, z1: number) => {
    if (x1 - x0 > 1 && z1 - z0 > 1) kit.add(inMm(card(x1 - x0, z1 - z0).translate((x0 + x1) / 2, 0, (z0 + z1) / 2)), flat, { y });
  };
  const [l, r, b, t] = hole ? [hole.at.x - hole.w / 2, hole.at.x + hole.w / 2, hole.at.z, hole.at.z + hole.h] : [w / 2, w / 2, from, from];
  piece(-w / 2, l, from, from + h);
  piece(r, w / 2, from, from + h);
  piece(l, r, from, b);
  piece(l, r, t, from + h);
  // What is on it goes on round the corner.
  const deep = y + REACH;
  for (const s of [-1, 1]) kit.add(inMm(card(deep, h).translate((s * (w + deep)) / 2, 0, from + h / 2)), flat, { x: (s * w) / 2, y: y + w / 2, turn: s * -90 });
  if (!foot) return;
  const wood = { color: foot.color, rough: 0.6, still: true };
  kit.add(box(w, 18, foot.high, 4), wood, { y: y - 9, z: from + foot.high / 2 });
  for (const s of [-1, 1]) kit.add(box(18, deep, foot.high, 4), wood, { x: s * (w / 2 - 9), y: y - deep / 2, z: from + foot.high / 2 });
}

/** A white window in a hole of a wall, its sashes two abreast, the garden through it, and a sill in front. */
function sash(kit: Kit, { at, w, h, sill }: Window) {
  const paint = { color: "#ece9e2", rough: 0.5 };
  const [leaves, deep] = [2, 110];
  kit.at({ ...at, z: at.z + h / 2 }, (k) => {
    k.add(card(w, h), { view: gardenRound(), glow: 1.3, still: true }, { y: deep });
    // The sides of the hole, then the frame, then each sash.
    for (const s of [-1, 1]) k.add(box(4, deep, h, 0.5), { ...paint, still: true }, { x: s * (w / 2 + 1), y: deep / 2 });
    k.add(box(w, deep, 4, 0.5), { ...paint, still: true }, { y: deep / 2, z: h / 2 + 1 });
    const bar = 34;
    const into = deep - 26;
    for (const s of [-1, 1]) k.add(box(bar, 34, h, 5), paint, { x: s * (w / 2 - bar / 2), y: into }).add(box(w, 34, bar, 5), paint, { y: into, z: s * (h / 2 - bar / 2) });
    const each = (w - 2 * bar) / leaves;
    for (let i = 0; i < leaves; i++) {
      const cx = -w / 2 + bar + each * (i + 0.5);
      for (const s of [-1, 1]) k.add(box(30, 40, h - 2 * bar, 6), paint, { x: cx + s * (each / 2 - 14), y: into - 12 }).add(box(each - 4, 40, 34, 6), paint, { x: cx, y: into - 12, z: s * (h / 2 - bar - 15) });
    }
    k.add(box(w + 90, deep + sill, 24, 6), paint, { y: (deep - sill) / 2 - 4, z: -h / 2 - 10 });
    k.add(box(w + 50, 14, 44, 4), paint, { y: -7, z: -h / 2 - 42 });
  });
}

/** A framed picture on a wall. */
function framed(kit: Kit, at: { x: number; y: number; z: number }, w: number, h: number, frame: string, paint: (pen: CanvasRenderingContext2D, w: number, h: number) => void) {
  kit.at(at, (k) => {
    const bar = Math.max(10, w * 0.05);
    for (const s of [-1, 1]) k.add(box(bar, 18, h, 2), { color: frame, rough: 0.5 }, { x: s * (w / 2 - bar / 2), y: -9 }).add(box(w, 18, bar, 2), { color: frame, rough: 0.5 }, { z: s * (h / 2 - bar / 2), y: -9 });
    k.add(card(w - bar, h - bar), { map: textureOf(canvasOf(384, (384 * h) / w, paint)), rough: 0.4, coat: 0.3, still: true }, { y: -5 });
  });
}

/** A picture's paper, its middle painted by `draw`. */
const matted = (tone: string, draw: (pen: CanvasRenderingContext2D, w: number, h: number) => void) => (pen: CanvasRenderingContext2D, w: number, h: number) => {
  pen.fillStyle = "#f6f1e6";
  pen.fillRect(0, 0, w, h);
  const edge = w * 0.13;
  pen.save();
  pen.translate(edge, edge);
  pen.beginPath();
  pen.rect(0, 0, w - 2 * edge, h - 2 * edge);
  pen.clip();
  pen.fillStyle = tone;
  pen.fillRect(0, 0, w, h);
  draw(pen, w - 2 * edge, h - 2 * edge);
  pen.restore();
};

const sprig = (tone: string) => (pen: CanvasRenderingContext2D, w: number, h: number) => {
  pen.strokeStyle = pen.fillStyle = tone;
  pen.lineWidth = w * 0.02;
  pen.beginPath();
  pen.moveTo(w * 0.5, h);
  pen.quadraticCurveTo(w * 0.42, h * 0.5, w * 0.54, h * 0.12);
  pen.stroke();
  for (let i = 0; i < 9; i++) {
    pen.save();
    pen.translate(w * (0.47 + i * 0.006), h * (0.86 - i * 0.082));
    pen.rotate((i % 2 ? 1 : -1) * 1.05);
    pen.beginPath();
    pen.ellipse(0, -h * 0.12, w * 0.05, h * 0.115, 0, 0, 7);
    pen.fill();
    pen.restore();
  }
};

const suns = (pen: CanvasRenderingContext2D, w: number, h: number) => {
  for (const [x, y, r, tone] of [[0.36, 0.36, 0.26, "#d9713f"], [0.64, 0.62, 0.3, "#31566b"], [0.42, 0.74, 0.16, "#e2b14a"]] as const) {
    pen.fillStyle = tone;
    pen.beginPath();
    pen.arc(w * x, h * y, w * r, 0, 7);
    pen.fill();
  }
};

type Cover = readonly [title: string, color: string, face?: string];
const [ATLAS, CHAIRS, COAST, FLOWERS]: Cover[] = [["World Atlas", "#23406b"], ["Modern Chairs", "#e9e2d2", "'Trebuchet MS', Arial, sans-serif"], ["Coastal Walks", "#dca233"], ["Wild Flowers", "#b8383b"]];

/** Books lying one on another, their backs to who looks: the lowest first. What comes back is how high they come. */
function pile(kit: Kit, books: ReadonlyArray<{ half: P3; turn: number; z: number }>, covers: readonly Cover[]): number {
  books.forEach(({ half, turn, z }, i) => {
    const [title, color, face] = covers[i]!;
    kit.at({ z, turn }, (k) => bookOf(title, face)(k, half, color));
  });
  return Math.max(...books.map(({ half, z }) => z + half[2]));
}

/** Books standing side by side to the right, their backs to who looks. */
const row = (kit: Kit, books: ReadonlyArray<{ half: P3; x: number }>, covers: readonly Cover[]) =>
  books.forEach(({ half, x }, i) => kit.at({ x, z: half[1], y: half[0], tip: 90, turn: 90 }, (k) => bookOf(covers[i]![0])(k, half, covers[i]![1])));

/** A pot of pencils, half white glaze and half bare clay. */
function pencils(kit: Kit) {
  kit.rest(72, 72);
  kit.add(turned([[0, 0], [35, 0, 3], [37, 4, 3], [37, 28]]), { color: "#b98662", rough: 0.75 });
  kit.add(turned([[37.2, 28], [37.6, 29, 0.6], [37.6, 95, 1.6], [36, 96, 1], [34, 95, 1.5], [34, 40], [0, 38]]), { color: "#f1ece1", rough: 0.3, coat: 0.4 });
  const tones = ["#2f8a5a", "#e2a72e", "#c23a37", "#3a6fb0", "#7a4fa3", "#26282e"];
  tones.forEach((tone, i) => {
    const a = (i / tones.length) * Math.PI * 2 + 0.4;
    kit.at({ x: Math.cos(a) * 15, y: Math.sin(a) * 15, z: 92 + (i % 3) * 7, tip: -Math.sin(a) * 9, roll: Math.cos(a) * 9 }, (k) => pencil(k, [3.6, 80], tone));
  });
}

/** A lamp on two sprung arms, enamelled, its shade looking down and forward. */
function readingLamp(kit: Kit, color: string) {
  const enamel = { color, rough: 0.32, coat: 0.5 };
  kit.rest(150, 150);
  kit.add(turned([[0, 0], [74, 0, 3], [76, 10, 6], [66, 19, 6], [20, 24, 6], [13, 34, 4], [13, 44], [0, 45]]), enamel);
  const [foot, elbow, head]: P3[] = [[0, 0, 44], [-70, 16, 250], [56, -26, 408]];
  for (const s of [-8, 8]) {
    kit.add(rod([[foot[0], foot[1] + s, foot[2]], [elbow[0], elbow[1] + s, elbow[2]]], 3.6), enamel);
    kit.add(rod([[elbow[0], elbow[1] + s, elbow[2]], [head[0], head[1] + s, head[2]]], 3.6), enamel);
  }
  for (const p of [foot, elbow, head]) kit.add(new THREE.CylinderGeometry(10, 10, 26, 24), { ...STEEL }, { x: p[0], y: p[1], z: p[2] });
  kit.add(rod([[-13, 3, 78], [-45, 9, 178]], (t) => 4.6 + Math.sin(t * 150) * 0.9, { steps: 90 }), STEEL);
  kit.at({ x: head[0] + 22, y: head[1] - 8, z: head[2] - 14, roll: 148, tip: 10 }, (k) => {
    k.add(turned([[0, -36], [17, -34, 5], [22, -8, 6], [66, 62, 14], [68, 72, 1], [66, 72, 1], [60, 60, 12], [20, -4], [0, -10]]), { ...enamel, thin: true });
    k.add(ball(20), { color: "#fff3d6", glow: 1.3 }, { z: 28 });
  });
}

/** A pot of glazed clay full of earth, and what has `grown` in it from there up. */
function pot(kit: Kit, { r, h, color }: { r: number; h: number; color: string }, grown: (kit: Kit) => void) {
  kit.rest(r * 1.7, r * 1.7);
  kit.add(turned([[0, 0], [r * 0.78, 0, 5], [r, h * 0.86, 16], [r, h, 2], [r * 0.9, h, 2], [r * 0.88, h - 8], [0, h - 8]]), { color, rough: 0.5, coat: 0.25 });
  kit.add(new THREE.CircleGeometry(r * 0.89, 28), { color: "#463225", rough: 1 }, { z: h - 7.5 });
  kit.at({ z: h - 8 }, grown);
}

/** A room's plant in its pot, on the floor or a table. */
const potted = (kit: Kit, { r, h, pot: glaze, ...plant }: { r: number; h: number; pot: string } & Parameters<typeof greenery>[1]) => pot(kit, { r, h, color: glaze }, (k) => greenery(k, plant));

/** What a part stands on: planed boards or a table's top, its grain along x. */
const top = (kit: Kit, { x0, x1, y0, y1, z, thick, r }: Slab, { rough = 0.55, ...paint }: Paint) => kit.add(cut(rounded(x1 - x0, y1 - y0, r), thick, 3), { rough, ...paint }, { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: z - thick - 0.05 });

/** How finely a board is drawn: a small part is looked at from near. */
const grainFor = (size: number) => (size < 110 ? 380 : 720);

function* desk(kit: Kit, room: Room, host?: MountedHost): Work<Place> {
  const { size } = room;
  const { top: slab, walls, things } = FURNITURE.desk(room);
  if (!host) {
    const oak = yield* wood(grainFor(size), { light: "#d6bb98", dark: "#a98660", grain: 0.95, seed: 7 });
    top(kit, slab, { map: oak, still: true });
  } else {
    const floorZ = -host.floorDropMm;
    kit.add(sheet(2 * walls.half, walls.y + REACH), { color: "#9c7e5d", rough: 0.85, still: true }, { y: (walls.y - REACH) / 2, z: floorZ });
  }
  const hole = things.window;
  yield;
  wall(kit, walls, {
    h: host ? 2300 + host.floorDropMm : 2300,
    from: host ? -host.floorDropMm : -300,
    paint: { color: "#cbd2be", rough: 0.9 },
    hole,
    ...(host ? { foot: { high: 90, color: "#efe8db" } } : {}),
  });
  yield;
  sash(kit, hole);
  for (const [s, wide] of [[-1, 190], [1, 170]] as const)
    for (let i = 0; i < 5; i++) kit.add(rod([[0, 0, 0], [3, 2, 480], [0, 0, 980]], 23, { steps: 10 }), { color: i % 2 ? "#d9d2c4" : "#e2dccf", rough: 0.95 }, { x: hole.at.x + s * (hole.w / 2 + 34 + (i * wide) / 5), y: walls.y - 44 + (i % 2) * 10, z: 24 });

  yield;
  kit.at(things.laptop.at, (k) => {
    k.rest(300, 206, { r: 10, fade: 20 });
    k.at({ z: 9.5 }, (l) => laptopOf(107)(l, [152, 106, 8], "#8f9aab"));
  });
  yield;
  kit.at(things.books.at, (k) => {
    k.rest(224, 156, { r: 4 });
    pile(k, things.books.books, [ATLAS!, CHAIRS!, COAST!, FLOWERS!]);
  });
  kit.at(things.pencil.at, (k) => k.rest(172, 4, { fade: 5, dark: 0.5 }).at({ z: 3.7, roll: 90 }, (p) => pencil(p, [3.7, 88], "#eeb02c")));
  yield;
  kit.at(things.pencils.at, pencils);
  yield;
  kit.at(things.lamp.at, (k) => readingLamp(k, "#2f6a52"));
  yield;
  kit.at(things.plant.at, (k) => potted(k, { r: 44, h: 72, tall: 130, wide: 88, color: "#5e9b4f", pot: "#e8e0d2" }));
  return { air: ["#fbf6ec", "#d9dccd", "#b3926c"], round: roomRound({ wall: "#cbd2be", ceiling: "#f0ece2", floor: "#a88460" }), sun: { from: [-0.62, -0.62, 1.15], color: "#fff0de", strength: 2.35 }, fill: 0.92, panes: SOFT_PANES };
}

/** Round fruit heaped in a bowl. */
function fruit(kit: Kit, r: number, bowl: string, fruits: string, size: number, inside = "#f7f3e8") {
  kit.rest(r * 1.05, r * 1.05);
  const h = r * 0.72;
  kit.add(turned([[0, 2], [r * 0.4, 2], [r * 0.42, 0, 1], [r * 0.46, 0, 1], [r * 0.5, h * 0.12, 6], [r * 0.9, h * 0.55, 40], [r, h, 1.6]], 56), { color: bowl, rough: 0.24, coat: 0.6 });
  kit.add(turned([[r, h, 1.6], [r - 3.4, h, 1.4], [r * 0.87, h * 0.58, 36], [r * 0.46, h * 0.17, 14], [0, h * 0.13]], 56), { color: inside, rough: 0.26, coat: 0.5 });
  const random = seeded(9);
  const lay = (ring: number, z: number, n: number, off: number) => {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + off;
      kit.at({ x: Math.cos(a) * ring, y: Math.sin(a) * ring, z, turn: random() * 360, tip: random() * 50 }, (k) => {
        k.add(ball(size * (0.94 + random() * 0.1), 0.9), { color: mixed(fruits, "#ffd36b", random() * 0.22), rough: 0.42, coat: 0.2 });
        k.add(new THREE.SphereGeometry(size * 0.1, 8, 6), { color: "#7b8a43", rough: 0.8 }, { z: size * 0.87 });
        if (random() > 0.45) k.add(leaf(size * 1.15, size * 0.55, 0.2), { color: "#4a7f3c", rough: 0.45, thin: true }, { z: size * 0.88, turn: random() * 360, tip: 14 });
      });
    }
  };
  lay(r * 0.54, h * 0.66, 6, 0.2);
  lay(r * 0.27, h * 0.66 + size * 1.15, 3, 0.7);
}

/** An enamel kettle, its spout to the right. */
function kettle(kit: Kit, color: string) {
  const enamel = { color, rough: 0.2, coat: 0.8 };
  kit.rest(170, 170);
  kit.add(turned([[0, 0], [84, 0, 4], [92, 10, 10], [88, 74, 40], [54, 128, 30], [40, 134, 2], [40, 137]], 56), enamel);
  kit.add(turned([[42, 136], [41, 141, 3], [20, 151, 14], [0, 153]], 40), enamel);
  kit.add(ball(10), { color: INK, rough: 0.4 }, { z: 160 });
  kit.add(rod([[68, 0, 44], [104, 0, 66], [122, 0, 108], [140, 0, 124]], (t) => 17 - t * 7.5), enamel);
  kit.add(rod([[-52, 0, 116], [-62, 0, 180], [-34, 0, 222], [34, 0, 222], [62, 0, 180], [52, 0, 116]], 3.6, { steps: 44 }), STEEL);
  kit.add(rod([[-42, 0, 219], [-20, 0, 225], [20, 0, 225], [42, 0, 219]], (t) => 7 + Math.sin(t * Math.PI) * 2), { color: "#7a4d2d", rough: 0.55 });
}

/** A two-slice toaster in cream enamel, its lever at the front. */
function toaster(kit: Kit, color: string) {
  kit.rest(280, 170, { r: 30 });
  const body = new THREE.Shape().moveTo(-138, 0).lineTo(138, 0).lineTo(138, 130).quadraticCurveTo(138, 178, 90, 178).lineTo(-90, 178).quadraticCurveTo(-138, 178, -138, 130).lineTo(-138, 0);
  kit.add(cut(body, 164, 12), { color, rough: 0.24, coat: 0.7 }, { y: 82, z: 14, tip: 90 });
  kit.add(box(262, 148, 16, 5), { color: INK, rough: 0.5 }, { z: 8 });
  kit.add(box(210, 100, 3, 1), STEEL, { z: 191.5 });
  for (const y of [-24, 24]) kit.add(box(178, 19, 2, 0.6), { color: "#15161a", rough: 0.9, still: true }, { y, z: 193 });
  kit.add(box(8, 3, 96, 1), { color: "#15161a", rough: 0.9 }, { x: 84, y: -82, z: 92 });
  kit.add(box(46, 26, 13, 5), STEEL, { x: 84, y: -96, z: 122 });
  kit.add(turned([[0, 0], [15, 0, 1], [14, 13, 3], [0, 14]]), STEEL, { x: 26, y: -82, z: 56, tip: 90 });
}

/** A loaf, baked dark and dusted, scored across its top. */
function loaf(kit: Kit) {
  kit.rest(176, 66, { r: 32 });
  // Its poles at its two ends, so that the scored top is even.
  const crust = new THREE.SphereGeometry(1, 72, 72).rotateZ(Math.PI / 2);
  const at = crust.getAttribute("position");
  const tones = new Float32Array(at.count * 3);
  const flour = noiseOf(6, 64, 64);
  for (let i = 0; i < at.count; i++) {
    const [x, y, z] = [at.getX(i), at.getY(i), at.getZ(i)];
    const along = x * 3 + y * 1.1;
    const scored = z > 0 && Math.abs(x) < 0.82 ? Math.max(0, 1 - Math.abs(along - Math.round(along)) * 5) * z : 0;
    at.setXYZ(i, x * 98 * (1 + 0.04 * (1 - z * z)), y * 46 * (1 - 0.12 * x * x), Math.max(-0.45, z) * 50 + scored * 4);
    const pale = scored * 0.85 + flour((x + 1) * 9, (y + 1) * 9) * 0.34 * Math.max(0, z + 0.2);
    new THREE.Color("#9c5a2a").lerp(new THREE.Color("#edcf9f"), Math.min(1, pale)).toArray(tones, i * 3);
  }
  crust.setAttribute("color", new THREE.BufferAttribute(tones, 3));
  crust.computeVertexNormals();
  kit.add(crust, { rough: 0.8 }, { z: 23 });
}

/** Wooden spoons and a whisk in a stoneware crock. */
function utensils(kit: Kit) {
  kit.rest(100, 100);
  kit.add(turned([[0, 0], [48, 0, 5], [54, 20, 16], [54, 120, 10], [57, 132, 2], [53, 133, 2], [50, 120], [50, 30], [0, 28]]), { color: "#e7ddca", rough: 0.4, coat: 0.3 });
  kit.add(turned([[54.3, 56], [54.5, 57, 0.4], [54.5, 78, 0.4], [54.3, 79]]), { color: "#5d87a3", rough: 0.4 });
  for (const [x, y, lean, tilt, long, wide, tone] of [[-18, 6, -11, 4, 262, 25, "#b57f4c"], [16, 12, 8, 7, 280, 21, "#8d5a34"], [4, -14, 3, -8, 244, 28, "#c99a63"]] as const)
    kit.at({ x, y, z: 32, roll: lean, tip: -tilt }, (k) => {
      k.add(rod([[0, 0, 0], [0, 0, long - 50]], (t) => 5.4 - t * 0.6), { color: tone, rough: 0.75 });
      k.add(ball(wide, 1.5).scale(1, 0.3, 1), { color: tone, rough: 0.75 }, { z: long - 30 });
    });
}

/** Plates in a pile. */
const plates = (kit: Kit, count: number, r: number, color: string) => {
  for (let i = 0; i < count; i++) kit.at({ z: 9 + i * 7 }, (k) => plate(k, [r, 9], color));
};

function* kitchen(kit: Kit, room: Room): Work<Place> {
  const { size } = room;
  const { top: slab, walls, things } = FURNITURE.kitchen(room);
  const beech = yield* wood(grainFor(size), { light: "#dbc09b", dark: "#ab8763", board: grainFor(size) / 9, gap: 0.6, varied: 0.3, grain: 0.85, seed: 17 });
  top(kit, slab, { map: beech, rough: 0.48, still: true });
  yield;
  const { map, relief } = tiles({ w: 150, h: 75, color: "#b9d8cf", grout: "#e8efe9" });
  wall(kit, walls, { h: 2200, from: -200, paint: { map, relief: { map: relief, by: 2.2 }, rough: 0.2 }, hole: things.window });
  yield;
  sash(kit, things.window);
  const oak = yield* wood(500, { light: "#b98a58", dark: "#7f5530", seed: 23 });
  yield;
  kit.at(things.shelf.at, (k) => {
    k.add(box(1500, 184, 30, 4), { map: oak, rough: 0.6 });
    k.at({ z: 15 }, (s) => {
      s.at({ x: -430 }, (p) => plates(p, 6, 108, "#eef0ea"));
      s.at({ x: -180, z: 8 }, (p) => plates(p, 4, 92, "#7fb0a0"));
      for (const [x, tone] of [[40, "#d8a13c"], [170, "#c9584a"], [300, "#e9e3d5"], [430, "#4d7fa6"]] as const) s.at({ x, z: 44, turn: 20 }, (p) => mug(p, [40, 44], tone));
    });
  });
  yield;
  kit.at(things.fruit.at, (k) => fruit(k, 104, "#f3ead8", "#ee8420", 33));
  yield;
  kit.at(things.toaster.at, (k) => toaster(k, "#efe4c6"));
  yield;
  kit.at(things.bread.at, (k) => {
    k.rest(140, 140);
    k.at({ z: 10 }, (p) => plate(p, [122, 10], "#f4f3ee"));
    k.at({ z: 9, turn: -16 }, loaf);
  });
  yield;
  kit.at(things.kettle.at, (k) => kettle(k, "#d2574a"));
  yield;
  kit.at(things.utensils.at, utensils);
  kit.at(things.tap.at, (k) => k.add(turned([[0, 0], [26, 0, 2], [24, 14, 4], [13, 20, 4], [13, 60]]), STEEL).add(rod([[0, 0, 40], [0, 0, 250], [0, -30, 318], [0, -100, 330], [0, -150, 280], [0, -152, 240]], 10, { steps: 44 }), STEEL));
  yield;
  return { air: ["#fbf8f0", "#dfe7e0", "#bb9a74"], round: roomRound({ wall: "#cfe0d8", ceiling: "#f6f3ea", floor: "#b5916a" }), sun: { from: [-0.86, -0.34, 1.05], color: "#ffecd0", strength: 2.6 }, fill: 0.9, panes: SOFT_PANES };
}

/** A cushion, `side` across, standing on its edge and leaning back. */
function cushion(kit: Kit, side: number, color: string) {
  const made = new THREE.BoxGeometry(side, side * 0.34, side, 18, 6, 18);
  const at = made.getAttribute("position");
  for (let i = 0; i < at.count; i++) {
    const [u, v] = [(at.getX(i) / side) * 2, (at.getZ(i) / side) * 2];
    const full = Math.max(0, (1 - u ** 4) * (1 - v ** 4)) ** 0.55;
    const drawn = 1 - 0.07 * (1 - Math.abs(u * v));
    at.setXYZ(i, at.getX(i) * (Math.abs(v) > 0.98 || Math.abs(u) > 0.98 ? drawn : 0.98), at.getY(i) * (0.06 + full * 0.94), at.getZ(i) * (Math.abs(v) > 0.98 || Math.abs(u) > 0.98 ? drawn : 0.98));
  }
  made.computeVertexNormals();
  kit.add(made, { color, rough: 0.95 });
}

function* table(kit: Kit, room: Room, host?: MountedHost): Work<Place> {
  const { hx, hy, size } = room;
  const { top: slab, boards: [mat], walls, floor: down, things } = FURNITURE.table(room);
  const floorZ = host ? -host.floorDropMm : down;
  if (!host) {
    const walnut = yield* wood(grainFor(size), { light: "#9c7355", dark: "#634432", grain: 1, seed: 31 });
    top(kit, slab, { map: walnut, rough: 0.4, coat: 0.25 });
    for (const x of [-hx - 430, hx + 430]) for (const y of [-hy - 490, slab.y1 - 130]) kit.add(turned([[0, floorZ], [13, floorZ, 2], [24, -34], [0, -34]]), { map: walnut, rough: 0.45 }, { x, y });
  }
  const wallY = walls.y;
  kit.add(sheet(2 * walls.half, wallY + REACH), { color: "#a07a56", rough: 0.8, still: true }, { y: (wallY - REACH) / 2, z: floorZ });
  const rug = yield* mottled(400, { light: "#e9dfcc", dark: "#cdbfa6", grain: 5, weave: true });
  kit.add(inMm(sheet(mat!.x1 - mat!.x0, mat!.y1 - mat!.y0)), { map: rug, rough: 1, still: true }, { x: (mat!.x0 + mat!.x1) / 2, y: (mat!.y0 + mat!.y1) / 2, z: floorZ + 6 });
  yield;
  wall(kit, walls, { h: 3000, from: floorZ, paint: { color: "#d9c5ae", rough: 0.95 }, foot: { high: 90, color: "#efe8db" } });
  // The sofa: its foot, its seat in two, its back in two, its arms.
  const cloth = { map: yield* mottled(220, { light: "#8fa79f", dark: "#74908a", grain: 2.6, weave: true, seed: 13 }), rough: 0.97 };
  yield;
  kit.at(things.sofa.at, (k) => {
    k.add(box(2100, 860, 190, 40), cloth, { y: 430, z: 210 });
    for (const x of [-1, 1]) {
      k.add(box(880, 700, 170, 58), cloth, { x: x * 444, y: 340, z: 372 });
      k.add(box(870, 220, 460, 88), cloth, { x: x * 442, y: 690, z: 640, tip: -11 });
      k.add(box(210, 860, 420, 82), cloth, { x: x * 990, y: 430, z: 400 });
      for (const y of [80, 780]) k.add(turned([[0, 0], [16, 0, 2], [24, 116]]), { color: "#6b4528", rough: 0.6 }, { x: x * 930, y });
    }
    for (const [x, z, side, tone, turn, lean] of [[-690, 650, 400, "#d98f52", 12, -16], [-390, 630, 360, "#efe3cc", -6, -20], [660, 640, 400, "#c25b4c", -14, -18]] as const) k.at({ x, y: 470, z, turn, tip: lean }, (c) => cushion(c, side, tone));
  });
  yield;
  framed(kit, { x: -520, y: wallY, z: 900 }, 520, 680, "#3a2c22", matted("#e8dcc4", suns));
  yield;
  framed(kit, { x: 130, y: wallY, z: 940 }, 440, 580, "#b88a52", matted("#dfe6d8", sprig("#4b6b4e")));
  yield;
  framed(kit, { x: 660, y: wallY, z: 880 }, 380, 480, "#ece7dd", matted("#cfdcea", hills));
  kit.at({ x: 1480, y: things.sofa.at.y + 420, z: down }, (k) => {
    k.add(turned([[0, 0], [140, 0, 4], [140, 18, 6], [16, 26, 8], [11, 60], [11, 1360]]), BRASS);
    k.add(turned([[210, 1290], [140, 1590]]), { color: "#ffe9bf", glow: 0.98, thin: true });
  });
  kit.at({ x: -1350, y: things.sofa.at.y + 560, z: down }, (k) => potted(k, { r: 150, h: 300, tall: 880, wide: 480, color: "#4d8449", pot: "#e4d8c3", broad: 0.3, leaves: 34 }));

  yield;
  kit.at(things.candle.at, (k) => {
    k.rest(214, 150, { r: 4 });
    const z = pile(k, things.candle.books, [COAST!, ATLAS!]);
    k.at({ z, x: -14 }, (c) => {
      c.add(turned([[0, 0], [34, 0, 4], [36, 8, 5], [36, 56, 3], [33, 57, 1.4], [32, 44], [0, 43]]), { color: "#e6d9c4", rough: 0.35, coat: 0.3 });
      c.add(rod([[0, 0, 40], [0, 0, 51]], 0.9), { color: INK, rough: 1 });
      c.add(ball(4.6, 2), { color: "#ffc766", glow: 1.5 }, { z: 60 });
    });
  });
  yield;
  kit.at(things.vase.at, (k) => {
    k.rest(100, 100);
    k.add(turned([[0, 0], [38, 0, 4], [60, 60, 40], [30, 142, 34], [24, 168, 6], [28, 176, 2], [25, 177, 1], [20, 160], [0, 158]]), { color: "#5d7f93", rough: 0.3, coat: 0.6 });
    const random = seeded(18);
    for (let i = 0; i < 7; i++) {
      const [a, out, high] = [i * 0.9, 60 + random() * 70, 330 + random() * 110];
      const stem: P3[] = [[0, 0, 150], [Math.cos(a) * out * 0.3, Math.sin(a) * out * 0.3, 240], [Math.cos(a) * out, Math.sin(a) * out, high]];
      k.add(rod(stem, 1.3, { around: 6 }), { color: "#6d7d4e", rough: 0.8 });
      for (let j = 0; j < 9; j++) {
        const t = 0.42 + j * 0.068;
        const p = new THREE.QuadraticBezierCurve3(...stem.map((q) => new THREE.Vector3(...q))  as [THREE.Vector3, THREE.Vector3, THREE.Vector3]).getPoint(Math.min(1, t));
        k.add(leaf(36, 17, 0.2), { color: mixed("#7c9a62", "#b9c98f", random()), rough: 0.6, thin: true }, { x: p.x, y: p.y, z: p.z, turn: j * 137 + i * 40, tip: 24 });
      }
    }
  });
  yield;
  kit.at(things.mug.at, (k) => {
    k.rest(74, 74);
    k.add(cut(rounded(98, 98, 14), 5, 1.4), { color: "#c99b68", rough: 0.85 });
    k.at({ z: 5 + 44 }, (m) => mug(m, [40, 44], "#d9cdb8"));
  });
  return { air: ["#fbf4e8", "#e3d4c2", "#9d7654"], round: roomRound({ wall: "#d9c5ae", ceiling: "#f3ebdd", floor: "#a07a56" }), sun: { from: [-0.72, -0.6, 1.1], color: "#fff0de", strength: 2.4 }, fill: 0.88, panes: SOFT_PANES };
}

const HANDLE = { color: "#c8372f", rough: 0.35, coat: 0.4 };

/** What hangs on the board over a workbench: each drawn about where it hangs, down from z = 0. */
const HUNG: ReadonlyArray<readonly [wide: number, draw: (kit: Kit) => void]> = [
  [
    130,
    (kit) => {
      // A claw hammer, hung by its head.
      kit.add(rod([[0, 0, -8], [2, 0, -130], [0, 0, -262]], (t) => 11 + Math.sin(t * 5.4) * 2.2, { flat: 0.8 }), { color: "#c9945a", rough: 0.6 });
      kit.add(rod([[0, 0, -172], [0, 0, -258]], (t) => 14 - t * 1.4, { flat: 0.85 }), { color: "#26394d", rough: 0.7 });
      kit.add(rod([[34, 0, 0], [54, 0, 0]], 15), STEEL).add(rod([[-20, 0, 2], [34, 0, 0]], 12), STEEL);
      for (const s of [-6, 6]) kit.add(rod([[-18, s, 2], [-42, s * 1.4, -4], [-60, s * 1.8, -22]], (t) => 8 - t * 5), STEEL);
    },
  ],
  [
    46,
    (kit) => {
      kit.add(rod([[0, 0, 0], [0, 0, -92]], (t) => 14 - Math.sin(t * Math.PI) * 2.6), HANDLE).add(rod([[0, 0, -92], [0, 0, -210]], 3.4), STEEL);
      kit.add(turned([[14.2, -30], [14.4, -29], [14.4, -22], [14.2, -21]]), { color: INK, rough: 0.6 });
    },
  ],
  [46, (kit) => void kit.add(rod([[0, 0, 0], [0, 0, -80]], (t) => 12.5 - Math.sin(t * Math.PI) * 2.4), { color: "#e3a42d", rough: 0.35, coat: 0.4 }).add(rod([[0, 0, -80], [0, 0, -172]], 2.8), STEEL)],
  [
    92,
    (kit) => {
      // Pliers, their jaws up.
      for (const s of [-1, 1]) {
        kit.add(rod([[s * -3, 0, -62], [s * 14, 0, -92], [s * 24, 0, -150], [s * 15, 0, -206]], (t) => 7.4 + Math.sin(t * Math.PI) * 1.6), { color: "#2d6ca8", rough: 0.45, coat: 0.2 });
        kit.add(rod([[s * 5, 0, 0], [s * 8, 0, -34], [s * 4, 0, -64]], (t) => 4.6 + t * 5), STEEL);
      }
      kit.add(rod([[0, -9, -60], [0, 9, -60]], 6.4), { ...STEEL, color: "#8d929b" });
    },
  ],
  [
    150,
    (kit) => {
      // A wrench of each size, side by side.
      [0, 34, 64, 92].forEach((x, i) => {
        const [long, w] = [210 - i * 34, 12 - i * 1.7];
        kit.at({ x: x - 46 }, (k) => {
          k.add(box(w, 5, long - 30, 2), STEEL, { z: -long / 2 });
          k.add(new THREE.TorusGeometry(w * 0.86, w * 0.36, 10, 26).rotateX(Math.PI / 2), STEEL, { z: -w * 0.6 });
          k.add(new THREE.TorusGeometry(w * 0.9, w * 0.42, 10, 26, Math.PI * 1.4).rotateZ(Math.PI * 0.8).rotateX(Math.PI / 2), STEEL, { z: -long + w * 0.4 });
        });
      });
    },
  ],
  [
    330,
    (kit) => {
      // A handsaw, its blade level.
      const blade = new THREE.Shape().moveTo(-60, 6).lineTo(190, -14).lineTo(190, -40);
      for (let x = 190; x > -60; x -= 7) blade.lineTo(x - 3.5, -40 - ((190 - x) / 250) * 44 - 5).lineTo(x - 7, -40 - ((190 - x + 7) / 250) * 44);
      kit.add(cut(blade, 1.6, 0.2), { ...STEEL, rough: 0.36 }, { tip: 90 });
      const grip = new THREE.Shape().moveTo(-40, 12).quadraticCurveTo(-100, 34, -140, 2).quadraticCurveTo(-152, -46, -122, -92).lineTo(-44, -84).lineTo(-40, 12);
      grip.holes.push(new THREE.Path().moveTo(-76, -8).quadraticCurveTo(-112, 4, -118, -20).quadraticCurveTo(-116, -56, -100, -66).lineTo(-78, -60).lineTo(-76, -8));
      kit.add(cut(grip, 20, 5), { color: "#b27a45", rough: 0.55 }, { y: 10, tip: 90 });
    },
  ],
  [
    120,
    (kit) => {
      // A roll of tape.
      kit.add(new THREE.TorusGeometry(38, 13, 18, 48).rotateX(Math.PI / 2).scale(1, 1, 1), { color: "#e9c34f", rough: 0.4 }, { z: -44 });
      kit.add(turned([[30, -14], [30, 14]]), { color: "#d8c39d", rough: 0.9, thin: true }, { z: -44, tip: 90 });
    },
  ],
];

function* workbench(kit: Kit, room: Room, host?: MountedHost): Work<Place> {
  const { hx, hy, size } = room;
  const { top: slab, walls, things } = FURNITURE.workbench(room);
  const y = slab.y1;
  if (!host) {
    const maple = yield* wood(grainFor(size), { light: "#d8bc95", dark: "#a5825c", board: grainFor(size) / 5, gap: 0.8, varied: 0.34, grain: 1.05, seed: 41 });
    top(kit, slab, { map: maple, rough: 0.62, still: true });
    for (let i = -6; i <= 6; i++) if (Math.abs(i * 150) > hx + 30) kit.add(new THREE.CircleGeometry(9.5, 26), { color: "#2a1c11", rough: 1, still: true }, { x: i * 150, y: hy * 0.5 + 70, z: 0.12 });
  } else {
    const floorZ = -host.floorDropMm;
    kit.add(sheet(2 * walls.half, walls.y + REACH), { color: "#7f7970", rough: 0.9, still: true }, { y: (walls.y - REACH) / 2, z: floorZ });
  }
  // The board the tools hang on: holes at 25 mm.
  const pegs = textureOf(
    canvasOf(256, 256, (pen, w) => {
      pen.fillStyle = "#e4dccb";
      pen.fillRect(0, 0, w, w);
      for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
        pen.fillStyle = "#fbf6ea";
        pen.beginPath();
        pen.arc((i + 0.5) * 64, (j + 0.5) * 64 + 2, 8.5, 0, 7);
        pen.fill();
        pen.fillStyle = "#5d5141";
        pen.beginPath();
        pen.arc((i + 0.5) * 64, (j + 0.5) * 64, 8, 0, 7);
        pen.fill();
      }
    }),
    100,
  );
  yield;
  wall(kit, walls, { h: 2300, from: -300, paint: { color: "#a9b4b3", rough: 0.95 } });
  const [bw, bh, low] = [1700, 900, 70];
  kit.add(inMm(card(bw, bh)), { map: pegs, rough: 0.8, still: true }, { y: y - 1, z: low + bh / 2 });
  const pine = { color: "#b98853", rough: 0.65 };
  for (const s of [-1, 1]) kit.add(box(34, 24, bh + 60, 3), pine, { x: (s * (bw + 30)) / 2, y: y - 2, z: low + bh / 2 }).add(box(bw + 60, 24, 34, 3), pine, { y: y - 2, z: low + bh / 2 + (s * (bh + 30)) / 2 });
  // Hung in rows, the lowest over the bench where a small part's picture still shows it.
  const hang = (x: number, z: number, i: number) =>
    kit.at({ x, y: y - 17, z }, (k) => {
      k.add(rod([[0, 14, 6], [0, -10, 6], [0, -12, 12]], 2, { straight: true, steps: 12 }), STEEL);
      HUNG[i % HUNG.length]![1](k);
    });
  let x = -bw / 2 + 110;
  for (const i of [6, 0, 1, 2, 4, 3, 1, 5, 0, 2]) {
    const w = HUNG[i]![0];
    if (x + w > bw / 2 - 40) break;
    hang(x + w / 2, low + 306, i);
    x += w + 44;
  }
  yield;
  x = -bw / 2 + 160;
  for (const i of [5, 3, 4, 2, 1, 0, 6, 3]) {
    const w = HUNG[i]![0];
    if (x + w > bw / 2 - 40) break;
    hang(x + w / 2, low + 660, i);
    x += w + 60;
  }
  // On the bench: a mat, a spool, a jar of brushes, a clamp and a screwdriver put down.
  yield;
  kit.at(things.spool.at, (k) => {
    k.rest(170, 60, { r: 20 });
    k.at({ z: 100, tip: 90 }, (s) => {
      for (const z of [-32, 28]) s.add(turned([[27, z], [99, z, 1], [100, z + 2, 1], [99, z + 4, 1], [27, z + 4]], 64), { color: "#e7e3da", rough: 0.4 });
      s.add(turned([[78, -28], [80, -26], [80, 26], [78, 28]], 64), { color: "#2f8f8a", rough: 0.35 });
      s.add(turned([[27, 32], [27, -32]], 40), { color: "#cfcac0", rough: 0.6, thin: true });
      for (let i = -12; i <= 12; i++) s.add(new THREE.TorusGeometry(80.2, 1.05, 6, 64), { color: "#2f8f8a", rough: 0.35 }, { z: i * 2.12 });
    });
  });
  kit.at(things.brushes.at, (k) => {
    k.rest(84, 84);
    k.add(turned([[0, 0.6], [40, 0.6, 4], [43, 10, 5], [43, 92, 10], [37, 104, 4], [37, 114]]), { color: "#d9ebee", rough: 0.08, glass: 0.18 });
    const tones = ["#c8372f", "#e3a42d", "#2d6ca8", "#7a4d2d", "#3b7d55"];
    tones.forEach((tone, i) => {
      const a = i * 1.26;
      k.at({ x: Math.cos(a) * 16, y: Math.sin(a) * 16, z: 6, tip: -Math.sin(a) * 9, roll: Math.cos(a) * 9 }, (b) => {
        b.add(rod([[0, 0, 0], [0, 0, 130]], (t) => 3.4 + t * 2), { color: tone, rough: 0.5 });
        b.add(turned([[5.6, 128], [7, 134], [7, 148], [6.6, 149]]), STEEL).add(turned([[6.4, 148], [7, 162, 6], [2, 184], [0, 186]]), { color: "#d8bd8d", rough: 0.95 });
      });
    });
  });
  kit.at(things.screwdriver.at, (k) => {
    k.add(rod([[-104, 0, 0], [-10, 0, 0]], (t) => 13 - Math.sin(t * Math.PI) * 2.4), HANDLE).add(rod([[-10, 0, 0], [108, 0, 0]], 3.2), STEEL);
    k.at({ z: -13 }, (s) => s.rest(98, 14, { x: -56, fade: 8 }).rest(112, 3, { x: 50, fade: 10, dark: 0.26 }));
  });
  yield;
  kit.at(things.vise.at, (k) => {
    // A bench vise.
    const iron = { color: "#3c6a8c", rough: 0.45, coat: 0.3 };
    k.rest(150, 190, { r: 16 });
    k.add(box(130, 170, 22, 6), iron, { z: 11 }).add(box(84, 96, 74, 14), iron, { y: 24, z: 56 });
    k.add(box(130, 30, 60, 6), iron, { y: -36, z: 112 }).add(box(130, 34, 60, 6), iron, { y: 34, z: 112 }).add(box(60, 170, 44, 8), iron, { y: 0, z: 76 });
    for (const s of [-20, 18]) k.add(box(118, 6, 26, 1), STEEL, { y: s, z: 126 });
    k.add(rod([[0, -60, 78], [0, -110, 78]], 11), STEEL).add(rod([[-70, -104, 78], [70, -104, 78]], 5), STEEL);
  });
  return { air: ["#f7f5ee", "#cdd3d1", "#b8946b"], round: roomRound({ wall: "#a9b4b3", ceiling: "#e8e6de", floor: "#8d8478" }), sun: { from: [-0.6, -0.66, 1.2], color: "#fff0de", strength: 2.35 }, fill: 0.9, panes: SOFT_PANES };
}

/** A white picket fence along x, its foot at z = 0. */
function fence(kit: Kit, long: number, tall: number) {
  const white = { color: "#f3f2ec", rough: 0.6, still: true };
  const [wide, pitch] = [66, 98];
  for (const z of [0.26, 0.76]) kit.add(box(long, 26, 62, 4), white, { y: 24, z: tall * z });
  const picket = new THREE.Shape().moveTo(-wide / 2, 0).lineTo(wide / 2, 0).lineTo(wide / 2, tall - 44).lineTo(0, tall).lineTo(-wide / 2, tall - 44).lineTo(-wide / 2, 0);
  for (let x = -long / 2; x <= long / 2; x += pitch) kit.add(cut(picket, 18, 3), white, { x, y: 9, tip: 90 });
}

const BLOOMS = [["#e36aa6", "#f4a2c6"], ["#d9443f", "#f0705c"], ["#ffffff", "#f6ecd2"], ["#f1b73c", "#f8d777"], ["#9f78d6", "#c3a5ec"]];

/** Flowers of one kind among their leaves about `x`, as they stand in a bed before a fence `tall` high. */
function clump(kit: Kit, random: () => number, x: number, tall: number) {
  const at = x + random() * 70;
  const high = tall * (0.5 + random() * 0.42);
  const [tone, light] = BLOOMS[Math.floor(random() * BLOOMS.length)]!;
  for (let i = 0; i < 46; i++) {
    const up = random();
    const p = { x: at + (random() + random() - 1) * 150, y: -70 - random() * 130, z: high * up };
    kit.add(leaf(92 + random() * 50, 34, 0.3, 0.25, true), { color: mixed("#3f7a37", "#8dbb5c", random()), rough: 0.7, thin: true, still: true }, { ...p, turn: random() * 360, tip: 20 + random() * 45 });
  }
  for (let i = 0; i < 11; i++) {
    const p = { x: at + (random() + random() - 1) * 140, y: -100 - random() * 110, z: high * (0.72 + random() * 0.42), tip: 24 };
    kit.at(p, (k) => {
      for (let j = 0; j < 6; j++) k.add(leaf(27, 21, 0.3, 0.25, true), { color: mixed(tone!, light!, random()), rough: 0.75, thin: true, still: true }, { turn: j * 60, tip: 16 });
      k.add(new THREE.SphereGeometry(7, 7, 5), { color: "#e9b93a", rough: 0.9, still: true }, { z: 3 });
    });
  }
}

function* garden(kit: Kit, room: Room): Work<Place> {
  const { hx } = room;
  const { top: slab, walls, floor: lawn, things } = FURNITURE.garden(room);
  const cedar = yield* wood(PLANK * 6, { light: "#b59173", dark: "#735443", board: PLANK, gap: 7, varied: 0.42, grain: 1.35, seed: 53 });
  top(kit, slab, { map: cedar, rough: 0.72 });
  kit.add(inMm(sheet(16000, 16000)), { map: yield* mottled(700, { light: "#6f9f48", dark: "#527f36", grain: 13, seed: 55 }), rough: 1, still: true }, { y: 2000, z: lawn });
  const post = { color: "#8d6c54", rough: 0.75 };
  for (const x of [-hx - 640, hx + 640]) for (const y of [slab.y0 + 140, slab.y1 - 140]) kit.add(box(84, 84, -lawn - 40, 5), post, { x, y, z: (lawn - 40) / 2 });
  yield;
  // The fence goes round three sides of it.
  const [across, long, tall] = [{ y: walls.y, z: lawn }, 2 * walls.half, 980];
  kit.at(across, (k) => fence(k, long, tall));
  for (const s of [-1, 1]) {
    yield;
    kit.at({ x: (s * long) / 2, y: across.y - long / 2, z: lawn, turn: s * -90 }, (k) => fence(k, long, tall));
  }
  const random = seeded(63);
  for (let x = -long / 2, n = 0; x < long / 2; x += 150, n++) {
    if (n % 5 === 0) yield;
    kit.at(across, (k) => clump(k, random, x, tall));
  }
  kit.at(things.drink.at, (k) => {
    k.rest(58, 58, { dark: 0.3 });
    k.at({ z: 62 }, (g) => {
      g.add(turned([[0, -62], [29, -62, 3], [36, 62, 0.8], [34.2, 62, 0.8], [27.6, -51, 5], [0, -51]], 56), { color: "#bfe0e2", rough: 0.05, glass: 0.17 });
      g.add(turned([[0, -50.5], [28, -50.5], [32, 14, 1], [0, 14]], 48), { color: "#f3e9a8", rough: 0.1, glass: 0.36 });
    });
  });
  yield;
  kit.at(things.fruit.at, (k) => fruit(k, 100, "#5fa592", "#f4cf2f", 32));
  yield;
  kit.at(things.flowers.at, (k) => {
    // A cream jug with garden flowers.
    k.rest(110, 110);
    k.add(turned([[0, 0], [46, 0, 5], [62, 60, 46], [48, 150, 40], [44, 186, 16], [54, 214, 3], [51, 215, 1], [41, 186, 14], [40, 150], [0, 148]]), { color: "#f3ead3", rough: 0.26, coat: 0.6 });
    k.add(rod([[-44, 0, 184], [-84, 0, 178], [-92, 0, 122], [-56, 0, 74]], 6.4, { flat: 1.4 }), { color: "#f3ead3", rough: 0.26, coat: 0.6 });
    const random = seeded(27);
    for (let i = 0; i < 24; i++) {
      const [a, up] = [i * 2.4, random()];
      const p: P3 = [Math.cos(a) * (18 + (1 - up) * 68), Math.sin(a) * (18 + (1 - up) * 62), 232 + up * 74];
      k.add(rod([[0, 0, 190], p], 1.4, { around: 6 }), { color: "#5a8a45", rough: 0.8 });
      const tone = ["#e36aa6", "#f4a2c6", "#ffffff", "#f1b73c", "#a983d8"][i % 5]!;
      for (let j = 0; j < 7; j++) k.add(leaf(17, 11, 0.3), { color: mixed(tone, "#ffffff", random() * 0.25), rough: 0.7, thin: true }, { x: p[0], y: p[1], z: p[2], turn: j * 51, tip: 24 });
      k.add(ball(4.6, 0.7), { color: "#e9b93a", rough: 0.9 }, { x: p[0], y: p[1], z: p[2] + 2 });
      k.add(leaf(46, 18, 0.2), { color: mixed("#4f8a3f", "#86b765", random()), rough: 0.6, thin: true }, { x: p[0] * 0.5, y: p[1] * 0.5, z: 214 + up * 30, turn: a * 57, tip: 30 });
    }
  });
  kit.at(things.plant.at, (k) => {
    k.rest(96, 96);
    potted(k, { r: 60, h: 98, tall: 190, wide: 118, color: "#6aa84f", pot: "#cf7f55", seed: 8 });
  });
  yield;
  kit.at(things.trowel.at, (k) => {
    k.rest(180, 26, { r: 10, fade: 9 });
    k.add(rod([[-104, 0, 13], [-14, 0, 13]], (t) => 11.5 + Math.sin(t * Math.PI) * 2.6), { color: "#c98f52", rough: 0.55 });
    k.add(rod([[-14, 0, 13], [14, 0, 15], [30, 0, 8]], 4), STEEL);
    const blade = new THREE.Shape().moveTo(0, -24).lineTo(66, -25).quadraticCurveTo(108, -16, 116, 0).quadraticCurveTo(108, 16, 66, 25).lineTo(0, 24).quadraticCurveTo(-6, 0, 0, -24);
    k.add(cut(blade, 2.4, 0.6), STEEL, { x: 26, z: 3 });
  });
  yield;
  return {
    round: gardenRound(),
    air: ["#dcebff", "#f1f1e4", "#a58566"],
    sun: { from: [-0.7, -0.44, 1.15], color: "#fff0cf", strength: 2.9 },
    fill: 0.95,
    panes: [
      { at: [0, 0, 6], w: 7, h: 7, bright: 1.5, color: "#cfe4ff" },
      { at: [-3.2, -2.6, 4.6], w: 1.5, h: 1.5, bright: 16, color: "#fff3d8" },
    ],
  };
}

function* playroom(kit: Kit, room: Room): Work<Place> {
  const { hx, hy } = room;
  const { walls, things } = FURNITURE.playroom(room);
  const floor = yield* wood(900, { light: "#d0aa80", dark: "#a47c56", board: 90, gap: 1, ends: true, varied: 0.34, grain: 0.7, seed: 61 });
  // What stands off the mat stands on this, and what is pushed off it is still as good as on it.
  const ground = things.toys.at.z;
  const wallY = walls.y;
  kit.add(inMm(sheet(2 * walls.half, wallY + REACH)), { map: floor, rough: 0.5, still: true }, { y: (wallY - REACH) / 2, z: ground });
  // The mat, wide enough to be pushed along on.
  const [mw, md] = [Math.max(1500, 2 * hx + 760), Math.max(900, 2 * hy + 620)];
  const [cloth, cream] = [yield* woven(96, { light: "#a5c8d6", dark: "#86b1c3", thread: 3.2, seed: 71 }), yield* woven(96, { light: "#f4ecdc", dark: "#d9ccb3", thread: 3.2, seed: 72 })];
  const lay = (inset: number, { map, relief }: typeof cloth, z: number, r: number) =>
    kit.add(cut(rounded(mw - 2 * inset, md - 2 * inset, r), 2, 0.8), { map, relief: { map: relief, by: 1 }, rough: 0.98, still: true }, { y: 60, z: z - 2 });
  lay(0, cloth, -0.6, 70);
  lay(62, cream, -0.3, 44);
  lay(104, cloth, -0.02, 26);
  yield;
  kit.at(things.blocks.at, (k) => {
    const [a, b, c] = [21, 21, 21];
    k.rest(100, 48, { r: 6 });
    k.at({ x: -25, z: a, turn: 12 }, (n) => blockOf("ACK")(n, [a, a, a], "#e2ae33"));
    k.at({ x: 25, y: 5, z: b, turn: -9 }, (n) => blockOf("BOZ")(n, [b, b, b], "#3c78b4"));
    k.at({ x: -2, y: 2, z: 3 * c, turn: 21 }, (n) => blockOf("AEM")(n, [c, c, c], "#c8363a"));
  });
  kit.at(things.rings.at, (k) => {
    // Rings on a peg, the largest lowest.
    k.rest(124, 124);
    k.add(turned([[0, 0], [66, 0, 4], [66, 9, 4], [0, 10]]), { color: "#e9d5b0", rough: 0.6 });
    const gloss = { rough: 0.28, coat: 0.5 };
    // Each lies on the one under it, a ball on the last: where two round things touch, their middles are as far apart as both are thick.
    const lies = (z: number, r: number, R: number, r2: number, R2: number) => z + Math.sqrt((r + r2) ** 2 - (R - R2) ** 2);
    let [z, R, r] = [10 + 13, 43, 13];
    ["#c8363a", "#e58b35", "#e6be3a", "#4c9c5b", "#3c78b4"].forEach((color, i) => {
      if (i) [z, R, r] = [lies(z, r, R, r - 0.9, R - 5.4), R - 5.4, r - 0.9];
      k.add(new THREE.TorusGeometry(R, r, 18, 48), { color, ...gloss }, { z });
    });
    const knob = lies(z, r, R, 15, 0);
    k.add(rod([[0, 0, 6], [0, 0, knob]], 8), { color: "#e9d5b0", rough: 0.6 }).add(ball(15), { color: "#c8363a", ...gloss }, { z: knob });
  });
  kit.at(things.ball.at, (k) => toyBall(k, [33], "#2f9e52"));
  kit.at({ ...things.ball.at, z: 0 }, (k) => k.rest(20, 20, { fade: 18, dark: 0.55 }));
  kit.at(things.boxes.at, (k) => {
    k.rest(330, 230, { r: 8, fade: 20 });
    k.add(box(330, 230, 70, 9), { color: "#7d58b8", rough: 0.85 }, { z: 35 });
    k.add(box(200, 226, 66, 9), { color: "#d9688f", rough: 0.85 }, { x: 60, z: 103 });
  });
  // Across the room, a shelf of toys against the wall.
  yield;
  wall(kit, walls, { h: 2900, from: ground, paint: { color: "#e6dac6", rough: 0.95 }, foot: { high: 110, color: "#f6f1e6" } });
  const birch = { map: yield* wood(600, { light: "#e6cda3", dark: "#cba878", grain: 0.6, seed: 63 }), rough: 0.6 };
  const [w, h, d] = [1560, 760, 380];
  const toys = things.toys.at;
  yield;
  kit.at(toys, (k) => {
    for (const z of [30, h / 2, h]) k.add(box(w, d, 26, 4), birch, { z });
    for (const x of [-w / 2, -w / 6, w / 6, w / 2]) k.add(box(26, d, h, 4), birch, { x, z: h / 2 });
    k.add(card(w, h), { color: "#d8bd93", rough: 0.9, still: true }, { y: d / 2 - 4, z: h / 2 });
    [["#e2ae33", -1, 0], ["#3c78b4", 0, 0], ["#c8565a", 1, 0], ["#5aa06a", 1, 1]].forEach(([tone, i, j]) => {
      k.add(box(440, 320, 230, 9), { color: tone as string, rough: 0.7 }, { x: ((i as number) * w) / 3, y: -14, z: 44 + 116 + (j as number) * (h / 2 - 12) });
      k.add(box(120, 6, 28, 3), { color: "#fbf4e4", rough: 0.6 }, { x: ((i as number) * w) / 3, y: -176, z: 200 + (j as number) * (h / 2 - 12) });
    });
  });
  yield;
  kit.at(toys, (k) => {
    k.at({ x: -w / 3 - 170, y: -150, z: h / 2 + 13 }, (s) => {
      const halves: P3[] = [[90, 120, 9], [90, 132, 7], [90, 112, 10], [90, 126, 8], [90, 118, 9], [90, 130, 8]];
      let x = 0;
      row(s, halves.map((half) => ({ half, x: (x += 2 * half[2] + 0.8) - half[2] - 0.8 })), [["Fox", "#d9713f"], ["Moon", "#3a567d"], ["Bear", "#7d9a55"], ["Boats", "#c8494a"], ["Snow", "#e6c25a"], ["Trees", "#5b8f86"]]);
    });

    k.at({ y: -30, z: h / 2 + 13 }, (t) => bear(t));
    k.at({ x: -430, y: 0, z: h + 13 }, (p) => potted(p, { r: 78, h: 120, tall: 250, wide: 170, color: "#5e9b4f", pot: "#f0e7d6" }));
  });
  yield;
  kit.at(toys, (k) => {
    k.at({ x: 330, y: 0, z: h + 13 }, (g) => {
      // A globe, too far to read.
      g.add(turned([[0, 0], [70, 0, 4], [64, 16, 6], [10, 24, 6], [8, 60]]), { color: "#8a5a35", rough: 0.5 });
      g.add(ball(112), { map: textureOf(soft(canvasOf(256, 128, (pen, w2, h2) => {
        pen.fillStyle = "#5fa3cf";
        pen.fillRect(0, 0, w2, h2);
        const random = seeded(33);
        pen.fillStyle = "#8fbf6b";
        for (let i = 0; i < 26; i++) {
          pen.beginPath();
          pen.ellipse(random() * w2, h2 * (0.2 + random() * 0.6), 10 + random() * 18, 6 + random() * 12, random() * 3, 0, 7);
          pen.fill();
        }
      }), 2)), rough: 0.35, coat: 0.4 }, { z: 172, tip: 20 });
    });
  });
  framed(kit, { x: -1160, y: wallY, z: 1240 }, 520, 660, "#e2ae33", matted("#cfe3ec", suns));
  framed(kit, { x: 1420, y: wallY, z: 1200 }, 480, 620, "#5aa06a", matted("#f3dcc4", sprig("#c8565a")));
  return { air: ["#fbf7ee", "#ebe3d5", "#a9c3cb"], round: roomRound({ wall: "#e6dac6", ceiling: "#f7f2e8", floor: "#bb8a58" }), sun: { from: [-0.6, -0.6, 1.2], color: "#fff0de", strength: 2.45 }, fill: 0.95, panes: SOFT_PANES };
}

/** A sitting bear, 280 mm high. */
function bear(kit: Kit) {
  const fur = { color: "#b98250", rough: 1 };
  const pale = { color: "#e6c79b", rough: 1 };
  kit.add(ball(82, 1.08), fur, { z: 84 }).add(ball(56, 1.05), pale, { y: -36, z: 80 }).add(ball(66), fur, { z: 208 });
  kit.add(ball(28, 0.86), pale, { y: -56, z: 196 }).add(ball(9), { color: INK, rough: 0.3 }, { y: -82, z: 206 });
  for (const s of [-1, 1]) {
    kit.add(ball(24), fur, { x: s * 50, z: 256 }).add(ball(15), pale, { x: s * 50, y: -14, z: 256 });
    kit.add(ball(6.5), { color: INK, rough: 0.15 }, { x: s * 26, y: -60, z: 226 });
    kit.add(rod([[s * 60, -10, 136], [s * 96, -44, 96]], 26, { around: 32 }), fur).add(rod([[s * 44, -40, 32], [s * 72, -116, 32]], 32, { around: 32 }), fur);
    // The sole of its foot, square to its leg and let into the end of it.
    const [out, down] = [28 / 81, -76 / 81];
    kit.add(ball(20).scale(1, 0.5, 1), pale, { x: s * (72 + out * 24.5), y: -116 + down * 24.5, z: 32, turn: s * Math.atan2(out, -down) * (180 / Math.PI) });
  }
}

function* onWall(kit: Kit, room: Room): Work<Place> {
  const { hx, near, tall, size } = room;
  const { top: slab, walls, things } = FURNITURE.wall(room);
  yield;
  wall(kit, walls, { h: 3600, from: -900, paint: { color: "#d9d2c4", rough: 0.95 } });
  const oak = yield* wood(grainFor(size), { light: "#b0896a", dark: "#7b5a42", grain: 1, seed: 83 });
  const wide = slab.x1;
  top(kit, slab, { map: oak, rough: 0.45, coat: 0.2 });
  kit.at(things.drawers.at, (k) => k.add(box(2 * wide - 60, 280, 120, 6), { map: oak, rough: 0.5 }));
  for (const s of [-1, 1]) kit.add(box(wide - 70, 6, 92, 3), { map: oak, rough: 0.5 }, { x: (s * (wide - 40)) / 2, y: -302, z: -92 }).add(ball(9), BRASS, { x: (s * (wide - 40)) / 2, y: -314, z: -92 });
  yield;
  kit.at(things.plant.at, (k) => potted(k, { r: 62, h: 104, tall: 250, wide: 150, color: "#4f8a4e", pot: "#eee4d2", seed: 14 }));
  yield;
  kit.at(things.dish.at, (k) => {
    // A shallow dish for keys.
    k.rest(110, 110);
    k.add(turned([[0, 2], [46, 2], [48, 0, 1], [54, 0, 1], [84, 26, 14], [82, 27, 1], [50, 7, 10], [0, 6]]), { color: "#5d7f8c", rough: 0.3, coat: 0.6 });
    for (const [x, y, turn] of [[-14, 6, 24], [10, -10, -40]] as const)
      k.at({ x, y, z: 9, turn }, (key) => {
        key.add(new THREE.TorusGeometry(10, 3, 8, 26), BRASS).add(box(34, 5, 2.4, 0.6), BRASS, { x: 27 });
        for (const t of [32, 38]) key.add(box(4, 5, 2.4, 0.5), BRASS, { x: t, y: 4 });
      });
  });
  // Round the part a field of the wall, edged with a moulding, and pictures to either side of it.
  const [fw, fh] = [hx + near + 236, tall + 230];
  const rail = { color: "#e4ddd0", rough: 0.7 };
  for (const y of [0, 1]) {
    const [w, h, by] = [fw - y * 13, fh - y * 26, 16 - y * 6];
    for (const s of [-1, 1]) kit.add(box(by, 10 - y * 4, h, 3), rail, { x: s * (w - by / 2), y: -3, z: 70 + fh / 2 }).add(box(2 * w, 10 - y * 4, by, 3), rail, { y: -3, z: 70 + fh / 2 + (s * (h - by)) / 2 });
  }
  yield;
  framed(kit, { x: fw + 190, y: -1, z: tall + 60 }, 300, 390, "#3a2c22", matted("#e6dcc6", sprig("#50704f")));
  framed(kit, { x: -fw - 200, y: -1, z: tall + 40 }, 320, 420, "#b88a52", matted("#e9d2bd", suns));
  yield;
  framed(kit, { x: hx + near + 62, y: -1, z: tall + 128 }, 150, 190, "#b88a52", matted("#cfdcea", hills));
  yield;
  kit.at({ x: hx + near + 84, y: -1, z: Math.max(tall * 0.55 - 10, 90) }, (k) => k.add(cut(rounded(82, 82, 7), 8, 2.4), { color: "#f5f1e8", rough: 0.35, coat: 0.3 }, { tip: 90 }).add(box(32, 7, 50, 2), { color: "#fbf8f1", rough: 0.3, coat: 0.3 }, { y: -9.5, tip: 5 }));
  yield;
  return { air: ["#fbf6ec", "#e6dccf", "#a9886a"], round: roomRound({ wall: "#d9d2c4", ceiling: "#f3ebdd", floor: "#9c7a59" }), sun: { from: [-0.75, -0.95, 1.15], color: "#fff0de", strength: 2.35 }, fill: 0.92, panes: SOFT_PANES };
}

/** A flat steel bracket under a shelf, screwed to the wall at y = 0: `long` out along the shelf, whose underside is at z = 0. */
function bracket(kit: Kit, long: number) {
  const [steel, wide, thick, drop, bend] = [{ color: "#2c2e33", rough: 0.45 }, 30, 5, 190, 9];
  // Seen from its side, out along x and down along y.
  const side = new THREE.Shape().moveTo(0, 0).lineTo(-long, 0).lineTo(-long, -thick).lineTo(-thick - bend, -thick).quadraticCurveTo(-thick, -thick, -thick, -thick - bend).lineTo(-thick, -drop).lineTo(0, -drop);
  kit.add(cut(side, wide, 0.8), steel, { x: -wide / 2, tip: 90, turn: 90 });
  for (const z of [-60, -160]) kit.add(turned([[0, 0], [6.5, 0], [5.2, 2, 1], [0, 3]], 24), STEEL, { y: -thick, z, tip: 90 });
}

function* shelf(kit: Kit, room: Room, host?: MountedHost): Work<Place> {
  const { hx, run, near, size } = room;
  const { top: slab, boards, walls, floor, things } = FURNITURE.shelf(room);
  const [left, right] = [-hx - run[0] - near, hx + run[1] + near];
  const { y0: front, y1: y } = slab;
  const ash = yield* wood(grainFor(size), { light: "#c5a27c", dark: "#8f6b4b", grain: 1, seed: 91 });
  yield;
  wall(kit, walls, { h: 3800, from: floor, paint: { color: "#a9bdb6", rough: 0.95 } });
  for (const { x0, x1, z, thick, r } of [...(host ? [] : [slab]), ...boards]) {
    kit.add(box(x1 - x0, y - front, thick, r), { map: ash, rough: 0.5, coat: 0.15 }, { y: (y + front) / 2, z: z - thick / 2 - 0.05 });
    for (const x of [left - 330, right + 330]) kit.at({ x, y, z: z - thick }, (k) => bracket(k, y - front - 36));
  }
  if (host) {
    for (const x of [left - 330, right + 330]) kit.at({ x, y, z: -(host.zMax - host.zMin) }, (k) => bracket(k, host.depthMm - 36));
  }
  yield;
  kit.at(things.books.at, (k) => {
    const deep = things.books.books[0]!.half[0];
    k.rest(196, 2 * deep, { x: 88, y: deep, r: 2, fade: 10 });
    row(k, things.books.books, [["Coastal Walks", "#dca233"], ["World Atlas", "#23406b"], ["Modern Chairs", "#e9e2d2"], ["Wild Flowers", "#b8383b"], ["Night Sky", "#3e5c57"], ["Bread", "#cf7b45"]]);
  });
  kit.at(things.vase.at, (k) => {
    k.rest(86, 86);
    k.add(turned([[0, 0], [34, 0, 4], [48, 50, 40], [20, 120, 26], [15, 150, 6], [18, 156, 1.4], [15, 157, 1], [11, 140], [0, 138]]), { color: "#d9705a", rough: 0.35, coat: 0.5 });
  });
  yield;
  kit.at(things.vine.at, (k) => {
    // A vine: the same broad leaves in a mound over the pot and down the shelf's front.
    const green = (light: number) => ({ color: mixed("#5f9d55", "#a7cf7c", light * 0.7), rough: 0.5, thin: true });
    pot(k, { r: 56, h: 92, color: "#f0e8d8" }, (over) => {
      const random = seeded(6);
      for (let i = 0; i < 34; i++) {
        const [a, out] = [i * 2.4, Math.sqrt((i + 0.5) / 34)];
        over.add(leaf(36 + random() * 8, 29, 0.2), green(random()), { x: Math.cos(a) * out * 40, y: Math.sin(a) * out * 40, z: 8 + 34 * (1 - out * out), turn: (a * 180) / Math.PI - 90 + (random() - 0.5) * 50, tip: 34 - out * 52 });
      }
    });
    const random = seeded(44);
    for (let i = 0; i < 6; i++) {
      // It trails over the shelf's edge.
      const a = -2.6 + i * 0.42;
      const out = things.vine.at.y - front + 12;
      const reach: P3[] = [[0, 0, 90], [Math.cos(a) * 46, Math.sin(a) * 46, 104], [Math.cos(a) * 74, -out, 40], [Math.cos(a) * 82, -out - 8, -70 - random() * 130]];
      k.add(rod(reach, 1.4, { around: 6 }), { color: "#5a8a45", rough: 0.8 });
      const path = new THREE.CatmullRomCurve3(reach.map((p) => new THREE.Vector3(...p)));
      for (let j = 2; j < 15; j++) {
        const p = path.getPoint(j / 14);
        k.add(leaf(34, 27, 0.2), green(random()), { x: p.x, y: p.y, z: p.z, turn: 180 + (random() - 0.5) * 150, tip: -20 - random() * 40 });
      }
    }
  });
  yield;
  kit.at(things.frame.at, (k) => framed(k, { x: 0, y: 0, z: 0 }, 150, 200, "#b88a52", matted("#e4d3bd", hills)));
  yield;
  kit.at(things.booksOver.at, (k) => row(k, things.booksOver.books, [["Tides", "#4d7a8c"], ["Clay", "#c9764e"], ["Oak", "#8a9b5a"], ["Salt", "#e8dfcd"]]));
  yield;
  kit.at(things.plantOver.at, (k) => potted(k, { r: 60, h: 90, tall: 160, wide: 130, color: "#4f8a4e", pot: "#d98a5f", seed: 19 }));
  const basket = yield* mottled(60, { light: "#d9b98a", dark: "#a98455", grain: 5, weave: true, seed: 95 });
  kit.at(things.basket.at, (k) => k.add(box(330, Math.min(210, y - front - 20), 170, 12), { map: basket, rough: 0.95 }, { z: 85 }));
  yield;
  kit.at(things.booksUnder.at, (k) => row(k, things.booksUnder.books, [["Rivers", "#31566b"], ["Garden", "#5f8a63"], ["Light", "#e2b14a"]]));
  return { air: ["#f8f6ee", "#d3dcd7", "#ab8660"], round: roomRound({ wall: "#a9bdb6", ceiling: "#eef0ea", floor: "#a88460" }), sun: { from: SUN_ON_SHELF, color: "#fff0de", strength: 2.35 }, fill: 0.92, panes: SOFT_PANES };
}

export const PLACES: Record<Exclude<SettingKind, "studio">, (kit: Kit, room: Room, host?: MountedHost) => Work<Place>> = { desk, kitchen, table, workbench, garden, playroom, wall: onWall, shelf };
