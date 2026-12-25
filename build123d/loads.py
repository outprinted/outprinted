# Build-time structural boundary condition marks (`clamp`, `load`) and
# solver-free per-layer beam/section statics (`layer_statics`) exposed as
# runner builtins and serialized into MADE metadata for `check_load` and FEA.
import math

_declared = []

_STATICS_ASSUMPTION = "Solver-free solid-section beam statics estimate (exact OCCT section moments; ignores 3D stress concentrations and wall/infill voids)"


def begin():
    """Reset declared load and clamp marks before executing a build123d program."""
    _declared.clear()


def _r(val, digits=4):
    out = round(float(val), digits)
    return 0.0 if out == 0.0 else out


def _clean_vec3(v, name):
    if hasattr(v, "X") and hasattr(v, "Y") and hasattr(v, "Z"):
        vals = (float(v.X), float(v.Y), float(v.Z))
    elif isinstance(v, (list, tuple)) and len(v) == 3:
        vals = (float(v[0]), float(v[1]), float(v[2]))
    else:
        raise ValueError(f"{name}: expected a 3D vector (fx, fy, fz), got {v!r}")
    if not all(math.isfinite(x) for x in vals):
        raise ValueError(f"{name}: vector components must be finite numbers")
    return [_r(x, 4) for x in vals]


def _clean_point3(v, name):
    if hasattr(v, "X") and hasattr(v, "Y") and hasattr(v, "Z") and not hasattr(v, "faces"):
        vals = (float(v.X), float(v.Y), float(v.Z))
    elif isinstance(v, (list, tuple)) and len(v) == 3 and not isinstance(v[0], bool):
        vals = (float(v[0]), float(v[1]), float(v[2]))
    elif hasattr(v, "center") and callable(v.center):
        c = v.center()
        vals = (float(c.X), float(c.Y), float(c.Z))
    else:
        raise ValueError(f"{name}: expected a 3D point (x, y, z), Vector, or build123d shape, got {v!r}")
    if not all(math.isfinite(x) for x in vals):
        raise ValueError(f"{name}: point coordinates must be finite numbers")
    return vals


def _clip_planar_face_to_band(face, ax, t_axes, c0, c1):
    """Exact transverse bounds of a planar face clipped strictly inside coord[ax] in (c0, c1)."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Line
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    bw = c1 - c0
    eps = min(1e-3, 1e-3 * bw)
    ic0, ic1 = c0 + eps, c1 - eps
    if ic0 >= ic1:
        ic0 = ic1 = 0.5 * (c0 + c1)
    lo = [float("inf"), float("inf")]
    hi = [float("-inf"), float("-inf")]
    any_pt = False

    def add_pt(p):
        nonlocal any_pt
        any_pt = True
        for j, ta in enumerate(t_axes):
            if p[ta] < lo[j]:
                lo[j] = p[ta]
            if p[ta] > hi[j]:
                hi[j] = p[ta]

    def add_seg(a, b):
        da, db = a[ax], b[ax]
        if (da < ic0 and db < ic0) or (da > ic1 and db > ic1):
            return
        dd = db - da
        if abs(dd) <= 1e-12:
            if ic0 <= da <= ic1:
                add_pt(a)
                add_pt(b)
            return
        t0 = (ic0 - da) / dd
        t1 = (ic1 - da) / dd
        if t0 > t1:
            t0, t1 = t1, t0
        t_lo = max(0.0, t0)
        t_hi = min(1.0, t1)
        if t_lo <= t_hi + 1e-9:
            for t in (t_lo, t_hi):
                add_pt(
                    (
                        a[0] + t * (b[0] - a[0]),
                        a[1] + t * (b[1] - a[1]),
                        a[2] + t * (b[2] - a[2]),
                    )
                )

    eexp = TopExp_Explorer(face, TopAbs_EDGE)
    while eexp.More():
        edge = TopoDS.Edge(eexp.Current())
        eexp.Next()
        try:
            curve = BRepAdaptor_Curve(edge)
            u0, u1 = float(curve.FirstParameter()), float(curve.LastParameter())
            if not (math.isfinite(u0) and math.isfinite(u1)):
                continue
            if curve.GetType() == GeomAbs_Line:
                p0, p1 = curve.Value(u0), curve.Value(u1)
                add_seg(
                    (float(p0.X()), float(p0.Y()), float(p0.Z())),
                    (float(p1.X()), float(p1.Y()), float(p1.Z())),
                )
            else:
                n = 24
                prev = None
                for i in range(n + 1):
                    p = curve.Value(u0 + (u1 - u0) * i / n)
                    cur = (float(p.X()), float(p.Y()), float(p.Z()))
                    if prev is not None:
                        add_seg(prev, cur)
                    prev = cur
        except Exception:
            continue
    return (lo, hi) if any_pt else None


def _contact_bands(shape, overall_bbox):
    """Split a solid/compound along its revolution or longest axis into tight axial contact boxes and cylindrical descriptors.

    Prevents a wide fastener head from projecting across its narrower shank when matching contact faces,
    and tags cylindrical/conical/threaded bands with exact axis/radius bounds.
    """
    from OCP.Bnd import Bnd_Box
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepGProp import BRepGProp_Face
    from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane
    from OCP.gp import gp_Pnt, gp_Vec
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    bmin = (float(overall_bbox[0]), float(overall_bbox[1]), float(overall_bbox[2]))
    bmax = (float(overall_bbox[3]), float(overall_bbox[4]), float(overall_bbox[5]))
    sizes = (bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2])
    raw = getattr(shape, "wrapped", None)
    if raw is None or raw.IsNull():
        return [list(overall_bbox)], []

    def is_convex_rev_face(face, surf, stype):
        # Only exterior shafts/heads that wrap at least 135 deg (>= 0.75*pi) vote for a revolution axis;
        # internal bores/cross-holes point inward and corner fillets / 90-deg sheet-metal bends sweep <= 0.5*pi.
        try:
            u0, u1 = float(surf.FirstUParameter()), float(surf.LastUParameter())
            if abs(u1 - u0) < 0.75 * math.pi:
                return False
            um = 0.5 * (u0 + u1)
            vm = 0.5 * (float(surf.FirstVParameter()) + float(surf.LastVParameter()))
            p = gp_Pnt()
            n = gp_Vec()
            BRepGProp_Face(face).Normal(um, vm, p, n)
            rev_ax = surf.Cylinder().Axis() if stype == GeomAbs_Cylinder else surf.Cone().Axis()
            loc = rev_ax.Location()
            d = rev_ax.Direction()
            rx, ry, rz = p.X() - loc.X(), p.Y() - loc.Y(), p.Z() - loc.Z()
            proj = rx * d.X() + ry * d.Y() + rz * d.Z()
            return (
                n.X() * (rx - proj * d.X())
                + n.Y() * (ry - proj * d.Y())
                + n.Z() * (rz - proj * d.Z())
            ) > 0.0
        except Exception:
            return False

    # First collect faces and detect any dominant exterior axis of revolution (e.g. short button-head or
    # square-head bolts whose head width exceeds total length, while ignoring concave bores and corner fillets).
    raw_faces = []
    cyl_votes = [0.0, 0.0, 0.0]
    exp = TopExp_Explorer(raw, TopAbs_FACE)
    while exp.More():
        f = TopoDS.Face(exp.Current())
        exp.Next()
        fb = Bnd_Box()
        # AddOptimal avoids inflated NURBS control-hull bounds on circular rims and helical threads.
        BRepBndLib.AddOptimal_s(f, fb, False, False)
        if fb.IsVoid():
            continue
        p0, p1 = fb.CornerMin(), fb.CornerMax()
        f_bb = (float(p0.X()), float(p0.Y()), float(p0.Z()), float(p1.X()), float(p1.Y()), float(p1.Z()))
        # Use trimmed UV bounds so FirstUParameter/LastUParameter report the face's actual angular sweep.
        surf = BRepAdaptor_Surface(f, True)
        stype = surf.GetType()
        span_w = max(math.hypot(f_bb[3] - f_bb[0], f_bb[4] - f_bb[1], f_bb[5] - f_bb[2]), 1e-3)
        if stype == GeomAbs_Cylinder and is_convex_rev_face(f, surf, stype):
            d = surf.Cylinder().Axis().Direction()
            dvec = (abs(float(d.X())), abs(float(d.Y())), abs(float(d.Z())))
            for k in range(3):
                if dvec[k] >= 0.99:
                    cyl_votes[k] += span_w
        elif stype == GeomAbs_Cone and is_convex_rev_face(f, surf, stype):
            d = surf.Cone().Axis().Direction()
            dvec = (abs(float(d.X())), abs(float(d.Y())), abs(float(d.Z())))
            for k in range(3):
                if dvec[k] >= 0.99:
                    cyl_votes[k] += span_w
        raw_faces.append((f, f_bb, stype, surf))

    best_cyl_ax = max(range(3), key=lambda k: cyl_votes[k])
    other_cyl = max(cyl_votes[k] for k in range(3) if k != best_cyl_ax)
    if cyl_votes[best_cyl_ax] > 0.0 and cyl_votes[best_cyl_ax] > 2.0 * other_cyl and sizes[best_cyl_ax] > 1e-6:
        ax = best_cyl_ax
    else:
        ax = max(range(3), key=lambda k: sizes[k])
    if sizes[ax] <= 1e-6:
        return [list(overall_bbox)], []

    splits = [bmin[ax], bmax[ax]]
    face_records = []
    for f, f_bb, stype, surf in raw_faces:
        extra = ("other", 0.0)
        if stype == GeomAbs_Plane:
            d = surf.Plane().Axis().Direction()
            dir_ax = abs((float(d.X()), float(d.Y()), float(d.Z()))[ax])
            if dir_ax >= 0.99:
                c_val = 0.5 * (f_bb[ax] + f_bb[ax + 3])
                if bmin[ax] - 1e-4 <= c_val <= bmax[ax] + 1e-4:
                    splits.append(min(max(c_val, bmin[ax]), bmax[ax]))
            extra = ("plane", dir_ax)
        elif stype == GeomAbs_Cylinder:
            cyl = surf.Cylinder()
            d = cyl.Axis().Direction()
            loc = cyl.Location()
            dir_ax = abs((float(d.X()), float(d.Y()), float(d.Z()))[ax])
            extra = ("cyl", dir_ax, (float(loc.X()), float(loc.Y()), float(loc.Z())), float(cyl.Radius()))
        elif stype == GeomAbs_Cone:
            cone = surf.Cone()
            d = cone.Axis().Direction()
            loc = cone.Location()
            dir_ax = abs((float(d.X()), float(d.Y()), float(d.Z()))[ax])
            extra = ("cone", dir_ax, (float(loc.X()), float(loc.Y()), float(loc.Z())))
        face_records.append((f, f_bb, stype, extra))

    splits.sort()
    dedup = [splits[0]]
    for c in splits[1:]:
        if c - dedup[-1] >= 0.1:
            dedup.append(c)
    if bmax[ax] - dedup[-1] < 0.1:
        dedup[-1] = bmax[ax]
    else:
        dedup.append(bmax[ax])

    t_axes = [k for k in range(3) if k != ax]
    if len(dedup) <= 2:
        merged = [list(overall_bbox)]
    else:
        bands = []
        for i in range(len(dedup) - 1):
            c0, c1 = dedup[i], dedup[i + 1]
            bw = c1 - c0
            if bw <= 1e-4:
                continue
            eps = min(0.02, 0.05 * bw)
            lo_t = [float("inf"), float("inf")]
            hi_t = [float("-inf"), float("-inf")]
            found = False
            for f, fb, stype, _ in face_records:
                f0, f1 = fb[ax], fb[ax + 3]
                # Exclude planar bearing faces sitting right on c0 or c1 so a head underside never widens the shank band.
                if f1 <= c0 + eps or f0 >= c1 - eps:
                    continue
                found = True
                if (f0 < c0 - 0.15 or f1 > c1 + 0.15) and stype == GeomAbs_Plane:
                    clipped = _clip_planar_face_to_band(f, ax, t_axes, c0, c1)
                    if clipped is not None:
                        clo, chi = clipped
                        for j in range(2):
                            if clo[j] < lo_t[j]:
                                lo_t[j] = clo[j]
                            if chi[j] > hi_t[j]:
                                hi_t[j] = chi[j]
                        continue
                for j, ta in enumerate(t_axes):
                    if fb[ta] < lo_t[j]:
                        lo_t[j] = fb[ta]
                    if fb[ta + 3] > hi_t[j]:
                        hi_t[j] = fb[ta + 3]
            if not found:
                continue
            box = [0.0] * 6
            box[ax] = c0
            box[ax + 3] = c1
            for j, ta in enumerate(t_axes):
                box[ta] = max(bmin[ta], lo_t[j])
                box[ta + 3] = min(bmax[ta], hi_t[j])
            bands.append(box)

        merged = []
        for box in bands:
            if merged:
                prev = merged[-1]
                same_t = all(
                    abs(box[ta] - prev[ta]) <= 0.1 and abs(box[ta + 3] - prev[ta + 3]) <= 0.1
                    for ta in t_axes
                )
                if same_t and abs(box[ax] - prev[ax + 3]) <= 0.15:
                    prev[ax + 3] = box[ax + 3]
                    for ta in t_axes:
                        prev[ta] = min(prev[ta], box[ta])
                        prev[ta + 3] = max(prev[ta + 3], box[ta + 3])
                    continue
            merged.append(list(box))

        while len(merged) > 8:
            best_i = 0
            best_cost = float("inf")
            for i in range(len(merged) - 1):
                a, b = merged[i], merged[i + 1]
                cost = sum(abs(a[ta] - b[ta]) + abs(a[ta + 3] - b[ta + 3]) for ta in t_axes)
                if cost < best_cost:
                    best_cost = cost
                    best_i = i
            a, b = merged[best_i], merged[best_i + 1]
            merged[best_i] = [min(a[k], b[k]) for k in range(3)] + [max(a[k], b[k]) for k in range(3, 6)]
            merged.pop(best_i + 1)

        if not merged:
            merged = [list(overall_bbox)]

    tu, tv = t_axes
    cylinders = []
    for b in merged:
        lo, hi = b[ax], b[ax + 3]
        bw = hi - lo
        d_u = b[tu + 3] - b[tu]
        d_v = b[tv + 3] - b[tv]
        if bw <= 1e-4 or d_u <= 1e-6 or d_v <= 1e-6:
            continue
        if abs(d_u - d_v) > 0.05 * max(d_u, d_v):
            continue
        r_band = 0.25 * (d_u + d_v)
        cu = 0.5 * (b[tu] + b[tu + 3])
        cv = 0.5 * (b[tv] + b[tv + 3])
        eps = min(0.02, 0.05 * bw)
        has_coaxial_cyl_or_cone = False
        has_outer_side_plane = False
        band_faces = []
        for f, fb, _, extra in face_records:
            if fb[ax + 3] <= lo + eps or fb[ax] >= hi - eps:
                continue
            band_faces.append(f)
            kind = extra[0]
            f_du = fb[tu + 3] - fb[tu]
            f_dv = fb[tv + 3] - fb[tv]
            if kind == "cyl":
                dir_ax, loc, rad = extra[1], extra[2], extra[3]
                if (
                    dir_ax >= 0.99
                    and math.hypot(loc[tu] - cu, loc[tv] - cv) <= 0.1 * r_band + 0.05
                    and rad >= 0.65 * r_band
                    and max(f_du, f_dv) >= 0.8 * r_band
                ):
                    has_coaxial_cyl_or_cone = True
            elif kind == "cone":
                dir_ax, loc = extra[1], extra[2]
                if (
                    dir_ax >= 0.99
                    and math.hypot(loc[tu] - cu, loc[tv] - cv) <= 0.1 * r_band + 0.05
                    and max(f_du, f_dv) >= 0.8 * r_band
                ):
                    has_coaxial_cyl_or_cone = True
            elif kind == "plane":
                dir_ax = extra[1]
                # Reject bands bounded by outer flat side walls (e.g. square/filleted boxes) while ignoring internal hex sockets.
                if dir_ax <= 0.1 and max(f_du, f_dv) >= 0.5 * r_band:
                    if (
                        abs(fb[tu] - b[tu]) <= 0.15 * r_band
                        or abs(fb[tu + 3] - b[tu + 3]) <= 0.15 * r_band
                        or abs(fb[tv] - b[tv]) <= 0.15 * r_band
                        or abs(fb[tv + 3] - b[tv + 3]) <= 0.15 * r_band
                    ):
                        has_outer_side_plane = True

        is_cyl = has_coaxial_cyl_or_cone
        if not is_cyl and not has_outer_side_plane:
            for f in band_faces:
                eexp = TopExp_Explorer(f, TopAbs_EDGE)
                while eexp.More():
                    edge = TopoDS.Edge(eexp.Current())
                    eexp.Next()
                    try:
                        if BRepAdaptor_Curve(edge).GetType() != GeomAbs_Line:
                            is_cyl = True
                            break
                    except Exception:
                        continue
                if is_cyl:
                    break
        if is_cyl:
            cylinders.append(
                {
                    "center": [
                        _r(0.5 * (b[0] + b[3]), 4),
                        _r(0.5 * (b[1] + b[4]), 4),
                        _r(0.5 * (b[2] + b[5]), 4),
                    ],
                    "axis": int(ax),
                    "radius": _r(r_band, 4),
                    "min": _r(lo, 4),
                    "max": _r(hi, 4),
                }
            )

    return [[_r(v, 4) for v in b] for b in merged], cylinders


def _extract_faces(target):
    """Collect geometric face descriptors (center, normal, area, bbox) from a Face, ShapeList, Solid/Part, or 3D point."""
    import build123d as bd

    if target is None:
        return []
    if isinstance(target, (list, tuple)) and len(target) == 3 and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in target):
        vals = [float(x) for x in target]
        if not all(math.isfinite(x) for x in vals):
            return []
        return [{"kind": "point", "center": [_r(x, 4) for x in vals]}]
    if hasattr(target, "X") and hasattr(target, "Y") and hasattr(target, "Z") and not hasattr(target, "faces"):
        vals = [float(target.X), float(target.Y), float(target.Z)]
        if not all(math.isfinite(x) for x in vals):
            return []
        return [{"kind": "point", "center": [_r(x, 4) for x in vals]}]

    items = list(target) if isinstance(target, (list, tuple, bd.ShapeList)) else [target]
    out = []
    faces = []
    for item in items:
        if item is None:
            continue
        if isinstance(item, bd.Face):
            faces.append(item)
        elif hasattr(item, "solids") and list(item.solids()):
            # Record overall bbox for compatibility plus tight axial band sub-boxes for stepped parts like fasteners.
            bb = item.bounding_box()
            c = item.center()
            overall = [
                _r(bb.min.X, 4),
                _r(bb.min.Y, 4),
                _r(bb.min.Z, 4),
                _r(bb.max.X, 4),
                _r(bb.max.Y, 4),
                _r(bb.max.Z, 4),
            ]
            try:
                sub_boxes, sub_cylinders = _contact_bands(item, overall)
            except Exception:
                sub_boxes, sub_cylinders = [overall], []
            contact_reg = {
                "kind": "contact",
                "center": [_r(c.X, 4), _r(c.Y, 4), _r(c.Z, 4)],
                "bbox": overall,
                "boxes": sub_boxes,
            }
            if sub_cylinders:
                contact_reg["cylinders"] = sub_cylinders
            out.append(contact_reg)
        elif hasattr(item, "faces"):
            faces.extend(list(item.faces()))
    for f in faces:
        try:
            c = f.center()
            try:
                n = f.normal_at(c)
            except Exception:
                n = f.normal_at()
            bb = f.bounding_box()
            area = abs(float(f.area))
            out.append(
                {
                    "kind": "face",
                    "center": [_r(c.X, 4), _r(c.Y, 4), _r(c.Z, 4)],
                    "normal": [_r(n.X, 5), _r(n.Y, 5), _r(n.Z, 5)],
                    "area": _r(area, 4),
                    "bbox": [
                        _r(bb.min.X, 4),
                        _r(bb.min.Y, 4),
                        _r(bb.min.Z, 4),
                        _r(bb.max.X, 4),
                        _r(bb.max.Y, 4),
                        _r(bb.max.Z, 4),
                    ],
                }
            )
        except Exception:
            continue
    return out


def _extract_clamp_specs(value, name):
    """Normalize a single clamp target or list/ShapeList of targets into dicts with `center` and optional `bbox`."""
    if (
        isinstance(value, (list, tuple))
        and len(value) == 3
        and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in value)
    ):
        return [{"center": _clean_point3(value, name), "bbox": None}]
    if hasattr(value, "X") and hasattr(value, "Y") and hasattr(value, "Z") and not hasattr(value, "faces"):
        return [{"center": _clean_point3(value, name), "bbox": None}]
    if isinstance(value, (list, tuple)):
        specs = []
        for item in value:
            specs.extend(_extract_clamp_specs(item, name))
        if not specs:
            raise ValueError(f"{name}: clamp_point list must not be empty")
        return specs
    pt = _clean_point3(value, name)
    bbox = None
    if hasattr(value, "bounding_box") and callable(value.bounding_box):
        try:
            bb = value.bounding_box()
            bbox = [
                float(bb.min.X),
                float(bb.min.Y),
                float(bb.min.Z),
                float(bb.max.X),
                float(bb.max.Y),
                float(bb.max.Z),
            ]
        except Exception:
            bbox = None
    return [{"center": pt, "bbox": bbox}]


def _unit_normal(n):
    ln = _norm3(n)
    return (n[0] / ln, n[1] / ln, n[2] / ln) if ln > 1e-12 else (0.0, 0.0, 1.0)


def clamp(target, *, label=None, case="Default", radius=None, part=None):
    """Declare a fixed structural clamp (zero displacement) on one or more faces, a point, or a bought-part contact patch.

    `radius` sets an optional contact patch radius in mm for point/contact clamps; `part` selects the target printed body
    by label or shape. Used by `check_load`, `layer_statics(case=...)`, and the interactive simulation viewport.
    Returns `target` unchanged so calls can be chained.
    Example: `clamp(bracket.faces().sort_by(Axis.X)[0], label="Wall mount")`
    """
    regions = _extract_faces(target)
    if not regions:
        import warnings

        warnings.warn(f"clamp({label or case}): target matched no faces or geometry", UserWarning, stacklevel=2)
    entry = {
        "kind": "clamp",
        "case": str(case or "Default").strip() or "Default",
        "label": str(label).strip() if label else "",
        "regions": regions,
    }
    if radius is not None and math.isfinite(float(radius)) and float(radius) > 0:
        entry["radius"] = round(float(radius), 4)
    if part is not None:
        entry["part"] = str(part).strip() if isinstance(part, str) else getattr(part, "label", "") or ""
    _declared.append(entry)
    return target


def load(
    target,
    force,
    *,
    label=None,
    case="Default",
    radius=None,
    part=None,
    max_deflection=None,
    safety_factor=None,
    sustained=False,
    material=None,
):
    """Declare an external force load in Newtons on one or more faces, a point, or a bought-part contact patch.

    `force` is either a 3D vector `(fx, fy, fz)` in Newtons or a scalar magnitude in Newtons pushed inward along the
    face's inward normal. When given a scalar on multiple faces with parallel normals (`dot >= 0.999`), emits a single
    load of total magnitude `force` across all faces; when given faces with different normals (such as opposing faces
    `[top_face, bottom_face]` for a squeeze), emits one load entry per face pushing inward by `force` along each face's
    own inward normal. Optional limits (`max_deflection` mm, `safety_factor` advisory target reference ratio — NOT a
    pass/fail certification, `sustained=True`, `material`, and `radius` contact patch radius in mm) guide `check_load`
    and the simulation HUD. Returns `target` unchanged.
    Example: `load(bracket.faces().sort_by(Axis.X)[-1], (0, 0, -49), label="5 kg shelf", max_deflection=1.0)`
    """
    regions = _extract_faces(target)
    if not regions:
        import warnings

        warnings.warn(f"load({label or case}): target matched no faces or geometry", UserWarning, stacklevel=2)

    base_case = str(case or "Default").strip() or "Default"
    base_label = str(label).strip() if label else ""
    extra = {}
    if radius is not None and math.isfinite(float(radius)) and float(radius) > 0:
        extra["radius"] = round(float(radius), 4)
    if part is not None:
        extra["part"] = str(part).strip() if isinstance(part, str) else getattr(part, "label", "") or ""
    if max_deflection is not None and math.isfinite(float(max_deflection)) and float(max_deflection) > 0:
        extra["maxDeflectionMm"] = round(float(max_deflection), 4)
    if safety_factor is not None and math.isfinite(float(safety_factor)) and float(safety_factor) > 0:
        extra["requiredSafetyFactor"] = round(float(safety_factor), 4)
    if sustained:
        extra["sustained"] = True
    if material:
        extra["material"] = str(material).strip()

    if isinstance(force, (int, float)) and not isinstance(force, bool):
        mag = float(force)
        if not math.isfinite(mag) or mag == 0:
            raise ValueError("load: scalar force magnitude must be a finite non-zero number (N)")
        face_regions = [r for r in regions if "normal" in r]
        if len(face_regions) > 1:
            n0 = _unit_normal(face_regions[0]["normal"])
            all_parallel = all(_dot3(_unit_normal(r["normal"]), n0) >= 0.999 for r in face_regions[1:])
            if not all_parallel:
                # Non-parallel faces (e.g. squeezing two opposite faces) emit one inward load per face.
                for idx, reg in enumerate(face_regions):
                    ni = _unit_normal(reg["normal"])
                    vec_i = [_r(-ni[0] * mag, 4), _r(-ni[1] * mag, 4), _r(-ni[2] * mag, 4)]
                    _declared.append(
                        {
                            "kind": "load",
                            "case": base_case,
                            "label": f"{base_label} ({idx + 1})" if base_label else "",
                            "vector": vec_i,
                            "regions": [reg],
                            **extra,
                        }
                    )
                return target
            vec = [_r(-n0[0] * mag, 4), _r(-n0[1] * mag, 4), _r(-n0[2] * mag, 4)]
        else:
            n = _unit_normal(face_regions[0]["normal"]) if face_regions else (0.0, 0.0, 1.0)
            vec = [_r(-n[0] * mag, 4), _r(-n[1] * mag, 4), _r(-n[2] * mag, 4)]
    else:
        vec = _clean_vec3(force, "load")
        if math.hypot(*vec) <= 0:
            raise ValueError("load: force vector must be non-zero")

    _declared.append(
        {
            "kind": "load",
            "case": base_case,
            "label": base_label,
            "vector": vec,
            "regions": regions,
            **extra,
        }
    )
    return target


def collect(solid_names, solid_boxes, bought_count):
    """Group declared clamp() and load() marks by scenario name and infer target body indices."""
    if not _declared:
        return None
    printed_count = max(0, len(solid_names) - bought_count)
    by_case = {}
    order = []

    def infer_body(entry):
        hint = entry.get("part")
        if hint:
            for h in range(printed_count):
                if solid_names[h] == hint or solid_names[h].endswith("/" + hint):
                    return h
        # Match by geometric containment against printed solid bounding boxes.
        if printed_count <= 1:
            return 0
        best_h, best_d = 0, float("inf")
        pts = [r["center"] for r in entry.get("regions", []) if "center" in r]
        if not pts:
            return 0
        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
        cz = sum(p[2] for p in pts) / len(pts)
        for h in range(printed_count):
            b = solid_boxes[h]
            dx = max(b[0] - cx, 0.0, cx - b[3])
            dy = max(b[1] - cy, 0.0, cy - b[4])
            dz = max(b[2] - cz, 0.0, cz - b[5])
            d = math.hypot(dx, dy, dz)
            if d < best_d:
                best_d = d
                best_h = h
        return best_h

    for entry in _declared:
        name = entry["case"]
        if name not in by_case:
            by_case[name] = {"name": name, "body": infer_body(entry), "clamps": [], "forces": []}
            order.append(name)
        sc = by_case[name]
        if entry.get("part"):
            sc["body"] = infer_body(entry)
        if entry["kind"] == "clamp":
            idx = len(sc["clamps"]) + 1
            sc["clamps"].append(
                {
                    "id": f"clamp-{idx}",
                    "label": entry["label"] or f"Clamp {idx}",
                    "regions": entry["regions"],
                    **({"radius": entry["radius"]} if "radius" in entry else {}),
                }
            )
        else:
            idx = len(sc["forces"]) + 1
            sc["forces"].append(
                {
                    "id": f"force-{idx}",
                    "label": entry["label"] or f"Load {idx}",
                    "vector": entry["vector"],
                    "regions": entry["regions"],
                    **({"radius": entry["radius"]} if "radius" in entry else {}),
                }
            )
            for k in ("maxDeflectionMm", "requiredSafetyFactor", "sustained", "material"):
                if k in entry:
                    sc[k] = entry[k]

    return [by_case[n] for n in order]


def _regions_center(regions):
    pts = []
    weights = []
    for r in regions:
        c = r.get("center")
        if not c or len(c) != 3:
            continue
        w = float(r["area"]) if r.get("kind") == "face" and r.get("area") and float(r["area"]) > 0 else 1.0
        pts.append(c)
        weights.append(w)
    if not pts:
        return None
    tw = sum(weights)
    if tw <= 0:
        return tuple(sum(p[i] for p in pts) / len(pts) for i in range(3))
    return tuple(sum(p[i] * w for p, w in zip(pts, weights)) / tw for i in range(3))


def _dot3(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross3(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _sub3(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _norm3(a):
    return math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])


def _resolve_axis(axis):
    """Return (axis_label, slice_arg, origin, unit_dir) for 'x'|'y'|'z', a build123d Plane, or a 3D normal vector."""
    import build123d as bd

    if isinstance(axis, str):
        ax = axis.strip().lower()
        if ax == "x":
            return ("x", "x", (0.0, 0.0, 0.0), (1.0, 0.0, 0.0))
        if ax == "y":
            return ("y", "y", (0.0, 0.0, 0.0), (0.0, 1.0, 0.0))
        if ax == "z":
            return ("z", "z", (0.0, 0.0, 0.0), (0.0, 0.0, 1.0))
        raise ValueError(f"layer_statics: axis must be 'x', 'y', 'z', a Plane, or a 3D normal vector, got {axis!r}")
    if isinstance(axis, bd.Plane):
        o = axis.origin
        z = axis.z_dir
        n = _norm3((float(z.X), float(z.Y), float(z.Z)))
        if n <= 1e-12:
            raise ValueError("layer_statics: Plane has degenerate normal")
        return ("plane", axis, (float(o.X), float(o.Y), float(o.Z)), (float(z.X) / n, float(z.Y) / n, float(z.Z) / n))
    vec = _clean_vec3(axis, "layer_statics(axis)")
    n = _norm3(vec)
    if n <= 1e-12:
        raise ValueError("layer_statics: axis normal vector must be non-zero")
    u = (vec[0] / n, vec[1] / n, vec[2] / n)
    plane = bd.Plane(origin=(0.0, 0.0, 0.0), z_dir=bd.Vector(*u))
    return ("plane", plane, (0.0, 0.0, 0.0), u)


def _part_axis_extent(part, origin, axis_dir):
    bb = part.bounding_box()
    xs = (float(bb.min.X), float(bb.max.X))
    ys = (float(bb.min.Y), float(bb.max.Y))
    zs = (float(bb.min.Z), float(bb.max.Z))
    vals = [_dot3(_sub3((x, y, z), origin), axis_dir) for x in xs for y in ys for z in zs]
    return (min(vals), max(vals))


def _section_outer_radius(sec):
    """Fallback max radial distance from section centroid in the cut plane."""
    r_max = 0.0
    if sec.Z1 > 1e-12:
        r_max = max(r_max, sec.I1 / sec.Z1)
    if sec.Z2 > 1e-12:
        r_max = max(r_max, sec.I2 / sec.Z2)
    for u, v in getattr(sec, "_boundary_pts", ()):
        r = math.hypot(u, v)
        if r > r_max:
            r_max = r
    two_pi = 2.0 * math.pi
    for oc_u, oc_v, r_maj, r_min, x_u, x_v, y_u, y_v, t0, t1 in getattr(sec, "_boundary_conics", ()):
        span = t1 - t0
        if abs(r_maj - r_min) <= 1e-9 * max(1.0, r_maj) and span >= two_pi - 1e-9:
            r = math.hypot(oc_u, oc_v) + r_maj
            if r > r_max:
                r_max = r
        else:
            steps = 16
            for i in range(steps + 1):
                t = t0 + span * (i / steps)
                ct, st = math.cos(t), math.sin(t)
                u = oc_u + r_maj * ct * x_u + r_min * st * y_u
                v = oc_v + r_maj * ct * x_v + r_min * st * y_v
                r = math.hypot(u, v)
                if r > r_max:
                    r_max = r
    if r_max <= 1e-12 and sec.area > 1e-12:
        r_max = math.sqrt(sec.area / math.pi)
    return r_max


def _section_perimeter(raw_faces):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    total = 0.0
    for rf in raw_faces:
        lp = GProp_GProps()
        BRepGProp.LinearProperties_s(rf, lp)
        total += abs(float(lp.Mass()))
    return total


def _face_wires(face_raw):
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_WIRE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    outer = BRepTools.OuterWire_s(face_raw)
    inners = []
    exp = TopExp_Explorer(face_raw, TopAbs_WIRE)
    while exp.More():
        w = TopoDS.Wire(exp.Current())
        exp.Next()
        if not w.IsSame(outer):
            inners.append(w)
    return outer, inners


def _wire_as_circle(wire, face_raw, origin, u_dir, v_dir):
    """Return (cu, cv, radius) if `wire` consists solely of circular arc(s) forming a full 2*pi circle, else None."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepTools import BRepTools_WireExplorer
    from OCP.GeomAbs import GeomAbs_Circle

    ox, oy, oz = origin
    ux, uy, uz = u_dir
    vx, vy, vz = v_dir
    cx_ref = cy_ref = r_ref = None
    total_span = 0.0
    n_edges = 0
    wexp = BRepTools_WireExplorer(wire, face_raw)
    while wexp.More():
        edge = wexp.Current()
        wexp.Next()
        n_edges += 1
        curve = BRepAdaptor_Curve(edge)
        if curve.GetType() != GeomAbs_Circle:
            return None
        t0, t1 = float(curve.FirstParameter()), float(curve.LastParameter())
        if not (math.isfinite(t0) and math.isfinite(t1)):
            return None
        circ = curve.Circle()
        r = float(circ.Radius())
        loc = circ.Location()
        dx, dy, dz = float(loc.X()) - ox, float(loc.Y()) - oy, float(loc.Z()) - oz
        cu = dx * ux + dy * uy + dz * uz
        cv = dx * vx + dy * vy + dz * vz
        if r_ref is None:
            cx_ref, cy_ref, r_ref = cu, cv, r
        else:
            tol = 1e-4 * max(1.0, r_ref)
            if abs(r - r_ref) > tol or math.hypot(cu - cx_ref, cv - cy_ref) > tol:
                return None
        total_span += abs(t1 - t0)
    if n_edges == 0 or r_ref is None or r_ref <= 1e-9:
        return None
    if abs(total_span - 2.0 * math.pi) > 1e-3:
        return None
    return (cx_ref, cy_ref, r_ref)


def _wire_as_rectangle(wire, face_raw, origin, u_dir, v_dir):
    """Return (a, b) with a >= b > 0 if `wire` is a closed 4-corner rectangle (any rotation), else None."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepTools import BRepTools_WireExplorer
    from OCP.GeomAbs import GeomAbs_Line
    from OCP.TopAbs import TopAbs_REVERSED

    ox, oy, oz = origin
    ux, uy, uz = u_dir
    vx, vy, vz = v_dir
    pts = []
    wexp = BRepTools_WireExplorer(wire, face_raw)
    while wexp.More():
        edge = wexp.Current()
        orient = wexp.Orientation()
        wexp.Next()
        curve = BRepAdaptor_Curve(edge)
        if curve.GetType() != GeomAbs_Line:
            return None
        t0, t1 = float(curve.FirstParameter()), float(curve.LastParameter())
        if not (math.isfinite(t0) and math.isfinite(t1)):
            return None
        p0, p1 = curve.Value(t0), curve.Value(t1)
        if orient == TopAbs_REVERSED:
            p0, p1 = p1, p0
        q0 = (
            (float(p0.X()) - ox) * ux + (float(p0.Y()) - oy) * uy + (float(p0.Z()) - oz) * uz,
            (float(p0.X()) - ox) * vx + (float(p0.Y()) - oy) * vy + (float(p0.Z()) - oz) * vz,
        )
        q1 = (
            (float(p1.X()) - ox) * ux + (float(p1.Y()) - oy) * uy + (float(p1.Z()) - oz) * uz,
            (float(p1.X()) - ox) * vx + (float(p1.Y()) - oy) * vy + (float(p1.Z()) - oz) * vz,
        )
        if math.hypot(q1[0] - q0[0], q1[1] - q0[1]) <= 1e-9:
            continue
        if pts and math.hypot(pts[-1][0] - q0[0], pts[-1][1] - q0[1]) > 1e-5:
            if math.hypot(pts[-1][0] - q1[0], pts[-1][1] - q1[1]) <= 1e-5:
                q0, q1 = q1, q0
            else:
                return None
        if not pts:
            pts.append(q0)
        pts.append(q1)
    if len(pts) < 4 or math.hypot(pts[-1][0] - pts[0][0], pts[-1][1] - pts[0][1]) > 1e-5:
        return None
    pts.pop()

    # Merge collinear split edges so boolean-partitioned box faces still hit the exact rectangle path.
    verts = []
    n = len(pts)
    for i in range(n):
        p_prev, p_cur, p_next = pts[(i - 1) % n], pts[i], pts[(i + 1) % n]
        e1x, e1y = p_cur[0] - p_prev[0], p_cur[1] - p_prev[1]
        e2x, e2y = p_next[0] - p_cur[0], p_next[1] - p_cur[1]
        l1, l2 = math.hypot(e1x, e1y), math.hypot(e2x, e2y)
        if l1 <= 1e-9 or l2 <= 1e-9:
            continue
        if abs(e1x * e2y - e1y * e2x) <= 1e-5 * l1 * l2 and (e1x * e2x + e1y * e2y) > 0.0:
            continue
        verts.append(p_cur)
    if len(verts) != 4:
        return None

    edges = []
    lens = []
    for i in range(4):
        p0, p1 = verts[i], verts[(i + 1) % 4]
        ex, ey = p1[0] - p0[0], p1[1] - p0[1]
        el = math.hypot(ex, ey)
        if el <= 1e-9:
            return None
        edges.append((ex, ey))
        lens.append(el)
    if abs(lens[0] - lens[2]) > 1e-4 * max(lens[0], lens[2]):
        return None
    if abs(lens[1] - lens[3]) > 1e-4 * max(lens[1], lens[3]):
        return None
    for i in range(4):
        e0, e1 = edges[i], edges[(i + 1) % 4]
        if abs(e0[0] * e1[0] + e0[1] * e1[1]) > 1e-4 * lens[i] * lens[(i + 1) % 4]:
            return None
    s0 = 0.5 * (lens[0] + lens[2])
    s1 = 0.5 * (lens[1] + lens[3])
    return (max(s0, s1), min(s0, s1))


def _rectangle_torsion_factors(a, b):
    """Exact Timoshenko/Roark Saint-Venant Fourier series (J, g_eff) for solid rectangle a >= b > 0."""
    r = a / b
    sum_j = 0.0
    sum_t = 0.0
    for n in (1, 3, 5, 7, 9):
        arg = 0.5 * n * math.pi * r
        th = 1.0 if arg > 20.0 else math.tanh(arg)
        inv_ch = 0.0 if arg > 350.0 else (1.0 / math.cosh(arg))
        sum_j += th / (n ** 5)
        sum_t += inv_ch / (n ** 2)
    j_val = a * (b ** 3) * (1.0 / 3.0 - (64.0 / (math.pi ** 5)) * (b / a) * sum_j)
    g_eff = b * (1.0 - (8.0 / (math.pi ** 2)) * sum_t)
    return j_val, g_eff


def _extract_face_loops_2d(face_raw, origin, u_dir, v_dir):
    """Discretize a planar face's outer wire and inner hole wires into 2D (u, v) numpy polygons."""
    import numpy as np
    from OCP.Bnd import Bnd_Box
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepTools import BRepTools_WireExplorer
    from OCP.GCPnts import GCPnts_QuasiUniformDeflection
    from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Line
    from OCP.TopAbs import TopAbs_REVERSED

    ox, oy, oz = origin
    ux, uy, uz = u_dir
    vx, vy, vz = v_dir

    fb = Bnd_Box()
    BRepBndLib.Add_s(face_raw, fb, False)
    if not fb.IsVoid():
        c0, c1 = fb.CornerMin(), fb.CornerMax()
        diag = math.sqrt((c1.X() - c0.X()) ** 2 + (c1.Y() - c0.Y()) ** 2 + (c1.Z() - c0.Z()) ** 2)
    else:
        diag = 10.0
    defl = min(0.02, max(1e-4, 0.002 * diag))

    def proj(p):
        dx, dy, dz = float(p.X()) - ox, float(p.Y()) - oy, float(p.Z()) - oz
        return (dx * ux + dy * uy + dz * uz, dx * vx + dy * vy + dz * vz)

    def wire_to_poly(wire):
        pts = []
        wexp = BRepTools_WireExplorer(wire, face_raw)
        while wexp.More():
            edge = wexp.Current()
            orient = wexp.Orientation()
            wexp.Next()
            curve = BRepAdaptor_Curve(edge)
            t0, t1 = float(curve.FirstParameter()), float(curve.LastParameter())
            if not (math.isfinite(t0) and math.isfinite(t1)):
                continue
            ctype = curve.GetType()
            if ctype == GeomAbs_Line:
                epts = [proj(curve.Value(t0)), proj(curve.Value(t1))]
            elif ctype == GeomAbs_Circle:
                # Angular sampling keeps small pinholes and fillets smooth instead of collapsing into coarse polygons.
                n = max(8, int(math.ceil(abs(t1 - t0) / math.radians(12.0))))
                epts = [proj(curve.Value(t0 + (t1 - t0) * i / n)) for i in range(n + 1)]
            else:
                disc = GCPnts_QuasiUniformDeflection(curve, defl, t0, t1)
                if disc.IsDone() and disc.NbPoints() >= 2:
                    epts = [proj(disc.Value(i)) for i in range(1, disc.NbPoints() + 1)]
                else:
                    n = 32
                    epts = [proj(curve.Value(t0 + (t1 - t0) * i / n)) for i in range(n + 1)]
            if orient == TopAbs_REVERSED:
                epts.reverse()
            if pts:
                d_head = math.hypot(pts[-1][0] - epts[0][0], pts[-1][1] - epts[0][1])
                d_tail = math.hypot(pts[-1][0] - epts[-1][0], pts[-1][1] - epts[-1][1])
                if d_tail < d_head and d_head > 1e-5:
                    epts.reverse()
                    d_head = d_tail
                if d_head < 1e-6:
                    pts.extend(epts[1:])
                else:
                    pts.extend(epts)
            else:
                pts.extend(epts)
        # Drop consecutive duplicate vertices and closing duplicate.
        clean = []
        for p in pts:
            if not clean or math.hypot(p[0] - clean[-1][0], p[1] - clean[-1][1]) > 1e-7:
                clean.append(p)
        if len(clean) > 1 and math.hypot(clean[-1][0] - clean[0][0], clean[-1][1] - clean[0][1]) <= 1e-7:
            clean.pop()
        return np.asarray(clean, dtype=np.float64)

    outer_w, inner_ws = _face_wires(face_raw)
    outer_poly = wire_to_poly(outer_w)
    hole_polys = [p for p in (wire_to_poly(w) for w in inner_ws) if len(p) >= 3]
    return outer_poly, hole_polys


def _face_alignment_angle(face_raw, outer_poly, u_dir, v_dir):
    """Dominant orthogonal wall angle (so straight webs/flanges align to the 2D grid), else principal inertia angle."""
    import numpy as np
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    edges = np.roll(outer_poly, -1, axis=0) - outer_poly
    lens = np.hypot(edges[:, 0], edges[:, 1])
    tot_len = float(np.sum(lens))
    if tot_len > 1e-9:
        ang = np.arctan2(edges[:, 1], edges[:, 0])
        # 4-fold circular mean aligns perpendicular wall families (e.g. L/T/I/C/Z sections and ribbed plates)
        # even when principal inertia axes lie diagonal to the walls (such as an equal-leg L-angle).
        c4 = float(np.sum(lens * np.cos(4.0 * ang)))
        s4 = float(np.sum(lens * np.sin(4.0 * ang)))
        if math.hypot(c4, s4) > 0.35 * tot_len:
            return 0.25 * math.atan2(s4, c4)

    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face_raw, props)
    mat = props.MatrixOfInertia()
    m = (
        (float(mat.Value(1, 1)), float(mat.Value(1, 2)), float(mat.Value(1, 3))),
        (float(mat.Value(2, 1)), float(mat.Value(2, 2)), float(mat.Value(2, 3))),
        (float(mat.Value(3, 1)), float(mat.Value(3, 2)), float(mat.Value(3, 3))),
    )

    def quad(a, b):
        return sum(a[i] * m[i][j] * b[j] for i in range(3) for j in range(3))

    Iuu = max(0.0, quad(u_dir, u_dir))
    Ivv = max(0.0, quad(v_dir, v_dir))
    Iuv = -quad(u_dir, v_dir)
    avg = 0.5 * (Iuu + Ivv)
    half_diff = 0.5 * (Iuu - Ivv)
    rad = math.hypot(half_diff, Iuv)
    if rad > 1e-3 * max(1.0, avg):
        return 0.5 * math.atan2(-Iuv, half_diff)
    if len(lens) > 0:
        idx = int(np.argmax(lens))
        if lens[idx] > 1e-9:
            return math.atan2(float(edges[idx, 1]), float(edges[idx, 0]))
    return 0.0


def _build_nonuniform_axis(all_coords, mandatory_coords, lo, hi, target_max=116):
    """Build feature-aligned graded 1D cell edges ensuring thin webs, walls, ribs, bosses, and holes get >= 4 cells."""
    import numpy as np

    span = hi - lo
    if span <= 1e-12:
        return np.array([lo, hi], dtype=np.float64)
    tol = 1e-4 * span

    def dedup(vals):
        vals = sorted(v for v in vals if lo - tol <= v <= hi + tol)
        out = []
        for v in vals:
            v = min(max(v, lo), hi)
            if not out or v - out[-1] > tol:
                out.append(v)
        return out

    raw = dedup([lo, hi] + list(all_coords))
    mand = dedup([lo, hi] + list(mandatory_coords))

    if len(raw) > 20:
        # Coalesce dense curve discretization vertices while keeping each feature's [min, max] span and distinct ribs.
        min_gap = 0.004 * span
        bp = [raw[0]]
        i = 1
        while i < len(raw) - 1:
            j = i
            while j + 1 < len(raw) - 1 and (raw[j + 1] - raw[j]) < min_gap:
                j += 1
            bp.append(raw[i])
            if j > i and raw[j] - raw[i] > tol:
                bp.append(raw[j])
            i = j + 1
        bp.append(raw[-1])
        bp = dedup(bp + mand)
        while len(bp) > 64:
            gaps = [bp[k + 1] - bp[k] for k in range(len(bp) - 1)]
            k_min = int(np.argmin(gaps))
            if k_min == 0:
                bp.pop(1)
            elif k_min == len(bp) - 2:
                bp.pop(-2)
            else:
                bp[k_min] = 0.5 * (bp[k_min] + bp[k_min + 1])
                bp.pop(k_min + 1)
    else:
        bp = raw

    n_iv = len(bp) - 1
    lens = np.array([bp[k + 1] - bp[k] for k in range(n_iv)], dtype=np.float64)
    budget = max(target_max, min(256, 4 * n_iv))
    min_per = max(4, min(8, budget // max(n_iv, 1)))
    counts = np.full(n_iv, min_per, dtype=np.int32)
    rem = max(0, budget - int(np.sum(counts)))
    if rem > 0:
        w = np.sqrt(np.maximum(lens, 1e-9))
        extra = np.floor(rem * w / np.sum(w)).astype(np.int32)
        counts += extra
        left = rem - int(np.sum(extra))
        if left > 0:
            order = np.argsort(-(lens / counts))
            for k in range(left):
                counts[order[k % n_iv]] += 1

    # Smoothly grade long intervals next to thin features so FD stencils see gentle cell-size transitions at corners.
    unif_h = lens / np.maximum(counts, 1)
    edges = [bp[0]]
    for k in range(n_iv):
        n_k = int(counts[k])
        adj_min = min(
            unif_h[k - 1] if k > 0 else unif_h[k],
            unif_h[k + 1] if k + 1 < n_iv else unif_h[k],
        )
        if n_k >= 8 and unif_h[k] > 2.0 * adj_min:
            u = np.linspace(0.0, 1.0, n_k + 1)[1:]
            s = 0.12 * u + 0.88 * 0.5 * (1.0 - np.cos(math.pi * u))
            edges.extend((bp[k] + s * lens[k]).tolist())
        else:
            edges.extend(np.linspace(bp[k], bp[k + 1], n_k + 1)[1:].tolist())
    return np.asarray(edges, dtype=np.float64)


def _solve_prandtl_face(outer_poly, hole_polys, angle_rad):
    """Solve ∇²Φ = -2 on a 2D face via feature-aligned Shortley-Weller cut cells and Bredt-Batho hole coupling.

    Returns (J, g_eff) where J is the Saint-Venant torsion constant (mm^4) and g_eff is the
    representative max wall shear gradient |∇Φ| (mm) so tau_max = |T| * g_eff / J.
    """
    import numpy as np
    from scipy import sparse
    from scipy.sparse.linalg import spsolve

    if len(outer_poly) < 3:
        return 0.0, 0.0

    ca, sa = math.cos(-angle_rad), math.sin(-angle_rad)
    rot = np.array([[ca, -sa], [sa, ca]], dtype=np.float64)
    outer_r = outer_poly @ rot.T
    holes_r = [h @ rot.T for h in hole_polys]

    def poly_signed_area(p):
        x, y = p[:, 0], p[:, 1]
        return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))

    def poly_perim(p):
        d = np.roll(p, -1, axis=0) - p
        return float(np.sum(np.hypot(d[:, 0], d[:, 1])))

    def points_in_poly(px, py, poly):
        x1, y1 = poly[:, 0], poly[:, 1]
        x2, y2 = np.roll(x1, -1), np.roll(y1, -1)
        inside = np.zeros(px.shape, dtype=bool)
        for idx in range(len(poly)):
            yi1, yi2 = y1[idx], y2[idx]
            cond = (yi1 > py) != (yi2 > py)
            if np.any(cond):
                x_int = x1[idx] + (py[cond] - yi1) * (x2[idx] - x1[idx]) / (yi2 - yi1)
                inside[cond] ^= px[cond] < x_int
        return inside

    def ray_hit_distances(x0, y0, dx, dy, poly, max_d):
        x1, y1 = poly[:, 0], poly[:, 1]
        x2, y2 = np.roll(x1, -1), np.roll(y1, -1)
        ex, ey = x2 - x1, y2 - y1
        denom = dx * ey - dy * ex
        valid_e = np.abs(denom) > 1e-12
        if not np.any(valid_e):
            return np.full(len(x0), np.inf, dtype=np.float64)
        x1v, y1v, exv, eyv, dv = x1[valid_e], y1[valid_e], ex[valid_e], ey[valid_e], denom[valid_e]
        rx = x1v[None, :] - x0[:, None]
        ry = y1v[None, :] - y0[:, None]
        t = (rx * eyv[None, :] - ry * exv[None, :]) / dv[None, :]
        u = (rx * dy - ry * dx) / dv[None, :]
        hit = (t >= -1e-9) & (t <= max_d[:, None] + 1e-7) & (u >= -1e-7) & (u <= 1.0 + 1e-7)
        return np.min(np.where(hit, np.maximum(t, 0.0), np.inf), axis=1)

    def ray_hit_scalar(x0, y0, dx, dy, polys):
        best = math.inf
        for poly in polys:
            x1, y1 = poly[:, 0], poly[:, 1]
            x2, y2 = np.roll(x1, -1), np.roll(y1, -1)
            ex, ey = x2 - x1, y2 - y1
            denom = dx * ey - dy * ex
            valid = np.abs(denom) > 1e-12
            if not np.any(valid):
                continue
            rx = x1[valid] - x0
            ry = y1[valid] - y0
            t = (rx * ey[valid] - ry * ex[valid]) / denom[valid]
            u = (rx * dy - ry * dx) / denom[valid]
            hit = (t > 1e-5) & (u >= -1e-6) & (u <= 1.0 + 1e-6)
            if np.any(hit):
                best = min(best, float(np.min(t[hit])))
        return best

    def min_dist_to_edges(pts_xy, poly):
        a = poly
        b = np.roll(poly, -1, axis=0)
        ab = b - a
        ab2 = np.sum(ab * ab, axis=1)
        best = np.full(len(pts_xy), np.inf, dtype=np.float64)
        for idx in range(len(poly)):
            l2 = ab2[idx]
            ap = pts_xy - a[idx]
            if l2 <= 1e-18:
                d2 = np.sum(ap * ap, axis=1)
            else:
                t = np.clip((ap[:, 0] * ab[idx, 0] + ap[:, 1] * ab[idx, 1]) / l2, 0.0, 1.0)
                dx_e = ap[:, 0] - t * ab[idx, 0]
                dy_e = ap[:, 1] - t * ab[idx, 1]
                d2 = dx_e * dx_e + dy_e * dy_e
            np.minimum(best, d2, out=best)
        return np.sqrt(best)

    def reentrant_corners():
        all_polys = [outer_r] + holes_r
        corners = []
        # Sharp re-entrant vertices (> 40 deg inward turn) produce a mathematical r^(-1/3) corner singularity;
        # measuring the inward corner-bisector distance gives the exact decay length without hiding small bosses
        # or misclassifying smooth polygonized circles and fillets.
        for poly, want_ccw in [(outer_r, True)] + [(h, False) for h in holes_r]:
            area = poly_signed_area(poly)
            p = poly if ((area > 0.0) == want_ccw) else poly[::-1]
            if len(p) < 3:
                continue
            v_prev = p - np.roll(p, 1, axis=0)
            v_next = np.roll(p, -1, axis=0) - p
            cross = v_prev[:, 0] * v_next[:, 1] - v_prev[:, 1] * v_next[:, 0]
            dot = v_prev[:, 0] * v_next[:, 0] + v_prev[:, 1] * v_next[:, 1]
            angles = np.arctan2(cross, dot)
            for idx in np.where(angles < -math.radians(40.0))[0]:
                lp = math.hypot(float(v_prev[idx, 0]), float(v_prev[idx, 1]))
                ln = math.hypot(float(v_next[idx, 0]), float(v_next[idx, 1]))
                if lp <= 1e-9 or ln <= 1e-9:
                    continue
                n1x, n1y = -float(v_prev[idx, 1]) / lp, float(v_prev[idx, 0]) / lp
                n2x, n2y = -float(v_next[idx, 1]) / ln, float(v_next[idx, 0]) / ln
                bx, by = n1x + n2x, n1y + n2y
                bl = math.hypot(bx, by)
                if bl <= 1e-9:
                    continue
                bx, by = bx / bl, by / bl
                vx, vy = float(p[idx, 0]), float(p[idx, 1])
                d_bis = ray_hit_scalar(vx + 1e-4 * bx, vy + 1e-4 * by, bx, by, all_polys)
                corners.append((vx, vy, d_bis if math.isfinite(d_bis) else 0.0))
        return corners

    def _weighted_percentile(vals, weights, q):
        order = np.argsort(vals)
        v = vals[order]
        w = weights[order]
        cdf = np.cumsum(w)
        total = float(cdf[-1])
        if total <= 0.0:
            return float(v[0])
        idx = int(np.searchsorted(cdf, (q / 100.0) * total))
        return float(v[min(idx, len(v) - 1)])

    def _merge_collinear(poly):
        n = len(poly)
        if n <= 3:
            return poly
        kept = []
        for i in range(n):
            p_prev, p_cur, p_next = poly[(i - 1) % n], poly[i], poly[(i + 1) % n]
            e1 = p_cur - p_prev
            e2 = p_next - p_cur
            l1 = math.hypot(float(e1[0]), float(e1[1]))
            l2 = math.hypot(float(e2[0]), float(e2[1]))
            if l1 <= 1e-9 or l2 <= 1e-9:
                continue
            cross = abs(float(e1[0] * e2[1] - e1[1] * e2[0]))
            dot = float(e1[0] * e2[0] + e1[1] * e2[1])
            if cross <= 1e-3 * l1 * l2 and dot > 0.0:
                continue
            kept.append(p_cur)
        return np.asarray(kept, dtype=np.float64) if len(kept) >= 3 else poly

    def _closed_thin_walled_analytical():
        # Slender closed single-cell tube: Bredt-Batho formula (exact even for arbitrary curved/slender hollow walls).
        if len(holes_r) != 1:
            return None
        cos_sharp = math.cos(math.radians(20.0))
        outer_m = _merge_collinear(outer_r)
        hole = _merge_collinear(holes_r[0])
        a_hole = hole_areas[0]
        p_out = poly_perim(outer_m)
        p_hole = poly_perim(hole)
        # Exclude solid flat strips with a tiny pinhole; only genuine closed tubes use Bredt-Batho.
        if a_hole <= 0.25 * area_outer or p_hole <= 0.5 * p_out:
            return None
        a_m = 0.5 * (area_outer + a_hole)
        p_m = 0.5 * (p_out + p_hole)
        t_u = face_area / max(p_m, 1e-9)

        n_h = len(hole)
        e_vec = np.roll(hole, -1, axis=0) - hole
        e_len = np.hypot(e_vec[:, 0], e_vec[:, 1])
        is_sharp = np.zeros(n_h, dtype=bool)
        for i in range(n_h):
            v_in, v_out = e_vec[(i - 1) % n_h], e_vec[i]
            l_in, l_out = float(e_len[(i - 1) % n_h]), float(e_len[i])
            if l_in > 1e-9 and l_out > 1e-9:
                if float(v_in[0] * v_out[0] + v_in[1] * v_out[1]) < cos_sharp * l_in * l_out:
                    is_sharp[i] = True

        step_max = max(t_est, 0.02 * p_hole)
        pts, ds_list = [], []
        for i in range(n_h):
            L = float(e_len[i])
            if L <= 1e-9:
                continue
            trim0 = 1.5 * t_est if is_sharp[i] else 0.0
            trim1 = 1.5 * t_est if is_sharp[(i + 1) % n_h] else 0.0
            usable = L - trim0 - trim1
            if usable <= 1e-6:
                continue
            k = max(1, int(math.ceil(usable / step_max)))
            p0 = hole[i]
            ux_e, uy_e = float(e_vec[i, 0]) / L, float(e_vec[i, 1]) / L
            sub_ds = L / k
            for m in range(k):
                s_pos = trim0 + usable * (m + 0.5) / k
                pts.append((float(p0[0]) + s_pos * ux_e, float(p0[1]) + s_pos * uy_e))
                ds_list.append(sub_ds)
        if not pts:
            for i in range(n_h):
                L = float(e_len[i])
                if L <= 1e-9:
                    continue
                mid = 0.5 * (hole[i] + hole[(i + 1) % n_h])
                pts.append((float(mid[0]), float(mid[1])))
                ds_list.append(L)

        t_min = t_u
        int_ds_over_t = p_m / max(t_u, 1e-9)
        if pts:
            t_vals = min_dist_to_edges(np.asarray(pts, dtype=np.float64), outer_m)
            ds_arr = np.asarray(ds_list, dtype=np.float64)
            valid = np.isfinite(t_vals) & (t_vals > 1e-6)
            if np.any(valid):
                tv, wv = t_vals[valid], ds_arr[valid]
                t_lo = _weighted_percentile(tv, wv, 5.0)
                t_hi = _weighted_percentile(tv, wv, 95.0)
                # Uniform wall: area/perimeter thickness avoids polygon chord-sag bias; variable walls use sampled ds/t.
                if not (t_hi - t_lo <= 0.05 * max(t_u, 1e-9) and abs(0.5 * (t_lo + t_hi) - t_u) <= 0.1 * max(t_u, 1e-9)):
                    scale_p = p_m / max(float(np.sum(wv)), 1e-9)
                    int_ds_over_t = scale_p * float(np.sum(wv / tv))
                    t_min = _weighted_percentile(tv, wv, 2.0)

        j_closed = 4.0 * a_m * a_m / max(int_ds_over_t, 1e-12)
        g_closed = j_closed / max(2.0 * a_m * t_min, 1e-12)
        return j_closed, g_closed

    area_outer = abs(poly_signed_area(outer_r))
    hole_areas = [abs(poly_signed_area(h)) for h in holes_r]
    face_area = area_outer - sum(hole_areas)
    if face_area <= 1e-12:
        return 0.0, 0.0
    perim = poly_perim(outer_r) + sum(poly_perim(h) for h in holes_r)
    t_est = 2.0 * face_area / max(perim, 1e-9)

    xmin, ymin = float(outer_r[:, 0].min()), float(outer_r[:, 1].min())
    xmax, ymax = float(outer_r[:, 0].max()), float(outer_r[:, 1].max())
    w_span, h_span = xmax - xmin, ymax - ymin
    if w_span <= 1e-9 or h_span <= 1e-9:
        return 0.0, 0.0

    if len(holes_r) == 1 and max(w_span, h_span) / max(t_est, 1e-9) > 18.0:
        tw = _closed_thin_walled_analytical()
        if tw is not None and tw[0] > 1e-12 and math.isfinite(tw[0]) and math.isfinite(tw[1]):
            return tw

    all_x = list(outer_r[:, 0])
    all_y = list(outer_r[:, 1])
    mand_x, mand_y = [], []
    for h in holes_r:
        all_x.extend(h[:, 0].tolist())
        all_y.extend(h[:, 1].tolist())
        mand_x.extend([float(h[:, 0].min()), float(h[:, 0].max())])
        mand_y.extend([float(h[:, 1].min()), float(h[:, 1].max())])

    x_edges = _build_nonuniform_axis(all_x, mand_x, xmin, xmax, target_max=116)
    y_edges = _build_nonuniform_axis(all_y, mand_y, ymin, ymax, target_max=116)
    xs = 0.5 * (x_edges[:-1] + x_edges[1:])
    ys = 0.5 * (y_edges[:-1] + y_edges[1:])
    dx = x_edges[1:] - x_edges[:-1]
    dy = y_edges[1:] - y_edges[:-1]
    nx, ny = len(xs), len(ys)
    xx, yy = np.meshgrid(xs, ys, indexing="ij")

    in_outer = points_in_poly(xx, yy, outer_r)
    cell_kind = np.full((nx, ny), -1, dtype=np.int32)
    cell_kind[in_outer] = 0
    for k, hpoly in enumerate(holes_r, start=1):
        cell_kind[in_outer & points_in_poly(xx, yy, hpoly)] = k

    solid_ij = np.argwhere(cell_kind == 0)
    n_solid = len(solid_ij)
    if n_solid == 0:
        return 0.0, 0.0

    idx_map = np.full((nx, ny), -1, dtype=np.int32)
    idx_map[solid_ij[:, 0], solid_ij[:, 1]] = np.arange(n_solid, dtype=np.int32)
    si, sj = solid_ij[:, 0], solid_ij[:, 1]
    sx, sy = xs[si], ys[sj]
    sdx, sdy = dx[si], dy[sj]

    ck_pad = np.pad(cell_kind, 1, mode="constant", constant_values=-1)
    id_pad = np.pad(idx_map, 1, mode="constant", constant_values=-1)

    step_xm = np.where(si > 0, sx - xs[np.maximum(si - 1, 0)], sdx)
    step_xp = np.where(si < nx - 1, xs[np.minimum(si + 1, nx - 1)] - sx, sdx)
    step_ym = np.where(sj > 0, sy - ys[np.maximum(sj - 1, 0)], sdy)
    step_yp = np.where(sj < ny - 1, ys[np.minimum(sj + 1, ny - 1)] - sy, sdy)
    dirs = ((-1, 0, step_xm, sdx), (1, 0, step_xp, sdx), (0, -1, step_ym, sdy), (0, 1, step_yp, sdy))
    nbr_kind, nbr_id, nbr_d = [], [], []
    n_holes_raw = len(holes_r)
    for di, dj, step_d, cell_h in dirs:
        nk = ck_pad[si + 1 + di, sj + 1 + dj]
        nid = id_pad[si + 1 + di, sj + 1 + dj]
        nd = step_d.copy()
        b_outer = nk == -1
        if np.any(b_outer):
            d_hit = ray_hit_distances(sx[b_outer], sy[b_outer], float(di), float(dj), outer_r, step_d[b_outer])
            nd[b_outer] = np.maximum(np.where(np.isfinite(d_hit), d_hit, 0.5 * cell_h[b_outer]), 0.05 * cell_h[b_outer])
        for k in range(1, n_holes_raw + 1):
            b_h = nk == k
            if np.any(b_h):
                d_hit = ray_hit_distances(sx[b_h], sy[b_h], float(di), float(dj), holes_r[k - 1], step_d[b_h])
                nd[b_h] = np.maximum(np.where(np.isfinite(d_hit), d_hit, 0.5 * cell_h[b_h]), 0.05 * cell_h[b_h])
        nbr_kind.append(nk)
        nbr_id.append(nid)
        nbr_d.append(nd)

    # Filter out microscopic sub-grid holes with zero adjacent solid cells so the sparse system stays nonsingular.
    active_orig = []
    hole_remap = np.full(n_holes_raw + 1, -1, dtype=np.int32)
    for k in range(1, n_holes_raw + 1):
        if any(np.any(nk == k) for nk in nbr_kind):
            hole_remap[k] = len(active_orig)
            active_orig.append(k - 1)
    n_holes = len(active_orig)

    s_range = np.arange(n_solid, dtype=np.int32)
    diag = np.zeros(n_solid, dtype=np.float64)
    row_chunks, col_chunks, val_chunks = [], [], []

    for a_idx, b_idx, h_perp_arr in ((0, 1, sdy), (2, 3, sdx)):
        d_a, d_b = nbr_d[a_idx], nbr_d[b_idx]
        scale = 2.0 / (d_a + d_b)
        for cur, opp in ((a_idx, b_idx), (b_idx, a_idx)):
            nk, nid, d = nbr_kind[cur], nbr_id[cur], nbr_d[cur]
            c = scale / d
            diag -= c
            m_sol = nk == 0
            if np.any(m_sol):
                row_chunks.append(s_range[m_sol])
                col_chunks.append(nid[m_sol])
                val_chunks.append(c[m_sol])
            m_hole = nk > 0
            if np.any(m_hole):
                h_vars = n_solid + hole_remap[nk[m_hole]]
                row_chunks.append(s_range[m_hole])
                col_chunks.append(h_vars)
                val_chunks.append(c[m_hole])
                # Bredt-Batho circulation integral: quadratic outward normal derivative from hole into solid.
                d_cur = d[m_hole]
                d_opp = nbr_d[opp][m_hole]
                d_tot = d_cur + d_opp
                denom = d_cur * d_tot * d_opp
                h_perp = h_perp_arr[m_hole]
                c_i = (d_tot * d_tot / denom) * h_perp
                c_opp = (-d_cur * d_cur / denom) * h_perp
                c_ck = (-(d_tot * d_tot - d_cur * d_cur) / denom) * h_perp
                row_chunks.append(h_vars)
                col_chunks.append(s_range[m_hole])
                val_chunks.append(c_i)
                row_chunks.append(h_vars)
                col_chunks.append(h_vars)
                val_chunks.append(c_ck)
                opp_k = nbr_kind[opp][m_hole]
                opp_id = nbr_id[opp][m_hole]
                o_sol = opp_k == 0
                if np.any(o_sol):
                    row_chunks.append(h_vars[o_sol])
                    col_chunks.append(opp_id[o_sol])
                    val_chunks.append(c_opp[o_sol])
                o_hole = opp_k > 0
                if np.any(o_hole):
                    row_chunks.append(h_vars[o_hole])
                    col_chunks.append(n_solid + hole_remap[opp_k[o_hole]])
                    val_chunks.append(c_opp[o_hole])

    row_chunks.append(s_range)
    col_chunks.append(s_range)
    val_chunks.append(diag)

    n_tot = n_solid + n_holes
    rhs = np.zeros(n_tot, dtype=np.float64)
    rhs[:n_solid] = -2.0
    active_areas = np.array([hole_areas[idx] for idx in active_orig], dtype=np.float64)
    if n_holes > 0:
        rhs[n_solid:] = -2.0 * active_areas

    mat_a = sparse.csc_matrix(
        (np.concatenate(val_chunks), (np.concatenate(row_chunks), np.concatenate(col_chunks))),
        shape=(n_tot, n_tot),
    )
    sol = spsolve(mat_a, rhs)
    if not np.all(np.isfinite(sol)):
        return 0.0, 0.0
    phi = sol[:n_solid]
    c_holes = sol[n_solid:]

    cell_area = sdx * sdy
    disc_area = float(np.sum(cell_area))
    area_scale = face_area / max(disc_area, 1e-12)
    j_val = 2.0 * float(np.sum(phi * cell_area)) * area_scale
    if n_holes > 0:
        j_val += 2.0 * float(np.sum(c_holes * active_areas))
    if j_val <= 1e-12:
        return 0.0, 0.0

    is_bdy = (nbr_kind[0] != 0) | (nbr_kind[1] != 0) | (nbr_kind[2] != 0) | (nbr_kind[3] != 0)
    if not np.any(is_bdy):
        return 0.0, 0.0
    bdy_xy = np.column_stack((sx[is_bdy], sy[is_bdy]))
    bdy_phi = phi[is_bdy]
    bdy_h = np.minimum(sdx[is_bdy], sdy[is_bdy])
    d_min = min_dist_to_edges(bdy_xy, outer_r)
    phi_wall = np.zeros(len(bdy_xy), dtype=np.float64)
    for act_i, orig_k in enumerate(active_orig):
        d_h = min_dist_to_edges(bdy_xy, holes_r[orig_k])
        closer = d_h < d_min
        d_min[closer] = d_h[closer]
        phi_wall[closer] = c_holes[act_i]

    # Exclude sliver boundary cells too close to a slanted edge (where Shortley-Weller ray clamping inflates phi/d).
    well_cond = d_min >= 0.25 * bdy_h
    if int(np.sum(well_cond)) >= 4:
        bdy_xy = bdy_xy[well_cond]
        bdy_phi = bdy_phi[well_cond]
        phi_wall = phi_wall[well_cond]
        d_min = d_min[well_cond]
        bdy_h = bdy_h[well_cond]
    d_safe = np.maximum(d_min, 0.1 * bdy_h)
    grads = np.abs((bdy_phi - phi_wall) / d_safe + d_min)

    corners = reentrant_corners()
    if corners:
        keep = np.ones(len(bdy_xy), dtype=bool)
        # Cap the corner-singularity exclusion at 0.5 * t_est so a bisector shooting across a central boss
        # or thick junction cannot mask the true peak stress on the boss or between closely spaced ribs.
        r_cap = 0.5 * t_est
        for vx, vy, d_bis in corners:
            dist = np.hypot(bdy_xy[:, 0] - vx, bdy_xy[:, 1] - vy)
            r_exc = min(d_bis, r_cap) if d_bis > 0.0 else r_cap
            keep &= dist > np.maximum(2.5 * bdy_h, r_exc)
        g_eff = float(np.max(grads[keep])) if np.any(keep) else float(np.percentile(grads, 95))
    else:
        g_eff = float(np.max(grads))
    return j_val, g_eff


def _saint_venant_torsion_shear(sec, torsion_nmm, cache=None):
    """Saint-Venant maximum torsional shear stress (MPa) via exact, thin-walled, or 2D Prandtl PDE solvers."""
    t_abs = abs(float(torsion_nmm))
    if t_abs <= 1e-12:
        return 0.0

    raw_faces = getattr(sec, "_raw_faces", ())
    if not raw_faces:
        return t_abs * _section_outer_radius(sec) / max(sec.polar, 1e-12)

    perim = _section_perimeter(raw_faces)
    sig = (sec.faces, round(sec.area, 4), round(sec.I1, 4), round(sec.I2, 4), round(perim, 3), sec.inner_loops)
    if cache is not None and sig in cache:
        j_val, g_eff = cache[sig]
        return (t_abs * g_eff / j_val) if j_val > 1e-12 else 0.0

    origin = getattr(sec, "_centroid_raw", None) or sec.centroid or (0.0, 0.0, 0.0)
    u_dir, v_dir = sec.u_dir, sec.v_dir
    j_val = 0.0
    g_eff = 0.0

    if len(raw_faces) == 1:
        face0 = raw_faces[0]
        outer_w, inner_ws = _face_wires(face0)
        # Fast Path 1: exact solid circle or concentric circular annulus.
        outer_circ = _wire_as_circle(outer_w, face0, origin, u_dir, v_dir)
        if outer_circ is not None:
            cu0, cv0, r_out = outer_circ
            if len(inner_ws) == 0:
                j_val = sec.polar if sec.polar > 1e-12 else (0.5 * math.pi * (r_out ** 4))
                g_eff = r_out
            elif len(inner_ws) == 1:
                inner_circ = _wire_as_circle(inner_ws[0], face0, origin, u_dir, v_dir)
                if inner_circ is not None:
                    cu1, cv1, r_in = inner_circ
                    if math.hypot(cu1 - cu0, cv1 - cv0) <= 1e-4 * max(1.0, r_out) and r_in < r_out:
                        j_val = sec.polar if sec.polar > 1e-12 else (0.5 * math.pi * (r_out ** 4 - r_in ** 4))
                        g_eff = r_out

        # Fast Path 2: exact single solid rectangle (axis-aligned or arbitrarily rotated).
        if j_val <= 1e-12 and len(inner_ws) == 0:
            rect = _wire_as_rectangle(outer_w, face0, origin, u_dir, v_dir)
            if rect is not None:
                j_val, g_eff = _rectangle_torsion_factors(rect[0], rect[1])

    # General Path: Bredt-Batho (slender closed tubes) or feature-aligned non-uniform 2D Prandtl PDE.
    if j_val <= 1e-12:
        j_sum = 0.0
        g_max = 0.0
        for rf in raw_faces:
            try:
                outer_poly, hole_polys = _extract_face_loops_2d(rf, origin, u_dir, v_dir)
                if len(outer_poly) < 3:
                    continue
                ang = _face_alignment_angle(rf, outer_poly, u_dir, v_dir)
                jf, gf = _solve_prandtl_face(outer_poly, hole_polys, ang)
                if jf > 1e-12 and math.isfinite(jf) and math.isfinite(gf):
                    j_sum += jf
                    if gf > g_max:
                        g_max = gf
            except Exception:
                continue
        if j_sum > 1e-12:
            j_val, g_eff = j_sum, g_max

    if j_val <= 1e-12:
        j_val = max(sec.polar, 1e-12)
        g_eff = _section_outer_radius(sec)

    if cache is not None:
        cache[sig] = (j_val, g_eff)
    return t_abs * g_eff / j_val


def _has_disjoint_transverse_clamps(clamp_specs, sec, min_span):
    """True when clamp regions span multiple supports separated transversely in the cut plane."""
    if len(clamp_specs) < 2:
        return False
    thresh = max(0.5, 0.05 * min_span)
    u_dir, v_dir = sec.u_dir, sec.v_dir
    projs = []
    for spec in clamp_specs:
        c = spec["center"]
        cu, cv = _dot3(c, u_dir), _dot3(c, v_dir)
        bb = spec.get("bbox")
        if bb is not None and len(bb) == 6:
            xs = (bb[0], bb[3])
            ys = (bb[1], bb[4])
            zs = (bb[2], bb[5])
            us = [_dot3((x, y, z), u_dir) for x in xs for y in ys for z in zs]
            vs = [_dot3((x, y, z), v_dir) for x in xs for y in ys for z in zs]
            projs.append((cu, cv, (min(us), max(us), min(vs), max(vs))))
        else:
            projs.append((cu, cv, None))
    for i in range(len(projs)):
        cu_i, cv_i, bb_i = projs[i]
        for j in range(i + 1, len(projs)):
            cu_j, cv_j, bb_j = projs[j]
            if bb_i is not None and bb_j is not None:
                du = max(0.0, bb_j[0] - bb_i[1], bb_i[0] - bb_j[1])
                dv = max(0.0, bb_j[2] - bb_i[3], bb_i[2] - bb_j[3])
                sep = math.hypot(du, dv)
            else:
                sep = math.hypot(cu_i - cu_j, cv_i - cv_j)
            if sep > thresh:
                return True
    return False


def _is_split_path_indeterminate(sec, clamp_specs, min_span, m_bend, moment_nmm, v_vec, shear_n):
    """True when a cut crosses disconnected faces (e.g. portal legs) where beam theory across air is invalid."""
    if sec.faces <= 1:
        return False
    if _has_disjoint_transverse_clamps(clamp_specs, sec, min_span):
        return True
    if moment_nmm > 1e-6 or shear_n > 1e-6:
        if moment_nmm > 1e-6:
            bu = _dot3(m_bend, sec.u_dir) / moment_nmm
            bv = _dot3(m_bend, sec.v_dir) / moment_nmm
        else:
            vu = _dot3(v_vec, sec.u_dir) / shear_n
            vv = _dot3(v_vec, sec.v_dir) / shear_n
            bu, bv = -vv, vu
        i_comb = bu * bu * sec.Iuu + bv * bv * sec.Ivv - 2.0 * bu * bv * sec.Iuv
        own_Iuu, own_Ivv, own_Iuv = getattr(sec, "_own_moments", (sec.Iuu, sec.Ivv, sec.Iuv))
        i_own = bu * bu * own_Iuu + bv * bv * own_Ivv - 2.0 * bu * bv * own_Iuv
        if i_comb > 1.5 * max(i_own, 1e-12):
            return True
    return False


def _clamp_axis_bounds(clamp_specs, coord):
    lo = float("inf")
    hi = float("-inf")
    for spec in clamp_specs:
        bb = spec.get("bbox")
        if bb is not None and len(bb) == 6:
            xs = (bb[0], bb[3])
            ys = (bb[1], bb[4])
            zs = (bb[2], bb[5])
            for x in xs:
                for y in ys:
                    for z in zs:
                        v = coord((x, y, z))
                        if v < lo:
                            lo = v
                        if v > hi:
                            hi = v
        else:
            v = coord(spec["center"])
            if v < lo:
                lo = v
            if v > hi:
                hi = v
    return lo, hi


def _eval_section_loads(sec, active_load_list, free_dir, s_z_eff, s_shear_eff, torsion_cache):
    """Compute axial, shear, principal bending, torsion, and interaction index on `sec` for `active_load_list`."""
    f_tot = [0.0, 0.0, 0.0]
    m_tot = [0.0, 0.0, 0.0]
    for _, lp, fv in active_load_list:
        f_tot[0] += fv[0]
        f_tot[1] += fv[1]
        f_tot[2] += fv[2]
        arm = _sub3(lp, sec.centroid)
        m = _cross3(arm, fv)
        m_tot[0] += m[0]
        m_tot[1] += m[1]
        m_tot[2] += m[2]

    f_vec = (f_tot[0], f_tot[1], f_tot[2])
    m_vec = (m_tot[0], m_tot[1], m_tot[2])
    axial_n = _dot3(f_vec, free_dir)
    v_vec = (f_vec[0] - axial_n * free_dir[0], f_vec[1] - axial_n * free_dir[1], f_vec[2] - axial_n * free_dir[2])
    shear_n = _norm3(v_vec)
    torsion_nmm = _dot3(m_vec, free_dir)
    m_bend = (
        m_vec[0] - torsion_nmm * free_dir[0],
        m_vec[1] - torsion_nmm * free_dir[1],
        m_vec[2] - torsion_nmm * free_dir[2],
    )
    moment_nmm = _norm3(m_bend)

    # Decompose in-plane bending moment onto principal axes (e1, e2) with exact signed tension fiber.
    sign_n = 1.0 if _dot3(free_dir, sec.normal) >= 0.0 else -1.0
    theta = math.radians(sec.principal_angle_deg)
    ct, st = math.cos(theta), math.sin(theta)
    u, v = sec.u_dir, sec.v_dir
    e1 = (ct * u[0] + st * v[0], ct * u[1] + st * v[1], ct * u[2] + st * v[2])
    e2 = (-st * u[0] + ct * v[0], -st * u[1] + ct * v[1], -st * u[2] + ct * v[2])
    m1 = _dot3(m_bend, e1)
    m2 = _dot3(m_bend, e2)

    c_xi_p = (-sign_n * m2 / sec.I2) if sec.I2 > 1e-12 else 0.0
    c_eta_p = (sign_n * m1 / sec.I1) if sec.I1 > 1e-12 else 0.0
    coeff_u = c_xi_p * ct - c_eta_p * st
    coeff_v = c_xi_p * st + c_eta_p * ct
    max_bend_mpa = sec._max_linear(coeff_u, coeff_v)

    tension_mpa = max(0.0, axial_n / sec.area + max_bend_mpa)
    direct_shear_mpa = shear_n / sec.area
    torsion_shear_mpa = _saint_venant_torsion_shear(sec, torsion_nmm, torsion_cache)
    shear_mpa = direct_shear_mpa + torsion_shear_mpa
    index = math.hypot(tension_mpa / s_z_eff, shear_mpa / s_shear_eff)

    sl = {
        "area": _r(sec.area, 4),
        "centroid": sec.centroid,
        "I1": _r(sec.I1, 4),
        "I2": _r(sec.I2, 4),
        "Z1": _r(sec.Z1, 4),
        "Z2": _r(sec.Z2, 4),
        "axial_n": _r(axial_n, 4),
        "shear_n": _r(shear_n, 4),
        "moment_nmm": _r(moment_nmm, 4),
        "torsion_nmm": _r(torsion_nmm, 4),
        "tension_mpa": _r(tension_mpa, 4),
        "torsion_shear_mpa": _r(torsion_shear_mpa, 4),
        "shear_mpa": _r(shear_mpa, 4),
        "interaction_index": _r(index, 5),
    }
    return sl, m_bend, moment_nmm, v_vec, shear_n


def _split_free_solids(part, plane_origin, free_dir):
    """Clip `part` to the clamp-free half-space (`Keep.TOP` of plane normal `free_dir`) and return non-empty solids."""
    import build123d as bd

    cut_plane = bd.Plane(origin=plane_origin, z_dir=bd.Vector(*free_dir))
    free_half = part.split(cut_plane, keep=bd.Keep.TOP)
    solids = []

    def gather(obj):
        if obj is None:
            return
        if isinstance(obj, (list, tuple)):
            for item in obj:
                gather(item)
        elif hasattr(obj, "solids"):
            for sol in obj.solids():
                try:
                    if abs(float(sol.volume)) > 1e-7:
                        solids.append(sol)
                except Exception:
                    solids.append(sol)

    gather(free_half)
    return solids


def _point_to_solid_distance(solid, pt):
    """Exact 3D Euclidean distance from point `pt` to `solid` (0.0 on boundary or interior)."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.gp import gp_Pnt

    vtx = BRepBuilderAPI_MakeVertex(gp_Pnt(float(pt[0]), float(pt[1]), float(pt[2]))).Vertex()
    ex = BRepExtrema_DistShapeShape(solid.wrapped, vtx)
    if ex.IsDone() and ex.NbSolution() >= 1:
        return float(ex.Value())
    return float("inf")


def _scan_axis(part, load_pairs, clamp_specs, axis_spec, samples, s_z_eff, s_shear_eff, queries, torsion_cache=None):
    _, slice_arg, origin, axis_dir = axis_spec
    s_min, s_max = _part_axis_extent(part, origin, axis_dir)
    part_span = s_max - s_min
    if part_span <= 1e-9:
        return [], False, "clamps_straddle"

    part_bb = part.bounding_box()
    pos_spans = [s for s in (float(part_bb.size.X), float(part_bb.size.Y), float(part_bb.size.Z)) if s > 1e-6]
    min_span = min(pos_spans) if pos_spans else part_span

    def coord(pt):
        return _dot3(_sub3(pt, origin), axis_dir)

    c_min, c_max = _clamp_axis_bounds(clamp_specs, coord)
    load_coords = [(coord(lp), lp, fv) for lp, fv in load_pairs]
    sep_tol = max(1e-6, 1e-3 * part_span)
    pos_loads = [sc for sc, _, _ in load_coords if sc > c_max + sep_tol]
    neg_loads = [sc for sc, _, _ in load_coords if sc < c_min - sep_tol]
    if not pos_loads and not neg_loads:
        # Clamps straddle all loads or share the same coordinate along this axis: statically indeterminate.
        return [], False, "clamps_straddle"

    eps = min(0.05, 0.002 * part_span)
    intervals = []
    if neg_loads:
        lo = max(min(neg_loads), s_min + eps)
        hi = min(c_min - eps, s_max - eps)
        if hi < lo:
            mid = 0.5 * (max(min(neg_loads), s_min) + min(c_min, s_max))
            if s_min < mid < c_min:
                intervals.append((-1.0, mid, mid))
        else:
            intervals.append((-1.0, lo, hi))
    if pos_loads:
        lo = max(c_max + eps, s_min + eps)
        hi = min(max(pos_loads), s_max - eps)
        if hi < lo:
            mid = 0.5 * (max(c_max, s_min) + min(max(pos_loads), s_max))
            if c_max < mid < s_max:
                intervals.append((1.0, mid, mid))
        else:
            intervals.append((1.0, lo, hi))
    if not intervals:
        return [], False, "clamps_straddle"

    n_samples = max(1, int(samples))
    station_specs = []
    if len(intervals) == 1:
        side_sign, lo, hi = intervals[0]
        if n_samples == 1 or abs(hi - lo) <= 1e-9:
            station_specs.append((side_sign, 0.5 * (lo + hi)))
        else:
            step = (hi - lo) / (n_samples - 1)
            for i in range(n_samples):
                station_specs.append((side_sign, lo + i * step))
    else:
        lengths = [max(hi - lo, 1e-9) for _, lo, hi in intervals]
        total_len = sum(lengths)
        counts = [max(1, int(round(n_samples * l / total_len))) for l in lengths]
        while sum(counts) > n_samples and max(counts) > 1:
            idx_max = 0 if counts[0] >= counts[1] else 1
            counts[idx_max] -= 1
        while sum(counts) < n_samples:
            idx_min = 0 if counts[0] <= counts[1] else 1
            counts[idx_min] += 1
        for (side_sign, lo, hi), cnt in zip(intervals, counts):
            if cnt == 1 or abs(hi - lo) <= 1e-9:
                station_specs.append((side_sign, 0.5 * (lo + hi)))
            else:
                step = (hi - lo) / (cnt - 1)
                for i in range(cnt):
                    station_specs.append((side_sign, lo + i * step))

    slices = []
    any_loaded = False
    branch_delta = min(1e-3, 0.25 * eps)
    for side_sign, s in station_specs:
        sec = queries.section_info(part, s, slice_arg)
        if sec.empty or sec.area <= 1e-9 or sec.centroid is None:
            continue

        # Gather all loads on the clamp-free side of cut `s` (never skipping zero-net-force couples).
        free_dir = (side_sign * axis_dir[0], side_sign * axis_dir[1], side_sign * axis_dir[2])
        active_load_list = []
        for sc, lp, fv in load_coords:
            if side_sign > 0.0:
                if sc <= c_max + 1e-9 or sc < s - 1e-6:
                    continue
            else:
                if sc >= c_min - 1e-9 or sc > s + 1e-6:
                    continue
            active_load_list.append((sc, lp, fv))

        if not active_load_list:
            slices.append(
                {
                    "offset": _r(s, 4),
                    "area": _r(sec.area, 4),
                    "centroid": sec.centroid,
                    "I1": _r(sec.I1, 4),
                    "I2": _r(sec.I2, 4),
                    "Z1": _r(sec.Z1, 4),
                    "Z2": _r(sec.Z2, 4),
                    "axial_n": 0.0,
                    "shear_n": 0.0,
                    "moment_nmm": 0.0,
                    "torsion_nmm": 0.0,
                    "tension_mpa": 0.0,
                    "torsion_shear_mpa": 0.0,
                    "shear_mpa": 0.0,
                    "interaction_index": 0.0,
                }
            )
            continue

        any_loaded = True
        if sec.faces > 1:
            if _has_disjoint_transverse_clamps(clamp_specs, sec, min_span):
                return [], False, "split_path"
            plane_origin = (
                origin[0] + s * axis_dir[0],
                origin[1] + s * axis_dir[1],
                origin[2] + s * axis_dir[2],
            )
            try:
                free_solids = _split_free_solids(part, plane_origin, free_dir)
            except Exception:
                free_solids = []

            if len(free_solids) > 1:
                # Independent cantilever branches (e.g. a fork): isolate each loaded branch with its own cross-section.
                by_solid = [[] for _ in free_solids]
                for item in active_load_list:
                    _, lp, _ = item
                    dists = [_point_to_solid_distance(sol, lp) for sol in free_solids]
                    order = sorted(range(len(dists)), key=lambda idx: dists[idx])
                    if dists[order[1]] <= dists[order[0]] + 1e-3:
                        return [], False, "split_path"
                    by_solid[order[0]].append(item)

                branch_slices = []
                for sol, branch_loads in zip(free_solids, by_solid):
                    if not branch_loads:
                        continue
                    sec_j = queries.section_info(sol, s + side_sign * branch_delta, slice_arg)
                    if sec_j.empty or sec_j.area <= 1e-9 or sec_j.centroid is None:
                        sec_j = queries.section_info(sol, s, slice_arg)
                    if sec_j.empty or sec_j.area <= 1e-9 or sec_j.centroid is None:
                        return [], False, "split_path"
                    sl_j, m_bend_j, moment_j, v_vec_j, shear_j = _eval_section_loads(
                        sec_j, branch_loads, free_dir, s_z_eff, s_shear_eff, torsion_cache
                    )
                    if sec_j.faces > 1 and _is_split_path_indeterminate(
                        sec_j, clamp_specs, min_span, m_bend_j, moment_j, v_vec_j, shear_j
                    ):
                        return [], False, "split_path"
                    branch_slices.append({"offset": _r(s, 4), **sl_j})

                if not branch_slices:
                    return [], False, "split_path"
                slices.append(_pick_weakest(branch_slices))
                continue

        sl, m_bend, moment_nmm, v_vec, shear_n = _eval_section_loads(
            sec, active_load_list, free_dir, s_z_eff, s_shear_eff, torsion_cache
        )
        if sec.faces > 1 and _is_split_path_indeterminate(sec, clamp_specs, min_span, m_bend, moment_nmm, v_vec, shear_n):
            return [], False, "split_path"
        slices.append({"offset": _r(s, 4), **sl})
    if not slices or not any_loaded:
        return [], False, "clamps_straddle"
    return slices, True, None


def _pick_weakest(slices):
    if not slices:
        return None
    return max(
        slices,
        key=lambda sl: (sl["interaction_index"], sl["tension_mpa"], sl["shear_mpa"], -sl["area"]),
    )


class LayerStatics:
    """Solver-free per-layer beam/section statics scan and print-orientation ranking."""

    def __init__(
        self,
        *,
        axis,
        material,
        sustained,
        determinate,
        slices,
        weakest,
        orientations,
        assumption,
        clamp_point,
        clamp_points,
        loads,
        warnings,
    ):
        self.axis = axis
        self.material = material
        self.sustained = bool(sustained)
        self.determinate = bool(determinate)
        self.slices = slices
        self.weakest = weakest
        self.orientations = orientations
        self.assumption = assumption
        self.clamp_point = clamp_point
        self.clamp_points = clamp_points
        self.loads = loads
        self.warnings = list(warnings)

    def to_dict(self):
        return {
            "axis": self.axis,
            "material": self.material,
            "sustained": self.sustained,
            "determinate": self.determinate,
            "clamp_point": [round(float(x), 4) for x in self.clamp_point],
            "clamp_points": [[round(float(x), 4) for x in cp] for cp in self.clamp_points],
            "loads": [
                {"point": [round(float(x), 4) for x in p], "force": [round(float(x), 4) for x in f]}
                for p, f in self.loads
            ],
            "slices": [
                {**sl, "centroid": list(sl["centroid"])}
                for sl in self.slices
            ],
            "weakest": ({**self.weakest, "centroid": list(self.weakest["centroid"])} if self.weakest else None),
            "orientations": [
                {**o, "normal": list(o["normal"])}
                for o in self.orientations
            ],
            "warnings": list(self.warnings),
            "assumption": self.assumption,
        }

    def __str__(self):
        best = next((o for o in self.orientations if o.get("recommended")), None)
        best_txt = (
            f"; best axis: {best['axis']} (index {best['interaction_index']:g})"
            if best and best.get("interaction_index") is not None
            else "; no determinate orientation axis"
        )
        if not self.determinate:
            if any("disconnected multi-support/portal" in w for w in self.warnings):
                reason_txt = "cuts disconnected multi-support/portal legs"
            else:
                reason_txt = "clamps do not separate from loads"
            return f"layer_statics(axis={self.axis}, {self.material['id']}): indeterminate along {self.axis} ({reason_txt}){best_txt}"
        if not self.weakest:
            return f"layer_statics(axis={self.axis}, {self.material['id']}): no non-empty slices{best_txt}"
        w = self.weakest
        idx = w["interaction_index"]
        sf_txt = f", SF {round(1.0 / idx, 2):g}" if idx > 1e-9 else ""
        return (
            f"layer_statics(axis={self.axis}, {self.material['id']}): weakest at {self.axis}={w['offset']:g} mm "
            f"(tension {w['tension_mpa']:g} MPa, shear {w['shear_mpa']:g} MPa, index {idx:g}{sf_txt}){best_txt}"
        )

    def __repr__(self):
        return f"LayerStatics({self})"


def layer_statics(
    part,
    *,
    load_point=None,
    force=None,
    clamp_point=None,
    loads=None,
    case=None,
    axis="z",
    samples=15,
    material="PLA",
    sustained=False,
) -> LayerStatics:
    """Solver-free beam/section statics scan along a layer normal axis using exact OCCT `section_info` moments.

    Slices `part` across the determinate span(s) separating `clamp_point` (a single point/face, a list of points/faces,
    or the base extreme along `axis`) from `load_point` (or multiple `loads=[{"point": ..., "force": ...}]`, or declared
    `clamp()`/`load()` marks selected by `case`). Computes cross-layer axial tension, direct + Saint-Venant torsional
    shear (`torsion_shear_mpa`, `shear_mpa` — exact formulas for circles/annuli and rectangles, Bredt-Batho for
    slender single-cell closed tubes, and a feature-aligned non-uniform 2D Prandtl PDE solver for open, ribbed,
    multi-cell, and mixed profiles), principal bending stress, interlayer interaction index, and a ranked comparison of
    determinate `"x"`, `"y"`, and `"z"` print orientations. Axes where clamps straddle or are coplanar with loads, or
    where a cut spans disconnected multi-support/portal legs, are marked `determinate=False` (`interaction_index=None`)
    and never recommended with a fake `0.0`. Refuses unsupported materials (including elastomers such as TPU/TPE) with
    `ValueError`.
    Example: `st = layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x"); echo(statics=st)`
    """
    try:
        from _cad_runner import queries, supports
    except ImportError:
        import queries
        import supports

    queries._wrapped_shape(part, "layer_statics(part, ...)")

    mat = supports.material_mechanical(material)
    if not mat.get("supported", True):
        raise ValueError(
            f"layer_statics: unsupported material {material!r} ({mat['name']}): {mat['notes']}"
        )

    # Resolve loads and optional clamps from explicit args or declared clamp()/load() marks.
    load_pairs = []
    inferred_clamps = []
    if loads is not None:
        for item in loads:
            if isinstance(item, dict):
                pt = _clean_point3(item["point"], "layer_statics(loads.point)")
                fv = tuple(_clean_vec3(item["force"], "layer_statics(loads.force)"))
            elif isinstance(item, (list, tuple)) and len(item) == 2:
                pt = _clean_point3(item[0], "layer_statics(loads[0])")
                fv = tuple(_clean_vec3(item[1], "layer_statics(loads[1])"))
            else:
                raise ValueError("layer_statics: each entry in loads must be {'point': ..., 'force': ...} or (point, force)")
            load_pairs.append((pt, fv))
    if load_point is not None or force is not None:
        if load_point is None or force is None:
            raise ValueError("layer_statics: provide both load_point and force")
        load_pairs.append((_clean_point3(load_point, "layer_statics(load_point)"), tuple(_clean_vec3(force, "layer_statics(force)"))))

    if not load_pairs or (case is not None and clamp_point is None):
        case_name = str(case).strip() if case else None
        if case_name is None and _declared:
            case_name = _declared[0]["case"]
        matching = [e for e in _declared if e["case"] == case_name] if case_name else []
        collect_loads = not load_pairs
        for e in matching:
            if collect_loads and e["kind"] == "load":
                regs = e.get("regions", [])
                valid_regs = [r for r in regs if r.get("center") and len(r["center"]) == 3]
                if len(valid_regs) > 1:
                    # Keep multi-region loads (e.g. load([tipA, tipB], F) across multi-prong forks or slotted plates)
                    # anchored on their individual targets instead of averaging to a mid-air point. Weight by area
                    # only when every target reports a positive area; mixed face + contact-hardware loads split evenly.
                    areas = [
                        float(r["area"]) if (r.get("area") is not None and float(r["area"]) > 0.0) else 0.0
                        for r in valid_regs
                    ]
                    if all(a > 0.0 for a in areas):
                        tot_a = sum(areas)
                        weights = [a / tot_a for a in areas]
                    else:
                        weights = [1.0 / len(valid_regs)] * len(valid_regs)
                    fv = tuple(e["vector"])
                    for reg, w_r in zip(valid_regs, weights):
                        rc = reg["center"]
                        load_pairs.append(
                            ((float(rc[0]), float(rc[1]), float(rc[2])), (fv[0] * w_r, fv[1] * w_r, fv[2] * w_r))
                        )
                else:
                    c = _regions_center(regs)
                    if c is not None:
                        load_pairs.append((c, tuple(e["vector"])))
            elif e["kind"] == "clamp":
                for reg in e.get("regions", []):
                    c = reg.get("center")
                    if c and len(c) == 3:
                        inferred_clamps.append(
                            {"center": (float(c[0]), float(c[1]), float(c[2])), "bbox": reg.get("bbox")}
                        )
    if not load_pairs:
        raise ValueError("layer_statics: provide load_point and force, loads=[...], or declare clamp()/load() marks first")

    axis_spec = _resolve_axis(axis)
    axis_label, slice_arg, origin, axis_dir = axis_spec

    if clamp_point is not None:
        resolved_clamps = _extract_clamp_specs(clamp_point, "layer_statics(clamp_point)")
    elif inferred_clamps:
        resolved_clamps = inferred_clamps
    else:
        # Infer clamp at the base extreme of `part` along the requested axis (farthest from mean load position).
        s_min, s_max = _part_axis_extent(part, origin, axis_dir)
        mean_load_s = sum(_dot3(_sub3(lp, origin), axis_dir) for lp, _ in load_pairs) / len(load_pairs)
        s_base = s_min if abs(mean_load_s - s_min) >= abs(mean_load_s - s_max) else s_max
        eps = min(0.05, 0.002 * max(s_max - s_min, 1e-6))
        probe_s = (s_min + eps) if s_base == s_min else (s_max - eps)
        base_sec = queries.section_info(part, probe_s, slice_arg)
        if not base_sec.empty and base_sec.centroid is not None:
            # Project the base slice centroid onto the exact s_base plane so lever arms start at the part's end face.
            delta = s_base - _dot3(_sub3(base_sec.centroid, origin), axis_dir)
            base_pt = (
                base_sec.centroid[0] + delta * axis_dir[0],
                base_sec.centroid[1] + delta * axis_dir[1],
                base_sec.centroid[2] + delta * axis_dir[2],
            )
        else:
            bb_c = part.bounding_box().center()
            c3 = (float(bb_c.X), float(bb_c.Y), float(bb_c.Z))
            delta = s_base - _dot3(_sub3(c3, origin), axis_dir)
            base_pt = (c3[0] + delta * axis_dir[0], c3[1] + delta * axis_dir[1], c3[2] + delta * axis_dir[2])
        resolved_clamps = [{"center": base_pt, "bbox": None}]

    clamp_pts = [spec["center"] for spec in resolved_clamps]
    mean_clamp = tuple(sum(p[i] for p in clamp_pts) / len(clamp_pts) for i in range(3))

    factor = float(mat["sustained_factor"]) if sustained else 1.0
    s_z_base = mat["yield_z_mpa"] if mat["yield_z_mpa"] is not None else mat["yield_xy_mpa"]
    s_shear_base = mat["shear_z_mpa"] if mat["shear_z_mpa"] is not None else (mat["yield_xy_mpa"] / math.sqrt(3.0))
    s_z_eff = max(1e-6, float(s_z_base) * factor)
    s_shear_eff = max(1e-6, float(s_shear_base) * factor)

    torsion_cache = {}
    slices, determinate, req_reason = _scan_axis(
        part, load_pairs, resolved_clamps, axis_spec, samples, s_z_eff, s_shear_eff, queries, torsion_cache
    )
    weakest = _pick_weakest(slices) if determinate else None

    # Rank X, Y, Z build-plate layer normal orientations using the same 3D clamps & loads.
    orient_rows = []
    split_path_axes = []
    if req_reason == "split_path" and axis_label not in ("x", "y", "z"):
        split_path_axes.append(axis_label)
    for ax in ("x", "y", "z"):
        if ax == axis_label:
            ax_det = determinate
            ax_weakest = weakest
            ax_norm = axis_dir
            ax_reason = req_reason
        else:
            spec = _resolve_axis(ax)
            ax_norm = spec[3]
            ax_slices, ax_det, ax_reason = _scan_axis(
                part, load_pairs, resolved_clamps, spec, samples, s_z_eff, s_shear_eff, queries, torsion_cache
            )
            ax_weakest = _pick_weakest(ax_slices) if ax_det else None
        if ax_reason == "split_path":
            split_path_axes.append(ax)
        if ax_det and ax_weakest is not None:
            idx = ax_weakest["interaction_index"]
            orient_rows.append(
                {
                    "axis": ax,
                    "normal": ax_norm,
                    "determinate": True,
                    "peak_tension_mpa": ax_weakest["tension_mpa"],
                    "peak_shear_mpa": ax_weakest["shear_mpa"],
                    "interaction_index": idx,
                    "safety_factor": round(1.0 / idx, 3) if idx > 1e-9 else None,
                    "weakest_offset": ax_weakest["offset"],
                    "recommended": False,
                }
            )
        else:
            orient_rows.append(
                {
                    "axis": ax,
                    "normal": ax_norm,
                    "determinate": False,
                    "peak_tension_mpa": None,
                    "peak_shear_mpa": None,
                    "interaction_index": None,
                    "safety_factor": None,
                    "weakest_offset": None,
                    "recommended": False,
                }
            )
    # Lowest determinate interlayer stress index wins; indeterminate axes never win with a fake 0.0.
    tie_pref = {"z": 0, "y": 1, "x": 2}
    orient_rows.sort(
        key=lambda r: (
            0 if r["determinate"] else 1,
            r["interaction_index"] if r["determinate"] else float("inf"),
            r["peak_tension_mpa"] if r["determinate"] else float("inf"),
            r["peak_shear_mpa"] if r["determinate"] else float("inf"),
            tie_pref[r["axis"]],
        )
    )
    any_determinate = bool(orient_rows and orient_rows[0]["determinate"])
    if any_determinate:
        orient_rows[0]["recommended"] = True

    warn_list = []
    if not determinate:
        if req_reason == "split_path":
            warn_list.append(
                f"Axis '{axis_label}' cuts disconnected multi-support/portal legs (statically indeterminate); needs 3D FEA (check_load, with Labs enabled in Settings)."
            )
        else:
            warn_list.append(
                f"Axis '{axis_label}' is statically indeterminate (clamps straddle or are coplanar with loads); needs 3D FEA (check_load, with Labs enabled in Settings)."
            )
    if not any_determinate:
        import warnings

        if split_path_axes:
            axes_str = ", ".join(f"'{a}'" for a in split_path_axes)
            noun = "axis" if len(split_path_axes) == 1 else "axes"
            verb = "cuts" if len(split_path_axes) == 1 else "cut"
            msg = (
                f"layer_statics: {noun} {axes_str} {verb} disconnected multi-support/portal legs and no coordinate axis is "
                "statically determinate; no orientation recommended — needs 3D FEA (check_load, with Labs enabled in Settings)."
            )
        else:
            msg = (
                "layer_statics: no coordinate axis cleanly separates clamps from loads "
                "(statically indeterminate); no orientation recommended — needs 3D FEA (check_load, with Labs enabled in Settings)."
            )
        warn_list.append(msg)
        warnings.warn(msg, UserWarning, stacklevel=2)

    return LayerStatics(
        axis=axis_label,
        material=mat,
        sustained=sustained,
        determinate=determinate,
        slices=slices,
        weakest=weakest,
        orientations=orient_rows,
        assumption=_STATICS_ASSUMPTION,
        clamp_point=mean_clamp,
        clamp_points=clamp_pts,
        loads=load_pairs,
        warnings=warn_list,
    )
