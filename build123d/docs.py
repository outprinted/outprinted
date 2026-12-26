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
                "Set `rail.fixed = True` on a bought part, or a group of them, that stays put by design (a rail, a shaft, a wall it mounts on) "
                "as a pose or motion moves the printed piece it sits in, so the build does not say it is left behind. "
                "The motion check still weighs it: what moves must clear it."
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

entries.append(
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
    }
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
