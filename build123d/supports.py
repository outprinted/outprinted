# Checked helpers for designed print supports and material-aware print rules,
# indexed by library_docs and exposed as runner builtins so parts can build
# breakaway fins, pillars, one-layer hole skins, and pause blanks with
# layer-height- and material-derived clearances.
import math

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
    key = str(material or "PLA").strip().upper()
    if key.startswith("TPU"):
        key = "TPU"
    elif key.startswith("PA"):
        key = "PA"
    return dict(MATERIAL_RULES.get(key, MATERIAL_RULES["PLA"]))


# Approximate isotropic stiffness (E in MPa, Poisson ratio nu) and strength limits
# (short-term XY tensile/yield in MPa, interlayer Z tension in MPa, interlayer shear in MPa,
# sustained-load creep knockdown factor, and brittle failure flag). Sources: published TDS
# ranges for FDM filaments (Bambu Lab, Prusament, Polymaker) and standard wrought alloys.
MECHANICAL_PROPERTIES = {
    "PLA": {
        "name": "PLA",
        "E_mpa": 3300.0,
        "nu": 0.35,
        "yield_xy_mpa": 50.0,
        "yield_z_mpa": 26.0,
        "shear_z_mpa": 18.0,
        "creep_factor": 0.45,
        "brittle": True,
        "printed": True,
        "notes": "Stiff and brittle under sharp notches; significant creep under sustained loads and heat above 50 C.",
    },
    "PETG": {
        "name": "PETG",
        "E_mpa": 2100.0,
        "nu": 0.37,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "creep_factor": 0.58,
        "brittle": False,
        "printed": True,
        "notes": "Tougher than PLA with strong layer bonding; flexes further before yielding.",
    },
    "ABS": {
        "name": "ABS",
        "E_mpa": 2200.0,
        "nu": 0.36,
        "yield_xy_mpa": 40.0,
        "yield_z_mpa": 22.0,
        "shear_z_mpa": 16.0,
        "creep_factor": 0.65,
        "brittle": False,
        "printed": True,
        "notes": "Good impact and heat resistance; interlayer strength depends strongly on enclosure temperature.",
    },
    "ASA": {
        "name": "ASA",
        "E_mpa": 2150.0,
        "nu": 0.36,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 23.0,
        "shear_z_mpa": 16.5,
        "creep_factor": 0.65,
        "brittle": False,
        "printed": True,
        "notes": "UV-stable outdoor polymer similar to ABS; enclose prints for reliable layer fusion.",
    },
    "PA": {
        "name": "PA (Nylon)",
        "E_mpa": 1700.0,
        "nu": 0.39,
        "yield_xy_mpa": 55.0,
        "yield_z_mpa": 36.0,
        "shear_z_mpa": 25.0,
        "creep_factor": 0.60,
        "brittle": False,
        "printed": True,
        "notes": "High toughness and layer adhesion; moisture absorption lowers stiffness and raises ductility.",
    },
    "PC": {
        "name": "PC",
        "E_mpa": 2350.0,
        "nu": 0.37,
        "yield_xy_mpa": 58.0,
        "yield_z_mpa": 30.0,
        "shear_z_mpa": 21.0,
        "creep_factor": 0.70,
        "brittle": False,
        "printed": True,
        "notes": "High temperature and strength; requires hot chamber to avoid interlayer delamination.",
    },
    "PC-ABS": {
        "name": "PC-ABS",
        "E_mpa": 2400.0,
        "nu": 0.37,
        "yield_xy_mpa": 45.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "creep_factor": 0.68,
        "brittle": False,
        "printed": True,
        "notes": "Balanced toughness and stiffness common in molded and enclosed printed housings.",
    },
    "TPU": {
        "name": "TPU 95A",
        "E_mpa": 45.0,
        "nu": 0.45,
        "yield_xy_mpa": 18.0,
        "yield_z_mpa": 14.0,
        "shear_z_mpa": 10.0,
        "creep_factor": 0.50,
        "brittle": False,
        "printed": True,
        "flexible": True,
        "notes": "Flexible elastomer: linear small-strain FEA is unreliable for large bending or buckling in TPU.",
    },
    "ALUMINUM": {
        "name": "6061-T6 Aluminum",
        "E_mpa": 68900.0,
        "nu": 0.33,
        "yield_xy_mpa": 240.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "creep_factor": 1.0,
        "brittle": False,
        "printed": False,
        "notes": "Isotropic wrought 6061-T6 aluminum alloy (CNC or sheet metal).",
    },
    "STEEL": {
        "name": "Mild Steel",
        "E_mpa": 200000.0,
        "nu": 0.30,
        "yield_xy_mpa": 250.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "creep_factor": 1.0,
        "brittle": False,
        "printed": False,
        "notes": "Isotropic structural mild steel (A36 / 1018).",
    },
}


def material_strength(material="PLA"):
    """Return approximate mechanical stiffness and strength properties for structural load checks."""
    raw = str(material or "PLA").strip().upper()
    if raw in MECHANICAL_PROPERTIES:
        return dict(MECHANICAL_PROPERTIES[raw])
    if "PC-ABS" in raw or "PC/ABS" in raw:
        return dict(MECHANICAL_PROPERTIES["PC-ABS"])
    if "ALUM" in raw or "6061" in raw or "7075" in raw:
        return dict(MECHANICAL_PROPERTIES["ALUMINUM"])
    if "STEEL" in raw or "STAINLESS" in raw:
        return dict(MECHANICAL_PROPERTIES["STEEL"])
    if raw.startswith("TPU"):
        return dict(MECHANICAL_PROPERTIES["TPU"])
    if raw.startswith("PA") or "NYLON" in raw:
        return dict(MECHANICAL_PROPERTIES["PA"])
    if raw.startswith("PET"):
        return dict(MECHANICAL_PROPERTIES["PETG"])
    if raw.startswith("ASA"):
        return dict(MECHANICAL_PROPERTIES["ASA"])
    if raw.startswith("ABS"):
        return dict(MECHANICAL_PROPERTIES["ABS"])
    if raw.startswith("PC"):
        return dict(MECHANICAL_PROPERTIES["PC"])
    return dict(MECHANICAL_PROPERTIES["PLA"])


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
