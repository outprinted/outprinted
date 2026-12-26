# Desk speaker: a small closed box round a 5 cm driver, the Visaton FRS 5 X. The
# driver screws to the grille from behind, and four screws close the back, all of
# them into brass inserts melted into the print, so it opens as often as you like.
from math import log10, sqrt

from build123d import *
from ocp_vscode import show

# [Box]
# Width
width = 98  # [94:1:140]
# Height
height = 94  # [92:1:140]
# Depth of the cabinet
depth = 80  # [58:1:140]

# [Fits]
# Gap round the grille in the cabinet
grille_gap = 0.2  # [0.1:0.05:0.4]

# [Build]
# Wall
wall = 3.2  # [2.4:0.2:4] advanced

# [Colors]
# Cabinet color
cabinet_color = "#efe4d2"
# Grille color
grille_color = "#b5482a"

# [Hidden]
CORNER = 20  # rounding of the box
FRAME = 2.4  # the rim in front of the grille
GRILLE = 6  # thickness of the grille
BACK = 5  # thickness of the back
# The driver by its data sheet: hole spacing, flange, front ring and its height, magnet, depth behind the flange, weight (g).
HOLES, FLANGE, RING, RING_H, MAGNET, DEEP, WEIGHT = 60, 52.5, 50, 1.5, 45, 33.5, 140
FOOT = 3  # height of a rubber foot
LOW = (Align.CENTER, Align.CENTER, Align.MIN)

insert_d, insert_deep = insert_hole("M3", "Medium")
post_r = insert_d / 2 + 2.6


def block(inset, z, tall, rounding=None):
    """A rounded block, `inset` in from the outside of the box, from `z` up."""
    return Pos(0, 0, z) * extrude(RectangleRounded(width - 2 * inset, height - 2 * inset, rounding or CORNER - inset), tall)


def holes(points, z, d, tall):
    return [Pos(x, y, z) * Cylinder(d / 2, tall, align=LOW) for x, y in points]


# All of it is drawn lying on its face, as the cabinet prints, and stood up at the end.
out = (CORNER - wall - 3) * sqrt(0.5) - CORNER
posts = [(sx * (width / 2 + out), sy * (height / 2 + out)) for sx, sy in ((1, 1), (-1, 1), (-1, -1), (1, -1))]
lugs = [(-HOLES / 2, 0), (HOLES / 2, 0)]

cabinet = chamfer(block(0, 0, depth).edges().group_by(Axis.Z)[0], 1.6)
cabinet -= block(wall, FRAME, depth)
cabinet -= block(7, -1, FRAME + 2, CORNER + 8)  # the window
cabinet += [p & block(1, 0, depth) for p in holes(posts, FRAME, 2 * post_r, depth - FRAME)]
cabinet -= holes(posts, depth - 9, insert_d, 10)
cabinet.label, cabinet.color = "cabinet", Color(cabinet_color)

# The grille: grooves all over it, cut through where the driver is behind them.
face = FRAME + GRILLE
grille = block(wall + fit(grille_gap), FRAME, GRILLE, 36)  # its rounding clears the posts
rows = [Pos(0, y, 0) * SlotOverall(width, 3) for y in range(-int(height / 12) * 6 - 3, int(height / 2), 6)]
grooves = Sketch() + rows
grille -= Pos(0, 0, FRAME) * extrude(grooves & RectangleRounded(width - 26, height - 26, CORNER), 1.6)
grille -= extrude(grooves & Circle(23), depth)
grille += holes(lugs, face, 10, RING_H)
grille -= holes(lugs, face + RING_H - insert_deep, insert_d, depth)
grille.label, grille.color = "grille", Color(grille_color)

back = chamfer(block(0, depth, BACK).edges().group_by(Axis.Z)[-1], 1.6)
back -= holes(posts, depth - 1, clearance_hole("M3"), 2 * BACK) + holes(posts, depth + BACK - 3.2, 6.2, BACK)
back -= Pos(0, height / 2 - 20, depth) * Cylinder(2.6, 3 * BACK)  # for the cable
back.label, back.color = "back", Color(grille_color)

seat = face + RING_H
flange = Pos(0, 0, seat) * extrude(make_hull(Circle(FLANGE / 2).edges() + [e for p in lugs for e in (Pos(*p) * Circle(4)).edges()]), 1)
flange += Pos(0, 0, face) * (Cylinder(RING / 2, RING_H, align=LOW) - Cone(23, 21, RING_H, align=LOW))
flange += Pos(0, 0, seat) * (Cone(24, 18, 15, align=LOW) - Cone(21, 7, 12, align=LOW))
flange -= holes(lugs, face, 4.2, 10)
magnet = Pos(0, 0, seat + 15) * Cylinder(MAGNET / 2, DEEP - 15, align=LOW)
flange.color, magnet.color, magnet.finish = Color("#26282d"), Color("#8c929c"), "metal"
driver = hardware(Compound(children=[flange, magnet]), "Visaton FRS 5 X loudspeaker, 8 Ω")

post_inserts = heat_set_insert("M3", [Pos(x, y, depth - 4) for x, y in posts], variant="Medium")
lug_inserts = heat_set_insert("M3", [Pos(x, y, seat - 4) for x, y in lugs], variant="Medium")
washers = fastener("washer", "M3", loc=[Pos(x, y, seat + 1) for x, y in lugs])
lug_screws = fastener("bhcs", "M3", 6, [Pos(x, y, seat + 1.5) for x, y in lugs])
back_screws = fastener("shcs", "M3", 8, [Pos(x, y, depth + BACK - 3.2) for x, y in posts])
foot = Pos(0, height / 2, 0) * Rot(-90, 0, 0) * Cylinder(5, FOOT, align=LOW)
feet = Compound(children=[hardware(Pos(x, 0, z) * foot, "Rubber foot, stick-on, 10 × 3 mm", color="#2b2d33", finish="rubber") for x in (-22, 22) for z in (14, depth - 8)])

pieces = [cabinet, grille, back, driver, post_inserts, lug_inserts, washers, lug_screws, back_screws, feet]
# Stood up: what lay on the bed is the front.
stand = Pos(0, -depth / 2, height / 2 + FOOT) * Rot(-90, 0, 0)
for p in pieces:
    p.location = stand * p.location


def exploded():
    for p, away in ((grille, -60), (post_inserts, 25), (lug_inserts, -25), (driver, 45), (washers, 75), (lug_screws, 90), (back, 150), (back_screws, 190)):
        p.location = Pos(0, away, 0) * p.location
    feet.location = Pos(0, 0, -25) * feet.location


def printed():
    cabinet.location = Location()
    grille.location = Pos(width + 10, 0, -FRAME)
    back.location = Pos(0, height + 10, depth + BACK) * Rot(180, 0, 0)


# Trying it, on a desk. Its weight: the prints, the driver, the inserts and screws.
speaker = rigid_body(pieces, mass_g=(cabinet.volume + grille.volume + back.volume) * 1.05e-3 + WEIGHT + 12, collision="convex", label="speaker")
physics_scene(setting="desk")
prop("phone", pos=(width / 2 + 75, -10))
prop("mug", pos=(-width / 2 - 80, 0))
top_edge = (0, -depth / 2, height + FOOT - 12)
trial("Knock it", action="bump", target=speaker, force_n=3, dir=(0, 1, 0), at=top_edge, slider=("How hard", 1, 15), expect={"max_tilt_deg": 10})
trial("Tilt it", action="tilt", target=speaker, target_deg=15, dir=(0, 1, 0), slider=("Tilt angle", 0, 45), expect={"max_tilt_deg": 5})
trial("Push it back", action="slide", target=speaker, target_mm=60, dir=(0, 1, 0), at=(0, -depth / 2, height / 2), slider=("How far", 10, 150), expect={"max_tilt_deg": 5})

# Building it, face down, its open back up.
echo(bom="Speaker cable, 2 × 0.75 mm², 2 m")
echo(bom="Foam sealing tape, 6 × 2 mm")
BACK_UP = (0, 1, 0)
before_start("The box has to be airtight for the bass: print the walls solid, and keep the foam tape at hand.")
build_step("Melt 4 inserts into the cabinet", post_inserts, up=BACK_UP, tool="soldering-iron", note="Rest the hot iron on each until it is flush with its post, and let it cool.")
build_step("Melt 2 inserts into the grille", lug_inserts, up=BACK_UP, tool="soldering-iron", note="Stop flush: there is only a thin skin in front of them.")
build_step("Glue in the grille", grille, up=BACK_UP, tool="glue", note="Its grooves face out. A thin line all round the rim holds it and keeps the air in.")
build_step("Set the driver on the grille", driver, up=BACK_UP)
build_step("Screw the driver down", washers, lug_screws, up=BACK_UP, note="Tighten the two in turns, so it sits flat.")
build_step("Solder on the cable", driver, up=BACK_UP, tool="soldering-iron", note="Bring it in through the hole in the back first, and seal the hole with hot glue.")
build_step("Put on the back", back, up=BACK_UP, note="Foam tape round the rim first.")
build_step("Fasten the back", back_screws, up=BACK_UP, note="Start all four by hand, then tighten them across from each other.")
build_step("Stick on the feet", feet, up=(0, 0, -1), note="Wipe the bottom clean first.")

# What the size of the box does to the bass: a closed box is a spring of air behind the cone.
cavity = block(wall, face, depth - face) - holes(posts, face, 2 * post_r, depth - face)
air = (cavity.volume - flange.volume - magnet.volume) / 1e6  # liters
cavity_area = cavity.volume / (depth - face)
FS, QTS, VAS = 190, 0.7, 0.23  # Hz, none, liters


def deep_for(liters):
    """How deep the cabinet is with that much air in it, mm."""
    return depth + (liters - air) * 1e6 / cavity_area


@study(
    "Box size",
    input="Air in the box",
    unit="l",
    to=(0.1, max(1, round(air * 1.5, 1))),
    start=round(air, 2),
    about="How small the box can get before the bass booms.",
    assumes=("The box is closed and airtight, with no wool in it.", "The room is left out: a wall behind the speaker lifts the bass."),
    sources=("R. H. Small, Closed-Box Loudspeaker Systems, 1972.", "Visaton's data sheet for the FRS 5 X: resonance 190 Hz, Qts 0.7, Vas 0.23 l."),
    section=("x", 0),
    fill=(cabinet, lambda liters: deep_for(liters) - depth / 2, "y"),
)
def box_size(liters):
    stiffer = sqrt(1 + VAS / liters)
    q = QTS * stiffer
    c = 1 / q**2 - 2
    return {
        "Boom": (20 * log10(q**2 / sqrt(q**2 - 0.25)) if q > sqrt(0.5) else 0, "dB", cabinet, "max", 1, "about the least an ear hears"),
        "Plays down to": (FS * stiffer * sqrt((c + sqrt(c * c + 4)) / 2), "Hz", driver),
        "Resonance in the box": (FS * stiffer, "Hz"),
        "Depth to set for it": (deep_for(liters), "mm", back, "min", seat + DEEP, "where the back meets the driver"),
    }


show(Compound(children=pieces, label="desk speaker"))
