# Threaded jar: a round jar with an ISO thread on its neck and a lid with the
# matching inside thread, made with bd_warehouse's threads. The two are an
# assembly: Explode lifts the lid off.
from bd_warehouse.thread import IsoThread
from build123d import *
from ocp_vscode import show

# [Jar]
# Outside diameter
diameter = 60  # [40:1:100]
# Height of the jar
height = 70  # [40:1:150]
# Wall
wall = 2.4  # [1.6:0.2:4] advanced

# [Thread]
# Clearance between the threads
clearance = 0.4  # [0.2:0.05:0.8]
# Thread pitch
pitch = 3  # [2:0.5:4] advanced
# Height of the threaded neck
neck = 12  # [8:1:20] advanced

# [Colors]
# Jar color
jar_color = "#4a7c59"
# Lid color
lid_color = "#f2c14e"

thread_d = diameter - 2 * wall - 4
assert thread_d > 20, "the jar is too narrow for its wall and thread"

# The neck's core is the thread's own root, so the thread stands on it with no gap.
thread = IsoThread(thread_d, pitch, neck, end_finishes=("fade", "fade"))
body = Cylinder(diameter / 2, height - neck, align=(Align.CENTER, Align.CENTER, Align.MIN))
core = Pos(0, 0, height - neck) * Cylinder(thread.min_radius, neck, align=(Align.CENTER, Align.CENTER, Align.MIN))
jar = body + core + Pos(0, 0, height - neck) * thread
jar -= Pos(0, 0, wall) * Cylinder(thread.min_radius - wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
jar.label, jar.color = "jar", Color(jar_color)

# The lid: a cap whose inside thread is the jar's, cut a clearance larger and
# turned half a turn, so its teeth, starting at the same height, sit between the jar's.
lid_d = diameter
cap = Pos(0, 0, height - neck) * Cylinder(lid_d / 2, neck + wall, align=(Align.CENTER, Align.CENTER, Align.MIN))
cap -= Pos(0, 0, height - neck) * Cylinder(thread_d / 2 + clearance, neck, align=(Align.CENTER, Align.CENTER, Align.MIN))
inside = Pos(0, 0, height - neck) * Rot(0, 0, 180) * IsoThread(thread_d + 2 * clearance, pitch, neck, external=False, end_finishes=("fade", "fade"))
lid = cap + inside
lid.label, lid.color = "lid", Color(lid_color)

show(Compound(children=[jar, lid], label="threaded jar"))
