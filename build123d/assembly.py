# Checked built-in assembly helpers: one-call bought hardware, cached fasteners and
# heat-set inserts, cached swept wires and ribbons with bend-radius checks,
# rigid-body spin poses, and `@cached_part`, a program's own word that a piece may be kept (kept.py).
import copy
import inspect
import math
import os
import types
import warnings


_METRIC_PITCH = {
    "M1.6": "M1.6-0.35",
    "M2": "M2-0.4",
    "M2.5": "M2.5-0.45",
    "M3": "M3-0.5",
    "M3.5": "M3.5-0.6",
    "M4": "M4-0.7",
    "M5": "M5-0.8",
    "M6": "M6-1",
    "M8": "M8-1.25",
    "M10": "M10-1.5",
    "M12": "M12-1.75",
}

# ISO 273 metric clearance hole diameters (mm) for close, normal, and loose fits.
_CLEARANCE_HOLES = {
    "M1.6": {"close": 1.7, "normal": 1.8, "loose": 2.0},
    "M2": {"close": 2.2, "normal": 2.4, "loose": 2.6},
    "M2.5": {"close": 2.7, "normal": 2.9, "loose": 3.1},
    "M3": {"close": 3.2, "normal": 3.4, "loose": 3.6},
    "M4": {"close": 4.3, "normal": 4.5, "loose": 4.8},
    "M5": {"close": 5.3, "normal": 5.5, "loose": 5.8},
    "M6": {"close": 6.4, "normal": 6.6, "loose": 7.0},
    "M8": {"close": 8.4, "normal": 9.0, "loose": 10.0},
    "M10": {"close": 10.5, "normal": 11.0, "loose": 12.0},
    "M12": {"close": 13.0, "normal": 13.5, "loose": 14.5},
}

# Recommended CNCKitchen brass heat-set insert hole (diameter_mm, min_depth_mm) and default length spec.
_INSERT_SPECS = {
    "M1.6": {"default": "M1.6-0.35-2.5", "hole": (2.5, 3.0)},
    "M2": {"default": "M2-0.4-3", "hole": (3.2, 4.0)},
    "M2.5": {"default": "M2.5-0.45-4", "hole": (4.0, 5.0)},
    "M3": {"default": "M3-0.5-5.7", "short": "M3-0.5-3", "medium": "M3-0.5-4", "hole": (4.0, 6.5)},
    "M4": {"default": "M4-0.7-8.1", "short": "M4-0.7-4", "hole": (5.6, 9.0)},
    "M5": {"default": "M5-0.8-9.5", "short": "M5-0.8-5.8", "hole": (6.4, 10.5)},
    "M6": {"default": "M6-1-12.7", "hole": (8.0, 14.0)},
}


def _opcache():
    import sys

    mod = sys.modules.get("_cad_runner.opcache")
    if mod is not None:
        return mod
    import opcache

    return opcache


def _color_of(given):
    import build123d as bd

    if given is None or isinstance(given, bd.Color):
        return given
    if isinstance(given, (list, tuple)) and all(isinstance(v, int) for v in given[:3]):
        given = tuple(v / 255 for v in given[:3]) + tuple(v if v <= 1 else v / 255 for v in given[3:4])
    return bd.Color(given)


def _base_size(size):
    s = str(size).strip().upper()
    return s.split("-", 1)[0]


def _thread_size(size):
    s = str(size).strip()
    if "-" in s:
        return s
    return _METRIC_PITCH.get(s.upper(), s)


def _as_location(loc):
    import build123d as bd

    if loc is None:
        return None
    if isinstance(loc, bd.Location):
        return loc
    if isinstance(loc, bd.Vector):
        return bd.Pos(loc)
    if isinstance(loc, (tuple, list)) and len(loc) == 3 and all(isinstance(x, (int, float)) for x in loc):
        return bd.Pos(float(loc[0]), float(loc[1]), float(loc[2]))
    raise TypeError(f"expected a Location, Pos, Vector, or (x, y, z) tuple, got {type(loc).__name__}")


def _is_single_loc(loc):
    import build123d as bd

    if isinstance(loc, (bd.Location, bd.Vector)):
        return True
    return isinstance(loc, (tuple, list)) and len(loc) == 3 and all(isinstance(x, (int, float)) for x in loc)


def _fresh_copy(shape):
    import build123d as bd

    raw = getattr(shape, "wrapped", None)
    if raw is None or raw.IsNull():
        return copy.copy(shape)
    if getattr(shape, "children", ()):
        out = bd.Compound(children=[_fresh_copy(c) for c in shape.children])
        out.location = shape.location
    else:
        out = bd.Shape.cast(raw.Located(raw.Location()))
    for attr in ("label", "color", *_opcache().MARKS):
        val = getattr(shape, attr, None)
        if val is not None and (attr != "label" or val):
            setattr(out, attr, val)
    # Preserve original Python identity so downstream references like rigid_body(..., exclude_collision=child)
    # still resolve after hardware(Compound([..., child])) creates a fresh copy.
    out._copied_from_id = getattr(shape, "_copied_from_id", id(shape))
    return out


def _place_many(template, loc, apply_marks):
    import build123d as bd

    if loc is None:
        return apply_marks(_fresh_copy(template))
    if _is_single_loc(loc):
        placed = _as_location(loc) * _fresh_copy(template)
        return apply_marks(placed)
    locs = [_as_location(item) for item in loc]
    if not locs:
        raise ValueError("loc list must contain at least one location")
    items = [apply_marks(l * _fresh_copy(template)) for l in locs]
    if len(items) == 1:
        return items[0]
    grp = bd.Compound(children=items)
    return apply_marks(grp)


def hardware(
    shape,
    label,
    *,
    after=True,
    url=None,
    have=False,
    price=None,
    pack=None,
    specs=None,
    listings=None,
    color=None,
    finish=None,
    press_fit=False,
    fixed=False,
    gives_way=False,
    one_piece=False,
):
    """Mark a bought hardware part or assembly in one call, setting `.bought`, `.label`, and optional appearance/BOM metadata.

    `after=True` (default) marks `bought = "after"` (fitted after printing, no pause);
    pass `after=False` for enclosed hardware inserted during a print pause (`bought = True`).
    `pack` sets units per purchased pack (when > 1, `price` is the pack price).
    `specs` attaches required CAD specs (dict of key -> scalar) checked against `listings`
    (list of dicts with `url`, optional `id`, `market`, `price`, `pack`, `title`, `specs`, `note`).
    Returns a fresh wrapper so reusing one template shape across placements never aliases attributes.

    Example:
        motor = hardware(build_motor(), "2207 Motor", color="#3a3d45", finish="metal", price=16.5)
    """
    out = _fresh_copy(shape)
    out.label = str(label)
    out.bought = "after" if after else True
    if color is not None:
        out.color = _color_of(color)
    if finish is not None:
        out.finish = str(finish)
    if url is not None:
        out.url = str(url)
    if have:
        out.have = True
    if price is not None:
        out.price = float(price)
    if pack is not None:
        out.pack = int(pack)
    if specs is not None:
        out.specs = dict(specs)
    if listings is not None:
        out.listings = list(listings)
    if press_fit:
        out.press_fit = True
    if fixed:
        out.fixed = True
    if gives_way:
        out.gives_way = True
    if one_piece:
        out.one_piece = True
    return out


def clearance_hole(size, fit="normal"):
    """Return the ISO 273 metric clearance hole diameter in mm for `size` (e.g. 'M3' or 'M3-0.5').

    `fit` is `'close'`, `'normal'` (default), or `'loose'`.
    Example: `d = clearance_hole("M3")` -> `3.4`.
    """
    base = _base_size(size)
    table = _CLEARANCE_HOLES.get(base)
    if table is None:
        raise ValueError(f"unsupported metric size {size!r}; known sizes: {', '.join(_CLEARANCE_HOLES)}")
    key = str(fit).strip().lower()
    if key not in table:
        raise ValueError(f"fit must be 'close', 'normal', or 'loose', got {fit!r}")
    return table[key]


def _insert_spec(size, variant):
    """The `HeatSetNut` size of the CNCKitchen insert of `size` and `variant`, and the hole it takes `(diameter_mm, min_depth_mm)`."""
    base = _base_size(size)
    spec = _INSERT_SPECS.get(base)
    if spec is None:
        raise ValueError(f"unsupported heat-set insert size {size!r}; known sizes: {', '.join(_INSERT_SPECS)}")
    lengths = {"standard": spec["default"], **{k: v for k, v in spec.items() if k not in ("default", "hole")}}
    key = str(variant).strip().lower()
    if key not in lengths:
        names = [name.title() for name in lengths]
        come_in = f"{', '.join(names[:-1])} or {names[-1]}" if len(names) > 1 else f"{names[0]} only"
        raise ValueError(f"{base} heat-set inserts come in {come_in}, not {variant!r}")
    dia, depth = spec["hole"]
    if key != "standard":
        depth = round(float(lengths[key].split("-")[-1]) + 0.8, 2)
    return lengths[key], (dia, depth)


def insert_hole(size, variant="Standard"):
    """Return `(hole_diameter_mm, min_depth_mm)` for a standard CNCKitchen heat-set insert of `size` (e.g. 'M3').

    `variant`: `'Standard'` (default), `'Short'` (M3, M4, M5) or `'Medium'` (M3).
    Example: `dia, depth = insert_hole("M3")` -> `(4.0, 6.5)`.
    """
    return _insert_spec(size, variant)[1]


def fastener(
    kind,
    size,
    length=None,
    loc=None,
    *,
    after=True,
    url=None,
    have=False,
    price=None,
    pack=None,
    specs=None,
    listings=None,
    label=None,
    color="#8c929c",
    finish="metal",
    simple=True,
    standard=None,
):
    """Build a cached `bd_warehouse` fastener marked as bought hardware, placed at `loc` (single Location/Pos or list).

    `kind`: `'shcs'` (socket head cap screw), `'bhcs'` (button head), `'fhcs'` (countersunk),
    `'hex_bolt'`, `'set_screw'`, `'hex_nut'`, `'flange_nut'`, or `'washer'`.
    `size`: short metric (`'M3'`) or full thread size (`'M3-0.5'`).
    `length`: screw length in mm (required for screws, omitted for nuts/washers).
    Optional BOM metadata: `url`, `price`, `pack` (units per pack; `price` is pack price when > 1),
    `specs` (merged over auto thread/length specs), and `listings` (store offers to compare).

    Example:
        screws = fastener("shcs", "M3", 8, [Pos(10, 10, 0), Pos(-10, 10, 0)], price=6.99, pack=25)
    """
    import bd_warehouse.fastener as bdf
    from build123d import Mode

    k = str(kind).strip().lower()
    screw_kinds = {
        "shcs": (bdf.SocketHeadCapScrew, "iso4762", "SHCS"),
        "socket_head": (bdf.SocketHeadCapScrew, "iso4762", "SHCS"),
        "bhcs": (bdf.ButtonHeadScrew, "iso7380_1", "BHCS"),
        "button_head": (bdf.ButtonHeadScrew, "iso7380_1", "BHCS"),
        "fhcs": (bdf.CounterSunkScrew, "iso10642", "FHCS"),
        "countersunk": (bdf.CounterSunkScrew, "iso10642", "FHCS"),
        "hex_bolt": (bdf.HexHeadScrew, "iso4014", "Hex Bolt"),
        "hex_head": (bdf.HexHeadScrew, "iso4014", "Hex Bolt"),
        "set_screw": (bdf.SetScrew, "iso4026", "Set Screw"),
    }
    nut_kinds = {
        "hex_nut": (bdf.HexNut, "iso4032", "Hex Nut"),
        "nut": (bdf.HexNut, "iso4032", "Hex Nut"),
        "flange_nut": (bdf.HexNutWithFlange, "din1665", "Flange Nut"),
    }
    washer_kinds = {
        "washer": (bdf.PlainWasher, "iso7089", "Washer"),
    }

    if k in screw_kinds:
        if length is None:
            raise ValueError(f"fastener({kind!r}, {size!r}) requires length in mm")
        cls, default_std, short_name = screw_kinds[k]
        std = standard or default_std
        tsize = _thread_size(size)
        obj = cls(size=tsize, length=float(length), fastener_type=std, simple=simple, mode=Mode.PRIVATE)
        len_str = f"{int(length)}" if float(length).is_integer() else f"{float(length):g}"
        auto_label = label or f"{_base_size(size)}x{len_str} {short_name}"
    elif k in nut_kinds:
        cls, default_std, short_name = nut_kinds[k]
        std = standard or default_std
        tsize = _thread_size(size)
        obj = cls(size=tsize, fastener_type=std, simple=simple, mode=Mode.PRIVATE)
        auto_label = label or f"{_base_size(size)} {short_name}"
    elif k in washer_kinds:
        cls, default_std, short_name = washer_kinds[k]
        std = standard or default_std
        wsize = _base_size(size)
        obj = cls(size=wsize, fastener_type=std, mode=Mode.PRIVATE)
        auto_label = label or f"{wsize} {short_name}"
    else:
        valid = ", ".join(sorted({*screw_kinds, *nut_kinds, *washer_kinds}))
        raise ValueError(f"unknown fastener kind {kind!r}; expected one of {valid}")

    auto_specs = {"thread": _thread_size(size) if k not in washer_kinds else _base_size(size), "kind": short_name, "standard": std}
    if k in screw_kinds and length is not None:
        auto_specs["length_mm"] = int(length) if float(length).is_integer() else round(float(length), 2)
    merged_specs = {**auto_specs, **(dict(specs) if specs else {})}

    def mark(item):
        item.label = auto_label
        item.bought = "after" if after else True
        item.specs = dict(merged_specs)
        if color is not None:
            item.color = _color_of(color)
        if finish is not None:
            item.finish = str(finish)
        if url is not None:
            item.url = str(url)
        if have:
            item.have = True
        if price is not None:
            item.price = float(price)
        if pack is not None:
            item.pack = int(pack)
        if listings is not None:
            item.listings = list(listings)
        return item

    return _place_many(obj, loc, mark)


def heat_set_insert(
    size="M3",
    loc=None,
    *,
    variant="Standard",
    after=True,
    press_fit=True,
    url=None,
    have=False,
    price=None,
    pack=None,
    specs=None,
    listings=None,
    label=None,
    color="#c89d4c",
    finish="metal",
    standard="CNCKitchen",
):
    """Build a cached brass heat-set insert marked `bought = 'after'` and `press_fit = True`, placed at `loc` (single or list).

    `size`: `'M2'`, `'M2.5'`, `'M3'` (default), `'M4'`, `'M5'`, `'M6'`, or an explicit `HeatSetNut` size like `'M3-0.5-5.7'`.
    `variant`: `'Standard'` (default), `'Short'` (M3, M4, M5) or `'Medium'` (M3).
    Optional BOM metadata: `url`, `price`, `pack`, `specs`, and `listings`.

    Example:
        inserts = heat_set_insert("M3", [Pos(15, 15, 0), Pos(-15, 15, 0)])
    """
    import bd_warehouse.fastener as bdf
    from build123d import Mode

    raw_size = str(size).strip()
    spec_size = raw_size if raw_size.count("-") >= 2 else _insert_spec(raw_size, variant)[0]

    obj = bdf.HeatSetNut(size=spec_size, fastener_type=standard, simple=True, mode=Mode.PRIVATE)
    auto_label = label or f"{_base_size(size)} Heat-Set Insert"
    insert_thread = raw_size.rsplit("-", 1)[0] if raw_size.count("-") >= 2 else _thread_size(raw_size)
    merged_specs = {"thread": insert_thread, "kind": "heat-set insert", "standard": standard, **(dict(specs) if specs else {})}

    def mark(item):
        item.label = auto_label
        item.bought = "after" if after else True
        item.specs = dict(merged_specs)
        if press_fit:
            item.press_fit = True
        if color is not None:
            item.color = _color_of(color)
        if finish is not None:
            item.finish = str(finish)
        if url is not None:
            item.url = str(url)
        if have:
            item.have = True
        if price is not None:
            item.price = float(price)
        if pack is not None:
            item.pack = int(pack)
        if listings is not None:
            item.listings = list(listings)
        return item

    return _place_many(obj, loc, mark)


def _norm_points(points):
    pts = []
    for p in points:
        if hasattr(p, "X") and hasattr(p, "Y") and hasattr(p, "Z"):
            pts.append((float(p.X), float(p.Y), float(p.Z)))
        else:
            pts.append((float(p[0]), float(p[1]), float(p[2])))
    if len(pts) < 2:
        raise ValueError("wire path requires at least 2 points")
    return pts


def _norm_tangents(tangents):
    if tangents is None:
        return None
    out = []
    for t in tangents:
        if hasattr(t, "X") and hasattr(t, "Y") and hasattr(t, "Z"):
            out.append((float(t.X), float(t.Y), float(t.Z)))
        else:
            out.append((float(t[0]), float(t[1]), float(t[2])))
    return tuple(out)


def _make_spline_edge(pts, tangents=None):
    import build123d as bd

    vecs = [bd.Vector(*p) for p in pts]
    if len(vecs) == 2 and tangents is None:
        return bd.Edge.make_line(vecs[0], vecs[1])
    if tangents is not None:
        tvecs = [bd.Vector(*t).normalized() for t in tangents]
        return bd.Edge.make_spline(vecs, tangents=tvecs, scale=False)
    return bd.Edge.make_spline(vecs)


def _check_bend_radius(edge, od, min_bend_ratio, label):
    if not min_bend_ratio or min_bend_ratio <= 0:
        return
    min_r = float(od) * float(min_bend_ratio)
    length = edge.length
    if length <= 1e-6:
        return
    samples = max(12, min(48, int(length / max(od, 0.5)) * 2))
    worst = float("inf")
    prev_p = edge.position_at(0.0)
    prev_t = edge.tangent_at(0.0)
    for i in range(1, samples + 1):
        u = i / samples
        p = edge.position_at(u)
        t = edge.tangent_at(u)
        ds = (p - prev_p).length
        dtheta = math.acos(max(-1.0, min(1.0, prev_t.dot(t))))
        if dtheta > 1e-4 and ds > 1e-4:
            r = ds / dtheta
            if r < worst:
                worst = r
        prev_p, prev_t = p, t
    if worst < min_r:
        warnings.warn(
            f"wire {label!r} bends to radius ~{worst:.2f} mm, tighter than {min_bend_ratio:g}x OD ({min_r:.2f} mm) — relax waypoints or increase bend clearance",
            UserWarning,
            stacklevel=3,
        )


def cable_length(points, tangents=None):
    """Return the exact arc length (mm) of a 3D spline cable/wire path through `points` (with optional start/end `tangents`)."""
    pts = _norm_points(points)
    tans = _norm_tangents(tangents)
    return round(float(_make_spline_edge(pts, tans).length), 3)


def cable(
    points,
    od,
    *,
    color="#202020",
    label="cable",
    finish="rubber",
    tangents=None,
    min_bend_ratio=2.0,
    after=True,
    url=None,
    have=False,
    price=None,
):
    """Sweep a cached round wire/cable solid along 3D `points` (od in mm), warn if bent tighter than `min_bend_ratio * od`, and mark as bought hardware that gives way as the part moves.

    The BRep sweep is cached by path and diameter so unrelated slider turns reuse it in < 1 ms.
    Example:
        lead = cable([(0, 0, 0), (15, 0, 5), (30, 10, 5)], 1.8, color="#d32f2f", label="ESC +V")
    """
    import build123d as bd

    pts = _norm_points(points)
    tans = _norm_tangents(tangents)
    od_f = float(od)
    if od_f <= 0:
        raise ValueError(f"cable od must be positive, got {od!r}")
    opc = _opcache()
    wkey = opc.make_op_key("cad_wire", tuple(round(c, 5) for p in pts for c in p), round(od_f, 5), None if tans is None else tuple(round(c, 5) for t in tans for c in t))

    def made():
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire
        from OCP.BRepOffsetAPI import BRepOffsetAPI_MakePipeShell
        from OCP.Geom import Geom_Circle
        from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

        edge = _make_spline_edge(pts, tans)
        _check_bend_radius(edge, od_f, min_bend_ratio, label)
        # Where the edge starts and not its curve, as two points make a line whose curve has no end.
        start, along = edge.position_at(0.0), edge.tangent_at(0.0)
        circle = BRepBuilderAPI_MakeWire(BRepBuilderAPI_MakeEdge(Geom_Circle(gp_Ax2(gp_Pnt(*start), gp_Dir(*along)), od_f / 2.0)).Edge()).Wire()
        # Discrete trihedron avoids Frenet frame flips and surface bulges along straight waypoint spans.
        pipe = BRepOffsetAPI_MakePipeShell(BRepBuilderAPI_MakeWire(edge.wrapped).Wire())
        pipe.SetDiscreteMode()
        pipe.Add(circle)
        pipe.Build()
        pipe.MakeSolid()
        return bd.Solid(pipe.Shape())

    solid = opc.kept(wkey, made, lambda raw: bd.Shape.cast(raw.Located(raw.Location())))
    return hardware(solid, label, after=after, url=url, have=have, price=price, color=color, finish=finish, gives_way=True)


def ribbon(
    points,
    ods,
    colors,
    labels,
    pitch,
    across,
    *,
    tangents=None,
    finish="rubber",
    after=True,
    label="harness",
    min_bend_ratio=2.0,
    url=None,
    have=False,
    price=None,
):
    """Sweep a parallel multi-conductor wire bundle offset along `across` by `pitch` mm, returning a labeled bought Compound.

    `url`, `have` and `price` are the whole bundle's, which the BOM lists once, by `label`.
    `ods`, `colors`, and `labels` are parallel sequences (one per conductor; `ods` may also be a single float).
    Example:
        bus = ribbon(pts, 1.1, ["#d32f2f", "#202020", "#facc15"], ["5V", "GND", "TX"], 1.3, (0, 1, 0))
    """
    import build123d as bd

    pts = _norm_points(points)
    colors_list = list(colors)
    labels_list = list(labels)
    n = len(colors_list)
    if n == 0 or len(labels_list) != n:
        raise ValueError("ribbon requires non-empty colors and labels of equal length")
    if isinstance(ods, (int, float)):
        ods_list = [float(ods)] * n
    else:
        ods_list = [float(x) for x in ods]
        if len(ods_list) != n:
            raise ValueError("ribbon ods must be a single diameter or match the length of colors/labels")
    tans = _norm_tangents(tangents)
    route = _make_spline_edge(pts, tans)
    ax = bd.Vector(*across).normalized()
    frames = []
    for idx, p in enumerate(pts):
        vp = bd.Vector(*p)
        u = 0.0 if idx == 0 else 1.0 if idx == len(pts) - 1 else route.param_at_point(vp)
        tang = route.tangent_at(u)
        ortho = ax - tang * ax.dot(tang)
        frames.append((vp, ortho.normalized() if ortho.length > 1e-6 else ax))
    center_offset = (n - 1) / 2.0
    wires = []
    for i in range(n):
        off = (i - center_offset) * float(pitch)
        shifted = [(p.X + a.X * off, p.Y + a.Y * off, p.Z + a.Z * off) for p, a in frames]
        wires.append(
            cable(
                shifted,
                ods_list[i],
                color=colors_list[i],
                label=labels_list[i],
                finish=finish,
                tangents=tans,
                min_bend_ratio=min_bend_ratio,
                after=after,
            )
        )
    # The bundle is what is bought, not each of its wires.
    return hardware(bd.Compound(children=wires), label, after=after, url=url, have=have, price=price, gives_way=True)


def spin_about(targets, origin, axis, angle):
    """Rotate one or more parts (or `(part, rest_location)` pairs) by `angle` degrees about `(origin, axis)`.

    Designed for concise `def spin(angle): # [0:360]` motion functions without boilerplate transform composition.
    Example:
        def spin_props(angle):  # [0:360]
            spin_about([prop_fl, bell_fl], (arm_x, arm_y, z), (0, 0, 1), angle)
    """
    import build123d as bd

    ox, oy, oz = (origin.X, origin.Y, origin.Z) if hasattr(origin, "X") else (float(origin[0]), float(origin[1]), float(origin[2]))
    ax = bd.Vector(*axis) if not isinstance(axis, bd.Vector) else axis
    delta = bd.Pos(ox, oy, oz) * bd.Location(bd.Rotation(bd.Axis((0, 0, 0), ax), float(angle))) * bd.Pos(-ox, -oy, -oz)
    if hasattr(targets, "location"):
        items = [targets]
    elif isinstance(targets, tuple) and len(targets) == 2 and hasattr(targets[0], "location"):
        items = [targets]
    else:
        items = list(targets)
    for item in items:
        if isinstance(item, tuple) and len(item) == 2 and hasattr(item[0], "location"):
            part_obj, rest_loc = item
        else:
            part_obj, rest_loc = item, item.location
        part_obj.location = delta * rest_loc


def cached_part(fn):
    """Decorator caching a pure part/subassembly builder across slider turns and rebuilds.

    The runner keeps what a program's functions make of itself, where making it changes and says
    nothing else; this is for one that echoes or sets something as it builds, and need not again.
    Preserves the full build123d tree (labels, colors, `.bought`, `.finish`, `.press_fit`, etc.)
    in the runner's on-disk operation cache keyed by its arguments, its source and the values it
    reads where it is defined, the functions it calls there followed, and the project's other
    files. Unrelated parameter edits reload cached hardware or subassemblies in milliseconds.

    Example:
        @cached_part
        def motor_2207():
            ...
            return hardware(Compound(children=[stator, bell]), "2207 Motor")
    """
    from _cad_runner import kept

    return kept.keeping(fn, sworn=True)
