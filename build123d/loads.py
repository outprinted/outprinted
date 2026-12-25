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
            # When given a whole Solid/Part (e.g. a bought screw), record its bounding box so contact faces match.
            bb = item.bounding_box()
            c = item.center()
            out.append(
                {
                    "kind": "contact",
                    "center": [_r(c.X, 4), _r(c.Y, 4), _r(c.Z, 4)],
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


def clamp(target, *, label=None, case="Default", radius=None, part=None):
    """Declare a fixed structural clamp (zero displacement) on one or more faces, a point, or a bought-part contact patch.

    Used by `check_load` and the interactive simulation viewport. Returns `target` unchanged so calls can be chained.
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

    `force` is either a 3D vector `(fx, fy, fz)` in Newtons or a scalar magnitude in Newtons (pushed inward along
    the face's inward normal). Optional limits (`max_deflection` mm, `safety_factor`, `sustained=True`, `material`)
    guide `check_load` and the simulation HUD. Returns `target` unchanged.
    Example: `load(bracket.faces().sort_by(Axis.X)[-1], (0, 0, -49), label="5 kg shelf", max_deflection=1.0)`
    """
    regions = _extract_faces(target)
    if not regions:
        import warnings

        warnings.warn(f"load({label or case}): target matched no faces or geometry", UserWarning, stacklevel=2)
    if isinstance(force, (int, float)) and not isinstance(force, bool):
        mag = float(force)
        if not math.isfinite(mag) or mag == 0:
            raise ValueError("load: scalar force magnitude must be a finite non-zero number (N)")
        n = next((r["normal"] for r in regions if "normal" in r), [0.0, 0.0, 1.0])
        vec = [_r(-n[0] * mag, 4), _r(-n[1] * mag, 4), _r(-n[2] * mag, 4)]
    else:
        vec = _clean_vec3(force, "load")
        if math.hypot(*vec) <= 0:
            raise ValueError("load: force vector must be non-zero")
    entry = {
        "kind": "load",
        "case": str(case or "Default").strip() or "Default",
        "label": str(label).strip() if label else "",
        "vector": vec,
        "regions": regions,
    }
    if radius is not None and math.isfinite(float(radius)) and float(radius) > 0:
        entry["radius"] = round(float(radius), 4)
    if part is not None:
        entry["part"] = str(part).strip() if isinstance(part, str) else getattr(part, "label", "") or ""
    if max_deflection is not None and math.isfinite(float(max_deflection)) and float(max_deflection) > 0:
        entry["maxDeflectionMm"] = round(float(max_deflection), 4)
    if safety_factor is not None and math.isfinite(float(safety_factor)) and float(safety_factor) > 0:
        entry["requiredSafetyFactor"] = round(float(safety_factor), 4)
    if sustained:
        entry["sustained"] = True
    if material:
        entry["material"] = str(material).strip()
    _declared.append(entry)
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


def _scan_axis(part, load_pairs, clamp_pt, axis_spec, samples, s_z_eff, s_shear_eff, queries):
    _, slice_arg, origin, axis_dir = axis_spec
    s_min, s_max = _part_axis_extent(part, origin, axis_dir)
    part_span = s_max - s_min
    if part_span <= 1e-9:
        return []

    def coord(pt):
        return _dot3(_sub3(pt, origin), axis_dir)

    s_clamp = coord(clamp_pt)
    load_coords = [(coord(lp), lp, fv) for lp, fv in load_pairs]
    sep_loads = [abs(sc - s_clamp) for sc, _, _ in load_coords]
    has_separation = bool(sep_loads) and max(sep_loads) > 1e-3 * part_span

    eps = min(0.05, 0.002 * part_span)
    if has_separation:
        s_lo = max(min(s_clamp, min(sc for sc, _, _ in load_coords)), s_min + eps)
        s_hi = min(max(s_clamp, max(sc for sc, _, _ in load_coords)), s_max - eps)
        if s_hi <= s_lo:
            s_lo, s_hi = s_min + eps, s_max - eps
    else:
        s_lo, s_hi = s_min + eps, s_max - eps

    n_samples = max(1, int(samples))
    if n_samples == 1 or abs(s_hi - s_lo) <= 1e-9:
        stations = [0.5 * (s_lo + s_hi)]
    else:
        step = (s_hi - s_lo) / (n_samples - 1)
        stations = [s_lo + i * step for i in range(n_samples)]

    slices = []
    for s in stations:
        sec = queries.section_info(part, s, slice_arg)
        if sec.empty or sec.area <= 1e-9 or sec.centroid is None:
            continue

        # Gather all loads on the free side of cut `s` (strictly separated from `s_clamp`).
        f_tot = [0.0, 0.0, 0.0]
        m_tot = [0.0, 0.0, 0.0]
        side_sign = 1.0 if s >= s_clamp else -1.0
        free_dir = (side_sign * axis_dir[0], side_sign * axis_dir[1], side_sign * axis_dir[2])
        active_loads = 0
        if has_separation:
            for sc, lp, fv in load_coords:
                if side_sign * (sc - s_clamp) <= 1e-9:
                    continue
                if side_sign * (sc - s) < -1e-6:
                    continue
                active_loads += 1
                f_tot[0] += fv[0]
                f_tot[1] += fv[1]
                f_tot[2] += fv[2]
                arm = _sub3(lp, sec.centroid)
                m = _cross3(arm, fv)
                m_tot[0] += m[0]
                m_tot[1] += m[1]
                m_tot[2] += m[2]

        if active_loads == 0:
            axial_n = 0.0
            shear_n = 0.0
            moment_nmm = 0.0
            torsion_nmm = 0.0
            tension_mpa = 0.0
            shear_mpa = 0.0
            index = 0.0
        else:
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
            shear_mpa = shear_n / sec.area
            index = math.hypot(tension_mpa / s_z_eff, shear_mpa / s_shear_eff)

        slices.append(
            {
                "offset": _r(s, 4),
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
                "shear_mpa": _r(shear_mpa, 4),
                "interaction_index": _r(index, 5),
            }
        )
    return slices


def _pick_weakest(slices):
    if not slices:
        return None
    return max(
        slices,
        key=lambda sl: (sl["interaction_index"], sl["tension_mpa"], sl["shear_mpa"], -sl["area"]),
    )


class LayerStatics:
    """Solver-free per-layer beam/section statics scan and print-orientation ranking."""

    def __init__(self, *, axis, material, sustained, slices, weakest, orientations, assumption, clamp_point, loads):
        self.axis = axis
        self.material = material
        self.sustained = bool(sustained)
        self.slices = slices
        self.weakest = weakest
        self.orientations = orientations
        self.assumption = assumption
        self.clamp_point = clamp_point
        self.loads = loads

    def to_dict(self):
        return {
            "axis": self.axis,
            "material": self.material,
            "sustained": self.sustained,
            "clamp_point": [round(float(x), 4) for x in self.clamp_point],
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
            "assumption": self.assumption,
        }

    def __str__(self):
        best = self.orientations[0] if self.orientations else None
        best_txt = f"; best axis: {best['axis']} (index {best['interaction_index']:g})" if best else ""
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

    Slices `part` across the span between `clamp_point` (or the base extreme along `axis`) and `load_point`
    (or multiple `loads=[{"point": ..., "force": ...}]`, or declared `clamp()`/`load()` marks selected by `case`).
    Computes cross-layer axial tension, shear, principal bending stress, interlayer interaction index, and a
    ranked comparison of `"x"`, `"y"`, and `"z"` print orientations.
    Example: `st = layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x"); echo(statics=st)`
    """
    try:
        from _cad_runner import queries, supports
    except ImportError:
        import queries
        import supports

    queries._wrapped_shape(part, "layer_statics(part, ...)")

    # Resolve loads and optional clamp from explicit args or declared clamp()/load() marks.
    load_pairs = []
    inferred_clamp = None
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

    if not load_pairs:
        case_name = str(case).strip() if case else None
        if case_name is None and _declared:
            case_name = _declared[0]["case"]
        matching = [e for e in _declared if e["case"] == case_name] if case_name else []
        for e in matching:
            if e["kind"] == "load":
                c = _regions_center(e.get("regions", []))
                if c is not None:
                    load_pairs.append((c, tuple(e["vector"])))
            elif e["kind"] == "clamp" and inferred_clamp is None:
                inferred_clamp = _regions_center(e.get("regions", []))
        if not load_pairs:
            raise ValueError("layer_statics: provide load_point and force, loads=[...], or declare clamp()/load() marks first")

    axis_spec = _resolve_axis(axis)
    axis_label, slice_arg, origin, axis_dir = axis_spec

    if clamp_point is not None:
        resolved_clamp = _clean_point3(clamp_point, "layer_statics(clamp_point)")
    elif inferred_clamp is not None:
        resolved_clamp = inferred_clamp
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
            resolved_clamp = (
                base_sec.centroid[0] + delta * axis_dir[0],
                base_sec.centroid[1] + delta * axis_dir[1],
                base_sec.centroid[2] + delta * axis_dir[2],
            )
        else:
            bb_c = part.bounding_box().center()
            c3 = (float(bb_c.X), float(bb_c.Y), float(bb_c.Z))
            delta = s_base - _dot3(_sub3(c3, origin), axis_dir)
            resolved_clamp = (c3[0] + delta * axis_dir[0], c3[1] + delta * axis_dir[1], c3[2] + delta * axis_dir[2])

    mat = supports.material_mechanical(material)
    factor = float(mat["sustained_factor"]) if sustained else 1.0
    s_z_base = mat["yield_z_mpa"] if mat["yield_z_mpa"] is not None else mat["yield_xy_mpa"]
    s_shear_base = mat["shear_z_mpa"] if mat["shear_z_mpa"] is not None else (mat["yield_xy_mpa"] / math.sqrt(3.0))
    s_z_eff = max(1e-6, float(s_z_base) * factor)
    s_shear_eff = max(1e-6, float(s_shear_base) * factor)

    slices = _scan_axis(part, load_pairs, resolved_clamp, axis_spec, samples, s_z_eff, s_shear_eff, queries)
    weakest = _pick_weakest(slices)

    # Rank X, Y, Z build-plate layer normal orientations using the same 3D clamp & loads.
    orient_rows = []
    for ax in ("x", "y", "z"):
        if ax == axis_label:
            ax_slices = slices
            ax_weakest = weakest
            ax_norm = axis_dir
        else:
            spec = _resolve_axis(ax)
            ax_norm = spec[3]
            ax_slices = _scan_axis(part, load_pairs, resolved_clamp, spec, samples, s_z_eff, s_shear_eff, queries)
            ax_weakest = _pick_weakest(ax_slices)
        peak_t = ax_weakest["tension_mpa"] if ax_weakest else 0.0
        peak_s = ax_weakest["shear_mpa"] if ax_weakest else 0.0
        idx = ax_weakest["interaction_index"] if ax_weakest else 0.0
        orient_rows.append(
            {
                "axis": ax,
                "normal": ax_norm,
                "peak_tension_mpa": peak_t,
                "peak_shear_mpa": peak_s,
                "interaction_index": idx,
                "safety_factor": round(1.0 / idx, 3) if idx > 1e-9 else None,
                "weakest_offset": ax_weakest["offset"] if ax_weakest else None,
                "recommended": False,
            }
        )
    # Lowest interlayer stress index wins; prefer Z (natural bed orientation) on exact ties.
    tie_pref = {"z": 0, "y": 1, "x": 2}
    orient_rows.sort(key=lambda r: (r["interaction_index"], r["peak_tension_mpa"], r["peak_shear_mpa"], tie_pref[r["axis"]]))
    if orient_rows:
        orient_rows[0]["recommended"] = True

    return LayerStatics(
        axis=axis_label,
        material=mat,
        sustained=sustained,
        slices=slices,
        weakest=weakest,
        orientations=orient_rows,
        assumption=_STATICS_ASSUMPTION,
        clamp_point=resolved_clamp,
        loads=load_pairs,
    )
