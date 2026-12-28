import { expect, it } from "vitest";
import { type Label, layLabels } from "./labels";

/** The names round a section: no two over one another and none off the stage, each on its piece's side and in its order down it, its line off the other pieces, and one in the middle on the side it was. */

const room = { left: 8, right: 792, top: 8, bottom: 500 };
const part = { left: 300, right: 500, top: 60, bottom: 450 };
const label = (key: string, x: number, y: number): Label => ({ key, at: [{ x, y }], width: 120, height: 30 });

it("keeps names apart, in the order of their pieces, on the stage", () => {
  const laid = layLabels([label("c", 310, 490), label("a", 320, 480), label("b", 330, 485), label("d", 480, 20)], part, room);
  const left = laid.filter((l) => l.side === "left");
  expect(left.map((l) => l.key)).toEqual(["a", "b", "c"]);
  for (let i = 1; i < left.length; i++) expect(left[i]!.top - left[i - 1]!.top).toBeGreaterThanOrEqual(30);
  expect(left.at(-1)!.top + 30).toBeLessThanOrEqual(room.bottom);
  expect(laid.find((l) => l.key === "d")).toMatchObject({ side: "right", top: 8 });
});

it("stands them clear of the part where there is room, and on the stage where there is not", () => {
  expect(layLabels([label("a", 310, 100)], part, room)[0]!.left + 120).toBeLessThan(part.left);
  expect(layLabels([label("a", 60, 100)], { left: 40, right: 760, top: 0, bottom: 500 }, room)[0]!.left).toBe(room.left);
});

it("puts them over and under a part too wide to leave room at its sides, apart and on the stage", () => {
  const wide = { left: 40, right: 760, top: 200, bottom: 300 };
  const laid = layLabels([label("a", 60, 210), label("b", 90, 205), label("c", 750, 295), label("d", 400, 250)], wide, room);
  const over = laid.filter((l) => l.side === "top");
  expect(over.map((l) => l.key)).toEqual(["a", "b"]);
  expect(over[0]!.left).toBe(room.left);
  expect(over[1]!.left).toBeGreaterThanOrEqual(over[0]!.left + 120);
  for (const l of over) expect(l.top + 30).toBeLessThan(wide.top);
  for (const l of laid.filter((l) => l.side === "bottom")) expect(l.top).toBeGreaterThan(wide.bottom);
  expect(laid.find((l) => l.key === "c")!.left + 120).toBeLessThanOrEqual(room.right);
  // More than fit across are down the sides again.
  expect(layLabels(Array.from({ length: 14 }, (_, i) => label(`p${i}`, 60 + 50 * i, 250)), wide, room).every((l) => l.side === "left" || l.side === "right")).toBe(true);
});

it("shares the sides out among pieces in the middle, and leaves each where it was", () => {
  const all = [label("a", 400, 100), label("b", 401, 200)];
  const first = layLabels(all, part, room);
  expect(first.map((l) => l.side).sort()).toEqual(["left", "right"]);
  const was = new Map([["a", "left"], ["b", "left"]] as const);
  expect(layLabels(all, part, room, was).map((l) => l.side)).toEqual(["left", "left"]);
});

it("ends a line at the place of its piece on the name's own side", () => {
  const tube: Label = { key: "tube", at: [{ x: 320, y: 100 }, { x: 480, y: 100 }], width: 120, height: 30 };
  expect(layLabels([tube], part, room)[0]).toMatchObject({ side: "right", to: { x: 480 } });
  expect(layLabels([tube], part, room, new Map([["tube", "left"]]))[0]).toMatchObject({ side: "left", to: { x: 320 } });
});

it("leads a line round another piece, not through it, and goes over a thin wall", () => {
  const box = (key: string | null, left: number, right: number, top: number, bottom: number) => ({ key, loop: [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }] });
  const pin = label("pin", 380, 300);
  const own = box("pin", 370, 390, 290, 310);
  expect(layLabels([pin], part, room, undefined, [own])[0]!.side).toBe("left");
  const other = box(null, 320, 340, 290, 310);
  expect(layLabels([pin], part, room, undefined, [own, other])[0]!.side).toBe("right");
  // Pieces on both sides: under the part, over the floor.
  const floor = box(null, 300, 500, 440, 450);
  expect(layLabels([pin], part, room, undefined, [own, other, box(null, 420, 440, 290, 310), floor])[0]!.side).toBe("bottom");
});

it("keeps one name's line off another's", () => {
  const wall = (left: number, right: number) => ({ key: null, loop: [{ x: left, y: 225 }, { x: right, y: 225 }, { x: right, y: 235 }, { x: left, y: 235 }] });
  // Walled in at both sides, it goes over the part, unless a line to the left is in its way there.
  const walls = [wall(301, 311), wall(319, 329)];
  expect(layLabels([label("b", 315, 230)], part, room, undefined, walls)[0]!.side).toBe("top");
  expect(layLabels([label("a", 330, 200), label("b", 315, 230)], part, room, undefined, walls).map((l) => [l.key, l.side])).toEqual([["a", "left"], ["b", "bottom"]]);
});

it("moves a label to the closer side when orbiting swings its anchor across the part", () => {
  // Orbiting swings a piece that used to be on the left over to the far right edge.
  const widePart = { left: 200, right: 600, top: 100, bottom: 400 };
  expect(layLabels([label("wing", 585, 250)], widePart, room, new Map([["wing", "left"]]))[0]!.side).toBe("right");
  // Orbiting a horizontal part into a tall skinny profile moves top labels onto the open left/right sides.
  const skinny = { left: 360, right: 440, top: 80, bottom: 420 };
  const laid = layLabels([label("pad", 390, 260), label("body", 410, 240)], skinny, room, new Map([["pad", "top"], ["body", "top"]]));
  expect(laid.every((l) => l.side === "left" || l.side === "right")).toBe(true);
});
