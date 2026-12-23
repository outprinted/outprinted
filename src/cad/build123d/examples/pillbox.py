# Pill box: a tray, a removable divider insert and a cap-style lid, an
# assembly of three pieces. Every piece clears its neighbors by the fit
# clearance, so each prints on its own; Explode lifts them apart.
from build123d import *
from ocp_vscode import show

# [Compartments]
# Compartments along the box
columns: int = 4  # [2:1:7]
# Rows of compartments
rows: int = 2  # [1:1:3]
# Inside size of one compartment
cell = 22  # [16:1:30]
# Height of the tray
height = 18  # [12:1:28]

# [Walls]
# Clearance between pieces that slide together
clearance = 0.3  # [0.2:0.05:0.5]
# Wall thickness of every piece
wall = 1.6  # [1.2:0.2:2.4] advanced

# [Colors]
# Tray color
tray_color = "#3d5a80"
# Insert color
insert_color = "#e0fbfc"
# Lid color
lid_color = "#ee6c4d"

# [Hidden]
SKIRT = 5  # height of the lid's skirt that hugs the tray
ROUND = 2  # rounding of the outside corners


def rounded(x, y, h, r):
    return extrude(RectangleRounded(x, y, r), h)


# The insert: a frame around a grid of cells, one wall between neighbors.
insert_x = columns * cell + (columns + 1) * wall
insert_y = rows * cell + (rows + 1) * wall
insert_h = height - wall - clearance
# The tray holds the insert with a clearance all round.
tray_x = insert_x + 2 * (wall + clearance)
tray_y = insert_y + 2 * (wall + clearance)

tray = rounded(tray_x, tray_y, height, ROUND)
tray -= Pos(0, 0, wall) * rounded(tray_x - 2 * wall, tray_y - 2 * wall, height, max(ROUND - wall, 0.5))
tray.label, tray.color = "tray", Color(tray_color)

insert = Pos(0, 0, wall) * Box(insert_x, insert_y, insert_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
cells = [
    Pos(-insert_x / 2 + wall + cell / 2 + i * (cell + wall), -insert_y / 2 + wall + cell / 2 + j * (cell + wall), wall * 2)
    * Box(cell, cell, insert_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
    for i in range(columns)
    for j in range(rows)
]
insert -= cells
insert.label, insert.color = "insert", Color(insert_color)

lid_x = tray_x + 2 * (wall + clearance)
lid_y = tray_y + 2 * (wall + clearance)
lid = Pos(0, 0, height + clearance - SKIRT) * rounded(lid_x, lid_y, SKIRT + wall, ROUND + wall)
lid -= Pos(0, 0, height + clearance - SKIRT) * rounded(tray_x + 2 * clearance, tray_y + 2 * clearance, SKIRT, ROUND + clearance)
lid.label, lid.color = "lid", Color(lid_color)

show(Compound(children=[tray, insert, lid], label="pill box"))
