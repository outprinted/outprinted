import type { Room } from "./layout";
import type { CollisionPrimitive, Quat4, SettingKind, Vec3 } from "./types";

/**
 * What each place is furnished with: where what the part stands on ends, what
 * is below that, and where each thing stands and what it is to whatever comes
 * against it. The picture is drawn from this and the solver's room made from
 * it, so nothing is solid where it is not seen, or seen where it is not solid.
 *
 * All of it is in the place's own frame: mm about the middle of the clear
 * floor, the surface at z = 0, who looks at -Y. The things are of their real
 * size and stay out of the way things are sent off to the right.
 */

/** Where a thing stands: tipped about X, then turned about Z, degrees. */
interface Stands {
  x: number;
  y: number;
  z?: number;
  turn?: number;
  tip?: number;
}

/** A thing that stays where it is, and the plain shapes it is met by, in its own frame. */
export interface Thing {
  at: Stands;
  meets: CollisionPrimitive[];
}

/** A flat top: its edges, its corners rounded by `r`, its upper face at `z`. */
export interface Slab {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z: number;
  thick: number;
  r: number;
}

export interface Furniture {
  /** What it is said to be, where something falls off it. */
  called: string;
  /** What the part stands on; none where that is the room's own floor, which goes on. */
  top: Slab | null;
  /** Other flat things, over it and under it. */
  boards: readonly Slab[];
  /** The walls round it: how far to either side of the middle, and where the one behind it all is drawn. */
  walls: { half: number; y: number };
  /** How far down the floor under it all is. */
  floor: number;
  things: Readonly<Record<string, Thing>>;
}

const RAD = Math.PI / 180;
const aboutX = (deg: number): Quat4 => [Math.cos((deg * RAD) / 2), Math.sin((deg * RAD) / 2), 0, 0];
const aboutZ = (deg: number): Quat4 => [Math.cos((deg * RAD) / 2), 0, 0, Math.sin((deg * RAD) / 2)];

/** Something round that stands up, from `from` to `to`. */
const post = (radius: number, from: number, to: number, x = 0, y = 0): CollisionPrimitive => ({ kind: "cylinder", pos: [x, y, (from + to) / 2], radius, halfHeight: (to - from) / 2 });
/** Something square, `w` by `d` by `h` about `pos`. */
const block = (w: number, d: number, h: number, pos: Vec3, quat?: Quat4): CollisionPrimitive => ({ kind: "box", pos, size: [w / 2, d / 2, h / 2], ...(quat ? { quat } : {}) });
const orb = (radius: number, pos: Vec3): CollisionPrimitive => ({ kind: "sphere", pos, radius });
/** A round bar from `a` to `b`, which are the middles of its two ends. */
function bar(a: Vec3, b: Vec3, radius: number): CollisionPrimitive {
  const way = [0, 1, 2].map((k) => b[k]! - a[k]!) as Vec3;
  const long = Math.hypot(...way);
  // From up to that way, about the line square to both.
  const [w, x, y] = [1 + way[2] / long, -way[1] / long, way[0] / long];
  const size = Math.hypot(w, x, y);
  return { kind: "capsule", pos: [0, 1, 2].map((k) => (a[k]! + b[k]!) / 2) as Vec3, radius, halfHeight: long / 2, quat: size > 1e-9 ? [w / size, x / size, y / size, 0] : [0, 1, 0, 0] };
}
/** What grows in a pot `h` high: leaves give way at their ends, and not nearer to the stem. */
const grown = (h: number, tall: number, wide: number) => post(wide * 0.55, h, h + tall * 0.72);

/** A book: half of its width, its height and its thickness. */
type Half = readonly [w: number, l: number, t: number];

/** Books lying one on another, the lowest first, each turned a little. */
interface Pile extends Thing {
  books: ReadonlyArray<{ half: Half; turn: number; z: number }>;
}
function pile(at: Stands, books: ReadonlyArray<{ half: Half; turn: number }>): Pile {
  let z = 0;
  const laid = books.map((b) => ({ ...b, turn: 90 + b.turn, z: (z += 2 * b.half[2]) - b.half[2] }));
  return { at, books: laid, meets: laid.map(({ half: [w, l, t], turn, z }) => block(2 * w, 2 * l, 2 * t, [0, 0, z], aboutZ(turn))) };
}
const [ATLAS, CHAIRS, COAST, FLOWERS]: Half[] = [[78, 112, 15], [72, 104, 9], [70, 106, 12], [66, 98, 13]];

/** Books standing side by side to the right of where the row stands, their backs to who looks. */
interface Row extends Thing {
  books: ReadonlyArray<{ half: Half; x: number }>;
}
function row(at: Stands, halves: readonly Half[]): Row {
  let x = 0;
  const stood = halves.map((half) => ({ half, x: (x += 2 * half[2] + 0.8) - half[2] - 0.8 }));
  return { at, books: stood, meets: stood.map(({ half: [w, l, t], x }) => block(2 * t, 2 * w, 2 * l, [x, w, l])) };
}

/** A window's hole in the wall at `y`, `w` by `h` and its lower edge at `z`, with a sill that stands `sill` out from the wall and a board under that. */
export interface Window extends Thing {
  at: { x: number; y: number; z: number };
  w: number;
  h: number;
  sill: number;
}
const window = (x: number, y: number, z: number, w: number, h: number, sill: number): Window => ({ at: { x, y, z }, w, h, sill, meets: [block(w + 90, sill + 4, 24, [0, -(sill + 4) / 2, -10]), block(w + 50, 14, 44, [0, -7, -42])] });

/** Where a window's hole starts, no lower than `least`: over what stands `tall`, which can be pushed right to the wall under the sill and the board below that. */
const overIt = (tall: number, least: number) => Math.max(least, Math.min(1000, tall + 76));

/** Half of what runs from wall to wall, and so of the room. */
const halfRoom = (hx: number) => hx + 1100;

/** The way the sun comes to a shelf from. */
export const SUN_ON_SHELF: Vec3 = [-0.6, -1.35, 0.82];

/** How wide a plank of the garden's table is, with the gap to the next. */
export const PLANK = 118;

export const FURNITURE = {
  desk: ({ hx, hy, near, back, tall }: Room) => {
    const y = hy + back;
    const sill = overIt(tall, 118);
    return {
      called: "desk",
      top: { x0: -halfRoom(hx), x1: halfRoom(hx), y0: -hy - 900, y1: y, z: 0, thick: 30, r: 10 },
      boards: [],
      walls: { half: halfRoom(hx), y },
      floor: -740,
      things: {
        window: window(40, y, sill, 1180, 860, 50),
        // Its lid up, leaning back from the hinge at its far side, before the foot of the lamp.
        laptop: { at: { x: -hx - near - 172, y: Math.min(hy * 0.4 + 74, y - 312), turn: 13 }, meets: [block(304, 212, 13.3, [0, 0, 6.65]), block(304, 209, 5.4, [0, 106 + 104.5 * 0.292 + 2.6, 14.3 + 104.5 * 0.956 - 0.8], aboutX(-107))] },
        books: pile({ x: hx + near + 128, y: hy + near + 96, turn: -7 }, [{ half: ATLAS!, turn: 1.5 }, { half: CHAIRS!, turn: -2.5 }, { half: COAST!, turn: 3 }, { half: FLOWERS!, turn: -4 }]),
        pencil: { at: { x: hx + near + 104, y: hy + near * 0.5 + 8, turn: 7 }, meets: [bar([-84, 0, 3.7], [78, 0, 3.7], 3.7)] },
        pencils: { at: { x: hx + near + 318, y: hy + near + 90 }, meets: [post(37, 0, 96), post(27, 96, 178)] },
        lamp: { at: { x: -hx - near - 330, y: y - 130, turn: -16 }, meets: [post(75, 0, 20), post(16, 20, 45), bar([0, 0, 44], [-70, 16, 250], 11), bar([-70, 16, 250], [56, -26, 408], 11), orb(58, [108, -38, 372])] },
        // On the sill, out of the way of what is pushed to the wall.
        plant: { at: { x: -hx * 0.2 - 30, y: y + 10, z: sill + 2 }, meets: [post(43, 0, 72), grown(72, 130, 88)] },
      },
    };
  },

  kitchen: ({ hx, hy, near, back, tall }: Room) => {
    const y = hy + back;
    const [x, z, h] = [-70, overIt(tall, 128), 640];
    return {
      called: "counter",
      top: { x0: -halfRoom(hx), x1: halfRoom(hx), y0: -hy - 760, y1: y, z: 0, thick: 38, r: 10 },
      boards: [],
      walls: { half: halfRoom(hx), y },
      floor: -900,
      things: {
        window: window(x, y, z, 980, h, 70),
        // Over it a shelf, with what is used every day.
        shelf: { at: { x: x + 60, y: y - 92, z: z + h + 90 }, meets: [block(1500, 184, 30, [0, 0, 0])] },
        fruit: { at: { x: -hx - near - 104, y: hy * 0.5 + near + 90 }, meets: [post(52, 0, 10), post(82, 10, 32), post(102, 32, 75), post(56, 75, 117)] },
        // Before the sill, which its spoons stand higher than.
        utensils: { at: { x: -hx - near - 270, y: y - 164 }, meets: [post(55, 0, 133), post(44, 133, 300)] },
        toaster: { at: { x: -hx - near - 490, y: y - 192, turn: 14 }, meets: [block(276, 164, 192, [0, 0, 96]), block(46, 26, 13, [84, -96, 122])] },
        bread: { at: { x: hx + near + 118, y: Math.max(hy * 0.4 + near + 84, hy + 126) }, meets: [post(120, 0, 19), bar([-54, 15, 42], [54, -16, 42], 40)] },
        kettle: { at: { x: hx + near + 330, y: y - 170, turn: 158 }, meets: [post(91, 0, 74), post(60, 74, 153), bar([68, 0, 44], [138, 0, 120], 13), bar([-60, 0, 180], [-34, 0, 222], 5), bar([-34, 0, 222], [34, 0, 222], 8), bar([34, 0, 222], [60, 0, 180], 5)] },
        // Over a sink at the far right.
        tap: { at: { x: hx + near + 640, y: y - 110 }, meets: [post(25, 0, 18), bar([0, 0, 18], [0, 0, 250], 12), bar([0, 0, 250], [0, -40, 322], 10), bar([0, -40, 322], [0, -120, 316], 10), bar([0, -120, 316], [0, -152, 250], 10)] },
      },
    };
  },

  table: ({ hx, hy, near }: Room) => {
    const [edge, floor] = [hy + near + 230, -420];
    // A candle in its glass, on two books.
    const books = pile({ x: -hx - near - 116, y: hy + near + 56, turn: 14 }, [{ half: COAST!, turn: -2 }, { half: ATLAS!, turn: 5 }]);
    return {
      called: "table",
      top: { x0: -hx - 560, x1: hx + 560, y0: -hy - 620, y1: edge, z: 0, thick: 34, r: 90 },
      // The rug.
      boards: [{ x0: -1500, x1: 1500, y0: -750, y1: 1150, z: floor + 6, thick: 6, r: 0 }],
      walls: { half: 3000, y: edge + 1420 },
      floor,
      things: {
        sofa: { at: { x: 60, y: edge + 520, z: floor }, meets: [block(2100, 860, 342, [0, 430, 286]), block(1760, 220, 440, [0, 690, 632], aboutX(-11)), ...[-1, 1].map((s) => block(210, 860, 420, [s * 990, 430, 400]))] },
        candle: { ...books, meets: [...books.meets, post(35, 54, 110, -14)] },
        vase: { at: { x: hx + near + 74, y: hy + near + 74 }, meets: [post(42, 0, 12), post(58, 12, 100), post(38, 100, 142), post(27, 142, 177), post(50, 177, 390)] },
        mug: { at: { x: hx + near + 200, y: hy + 52, turn: 30 }, meets: [block(98, 98, 5, [0, 0, 2.5]), post(40, 5, 93), bar([58, 0, 26], [58, 0, 66], 5)] },
      },
    };
  },

  workbench: ({ hx, hy, near, back }: Room) => {
    // What is pushed back stops at the tools that hang there, not among them.
    const y = hy + back + 45;
    return {
      called: "workbench",
      top: { x0: -halfRoom(hx), x1: halfRoom(hx), y0: -hy - 760, y1: y, z: 0, thick: 70, r: 10 },
      boards: [],
      walls: { half: halfRoom(hx), y: y + 16 },
      floor: -900,
      things: {
        spool: { at: { x: hx + near + 170, y: hy + near + 110, turn: 52 }, meets: [{ kind: "cylinder", pos: [0, 0, 100], radius: 100, halfHeight: 32, quat: aboutX(90) }] },
        brushes: { at: { x: -hx - near - 66, y: hy + near + 74 }, meets: [post(43, 0, 114), post(30, 114, 184)] },
        screwdriver: { at: { x: -hx - near - 116, y: hy * 0.2 - 6, z: 13, turn: 24 }, meets: [bar([-92, 0, 0], [-22, 0, 0], 12), bar([-10, 0, 0], [105, 0, 0], 3.2)] },
        vise: { at: { x: -hx - near - 330, y: hy + near + 40, turn: -14 }, meets: [block(130, 170, 22, [0, 0, 11]), block(84, 170, 98, [0, 0, 71]), block(130, 104, 60, [0, -1, 112]), bar([0, -60, 78], [0, -104, 78], 11), bar([-70, -104, 78], [70, -104, 78], 5)] },
      },
    };
  },

  garden: ({ hx, hy, near }: Room) => {
    const edge = Math.ceil((hy + near + 250) / PLANK) * PLANK;
    return {
      called: "table",
      top: { x0: -hx - 780, x1: hx + 780, y0: Math.floor((-hy - 620) / PLANK) * PLANK, y1: edge, z: 0, thick: 40, r: 3 },
      boards: [],
      // The fence.
      walls: { half: 2600, y: edge + 820 },
      // A table's height under it, the lawn.
      floor: -740,
      things: {
        drink: { at: { x: hx + near + 62, y: hy + 42 }, meets: [post(35, 0, 124)] },
        fruit: { at: { x: hx + near + 214, y: hy + near + 62 }, meets: [post(50, 0, 10), post(80, 10, 32), post(98, 32, 72), post(54, 72, 113)] },
        flowers: { at: { x: hx * 0.5 + near + 26, y: hy + near + 158 }, meets: [post(57, 0, 120), post(47, 120, 214), bar([-84, 0, 178], [-88, 0, 122], 7), post(60, 214, 309)] },
        plant: { at: { x: -hx - near - 104, y: hy + near + 40, turn: 12 }, meets: [post(58, 0, 98), grown(98, 190, 118)] },
        trowel: { at: { x: -hx - near - 96, y: hy * 0.1 - 20, turn: 32 }, meets: [bar([-92, 0, 13], [-26, 0, 13], 13), block(116, 44, 5, [84, 0, 4])] },
      },
    };
  },

  playroom: ({ hx, hy, near }: Room) => ({
    called: "mat",
    top: null,
    boards: [],
    walls: { half: 3500, y: hy + 1240 },
    floor: 0,
    things: {
      blocks: { at: { x: -hx - near - 82, y: hy + near + 78 }, meets: [block(42, 42, 42, [-25, 0, 21], aboutZ(12)), block(42, 42, 42, [25, 5, 21], aboutZ(-9)), block(42, 42, 42, [-2, 2, 63], aboutZ(21))] },
      rings: { at: { x: 22, y: hy + near + 190 }, meets: [post(66, 0, 10), post(55, 10, 56), post(47, 56, 100), orb(15, [0, 0, 122])] },
      ball: { at: { x: hx + near + 60, y: hy + near + 40, z: 33 }, meets: [orb(33, [0, 0, 0])] },
      boxes: { at: { x: -hx - near - 330, y: hy + near + 250, turn: 18 }, meets: [block(330, 230, 70, [0, 0, 35]), block(200, 226, 66, [60, 0, 103])] },
      // Across the room, a shelf of toys against the wall.
      toys: { at: { x: 120, y: hy + 1030, z: -2.4 }, meets: [block(1586, 380, 773, [0, 0, 386.5])] },
    },
  }),

  // What is mounted has its back on the wall, `hy` behind the middle of the clear floor: here y = 0 is that wall.
  wall: ({ hx, run, near }: Room) => {
    const [left, right] = [-hx - run[0] - near, hx + run[1] + near];
    const wide = Math.max(620, 200 - left, 200 + right);
    return {
      called: "console",
      // Under it a narrow console, which what drops lands on.
      top: { x0: -wide, x1: wide, y0: -330, y1: 0, z: 0, thick: 30, r: 14 },
      boards: [],
      walls: { half: 2600, y: 0 },
      floor: -900,
      things: {
        drawers: { at: { x: 0, y: -160, z: -92 }, meets: [block(2 * wide - 60, 280, 120, [0, 0, 0])] },
        plant: { at: { x: left - 120, y: -140 }, meets: [post(60, 0, 104), grown(104, 250, 150)] },
        dish: { at: { x: right + 96, y: -150 }, meets: [post(54, 0, 8), post(80, 8, 26)] },
      },
    };
  },

  shelf: ({ hx, hy, run, near, back, tall, rise }: Room) => {
    const [left, right] = [-hx - run[0] - near, hx + run[1] + near];
    const y = hy + back;
    // The boards run from wall to wall.
    const half = Math.max(1300, 560 - left, 560 + right);
    const front = -hy - Math.max(70, near * 1.4);
    const board = (z: number): Slab => ({ x0: -half, x1: half, y0: front, y1: y, z, thick: 32, r: 4 });
    // As high as lets the sun in past its front edge to the wall behind the part, all the way up that, and the part up as far as it is taken.
    const up = Math.max(470, tall + 80 + ((y - front) * SUN_ON_SHELF[2]) / -SUN_ON_SHELF[1], tall + rise + 30);
    const deep = Math.min(70, (y - front) / 2 - 8);
    const middle = (y + front) / 2;
    return {
      called: "shelf",
      top: board(0),
      boards: [board(up), board(-430)],
      walls: { half, y },
      floor: -1300,
      things: {
        books: row({ x: left - 176, y: y - 2 * deep - 6 }, [[deep, 104, 13], [deep, 120, 17], [deep, 96, 10], [deep, 108, 14], [deep, 114, 12], [deep, 92, 15]]),
        vase: { at: { x: left - 330, y: middle + 10 }, meets: [post(38, 0, 12), post(45, 12, 80), post(26, 80, 118), post(18, 118, 157)] },
        vine: { at: { x: right + 78, y: middle + 14 }, meets: [post(54, 0, 92), post(46, 92, 134)] },
        frame: { at: { x: right + 250, y: y - 34, z: 104, tip: 6 }, meets: [block(150, 18, 200, [0, -9, 0])] },
        // On the one above, and the one below.
        booksOver: row({ x: -240, y: y - 2 * deep - 6, z: up }, [[deep, 110, 12], [deep, 98, 15], [deep, 118, 11], [deep, 104, 13]]),
        plantOver: { at: { x: 170, y: middle, z: up }, meets: [post(58, 0, 90), grown(90, 160, 130)] },
        basket: { at: { x: -120, y: middle, z: -430 }, meets: [block(330, Math.min(210, y - front - 20), 170, [0, 0, 85])] },
        booksUnder: row({ x: 260, y: y - 2 * deep - 6, z: -430 }, [[deep, 118, 16], [deep, 108, 12], [deep, 100, 14]]),
      },
    };
  },
} satisfies Record<Exclude<SettingKind, "studio">, (room: Room) => Furniture>;

/** What the place `kind` is furnished with round `room`; nothing in the studio, whose floor goes on for ever. */
export const furnish = (kind: SettingKind, room: Room): Furniture | null => (kind === "studio" ? null : FURNITURE[kind](room));
