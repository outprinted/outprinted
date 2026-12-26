# Build-time physics declarations (`rigid_body`, `joint`, `contact_pair`, `prop`, `trial`, `readout`, `physics_scene`),
# OCCT exact mass/inertia parallel-axis aggregation, and analytical collision primitive detection for MuJoCo.
import math
import re

import numpy as np

# Default material densities in g/cm^3 (= 1e-3 g/mm^3).
MATERIAL_DENSITY = {
    "PLA": 1.24,
    "PETG": 1.27,
    "ABS": 1.04,
    "ASA": 1.07,
    "TPU": 1.21,
    "TPU FOR AMS": 1.21,
    "PC": 1.20,
    "PC-ABS": 1.15,
    "PA": 1.14,
    "NYLON": 1.14,
    "ALUMINUM": 2.70,
    "STEEL": 7.85,
    "BRASS": 8.50,
    "WOOD": 0.70,
    "BAMBOO": 0.72,
    "GLASS": 2.50,
    "ACRYLIC": 1.18,
    "RUBBER": 1.20,
    # Drawn as one solid, and mostly room and plastic inside: a phone, a motor, a board with its parts.
    "DEVICE": 1.50,
}

# What a bought thing's name says it is made of, the first that fits; a wood screw is steel.
_NAMED = (
    (re.compile(r"\bbrass\b", re.I), "BRASS"),
    (re.compile(r"\b(screw|bolt|nut|washer|nail|bearing|magnet|spring|rod|shaft|axle|pin|weight)s?\b|\bsteel\b", re.I), "STEEL"),
    (re.compile(r"\b(ply)?wood(en)?\b|\b(oak|birch|beech|pine|walnut|mdf)\b", re.I), "WOOD"),
    (re.compile(r"\bbamboo\b", re.I), "BAMBOO"),
    (re.compile(r"\bglass\b", re.I), "GLASS"),
    (re.compile(r"\b(acrylic|plexiglas)", re.I), "ACRYLIC"),
    (re.compile(r"\b(rubber|silicone|o-rings?|bumper)\b", re.I), "RUBBER"),
    (re.compile(r"\balumini?um\b|\bextrusion\b", re.I), "ALUMINUM"),
)

_STATE = None


def begin():
    """Reset per-build physics declarations before running main.py."""
    global _STATE
    _STATE = {
        "bodies": [],
        "joints": [],
        "couplings": [],
        "pairs": [],
        "props": [],
        "trials": [],
        "readouts": [],
        "spawnPoses": [],
        "scene": {},
    }


def _state():
    if _STATE is None:
        begin()
    return _STATE


def _finite(v, name, *, positive=False):
    val = float(v)
    if not math.isfinite(val):
        raise ValueError(f"{name} must be a finite number, got {v!r}")
    if positive and val <= 0.0:
        raise ValueError(f"{name} must be positive, got {v!r}")
    return val


def _vec3(v, name):
    if hasattr(v, "X") and hasattr(v, "Y") and hasattr(v, "Z"):
        out = [float(v.X), float(v.Y), float(v.Z)]
    elif isinstance(v, (list, tuple)) and len(v) == 3:
        out = [float(v[0]), float(v[1]), float(v[2])]
    else:
        raise ValueError(f"{name} must be a 3D vector (x, y, z)")
    if not all(math.isfinite(x) for x in out):
        raise ValueError(f"{name} must have finite numbers")
    return out


def _friction(val):
    if val is None:
        return None
    if isinstance(val, (int, float)):
        f = _finite(val, "friction")
        return [f, round(f * 0.002, 6), round(f * 0.0002, 6)]
    if isinstance(val, (list, tuple)) and len(val) == 3:
        return [_finite(val[0], "friction[0]"), _finite(val[1], "friction[1]"), _finite(val[2], "friction[2]")]
    raise ValueError("friction must be a float or (sliding, torsional, rolling) triple")


def leaf_ids_of(target):
    """Collect Python object IDs of all leaf shapes inside a build123d Part, Solid, Compound, or list thereof."""
    if target is None:
        return []
    if isinstance(target, (list, tuple)):
        out = []
        for item in target:
            out.extend(leaf_ids_of(item))
        return out
    kids = list(getattr(target, "children", ()))
    if not kids:
        return [id(target)]
    out = []
    for kid in kids:
        out.extend(leaf_ids_of(kid))
    return out


def _vec3_positive(v, name):
    out = _vec3(v, name)
    if not all(x > 0.0 for x in out):
        raise ValueError(f"{name} components must be positive, got {v!r}")
    return out


def col_box(pos, size, *, rot=(0.0, 0.0, 0.0), friction=None):
    """Authored box collision primitive in build coordinates: center `pos` (mm), half-extents `size` (mm), XYZ Euler `rot` (deg)."""
    p = _vec3(pos, "pos")
    s = _vec3_positive(size, "size")
    r = _vec3(rot, "rot")
    out = {"kind": "box", "pos": p, "size": s, "eulerDeg": r}
    fr = _friction(friction)
    if fr:
        out["friction"] = fr
    return out


def col_cylinder(pos, radius, half_height, *, rot=(0.0, 0.0, 0.0), friction=None):
    """Authored cylinder collision primitive in build coordinates: center `pos` (mm), `radius` (mm), `half_height` (mm), XYZ Euler `rot` (deg)."""
    p = _vec3(pos, "pos")
    r = _vec3(rot, "rot")
    out = {"kind": "cylinder", "pos": p, "radius": _finite(radius, "radius", positive=True), "halfHeight": _finite(half_height, "half_height", positive=True), "eulerDeg": r}
    fr = _friction(friction)
    if fr:
        out["friction"] = fr
    return out


def col_capsule(pos, radius, half_length, *, rot=(0.0, 0.0, 0.0), friction=None):
    """Authored capsule collision primitive in build coordinates: center `pos` (mm), `radius` (mm), `half_length` (mm), XYZ Euler `rot` (deg)."""
    p = _vec3(pos, "pos")
    r = _vec3(rot, "rot")
    out = {"kind": "capsule", "pos": p, "radius": _finite(radius, "radius", positive=True), "halfHeight": _finite(half_length, "half_length", positive=True), "eulerDeg": r}
    fr = _friction(friction)
    if fr:
        out["friction"] = fr
    return out


def col_sphere(pos, radius, *, friction=None):
    """Authored sphere collision primitive in build coordinates: center `pos` (mm), `radius` (mm)."""
    out = {"kind": "sphere", "pos": _vec3(pos, "pos"), "radius": _finite(radius, "radius", positive=True)}
    fr = _friction(friction)
    if fr:
        out["friction"] = fr
    return out


def rigid_body(
    part,
    *,
    mass_g=None,
    material=None,
    fixed=False,
    friction=None,
    collision="auto",
    exclude_collision=None,
    label=None,
):
    """
    Declare a rigid body for MuJoCo physics simulation (`Try it` and `check_physics`).
    `part` may be a single Part/Solid, a Compound (grouping sub-parts and bolted hardware),
    or a list of parts that move rigidly together. `mass_g` overrides density-based mass.
    `fixed=True` welds the body to the world (e.g. a desk edge or wall-bolted mount).
    `collision` is `"auto"` (its plain shape where it is one, or else convex pieces), `"convex"` (one hull round each solid), `"coacd"` (pieces always),
    or a list of authored primitives (`col_box`, `col_cylinder`, `col_capsule`, `col_sphere`).
    `exclude_collision` names sub-parts (e.g. a soft fabric strap) that stay visually attached
    and keep their mass/inertia, but are explicitly excluded from rigid collision shapes.
    """
    if isinstance(collision, str):
        if collision not in ("auto", "convex", "coacd"):
            raise ValueError(f"collision must be 'auto', 'convex', 'coacd', or a list of col_* primitives, got {collision!r}")
    elif isinstance(collision, dict):
        if "kind" in collision:
            collision = [collision]
        elif "mode" not in collision:
            raise ValueError(f"collision dict must be a col_* primitive or spec dict, got keys {list(collision.keys())!r}")
    elif isinstance(collision, list):
        if len(collision) == 0:
            raise ValueError("collision list must contain at least one col_* primitive (use exclude_collision=... to omit shapes)")
        if not all(isinstance(p, dict) and "kind" in p for p in collision):
            raise ValueError("every item in collision list must be a col_* primitive dict")
    else:
        raise ValueError(f"collision must be 'auto', 'convex', 'coacd', or a list of col_* primitives, got {type(collision).__name__}")
    st = _state()
    inferred_label = label
    if not inferred_label:
        if isinstance(part, (list, tuple)) and part:
            inferred_label = getattr(part[0], "label", None)
        else:
            inferred_label = getattr(part, "label", None)
    idx = len(st["bodies"]) + 1
    body_id = f"body_{idx}"
    entry = {
        "id": body_id,
        "label": str(inferred_label or f"Body {idx}"),
        "target": part,
        "leafIds": leaf_ids_of(part),
        "excludeLeafIds": leaf_ids_of(exclude_collision) if exclude_collision is not None else [],
        "massG": _finite(mass_g, "mass_g", positive=True) if mass_g is not None else None,
        "material": str(material) if material is not None else None,
        "fixed": bool(fixed),
        "friction": _friction(friction),
        "collision": collision,
    }
    st["bodies"].append(entry)
    return body_id


def joint(
    child,
    *,
    kind="hinge",
    axis=(0.0, 0.0, 1.0),
    anchor=(0.0, 0.0, 0.0),
    parent=None,
    range=None,
    damping=0.02,
    stiffness=0.0,
    springref=0.0,
    frictionloss=None,
    collide_parent=False,
    label=None,
):
    """
    Connect `child` rigid body (body id returned by `rigid_body()` or the part itself)
    to `parent` (body id, part, or None for world) via a `"hinge"` (degrees), `"slide"` (mm),
    or `"ball"` joint. Set `collide_parent=True` when parent-child contact matters (e.g. physical stops).
    A hinge has the friction of a printed pin in its hole, more the more weight is on it: the pin is found where both sides are round about the axis, as a wheel's axle and its hole are.
    On a part named a bearing it runs nearly free. `frictionloss` sets a drag of its own instead, the same under any load (N·m, or N on a slide), and 0 is none. `damping` is what grows with speed.
    """
    if kind not in ("hinge", "slide", "ball"):
        raise ValueError(f"joint kind must be 'hinge', 'slide', or 'ball', got {kind!r}")
    st = _state()
    ax = _vec3(axis, "axis")
    ax_len = math.hypot(*ax)
    if ax_len < 1e-9:
        raise ValueError("joint axis must be non-zero")
    ax = [x / ax_len for x in ax]
    anc = _vec3(anchor, "anchor")
    rng = None
    if range is not None:
        if not isinstance(range, (list, tuple)) or len(range) != 2:
            raise ValueError("joint range must be a (min, max) pair")
        lo_r, hi_r = _finite(range[0], "range[0]"), _finite(range[1], "range[1]")
        if lo_r >= hi_r:
            raise ValueError(f"joint range min ({lo_r}) must be strictly less than max ({hi_r})")
        rng = [lo_r, hi_r]
    idx = len(st["joints"]) + 1
    entry = {
        "id": f"joint_{idx}",
        "label": str(label or f"Joint {idx}"),
        "kind": kind,
        "child": child,
        "parent": parent,
        "axis": ax,
        "anchor": anc,
        "range": rng,
        "damping": _finite(damping, "damping"),
        "stiffness": _finite(stiffness, "stiffness"),
        "springref": _finite(springref, "springref"),
        "frictionloss": _finite(frictionloss, "frictionloss") if frictionloss is not None else None,
        "collideParent": bool(collide_parent),
    }
    st["joints"].append(entry)
    return entry["id"]


def couple(driver, follower, *, ratio, offset=0.0, label=None):
    """
    Kinematically couple two 1-DOF joints (`hinge` or `slide`) via a MuJoCo fixed tendon equality (`<tendon><fixed>` + `<equality><tendon>`):
    `q_follower = offset + ratio * q_driver`.
    `driver` and `follower` may be joint IDs returned by `joint()`, rigid body IDs, or CAD parts.
    For external spur gears (z_driver driving z_follower), `ratio = -z_driver / z_follower`
    (e.g. `-12 / 36` so `+360 deg` on the 12T driver yields `-120 deg` on the 36T follower).
    For hinge-to-slide (rack & pinion), `ratio` is mm of slide per degree of driver rotation.
    Do not combine kinematic coupling with colliding gear teeth — use pitch-cylinder or hub collisions
    and run `check_motion` for exact CAD tooth clearance.
    """
    r = float(ratio)
    off = float(offset)
    if not math.isfinite(r) or abs(r) < 1e-9:
        raise ValueError(f"couple ratio must be a finite non-zero number, got {ratio!r}")
    if not math.isfinite(off):
        raise ValueError(f"couple offset must be finite, got {offset!r}")
    st = _state()
    idx = len(st["couplings"]) + 1
    entry = {
        "id": f"couple_{idx}",
        "label": str(label or f"Coupling {idx}"),
        "driver": driver,
        "follower": follower,
        "ratio": r,
        "offset": off,
    }
    st["couplings"].append(entry)
    return entry["id"]


def contact_pair(a, b, *, friction=None, margin=0.0):
    """Explicitly enable a MuJoCo contact pair between rigid bodies or props `a` and `b` (including parent-child bodies)."""
    st = _state()
    st["pairs"].append({"a": a, "b": b, "friction": _friction(friction), "margin": _finite(margin, "margin")})


# Where a part is tried (`physics_scene(setting=...)`): src/cad/physics/types.ts SettingKind says the same.
SETTINGS = ("studio", "desk", "kitchen", "table", "workbench", "garden", "playroom", "wall", "shelf")

# The everyday things `prop` knows by name (src/cad/physics/types.ts PropLook): the plain shape the physics has of each,
# its half-sizes (mm), its weight (g), its color, its friction and how it lies when nothing turns it. The page draws
# the real thing over that shape, as large.
THINGS = {
    "mug": ("cylinder", (41.0, 47.5), 340.0, "#3f78ad", 0.45, (0.0, 0.0, 0.0)),
    "glass": ("cylinder", (36.0, 62.0), 260.0, "#cfe6ea", 0.35, (0.0, 0.0, 0.0)),
    "bottle": ("cylinder", (36.5, 130.0), 420.0, "#e0634a", 0.45, (0.0, 0.0, 0.0)),
    "can": ("cylinder", (33.0, 57.5), 350.0, "#c8453a", 0.35, (0.0, 0.0, 0.0)),
    "plate": ("cylinder", (105.0, 10.0), 420.0, "#f3efe6", 0.4, (0.0, 0.0, 0.0)),
    "book": ("box", (67.0, 100.0, 13.0), 340.0, "#b23b3b", 0.4, (0.0, 0.0, 0.0)),
    "phone": ("box", (35.8, 73.5, 4.0), 190.0, "#2b3040", 0.4, (0.0, 0.0, 0.0)),
    "laptop": ("box", (152.0, 106.0, 8.0), 1300.0, "#9aa3b0", 0.4, (0.0, 0.0, 0.0)),
    "pencil": ("cylinder", (3.7, 88.0), 5.0, "#f0b429", 0.4, (0.0, 90.0, 0.0)),
    "coin": ("cylinder", (12.13, 0.875), 5.7, "#c9c6bd", 0.3, (0.0, 0.0, 0.0)),
    "ball": ("sphere", (33.0,), 58.0, "#2f9e52", 0.6, (0.0, 0.0, 0.0)),
    "block": ("box", (20.0, 20.0, 20.0), 42.0, "#c62f35", 0.45, (0.0, 0.0, 0.0)),
    "apple": ("sphere", (37.0,), 170.0, "#c8372d", 0.5, (0.0, 0.0, 0.0)),
    "plant": ("cylinder", (52.0, 85.0), 520.0, "#d98a5f", 0.5, (0.0, 0.0, 0.0)),
    "lamp": ("cylinder", (75.0, 130.0), 700.0, "#e8a33d", 0.5, (0.0, 0.0, 0.0)),
}
PLAIN_KINDS = ("box", "cylinder", "capsule", "sphere")


def _mug_handle(radius, half):
    """A mug's handle as three bars standing out from its side toward +X, so that a hook goes through it."""
    out = 24.0 * radius / 41.0
    bar = 5.0 * radius / 41.0
    top, low = 0.5 * half, -0.42 * half
    path = [(radius - bar, 0.0, top), (radius + out - bar, 0.0, top - 0.1 * half), (radius + out - bar, 0.0, low + 0.2 * half), (radius - bar, 0.0, low)]
    bars = []
    for a, b in zip(path, path[1:]):
        run = [b[i] - a[i] for i in range(3)]
        bars.append(
            {
                "kind": "capsule",
                "pos": [round((a[i] + b[i]) / 2, 4) for i in range(3)],
                "radius": round(bar, 4),
                "halfHeight": round(math.hypot(*run) / 2, 4),
                "quat": _quat_from_z_axis(run),
            }
        )
    return bars


def _half_height(kind, size, rot):
    """How far a prop reaches below its middle as it is turned (XYZ Euler, deg)."""
    if kind == "sphere":
        return size[0]
    ax, ay, az = (math.radians(r) for r in rot)
    # The last row of the matrix those angles make: how much of each of its own axes stands up.
    up = (
        abs(math.sin(ax) * math.sin(az) - math.cos(ax) * math.sin(ay) * math.cos(az)),
        abs(math.sin(ax) * math.cos(az) + math.cos(ax) * math.sin(ay) * math.sin(az)),
        abs(math.cos(ax) * math.cos(ay)),
    )
    if kind == "box":
        return sum(u * h for u, h in zip(up, size))
    if kind == "capsule":
        return up[2] * size[1] + size[0]
    return up[2] * size[1] + math.sqrt(max(0.0, 1.0 - up[2] ** 2)) * size[0]


def prop(
    kind,
    *,
    pos=(0.0, 0.0, 0.0),
    rot=None,
    size=None,
    mass_g=None,
    color=None,
    fixed=False,
    friction=None,
    label=None,
):
    """
    Add something the part is tried with, that lives only in `Try it` and `check_physics` (never printed or exported).

    `kind` is an everyday thing by name, of its real size and weight, drawn as the real thing:
    `"mug"`, `"glass"`, `"bottle"`, `"can"`, `"plate"`, `"book"`, `"phone"`, `"laptop"` (closed), `"pencil"` (lying down),
    `"coin"` (24 mm across, for scale), `"ball"`, `"block"`, `"apple"`, `"plant"`, `"lamp"`: `prop("phone", pos=(0, 4, 62), rot=(70, 0, 0))`.
    Or a plain shape, which needs its `size`: `"box"` (`size=(hx, hy, hz)` mm), `"cylinder"` (`size=(r, half_h)` mm),
    `"capsule"` (`size=(r, half_len)` mm), or `"sphere"` (`size=r` mm).

    `pos` is its middle, mm; with only `(x, y)` it stands on the floor there. A phone's screen faces its +Z and its top
    its +Y; a book lies flat, and `rot=(90, 90, 0)` stands it up with its spine to the front; a mug's handle stands out to
    its +X, and a hook goes through it. `size`, `mass_g`, `rot`, `color` and
    `friction` override what a named thing comes with.
    """
    thing = THINGS.get(kind)
    if thing is None and kind not in PLAIN_KINDS:
        raise ValueError(f"prop kind must be one of {', '.join(PLAIN_KINDS)}, or a thing: {', '.join(THINGS)}; got {kind!r}")
    shape = thing[0] if thing else kind
    if size is None:
        if thing is None:
            raise ValueError(f"a plain {kind} prop needs a size: only the named things ({', '.join(THINGS)}) come with one")
        size = thing[1]
    st = _state()
    idx = len(st["props"]) + 1
    if shape == "sphere":
        sz = [_finite(size[0] if isinstance(size, (list, tuple)) else size, "size", positive=True)]
    elif shape in ("cylinder", "capsule"):
        if not isinstance(size, (list, tuple)) or len(size) != 2:
            raise ValueError(f"{kind} prop size must be (radius, half_length) in mm")
        sz = [_finite(size[0], "size[0]", positive=True), _finite(size[1], "size[1]", positive=True)]
    else:
        sz = _vec3_positive(size, "size")
    turned = _vec3(rot if rot is not None else thing[5] if thing else (0.0, 0.0, 0.0), "rot")
    # On the floor, whose height is known once the scene is put together (src/cad/physics/compile.ts): until then, how far over it.
    standing = isinstance(pos, (list, tuple)) and len(pos) == 2
    entry = {
        "id": f"prop_{idx}",
        "label": str(label or (kind.capitalize() if thing else f"Prop {idx}")),
        **({"look": kind} if thing else {}),
        "kind": shape,
        "pos": _vec3((*pos, _half_height(shape, sz, turned)) if standing else pos, "pos"),
        **({"standing": True} if standing else {}),
        "eulerDeg": turned,
        "size": sz,
        **({"more": _mug_handle(*sz)} if kind == "mug" else {}),
        "massG": _finite(mass_g if mass_g is not None else thing[2] if thing else 10.0, "mass_g", positive=True),
        "color": str(color or (thing[3] if thing else "#e95b29")),
        "fixed": bool(fixed),
        "friction": _friction(friction if friction is not None else thing[4] if thing else None),
    }
    st["props"].append(entry)
    return entry["id"]


# What `trial` can do to a part, and how long each acts for where the program does not say (ms). A drive's 70 stands for the whole of `run_ms`.
_ACTS = {"drop": 70, "lift": 70, "push": 70, "pull": 70, "press": 70, "turn": 70, "drive": 70, "tilt": 70, "bump": 40, "shake": 1500, "slide": 70, "spin": 700}


def trial(
    name,
    *,
    action="drop",
    target=None,
    observe=None,
    force_n=None,
    dir=None,
    point=None,
    torque_nm=None,
    target_deg=None,
    target_mm=None,
    max_torque_nm=None,
    max_force_n=None,
    speed=None,
    duration_ms=None,
    settle_ms=1100,
    run_ms=2000,
    spawn_pose=None,
    slider=None,
    at=None,
    steady=None,
    expect=None,
):
    """
    Something a person does to the part in the `Try it` tab, by a button on it, and that `check_physics` plays the exact same way without a screen.
    `name` is what the button says ("Push it along"). `action`, with what says how much of it:
    `"lift"`: taken at `at`, carried `target_mm` straight up, held a moment, and put back where it was, with no more than `max_force_n`: reports what it takes to hold.
    `"slide"`: pushed `target_mm` along `dir` where it stands, `speed` mm a second (60), with no more than `max_force_n`: reports the push that took. Given further than the wall behind it, it ends against that.
    `"push"`: a shove of `force_n` along `dir` for `duration_ms`, and it goes on by itself. `"bump"`: the same as a short knock. `"pull"`: taken and drawn along `dir` with `force_n`.
    `"drive"`: a lever, knob, crank, drawer or lid on a joint is taken to `target_deg` or `target_mm` at `speed`, with no more than `max_torque_nm` or `max_force_n`.
    `"press"`: `force_n` on a slide joint, such as a button, or down on a part that stands there (or along `dir`), held for `duration_ms`. `"turn"`: `torque_nm` on a hinge for `duration_ms`.
    `"spin"`: a hinge, or a free part about `dir`, is brought to `speed` degrees a second in `duration_ms` and let go.
    `"tilt"`: the surface it stands on leans to `target_deg`, down along `dir`, `speed` degrees a second (15), to see whether it slides or tips over. It has a lip at its foot.
    `"shake"`: the surface moves `target_mm` either way along `dir`, `speed` times a second (3), for `duration_ms`.
    `"drop"`: let go of `target_mm` above where it stands.
    `target`: the part, body, prop or joint it is done to. `observe`: a second joint to report, such as a gear it turns.
    `at`: where on the part the action is applied and where its button stands: a piece of the part (`at=handle`), or a point of its surface (mm), on the side a push comes from.
    `steady`: the body, or a piece of one, held still in place until all is at rest again, as a toy truck is held by its cab for its lever to be pulled (`steady=cab`): give it for what is light or on wheels and comes along when a joint is driven.
    `point`: what older programs call `at`.
    `slider`: lets the person set how much, in the action's own unit: `("Tilt angle", 0, 30)`.
    `spawn_pose`: the start pose it is done from. `settle_ms`: how long all comes to rest first. `run_ms`: how long it is watched.
    `expect`: what must come of it, or the trial fails: `max_tilt_deg`, `min_tilt_deg` (from the surface it stands on), `max_drop_mm`,
    `min_displacement_mm`, `max_displacement_mm`, `min_travel`, `returns_within`, `retained_count`, `joint_final_min`, `joint_final_max`,
    `observed_final_min`, `observed_final_max`, `max_contact_force_n` (at one point; for what presses, as a knock's is the solver's own), `stalled`.
    """
    if action not in _ACTS:
        raise ValueError(f"trial action must be one of {', '.join(_ACTS)}, got {action!r}")
    st = _state()
    d = None
    if dir is not None:
        v = _vec3(dir, "dir")
        L = math.hypot(*v)
        if L < 1e-9:
            raise ValueError("trial dir must be non-zero")
        d = [x / L for x in v]
    clean_expect = None
    if expect is not None:
        if not isinstance(expect, dict):
            raise ValueError(f"trial expect must be a dict, got {type(expect).__name__}")
        clean_expect = {}
        for ek, ev in expect.items():
            if isinstance(ev, bool):
                clean_expect[str(ek)] = ev
            elif isinstance(ev, (int, float)):
                clean_expect[str(ek)] = _finite(ev, f"expect[{ek!r}]")
            else:
                clean_expect[str(ek)] = ev
    ends = None
    if slider is not None:
        parts = [slider] if isinstance(slider, str) else list(slider)
        said = parts.pop(0) if isinstance(parts[0], str) else ""
        if not parts:
            much = {"deg": target_deg, "mm": target_mm, "n": force_n, "nm": torque_nm, "speed": speed}
            top = next((abs(v) for v in much.values() if v), None)
            if top is None:
                raise ValueError('trial slider needs its ends, such as ("Tilt angle", 0, 30)')
            parts = [0, 2 * top]
        if len(parts) != 2:
            raise ValueError('trial slider must be ("label", min, max)')
        lo, hi = _finite(parts[0], "slider min"), _finite(parts[1], "slider max")
        if hi <= lo:
            raise ValueError(f"trial slider must end above where it starts, got {lo:g} to {hi:g}")
        ends = {"label": said, "min": lo, "max": hi}
    entry = {
        "id": f"trial_{len(st['trials']) + 1}",
        "name": str(name),
        "action": action,
        "target": target,
        "observe": observe,
        "forceN": _finite(force_n, "force_n") if force_n is not None else None,
        "dir": d,
        "torqueNm": _finite(torque_nm, "torque_nm") if torque_nm is not None else None,
        "targetDeg": _finite(target_deg, "target_deg") if target_deg is not None else None,
        "targetMm": _finite(target_mm, "target_mm") if target_mm is not None else None,
        "maxTorqueNm": _finite(max_torque_nm, "max_torque_nm", positive=True) if max_torque_nm is not None else None,
        "maxForceN": _finite(max_force_n, "max_force_n", positive=True) if max_force_n is not None else None,
        "speed": _finite(speed, "speed", positive=True) if speed is not None else None,
        "durationMs": max(1, int(_finite(duration_ms if duration_ms is not None else _ACTS[action], "duration_ms"))),
        "settleMs": max(0, int(_finite(settle_ms, "settle_ms"))),
        "runMs": max(100, int(_finite(run_ms, "run_ms"))),
        "spawnPose": str(spawn_pose) if spawn_pose is not None else None,
        "slider": ends,
        "at": at if at is not None else point,
        "steady": steady,
        "expect": clean_expect,
    }
    st["trials"].append(entry)
    return entry["id"]


_MEASURES = ("tilt", "speed", "distance", "height", "joint", "turns", "force", "effort")


def readout(label, *, of, measure):
    """
    A number shown live over the stage while the part is tried in the `Try it` tab: `readout("Wheel turns", of=axle, measure="turns")`.
    `of`: a part, body, prop or joint, or `"surface"` for what it all stands on.
    `measure`: `"tilt"` (degrees from upright), `"speed"` (m/s; of a joint's id, turns a second), `"distance"` (from where it started), `"height"`
    (of its lowest point), `"joint"` (how far its joint has turned or slid), `"turns"` (how often it has gone round, counted past one),
    `"force"` (how hard it is pressed on, the most of the last half second) or `"effort"` (how hard the action pushes or turns it).
    Declare the one or two that show what the part is for. Without any, Try it picks them for each action.
    """
    if measure not in _MEASURES:
        raise ValueError(f"readout measure must be one of {', '.join(_MEASURES)}, got {measure!r}")
    st = _state()
    rid = f"readout_{len(st['readouts']) + 1}"
    st["readouts"].append({"id": rid, "label": str(label), "measure": measure, "of": of})
    return rid


def spawn_pose(name, poses, *, default=False):
    """
    Declare an alternate starting pose for free rigid bodies in MuJoCo `Try it` and `check_physics`
    (validated independently of the CAD rest pose for initial overlaps).
    `poses`: dict mapping a body id or part to `(dx, dy, dz)` mm offset,
    `((dx, dy, dz), (rx, ry, rz))` offset mm + XYZ Euler deg, or `{"offset": ..., "rot": ...}`.
    """
    if not isinstance(poses, dict) or not poses:
        raise ValueError("spawn_pose poses must be a non-empty dict mapping body -> offset/rot")
    st = _state()
    parsed = []
    for ref, spec in poses.items():
        if isinstance(spec, dict):
            off = _vec3(spec.get("offset", (0.0, 0.0, 0.0)), "offset")
            rot = _vec3(spec.get("rot", (0.0, 0.0, 0.0)), "rot")
        elif (
            isinstance(spec, (list, tuple))
            and len(spec) == 2
            and isinstance(spec[0], (list, tuple))
            and isinstance(spec[1], (list, tuple))
        ):
            off = _vec3(spec[0], "offset")
            rot = _vec3(spec[1], "rot")
        else:
            off = _vec3(spec, "offset")
            rot = [0.0, 0.0, 0.0]
        parsed.append({"ref": ref, "offsetMm": off, "rotDeg": rot})
    pid = f"pose_{len(st['spawnPoses']) + 1}"
    st["spawnPoses"].append({"id": pid, "name": str(name), "default": bool(default), "items": parsed})
    return pid


def physics_scene(*, setting=None, floor_z=None, gravity=(0.0, 0.0, -9.81), friction=None):
    """
    Where the part is tried, and how the world is there.

    `setting` is the place drawn round it, at real size, the surface it stands on at the physics' floor: `"desk"`,
    `"kitchen"`, `"table"` (a living room's), `"workbench"`, `"garden"`, `"playroom"`, `"wall"` (what is `fixed=True`
    is mounted on it, by its flat back), `"shelf"`, or `"studio"`, a plain floor, which is
    also the one for what clamps to an edge or hangs from something the program draws. What is drawn there is there:
    a shelf, a desk, a counter, a table and a bench end at their edge, and what goes over it falls off, which its
    trial says; the walls stop what reaches them, first the one behind the part (+Y); and what stands about (a bowl,
    a row of books, a plant) stops what runs into it, and does not move. Unset, one is chosen by what the part and its
    props are called. The part is seen from the front, -Y, with the place behind it.

    `floor_z` is the height of that surface (mm; unset, the lowest point of what is tried, or some way under what is
    mounted), `gravity` in m/s^2, `friction` what every contact has unless a body says its own.
    """
    st = _state()
    if setting is not None:
        if setting not in SETTINGS:
            raise ValueError(f"setting must be one of {', '.join(SETTINGS)}, got {setting!r}")
        st["scene"]["setting"] = setting
    if floor_z is not None:
        st["scene"]["floorZ"] = _finite(floor_z, "floor_z")
    if gravity is not None:
        st["scene"]["gravity"] = _vec3(gravity, "gravity")
    fr = _friction(friction)
    if fr:
        st["scene"]["friction"] = fr


def _rot_to_quat(R):
    """Convert a proper 3x3 rotation matrix (det = +1) to unit quaternion [w, x, y, z]."""
    tr = float(R[0, 0] + R[1, 1] + R[2, 2])
    if tr > 0.0:
        s = 2.0 * math.sqrt(tr + 1.0)
        w = 0.25 * s
        x = (R[2, 1] - R[1, 2]) / s
        y = (R[0, 2] - R[2, 0]) / s
        z = (R[1, 0] - R[0, 1]) / s
    elif R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        s = 2.0 * math.sqrt(max(1e-12, 1.0 + R[0, 0] - R[1, 1] - R[2, 2]))
        w = (R[2, 1] - R[1, 2]) / s
        x = 0.25 * s
        y = (R[0, 1] + R[1, 0]) / s
        z = (R[0, 2] + R[2, 0]) / s
    elif R[1, 1] > R[2, 2]:
        s = 2.0 * math.sqrt(max(1e-12, 1.0 + R[1, 1] - R[0, 0] - R[2, 2]))
        w = (R[0, 2] - R[2, 0]) / s
        x = (R[0, 1] + R[1, 0]) / s
        y = 0.25 * s
        z = (R[1, 2] + R[2, 1]) / s
    else:
        s = 2.0 * math.sqrt(max(1e-12, 1.0 + R[2, 2] - R[0, 0] - R[1, 1]))
        w = (R[1, 0] - R[0, 1]) / s
        x = (R[0, 2] + R[2, 0]) / s
        y = (R[1, 2] + R[2, 1]) / s
        z = 0.25 * s
    n = math.sqrt(w * w + x * x + y * y + z * z) or 1.0
    return [round(float(w / n), 6) + 0.0, round(float(x / n), 6) + 0.0, round(float(y / n), 6) + 0.0, round(float(z / n), 6) + 0.0]


def _quat_from_z_axis(axis):
    """Unit quaternion [w, x, y, z] rotating local +Z onto unit vector `axis`."""
    z = np.asarray(axis, dtype=np.float64)
    z = z / max(float(np.linalg.norm(z)), 1e-12)
    ref = np.array([1.0, 0.0, 0.0]) if abs(z[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    x = np.cross(ref, z)
    x /= max(float(np.linalg.norm(x)), 1e-12)
    y = np.cross(z, x)
    R = np.column_stack([x, y, z])
    return _rot_to_quat(R)


def _detect_analytical_primitive(exact, surfs):
    """Detect exact analytical box, cylinder, or sphere collision primitive from OCCT faces + volume."""
    if not exact or not surfs:
        return None
    vol = float(exact.get("volume") or 0.0)
    if vol <= 1e-6:
        return None
    lo, hi = exact["min"], exact["max"]
    dx, dy, dz = hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]
    center = [(lo[0] + hi[0]) * 0.5, (lo[1] + hi[1]) * 0.5, (lo[2] + hi[2]) * 0.5]

    kinds = [s.get("kind") for s in surfs]
    # 1. Exact sphere (single spherical face matching 4/3 pi r^3).
    if all(k == "sphere" for k in kinds):
        r = float(surfs[0]["radius"])
        if abs(vol - (4.0 / 3.0) * math.pi * r**3) / max(vol, 1e-9) < 0.01:
            return {"kind": "sphere", "pos": [round(float(x), 4) for x in surfs[0]["center"]], "radius": round(r, 4)}

    # 2. Exact cylinder (planes + cylindrical faces with one common radius and axis).
    cyls = [s for s in surfs if s.get("kind") == "cylinder"]
    planes = [s for s in surfs if s.get("kind") == "plane"]
    if cyls and len(cyls) + len(planes) == len(surfs) and len(planes) == 2:
        r = float(cyls[0]["radius"])
        ax = np.asarray(cyls[0]["axis"], dtype=np.float64)
        ax /= max(float(np.linalg.norm(ax)), 1e-12)
        if all(abs(float(c["radius"]) - r) < 1e-3 and abs(abs(float(np.dot(c["axis"], ax))) - 1.0) < 1e-3 for c in cyls):
            if all(abs(abs(float(np.dot(p["normal"], ax))) - 1.0) < 1e-3 for p in planes):
                h = vol / max(math.pi * r * r, 1e-9)
                com = exact["center"]
                # Verify bounding box span along axis agrees with cylinder height.
                corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
                # For axis-aligned cylinders check bbox tightly; for tilted check volume ratio vs inertia.
                if h > 1e-3:
                    quat = _quat_from_z_axis(ax)
                    # Sanity check: cylinder volume must fit inside bbox volume.
                    if vol <= dx * dy * dz * 1.02:
                        # For axis-aligned cylinder check bbox matches 2r and h closely.
                        if abs(ax[2]) > 0.999 and abs(dx - 2 * r) < 0.15 and abs(dy - 2 * r) < 0.15 and abs(dz - h) < 0.15:
                            return {"kind": "cylinder", "pos": [round(x, 4) for x in com], "radius": round(r, 4), "halfHeight": round(h * 0.5, 4), "quat": quat}
                        if abs(ax[0]) > 0.999 and abs(dy - 2 * r) < 0.15 and abs(dz - 2 * r) < 0.15 and abs(dx - h) < 0.15:
                            return {"kind": "cylinder", "pos": [round(x, 4) for x in com], "radius": round(r, 4), "halfHeight": round(h * 0.5, 4), "quat": quat}
                        if abs(ax[1]) > 0.999 and abs(dx - 2 * r) < 0.15 and abs(dz - 2 * r) < 0.15 and abs(dy - h) < 0.15:
                            return {"kind": "cylinder", "pos": [round(x, 4) for x in com], "radius": round(r, 4), "halfHeight": round(h * 0.5, 4), "quat": quat}

    # 3. Exact axis-aligned box (6 planar faces filling >= 99.5% of AABB).
    if len(planes) == 6 and len(surfs) == 6:
        bbox_vol = dx * dy * dz
        if bbox_vol > 1e-6 and abs(vol - bbox_vol) / bbox_vol < 0.005:
            return {
                "kind": "box",
                "pos": [round(x, 4) for x in center],
                "size": [round(dx * 0.5, 4), round(dy * 0.5, 4), round(dz * 0.5, 4)],
                "quat": [1.0, 0.0, 0.0, 0.0],
            }

    return None


# What a pin rubs in its hole with: printed or steel in printed, and on balls.
_PIN_FRICTION = 0.25
_BEARING_FRICTION = 0.002


def _round_about(anchor, axis, solids, solid_surfaces):
    """Every round face `solids` have about the line through `anchor` along `axis`: its radius, and whose it is."""
    out = []
    for h in solids:
        for s in solid_surfaces[h]:
            if s["kind"] != "cylinder" or abs(float(np.dot(s["axis"], axis))) < 0.999:
                continue
            # A pin lies in its hole with room round it, and need not be in the middle.
            if float(np.linalg.norm(np.cross(np.subtract(s["at"], anchor), axis))) < 0.5:
                out.append((float(s["radius"]), h))
    return out


def _pin_of(anchor, axis, child, parent, solid_surfaces, solid_names):
    """The pin a hinge between the solids `child` and `parent` turns on, and how it rubs: the smallest round that both have about its axis, as a wheel's arch is round there too. None where they have none."""
    outer = _round_about(anchor, axis, parent, solid_surfaces)
    met = [(min(a, b), h, k) for a, h in _round_about(anchor, axis, child, solid_surfaces) for b, k in outer if abs(a - b) <= 1.0]
    if not met:
        return None
    radius, *pair = min(met)
    return {"radiusMm": round(radius, 4), "friction": _BEARING_FRICTION if any("bearing" in solid_names[h].lower() for h in pair) else _PIN_FRICTION}


def _aggregate_inertia(solid_indices, solid_exacts, densities_g_mm3, override_mass_g=None):
    """
    Aggregate mass (g), COM (mm), and principal-axis inertia (g*mm^2 + unit quat)
    across `solid_indices` using exact OCCT inertia tensors and the parallel-axis theorem.
    """
    total_mass = 0.0
    weighted_com = np.zeros(3, dtype=np.float64)
    valid = []
    for h in solid_indices:
        ex = solid_exacts[h] if h < len(solid_exacts) else None
        if not ex or ex.get("volume", 0.0) <= 1e-9:
            continue
        rho = densities_g_mm3[h]
        m = float(ex["volume"]) * rho
        c = np.asarray(ex["center"], dtype=np.float64)
        inert = ex.get("inertia")
        if not inert:
            # Fallback box inertia from AABB if inertia missing.
            lo, hi = ex["min"], ex["max"]
            lx, ly, lz = max(0.5, hi[0] - lo[0]), max(0.5, hi[1] - lo[1]), max(0.5, hi[2] - lo[2])
            v = float(ex["volume"])
            inert = [v * (ly * ly + lz * lz) / 12.0, v * (lx * lx + lz * lz) / 12.0, v * (lx * lx + ly * ly) / 12.0, 0.0, 0.0, 0.0]
        I_c = np.array(
            [
                [inert[0], inert[3], inert[4]],
                [inert[3], inert[1], inert[5]],
                [inert[4], inert[5], inert[2]],
            ],
            dtype=np.float64,
        ) * rho
        valid.append((m, c, I_c))
        total_mass += m
        weighted_com += m * c

    if total_mass <= 1e-12 or not valid:
        return 1.0, [0.0, 0.0, 0.0], [10.0, 10.0, 10.0], [1.0, 0.0, 0.0, 0.0]

    com = weighted_com / total_mass
    I_tot = np.zeros((3, 3), dtype=np.float64)
    eye3 = np.eye(3, dtype=np.float64)
    for m, c, I_c in valid:
        d = c - com
        I_tot += I_c + m * (float(np.dot(d, d)) * eye3 - np.outer(d, d))

    # Scale proportionally when the user provides a measured mass override.
    scale = (float(override_mass_g) / total_mass) if (override_mass_g is not None and override_mass_g > 0) else 1.0
    final_mass = total_mass * scale
    I_tot = 0.5 * (I_tot + I_tot.T) * scale

    eigvals, eigvecs = np.linalg.eigh(I_tot)
    # Guarantee right-handed rotation matrix (det = +1) and strictly positive principal moments.
    if float(np.linalg.det(eigvecs)) < 0.0:
        eigvecs[:, 2] *= -1.0
    min_i = max(1e-4, float(eigvals.max()) * 1e-4)
    diag = [round(max(min_i, float(v)), 4) for v in eigvals]
    quat = _rot_to_quat(eigvecs)
    return round(final_mass, 4), [round(float(x), 4) for x in com], diag, quat


def _density_for(mat_name, is_printed, infill_pct):
    key = (mat_name or "PLA").strip().upper()
    rho = MATERIAL_DENSITY.get(key, 1.24)
    if is_printed and key in ("PLA", "PETG", "ABS", "ASA", "TPU", "TPU FOR AMS", "PC", "PC-ABS", "PA", "NYLON"):
        # Approximate printed effective density (shell walls + sparse infill) unless overridden by measured mass_g.
        inf = max(0.0, min(100.0, float(infill_pct))) / 100.0
        rho *= 0.30 + 0.70 * inf
    return rho * 1e-3  # g/cm^3 -> g/mm^3


def collect(
    step_solids,
    held,
    bought,
    solid_names,
    solid_boxes,
    solid_exacts,
    solid_surfaces,
    fixed_solids,
    scope,
    say_warning,
    called="",
):
    """
    Resolve build-time physics declarations against final solid indices (`held` order)
    and emit per-solid exact mass/inertia metadata + explicit bodies, joints, props, and trials.
    `called` is what the program calls the whole of what it shows, which tells what place to try it in.
    """
    st = _state()
    py_warnings = []
    _orig_warn = say_warning

    def say_warning(msg):
        if msg not in py_warnings:
            py_warnings.append(msg)
        _orig_warn(msg)

    default_mat = str(scope.get("material", "PLA")) if isinstance(scope.get("material"), str) else "PLA"
    default_infill = float(scope.get("infill", 20)) if isinstance(scope.get("infill"), (int, float)) else 20.0

    # Map leaf object id -> list of held solid indices.
    leaf_to_held = {}
    for h, k in enumerate(held):
        leaf = step_solids[k][1]
        leaf_to_held.setdefault(id(leaf), []).append(h)

    # Always emit per-solid exact mass/inertia + analytical primitive hints so zero-config single solids work immediately.
    solids_meta = []
    densities = []
    for h, k in enumerate(held):
        is_bought = bought[k]
        made_of = next((m for named, m in _NAMED if named.search(solid_names[h])), "DEVICE") if is_bought else default_mat
        rho = _density_for(made_of, not is_bought, default_infill)
        densities.append(rho)
        ex = solid_exacts[h] if h < len(solid_exacts) else None
        surf = solid_surfaces[h] if h < len(solid_surfaces) else None
        prim = _detect_analytical_primitive(ex, surf)
        mass_g, com, diag, quat = _aggregate_inertia([h], solid_exacts, densities)
        inert_world = None
        if ex and ex.get("inertia") and ex.get("volume", 0.0) > 1e-9:
            inert_world = [round(float(x) * rho, 4) for x in ex["inertia"]]
        solids_meta.append(
            {
                "solid": h,
                "name": solid_names[h],
                "bought": bool(is_bought),
                "fixedHint": h in fixed_solids,
                "massG": mass_g,
                "com": com,
                "diagInertiaGmm2": diag,
                "inertiaQuat": quat,
                **({"inertiaWorldGmm2": inert_world} if inert_world is not None else {}),
                # The exact box, not `solid_boxes`' own: that one stands off a sculpted face, and the part would hang over the floor.
                "box": [round(float(x), 4) for x in ((*ex["min"], *ex["max"]) if ex else solid_boxes[h])],
                "primitive": prim,
            }
        )

    declared = bool(st["bodies"] or st["joints"] or st["couplings"] or st["props"] or st["trials"] or st["readouts"] or st["spawnPoses"] or st["scene"])
    if not declared:
        return {"declared": False, **({"called": called} if called else {}), "material": default_mat, "infill": default_infill, "solids": solids_meta}

    # Resolve declared rigid bodies -> solid indices.
    body_by_ref = {}
    resolved_bodies = []
    claimed_solids = set()
    for b in st["bodies"]:
        sids = []
        for lid in b["leafIds"]:
            for h in leaf_to_held.get(lid, ()):
                if h not in sids:
                    sids.append(h)
        if not sids:
            say_warning(f"rigid_body({b['label']!r}) matched no solids in show()")
            continue
        overlap = [h for h in sids if h in claimed_solids]
        if overlap:
            say_warning(f"rigid_body({b['label']!r}) shares solids {overlap} with an earlier rigid_body()")
        claimed_solids.update(sids)

        excl_sids = []
        for lid in b.get("excludeLeafIds") or ():
            for h in leaf_to_held.get(lid, ()):
                if h in sids and h not in excl_sids:
                    excl_sids.append(h)
        excl_labels = [solid_names[h].rsplit("/", 1)[-1] for h in excl_sids]

        # Per-body density if material overridden (all solids — including collision-excluded straps — retain real mass & inertia).
        body_dens = list(densities)
        if b["material"]:
            mat_key = b["material"].strip().upper()
            if mat_key not in MATERIAL_DENSITY:
                say_warning(
                    f"rigid_body({b['label']!r}): unknown material {b['material']!r}; falling back to PLA density (1.24 g/cm^3) — pass mass_g for an exact weight"
                )
            for h in sids:
                body_dens[h] = _density_for(b["material"], not bought[held[h]], default_infill)
        mass_g, com, diag, quat = _aggregate_inertia(sids, solid_exacts, body_dens, override_mass_g=b["massG"])

        active_col_sids = [h for h in sids if h not in excl_sids]
        col_spec = b["collision"]
        if isinstance(col_spec, list):
            col_out = {"mode": "primitives", "primitives": col_spec}
        elif isinstance(col_spec, dict):
            col_out = col_spec
        elif col_spec in ("auto", "convex", "coacd"):
            # If single active collision solid with exact analytical primitive and mode is "auto", attach it directly!
            if col_spec == "auto" and len(active_col_sids) == 1 and solids_meta[active_col_sids[0]]["primitive"] is not None:
                col_out = {"mode": "primitives", "primitives": [solids_meta[active_col_sids[0]]["primitive"]]}
            else:
                col_out = {"mode": col_spec}
        else:
            col_out = {"mode": "auto"}

        rb = {
            "id": b["id"],
            "label": b["label"],
            "solids": sids,
            **({"collisionExcludedSolids": excl_sids, "collisionExcludedLabels": excl_labels} if excl_sids else {}),
            "massG": mass_g,
            "massMeasured": b["massG"] is not None,
            "com": com,
            "diagInertiaGmm2": diag,
            "inertiaQuat": quat,
            "fixed": b["fixed"],
            "friction": b["friction"],
            "collision": col_out,
        }
        resolved_bodies.append(rb)
        body_by_ref[b["id"]] = b["id"]
        if b["target"] is not None:
            body_by_ref[id(b["target"])] = b["id"]
        for lid in b["leafIds"]:
            body_by_ref.setdefault(lid, b["id"])

    # Warn when a declared physics scene leaves visible solids outside any rigid_body() (they won't collide in MuJoCo).
    if resolved_bodies:
        unclaimed = [solid_names[h] for h in range(len(held)) if h not in claimed_solids]
        if unclaimed:
            say_warning(
                f"Visible solids have no rigid_body() and will not collide in physics: {', '.join(unclaimed)}"
            )

    def resolve_ref(ref):
        if ref is None:
            return None
        if isinstance(ref, str):
            return ref
        return body_by_ref.get(id(ref))

    def describe_ref(ref):
        lbl = getattr(ref, "label", None)
        return str(lbl) if lbl else (str(ref) if isinstance(ref, str) else type(ref).__name__)

    def place_of(at):
        """Where a trial's `at` is, and the body that is of: a point as it is, a whole body or prop by its id, and a piece of a body by its middle."""
        if at is None or isinstance(at, str):
            return at, None
        try:
            return _vec3(at, "at"), None
        except (TypeError, ValueError):
            pass
        mine = [h for leaf in leaf_ids_of(at) for h in leaf_to_held.get(leaf, ())]
        of = next((b for b in resolved_bodies if mine and set(mine) < set(b["solids"])), None)
        if of is None:
            return resolve_ref(at), None
        return _aggregate_inertia(mine, solid_exacts, densities)[1], of["id"]

    validation_errors = []

    resolved_joints = []
    for j in st["joints"]:
        cid = resolve_ref(j["child"])
        raw_parent = j["parent"]
        pid = resolve_ref(raw_parent)
        if not cid:
            msg = f"joint({j['label']!r}) child {describe_ref(j['child'])!r} was not registered with rigid_body()"
            validation_errors.append(msg)
            say_warning(msg)
            continue
        if raw_parent is not None and (not pid or (isinstance(pid, str) and pid not in body_by_ref)):
            msg = f"joint({j['label']!r}) parent {describe_ref(raw_parent)!r} was not registered with rigid_body()"
            validation_errors.append(msg)
            say_warning(msg)
            continue
        solids_of = {b["id"]: b["solids"] for b in resolved_bodies}
        pin = _pin_of(j["anchor"], j["axis"], solids_of.get(cid, ()), solids_of.get(pid, ()), solid_surfaces, solid_names) if j["kind"] == "hinge" and j["frictionloss"] is None and pid else None
        resolved_joints.append(
            {
                "id": j["id"],
                "label": j["label"],
                "kind": j["kind"],
                "child": cid,
                "parent": pid,
                "axis": [round(x, 6) for x in j["axis"]],
                "anchor": [round(x, 4) for x in j["anchor"]],
                "range": j["range"],
                "damping": j["damping"],
                "stiffness": j["stiffness"],
                "springref": j["springref"],
                "frictionloss": j["frictionloss"] or 0.0,
                **({"pin": pin} if pin else {}),
                "collideParent": j["collideParent"],
            }
        )

    joint_by_child = {j["child"]: j["id"] for j in resolved_joints}
    joint_ids = {j["id"] for j in resolved_joints}

    def resolve_joint_ref(ref):
        if ref is None:
            return None
        if isinstance(ref, str):
            if ref in joint_ids:
                return ref
            if ref in joint_by_child:
                return joint_by_child[ref]
            for j in resolved_joints:
                if j["label"].lower() == ref.lower():
                    return j["id"]
            return ref
        bid = resolve_ref(ref)
        if bid and bid in joint_by_child:
            return joint_by_child[bid]
        return None

    resolved_couplings = []
    for c in st["couplings"]:
        drv = resolve_joint_ref(c["driver"])
        flw = resolve_joint_ref(c["follower"])
        errs = []
        if not drv or drv not in joint_ids:
            errs.append(f"driver {describe_ref(c['driver'])!r} has no declared joint")
        if not flw or flw not in joint_ids:
            errs.append(f"follower {describe_ref(c['follower'])!r} has no declared joint")
        if drv and flw and drv == flw:
            errs.append("driver and follower cannot be the same joint")
        err_msg = "; ".join(errs) if errs else None
        if err_msg:
            say_warning(f"couple({c['label']!r}): {err_msg}")
        resolved_couplings.append(
            {
                "id": c["id"],
                "label": c["label"],
                "driver": drv or "",
                "follower": flw or "",
                "ratio": round(c["ratio"], 8),
                "offset": round(c["offset"], 6),
                **({"error": err_msg} if err_msg else {}),
            }
        )

    valid_pair_ids = set(body_by_ref.values()) | {p["id"] for p in st["props"]}
    resolved_pairs = []
    for pr in st["pairs"]:
        a = resolve_ref(pr["a"])
        b = resolve_ref(pr["b"])
        if not a or a not in valid_pair_ids or not b or b not in valid_pair_ids:
            msg = f"contact_pair({describe_ref(pr['a'])!r}, {describe_ref(pr['b'])!r}) references an unregistered rigid_body() or prop()"
            validation_errors.append(msg)
            say_warning(msg)
            continue
        resolved_pairs.append({"a": a, "b": b, "friction": pr["friction"], "margin": pr["margin"]})

    resolved_trials = []
    for tr in st["trials"]:
        raw_target = tr["target"]
        res_target = resolve_ref(raw_target)
        target_err = None
        if raw_target is not None and res_target is None:
            desc = describe_ref(raw_target)
            target_err = f"Target {desc!r} was not registered with rigid_body(), joint(), or prop()"
            say_warning(f"trial({tr['name']!r}): {target_err}")
        raw_obs = tr.get("observe")
        res_obs = resolve_ref(raw_obs)
        obs_err = None
        if raw_obs is not None and res_obs is None:
            desc = describe_ref(raw_obs)
            obs_err = f"Observed target {desc!r} was not registered with rigid_body(), joint(), or prop()"
            say_warning(f"trial({tr['name']!r}): {obs_err}")
        mark, mark_of = place_of(tr["at"])
        if mark is None and tr["at"] is not None:
            say_warning(f"trial({tr['name']!r}): at={describe_ref(tr['at'])!r} is in no rigid_body() or prop() that is shown, so the action uses its default point")
        held_at, held_of = place_of(tr["steady"])
        held = held_of or (held_at if isinstance(held_at, str) else None)
        held_err = None
        if tr["steady"] is not None and held is None:
            held_err = f"What is steadied, {describe_ref(tr['steady'])!r}, is in no rigid_body() that is shown"
            say_warning(f"trial({tr['name']!r}): {held_err}")
        resolved_trials.append(
            {
                **tr,
                "steady": held,
                "target": res_target,
                "observe": res_obs,
                "at": mark,
                **({"atOf": mark_of} if mark_of else {}),
                **({"targetError": target_err} if target_err else {}),
                **({"observeError": obs_err} if obs_err else {}),
                **({"steadyError": held_err} if held_err else {}),
            }
        )

    resolved_readouts = []
    known = joint_ids | {j["label"].lower() for j in resolved_joints} | {"surface"}
    for e in [*resolved_bodies, *st["props"]]:
        known |= {e["id"], e["label"].lower()}
    for ro in st["readouts"]:
        of = resolve_ref(ro["of"])
        if of is None or (of not in known and of.lower() not in known):
            say_warning(f"readout({ro['label']!r}): {describe_ref(ro['of'])!r} was not registered with rigid_body(), joint(), or prop(), so it is not shown")
            continue
        resolved_readouts.append({**ro, "of": of})

    resolved_spawns = []
    for sp in st["spawnPoses"]:
        pose_map = {}
        invalid_targets = []
        for item in sp["items"]:
            bid = resolve_ref(item["ref"])
            if not bid:
                desc = describe_ref(item["ref"])
                invalid_targets.append(f"{desc} (unregistered)")
                say_warning(f"spawn_pose({sp['name']!r}) target {desc!r} was not registered with rigid_body()")
                continue
            pose_map[bid] = {"offsetMm": item["offsetMm"], "rotDeg": item["rotDeg"]}
        if pose_map or invalid_targets:
            resolved_spawns.append(
                {
                    "id": sp["id"],
                    "name": sp["name"],
                    "default": sp["default"],
                    "poses": pose_map,
                    **({"invalidTargets": invalid_targets} if invalid_targets else {}),
                }
            )

    return {
        "declared": True,
        **({"called": called} if called else {}),
        "material": default_mat,
        "infill": default_infill,
        "scene": st["scene"],
        "solids": solids_meta,
        "bodies": resolved_bodies,
        "joints": resolved_joints,
        **({"couplings": resolved_couplings} if resolved_couplings else {}),
        "pairs": resolved_pairs,
        "props": st["props"],
        "trials": resolved_trials,
        **({"readouts": resolved_readouts} if resolved_readouts else {}),
        **({"spawnPoses": resolved_spawns} if resolved_spawns else {}),
        **({"warnings": py_warnings} if py_warnings else {}),
        **({"validationErrors": validation_errors} if validation_errors else {}),
    }
