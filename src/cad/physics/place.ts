import { hostKindOf } from "../host";
import type { SettingKind, Vec3, Wall } from "./types";

/**
 * Which place a part is tried in where its program names none, and where the
 * wall is that it hangs on.
 */

/**
 * What a place is told by, in what a part, its bodies and what it is tried
 * with are called; the first that meets a word is it. A word that is as often
 * something else (a base plate, a terminal block, a mount for a car) counts
 * only beside what makes it the thing meant.
 */
const SAID: ReadonlyArray<readonly [SettingKind, RegExp]> = [
  ["wall", /(?<!(single|double|thin|thick|mm)[ -])\bwall[ -](?!thickness)\w|\bfor (a|the) wall\b|(?<!(fish|fishing|crochet) )\bhooks?\b|(?<!(hex|allen|torx) )\bkey ?(holder|rack|hanger)\b|\b(coat|hangers?|towel|light ?switch|picture frame)\b/],
  ["playroom", /\bcars?\b(?! (phone|cup|key|door|seat|vent|charger|mount|visor|battery|trunk|jack))(?<!\bfor (a |the |my |your )?cars?)|\b(toy|building|wooden|alphabet|letter) blocks?\b|\b(toys?|trucks?|trains?|robots?|dolls?|marbles?|puzzles?|spinning tops?|spinners?|dinosaurs?|dragons?|unicorns?|horses?|ponys?|racers?|kids?|catapults?|yo-?yos?|games?)\b/],
  ["kitchen", /(?<!(suction|pencil|pen|couch|sofa) )\bcups?\b|\bcoffee\b(?! table)|\bteas?\b(?! ?lights?)|(?<!magnifying )\bglass\b|(?<!(tuning|bike|suspension) )\bforks?\b|\bapples?\b(?! (watch|pencil|tv|airpods?|vision))|\b(soda|beer|tin|drinks?|food|trash) cans?\b|\bcans? (opener|holder|crusher|rack|dispenser)\b|\b(dinner|dessert|cake|side) plates?\b|\b(plate|dish|wine) rack\b|\b(mugs?|espresso|spoons?|spices?|kitchens?|bottles?|jars?|eggs?|bowls?|knife|knives|sponges?|soap|napkins?|coasters?|cookies?|funnels?|ovens?|stoves?)\b/],
  ["garden", /\b(gardens?|planters?|plants?|pots?|seeds?|seedlings?|herbs?|birds?|trellis|vines?|fences?|watering|rain|outdoor|picnic|tents?|bikes?)\b/],
  ["workbench", /\b(hex|allen|torx) keys?\b|\b(workbench|tools?|drills?|bits?|clamps?|jigs?|vises?|screwdrivers?|wrench(es)?|hammers?|gears?|gearbox|bearings?|solder(ing)?|saws?|pliers|filaments?|spools?|knobs?|cranks?|levers?|brackets?|gauges?|pinions?)\b/],
  ["desk", /\b(desks?|phones?|pens?|pencils?|laptops?|headphones?|headsets?|cables?|keyboards?|mouse|monitors?|tablets?|cards?|stationery|chargers?|speakers?|cameras?|lamps?|clocks?|bookends?)\b/],
  ["table", /\b(remotes?|vases?|candles?|tea ?lights?|sofas?|couch|living ?room|board ?game|controllers?|sculptures?|figures?|figurines?|ornaments?|trays?)\b/],
  ["shelf", /(?<!(oled|lcd|led|ink) )\bdisplay\b|\b(shelf|shelves|books?|photo frames?)\b/],
];

/** What a part is tried with (`prop` in build123d/physics.py), in words that mean nothing else. */
const THING: Readonly<Record<string, string>> = { plate: "dinner plate", can: "soda can", block: "toy block" };

/** What holds a part up, drawn by its own program: a mock of a desk's edge, a wall. A name that goes on from it (a wall bracket) is of what is held there. */
const HELD_BY = /\b(desk|table|wall|shelf|rail|door|counter|bench|board|edge|panel|ceiling)( (top|board|panel|mock))?$/;

/** A name as it is said, however a program writes it. */
const plain = (name: string) => name.toLowerCase().replaceAll(/[_/()]+/g, " ").trim();

/** What a title is of: a shelf, for a wall shelf over a desk. */
const headOf = (title: string) => plain(title).split(/ (?:for|on|over|under|with|of|to|in|at) /)[0]!.split(" ").at(-1);

/** What is told of a part to place it by. */
interface Said {
  asked?: SettingKind | undefined;
  title?: string | null | undefined;
  /** What its program calls the whole of it. */
  called?: string | undefined;
  /** What its solids and its bodies are called. */
  names: readonly string[];
  props: readonly string[];
  /** What its program says is fixed in the air, by name; null where it says nothing of bodies. */
  fixed: readonly string[] | null;
}

/**
 * The place the program asks for, or else the first its title names, then what
 * it calls the whole, then its bodies, then its props. With none named, a desk, where most small things
 * live; for a named horizontal host (`desk`, `table`, `workbench`, `shelf`), that
 * real room extends from the cutaway edge; for other fixed hosts (walls, doors,
 * rails drawn by main.py), the plain studio keeps a second surface from clashing.
 */
export function settingFor({ asked, title, called, names, props, fixed }: Said): SettingKind {
  if (asked) return asked;
  const mounted = !!fixed?.length;
  const whole = headOf(title ?? called ?? "");
  // "Desk & mount" is one body drawn of both: a named horizontal host extends into its own room.
  const fixedParts = fixed?.flatMap((name) => plain(name).split(/ & | and | \+ |, /)) ?? [];
  for (const name of fixedParts) {
    if (name.split(" ").at(-1) === whole) continue;
    const hostKind = hostKindOf(name);
    if (hostKind) return hostKind;
  }
  if (fixedParts.some((name) => HELD_BY.test(name) && name.split(" ").at(-1) !== whole)) return "studio";
  for (const words of [title ? [title] : [], called ? [called] : [], names, props.map((p) => THING[p] ?? p)]) {
    const text = words.map(plain).join(", ");
    // A wall holds what is fixed to it, and everything else falls off one: bodies that are all loose stand somewhere.
    const said = SAID.find(([place, named]) => named.test(text) && (place !== "wall" || mounted || !fixed))?.[0];
    if (said) return mounted && said !== "wall" ? "studio" : said;
  }
  return mounted ? "studio" : "desk";
}

/** How far from its outermost point a face still lies against the wall, mm. */
const FLAT = 0.6;

/**
 * The wall behind what is mounted: against the side of it, of the four that
 * stand upright, with the most of it lying flat there, which is its back; with
 * none flat, behind it as it is seen from the front (+Y).
 */
export function wallBehind(mesh: { positions: ArrayLike<number>; index: ArrayLike<number>; groups: ReadonlyArray<{ start: number; count: number; body: number }> }, solids: ReadonlySet<number>): Wall {
  const { positions: at, index } = mesh;
  const mine = mesh.groups.filter((g) => solids.has(g.body));
  const least = [Infinity, Infinity, Infinity];
  const most = [-Infinity, -Infinity, -Infinity];
  for (const { start, count } of mine)
    for (let i = start; i < start + count; i++)
      for (let k = 0; k < 3; k++) {
        const v = at[index[i]! * 3 + k]!;
        least[k] = Math.min(least[k]!, v);
        most[k] = Math.max(most[k]!, v);
      }
  if (!Number.isFinite(least[0]!)) return { at: [0, 0, 0], toward: [0, -1, 0] };
  const middle = [0, 1, 2].map((k) => (least[k]! + most[k]!) / 2) as Vec3;
  let best: { wall: Wall; area: number } | null = null;
  // +Y first: the side away from who looks, which a tie goes to.
  for (const [axis, side] of [[1, 1], [1, -1], [0, 1], [0, -1]] as const) {
    const edge = side > 0 ? most[axis]! : least[axis]!;
    let area = 0;
    for (const { start, count } of mine)
      for (let i = start; i < start + count; i += 3) {
        const [a, b, c] = [index[i]! * 3, index[i + 1]! * 3, index[i + 2]! * 3];
        if ([a, b, c].some((v) => Math.abs(at[v + axis]! - edge) > FLAT)) continue;
        const [u, v] = axis === 0 ? [1, 2] : [0, 2];
        area += Math.abs((at[b + u]! - at[a + u]!) * (at[c + v]! - at[a + v]!) - (at[b + v]! - at[a + v]!) * (at[c + u]! - at[a + u]!)) / 2;
      }
    if (best && area <= best.area * 1.02) continue;
    const point: Vec3 = [...middle];
    point[axis] = edge;
    const toward: Vec3 = [0, 0, 0];
    toward[axis] = -side;
    best = { wall: { at: point, toward }, area };
  }
  return best!.wall;
}
