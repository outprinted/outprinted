# Progressive HLR assembly guide renderer: generates per-step vector SVGs
# (prior fitted solids in grey, newly added parts in black pulled along their
# insertion axis, dashed landing trajectories, and lettered callout balloons)
# plus per-part isometric thumbnails directly from OpenCascade B-Rep solids.
import math
import re
from html import escape

from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepLib import BRepLib
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.HLRAlgo import HLRAlgo_Projector
from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape
from OCP.TopAbs import TopAbs_EDGE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

from _cad_runner import blueprint


_VIEWS = {
    "iso": ((1.0, -1.0, 0.85), (1.0, 1.0, 0.0)),
    "below": ((1.0, -1.0, -0.85), (1.0, 1.0, 0.0)),
}


def _norm(v):
    m = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    return (v[0] / m, v[1] / m, v[2] / m) if m > 1e-9 else (0.0, 0.0, 1.0)


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _camera_basis(view_name):
    z_raw, x_raw = _VIEWS.get(view_name, _VIEWS["iso"])
    zdir = _norm(z_raw)
    # Match gp_Ax2's local projection plane by orthogonalizing xdir against zdir.
    dot_xz = _dot(x_raw, zdir)
    x_orth = (x_raw[0] - dot_xz * zdir[0], x_raw[1] - dot_xz * zdir[1], x_raw[2] - dot_xz * zdir[2])
    xdir = _norm(x_orth)
    ydir = _norm(_cross(zdir, xdir))
    return zdir, xdir, ydir


def _project_pt(pt, xdir, ydir):
    return (_dot(pt, xdir), _dot(pt, ydir))


def _bbox_of(shapes):
    box = Bnd_Box()
    for sh in shapes:
        BRepBndLib.Add_s(sh, box)
    if box.IsVoid():
        return (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    lo = box.CornerMin()
    hi = box.CornerMax()
    return (lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z())


def _center_of(shapes):
    x0, y0, z0, x1, y1, z1 = _bbox_of(shapes)
    return ((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5)


def _extent_of(shapes):
    x0, y0, z0, x1, y1, z1 = _bbox_of(shapes)
    return (x1 - x0, y1 - y0, z1 - z0)


def _box_gap_sq(a, b):
    dx = max(0.0, a[0] - b[3], b[0] - a[3])
    dy = max(0.0, a[1] - b[4], b[1] - a[4])
    dz = max(0.0, a[2] - b[5], b[2] - a[5])
    return dx * dx + dy * dy + dz * dz


def _translate_shape(shape, vec):
    if abs(vec[0]) < 1e-6 and abs(vec[1]) < 1e-6 and abs(vec[2]) < 1e-6:
        return shape
    trsf = gp_Trsf()
    trsf.SetTranslation(gp_Vec(vec[0], vec[1], vec[2]))
    return BRepBuilderAPI_Transform(shape, trsf, True).Shape()


def _letter(index):
    out = ""
    n = index
    while True:
        out = chr(ord("A") + (n % 26)) + out
        n = n // 26 - 1
        if n < 0:
            break
    return out


def _classify_bought(name, specs, press_fit):
    """Classify bought hardware into (prep_before_mating, order_rank, verb, note) using specs.kind first."""
    kind = str((specs or {}).get("kind", "")).strip().lower()
    n = name.lower()
    if "heat-set" in kind or re.search(r"\bheat[- ]?set|threaded insert\b", n):
        return (True, 0, "Press in", "Use a soldering iron tip; press flush and let cool before assembling.")
    if press_fit:
        return (True, 1, "Press in", "Press squarely until flush with the seat before joining parts.")
    if re.search(r"\bbearing\b|\b608\b", n):
        return (False, 1, "Press in", "Press squarely until flush with the seat.")
    if re.search(r"\brod\b|\bshaft\b|\baxle\b|\bmotor\b|\bmagnet\b", n):
        return (False, 1, "Fit", f"Install {name} in place.")
    if kind in ("shcs", "bhcs", "fhcs", "hex bolt", "set screw") or re.search(r"\bscrew|\bbolt|\bshcs|\bbhcs|\bfhcs\b", n):
        return (False, 2, "Fasten with", "Thread all screws snug first, then tighten evenly.")
    if kind in ("hex nut", "flange nut", "washer") or re.search(r"\bnut\b|\bwasher\b", n):
        return (False, 2, "Fit", f"Seat {name} in place.")
    if re.search(r"\bfoot|\bfeet|\bpad|\badhesive\b", n):
        return (False, 3, "Stick on", "Wipe the underside clean first so the adhesive holds.")
    return (False, 2, "Fit", f"Install {name} in place.")


def _pull_vector(inst_shapes, base_center, base_diag, explode_vec):
    """Insertion pull-back vector for a newly fitted part, preferring exploded() direction."""
    standoff = max(16.0, min(46.0, base_diag * 0.24))
    if explode_vec is not None:
        mag = math.sqrt(explode_vec[0] ** 2 + explode_vec[1] ** 2 + explode_vec[2] ** 2)
        if mag > 1.0:
            scale = min(mag, standoff * 1.35) / mag
            return (explode_vec[0] * scale, explode_vec[1] * scale, explode_vec[2] * scale)
    c = _center_of(inst_shapes)
    dx, dy, dz = c[0] - base_center[0], c[1] - base_center[1], c[2] - base_center[2]
    if abs(dx) + abs(dy) + abs(dz) < 1e-3:
        return (0.0, 0.0, standoff)
    nx, ny, nz = _norm((dx, dy, dz))
    if abs(nz) > 0.65:
        return (0.0, 0.0, math.copysign(standoff, nz))
    return (nx * standoff, ny * standoff, nz * standoff)


def _edges_to_svg(edges, to_svg, scale, *, stroke, width, dash=None):
    parts = []
    extra = f' stroke-dasharray="{dash}"' if dash else ""
    for edge in edges:
        item = blueprint._edge_svg(edge, to_svg, scale)
        if item is None:
            continue
        kind, payload = item
        if kind == "circle":
            cx, cy, r = payload
            parts.append(f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r:.2f}" fill="none" stroke="{stroke}" stroke-width="{width}"{extra}/>')
        else:
            parts.append(f'<path d="{payload}" fill="none" stroke="{stroke}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"{extra}/>')
    return "".join(parts)


def _edge_bounds_2d(edges):
    from OCP.BRepAdaptor import BRepAdaptor_Curve

    xs, ys = [], []
    for edge in edges:
        c = BRepAdaptor_Curve(edge)
        t0, t1 = c.FirstParameter(), c.LastParameter()
        if not (math.isfinite(t0) and math.isfinite(t1)):
            continue
        for i in range(9):
            p = c.Value(t0 + (t1 - t0) * i / 8.0)
            xs.append(p.X())
            ys.append(p.Y())
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def _visible_edges_of(h2s, shape):
    edges = []
    for comp in (h2s.VCompound(shape), h2s.OutLineVCompound(shape)):
        if comp is None or comp.IsNull():
            continue
        BRepLib.BuildCurves3d_s(comp)
        exp = TopExp_Explorer(comp, TopAbs_EDGE)
        while exp.More():
            edges.append(TopoDS.Edge(exp.Current()))
            exp.Next()
    return edges


def _project_scene_hlr(prior_shapes, new_shapes, zdir, xdir):
    """Run one HLR pass across every shape in the step so foreground parts occlude background ones."""
    hlr = HLRBRep_Algo()
    for sh in prior_shapes:
        hlr.Add(sh)
    for sh in new_shapes:
        hlr.Add(sh)
    ax = gp_Ax2(gp_Pnt(0.0, 0.0, 0.0), gp_Dir(*zdir), gp_Dir(*xdir))
    hlr.Projector(HLRAlgo_Projector(ax))
    hlr.Update()
    hlr.Hide()
    h2s = HLRBRep_HLRToShape(hlr)

    prior_vis = []
    for sh in prior_shapes:
        prior_vis.extend(_visible_edges_of(h2s, sh))
    new_vis = []
    for sh in new_shapes:
        new_vis.extend(_visible_edges_of(h2s, sh))
    return prior_vis, new_vis


def _render_item_svg(shapes, label, size=116):
    zdir, xdir, _ = _camera_basis("iso")
    _, vis_all = _project_scene_hlr([], shapes, zdir, xdir)
    bounds = _edge_bounds_2d(vis_all)
    aria = escape(label, quote=True)
    if bounds is None:
        return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" aria-label="{aria}"></svg>'
    min_x, min_y, max_x, max_y = bounds
    span_x = max(max_x - min_x, 1e-3)
    span_y = max(max_y - min_y, 1e-3)
    pad = 12.0
    scale = min((size - 2 * pad) / span_x, (size - 2 * pad) / span_y)
    ox = (size - span_x * scale) * 0.5 - min_x * scale
    oy = (size + span_y * scale) * 0.5 + min_y * scale
    to_svg = lambda x, y: (ox + x * scale, oy - y * scale)
    drawn = _edges_to_svg(vis_all, to_svg, scale, stroke="#111827", width="1.35")
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" aria-label="{aria}">{drawn}</svg>'


def _render_step_svg(step_num, prior_shapes, new_entries, view_name="iso", width=680, height=500):
    zdir, xdir, ydir = _camera_basis(view_name)

    moved_new = []
    trails_2d = []
    balloon_anchors = {}
    for entry in new_entries:
        moved = [_translate_shape(sh, entry["pull"]) for sh in entry["shapes"]]
        moved_new.extend(moved)
        seat_c = _center_of(entry["shapes"])
        pulled_c = (seat_c[0] + entry["pull"][0], seat_c[1] + entry["pull"][1], seat_c[2] + entry["pull"][2])
        p_seat = _project_pt(seat_c, xdir, ydir)
        p_pull = _project_pt(pulled_c, xdir, ydir)
        if math.hypot(p_pull[0] - p_seat[0], p_pull[1] - p_seat[1]) > 0.5:
            trails_2d.append((p_seat, p_pull))
        letter = entry["letter"]
        prev = balloon_anchors.get(letter)
        if prev is None or p_pull[1] > prev[1]:
            balloon_anchors[letter] = p_pull

    prior_vis, new_vis = _project_scene_hlr(prior_shapes, moved_new, zdir, xdir)
    bounds = _edge_bounds_2d(prior_vis + new_vis)
    if bounds is None:
        return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="Assembly step {step_num}"></svg>'
    min_x, min_y, max_x, max_y = bounds
    for p_seat, p_pull in trails_2d:
        min_x = min(min_x, p_seat[0], p_pull[0])
        max_x = max(max_x, p_seat[0], p_pull[0])
        min_y = min(min_y, p_seat[1], p_pull[1])
        max_y = max(max_y, p_seat[1], p_pull[1])

    pad_x = 84.0
    pad_y = 56.0
    span_x = max(max_x - min_x, 1e-3)
    span_y = max(max_y - min_y, 1e-3)
    scale = min((width - 2 * pad_x) / span_x, (height - 2 * pad_y) / span_y)
    ox = (width - span_x * scale) * 0.5 - min_x * scale
    oy = (height + span_y * scale) * 0.5 + min_y * scale
    to_svg = lambda x, y: (ox + x * scale, oy - y * scale)

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="Assembly step {step_num}">',
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>',
        f'<text x="26" y="54" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="38" font-weight="700" fill="#111827">{step_num}</text>',
    ]

    if prior_vis:
        parts.append('<g class="prior-parts">')
        parts.append(_edges_to_svg(prior_vis, to_svg, scale, stroke="#b4b9c2", width="0.95"))
        parts.append("</g>")

    if trails_2d:
        parts.append('<g class="trails">')
        for p_seat, p_pull in trails_2d:
            sx, sy = to_svg(p_seat[0], p_seat[1])
            px, py = to_svg(p_pull[0], p_pull[1])
            parts.append(f'<line x1="{px:.1f}" y1="{py:.1f}" x2="{sx:.1f}" y2="{sy:.1f}" stroke="#4b5563" stroke-width="1.25" stroke-dasharray="5 4"/>')
            parts.append(f'<circle cx="{sx:.1f}" cy="{sy:.1f}" r="2.6" fill="#4b5563"/>')
        parts.append("</g>")

    if new_vis:
        parts.append('<g class="new-parts">')
        parts.append(_edges_to_svg(new_vis, to_svg, scale, stroke="#111827", width="1.55"))
        parts.append("</g>")

    # Place lettered callouts along the nearest side margin and nudge vertically to avoid overlap.
    placed = []
    mid_x = width * 0.5
    sorted_anchors = sorted(balloon_anchors.items(), key=lambda kv: to_svg(kv[1][0], kv[1][1])[1])
    for letter, anchor in sorted_anchors:
        ax, ay = to_svg(anchor[0], anchor[1])
        side = -1 if ax < mid_x else 1
        bx = max(48.0, ax - 54.0) if side < 0 else min(width - 48.0, ax + 54.0)
        by = max(46.0, min(height - 36.0, ay - 22.0))
        for prev_x, prev_y in placed:
            if abs(bx - prev_x) < 38.0 and abs(by - prev_y) < 36.0:
                by = min(height - 34.0, prev_y + 38.0)
        placed.append((bx, by))
        parts.append(f'<line x1="{ax:.1f}" y1="{ay:.1f}" x2="{bx:.1f}" y2="{by:.1f}" stroke="#374151" stroke-width="1.05"/>')
        parts.append(f'<circle cx="{ax:.1f}" cy="{ay:.1f}" r="2.2" fill="#111827"/>')
        parts.append(f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="14.5" fill="#ffffff" stroke="#111827" stroke-width="1.5"/>')
        parts.append(
            f'<text x="{bx:.1f}" y="{by + 4.8:.1f}" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13.5" font-weight="700" fill="#111827">{escape(letter, quote=True)}</text>',
        )

    parts.append("</svg>")
    return "".join(parts)


def _host_printed_group(bought_grp, printed_groups):
    """Find the printed piece group whose bounding box sits closest to `bought_grp` (for pre-assembly inserts)."""
    if not printed_groups:
        return None
    b_boxes = [_bbox_of(inst["shapes"]) for inst in bought_grp["instances"]]
    best_grp = printed_groups[0]
    best_score = float("inf")
    for p_grp in printed_groups:
        p_boxes = [_bbox_of(inst["shapes"]) for inst in p_grp["instances"]]
        # Average minimum box gap from each hardware instance to its nearest instance of p_grp.
        score = sum(min(_box_gap_sq(bb, pb) for pb in p_boxes) for bb in b_boxes) / max(1, len(b_boxes))
        if score < best_score:
            best_score = score
            best_grp = p_grp
    return best_grp


def render_assembly_guide(printed_instances, bought_instances, *, title="Part"):
    """
    Build a progressive HLR assembly guide dict from printed and post-print bought solid instances.

    Each instance dict carries:
      - `name`: display label (identical labels share one kit letter)
      - `shapes`: list of OCP TopoDS_Shape solids in at-rest world coordinates
      - `explode`: optional (dx, dy, dz) translation vector from `exploded()`
      - `kind`: "printed" or "bought"
      - `specs`: optional dict of CAD specs
      - `press_fit`: optional bool (marks hardware pressed into a host part before mating)
    """
    all_shapes = [sh for inst in (*printed_instances, *bought_instances) for sh in inst["shapes"]]
    if not all_shapes:
        return {"title": title, "items": [], "steps": []}

    bx0, by0, bz0, bx1, by1, bz1 = _bbox_of(all_shapes)
    base_center = ((bx0 + bx1) * 0.5, (by0 + by1) * 0.5, (bz0 + bz1) * 0.5)
    base_diag = max(math.sqrt((bx1 - bx0) ** 2 + (by1 - by0) ** 2 + (bz1 - bz0) ** 2), 20.0)

    printed_groups = []
    printed_by_name = {}
    for inst in printed_instances:
        if not inst["shapes"]:
            continue
        lbl = inst["name"].strip() or "Part"
        if lbl not in printed_by_name:
            grp = {"name": lbl, "kind": "printed", "instances": []}
            printed_by_name[lbl] = grp
            printed_groups.append(grp)
        printed_by_name[lbl]["instances"].append(inst)

    bought_groups = []
    bought_by_name = {}
    for inst in bought_instances:
        if not inst["shapes"]:
            continue
        lbl = inst["name"].strip() or "Hardware"
        if lbl not in bought_by_name:
            prep, rank, verb, note = _classify_bought(lbl, inst.get("specs"), bool(inst.get("press_fit")))
            grp = {"name": lbl, "kind": "bought", "instances": [], "prep": prep, "rank": rank, "verb": verb, "note": note}
            bought_by_name[lbl] = grp
            bought_groups.append(grp)
        bought_by_name[lbl]["instances"].append(inst)

    if len(printed_groups) > 1:
        def _vol(grp):
            ex, ey, ez = _extent_of(grp["instances"][0]["shapes"])
            return max(ex, 0.1) * max(ey, 0.1) * max(ez, 0.1)
        base_idx = max(range(len(printed_groups)), key=lambda i: _vol(printed_groups[i]))
        if base_idx != 0:
            printed_groups.insert(0, printed_groups.pop(base_idx))

    prep_bought = sorted([g for g in bought_groups if g["prep"]], key=lambda g: (g["rank"], g["name"]))
    post_bought = sorted([g for g in bought_groups if not g["prep"]], key=lambda g: (g["rank"], g["name"]))

    ordered_groups = printed_groups + prep_bought + post_bought
    for idx, grp in enumerate(ordered_groups):
        grp["letter"] = _letter(idx)
        grp["thumbSvg"] = _render_item_svg(grp["instances"][0]["shapes"], grp["name"])
        grp["steps"] = []

    raw_steps = []
    # Fit heat-set inserts and press-fit parts into their host piece before joining covers their seats.
    prepped_by_host = {}
    for grp in prep_bought:
        host = _host_printed_group(grp, printed_groups)
        host_shapes = [sh for inst in host["instances"] for sh in inst["shapes"]] if host else []
        host_center = _center_of(host_shapes) if host_shapes else base_center
        hx, hy, hz = _extent_of(host_shapes) if host_shapes else (base_diag, 0.0, 0.0)
        host_diag = max(math.sqrt(hx * hx + hy * hy + hz * hz), 20.0)
        raw_steps.append({
            "title": f"{grp['verb']} {grp['name']}" + (f" into {host['name']}" if host else ""),
            "note": grp["note"],
            "isolated_prior": host_shapes,
            "base_groups": [host] if host else [],
            "new_groups": [grp],
            "pull_center": host_center,
            "pull_diag": host_diag,
            "add_to_assembly": False,
        })
        if host is not None:
            prepped_by_host.setdefault(id(host), []).append(grp)

    p_cursor = 0
    if printed_groups:
        base_grp = printed_groups[0]
        if len(printed_groups) > 1:
            second = printed_groups[1]
            raw_steps.append({
                "title": f"Fit {second['name']} onto {base_grp['name']}",
                "note": f"Align {second['name']} with {base_grp['name']} before tightening hardware.",
                "base_groups": [base_grp],
                "new_groups": [second],
                "include_prepped": [base_grp, second],
                "add_to_assembly": True,
            })
            p_cursor = 2
        elif post_bought:
            first_hw = post_bought.pop(0)
            raw_steps.append({
                "title": f"{first_hw['verb']} {first_hw['name']} into {base_grp['name']}",
                "note": first_hw["note"],
                "base_groups": [base_grp],
                "new_groups": [first_hw],
                "include_prepped": [base_grp],
                "add_to_assembly": True,
            })
            p_cursor = 1
        elif not prep_bought:
            raw_steps.append({
                "title": f"Inspect {base_grp['name']}",
                "note": "Single printed piece — remove any supports and check fit.",
                "base_groups": [],
                "new_groups": [base_grp],
                "include_prepped": [base_grp],
                "add_to_assembly": True,
            })
            p_cursor = 1

    while p_cursor < len(printed_groups):
        grp = printed_groups[p_cursor]
        raw_steps.append({
            "title": f"Attach {grp['name']}",
            "note": f"Position {grp['name']} onto the assembly.",
            "base_groups": [],
            "new_groups": [grp],
            "include_prepped": [grp],
            "add_to_assembly": True,
        })
        p_cursor += 1

    for grp in post_bought:
        raw_steps.append({
            "title": f"{grp['verb']} {grp['name']}",
            "note": grp["note"],
            "base_groups": [],
            "new_groups": [grp],
            "add_to_assembly": True,
        })

    rendered_steps = []
    assembly_prior = []
    for step_idx, st in enumerate(raw_steps, start=1):
        entries = []
        step_items = []
        avg_dz = 0.0
        n_pulls = 0
        isolated = st.get("isolated_prior")
        prior_for_step = list(isolated) if isolated is not None else list(assembly_prior)
        p_center = st.get("pull_center", base_center)
        p_diag = st.get("pull_diag", base_diag)

        # In isolated prep steps the host is already rendered as grey prior context, while in step 1 of mating
        # the base group is drawn in black at rest so it receives its callout balloon.
        if isolated is None:
            for grp in st["base_groups"]:
                grp["steps"].append(step_idx)
                step_items.append({"letter": grp["letter"], "name": grp["name"], "kind": grp["kind"], "count": len(grp["instances"])})
                for inst in grp["instances"]:
                    entries.append({"letter": grp["letter"], "shapes": inst["shapes"], "pull": (0.0, 0.0, 0.0)})
        else:
            for grp in st["base_groups"]:
                if not grp["steps"]:
                    grp["steps"].append(step_idx)

        for grp in st["new_groups"]:
            grp["steps"].append(step_idx)
            step_items.append({"letter": grp["letter"], "name": grp["name"], "kind": grp["kind"], "count": len(grp["instances"])})
            for inst in grp["instances"]:
                pull = (0.0, 0.0, 0.0) if (not prior_for_step and not st["base_groups"]) else _pull_vector(inst["shapes"], p_center, p_diag, inst.get("explode"))
                entries.append({"letter": grp["letter"], "shapes": inst["shapes"], "pull": pull})
                avg_dz += pull[2]
                n_pulls += 1

        view_name = "below" if (n_pulls > 0 and avg_dz / n_pulls < -8.0) else "iso"
        svg = _render_step_svg(step_idx, prior_for_step, entries, view_name=view_name)
        rendered_steps.append({
            "number": step_idx,
            "title": st["title"],
            "note": st["note"],
            "items": step_items,
            "svg": svg,
        })

        if st.get("add_to_assembly", True):
            for grp in (*st["base_groups"], *st["new_groups"]):
                for inst in grp["instances"]:
                    assembly_prior.extend(inst["shapes"])
            for host in st.get("include_prepped", ()):
                for prep_grp in prepped_by_host.get(id(host), ()):
                    for inst in prep_grp["instances"]:
                        assembly_prior.extend(inst["shapes"])

    items_out = [
        {
            "letter": grp["letter"],
            "name": grp["name"],
            "kind": grp["kind"],
            "count": len(grp["instances"]),
            "steps": sorted(set(grp["steps"])),
            "thumbSvg": grp["thumbSvg"],
        }
        for grp in ordered_groups
    ]
    return {"title": title, "items": items_out, "steps": rendered_steps}
