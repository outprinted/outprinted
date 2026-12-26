# Toy car: a printed racer that rolls on two steel rods, with O-rings for tires
# and a peg driver who lifts out. The wheels are glued to the rods, and the rods
# turn in the body.
import copy

from build123d import *
from ocp_vscode import show

# [Car]
# Tire, an O-ring's inside × thickness
tire = "24 × 3"  # [20 × 3, 24 × 3, 28 × 3.5]
# Distance between the axles
wheelbase = 70  # [64:1:90]
# Width of the body
width = 34  # [30:1:46]

# [Fits]
# Gap round the axles where they turn
axle_gap = 0.4  # [0.3:0.05:0.6]
# Gap round the axles in the wheels
wheel_gap = 0.1  # [0.1:0.05:0.25]
# Gap round the driver
driver_gap = 0.4  # [0.3:0.05:0.7]

# [Colors]
# Body color
body_color = "#d9482b"
# Wheel color
wheel_color = "#f3ead8"
# Driver color
driver_color = "#2f6690"

# [Hidden]
ROD = 3  # the axles' steel rod
WHEEL_W = 8  # width of a wheel
SIDE = 1  # between a wheel and the body
PEG = 14  # across the driver
SEAT = 13  # how deep the driver sits
LOW = (Align.CENTER, Align.CENTER, Align.MIN)

tire_in, tire_t = (float(v) for v in tire.split(" × "))
groove = tire_in * 1.04 / 2  # an O-ring holds when it is stretched a little
radius = groove + tire_t
under = radius * 0.55  # the body's underside
nose, tail = wheelbase / 2 + radius + 3, -wheelbase / 2 - radius - 1
axles_at = (-wheelbase / 2, wheelbase / 2)

# The body, through ribs along it: where each stands, its share of the width and
# its height. They reach a little under the body, which is cut off flat there to print on.
ribs = [(tail, 0.56, 11), (axles_at[0], 0.9, 20), (-13, 1, 28), (12, 1, 20), (axles_at[1], 0.9, 16), (nose, 0.52, 10)]
body = loft([Plane.YZ.offset(x) * Pos(0, under + (high - 1.5) / 2) * RectangleRounded(width * share, high + 1.5, 5) for x, share, high in ribs])
body = split(body, Plane.XY.offset(under), keep=Keep.TOP)
ends = body.faces().filter_by(Plane.YZ)
body = fillet(ends.edges().filter_by(lambda e: e.center().Z > under + 0.5), 2.5)
body -= [Pos(x, 0, radius) * Rot(90, 0, 0) * Cylinder(ROD / 2 + fit(axle_gap, moving=True), width + 2) for x in axles_at]
seat = under + 21 - SEAT
body -= Pos(2, 0, seat) * Cylinder(PEG / 2 + fit(driver_gap), 40, align=LOW)
body.label, body.color = "body", Color(body_color)

driver = Pos(2, 0, seat) * (Cylinder(PEG / 2, SEAT + 6, align=LOW) + Pos(0, 0, SEAT + 12) * Sphere(PEG / 2 + 1.5))
driver = chamfer(driver.edges().group_by(Axis.Z)[0], 0.6)
driver.label, driver.color = "driver", Color(driver_color)

# A wheel, its groove holding the tire.
rim = Cylinder(groove + tire_t * 0.45, WHEEL_W, align=LOW) - Pos(0, 0, WHEEL_W / 2) * Torus(groove + tire_t / 2, tire_t / 2)
rim -= Cylinder(groove - 3.5, 2.5, align=LOW) - Cylinder(ROD / 2 + 2.5, 2.5, align=LOW)
rim -= Cylinder(ROD / 2 + fit(wheel_gap), 3 * WHEEL_W)
rubber = Pos(0, 0, WHEEL_W / 2) * Torus(groove + tire_t / 2, tire_t / 2)

wheels, tires, axles = [], [], []
for x in axles_at:
    for out in (-1, 1):
        at = Pos(x, out * (width / 2 + SIDE + WHEEL_W), radius) * Rot(90 * out, 0, 0)
        wheel, ring = at * copy.copy(rim), at * copy.copy(rubber)
        wheel.label, wheel.color = f"wheel {len(wheels) + 1}", Color(wheel_color)
        wheels.append(wheel)
        tires.append(hardware(ring, f"O-ring {tire_in:g} × {tire_t:g} mm, black rubber", color="#24262b", finish="rubber"))
    long = width + 2 * (SIDE + WHEEL_W) - 1
    rod = Pos(x, 0, radius) * Rot(90, 0, 0) * Cylinder(ROD / 2, long)
    axles.append(hardware(rod, f"Steel rod {ROD} mm, {long:g} mm long", color="#b9bec7", finish="metal"))
# What turns together: an axle with its two wheels and their tires.
rolling = [[axle, *wheels[2 * i : 2 * i + 2], *tires[2 * i : 2 * i + 2]] for i, axle in enumerate(axles)]


def roll(turn):  # [0:360] Wheels (°)
    for x, set_of in zip(axles_at, rolling):
        spin_about(set_of, (x, 0, radius), (0, 1, 0), turn)


def exploded():
    driver.location = Pos(0, 0, 30) * driver.location
    for i, (wheel, ring) in enumerate(zip(wheels, tires)):
        out = 1 if i % 2 else -1
        wheel.location = Pos(0, 25 * out, 0) * wheel.location
        ring.location = Pos(0, 45 * out, 0) * ring.location


def printed():
    body.location = Pos(0, 0, -under) * body.location
    driver.location = Pos(tail - 60, 0, -seat) * driver.location
    for i, wheel in enumerate(wheels):
        wheel.location = Pos(tail - 25, (i - 1.5) * (2 * radius + 5), WHEEL_W) * Rot(180, 0, 0)


# Trying it: the car on a playroom floor, a wall of blocks ahead of it.
hull = rigid_body([body, driver], collision="convex", label="car")
turning = 2 * wheels[0].volume * 1.1e-3 + axles[0].volume * 7.85e-3 + 2 * tires[0].volume * 1.2e-3  # g: PLA, steel, rubber
for x, set_of, name in zip(axles_at, rolling, ("rear axle", "front axle")):
    round_ones = [col_cylinder((x, y, radius), radius, WHEEL_W / 2, rot=(90, 0, 0)) for y in (-width / 2 - SIDE - WHEEL_W / 2, width / 2 + SIDE + WHEEL_W / 2)]
    joint(rigid_body(set_of, mass_g=turning, collision=round_ones, label=name), parent=hull, axis=(0, 1, 0), anchor=(x, 0, radius), damping=1e-5, label=name)
physics_scene(setting="playroom")
for y, z, color in ((-21, 20, "#f2b134"), (21, 20, "#3f78ad"), (0, 60, "#c62f35")):
    prop("block", pos=(210, y, z), color=color)
trial("Push it along", action="push", target=hull, force_n=0.35, dir=(1, 0, 0), duration_ms=250, run_ms=3000, at=(tail, 0, under + 8), slider=("How hard", 0.1, 0.8), expect={"min_displacement_mm": 100, "max_tilt_deg": 10})
trial("Send it down a ramp", action="tilt", target=hull, target_deg=8, dir=(1, 0, 0), slider=("Slope", 0, 20))
trial("Knock it sideways", action="bump", target=hull, force_n=0.8, dir=(0, 1, 0), at=(0, -width / 2, under + 14), slider=("How hard", 0.2, 3), expect={"max_tilt_deg": 20})
trial("Drop it", action="drop", target=hull, target_mm=60, slider=("Height", 10, 200), expect={"max_tilt_deg": 5})
readout("Speed", of=hull, measure="speed")
readout("Wheel turns", of="rear axle", measure="turns")

# Building it.
before_start("The driver and the tires are small enough to swallow: a car for children over three.")
build_step("Slide in the axles", *axles, note="They turn freely in the body. If one rubs, run a 3 mm drill through its hole by hand.")
build_step("Glue on the wheels", *wheels, tool="glue", note="A drop in the wheel, not on the body, or the axle sticks. Leave 1 mm between them.")
build_step("Stretch a tire over each wheel", *tires, note="Roll it on from the edge until it sits in the groove all the way round.")
build_step("Sit the driver in", driver)

show(Compound(children=[body, driver, *wheels, *tires, *axles], label="toy car"))
