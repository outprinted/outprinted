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

# Single source of truth for linear-elastic structural and FDM interlayer mechanical
# properties used by `layer_statics`, `check_load`, and the FEA solver.
MATERIAL_MECHANICAL = {
    "PLA": {
        "id": "PLA",
        "name": "PLA",
        "E_mpa": 3300.0,
        "nu": 0.35,
        "yield_xy_mpa": 50.0,
        "yield_z_mpa": 26.0,
        "shear_z_mpa": 18.0,
        "brittle": True,
        "sustained_factor": 0.50,
        "printed": True,
        "supported": True,
        "notes": "Stiff in XY but brittle with weak Z-layer bonding and ~50% creep knockdown under sustained load.",
    },
    "PETG": {
        "id": "PETG",
        "name": "PETG",
        "E_mpa": 2100.0,
        "nu": 0.37,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "brittle": False,
        "sustained_factor": 0.55,
        "printed": True,
        "supported": True,
        "notes": "More ductile with stronger interlayer adhesion than PLA; moderate stiffness and ~55% sustained-load capacity.",
    },
    "ABS": {
        "id": "ABS",
        "name": "ABS",
        "E_mpa": 2200.0,
        "nu": 0.36,
        "yield_xy_mpa": 40.0,
        "yield_z_mpa": 22.0,
        "shear_z_mpa": 16.0,
        "brittle": False,
        "sustained_factor": 0.60,
        "printed": True,
        "supported": True,
        "notes": "Tough engineering thermoplastic with moderate Z-layer strength and ~60% sustained-load capacity.",
    },
    "ASA": {
        "id": "ASA",
        "name": "ASA",
        "E_mpa": 2150.0,
        "nu": 0.36,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 23.0,
        "shear_z_mpa": 17.0,
        "brittle": False,
        "sustained_factor": 0.60,
        "printed": True,
        "supported": True,
        "notes": "UV-stable ABS-like filament with ~60% sustained-load capacity.",
    },
    "PC-ABS": {
        "id": "PC-ABS",
        "name": "PC-ABS",
        "E_mpa": 2400.0,
        "nu": 0.37,
        "yield_xy_mpa": 45.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "brittle": False,
        "sustained_factor": 0.62,
        "printed": True,
        "supported": True,
        "notes": "Tough polycarbonate-ABS blend with stronger interlayer adhesion and creep resistance than ABS.",
    },
    "PA": {
        "id": "PA",
        "name": "PA (Nylon)",
        "E_mpa": 1700.0,
        "nu": 0.39,
        "yield_xy_mpa": 55.0,
        "yield_z_mpa": 36.0,
        "shear_z_mpa": 24.0,
        "brittle": False,
        "sustained_factor": 0.65,
        "printed": True,
        "supported": True,
        "notes": "Tough, fatigue-resistant nylon with strong Z-layer bonding; modulus depends on moisture state.",
    },
    "PC": {
        "id": "PC",
        "name": "PC",
        "E_mpa": 2350.0,
        "nu": 0.37,
        "yield_xy_mpa": 58.0,
        "yield_z_mpa": 30.0,
        "shear_z_mpa": 21.0,
        "brittle": False,
        "sustained_factor": 0.65,
        "printed": True,
        "supported": True,
        "notes": "High-strength engineering thermoplastic with ~65% sustained-load capacity.",
    },
    "TPU": {
        "id": "TPU",
        "name": "TPU (Elastomer)",
        "E_mpa": 40.0,
        "nu": 0.48,
        "yield_xy_mpa": 25.0,
        "yield_z_mpa": 20.0,
        "shear_z_mpa": 14.0,
        "brittle": False,
        "sustained_factor": 0.50,
        "printed": True,
        "supported": False,
        "notes": "Elastomeric TPU undergoes large nonlinear hyperelastic strain and is out of scope for linear-elastic FEA.",
    },
    "ALUMINUM": {
        "id": "ALUMINUM",
        "name": "6061-T6 Aluminum",
        "E_mpa": 68900.0,
        "nu": 0.33,
        "yield_xy_mpa": 240.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "brittle": False,
        "sustained_factor": 1.0,
        "printed": False,
        "supported": True,
        "notes": "Isotropic wrought 6061-T6 aluminum alloy (no layer anisotropy or room-temperature creep knockdown).",
    },
    "STEEL": {
        "id": "STEEL",
        "name": "Mild Steel",
        "E_mpa": 200000.0,
        "nu": 0.30,
        "yield_xy_mpa": 250.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "brittle": False,
        "sustained_factor": 1.0,
        "printed": False,
        "supported": True,
        "notes": "Isotropic mild structural steel (no layer anisotropy or room-temperature creep knockdown).",
    },
}

# Strict whole-token regexes (delimited by non-alphanumerics) so unknown polymers/metals
# like PCTG, PCL, PP, PEEK, Titanium, or Transparent Resin never silently match a substring.
_MECHANICAL_PATTERNS = (
    # Check compound blends before constituent tokens so PC-ABS is not classified as PC or ABS.
    (re.compile(r"(?<![A-Z0-9])PC[\s/_+-]*ABS(?![A-Z0-9])"), "PC-ABS"),
    # Elastomers normalize to TPU (supported=False) so linear-elastic solvers refuse them explicitly.
    (re.compile(r"(?<![A-Z0-9])(TPU(?:\d+[AD]?)?|TPE(?:\d+[AD]?)?|SILICONE|RUBBER|ELASTOMER|FLEX)(?![A-Z0-9])"), "TPU"),
    (re.compile(r"(?<![A-Z0-9])PETG(?![A-Z0-9])"), "PETG"),
    (re.compile(r"(?<![A-Z0-9])PLA(?![A-Z0-9])"), "PLA"),
    (re.compile(r"(?<![A-Z0-9])ASA(?![A-Z0-9])"), "ASA"),
    (re.compile(r"(?<![A-Z0-9])ABS(?![A-Z0-9])"), "ABS"),
    (re.compile(r"(?<![A-Z0-9])(PA(?:\d+|HT)?|NYLON\d*)(?![A-Z0-9])"), "PA"),
    (re.compile(r"(?<![A-Z0-9])(PC|POLYCARBONATE)(?![A-Z0-9])"), "PC"),
    (re.compile(r"(?<![A-Z0-9])(ALUMINUM|ALUMINIUM|ALU|AL6061|AL7075|AL5052|6061|7075|5052)(?![A-Z0-9])"), "ALUMINUM"),
    (re.compile(r"(?<![A-Z0-9])(STEEL|STAINLESS|304L?|316L?|1018|A36|4140)(?![A-Z0-9])"), "STEEL"),
)


def _normalize_mechanical_key(material):
    if not isinstance(material, str):
        raise ValueError(
            f"unsupported material {material!r}: expected a material name in {', '.join(MATERIAL_MECHANICAL.keys())}"
        )
    raw = material.upper().strip()
    if not raw:
        raise ValueError(
            f"unsupported material {material!r}: supported materials are {', '.join(MATERIAL_MECHANICAL.keys())}"
        )
    if raw in MATERIAL_MECHANICAL:
        return raw
    if raw == "AL":
        return "ALUMINUM"
    for pattern, key in _MECHANICAL_PATTERNS:
        if pattern.search(raw):
            return key
    raise ValueError(
        f"unsupported material {material!r}: supported materials are {', '.join(MATERIAL_MECHANICAL.keys())}"
    )


def material_mechanical(material="PLA"):
    """Return structural mechanical properties for a supported filament or isotropic metal (`PLA`, `PETG`, `ABS`, `ASA`, `PC-ABS`, `PA`, `PC`, `TPU`, `ALUMINUM`, `STEEL`).

    Uses strict whole-token matching for family variants such as `'PETG-CF'` -> `'PETG'`, `'PAHT-CF'` -> `'PA'`,
    `'TPU 95A'` / `'TPE 85A'` / `'Silicone'` / `'Rubber'` -> `'TPU'` (`supported=False`), and `'6061-T6'` -> `'ALUMINUM'`.
    Raises `ValueError` for unknown or unsupported materials (such as `'PCTG'`, `'PCL'`, `'PP'`, `'PEEK'`, `'Titanium'`, or `'Transparent Resin'`).
    Returns a dict with `id`, `name`, `E_mpa`, `nu`, `yield_xy_mpa`, `yield_z_mpa`, `shear_z_mpa`, `brittle`,
    `sustained_factor`, `printed`, `supported`, and `notes`.
    """
    return dict(MATERIAL_MECHANICAL[_normalize_mechanical_key(material)])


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
