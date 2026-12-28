import { listed } from "@platform/shared/fmt.ts";
import type { PlacedSection } from "../commands/guide";
import { FINISHES } from "./mesh/triangles";
import { LAYERS } from "./print/printers";
import { MATERIALS } from "./print/settings";
import { PRINT_WALL } from "./shapes";

/**
 * CAD, build123d, checks, import, measure, print, and bought-part sections of
 * the modeling guide (`commands/guide.ts buildGuide`).
 */

export const LIBRARIES = {
  docs: 'build123d and bd_warehouse in Python: library_docs("spur gear") lists matches by words (a remembered name may not exist, or take its arguments in another order); library_docs("SpurGear") returns its signature, its docstring and the line that imports it. bd_warehouse has gears, threads, fasteners, bearings, flanges, pipes and sprockets.',
  web: "The web: build123d code for it (\"build123d\" in a search finds examples on GitHub and in build123d's own docs), and a product's or a standard's sizes from its maker's own pages. A helper written elsewhere goes beside main.py as a module of its own and is imported by its name (`from gear_train import planet_carrier`), its source and license in SOURCES.md.",
};

/** "Writing good build123d". */
export const writing = (): string => `## Writing good build123d
Programs are Python on build123d. Prefer algebra mode — a shape is a value, made of primitives and combined with operators — though builder mode (\`with BuildPart()\`, \`BuildSketch\`, \`BuildLine\`) works too when it fits a sketch or loft better.
\`\`\`python
from build123d import *
from ocp_vscode import show

# [Box]
# Outside width
width = 60  # [30:1:120]
# Wall (mm)
wall = 2  # [1.2:0.2:4]

# [Colors]
# Body color
body_color = "#2E3742"
# Lid color
lid_color = "#F28C28"

body = Box(width, 40, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Pos(0, 0, wall) * Box(width - 2 * wall, 40 - 2 * wall, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label, body.color = "body", Color(body_color)

lid = Pos(0, 0, 30) * Box(width, 40, wall, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid.label, lid.color = "lid", Color(lid_color)

show(Compound(children=[body, lid], label="box"))
\`\`\`
- main.py imports \`from build123d import *\` and \`from ocp_vscode import show\`, and ends with \`show(...)\` of what it builds: one part, or an assembly, \`Compound(children=[...], label="...")\`. What it shows last is the build, an exact solid: measured, pictured and exported as it is.
- The top level holds the parameters, each a \`lower_snake_case\` literal assignment (number, \`bool\`, string, or 1–4 number list/tuple; annotate \`: int\` for a whole-number slider), constants in \`UPPER_CASE\`, and derived values.
- Primitives are centered on the origin: \`Box(20, 10, 5)\` spans z from −2.5 to 2.5. \`align=(Align.CENTER, Align.CENTER, Align.MIN)\` stands one on z = 0; \`align=None\` is its raw datum, not its center.
- Place with \`Pos(x, y, z) * shape\` and \`Rot(x, y, z) * shape\`, which compose (\`Pos(0, 0, 5) * Rot(0, 0, 45) * shape\`); \`.moved(loc)\` adds a placement; \`.located(loc)\` replaces it, and a rotation made before is lost. \`Rot(x, y, z)\` turns about Z first, then Y, then X: \`Rot(90, 0, 90)\` stands a word on its end; \`Rot(0, 0, 90) * Rot(90, 0, 0)\` stands it up, then turns it.
- Text or a sketch on a face is placed with that face's plane, not with turns: \`Plane.XZ * Text("ABC", 10)\` reads along +X, facing −Y; \`Plane.YZ\` reads along +Y, facing +X; \`Plane(origin, x_dir=..., z_dir=...)\` reads along x_dir, facing z_dir, out of the face. \`Text\` draws the same letters on every system in the fonts the app ships: Liberation Sans (the default, its \`"Arial"\`), Liberation Serif and Liberation Mono, and the single-line \`"singleline"\`, which library_docs lists (\`shipped_fonts\`) with the names each answers to; a font named otherwise is the machine's own, which another machine draws otherwise.
- Combine with operators: \`a + b\` joins, \`a - b\` cuts, \`a & b\` keeps what both share. Many cuts go in one batch: \`part -= [Pos(x, y, 0) * Cylinder(2, 20) for x, y in holes]\`. A cutter that goes through spans the material with a margin, taller than the part.
- 2D shapes are faces: \`Rectangle\`, \`Circle\`, \`Polygon\`, \`SlotOverall\`, \`Text\`; \`extrude(face, amount=5)\`, \`revolve(face, Axis.Z)\`, \`loft([...])\` and \`sweep(face, path)\` make solids of them. A face extrudes the way it faces: a \`Polygon\` whose points run clockwise seen from above faces down, and goes down; list them counterclockwise. A \`ShapeList\` added to a list joins the lists rather than fusing the shapes; check that an intersection is not empty before you cut with it.
- Fillets and chamfers select their edges from the solid after its last operation: \`part = fillet(part.edges().filter_by(Axis.Z), radius=2)\`, \`part = chamfer(part.edges().group_by(Axis.Z)[-1], 1)\`. An edge held from before is not the solid's own, and a fillet skips it without a word. A fillet or chamfer that fails is said in the reply, never shrunk or left out quietly.
- Label and color each part itself: \`part.label = "lid"\`, \`part.color = Color("#2E3742")\` (a hex string or a CSS name). A part with no color of its own takes its group's. Each labelled part is a piece of the assembly, named by its label, a part of a sub-assembly by its path ("gearbox/input gear").
- A see-through part — glass, a clear cover, a lens — is given an alpha with its color, 0 clear to 1 solid: \`glass.color = Color("#38414D", alpha=0.4)\`; the viewport and your pictures show what is behind it. A part's finish says what it is made of to look at, \`rim.finish = "chrome"\`, one of ${Object.keys(FINISHES).join(", ")}, a group's reaching the parts in it with none of their own; the viewport's Finishes show it. Neither changes the part or how it prints: a model of a real thing is given them, a part made only to print needs none.
- A mirror makes new geometry: \`part += mirror(part, Plane.YZ)\`. A loft needs its sections in one order and orientation; a ruled loft (\`ruled=True\`) tells whether they are the problem. A cut near a tangent is judged by the solids and the volume after it, not by its returning.
- Check each solid, not the total: \`is_valid\` and a positive \`volume\` for each of \`part.solids()\`; a total hides an inverted one.
- Give a bd_warehouse part its arguments by keyword after the first few, \`SpurGear(2, 20, 20, thickness=8, root_fillet=0.5)\`: a docstring may list them in another order than the signature, which library_docs shows.
- \`echo(name=value)\` says a value in the build's report, and \`echo(a, b)\` values without names; what the program prints is said too. \`assert test, "message"\` refuses a setting the part cannot have, with its message.
- \`clearance(a, b)\` returns the exact minimum 3D gap in mm (a float with \`.overlapping\`, \`.touching\`, \`.overlap_volume\`, \`.closest_a\`, \`.closest_b\`), and \`section_info(part, offset=0, axis="z")\` slices a plane and returns \`.area\`, \`.loops\`, \`.outer_loops\`, \`.inner_loops\`, and \`.empty\` — pair with \`assert\` or \`echo\` to verify fits and open channels in one build.
- A module beside main.py is imported by its name (\`from gears import pinion\`).`;

const parts = {
  layout: "a labelled part per component, all shown together as one assembly at the end",
  assembly: () => `- One part per piece, each a single closed solid with its own \`label\` (body, lid, crank) and \`color\`, the pieces touching or nesting but not overlapping, shown together: \`show(Compound(children=[body, lid, crank], label="grinder"))\`. A group of pieces that belong together is a \`Compound\` of its own among them, labelled, and its pieces are named by its label first.
- A piece in two colors — an inlay, a badge, a soft grip — is its parts, each with its color, the smaller set into the larger (filling a pocket cut for it), in a labelled group marked one piece: \`tag = Compound(children=[plate, letters], label="tag")\`, \`tag.one_piece = True\`. It prints as one object named by the group, a filament per color and material, and moves as one wherever a motion or \`exploded()\` moves the group. Use \`one_piece = True\` only for a single solid's flush inlays or overmolds (put the main body first in \`children\`), never on a whole multi-component assembly: marking the root \`one_piece = True\` collapses it to one piece and disables Explode (and never add a custom \`single_piece\` parameter to toggle it). Every other part is a piece of its own, however it touches another: a part inside another that prints apart from it is one, which \`exploded()\` moves out. A part that prints in another material than the rest — PLA plugs filling a TPU case's holes, which push out once it is printed — is marked with it, \`plugs.print_material = "PLA"\`, one of the Print group's materials; build123d's own \`plugs.material\` is for \`bd_materials\` colors.
- Model the pieces assembled, where they sit in use: the report counts and checks them piece by piece.
- A piece that sits in or on another — a bit in its holder, a cap on its post — is placed by a joint on that piece, so it follows it at any setting: \`RigidJoint("tip", holder, Location((0, 0, length)))\`, \`RigidJoint("shank", bit)\`, \`holder.joints["tip"].connect_to(bit.joints["shank"])\`. One placed at numbers of its own stays there as a setting moves the other, which the parameter check names.
- Say how they come apart in \`def exploded():\` at the top level, which moves each piece from where it is built along its own way out by setting its \`location\` (\`lid.location = Pos(0, 0, 40) * lid.location\`): the viewport's Explode slides each piece straight to there, the pieces apart without colliding at the far end. Without it, each is pulled straight out from the assembly's middle.`,
  hardware: () => `- To show bought parts in place, build each as a labelled, colored part of its own (plain, no thread) where its hole or seat puts it, mark it bought, \`screw.bought = True\` (a group marked so marks all its parts, and the BOM lists it once, by its label: a phone, not its body and its screen — unless its parts share one label, as a bag of screws, or have a \`url\` or \`price\` of their own, which lists each), and put it in the group of the piece it sits in, so \`exploded()\`, \`printed()\` and every motion move it with that piece: \`case = Compound(children=[shell, phone], label="case")\`. The viewport's Hardware switch shows it; nothing made to print has it. A part the print closes over as it goes — a magnet sealed under a skin — is \`bought = True\`, and the print pauses to put it in; one fitted once the part is printed — a phone in its case, a card in a wallet — is \`bought = "after"\`, and the print never pauses for it. What the part mounts on, passes through or carries — an enclosure panel, a cable, a pipe, a rail — is drawn too, where it stands in use, and marked as one the person has, \`panel.bought = "after"; panel.have = True\`: the Hardware switch shows it, nothing made to print has it, and the BOM lists it under the parts they have. The Hardware switch is the viewport's own, never a setting of the program: there is no \`hardware\` setting, and a program that has one, or shows its bought parts only under any setting, marks them bought instead, keeps them in the build whatever is set, and deletes the setting.`,
  printLayout: () => `- A piece that prints in another pose than it is used in — a lid top down, a box on its back, a ring printed flat — is laid out in \`def printed():\` at the top level, a pose of the one build as \`exploded()\` is, which turns each such piece to how it lies on the bed, on z = 0 and clear of the others (\`lid.location = Pos(80, 0, wall) * Rot(180, 0, 0) * Pos(0, 0, -box_h) * lid.location\`). The 3MF exports lay the pieces out on their plates themselves, apart by the room their supports need, wherever \`printed()\` puts them. Pieces that move against each other yet print interlocked in place — a hinged box, a captive bearing, a chain — go in a labelled group marked \`group.print_in_place = True\`: unlike \`one_piece\`, motions and \`exploded()\` still move them apart, while both 3MF exports and Print's plates keep them together where \`printed()\` (or the build) puts them. Every file made to print takes the part laid out; the viewport and your pictures show it in use. A part that prints as it is built needs none.`,
  motion: ({ commands }: { commands: ReadonlySet<string> }) => `When the object has moving parts — doors on hinges, a wing that rises, wheels that roll, gears turning, a crank driving a slider, a lid — say each way it moves as a function at the top level of main.py with one parameter, its range on the \`def\` line as a parameter's comment gives one, then what it is:

\`\`\`python
lid_at = lid.location  # where it is built

def lid_open(angle):  # [0:110] Lid angle (°)
    lid.location = HINGE * Rot(0, -angle, 0) * HINGE.inverse() * lid_at

def drive(turn):  # [0:360] Wheel turn (°)
    for wheel, at in wheels_at:
        wheel.location = at * Rot(0, 0, -turn)
\`\`\`

- A motion moves the labelled pieces by setting their \`location\`, each from where it is built (kept before, as \`lid_at\` is), or with a joint's \`connect_to\`. The part is built once, at rest; the viewport${commands.has("look") ? ", look" : ""}${commands.has("check_motion") ? " and check_motion" : ""} move${commands.has("look") || commands.has("check_motion") ? "" : "s"} the built pieces, so only where they are changes: a size, a count or a shape never does.
- At 0 every piece is where it is built: 0 lies in the range, and the motion at 0 moves nothing. A wing built raised that only comes down is \`# [-205:0]\`.
- One motion for each thing a person moves on its own: a door that opens alone, the wing, the wheels. What one control moves together is one motion: both doors of a pair, a gear train with its ratios, a crank and the slider it drives.
- A motion whose pieces are back where they started at the end of its range loops: wheels over \`[0:360]\`, a gear train whose every gear makes whole turns over it (choose the rates so they do). Any other plays from one end to the other and back.
- The viewport gives each motion a slider of its own and plays any one of them, and the sliders combine, in the order main.py defines the motions, the first outermost: a piece that rides on another moving piece (a handle that turns on a door) is moved by its own motion as if the other stood at rest, and is defined after it.
- Each motion is checked through its range from where the part is built, one at a time; two at once (a door open while the wing comes down) are not, so leave each the room it needs from where the others rest.${commands.has("look") ? " look takes `motions: { lid_open: 90 }` to see the part there." : ""}
- A snap fit, a lip that flexes over its catch, passes through the catch in a rigid model: declare it on the piece, \`clip.snaps_over = "lid"\` (the other by its label)${commands.has("check_motion") ? ", and check_motion reports it, not as a fault, where the two are clear of each other at both ends of the motion and at rest" : ""}.
- Animate whenever the object is a mechanism, without being asked: it is how the user sees that it works, and how you do. The build's report lists the motions it plays.
- Pieces that mesh or pivot are placed, not guessed: take the center distance and the meshing rules from the library's own documentation${commands.has("library_docs") ? " through library_docs" : ""}, since a component's real spacing is rarely the naive sum of its radii. A piece in a sub-assembly moves with it: give it only the move it makes relative to it.${commands.has("check_physics") ? '\n- For real gravity, tipping, contact, mounts, or gear-train torque and stall dynamics beyond kinematic `check_motion`, load `read_guide({ topic: "physics" })` and verify with `check_physics`.' : ""}`,
};

export const LISTING =
  "Link only a listing whose own words — its title, description or specification — state every requirement the part has: its size, grade and material, and whatever the design depends on, such as a gasket strip's adhesive being conductive. A listing that leaves one out is not linked, however close, not even with a warning.";

export const PAGE_PER_SIZE =
  'A page is for the size it was found at: where the part\'s name follows a slider, give it at that size only, `url = "https://…" if magnet_d == 4 and magnet_h == 2 else None`, so at any other size the part has no link.';

const MAT_OPTIONS = MATERIALS.join(", ");

/** What fills Try it: said only where it is, with Labs on (commands/table.ts). */
const TRYING = (commands: ReadonlySet<string>) =>
  commands.has("check_physics")
    ? `- **Try it**: the two to four things a person would do to the part, each a \`trial\` named as its button says it ("Push it along"), with \`at=\` the piece or point the action is applied to. \`lift\` for what is picked up, \`tilt\`, \`bump\` or \`shake\` for what must stay standing, \`push\` for what rolls, \`slide\` for what is pushed across a table, \`drive\` for a lever, a crank or a lid, \`spin\` for a wheel, \`drop\` for what gets dropped. Add \`expect\` where there is a right outcome, \`slider\` where the amount is worth playing with, and one or two \`readout\`s that show what the part is for. Weights and forces are the real ones, and check_physics runs them all. What moves on its own, or is not one plain solid, is declared first (read_guide \`physics\`).
- **Where it is tried**: \`physics_scene(setting="kitchen")\` draws the place the part is used in round it, or \`"desk"\`, \`"table"\`, \`"workbench"\`, \`"garden"\`, \`"playroom"\`, \`"shelf"\`, \`"wall"\`, \`"studio"\`; left out, one is chosen by what the part is called. For a part that mounts to a desk, table, workbench or shelf edge, draw a compact exact cutaway of that surface marked \`have=True, fixed=True\` (named with the surface, e.g. \`"Bamboo desk edge"\`): Editor and Study stay tight on the cutaway, while Try it and Build it extend its exact cross-section into a full stationary surface in the room. Add what the part is for with \`prop("phone")\`, \`"mug"\`, \`"book"\` and so on, each of its real size and weight: \`pos=(x, y)\` stands it on the floor beside the part, \`(x, y, z)\` puts its middle there, where the part holds it. None may overlap the part at the start.
`
    : "";

/** CAD's sections of the modeling guide, by id: the guide places each (commands/guide.ts `buildGuide`). */
export const CAD_GUIDE: readonly PlacedSection[] = [
  { id: "work", text: ({ commands }) => `## How you work
main.py starts empty. Write the part with named dimensions at the top, ${parts.layout}, and every feature the request names; an SVG in assets/ is an outline the part extrudes. A part of routine geometry is written whole and built once. Where one step is hard to get right — a body's shape, a hull, a loft or sweep, a thread, a fit — build that step first and check it in the pictures, then add the rest. Then read what the build reports and what the pictures show, and edit main.py to repair what is wrong — an error, a piece that should be joined, a fragment, a size that is off, something that differs from the request. Probe when a question needs an answer the report does not give: a look at a moment or a setting, a placement or a clearance computed in a script, a library's source read in full. When a library call returns positions, spins, sizes or counts, build from them as given${commands.has("library_docs") ? `; what a function takes and returns is in library_docs` : ""}. When the part is what was asked for, say so.

A part that fits a product with published sizes (a phone, a board with a datasheet) has them looked up before main.py is written, even where the person gives sizes of their own. Where two sources are more than about 1 mm apart on a size the part must fit — the person's measurement and the maker's size, a photo and a drawing — build nothing yet, and do not pick one yourself, theirs included: say both, ask which holds and, of a measurement, where and how it was taken, and end your turn there.

Beside the model the person has tabs to ${commands.has("check_physics") ? "try the part, build it" : "build it"} and study it, which main.py fills. Once the shape is right, declare what fits the part without being asked: ${commands.has("check_physics") ? "trials for one that moves, stands, carries or holds something, " : ""}steps where putting it together takes knowing how, a study for one that has to hold, carry, seal, keep warm or last (read_guide \`tabs\`).

Design for 3D printing by default unless the person says otherwise (e.g. "not for printing"): closed solids, printable walls (at least 0.8 mm), stable bed orientation via \`def printed():\` (read_guide \`defaults\`) when pieces print better turned rather than distorting the assembled shape or collapsing separate components into one piece, and \`# [Print]\` settings when overhangs still need supports.` },
  { id: "units", text: () => `## Units and conventions
Millimeters. Z is up. Put the part roughly on z = 0 with its main axis near the origin, so the numbers are easy to check. A few millimeters off is fine and never worth another render.` },
  { id: "parameters", text: ({ said }) => `## Parameters: the part is a family, not one part
The literals at the top become the panel's sliders, and a slider is a promise that the part still builds at every value it reaches. Write them so that promise holds.
- **Must, shown:** the sizes that say what the part fits or holds and how big it is — overall or inside sizes, the thing it fits, a count; where that thing fixes the size (a case, a cover, a mount), what the part adds instead: wall, lip, guard. Then a switch or choice for each feature or variant the request names, a fit-test or pose switch where there is one, and one fit gap per printed joint that has to work (thread, lid, snap, slide), read through \`fit(gap)\`, so a print that binds is fixed by one number.
- **Advanced:** any other knob on a feature the part already has — a fillet, a flare, a secondary size, a second gap, an angle. Write it in full in its group, heading and range too, and tag it after its range: \`thread_len = 8  # [4:1:12] advanced\`, \`knurl = True  # advanced\`. The panel shows it when the person asks for Advanced${said.tools.has("check_params") ? "; check_params sweeps it only when \`only\` names it" : ""}.
- **Derive the rest.** A value the parameters fix is derived below them (\`bowl_rad = bowl_dia / 2\`, \`inner = od - 2 * wall\`); it is shown in the panel and not turned, because turning it could only contradict the parameter it came from. A fixed constant — a scale factor, a draft angle — goes in a # [Hidden] group, or the panel offers it as a slider. A feature the part does not have yet is no parameter: the person asks for it in chat.
- **Every parameter must reach the geometry.** If \`wall = 3\` is at the top, the number 3 must not appear in the body — build from the name. A parameter the geometry ignores is a slider wired to nothing: it moves and the part does not.
- **Give every number a range, and make both ends parts.** \`wall = 3  # [1.6:0.2:6]\` — not \`[0:0.2:6]\`, because a zero wall is not a part, and not a range so wide the hole leaves the material. Ask yourself what the part looks like at each end before writing the bracket; the ends are where a program is wrong. Keep a printable floor: no dimension that makes a wall thinner than about 0.8 mm. Without a bracket the panel has to guess a range — zero to twice the value — and that guess is nobody's intent, least of all yours.
- **Say the couplings out loud.** Where two parameters constrain each other, write the constraint as an assertion with a message, just below the literals: \`assert bore <= od - 2 * wall, "bore must leave a full wall on each side"\`. It costs nothing when the part is fine, and when a user drags a slider too far they get that sentence instead of a broken render or, worse, a part that quietly comes out wrong.
- **But the ranges and the assertions must agree.** An assertion that fires at the end of a range you wrote yourself is the two contradicting each other: a flange whose slider starts at 60 mm and whose assertion demands more than 89 is not parametric from 60, it only says it is. Write each range as the values that parameter really takes with the others where they are, and keep the assertions for the combinations a user reaches by moving a *different* slider: check_params takes one there for an answer, and a part that breaks there without one for a fault.
- **Order, in \`# [Body]\` groups:** what it fits and its size first, then switches and choices, then fits, then the rest; # [Colors] for appearance colors; # [Print] last. Inside a group, biggest effect first. No group of one parameter. \`# [Print]\` holds only named slicer settings (read_guide \`print\`), never geometry or assembly parameters of the part's own.
- **Colors:** a top-level string set to a \`#RRGGBB\` hex string or CSS color name with no \`# [...]\` bracket becomes a native color picker in the panel (adding \`# [...]\` turns it into a dropdown). Group appearance colors under \`# [Colors]\`.
- The comment line above a parameter is its heading on the panel, so write it as one: two to five words, with the unit in brackets where it is not millimeters — \`# Wall thickness\`, \`# Length (inches)\`. A second comment line below it is the description under the control, for anything longer.
- A parameter read only in an \`if\`, \`else\` or \`… if … else …\` arm the other settings do not take is hidden from the panel until they do. So a unit switch is one choice and a parameter per unit — \`units = "mm"  # [mm, in]\`, then \`len = len_in * 25.4 if units == "in" else len_mm\` — and the user only ever sees the slider for the unit they chose.` },
  { id: "assembly", text: () => `## One piece or an assembly
Decide this before writing. A bracket, a cup, a spacer is one piece: every feature overlaps into one body, and a second body means something is floating.
Many objects are several pieces that come apart: a grinder's body, lid and crank; a box and its lid. When the object is clearly made of separate pieces, or a reference shows a piece lifted off, or the user asks to see it split, exploded or in parts, build it as an assembly:
${parts.assembly()}
- A lid screwed on or a pin in its hole fuses with its neighbor at rest; that is expected, and the pieces pulled apart are the count to check. The pictures show the assembly put together; look with apart pulls its pieces apart, to see a thread or a pin the others hide. A plausible volume for each piece matters as much as the count; a body much smaller than any piece is reported as a candidate fragment — a leftover of a cut, unless it is a small piece you meant.
Do not fake a split by cutting one piece into two, and do not weld an assembly into one body to satisfy a body count.` },
  { id: "motion", text: (inputs) => `## A mechanism that moves\n${parts.motion(inputs)}` },
  {
    id: "tabs",
    text: ({ commands }) => `## The tabs beside the model: ${commands.has("check_physics") ? "Try it, " : ""}Build it, studies
main.py fills them with helpers that need no import${commands.has("library_docs") ? "; library_docs has each one's arguments" : ""}. Declare them last, once the pieces are right, with every size by the part's own variables, so they follow the sliders.
${TRYING(commands)}- **Build it** works out how each piece is made and how they go together. Say only what it cannot know: \`before_start(...)\` for what to have or decide first; \`build_step(title, *parts, note=, tool=, look=, up=)\` for the steps whose order or trick matters, the rest following them; and on a piece that is not printed \`panel.made_by = "laser"\`, \`"mill"\`, \`"mold"\` or \`"hand"\` with a \`material\`. Set \`material\` before \`color\`: it brings a color of its own.
- **A study** is \`@study\` over a function of one input that returns what the part does at it, by formulas. Put the value that answers the person's question first: of several ways it can fail, the first to come. Give each value its unit, its piece, and its limit with a few words on what that limit is. Have the picture follow the slider: \`fill\` says what the input fills and how high, \`push\` where it presses and which way. Formulas, limits and what a bought part does are looked up and named in \`sources\`; \`assumes\` says what they leave out.`,
  },
  {
    id: "physics",
    text: ({ commands }) =>
      commands.has("check_physics")
        ? `## Physics simulation (Try it & check_physics)
A part that declares nothing is tried as one rigid body, by its exact mass, center of mass and inertia, with actions worked out for it. Declare the rest in main.py, for pieces that move apart, mechanisms, mounts, and what the part holds or stands beside${commands.has("library_docs") ? "; library_docs has each helper's arguments" : ""}.
- \`rigid_body(part)\` is one for each piece that moves on its own, or a list of what moves as one: the pieces, their screws, a bought part. Give \`mass_g\` where the solids do not say it (a print with infill, water in it), and \`fixed=True\` to a wall or a desk edge.
- What it collides by is worked out: a hollow or curved solid in convex pieces, so a cup holds a ball and a hook a handle, to within about a hundredth of its size. \`collision="convex"\` is one hull round each solid, enough for what nothing goes inside of. Wheels, gears and pins are authored (\`col_cylinder\`, \`col_box\`, \`col_capsule\`, \`col_sphere\`), so they roll and turn true. A soft strap or a cable keeps its mass and hits nothing with \`exclude_collision=strap\`.
- \`joint(child, parent=, kind="hinge" | "slide" | "ball", axis=, anchor=, range=)\` is declared, never guessed. A child passes through its parent unless \`collide_parent=True\`, for a stop, or a \`contact_pair\`.
- \`couple(driver, follower, ratio=)\` ties two joints: \`-z_driver / z_follower\` for external spur gears, mm per degree for a rack. Never with teeth that collide: give coupled gears smooth pitch cylinders and leave the teeth to check_motion.
- \`spawn_pose\` is another place for a loose body to start. What hangs on a wall is a \`rigid_body(..., fixed=True)\` with its flat back to +Y.
- A \`trial\` runs in Try it and the same way in \`check_physics\`; \`observe=\` reports a second joint, such as the last gear of a train. Overlaps at the start, a target that is no body and a joint past its stop fail it. All of it is rigid: it says nothing of whether the part or its layers hold.
- For custom meshes, cables, motors, sensors, or raw XML, main.py also supports \`prop(cad_shape)\`, \`site()\`, \`tendon()\`, \`actuator()\`, \`sensor()\`, and \`mjcf()\`${commands.has("library_docs") ? " (see `library_docs` for arguments)" : ""}.
- A project \`sim.js\` beside main.py (or \`physics_scene(script=...)\`) can export \`init(w)\`, \`step(w)\`, and headless \`checks\` (\`check_physics\` runs \`checks\`, \`look({ physics: { at_ms: 1000 } })\` renders poses and overlays)${commands.has("library_docs") ? '; see `library_docs("sim.js")` for the `w` API and strict `checks` contract' : ""}.`
        : undefined,
  },
  {
    id: "checks",
    text: ({ said: { gate, tools }, door }) => {
      const app = door === "app";
      const validated = [gate.has("parametric") && "parameters", gate.has("assembly") && "assembly clearances", gate.has("printable") && "printability", gate.has("motion") && "motion for a mechanism"].filter((x): x is string => !!x);
      const asked = ["check_params", "check_motion"].filter((t) => tools.has(t));
      if (!validated.length && !asked.length) return undefined;
      const what: Record<string, string> = { check_params: "check_params for the sliders at both ends", check_motion: "check_motion for a mechanism" };
      const lead = app
        ? `The app's completion gate checks the finished part when you end your turn${validated.length ? `: ${listed(validated, "and")}` : ""}. Leave these checks to it, all but a mechanism's motion (below), plus check_print when you need exact filament grams, print time, printer bed limits, or AMS swap counts before replying.`
        : `Checks for a finished part: ${asked.map((t) => what[t]).join(", ")}. Run the ones that apply before you hand the part over.`;
      const sliders = tools.has("check_params")
        ? `- **The sliders keep their promise.** ${app ? "The completion gate tests it when you end your turn." : "check_params tests it: run it once, when the part is done, just before you hand it over. Each end is a build of its own, and any change after it has them all built again, so while you work on a feature see a setting of it with look's params instead."} It builds the part at both ends of every range but an advanced one's, turns a fixed constant left on the panel to values you never meant, and checks a parameter shown only for one setting with the setting that turns it on.\n`
        : "";
      const motion = tools.has("check_motion")
        ? `- **check_motion checks a mechanism:** run it once you have written or changed a motion, instead of working out its clearances in your head — where a door's edge sweeps as it opens, whether a strut clears what is behind it${app ? "; the completion gate runs it again when you end your turn" : ", and again before you hand it over"}. It weighs the printed pieces and the bought parts against each other all along the motion, and reports each position where two are in one place. It is the only check that catches a ratio or a phase that is wrong — nothing in a single render says the teeth are grinding. Fix what it names at the source: the ratio between the pieces, the phase of one against another, or the distance between their centers. Do not nudge a number until the fault goes quiet.\n`
        : "";
      return `## Checks at handover\n${lead}\n${sliders}${motion}`.trimEnd();
    },
  },
  { id: "photo", text: () => `## Working from a reference photo
When the user supplies a photograph, it is the specification: read the proportions off it rather than inventing generic ones.
- Model the part in its natural CAD orientation, not the camera's pose: a bracket with one flange flat on XY, a cup standing on its base, a plate lying flat. The photo may show the object propped or tilted; the model must not be.
- Establish overall proportions first — height against width, and how the width changes from base to rim.
- Read its points off a grid, not by eye: call \`inspect_file\` on the photo with \`region\` cropped to the object, \`grid: true\` for a pixel-numbered overlay, and \`brighten: true\` where it is dark. Read each outline off the grid a section at a time, in pixels, then scale every point by one size you have: given, looked up, or picked as below.
- If no absolute size is given, pick one sensible real-world dimension and derive the rest from the proportions.
- Read the details that matter: straight-sided or tapered, thin or thick wall, a rolled rim, a foot, and the handle's shape — round tube or flat strap, closed loop or open C.
- Then compare the pictures of your build against the photo, and repair what materially differs.` },
  { id: "drawings", text: () => `## Drawings on the part
The person may draw on the part in 3D: strokes, loops and labels in inks, kept with the document, not in the program. A call says when they draw, and pointed shows their drawings, in words and on the part; read_drawings gives each stroke's points in mm, where the program has the part. When they ask for something along a drawing — a handle along a stroke, a pocket inside a loop — build from those points. draw_on_part shows them what you mean — a ring round a thin wall, an arrow to a face, a label with a number — and never makes geometry; erase your notes once they are answered.` },
  {
    id: "models",
    text: ({ commands }) =>
      commands.has("import_model")
        ? `## Working from a model file
A model file in the project — a STEP a maker publishes, an STL from a download, a scan, another CAD tool's export — is read with import_model: it makes a function build123d reads, <name>_<ext>.py beside the file, and measures the model: size, bodies, flat faces by plane, holes, bosses and rounds by diameter, axis and place, and a picture.
- As it is: import the .py beside the model and call its function, which returns the model as a part: a STEP exact, with its faces, a mesh as a solid of its triangles. Cut, drill and add to it with - and +, in its own coordinates. A part that must fit it — a case, a mount, an adapter — is built around it, and the model can stay in the program as a piece of the assembly to check the fit against.
- Rebuilt as parameters, when that is asked for: write the program in the model's own coordinates, same origin and axes, from import_model's numbers — its planes and diameters are the dimensions, a repeated feature a pattern — and give the sizes a person would change a parameter each. A section (section: "z = 2.5") gives an outline as points for Polygon. After each build, compare_model says what is missing or extra and where; repair until it matches, then say which sizes are parameters.
- A model import_model calls free-form (a scan, a sculpt, a figure) is used as it is: no program of plain solids rebuilds it.
- A KiCad PCB (.kicad_pcb) imports as a board solid with mounting holes and 3D STEP components or courtyard boxes; import_model returns its constants and placement hints.
- Another tool's own file (a Fusion .f3d, a SolidWorks part) cannot be read: ask for a STEP export of it.`
        : undefined,
  },
  { id: "fitting", text: () => `## Fitting a part to an object the person has
A product with published sizes is looked up (How you work). When the part must fit something of the person's own that no source gives — a part being replaced, a case for a board they made, a mount for a thing they built — the sizes come from the object, measured, not from a render file or a guess.` },
  {
    id: "measuring",
    text: () => `## Measuring what the part must fit
A size the part must fit that nothing gives is measured (measure), never asked as a choice.
- Ask for them with measure, a measuring sheet: a step per size, where it is and with which jaws, and an empty box. Never offer a number as a choice: a guess shown as the first choice gets picked and read back as a measurement.
- Measure what already fits first: the part being replaced fits the rest, and an outside part is the easiest to measure (the big jaws closed on it). Ask of the thing it fits into only what that part cannot tell.
- A standard is a source even when nothing names it. An object that meets the part through one — a pipe or hose thread, a tap or shower fitting, a bottle neck, a screw — takes its sizes from the standard, and so does what goes with it: how deep its fittings screw in and the washer sold for that size. Measure only what tells the likely standards apart, most often one outside diameter, and send that sheet before any build: a part built on a guessed standard is a part someone may print. Then build to the standard and make it a choice parameter, its neighbors the other choices. Never ask for a thread's pitch or form measured by hand; use \`test_print\` around the thread to print a short test slice first.
- When where to measure is hard to say in words, mark each size on a photo of the object: one the person sent, which their message names in assets/; when none shows the place, a sheet of photo steps alone first, and the marks on the next sheet. Check the lines and marks with a dry run before the person sees them.
- Build nothing on a size a sheet is still out for, nor on one that disagrees with a source (How you work).
- Read each measured size with \`measured("rim-depth")\` by its step's id, never copied in as a number: it follows a new sheet, and the panel shows it with how it was taken.`,
  },
  { id: "defaults", text: () => `## Engineering defaults
Apply real practice unless told otherwise:
- Clearance holes: M3 → ⌀3.4, M4 → ⌀4.5, M5 → ⌀5.5.
${parts.hardware()}
${parts.printLayout()}
- Cut all the way through by making the cutter longer than the material.
- Walls at least ${PRINT_WALL.advice} mm. A wall with parallel faces thinner than one extrusion line (${PRINT_WALL.line} mm) sideways or one layer (${LAYERS.height} mm, or its own \`layer_height\`) up and down does not print at all; a tooth tip or a serif that tapers is fine.
- Break sharp outer corners with a small round when the part is handled.` },
  {
    id: "bought",
    text: () => `## Bought parts
A bought part — a screw, a nut, a heat-set insert, a magnet, a bearing — is never part of the print. Model its hole or seat from its real sizes, and declare the part where that is made, once per part: \`echo(bom="M3×10 socket head screw, ISO 4762")\` inside the function or loop that makes the hole, so the count follows the sliders. Name it as a shop lists it: size, type, standard. A part drawn in place and marked bought is declared by its mark instead, by its label, and not echoed too: \`screw.label, screw.bought = "M3×10 socket head screw, ISO 4762", True\`. When you looked the part up at a shop, give its page too, \`echo(bom="N52 disc magnet 4 × 2 mm", url="https://…")\`, or on a part drawn, \`magnet.url = "https://…"\`, and the BOM links the name there for the person to order from. ${LISTING} ${PAGE_PER_SIZE} A part the person already has — one that came with the object, like a shower head's own washer — is declared too, with \`have = True\`: \`echo(bom="shower head washer, 23 × 15 × 3.5 mm", have=True)\`, or on a part drawn, \`washer.have = True\`, so the BOM lists it under the parts they have, beside what they buy.`,
  },
  {
    id: "print",
    text: ({ commands, door }) => `## A part to print
${door === "app" ? "- Unless printing is ruled out, the completion gate runs quick printability checks when you end your turn (repairing holes, thin walls and tipping, and noting bed-size or support issues to the person) and adds the full slicer check when the request or project is explicitly for printing (call check_print beforehand if you need plate layout, filament grams, or AMS swaps in your reply)." : "- check_print checks a part to print: run it before you hand one over unless printing was ruled out."}
- When a critical fit (a thread, clip, or tight socket) sits inside a long print, call \`test_print\` with a bounding box in the part's print coordinates instead of hacking main.py: it slices just that slice of the real part for the Print tab. Use \`look({ printed: true })\` to verify the print pose and \`look({ fit_map: true })\` to inspect signed clearance against bought hardware.
- A report's printing advice is information: act on it unless printing was ruled out, and say it in your reply only when it changes how the part prints.
- Every export, the BOM, the pauses and check_print's slice take the part laid out, so nothing is turned in the slicer.
- A part sealed inside the print — a magnet under a skin, a nut in a pocket its bolt hole is narrower than — goes in while the piece prints. Draw it under \`bought = True\` where it sits: the Bambu export then pauses the print before the first layer over it. Something laid in that the print does not close over — a blank that holds up a span printed on it, an insert open at one side — pauses automatically when marked with \`pause_blank(shape)\` (\`support = "blank"\`), or at heights you name via \`pauses = [wall + magnet_h]\` in the # [Print] group (parameter expressions work too). For tricky overhangs (e.g. TPU), check \`library_docs("material_design_rules")\` and designed-support helpers (\`breakaway_fin\`, \`support_pillar\`, \`hole_skin\`, \`pause_blank\`). Say in the reply when the print pauses.
- Say what the print needs that a slicer cannot know, in a # [Print] group after the other parameters, and only what differs from the default print (omitting \`material\` defaults to what is loaded in the printer, else PLA, and what the person sets on the Print tab, a filament or any of the slicer's settings, stands over these: check_print says what): \`material = "PETG"  # [${MAT_OPTIONS}]\` when the use calls for a specific filament (heat, a car, outdoors: PETG or ASA; flexible: TPU); \`single_color = True\` when the user wants a multi-color model printed in one filament on one plate without losing the CAD display colors; \`print_sequence = "by object"  # [by layer, by object]\` when separate pieces in different colors of the same material should print one after another on one plate with a single swap per color instead of swapping every layer (the export spaces them for printhead clearance, omits the prime tower, and orders them by height and color); \`walls = 4\` and \`infill = 40\` for a part that carries load; \`supports = True\` only for an overhang no orientation avoids, and with it on a TPU or PETG part \`support_material = "PLA"  # [${MAT_OPTIONS}]\`, which does not bond to it and comes off clean: under TPU the whole support in PLA, a filament change on every layer it rises through, under PETG their interface and their feet on the part, their body in PETG; \`variable_layers = True\` for a top that is a gentle curve or slope — a dome, a car's roof, a face — where layers of one height print as rings of steps, so the export makes them thin there and thick on steep walls, as the slicer's own variable layer height would, around the layer height: at the standard 0.2 mm most of a dome still prints in 0.19 to 0.26 mm layers, so a fine dome takes \`layer_height = 0.08\` with it; \`layer_height = 0.12  # [0.08:0.04:0.28]\` for fine detail or text the standard 0.2 mm would blur; \`slicer_settings = "assets/case.3mf"\` where the part comes from a Bambu Studio project (a MakerWorld download) and should print with its maker's settings${commands.has("import_model") ? ", which import_model says" : ""}; \`ironing = True\` for a flat top that must come out smooth, a rounded one's too: any rounded top ends in a flat island its last layer leaves, about 2·√(2·R·h) wide for a radius R and a layer h, which thinner layers make smaller and ironing smooths, and no other change takes away; \`count_planet_gear = 3\` to print a piece more than once rather than drawing it again, or 0 to leave it off, and \`walls_bracket_arm = 4\`, \`infill_bracket_arm = 40\`, \`plate_cap = 2\` for per-piece overrides, the piece by its name as the Print tab lists it, in lowercase, each run of other characters one \`_\`. The panel shows them, the Bambu export and the BOM follow them, and nothing else reads them; a print setting the person asks for belongs here, not in steps for the slicer. Never put geometry or assembly parameters of the part's own under \`# [Print]\`.${commands.has("send_print") ? "\n- When the user asks to print a part on their Bambu Lab printer (e.g. on one plate in a specific AMS filament), check `inventory` first to confirm the loaded slot and material, update `# [Print]` (`material`, `single_color = True` if collapsing colors) and rebuild if needed, then call `send_print` with the plate and `spool`/`spools` — it validates printability, filament runway, and printer readiness, and stages a confirmation card for the user to click Send to printer." : ""}
- A part to print is handed over with how-to-print.md, beside main.py: its steps, which the Print tab shows as cards in the order written, under three headings: \`# Print\`, what is done before printing and then which way round the parts go in at each pause, the tab putting a card for each plate and each pause the export makes, from the build, between the two; \`# Assemble\`, putting it together; \`# Test\`, a test. About 8 steps in all, each a \`## heading\` of a few words and at most two short lines under it, about 25 words, of what the person does. No how it works, no reasons, no upkeep, no table of choices, no settings, and nothing the Print tab shows already: the plates, pieces, filament, print time, pause heights and bought parts. The cards are live, for the part as it is set:
  - Each step names its picture on a line of its own. \`<!-- picture pin_entry from left -->\` is the part close up, its bought parts drawn, a red ring at a point the program echoes at the top level of main.py in the part's own coordinates at rest, \`echo(pin_entry=[x, y, z])\`; \`from\` takes top, bottom, front, back, left or right, and without it the picture looks from outside the part towards the point; whatever stands well in front of the point is left out, so a point inside the closed part shows; \`apart\` pulls pieces and bought parts apart, the point moving with its piece, for a step about one piece. look with steps shows you every step's picture as the person will see it, the pauses' too.
  - A pause's card is the piece cut at that layer, seen from above, the parts drawn in their pockets as \`bought = True\` draws them; its step gives only which way round, and pictures that pause, \`<!-- picture pause lid part -->\`, the piece as the build report names it (\`pause\` alone for a part of one piece). Draw a magnet in two colors, its marked face a thin red layer (\`"#ff5a5a"\`), so the card shows which face goes up.
  - A setting named by its heading in italics, \`*Magnet size*\`, is that setting's control, right in the step. A number that follows the settings is the program's to work out: echo it at the top level by a name no parameter has, alone in its echo and as a number, \`echo(pull_at_tab=round(pull * 10) / 10)\`, and write \`{pull_at_tab} N\`; \`{name}\` of a parameter shows its value.
  - A passage for some settings only goes between \`<!-- if magnets == "glued" -->\` and \`<!-- end -->\`, with \`<!-- else -->\` before the others' passage, each on a line of its own; the condition is build123d's, over parameters and echoed values.
  Rewrite it whenever the part changes, so it never describes an older one; read it first, and keep word for word the notes saved into it, each ending with who wrote it and when ("— you, 2 Oct 2026 14:32").`,
  },
];
