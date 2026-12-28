import { expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { compilePhysicsScene } from "./compile";

/** What is bought goes along with what it is mounted on, in a program that says nothing of physics. */

const BOUGHT = `from build123d import *
from ocp_vscode import show

def bought(shape, label, **marks):
    shape.label, shape.bought = label, "after"
    for name, value in marks.items():
        setattr(shape, name, value)
    return shape

box = Pos(0, 0, 15) * Box(60, 40, 30) - Pos(0, 0, 18) * Box(54, 34, 30) + Pos(-24, 0, 15) * Box(8, 34, 30) - Pos(-24, 0, 28.5) * Cylinder(4.1, 3.2)
box.label = "Box"
lid = Pos(0, 0, 32) * Box(60, 40, 4) - Pos(-24, 0, 31.5) * Cylinder(4.1, 3.2)
lid.label = "Lid"
# Each in a pocket of its own piece, the two of them a hair apart.
low = bought(Pos(-24, 0, 28.45) * Cylinder(4, 3), "Magnet below")
high = bought(Pos(-24, 0, 31.55) * Cylinder(4, 3), "Magnet above")
# A motor on the box's side, and what is on the motor's shaft and touches nothing else.
motor = bought(Compound(children=[Pos(40, 0, 12) * Box(20, 20, 20), Pos(55, 0, 12) * Rot(0, 90, 0) * Cylinder(2, 10)]), "Motor")
prop = bought(Pos(57, 0, 12) * Rot(0, 90, 0) * (Cylinder(20, 2) - Cylinder(2.05, 2)), "Propeller")
# A lead off it a long way out, that bends.
lead = bought(Pos(80, 9, 12) * Rot(0, 90, 0) * Cylinder(1, 60), "Lead", gives_way=True)
wall = bought(Pos(0, 40, 15) * Box(200, 40, 60), "Wall", fixed=True)
ball = bought(Pos(-80, 0, 10) * Sphere(10), "Ball")
board = bought(Pos(0, -60, 5) * Box(100, 40, 10), "Wood board")
show(Compound(children=[box, lid, low, high, motor, prop, lead, wall, ball, board], label="Fan box"))
`;

it("takes along what is bought with the piece it is mounted on, and leaves what stands by itself apart", { timeout: 60_000 }, async () => {
  const doc = await getSession(`mounted-${Date.now()}`);
  const built = await mutateCode(doc, () => BOUGHT, "A box with what is bought for it");
  expect(built.ok, JSON.stringify(built)).toBe(true);
  const { bodies, solidCount } = await compilePhysicsScene(doc);
  const by = Object.fromEntries(bodies.map((b) => [b.label, b]));
  expect(Object.keys(by).sort()).toEqual(["Ball", "Box", "Lid", "Wood board"]);
  expect(by.Lid!.solids).toHaveLength(2);
  expect(by.Box!.solids).toHaveLength(6);
  // The wall it stands by stays where it is, and is no body.
  expect(bodies.flatMap((b) => b.solids)).toHaveLength(solidCount - 1);
  // What bends is weighed and met by nothing.
  expect(by.Box!.collisionExcludedSolids).toHaveLength(1);
  // 40 cm³ of wood, not of steel.
  expect(by["Wood board"]!.massG).toBeCloseTo(28, 0);
});
