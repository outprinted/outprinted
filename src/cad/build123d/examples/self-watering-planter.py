# Self-watering planter: a pot that hangs in a tank by its rim. Two cotton wicks lift
# the water into the soil as fast as the plant drinks it, so you fill it once in a while.
from math import cos, pi, radians, sin

from build123d import *
from ocp_vscode import show

# [Plant]
# Milliliters the plant drinks in a day
drinks = 40  # [15:5:80]
# Days between fills
days = 10  # [3:1:21]

# [Pot]
# Width of the soil
soil_width = 100  # [90:1:140]
# Depth of the soil
soil_depth = 72  # [60:1:120]

# [Build]
# Wall
wall = 2.4  # [2:0.2:3.2] advanced
# Gap round the pot in the tank
pot_gap = 0.8  # [0.5:0.1:1.5] advanced

# [Colors]
# Tank color
tank_color = "#e8dfd0"
# Pot color
pot_color = "#3f6f5c"

# [Hidden]
FLOOR = 3
SIDES = 11  # facets round the tank
RIM = 5  # how far the pot's rim reaches over the tank
LIFT = 90  # the highest a wick is asked to lift, a little under what soil manages
ROPE = 6
TUBE = 8  # radius of the filling tube, inside
LOW = (Align.CENTER, Align.CENTER, Align.MIN)

pot_r = soil_width / 2 + wall
bore = pot_r + pot_gap
area = pi * bore**2
level = min(1.15 * drinks * days * 1000 / area, LIFT - 8)  # the water, full: a little more than the days take
overflow = FLOOR + level
pot_z = overflow + 8  # the pot hangs clear of it, so the soil never stands in water
top = pot_z + wall + soil_depth  # where the pot's rim starts


def ring(r, z, turn):
    return [Vector(r * cos(radians(a)), r * sin(radians(a)), z) for a in (360 * (i + turn / 2) / SIDES for i in range(SIDES))]


def faceted(*rings):
    """A solid of flat triangles over rings of points, each turned half a facet from the one under it."""
    faces = [Face(Wire.make_polygon(r)) for r in (rings[0], rings[-1])]
    for k, (low, high) in enumerate(zip(rings, rings[1:])):
        for i in range(SIDES):
            j = (i + 1) % SIDES
            a, b = (j, i) if k % 2 == 0 else (i, j)
            faces += [Face(Wire.make_polygon([low[i], low[j], high[i if k % 2 == 0 else j]])), Face(Wire.make_polygon([high[i], high[j], low[a]]))]
    return Solid(Shell(faces))


# The tank: facets outside, a round bore inside, and a cone at the top that the rim sits in.
flat = (bore + RIM) / cos(pi / SIDES)  # so the thinnest of a facet still clears the seat
tank = faceted(ring(max(flat * 0.92, (bore + wall) / cos(pi / SIDES)), 0, 0), ring(flat * 1.06, top * 0.45, 1), ring(flat + 1, top, 0))
tank -= Pos(0, 0, FLOOR) * Cylinder(bore, top, align=LOW)
tank -= Pos(0, 0, top - RIM + 2) * Cone(bore, bore + RIM - 2, RIM - 2, align=LOW)
tank -= Pos(0, 0, overflow + 2.5) * Rot(-90, 0, 0) * Cylinder(2.5, 2 * flat, align=LOW)  # its lower edge is where it runs out
tank.label, tank.color = "tank", Color(tank_color)

# The pot: its rim is a cone too, so it centers itself and prints without support.
pot = Pos(0, 0, pot_z) * Cylinder(pot_r, wall + soil_depth + 3, align=LOW)
pot += Pos(0, 0, top - RIM + 2) * Cone(bore - pot_gap, bore + RIM - 2 - pot_gap, RIM - 2, align=LOW)
pot += Pos(0, 0, top) * Cylinder(bore + RIM - 2, 3, align=LOW)
pot -= Pos(0, 0, pot_z + wall) * Cylinder(soil_width / 2, top, align=LOW)
spout = Pos(0, soil_width / 2 - TUBE - 0.6, pot_z)
pot += spout * Cylinder(TUBE + 1.6, wall + soil_depth, align=LOW) & Pos(0, 0, pot_z) * Cylinder(pot_r, top, align=LOW)
pot -= spout * Cylinder(TUBE, top, align=LOW)
wick_at = [(0, -24), (0, 12)]
pot -= [Pos(x, y, pot_z) * Cylinder(ROPE / 2 + 0.3, wall, align=LOW) for x, y in wick_at]
pot.label, pot.color = "pot", Color(pot_color)

# Bought: the wicks from the floor of the tank to halfway up the soil, and the soil round them.
wick_long = pot_z - FLOOR + soil_depth / 2
ropes = [Pos(x, y, FLOOR) * Cylinder(ROPE / 2, wick_long, align=LOW) for x, y in wick_at]
soil = Pos(0, 0, pot_z + wall) * Cylinder(soil_width / 2, soil_depth - 12, align=LOW) - spout * Cylinder(TUBE + 1.6, top, align=LOW) - ropes
wicks = Compound(children=[hardware(r, f"Cotton wick, {ROPE} × {wick_long:.0f} mm", color="#efeadf", finish="matte") for r in ropes])
liters = soil.volume / 1e6
soil = hardware(soil, f"Potting mix, {liters:.1f} l", color="#4b382b", finish="matte")

pieces = [tank, pot, wicks, soil]


def exploded():
    pot.location = Pos(0, 0, top + 20)
    wicks.location = Pos(0, 0, top + 40)
    soil.location = Pos(0, 0, 2 * top + 40)


def printed():
    pot.location = Pos(2 * flat + 20, 0, -pot_z)


# Trying it on a shelf, full: the prints about half solid, the mix moist at about 0.7 kg a liter, and the water.
full = area * level / 1e6  # liters
planter = rigid_body(pieces, mass_g=(tank.volume + pot.volume) * 0.6e-3 + (0.7 * liters + full) * 1000, collision="convex", label="planter")
physics_scene(setting="shelf")
prop("glass", pos=(flat + 70, -20))
trial("Knock it", action="bump", target=planter, force_n=6, dir=(0, 1, 0), at=(0, -flat, top - 8), slider=("How hard", 1, 40), expect={"max_tilt_deg": 10})
trial("Tilt it", action="tilt", target=planter, target_deg=12, dir=(1, 0, 0), slider=("Tilt angle", 0, 50), expect={"max_tilt_deg": 5})
trial("Shake it", action="shake", target=planter, target_mm=4, dir=(1, 0, 0), duration_ms=1500, slider=("How far", 1, 20), expect={"max_tilt_deg": 10})

# Building it.
before_start("The tank has to hold water: print it with 4 walls, and leave it full over the sink for an hour before you use it.")
build_step("Hang the pot in the tank", pot, note="Turn its filling tube to the back, over the small hole in the tank.")
build_step("Thread the wicks", wicks, note="They are cut from cotton rope. Wet them, push each through the floor of the pot down to the bottom of the tank, and leave the rest standing.")
build_step("Fill in the soil and the plant", soil, note="Hold the wicks upright while you fill, so they end in the middle of the roots.")
build_step("Water it", soil, note=f"Once from above, to get the wicks going. Then {full * 1000:.0f} ml into the tube, or until it runs out of the small hole.")


@study(
    "Watering",
    input="Water in the tank",
    unit="ml",
    to=(0, round(1300 * full, -1)),
    start=max(round(950 * full), drinks * days) if drinks * days <= 1000 * full else round(950 * full),
    about="How long a filling lasts, and how much goes in.",
    assumes=(f"The plant drinks {drinks} ml every day. It is less in winter and more in the sun.", "What the soil holds when the tank runs dry is a reserve on top."),
    sources=(
        "Berger, Essah and Blanusa, Journal of Building Engineering, 2024: a potted ficus drank 35 ml a day in winter and 58 in summer, a pothos 67.",
        "University of Kentucky, AEN-157: soil lifts water about 100 mm.",
    ),
    section=("x", 0),
    fill=(tank, lambda ml: FLOOR + ml * 1000 / area),
)
def watering(ml):
    deep = ml * 1000 / area
    return {
        "Lasts": (ml / drinks, "days", tank, "min", days, "the days you asked for"),
        "Room under the overflow": (level - deep, "mm", tank, (0, bore, overflow), "min", 0, "it runs out of the hole"),
        "Lift to the pot": (max(0, pot_z - FLOOR - deep), "mm", wicks, (*wick_at[1], pot_z), "max", 100, "as high as soil lifts water"),
    }


show(Compound(children=pieces, label="self-watering planter"))
