import { listed } from "@platform/shared/fmt.ts";
import { type Made, type Poses, supportsIn } from "./poses";

/**
 * Bought parts a pose leaves behind: it moves a printed piece and not the
 * bearing in it. The engine says what sits in what, of the solids as built
 * (engine/cad/sitting.cpp left_behind); which of them a pose moves together,
 * what the program says stays put, and the words are here.
 */

/** What the engine is asked of a build's poses. */
export interface LeftAsk {
  /** How many of its solids are printed: the first, the bought ones after them. */
  printed: number;
  /** What each bought solid is bought as (`Made.boughtOf`). */
  boughtOf: number[];
  /** The supports made with the part, which nothing sits in. */
  supports: number[];
  /** The bought solids that stay put by design (`fixed = True`), which hold what sits in them. */
  fixed: number[];
  /** Each pose: the sets of solids it moves along its way, the bought ones it may leave behind, and whether it lays out the print (`printed()`), which takes along whatever it closes over, however large. */
  poses: Array<{ moved: number[][]; gear: number[]; print?: true }>;
}

/** What a pose, by its place among those asked, leaves behind in a printed solid it moves: what it is bought as, each its place among `Made.marked`. */
export interface Left {
  pose: number;
  host: number;
  gear: number[];
}

type Kept = Readonly<Record<string, unknown>>;

/** A build's poses by the names a program gives them, each with the sets of solids it moves along its way, each set once. */
function moving(poses: Poses | undefined): Array<{ name: string; moved: number[][]; print?: true }> {
  const sets = (at: ReadonlyArray<Record<number, number[]> | null | undefined>) => [...new Set(at.map((pose) => Object.keys(pose ?? {}).join()))].filter(Boolean).map((set) => set.split(",").map(Number));
  return [
    { name: "exploded()", moved: sets([poses?.exploded]) },
    { name: "printed()", moved: sets([poses?.printed]), print: true as const },
    ...(poses?.motions ?? []).map((m) => ({ name: m.name, moved: sets(m.positions) })),
  ];
}

/** What the engine is asked of what a run kept; none where no pose moves a printed piece and leaves a bought part that may go with it. */
export function leftAsk(kept: Kept | undefined): LeftAsk | undefined {
  const made = kept?.made as Made | undefined;
  if (!made?.bought || !made.boughtOf) return undefined;
  const printed = made.pieces.length - made.bought;
  const after = new Set(made.after);
  const still = new Set([...(made.fixed ?? []), ...(made.givesWay ?? [])]);
  const gear = made.pieces.map((_, i) => i).filter((i) => i >= printed && !still.has(i));
  const poses = moving(kept?.poses as Poses | undefined).map(({ moved, print }) => ({
    moved,
    // Gear fitted once the part is printed is in no print, wherever it stands in use.
    gear: print ? gear.filter((i) => !after.has(i)) : gear,
    ...(print ? { print } : {}),
  }));
  const leaves = poses.some(({ moved, gear }) => moved.some((set) => set[0]! < printed && gear.some((i) => !set.includes(i))));
  return leaves ? { printed, boughtOf: made.boughtOf, supports: [...supportsIn(made)], fixed: made.fixed ?? [], poses } : undefined;
}

/** What the engine found, in words: each piece with all that stays behind of what sits in it, once for all the poses that leave it so. */
export function leftSaid(kept: Kept, found: readonly Left[]): string[] {
  const made = kept.made as Made;
  const names = moving(kept.poses as Poses | undefined).map((p) => p.name);
  const poses = new Map<string, string[]>();
  for (const { pose, host, gear } of found)
    for (const g of gear) {
      const left = `${host} ${g}`;
      poses.set(left, [...(poses.get(left) ?? []), names[pose]!]);
    }
  const lots = new Map<string, { host: number; by: string[]; gear: Map<string, number> }>();
  for (const [left, by] of poses) {
    const [host, g] = left.split(" ").map(Number) as [number, number];
    const key = `${host} ${by.join()}`;
    const lot = lots.get(key) ?? { host, by, gear: new Map<string, number>() };
    const name = made.marked?.[g]?.name ?? "a bought part";
    lot.gear.set(name, (lot.gear.get(name) ?? 0) + 1);
    lots.set(key, lot);
  }
  return [...lots.values()].map(({ host, by, gear }) => {
    const piece = made.names?.[host] ?? "a piece";
    const many = [...gear.values()].reduce((n, x) => n + x, 0) > 1;
    const [they, them, sit] = many ? ["they", "them", "sit"] : ["it", "it", "sits"];
    const marks = [
      ...(by.includes("printed()") ? [`\`bought = "after"\` where ${they} ${many ? "go" : "goes"} in once the part is printed`] : []),
      ...(by.some((name) => name !== "printed()") ? [`\`fixed = True\` where ${they} ${many ? "stay" : "stays"} put by design`] : []),
    ];
    return `${listed(by, "and")} ${by.length > 1 ? "move" : "moves"} ${piece} and ${by.length > 1 ? "leave" : "leaves"} ${listed([...gear].map(([name, n]) => (n > 1 ? `${n}× ${name}` : name)), "and")} behind, ${many ? "bought parts that sit" : "a bought part that sits"} in it: put ${them} in ${piece}'s group (\`Compound(children=[...])\`), so every pose moves ${them} with what ${they} ${sit} in, or mark ${them} ${listed(marks, "or")}`;
  });
}
