# Two-color coaster: a round coaster with a ring and a star inlaid, each a
# part of its own in its own color, sitting in a pocket a hair larger than
# it, so a two-filament print keeps them as solids.
import math
from build123d import *
from ocp_vscode import show

# [Coaster]
# Diameter
diameter = 100  # [70:1:130]
# Thickness
thickness = 5  # [3:0.5:8]
# Points of the star
points: int = 5  # [4:1:8]
# Depth of the inlays
depth = 1.2  # [0.6:0.2:2] advanced

# [Colors]
# Coaster color
coaster_color = "#2b2d42"
# Inlay color
inlay_color = "#edc531"

# [Hidden]
FIT = 0.02  # the gap that keeps an inlay a solid of its own


def star(r, grow=0):
    corners = []
    for i in range(points * 2):
        radius = (r if i % 2 == 0 else r * 0.45) + grow
        # Counterclockwise from the top point, so the face faces up and extrudes up.
        a = math.pi / 2 + math.pi * i / points
        corners.append((radius * math.cos(a), radius * math.sin(a)))
    return Polygon(corners)


def ring(grow=0):
    ring_r = diameter / 2 - 6
    return Circle(ring_r + 2 + grow) - Circle(ring_r - grow)


star_r = diameter / 4
top = thickness - depth
coaster = Cylinder(diameter / 2, thickness, align=(Align.CENTER, Align.CENTER, Align.MIN))
coaster -= Pos(0, 0, top - FIT) * extrude(ring(FIT) + star(star_r, FIT), depth + 1)
coaster = fillet(coaster.edges().group_by(Axis.Z)[-1].filter_by(GeomType.CIRCLE).sort_by(SortBy.RADIUS)[-1], 1)
coaster.label, coaster.color = "coaster", Color(coaster_color)

ring_inlay = Pos(0, 0, top) * extrude(ring(), depth)
ring_inlay.label, ring_inlay.color = "ring", Color(inlay_color)
star_inlay = Pos(0, 0, top) * extrude(star(star_r), depth)
star_inlay.label, star_inlay.color = "star", Color(inlay_color)

# One piece, its inlays in another color: printed as one object, a filament per color.
whole = Compound(children=[coaster, ring_inlay, star_inlay], label="coaster")
whole.one_piece = True
show(whole)
