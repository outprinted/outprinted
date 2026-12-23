# Generates the STEP fixtures used by the import tests:
#   .cache/build123d/python/bin/python3 -I build123d/runner.py src/engine/fixtures/step-fixtures.py out.step '[]' .cache/build123d/fonts
# Writes bracket.step, pinned-inch.step, nested.step, and ball.step in the current directory.
from build123d import *
from ocp_vscode import show

# Bracket plate: 40 x 30 x 5 mm, four M3 clearance holes 8 mm from corners,
# central boss d=12 h=8 with 5 mm bore, and 3 mm vertical corner fillets.
plate = Box(40, 30, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate = fillet(plate.edges().filter_by(Axis.Z), 3)
plate = plate + Pos(0, 0, 5) * Cylinder(6, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
for x in (-12.0, 12.0):
    for y in (-7.0, 7.0):
        plate = plate - Pos(x, y, 0) * Cylinder(1.7, 20)
plate = plate - Cylinder(2.5, 40)
plate.label = "plate"
plate.color = Color(0.2, 0.45, 0.8)
export_step(plate, "bracket.step")

# Two-solid inch assembly with distinct labels and colors.
base = Box(1, 1, 0.25, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
base.color = Color(0.85, 0.2, 0.2)
pin = Pos(0, 0, 0.25) * Cylinder(0.125, 0.5, align=(Align.CENTER, Align.CENTER, Align.MIN))
pin.label = "pin"
pin.color = Color(0.9, 0.8, 0.1)
export_step(Compound(label="pinned", children=[base, pin]), "pinned-inch.step", unit=Unit.IN)

# Nested assembly: floor + blue gearbox containing red input gear and inherited-blue output gear.
floor = Box(40, 40, 5)
floor.label = "base"
input_gear = Pos(-10, 0, 10) * Cylinder(5, 10)
input_gear.label = "input gear"
input_gear.color = Color("red")
output_gear = Pos(10, 0, 10) * Cylinder(5, 10)
output_gear.label = "output gear"
gearbox = Compound(label="gearbox", children=[input_gear, output_gear])
gearbox.color = Color("blue")
export_step(Compound(label="machine", children=[floor, gearbox]), "nested.step")

# Sphere fixture (poles are degenerate zero-length edges in OCCT).
ball = Sphere(5)
ball.label = "ball"
export_step(ball, "ball.step")

show(plate)
