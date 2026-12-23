# Wall bracket: an L of a wall plate and a shelf arm with a gusset between
# them, and two countersunk holes for M4 screws in the wall plate, one on
# each side of the gusset, placed from the plate's sides and top so they
# follow the plate at every size the sliders give it.
from build123d import *
from ocp_vscode import show

# [Bracket]
# Height of the wall plate
height = 70  # [50:1:120]
# Depth of the shelf arm
depth = 60  # [40:1:120]
# Width
width = 50  # [50:1:90]
# Thickness
thickness = 5  # [4:0.5:8] advanced

# [Screws]
# Screw holes in from the plate's sides
hole_inset = 10  # [7:1:12] advanced
# Screw holes down from the plate's top
hole_from_top = 20  # [8:1:30] advanced

# [Hidden]
CLEARANCE = 4.5  # M4 clearance hole
HEAD = 8.6  # M4 countersunk head

assert hole_inset >= HEAD / 2 + 2, "the screw holes must stay on the wall plate"
assert width / 2 - hole_inset - HEAD / 2 >= thickness, "the screw heads must clear the gusset"
assert hole_from_top >= HEAD / 2 + 2 and height - hole_from_top >= thickness + HEAD / 2, "the screw holes must stay between the arm and the plate's top"

hole_y = width / 2 - hole_inset
hole_z = height - hole_from_top

wall = Box(thickness, width, height, align=(Align.MIN, Align.CENTER, Align.MIN))
arm = Box(depth, width, thickness, align=(Align.MIN, Align.CENTER, Align.MIN))
gusset = Rot(90, 0, 0) * extrude(Polygon([(thickness, 0), (depth * 0.8, 0), (thickness, height * 0.8)]), thickness / 2, both=True)
bracket = wall + arm + gusset

# Two countersunk holes through the wall plate, the heads on the shelf's side.
screw = Cylinder(CLEARANCE / 2, thickness * 3) + Pos(0, 0, thickness / 2) * Cone(CLEARANCE / 2, HEAD / 2, (HEAD - CLEARANCE) / 2, align=(Align.CENTER, Align.CENTER, Align.MAX))
bracket -= [
    Pos(thickness / 2, -hole_y, hole_z) * Rot(0, 90, 0) * screw,
    Pos(thickness / 2, hole_y, hole_z) * Rot(0, 90, 0) * screw,
]

# A rounded edge where the arm's top meets the wall.
inner = bracket.edges().filter_by(Axis.Y).filter_by_position(Axis.X, thickness - 0.01, thickness + 0.01).filter_by_position(Axis.Z, thickness - 0.01, thickness + 0.01)
bracket = fillet(inner, 3)
bracket.label, bracket.color = "bracket", Color("#5b7fa6")
show(bracket)
