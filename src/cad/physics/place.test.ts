import { describe, expect, it } from "vitest";
import { settingFor, wallBehind } from "./place";

const said = { names: [], props: [], fixed: null };

describe("the place a part is tried in", () => {
  it("is the one its program asks for, before anything it is called", () => {
    expect(settingFor({ ...said, asked: "garden", title: "Toy car" })).toBe("garden");
  });

  it("is told by the title, then what the whole is called, then the bodies, then the props", () => {
    expect(settingFor({ ...said, title: "Toy car", names: ["Planter"], props: ["Mug"] })).toBe("playroom");
    expect(settingFor({ ...said, title: "Untitled part", called: "toy car", names: ["Planter"] })).toBe("playroom");
    expect(settingFor({ ...said, title: "Untitled part", names: ["herb_pot"], props: ["Mug"] })).toBe("garden");
    expect(settingFor({ ...said, names: ["Holder"], props: ["Mug"] })).toBe("kitchen");
  });

  it("reads whole words: a scarf rack is no car, and a potential no pot", () => {
    expect(settingFor({ ...said, title: "Scarf potential" })).toBe("desk");
  });

  it("reads a word by those beside it, which can make another thing of it", () => {
    const where = (title: string) => settingFor({ ...said, title });
    // A plate, a block and a frame are mostly pieces of something, and a car is often what a thing is for.
    for (const title of ["Base plate", "Mounting plate with four holes", "License plate frame", "Name plate", "Terminal block", "Engine block", "Car phone mount", "Phone mount for car", "Living hinge box", "Drone frame", "OLED display case", "Apple Watch stand", "Pencil cup", "Magnifying glass", "Box you can stack", "Shoe rack", "Vacuum hose adapter", "Fish hook"])
      expect(where(title), title).toBe("desk");
    expect([where("Dinner plate rack"), where("Dish rack"), where("Soda can holder"), where("Double wall cup"), where("Oven knob")]).toEqual(Array(5).fill("kitchen"));
    expect([where("Toy blocks"), where("Car"), where("Rubber band car")]).toEqual(Array(3).fill("playroom"));
    expect([where("Watering can"), where("Rain gauge")]).toEqual(["garden", "garden"]);
    expect([where("Hex key holder"), where("Rack and pinion"), where("Hose clamp")]).toEqual(Array(3).fill("workbench"));
    expect([where("Tea light holder"), where("Couch cup holder")]).toEqual(["table", "table"]);
    expect([where("Key holder"), where("Wall mount for a Switch")]).toEqual(["wall", "wall"]);
  });

  it("takes what it is tried with for the thing itself, whatever else the word may name", () => {
    for (const [thing, place] of [["plate", "kitchen"], ["can", "kitchen"], ["glass", "kitchen"], ["block", "playroom"], ["plant", "garden"], ["book", "shelf"], ["phone", "desk"]] as const)
      expect(settingFor({ ...said, title: "Holder", props: [thing] }), thing).toBe(place);
  });

  it("is a wall only for what is mounted, or may be", () => {
    expect(settingFor({ ...said, title: "Coat hook", fixed: ["Hook"] })).toBe("wall");
    expect(settingFor({ ...said, title: "Coat hook" })).toBe("wall");
    expect(settingFor({ ...said, title: "Coat hook", fixed: [] })).not.toBe("wall");
    // A box has walls of its own.
    expect(settingFor({ ...said, title: "Untitled part", names: ["Front wall", "Back wall", "Floor"] })).toBe("desk");
    expect(settingFor({ ...said, title: "Wall thickness test" })).toBe("desk");
    expect(settingFor({ ...said, title: "Bracket for a wall" })).toBe("wall");
  });

  it("uses the real room for named horizontal hosts and studio for other drawn mounts", () => {
    expect(settingFor({ ...said, title: "Phone cradle", fixed: ["Cradle"] })).toBe("studio");
    expect(settingFor({ ...said, title: "Headphone hook", fixed: ["Desk edge", "Hook"] })).toBe("desk");
    expect(settingFor({ ...said, title: "Headphone hook", fixed: ["Desk & mount"] })).toBe("desk");
    expect(settingFor({ ...said, title: "Holder", fixed: ["Table top", "Hook"] })).toBe("table");
    expect(settingFor({ ...said, title: "Something" })).toBe("desk");
    for (const held of ["Wall", "wall_panel", "Thin 1 mm wall"]) expect(settingFor({ ...said, title: "Coat hook", fixed: [held, "Hook"] }), held).toBe("studio");
  });

  it("does not take the part for what holds it: a wall bracket is no wall", () => {
    for (const [title, fixed] of [["Wall bracket", "Wall bracket"], ["Coat hook", "Wall hook"], ["Wall shelf", "Shelf"], ["Towel rail", "Rail"], ["Hook for a door", "Door hook"]] as const) expect(settingFor({ ...said, title, fixed: [fixed] }), title).toBe("wall");
    expect(settingFor({ ...said, title: "Towel hook for a door", fixed: ["Door", "Hook"] })).toBe("studio");
  });
});

/** A box as the mesh has it: two triangles to a side, all of them body 0's. */
function boxed([x0, y0, z0]: number[], [x1, y1, z1]: number[]) {
  const at = [x0, x1].flatMap((x) => [y0, y1].flatMap((y) => [z0, z1].map((z) => [x!, y!, z!])));
  const sides = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
  const index = sides.flatMap(([a, b, c, d]) => [a!, b!, c!, a!, c!, d!]);
  return { positions: at.flat(), index, groups: [{ start: 0, count: index.length, body: 0 }] };
}

describe("the wall behind what is mounted", () => {
  it("is against its largest flat side", () => {
    const { at, toward } = wallBehind(boxed([0, -30, 0], [5, 30, 80]), new Set([0]));
    // Both broad sides are as large: the first of them, facing out from the part.
    expect([at[0], toward]).toEqual([5, [-1, 0, 0]]);
  });

  it("is the side away from who looks where two are alike", () => {
    expect(wallBehind(boxed([-20, -4, 0], [20, 4, 60]), new Set([0]))).toEqual({ at: [0, 4, 30], toward: [0, -1, 0] });
  });

  it("goes by the mounted bodies alone", () => {
    const [plate, far] = [boxed([-20, 0, 0], [20, 4, 60]), boxed([-90, 50, 0], [90, 60, 90])];
    const mesh = {
      positions: [...plate.positions, ...far.positions],
      index: [...plate.index, ...far.index.map((i) => i + 8)],
      groups: [...plate.groups, { start: 36, count: 36, body: 1 }],
    };
    expect(wallBehind(mesh, new Set([0])).at[1]).toBe(4);
  });
});
