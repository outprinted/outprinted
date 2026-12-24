# Build-time structural boundary condition marks (clamp, load) exposed as runner
# builtins and serialized into MADE metadata so check_load and the simulation
# viewport match declared fixtures and forces onto the final mesh faces.
import math

_declared = []


def begin():
    """Reset declared load and clamp marks before executing a build123d program."""
    _declared.clear()


def _clean_vec3(v, name):
    if hasattr(v, "X") and hasattr(v, "Y") and hasattr(v, "Z"):
        vals = (float(v.X), float(v.Y), float(v.Z))
    elif isinstance(v, (list, tuple)) and len(v) == 3:
        vals = (float(v[0]), float(v[1]), float(v[2]))
    else:
        raise ValueError(f"{name}: expected a 3D vector (fx, fy, fz), got {v!r}")
    if not all(math.isfinite(x) for x in vals):
        raise ValueError(f"{name}: vector components must be finite numbers")
    return [round(x, 4) for x in vals]


def _extract_faces(target):
    """Collect geometric face descriptors (center, normal, area, bbox) from a Face, ShapeList, Solid/Part, or 3D point."""
    import build123d as bd

    if isinstance(target, (list, tuple)) and len(target) == 3 and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in target):
        pt = [round(float(x), 4) for x in target]
        return [{"kind": "point", "center": pt}]
    if hasattr(target, "X") and hasattr(target, "Y") and hasattr(target, "Z") and not hasattr(target, "faces"):
        pt = [round(float(target.X), 4), round(float(target.Y), 4), round(float(target.Z), 4)]
        return [{"kind": "point", "center": pt}]

    items = list(target) if isinstance(target, (list, tuple, bd.ShapeList)) else [target]
    faces = []
    for item in items:
        if isinstance(item, bd.Face):
            faces.append(item)
        elif hasattr(item, "faces"):
            item_faces = list(item.faces())
            # When given a whole Solid/Part (e.g. a bought screw), mark its bounding box so contact faces match.
            if hasattr(item, "solids") and list(item.solids()):
                bb = item.bounding_box()
                c = item.center()
                return [
                    {
                        "kind": "contact",
                        "center": [round(float(c.X), 4), round(float(c.Y), 4), round(float(c.Z), 4)],
                        "bbox": [
                            round(float(bb.min.X), 4),
                            round(float(bb.min.Y), 4),
                            round(float(bb.min.Z), 4),
                            round(float(bb.max.X), 4),
                            round(float(bb.max.Y), 4),
                            round(float(bb.max.Z), 4),
                        ],
                    }
                ]
            faces.extend(item_faces)
    out = []
    for f in faces:
        try:
            c = f.center()
            n = f.normal_at(c)
            bb = f.bounding_box()
            area = abs(float(f.area))
            out.append(
                {
                    "kind": "face",
                    "center": [round(float(c.X), 4), round(float(c.Y), 4), round(float(c.Z), 4)],
                    "normal": [round(float(n.X), 5), round(float(n.Y), 5), round(float(n.Z), 5)],
                    "area": round(area, 4),
                    "bbox": [
                        round(float(bb.min.X), 4),
                        round(float(bb.min.Y), 4),
                        round(float(bb.min.Z), 4),
                        round(float(bb.max.X), 4),
                        round(float(bb.max.Y), 4),
                        round(float(bb.max.Z), 4),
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
        vec = [round(-n[0] * mag, 4), round(-n[1] * mag, 4), round(-n[2] * mag, 4)]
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
