# The index library_docs searches (src/cad/build123d/libdocs.ts): every public
# name of build123d and bd_warehouse as installed — its kind, signature,
# docstring, where it is defined, and for a class its public methods and
# properties — written as JSON to stdout by setup.sh into
# .cache/build123d/docs.json.
import importlib
import inspect
import json
import os
import pkgutil
import sys
import sysconfig
import types
import typing
import warnings

warnings.simplefilter("ignore")

# The installed packages' folder. win-64's index is written by linux-64's
# Python (setup.sh), so a source is kept relative to it, and libdocs.ts reads
# it as a file of the install it runs on.
SITE = os.path.realpath(sysconfig.get_paths()["purelib"])


def signature(obj):
    try:
        target = obj.__init__ if inspect.isclass(obj) else obj
        sig = str(inspect.signature(target))
        clean = sig.replace("(self, ", "(").replace("(self)", "()")
        if clean in ("(*args, **kwargs)", "(*args: 'Any', **kwargs: 'Any') -> 'None'", "(*args, **kwargs) -> None", "(*args, **kwds)"):
            overloads = typing.get_overloads(target)
            if overloads:
                sigs = []
                for ov in overloads[:6]:
                    try:
                        s = str(inspect.signature(ov)).replace("(self, ", "(").replace("(self)", "()")
                        if s not in sigs:
                            sigs.append(s)
                    except (TypeError, ValueError):
                        pass
                if sigs:
                    return " | ".join(sigs)
        return clean
    except (TypeError, ValueError):
        return ""


def doc(obj):
    return inspect.cleandoc(obj.__doc__ or "")


def kind(obj):
    if inspect.isclass(obj):
        return "enum" if any(b.__name__ == "Enum" for b in obj.__mro__) else "class"
    if callable(obj):
        return "function"
    return "constant"


def source(obj):
    """Where obj is defined, as `<file under SITE>:<line>`; None for a value, compiled code, or code outside the installed packages."""
    try:
        target = inspect.unwrap(obj)
        file = os.path.realpath(inspect.getsourcefile(target) or "")
        line = inspect.getsourcelines(target)[1]
    except (TypeError, OSError):
        return None
    rel = os.path.relpath(file, SITE)
    return None if rel.startswith("..") else f"{rel.replace(os.sep, '/')}:{line}"


def located(entry, obj):
    where = source(obj)
    if where:
        entry["source"] = where
    return entry


entries = []
seen = set()


def add(library, module, name, obj):
    if name.startswith("_") or (library, name) in seen:
        return
    seen.add((library, name))
    obj_kind = kind(obj)
    obj_doc = doc(obj) if callable(obj) or inspect.isclass(obj) else repr(obj)[:200]
    if obj_kind == "enum":
        members = [f"{name}.{m.name} = {m.value!r}" for m in obj]
        if members:
            obj_doc = (obj_doc + "\n\n" if obj_doc else "") + "Members: " + ", ".join(members)
    entry = {
        "library": library,
        "module": module,
        "name": name,
        "kind": obj_kind,
        "signature": "" if obj_kind == "enum" else (signature(obj) if callable(obj) else ""),
        "doc": obj_doc,
    }
    if inspect.isclass(obj) and obj_kind == "class":
        bases = [c.__name__ for c in obj.__mro__[1:] if c is not object]
        if bases:
            entry["bases"] = bases
        # Include class-level constants (e.g. Plane.XY, Axis.Z) so agents can discover them.
        consts = [
            k
            for k, v in vars(obj).items()
            if not k.startswith("_")
            and not isinstance(v, (property, staticmethod, classmethod, type))
            and not inspect.isfunction(v)
            and k.isupper()
        ]
        if consts:
            entry["doc"] = (entry["doc"] + "\n\n" if entry["doc"] else "") + "Class constants: " + ", ".join(f"{name}.{c}" for c in sorted(consts))
    entries.append(located(entry, obj))
    if inspect.isclass(obj) and obj_kind == "enum":
        for m in obj:
            entries.append(
                {
                    "library": library,
                    "module": module,
                    "name": f"{name}.{m.name}",
                    "kind": "constant",
                    "signature": "",
                    "doc": f"{name}.{m.name} = {m.value!r}",
                }
            )
    if inspect.isclass(obj) and obj_kind == "class":
        for member in dir(obj):
            if member.startswith("_"):
                continue
            # Listed once, under the class that defines it: Box's `fillet` is Shape's.
            owner = next((c for c in obj.__mro__ if member in vars(c)), None)
            if owner is None or owner is object or (owner.__module__, owner.__qualname__, member) in seen:
                continue
            seen.add((owner.__module__, owner.__qualname__, member))
            raw = vars(owner)[member]
            if isinstance(raw, property):
                text = doc(raw)
                # Keep undocumented properties on bd_warehouse classes (e.g. bearing geometry dimensions) too.
                if text or library == "bd_warehouse":
                    entries.append(
                        located(
                            {
                                "library": library,
                                "module": module,
                                "name": f"{owner.__name__}.{member}",
                                "kind": "property",
                                "signature": "",
                                "doc": text or f"Property on {owner.__name__}.",
                            },
                            raw.fget,
                        )
                    )
            elif isinstance(raw, (staticmethod, classmethod)) or inspect.isfunction(raw):
                fn = raw.__func__ if isinstance(raw, (staticmethod, classmethod)) else raw
                text = doc(fn)
                if text or library == "bd_warehouse":
                    entries.append(
                        located(
                            {
                                "library": library,
                                "module": module,
                                "name": f"{owner.__name__}.{member}",
                                "kind": "method",
                                "signature": signature(fn),
                                "doc": text or f"Method on {owner.__name__}.",
                            },
                            fn,
                        )
                    )


import build123d

for name in build123d.__all__:
    obj = getattr(build123d, name, None)
    if obj is not None:
        add("build123d", "build123d", name, obj)

import bd_warehouse

for info in pkgutil.iter_modules(bd_warehouse.__path__):
    try:
        module = importlib.import_module(f"bd_warehouse.{info.name}")
    except Exception:
        continue
    names = getattr(module, "__all__", None) or [
        n for n, v in vars(module).items() if getattr(v, "__module__", None) == module.__name__
    ]
    for name in names:
        obj = getattr(module, name, None)
        if obj is not None and (inspect.isclass(obj) or inspect.isfunction(obj)):
            add("bd_warehouse", f"bd_warehouse.{info.name}", name, obj)

# App-shipped fonts and part marks documented alongside build123d so library_docs finds them.
entries.extend(
    [
        {
            "library": "build123d",
            "module": "build123d",
            "name": "shipped_fonts",
            "kind": "constant",
            "signature": "",
            "doc": (
                "Fonts shipped with the app so Text() draws the same letters on every system, "
                "found before the machine's own, each in Regular, Bold, Italic and BoldItalic:\n"
                "- Liberation Sans (default; also answers to 'Arial', 'Helvetica', 'sans-serif', and unknown font names)\n"
                "- Liberation Serif (also answers to 'Times New Roman', 'Times', 'serif')\n"
                "- Liberation Mono (also answers to 'Courier New', 'Courier', 'monospace')\n"
                "- 'singleline': built-in single-line CAD engraving font\n"
                "Example: Text('Aa', 10, font='Liberation Serif', font_style=FontStyle.BOLD)\n"
                "Use font_path='assets/myfont.ttf' for a font file in the project."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "print_material",
            "kind": "attribute",
            "signature": "",
            "doc": (
                "Set on a Part or Compound to print that piece in a different filament than the rest "
                "(e.g. `plugs.print_material = 'PLA'`). Inherits from its nearest group. "
                "Use `print_material` rather than build123d's `Shape.material` (which is for bd_materials colors)."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "snaps_over",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Declare a snap-fit lip that flexes over one or more catches during a motion: "
                "`clip.snaps_over = 'lid'` or `clip.snaps_over = ['lid', 'catch']` (naming other pieces by label). "
                "The motion check allows the pair to overlap mid-motion when clear at rest and at both ends."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "press_fit",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Set `part.press_fit = True` on a part that intentionally interferes with a neighbor at rest "
                "(e.g. a press-fit pin, engaged printed screw threads, or a bought heat-set insert, marked itself rather than "
                "its boss) so the assembly and motion checks allow what it shares at rest; more, as a motion moves, still collides."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "fixed",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Set `rail.fixed = True` on a bought part, or a group of them, that stays put by design (a rail, a shaft, a wall or desk it mounts on) "
                "as a pose or motion moves the printed piece it sits in, so the build does not say it is left behind. "
                "The motion check still weighs it: what moves must clear it. A bought horizontal mounting surface (`desk`, `table`, `workbench`, `counter`, `shelf`) "
                "marked `have=True, fixed=True` stays stationary in `Build it` (never gathered or flipped) and extends into a full room surface in `Try it` preserving its exact CAD bevel and thickness."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "gives_way",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Set `belt.gives_way = True` on a bought part, or a group of them, that is in nothing's way as the part moves: "
                "one that bends (a belt, a hose, a spring), presses in (a phone's button) or is taken off first (the laptop on a stand that folds). "
                "The motion check does not weigh it and no pose leaves it behind. `cable` and `ribbon` set it themselves."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "support",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Mark a designed support body in the program: `fin.support = True` (removable breakaway fin, pillar, or hole skin) "
                "or `plug.support = 'blank'` (a pause blank laid into a pocket at an automatic print pause; optionally set `plug.pause_z`, "
                "the height to pause at as laid out to print). Neither is part of what is made: the volume, the bodies, the pieces and the "
                "checks of its motion and its sliders leave it out. Show it where it holds the piece up, and have `printed()` move it with that piece: "
                "a support prints with the piece it stands by, in that piece's filament unless it has a `print_material` of its own; "
                "a blank prints apart, and what prints over it needs no other support. "
                "Use checked helpers `breakaway_fin`, `support_pillar`, `hole_skin`, `pause_blank`, and `material_rules`."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "one_piece",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": "Set `group.one_piece = True` on a Compound of touching/insert solids that must print together as one piece (e.g. multi-color body + flush inlays).",
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "bought",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Mark non-printed hardware: `magnet.bought = True` (inserted during a print pause if enclosed) or "
                "`screw.bought = 'after'` (assembled after printing, no pause). Optional metadata: `.url`, `.have = True`, `.price`, `.fixed = True`, `.gives_way = True`."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "have",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Mark a bought part the person already has, one that came with the object: `washer.have = True`, or "
                "`echo(bom=\"shower head washer, 23 × 15 × 3.5 mm\", have=True)` for one not drawn. The BOM lists it under the parts "
                "they have, beside what they buy."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "print_in_place",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": "Set `hinge.print_in_place = True` on a Compound of moving printed pieces that must remain together in place on the print bed rather than separated.",
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "finish",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": "Set `part.finish = 'matte' | 'satin' | 'gloss paint' | 'metal' | 'chrome' | 'rubber' | 'glass'` for what the part looks made of.",
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "made_by",
            "kind": "attribute",
            "builtin": True,
            "signature": "",
            "doc": (
                "Set `panel.made_by = 'laser' | 'mill' | 'mold' | 'hand'` on a piece that is not printed: laser cut from a sheet, milled (CNC), "
                "cast in a mold, or cut and shaped by hand. The Build it tab shows it made that way, and no file made to print holds it. "
                "Say what it is made of with `panel.material = 'birch'` (`bd_materials.material_names()` lists them), before `panel.color`: "
                "a material brings a color of its own."
            ),
        },
        {
            "library": "build123d",
            "module": "build123d",
            "name": "echo",
            "kind": "function",
            "builtin": True,
            "signature": "(*args, **named)",
            "doc": "Built-in runner helper (no import needed): report values or named measurements in the build report (e.g. `echo(wall=2.4)` or `echo('WARNING: ...')`).",
        },
        {
            "library": "ocp_vscode",
            "module": "ocp_vscode",
            "name": "show",
            "kind": "function",
            "signature": "(*objs, names=None, colors=None)",
            "doc": "Display the final Part or Compound assembly. The last `show()` wins; `show_object(obj, name=..., color=...)` adds to it.",
        },
    ]
)

# Built-in runner helpers introspected directly from their modules (queries.py, sizes.py, links.py, supports.py, loads.py, physics.py, making.py, studies.py, assembly.py).
# They find each other as the runner has them, in a package of its own (runner.py).
package = types.ModuleType("_cad_runner")
package.__path__ = [os.path.dirname(os.path.abspath(__file__))]
sys.modules["_cad_runner"] = package
from _cad_runner import assembly, links, loads, making, physics, queries, sizes, studies, supports  # noqa: E402

for helper in (
    queries.clearance,
    queries.section_info,
    sizes.fit,
    sizes.measured,
    links.part,
    supports.material_rules,
    supports.material_mechanical,
    supports.breakaway_fin,
    supports.support_pillar,
    supports.hole_skin,
    supports.pause_blank,
    loads.clamp,
    loads.load,
    loads.layer_statics,
    assembly.hardware,
    assembly.fastener,
    assembly.heat_set_insert,
    assembly.clearance_hole,
    assembly.insert_hole,
    assembly.cable,
    assembly.ribbon,
    assembly.cable_length,
    assembly.spin_about,
    assembly.cached_part,
    physics.rigid_body,
    physics.joint,
    physics.couple,
    physics.contact_pair,
    physics.prop,
    physics.site,
    physics.tendon,
    physics.actuator,
    physics.sensor,
    physics.mjcf,
    physics.trial,
    physics.readout,
    physics.spawn_pose,
    physics.physics_scene,
    physics.col_box,
    physics.col_cylinder,
    physics.col_capsule,
    physics.col_sphere,
    making.build_step,
    making.before_start,
    studies.study,
):
    entries.append(
        {
            "library": "build123d",
            "module": "build123d",
            "name": helper.__name__,
            "kind": "function",
            "builtin": True,
            "signature": signature(helper).replace(f"{helper.__module__}.", ""),
            "doc": "Built-in runner helper (no import needed). " + doc(helper),
        }
    )

entries.extend(
    [
        {
            "library": "build123d",
            "module": "build123d",
            "name": "material_design_rules",
            "kind": "constant",
            "builtin": True,
            "signature": "",
            "doc": "Per-material FDM overhang, bridge, and breakaway support design rules:\n"
            + "\n".join(
                f"- {mat}: overhang <= {r['overhang_deg']} deg from horizontal, bridge <= {r['bridge_mm']} mm, cantilever <= {r['cantilever_mm']} mm, z_gap = {r['z_gap_layers']} layer(s), xy_gap = {r['xy_gap_mm']} mm. {r['notes']}"
                for mat, r in supports.MATERIAL_RULES.items()
            ),
        },
        {
            "library": "sim.js",
            "module": "sim.js",
            "name": "sim.js",
            "kind": "module",
            "builtin": True,
            "signature": "",
            "doc": (
                "Sandboxed JavaScript simulation script beside main.py (auto-loaded from `sim.js` or selected via `physics_scene(script=...)`). "
                "Runs identically in Try it and headless `check_physics`/`look({ physics: ... })` with deterministic seeded randomness and no external imports.\n\n"
                "Exports:\n"
                "- `export function init(w)` — runs once on reset; initialize `w.state` and register `w.control` buttons/sliders.\n"
                "- `export function step(w)` — runs every 1 ms simulation tick (`w.dt` = 0.001 s) before MuJoCo substeps; apply forces/controls, emit `w.show` readouts and `w.draw` overlays.\n"
                "- `export const checks = [{ name, durationMs?, settleMs?, pose?, inputs?, schedule?, check(summary) }]` — headless verification cases run by `check_physics`.\n\n"
                "Units (SI everywhere except `w.draw` mm radii): meters (m), kilograms (kg), radians (rad), newtons (N), newton-meters (N·m), seconds (s).\n\n"
                "World `w` state & queries:\n"
                "- `w.t` (sim time s), `w.dt` (tick step s), `w.tick` (integer tick), `w.rand()` (deterministic [0, 1)), `w.state` (mutable per-run object), `w.grabbed` (body id currently held by the user, or `null`).\n"
                "- `w.body(name)` -> `{ id, label, pos, quat, vel, angvel, up, forward, right, mass, grabbed, worldPoint(localM), worldVec(localVec), localVec(worldVec) } | null` (matches id or label).\n"
                "- `w.site(name)` -> `{ name, pos, mat } | null`.\n"
                "- `w.joint(name)` -> `{ id, kind, q, qd, qDeg } | null` (`q` in rad for hinge, m for slide).\n"
                "- `w.sensor(name)` -> `number | number[] | null`.\n"
                "- `w.tendon(name)` -> `{ name, length, vel } | null`.\n"
                "- `w.contacts(body?)` -> `[{ bodyA, bodyB, other, forceN, pos, normal }]` from the solved MuJoCo step.\n"
                "- Actuation & environment: see `w.applyForce` (`applyLocalForce`, `applyTorque`, `applyLocalTorque`, `setJointTorque`, `setCtrl`, `setEqActive`, `setGravity`, `setWind`) and `w.setJointRange` (stops that move).\n"
                "- Controls & readouts: see `w.control` (`button`, `slider`, `w.show`).\n"
                "- 3D overlays: see `w.draw` (`arrow`, `line`, `ring`, `sphere`, `label`).\n\n"
                "Strict `checks` contract:\n"
                "- `schedule`: optional `[{ atMs, inputs?, run?(w) }]` timed events.\n"
                "- `summary`: `{ t, durationMs, state, readouts, readoutStats, bodies, joints, body(name), joint(name), site(name), sensor(name), tendon(name), contacts(body?), peakScriptForceN, peakScriptTorqueNm, peakActuatorForceN, peakActuatorTorqueNm, peakContactForceN, teleported, diverged }`.\n"
                "- `check(summary)` MUST return `true` or `{ passed: true, note?, notes? }` to pass. Returning `false`, a string, `undefined`, `{ passed: false, note? }`, throwing, or returning any other value FAILS the check.\n"
                "- Sandbox limits: synchronous plain functions only (no `async` or generators), at most 32 exported `checks`, 32 MB JS heap / 64 MB WASM memory cap, and a 32 KB call stack (prefer loops over deep recursion)."
            ),
        },
        {
            "library": "sim.js",
            "module": "sim.js",
            "name": "w.applyForce",
            "kind": "method",
            "builtin": True,
            "signature": "(bodyName, forceN, worldPointM?)",
            "doc": (
                "Sim.js actuation and environment helpers (SI units: m, N, N·m, m/s², m/s; buffered across MuJoCo substeps and disclosed in `check_physics`):\n"
                "- `w.applyForce(body, [fx, fy, fz], worldPointM?)` — world-frame force (N), optionally at `worldPointM` (m) adding `r x F` torque.\n"
                "- `w.applyLocalForce(body, [fx, fy, fz], localPointM?)` — body-frame force (N), optionally at body-local offset `localPointM` (m).\n"
                "- `w.applyTorque(body, [tx, ty, tz])` — world-frame torque (N·m).\n"
                "- `w.applyLocalTorque(body, [tx, ty, tz])` — body-frame torque (N·m).\n"
                "- `w.setJointTorque(joint, effort)` — generalized force/torque on a declared joint (N·m on hinge, N on slide).\n"
                "- `w.setCtrl(actuator, value)` — set MuJoCo `d.ctrl` for an `actuator()` declared in main.py.\n"
                "- `w.setEqActive(eqName, active)` — enable/disable a named `<equality>` constraint (disclosed in check reports).\n"
                "- `w.setGravity([gx, gy, gz])` — override gravity vector in m/s² (disclosed in check reports).\n"
                "- `w.setWind([wx, wy, wz])` — set MuJoCo fluid wind vector in m/s (disclosed in check reports)."
            ),
        },
        {
            "library": "sim.js",
            "module": "sim.js",
            "name": "w.setJointRange",
            "kind": "method",
            "builtin": True,
            "signature": "(jointName, min, max)",
            "doc": (
                "Move the stops of a hinge or slide while it runs (rad or m; `-Infinity` or `Infinity` is no stop that way): a ratchet, pawl or one-way clutch, a snap latch, an indexed dial, a lock. "
                "A stop holds and never pushes: one asked for past where the joint stands (by more than 0.5° or 0.2 mm) clicks in when the joint gets there. It is gone on reset. "
                "A pawl made of `w.setJointTorque` shakes on a light part instead, as that is worked out once a tick.\n\n"
                "A ratchet between a handle and the spindle hinged in it, whose joint `spindle` is the spindle's turn in the handle. `way` 1: the handle turned to plus takes the spindle along and runs back free. -1: the other way. 0: locked, within one tooth.\n"
                "```js\n"
                "const TOOTH = (2 * Math.PI) / 44;\n"
                "export function step(w) {\n"
                "  const s = w.state, teeth = w.joint(\"spindle\").q / TOOTH;\n"
                "  const way = w.control.slider(\"way\", \"Direction\", { min: -1, max: 1, step: 1, value: 1 });\n"
                "  if (s.way !== way) [s.way, s.low, s.high] = [way, Math.floor(teeth), Math.ceil(teeth)];\n"
                "  if (way > 0) s.low = Math.max(s.low, Math.floor(teeth)); // the pawl drops into the next tooth, and stays in it\n"
                "  if (way < 0) s.high = Math.min(s.high, Math.ceil(teeth));\n"
                "  w.setJointRange(\"spindle\", way < 0 ? -Infinity : s.low * TOOTH, way > 0 ? Infinity : s.high * TOOTH);\n"
                "}\n"
                "```"
            ),
        },
        {
            "library": "sim.js",
            "module": "sim.js",
            "name": "w.control",
            "kind": "object",
            "builtin": True,
            "signature": "",
            "doc": (
                "Interactive Try it controls and live readouts in `sim.js` (also driven via `inputs` in `checks` and `look({ physics: { inputs } })`):\n"
                "- `w.control.button(id, label, { toggle?: boolean, active?: boolean }?)` -> `boolean` (momentary fires for one tick; `toggle: true` latches).\n"
                "- `w.control.slider(id, label, { min, max, step?, value, unit? })` -> `number`.\n"
                "- `w.show(id, label, value, unit?)` — publish a live telemetry readout shown in Try it and recorded in `check(summary).readouts` / `readoutStats`."
            ),
        },
        {
            "library": "sim.js",
            "module": "sim.js",
            "name": "w.draw",
            "kind": "object",
            "builtin": True,
            "signature": "",
            "doc": (
                "Pure-data 3D telemetry overlays emitted in `sim.js` `step(w)` (rendered in Try it and `look({ physics: ... })`; positions in meters, radii in millimeters):\n"
                "- `w.draw.arrow(fromM, toM, { color?, radiusMm?, label? }?)` — 3D vector arrow with optional floating label.\n"
                "- `w.draw.line(pointsM, { color?, width? }?)` — 3D polyline / trajectory (at least 2 points in meters).\n"
                "- `w.draw.ring(centerM, normal, radiusMm, { color? }?)` — circle normal to `normal` with radius in mm.\n"
                "- `w.draw.sphere(centerM, radiusMm, { color?, alpha? }?)` — translucent marker sphere with radius in mm.\n"
                "- `w.draw.label(posM, text, { color? }?)` — billboard text badge at `posM` (meters)."
            ),
        },
    ]
)

# What a class's own documentation leaves out that programs keep getting wrong, said after it.
NOTES = {
    "SpurGear": (
        "Two mesh, of one module and pressure angle, `module * (n0 + n1) / 2` apart center to center. Each is made with a tooth "
        "on its +X axis: the second, of n1 teeth, set `phi` degrees round from the first's +X axis, the first turned `t0` "
        "degrees, meshes turned `180 + 180 / n1 + phi + (phi - t0) * n0 / n1` degrees about its own axis. Beside an unturned "
        "first on +X: `Pos(module * (n0 + n1) / 2, 0, 0) * Rot(Z=180 + 180 / n1) * SpurGear(module, n1, pressure_angle, thickness)`."
    ),
}
for entry in entries:
    if entry["library"] == "bd_warehouse" and entry["name"] in NOTES:
        entry["doc"] += "\n\n" + NOTES[entry["name"]]

json.dump(
    {
        "build123d": build123d.__version__,
        "bd_warehouse": getattr(bd_warehouse, "__version__", ""),
        "entries": entries,
    },
    sys.stdout,
)
