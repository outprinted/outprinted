# Parametric Pipe Flange
# Dimensions in millimetres. Z is up.
import math
from build123d import *
from ocp_vscode import show

# [Flange Dimensions]
# Outside diameter of the flange
flange_od = 100  # [60:1:250]

# Thickness of the flange plate
flange_thickness = 8  # [3:0.5:30]

# Central pipe bore diameter
bore_dia = 50  # [15:1:150]

# [Bolt Pattern]
# Pitch circle diameter (PCD) of bolt holes
bolt_circle_dia = 80  # [30:1:200]

# Number of bolt holes
bolt_count: int = 6  # [3:1:24]

# Diameter of bolt clearance holes
bolt_hole_dia = 9  # [3:0.5:20]

# [Edge Finishing]
# Chamfer on outer edge (0 for square edge)
edge_chamfer = 0.5  # [0:0.1:2]

# Parameter validation
assert flange_thickness > 0, "Flange thickness must be greater than zero"
assert bore_dia > 0, "Bore diameter must be greater than zero"
assert flange_od > bore_dia, "Flange OD must be larger than bore diameter"
assert bolt_hole_dia > 0, "Bolt hole diameter must be greater than zero"
assert bolt_count >= 3, "Bolt count must be at least 3"
assert bore_dia < bolt_circle_dia - bolt_hole_dia, "Bore diameter must clear the bolt holes"
assert bolt_circle_dia + bolt_hole_dia < flange_od, "Bolt holes must fit within the flange outer diameter"
assert bolt_circle_dia * math.sin(math.pi / bolt_count) > bolt_hole_dia, "Bolt holes must not overlap each other"
assert edge_chamfer < flange_thickness / 2, "Chamfer must be less than half the flange thickness"

# Effective chamfer clamped safely within geometry
c = min(edge_chamfer, flange_thickness / 3, (flange_od - (bolt_circle_dia + bolt_hole_dia)) / 4)

# Outer disc with edge chamfers
flange = Pos(0, 0, flange_thickness / 2) * Cylinder(flange_od / 2, flange_thickness)
if c > 0.01:
    flange = chamfer(flange.edges().filter_by(GeomType.CIRCLE), c)

# Central bore through the flange
flange = flange - Pos(0, 0, flange_thickness / 2) * Cylinder(bore_dia / 2, flange_thickness + 2)

# Circular bolt hole pattern
for i in range(bolt_count):
    flange = flange - Rot(0, 0, i * 360.0 / bolt_count) * Pos(bolt_circle_dia / 2, 0, flange_thickness / 2) * Cylinder(bolt_hole_dia / 2, flange_thickness + 2)

flange.color = Color("#4a6984")  # Steel blue
show(flange)
