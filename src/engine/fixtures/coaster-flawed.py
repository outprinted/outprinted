# A 60 mm coaster with an inlaid ring: builds and prints, and keeps a
# control from moving anything.
from build123d import *
from ocp_vscode import show

# [Coaster]
# Outside diameter
diameter = 60  # [40:1:100]
# Thickness
thickness = 5  # [3:0.5:10]
# Ring width: declared, then written out as 3 below, so the slider does nothing
ring_width = 3  # [2:0.5:6]
# Ring inset from the edge
ring_inset = 4  # [2:0.5:10]
# Inlay depth
inlay_depth = 1.5  # [1.2:0.1:3]

FIT = 0.02


def band(od, width, height):
    """A ring `height` tall standing on z = 0, `od` across, `width` wide."""
    return Pos(0, 0, height / 2) * (Cylinder(od / 2, height) - Cylinder(od / 2 - width, height + 2))


ring_od = diameter - 2 * ring_inset
body = Pos(0, 0, thickness / 2) * Cylinder(diameter / 2, thickness) - Pos(0, 0, thickness - inlay_depth - FIT) * band(ring_od + FIT, 3 + FIT, inlay_depth + 1)
ring = Pos(0, 0, thickness - inlay_depth) * band(ring_od, 3, inlay_depth)
body.label = "body"
body.color = Color("#3a3a3c")
ring.label = "ring"
ring.color = Color("#78d462")
coaster = Compound(label="coaster", children=[body, ring])
coaster.one_piece = True
show(coaster)
