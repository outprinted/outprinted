# Checked helpers for designed print supports and material-aware print rules,
# indexed by library_docs and exposed as runner builtins so parts can build
# breakaway fins, pillars, one-layer hole skins, and pause blanks with
# layer-height- and material-derived clearances.
import math
import re

# Per-material printing thresholds: max unsupported overhang angle from horizontal
# (degrees; steeper than this from vertical needs support), max bridge span (mm),
# max cantilevered shelf (mm), breakaway Z gap in layers, breakaway XY clearance (mm),
# and tine/contact thickness (mm).
MATERIAL_RULES = {
    "PLA": {
        "overhang_deg": 31.0,
        "bridge_mm": 12.0,
        "cantilever_mm": 3.0,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.4,
        "fin_clear_mm": 0.7,
        "tine_width_mm": 0.5,
        "notes": "Stiff, cools fast; bridges up to ~12 mm and overhangs down to ~31 deg from horizontal. Standard 1-layer Z air gap snaps cleanly.",
    },
    "PETG": {
        "overhang_deg": 35.0,
        "bridge_mm": 8.0,
        "cantilever_mm": 2.5,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.5,
        "fin_clear_mm": 0.8,
        "tine_width_mm": 0.5,
        "notes": "Strong layer adhesion and stringier than PLA; use wider XY clearance (0.5 mm) or dissimilar PLA support_material so breakaway supports do not weld.",
    },
    "ABS": {
        "overhang_deg": 35.0,
        "bridge_mm": 8.0,
        "cantilever_mm": 2.5,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.45,
        "fin_clear_mm": 0.75,
        "tine_width_mm": 0.5,
        "notes": "Prone to warping on wide bases; favor chamfers and brims, moderate bridges (~8 mm), and 0.45 mm XY support gaps.",
    },
    "ASA": {
        "overhang_deg": 35.0,
        "bridge_mm": 8.0,
        "cantilever_mm": 2.5,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.45,
        "fin_clear_mm": 0.75,
        "tine_width_mm": 0.5,
        "notes": "Similar to ABS with UV stability; use chamfers, brims on large footprints, and 0.45 mm XY support gaps.",
    },
    "TPU": {
        "overhang_deg": 45.0,
        "bridge_mm": 4.0,
        "cantilever_mm": 1.5,
        "z_gap_layers": 2,
        "xy_gap_mm": 0.7,
        "fin_clear_mm": 0.9,
        "tine_width_mm": 0.6,
        "notes": "Flexible filament (e.g. TPU 95A) sags on overhangs below 45 deg and welds tightly to standard slicer supports; prefer self-supporting 45 deg chamfers, 2-layer Z air gaps, or rigid pause blanks / dissimilar PLA support_material.",
    },
    "PA": {
        "overhang_deg": 38.0,
        "bridge_mm": 6.0,
        "cantilever_mm": 2.0,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.5,
        "fin_clear_mm": 0.8,
        "tine_width_mm": 0.5,
        "notes": "Nylon warps and absorbs moisture; keep bridges under 6 mm and give breakaway supports 0.5 mm XY gap.",
    },
    "PC": {
        "overhang_deg": 38.0,
        "bridge_mm": 6.0,
        "cantilever_mm": 2.0,
        "z_gap_layers": 1,
        "xy_gap_mm": 0.5,
        "fin_clear_mm": 0.8,
        "tine_width_mm": 0.5,
        "notes": "High print temperature and warp tendency; favor chamfers over flat overhangs and 0.5 mm XY breakaway gaps.",
    },
}


def material_rules(material="PLA"):
    """Return printability and designed-support rules for a filament material ('PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC')."""
    # By its family, its first word, as the engine reads it (printability.cpp unheld_in): PETG-CF prints as PETG does.
    key = re.match(r"[^A-Z0-9]*([A-Z0-9]*)", str(material or "PLA").upper())[1]
    if key.startswith("TPU"):
        key = "TPU"
    elif key.startswith("PA"):
        key = "PA"
    return dict(MATERIAL_RULES.get(key, MATERIAL_RULES["PLA"]))


def _mark_support(shape, label, *, kind=True, material=None):
    shape.label = label
    shape.support = kind
    if material:
        shape.print_material = material
    return shape


def breakaway_fin(
    height,
    *,
    length=12.0,
    thickness=1.0,
    pad_height=1.0,
    pad_width=4.0,
    clearance=None,
    tine_height=None,
    tine_width=None,
    tine_spacing=8.0,
    layer_height=0.2,
    material="PLA",
    support_material=None,
    label="breakaway_fin",
):
    """Build a removable breakaway stabilizer fin standing on a bed pad with thin breakaway tines toward +X (contact plane at X=0).

    The fin blade stands on the bed (Z=0..height) behind a tilted or tall piece, offset by `clearance`
    in -X, joined to the part at X=0 by single-layer breakaway tines (`tine_height` tall, `tine_width` wide).
    Marked `support = True`: it prints with the piece it stands by, and counts in none of the part's figures.
    """
    import build123d as bd

    rules = material_rules(material)
    gap = float(clearance if clearance is not None else rules["fin_clear_mm"])
    th = float(tine_height if tine_height is not None else max(float(layer_height), 0.2))
    tw = float(tine_width if tine_width is not None else rules["tine_width_mm"])
    h = float(height)
    l = float(length)
    t = float(thickness)
    if h <= 0 or l <= 0 or t <= 0 or gap <= 0:
        raise ValueError("breakaway_fin: height, length, thickness, and clearance must be > 0")

    blade = bd.Pos(-(gap + t / 2), 0, h / 2) * bd.Box(t, l, h)
    pad = bd.Pos(-(gap + t / 2), 0, float(pad_height) / 2) * bd.Box(max(t, float(pad_width)), l + 2.0, float(pad_height))
    solids = [blade, pad]
    n_tines = max(1, int(math.floor((h - float(pad_height)) / max(float(tine_spacing), th * 2))))
    for i in range(n_tines):
        tz = float(pad_height) + (i + 1) * (h - float(pad_height)) / (n_tines + 1)
        tine = bd.Pos(-(gap / 2), 0, tz) * bd.Box(gap + t * 0.4, tw, th)
        solids.append(tine)
    fin = solids[0]
    for s in solids[1:]:
        fin = fin + s
    return _mark_support(fin, label, kind=True, material=support_material)


def support_pillar(
    height,
    *,
    diameter=4.0,
    layer_height=0.2,
    material="PLA",
    z_gap=None,
    base_pad=2.0,
    support_material=None,
    label="support_pillar",
):
    """Build a removable cylindrical support pillar from Z=0 up to `height - z_gap` with a widened bed pad.

    Leaves a material-aware air gap (`z_gap`, defaulting to `z_gap_layers * layer_height`, or 0 when
    dissimilar `support_material` is used) below the supported overhang. Marked `support = True`: it prints with
    the piece it stands by, and counts in none of the part's figures.
    """
    import build123d as bd

    rules = material_rules(material)
    gap = float(z_gap) if z_gap is not None else (0.0 if support_material and support_material != material else rules["z_gap_layers"] * float(layer_height))
    top_z = float(height) - gap
    if top_z <= float(layer_height):
        raise ValueError("support_pillar: height must exceed the support air gap + one layer")
    r = float(diameter) / 2.0
    shaft = bd.Pos(0, 0, top_z / 2.0) * bd.Cylinder(r, top_z)
    pad_h = min(1.0, top_z * 0.5)
    pad = bd.Pos(0, 0, pad_h / 2.0) * bd.Cylinder(r + float(base_pad) / 2.0, pad_h)
    return _mark_support(shaft + pad, label, kind=True, material=support_material)


def hole_skin(diameter, *, layer_height=0.2, z=0.0, label="hole_skin"):
    """Build a one-layer sacrificial bridge membrane across a counterbored screw hole so the upper perimeter prints cleanly without slicer supports.

    Place at the counterbore step Z; drill or poke out the thin single-layer disk after printing. Marked `support = True`.
    """
    import build123d as bd

    h = max(0.08, float(layer_height))
    d = float(diameter)
    if d <= 0:
        raise ValueError("hole_skin: diameter must be > 0")
    disk = bd.Pos(0, 0, float(z) + h / 2.0) * bd.Cylinder(d / 2.0, h)
    return _mark_support(disk, label, kind=True)


def pause_blank(shape, *, z_top=None, label="pause_blank"):
    """Mark a removable blank/plug inserted at a print pause so the overhang above it prints directly on the blank without slicer supports.

    The print pauses just before the layer that covers the blank: at `z_top`, a height as the part is laid out to print,
    or else at the blank's own top. What prints over the blank needs no other support, and the blank itself prints apart.
    Marked `support = 'blank'`: it counts in none of the part's figures.
    """
    if z_top is not None:
        shape.pause_z = float(z_top)
    return _mark_support(shape, label, kind="blank")
